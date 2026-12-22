/**
 * Executor (architecture.md 4.3): runs a CompiledRail in a fresh BrowserContext, or, for the items of one
 * batch call, in a context they share (ExecSession), reset to a blank page before each item.
 * It knows nothing about the Gateway; side-effect bookkeeping happens through ExecControl.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { type Browser, type BrowserContext, type Dialog, type Frame, type Page, errors } from 'playwright';
import { resolveStorageState } from '../local/auth-state.js';
import { type ErrorCode, RailError } from '../errors.js';
import { paths } from '../local/paths.js';
import type { AuthProfile } from '../local/profiles.js';
import type { CompiledRail } from '../spec/compile.js';
import { parseDuration } from '../spec/duration.js';
import { compileRailRegex } from '../spec/regex.js';
import { render } from '../spec/template.js';
import { normalize } from '../spec/normalize.js';
import { type DialogSpec, type Expect, type Locator, type Step, NON_ACTION_KEYS, actionOf, assertNever } from '../spec/types.js';
import type { DomainLock } from '../browser/domain-lock.js';
import { openLockedContext } from '../browser/locked-context.js';
import { type StepRuntime, armResponse, checkExpect } from './expect.js';
import { extractOutput } from './extract.js';
import { describeLocator, toLocator } from '../browser/locator.js';
import { resolveUploadFile } from '../local/uploads.js';
import { launchBrowser } from '../browser/launch.js';

export interface ExecutorOptions {
  /** e.g. "msedge" to use the system Edge instead of Playwright's Chromium. */
  channel?: string;
  headless?: boolean;
  /** Save a Playwright trace on failure (default true). */
  trace?: boolean;
  tracesDir?: string;
  /** Tests only: further browser switches. */
  args?: string[];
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

/**
 * The browser context the items of one batch call share (architecture.md 4.2(7)): opened by the first item
 * that runs, reset to a blank page before each later one, and closed as soon as an item does not succeed,
 * so nothing ever runs on a page left in an unknown state.
 */
export interface ExecSession {
  /** Close the shared context, if one is open; the next item opens a fresh one. */
  close(): Promise<void>;
}

/** A context with its page and domain lock, as one call needs it. */
interface OpenContext {
  rail: CompiledRail;
  statePath: string | undefined;
  locale: string | undefined;
  context: BrowserContext;
  page: Page;
  lock: DomainLock;
  tracing: boolean;
}

class Session implements ExecSession {
  current: OpenContext | undefined;

  /** Close `ctx` if it is still the shared one: a call finishing late must not close its successor's. */
  async drop(ctx: OpenContext): Promise<void> {
    if (this.current !== ctx) return;
    this.current = undefined;
    await ctx.context.close().catch(() => {});
  }

  async close(): Promise<void> {
    if (this.current) await this.drop(this.current);
  }
}

/** The shared context fits this call: same compiled rail (a reload may change allowed_origins) and login. */
function fits(ctx: OpenContext, input: ExecInput): boolean {
  return ctx.rail === input.rail && ctx.statePath === input.storageStatePath && ctx.locale === input.profile?.locale;
}

/**
 * Leave the previous item's page for a blank one, as a fresh context would start. Leaving it is what closing
 * the context does after a single call, so a "leave this page?" prompt is accepted; false = start afresh.
 */
async function resetPage(page: Page): Promise<boolean> {
  if (page.isClosed()) return false;
  if (page.url() === 'about:blank') return true;
  const onDialog = (d: Dialog) => void (d.type() === 'beforeunload' ? d.accept() : d.dismiss()).catch(() => {});
  page.on('dialog', onDialog);
  try {
    await page.goto('about:blank', { timeout: 5_000 });
    return page.url() === 'about:blank';
  } catch {
    return false;
  } finally {
    page.off('dialog', onDialog);
  }
}

export class Executor {
  private browser: Browser | undefined;
  private launching: Promise<Browser> | undefined;

