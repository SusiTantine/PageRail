/**
 * Executor (architecture.md 4.3): runs a CompiledRail in a fresh BrowserContext.
 * It knows nothing about the Gateway; side-effect bookkeeping happens through ExecControl.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { type Browser, type BrowserContext, type Page, chromium, errors } from 'playwright';
import { type ErrorCode, RailError } from '../errors.js';
import { paths } from '../paths.js';
import { proxyLaunchOptions } from '../proxy.js';
import type { AuthProfile } from '../profiles.js';
import type { CompiledRail } from '../spec/compile.js';
import { parseDuration } from '../spec/duration.js';
import { compileRailRegex } from '../spec/regex.js';
import { render } from '../spec/template.js';
import { normalize } from '../spec/normalize.js';
import { type DialogSpec, type Expect, type Locator, type Step, NON_ACTION_KEYS, actionOf } from '../spec/types.js';
import { installDomainLock } from './domain-lock.js';
import { type StepRuntime, armResponse, checkExpect } from './expect.js';
import { extractOutput } from './extract.js';
import { describeLocator, toLocator } from './locator.js';
import { resolveUploadFile } from './uploads.js';

export interface ExecutorOptions {
  /** e.g. "msedge" to use the system Edge instead of Playwright's Chromium. */
  channel?: string;
  headless?: boolean;
  /** Save a Playwright trace on failure (default true). */
  trace?: boolean;
  tracesDir?: string;
}

export interface ExecControl {
  callId: string;
  /** Absolute execution deadline (epoch ms). */
  deadline: number;
  /** Called synchronously right before the first commit step; false = lease lost, abort without acting. */
  onCommitting(): boolean;
  onStepDone?(done: number, total: number): void;
  /**
   * Trial runs only (recorder/trial.ts): runs on the page before the first step; throwing aborts the
   * call without acting. `deadline` is read after it returns.
   */
  beforeSteps?(page: Page): Promise<void>;
  /** Trial runs only: runs after the last step (or the failure), before the page is closed. */
  afterSteps?(page: Page, result: ExecResult): Promise<void>;
}

export interface ExecInput {
  rail: CompiledRail;
  /** Already validated (and defaults filled) by the caller. */
  params: Record<string, unknown>;
  profile?: AuthProfile;
  storageStatePath?: string;
}

export interface ExecResult {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: ErrorCode; step?: number; detail: string };
  /** Whether the first commit step was reached (decides side_effect). */
  committed: boolean;
  stepsDone: number;
  blockedRequests: string[];
  tracePath?: string;
}

export class Executor {
  private browser: Browser | undefined;
  private launching: Promise<Browser> | undefined;

  constructor(private readonly opts: ExecutorOptions = {}) {}

  private async getBrowser(): Promise<Browser> {
    if (this.browser?.isConnected()) return this.browser;
    this.launching ??= chromium
      .launch({ headless: this.opts.headless ?? true, ...(this.opts.channel ? { channel: this.opts.channel } : {}), ...proxyLaunchOptions() })
      .then((b) => {
        this.browser = b;
        return b;
      })
      .finally(() => {
        this.launching = undefined;
      });
    return this.launching;
  }

  async close(): Promise<void> {
    await this.browser?.close().catch(() => {});
    this.browser = undefined;
  }