  constructor(private readonly opts: ExecutorOptions = {}) {}

  private async getBrowser(): Promise<Browser> {
    if (this.browser?.isConnected()) return this.browser;
    this.launching ??= launchBrowser({ headless: this.opts.headless ?? true, purpose: 'locked', ...(this.opts.args ? { args: this.opts.args } : {}), ...(this.opts.channel ? { channel: this.opts.channel } : {}) })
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

  /** A context for the items of one batch call; nothing is opened until the first item runs. */
  openSession(): ExecSession {
    return new Session();
  }

  /** Run one call: in a fresh context, or in the batch's shared context when `session` is given. */
  async run(input: ExecInput, ctl: ExecControl, session?: ExecSession): Promise<ExecResult> {
    if (!session) {
      const ctx = await this.openContext(input);
      try {
        return await this.runIn(ctx, input, ctl);
      } finally {
        await ctx.context.close().catch(() => {});
      }
    }
    if (!(session instanceof Session)) throw new Error('session was not opened by this executor');
    let ctx = session.current;
    if (ctx && !(fits(ctx, input) && (await resetPage(ctx.page)))) {
      await session.drop(ctx);
      ctx = undefined;
    }
    if (!ctx) {
      ctx = await this.openContext(input);
      session.current = ctx;
    }
    let result: ExecResult;
    try {
      result = await this.runIn(ctx, input, ctl);
    } catch (e) {
      await session.drop(ctx);
      throw e;
    }
    if (!result.ok) await session.drop(ctx);
    return result;
  }

  private async openContext(input: ExecInput): Promise<OpenContext> {
    const browser = await this.getBrowser();
    let page: Page | undefined;
    const { context, lock, newPage } = await openLockedContext(browser, input.rail.doc.allowed_origins, () => page, {
      // decrypted into memory, and only the cookies of the rail's own sites (auth-state.ts)
      ...(input.storageStatePath ? { storageState: await resolveStorageState(input.storageStatePath, input.rail.doc.allowed_origins) } : {}),
      acceptDownloads: false,
      viewport: { width: 1280, height: 800 },
      ...(input.profile?.locale ? { locale: input.profile.locale } : {}),
    });
    try {
      const tracing = this.opts.trace ?? true;
      if (tracing) await context.tracing.start({ screenshots: true, snapshots: true });
      page = await newPage();
      const main = page;
      context.on('page', (p) => {
        if (p !== main) void p.close().catch(() => {}); // popups are not part of a rail
      });
      return { rail: input.rail, statePath: input.storageStatePath, locale: input.profile?.locale, context, page: main, lock, tracing };
    } catch (e) {
      await context.close().catch(() => {});
      throw e;
    }
  }

  /** Run the steps on the context's page. Listeners and lock state are per call: nothing carries over. */
  private async runIn(ctx: OpenContext, input: ExecInput, ctl: ExecControl): Promise<ExecResult> {
    const { rail, params, profile } = input;
    const doc = rail.doc;
    const { page: main, lock, tracing } = ctx;
    lock.reset();
    if (tracing) await ctx.context.tracing.startChunk();

    const navigations: string[] = [];
    const onNavigated = (f: Frame) => {
      if (f === main.mainFrame()) navigations.push(f.url());
    };
    main.on('framenavigated', onNavigated);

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
    const onDialog = (d: Dialog) => {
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
    };
    main.on('dialog', onDialog);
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
          await ctx.context.tracing.stopChunk({ path: result.tracePath }).catch(() => delete result.tracePath);
        } else {
          await ctx.context.tracing.stopChunk().catch(() => {});
        }
      }
      if (ctl.afterSteps) await ctl.afterSteps(main, result).catch(() => {});
      main.off('framenavigated', onNavigated);
      main.off('dialog', onDialog);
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
      default:
        assertNever(action, 'step action');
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