  async run(input: ExecInput, ctl: ExecControl): Promise<ExecResult> {
    const { rail, params, profile } = input;
    const doc = rail.doc;
    const browser = await this.getBrowser();
    const context: BrowserContext = await browser.newContext({
      ...(input.storageStatePath ? { storageState: input.storageStatePath } : {}),
      serviceWorkers: 'block',
      acceptDownloads: false,
      viewport: { width: 1280, height: 800 },
      ...(profile?.locale ? { locale: profile.locale } : {}),
    });
    const tracing = this.opts.trace ?? true;
    if (tracing) await context.tracing.start({ screenshots: true, snapshots: true });

    let page: Page | undefined;
    const lock = await installDomainLock(context, doc.allowed_origins, () => page);
    page = await context.newPage();
    const main = page;
    context.on('page', (p) => {
      if (p !== main) void p.close().catch(() => {}); // popups are not part of a rail
    });
    const navigations: string[] = [];
    main.on('framenavigated', (f) => {
      if (f === main.mainFrame()) navigations.push(f.url());
    });

    const loginRe = profile?.loginUrlPattern ? compileRailRegex(profile.loginUrlPattern) : null;
    const result: ExecResult = { ok: false, committed: false, stepsDone: 0, blockedRequests: [] };
    let currentStep: number | undefined;

    // Dialogs (rail-spec.md 3.2): answered only as the current step declares. Anything else is left
    // unanswered and stops the call — PageRail never picks an answer the rail did not state.
    let stepDialog: { spec: DialogSpec | undefined; label: string; handled: boolean; seen: () => void } | undefined;
    let dialogError: RailError | null = null;
    let stopForDialog!: (e: RailError) => void;
    const dialogStop = new Promise<never>((_, reject) => (stopForDialog = reject));
    dialogStop.catch(() => {}); // observed through Promise.race below
    main.on('dialog', (d) => {
      const st = stepDialog;
      const type = d.type();
      const spec = st && !st.handled ? st.spec : undefined;
      const where = st ? st.label : `step ${currentStep ?? '?'}`;
      let reason: string | undefined;
      if (!spec) reason = st?.handled ? 'a second dialog appeared' : 'the step does not declare a dialog';
      else if (spec.type !== type) reason = `declared ${spec.type}`;
      else if (spec.message_contains !== undefined && !normalize(d.message()).includes(normalize(render(spec.message_contains, params, 'literal')))) {
        reason = `message does not contain "${spec.message_contains}"`;
      }
      if (reason || !spec || !st) {
        dialogError ??= new RailError('DIALOG_UNEXPECTED', `${where}: unexpected ${type} dialog (${reason}); left unanswered`, currentStep);
        stopForDialog(dialogError);
        return;
      }
      st.handled = true;
      st.seen();
      const answer = spec.action === 'accept'
        ? d.accept(spec.prompt_text !== undefined ? render(spec.prompt_text, params, 'literal') : undefined)
        : d.dismiss();
      void answer.catch(() => {});
    });
    /** Run `work`, but stop as soon as an unexpected dialog shows up (a pending dialog blocks the page). */
    const watch = <T>(work: Promise<T>): Promise<T> => Promise.race([work, dialogStop]);

    /** Runs after every action and on every expectation poll, so these conditions win over a generic timeout. */
    const guard = () => {
      if (dialogError) throw dialogError;
      if (lock.violation) throw new RailError('DOMAIN_BLOCKED', 'main frame tried to navigate outside allowed_origins', currentStep);
      if (lock.writeViolation) throw writeBlocked(lock.writeViolation, currentStep);
      if (loginRe?.test(main.url())) {
        throw new RailError('AUTH_EXPIRED', `step ${currentStep ?? '?'}: redirected to the login page`, currentStep);
      }
    };

    try {
      if (ctl.beforeSteps) await ctl.beforeSteps(main);
      for (const [i, step] of doc.steps.entries()) {
        if (Date.now() >= ctl.deadline) throw new RailError('TIMEOUT', 'call deadline exceeded', i + 1);
        const stepMs = step.timeout ? parseDuration(step.timeout) : rail.stepTimeoutMs;
        const label = `step ${i + 1}${step.description ? ` (${step.description})` : ''}`;
        currentStep = i + 1;
        // steps the authoring agent added (R21) may not write: block until the next recorded step starts
        lock.blockWrites = step.added === true;

        if (step.commit && !result.committed) {
          if (!ctl.onCommitting()) throw new RailError('INTERNAL', `${label}: lease lost before commit; aborted without acting`, i + 1);
          result.committed = true;
        }

        const rt: StepRuntime = {
          page: main,
          values: params,
          deadline: Math.min(Date.now() + stepMs, ctl.deadline),
          navigations,
          navStart: navigations.length,
          stepIndex: i + 1,
          label,
          guard,
        };
        let seen!: () => void;
        const appeared = new Promise<void>((res) => (seen = res));
        stepDialog = { spec: step.dialog, label, handled: false, seen };
        await watch(runStep(rt, step, doc.allowed_origins));
        if (step.dialog && !stepDialog.handled) {
          // the declared dialog is part of the operation: wait for it until the step deadline
          await watch(Promise.race([appeared, new Promise((r) => setTimeout(r, Math.max(0, rt.deadline - Date.now())).unref())]));
          if (!stepDialog.handled) throw new RailError('ASSERTION_FAILED', `${label}: declared ${step.dialog.type} dialog did not appear within the step timeout`, i + 1);
        }
        guard();
        result.stepsDone = i + 1;
        ctl.onStepDone?.(i + 1, doc.steps.length);
      }

      const data = await watch(extractOutput(
        { page: main, values: params, waitMs: Math.max(0, Math.min(rail.stepTimeoutMs, ctl.deadline - Date.now())) },
        doc.output ?? {},
      ));
      guard();
      if (!rail.validateOutput(data)) {
        throw new RailError('OUTPUT_INVALID', 'extracted data does not match the output schema');
      }
      result.ok = true;
      result.data = data;
    } catch (e) {
      const err = toRailError(e, lock.violation !== null, lock.writeViolation);
      result.error = { code: err.code, detail: err.message, ...(err.step !== undefined ? { step: err.step } : {}) };
    } finally {
      result.blockedRequests = [...lock.blockedOrigins];
      if (tracing) {
        if (!result.ok) {
          const dir = this.opts.tracesDir ?? paths.tracesDir();
          mkdirSync(dir, { recursive: true });
          result.tracePath = join(dir, `${ctl.callId}.zip`);
          await context.tracing.stop({ path: result.tracePath }).catch(() => delete result.tracePath);
        } else {
          await context.tracing.stop().catch(() => {});
        }
      }
      if (ctl.afterSteps) await ctl.afterSteps(main, result).catch(() => {});
      await context.close().catch(() => {});
    }
    return result;
  }
}

// ---------------------------------------------------------------------------

async function runStep(rt: StepRuntime, step: Step, allowedOrigins: readonly string[]): Promise<void> {
  const action = actionOf(step);
  const s = step as unknown as Record<string, unknown>;
  const { page, values } = rt;
  const timeout = () => Math.max(1, rt.deadline - Date.now());
  const lit = (x: string) => render(x, values, 'literal');
  const loc = (l: Locator) => toLocator(page, l, values);

  if (action === 'assert') {
    await checkExpect(rt, s.assert as Expect, false);
    if (step.expect) await checkExpect(rt, step.expect, false);
    return;
  }
  if (action === 'wait_for') {
    const w = s.wait_for as { visible?: Locator; hidden?: Locator; url_matches?: string };
    const exp: Expect = {};
    if (w.visible) exp.visible = w.visible;
    if (w.hidden) exp.hidden = w.hidden;
    if (w.url_matches !== undefined) exp.url_matches = w.url_matches;
    await checkExpect(rt, exp, false);
    if (step.expect) await checkExpect(rt, step.expect, false);
    return;
  }

  const checkResponse = NON_ACTION_KEYS.includes(action) ? null : armResponse(rt, step.expect);
  // the action value is a Locator for locator actions (fill, click, …), a string/boolean for goto/go_back/reload
  const target = typeof s[action] === 'object' && s[action] !== null ? (s[action] as Locator) : undefined;
  try {
    switch (action) {
      case 'goto': {
        const url = new URL(render(s.goto as string, values, 'url'), allowedOrigins[0]);
        if (!allowedOrigins.includes(url.origin)) throw new RailError('DOMAIN_BLOCKED', `${rt.label}: goto target is outside allowed_origins`, rt.stepIndex);
        await page.goto(url.href, { timeout: timeout(), waitUntil: 'load' });
        break;
      }
      case 'go_back':
        await page.goBack({ timeout: timeout() });
        break;
      case 'reload':
        await page.reload({ timeout: timeout() });
        break;
      case 'fill':
        await loc(s.fill as Locator).fill(lit(s.value as string), { timeout: timeout() });
        break;
      case 'select':
        await loc(s.select as Locator).selectOption({ label: lit(s.option as string) }, { timeout: timeout() });
        break;
      case 'check':
        await loc(s.check as Locator).check({ timeout: timeout() });
        break;
      case 'uncheck':
        await loc(s.uncheck as Locator).uncheck({ timeout: timeout() });
        break;
      case 'click':
        await loc(s.click as Locator).click({ timeout: timeout() });
        break;
      case 'dblclick':
        await loc(s.dblclick as Locator).dblclick({ timeout: timeout() });
        break;
      case 'hover':
        await loc(s.hover as Locator).hover({ timeout: timeout() });
        break;
      case 'clear':
        await loc(s.clear as Locator).clear({ timeout: timeout() });
        break;
      case 'press':
        await loc(s.press as Locator).press(s.key as string, { timeout: timeout() });
        break;
      case 'upload': {
        // re-checked here (the Gateway checked before queueing): the directory may have changed since
        const files = (s.files as string[]).map((t) => resolveUploadFile(lit(t)));
        const bad = files.find((f) => 'problem' in f);
        if (bad && 'problem' in bad) throw new RailError('INVALID_PARAMS', `${rt.label}: upload file not available (${bad.problem})`, rt.stepIndex);
        await loc(s.upload as Locator).setInputFiles(files.map((f) => (f as { path: string }).path), { timeout: timeout() });
        break;
      }
      case 'custom':
        throw new RailError('INTERNAL', `${rt.label}: custom actions are not available in this build`, rt.stepIndex);
    }
  } catch (e) {
    if (e instanceof RailError) throw e;
    rt.guard();
    throw mapActionError(e, rt, target);
  }
  rt.guard(); // domain violation / login redirect take precedence over expectations
  if (checkResponse) await checkResponse();
  if (step.expect) await checkExpect(rt, step.expect, true);
}

function mapActionError(e: unknown, rt: StepRuntime, target: Locator | undefined): RailError {
  const msg = (e as Error)?.message ?? '';
  const what = target ? describeLocator(target) : 'action';
  if (/strict mode violation/i.test(msg)) {
    return new RailError('LOCATOR_AMBIGUOUS', `${rt.label}: ${what} matched more than one element`, rt.stepIndex);
  }
  if (/ERR_BLOCKED_BY_CLIENT/.test(msg)) {
    return new RailError('DOMAIN_BLOCKED', `${rt.label}: navigation blocked by the domain lock`, rt.stepIndex);
  }
  if (e instanceof errors.TimeoutError) {
    return target
      ? new RailError('LOCATOR_NOT_FOUND', `${rt.label}: ${what} not found or not actionable in time`, rt.stepIndex)
      : new RailError('TIMEOUT', `${rt.label}: timed out`, rt.stepIndex);
  }
  // Do not echo Playwright's message: it may contain page text or parameter values.
  return new RailError('INTERNAL', `${rt.label}: action failed`, rt.stepIndex);
}

function writeBlocked(method: string, step: number | undefined): RailError {
  return new RailError('WRITE_BLOCKED', `step ${step ?? '?'}: a step added without a recording sent a ${method} request; it was blocked before being sent`, step);
}

function toRailError(e: unknown, violated: boolean, writeViolation: string | null): RailError {
  if (violated && !(e instanceof RailError && e.code === 'DOMAIN_BLOCKED')) {
    return new RailError('DOMAIN_BLOCKED', 'main frame tried to navigate outside allowed_origins', e instanceof RailError ? e.step : undefined);
  }
  // a blocked write usually surfaces later as a missing element or a failed expectation: report the cause
  if (writeViolation && !(e instanceof RailError && (e.code === 'WRITE_BLOCKED' || e.code === 'DIALOG_UNEXPECTED'))) {
    return writeBlocked(writeViolation, e instanceof RailError ? e.step : undefined);
  }
  if (e instanceof RailError) return e;
  return new RailError('INTERNAL', 'unexpected executor error');
}
