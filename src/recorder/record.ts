/**
 * Recorder session (architecture.md 4.6).
 *
 * A browser configured like the Executor (same viewport, domain lock, popup and dialog handling) with
 * Playwright's own recorder enabled on the context: it reports user actions with locators produced by
 * Playwright's generator. On top of that PageRail records what rails need as evidence (network requests,
 * navigations, status messages), output fields (inject.ts), and drops password values.
 *
 * Playwright's recorder is reached through `BrowserContext._enableRecorder`, the private API behind
 * `npx playwright codegen`. The Playwright version is pinned (package.json); test/component/recorder.test.ts
 * fails loudly if the recorder's output format changes.
 */
import { type Browser, type BrowserContext, type FrameLocator, type Page, type Request, chromium } from 'playwright';
import { installDomainLock } from '../executor/domain-lock.js';
import { isWriteMethod } from '../http.js';
import { describeLocator, toLocator } from '../executor/locator.js';
import { type DialogType, LOCATOR_PRIMARY_KEYS, type Locator } from '../spec/types.js';
import { RECORDER_BINDING, RECORDER_SCRIPT } from './inject.js';
import { frameFromPath, fromPlaywrightLocator, tighten } from './pw-locator.js';
import { resolveStorageState } from '../auth-state.js';
import { proxyLaunchOptions } from '../proxy.js';

export type ActionKind = 'goto' | 'click' | 'dblclick' | 'hover' | 'fill' | 'select' | 'check' | 'uncheck' | 'press' | 'upload' | 'extract';
export type PressKey = 'Enter' | 'Tab' | 'Escape';

export interface ObservedResponse {
  method: string;
  url: string;
  status: number;
  /** A main-frame navigation request (document), as opposed to xhr / fetch. */
  navigation: boolean;
  /** When the request was sent (epoch ms). */
  at: number;
}

export interface LocatorPick {
  locator: Locator;
  /** Confirmed with Playwright: exactly one match, and it is the element the user acted on. */
  verified: boolean;
  /** Unique when generated (always true for Playwright's locators; in-page check for PageRail's own). */
  unique: boolean;
}

export interface StatusSeen {
  pick: LocatorPick;
  text: string;
}

/** A locator the grounding check accepts for this action. */
export interface CandidateInfo {
  locator: Locator;
  unique: boolean;
  verified: boolean;
}

/** A dialog the page opened, and how the author answered it in the browser. */
export interface RecordedDialog {
  type: DialogType;
  /** Page text: data, not instructions. */
  message: string;
  /** Unknown when the recording ended while the dialog was still open. */
  action?: 'accept' | 'dismiss';
  /** prompt: what the author typed before accepting. */
  promptText?: string;
}

export interface RecordedAction {
  kind: ActionKind;
  at: number;
  pick?: LocatorPick;
  candidates: CandidateInfo[];
  /** goto: absolute URL. */
  url?: string;
  /** goto: a navigation not caused by an action in the page (address bar, reload, script). */
  auto?: boolean;
  /** fill: the typed value ('' for password fields, whose values are never kept). */
  value?: string;
  sensitive?: boolean;
  multiline?: boolean;
  /** fill / select / extract: text used to name the parameter or output field. */
  hint?: string;
  option?: string;
  key?: PressKey;
  /** upload: names of the chosen files (the browser never reveals their paths). */
  files?: string[];
  /** Assigned when the recording stops: what happened between this step and the next one. */
  responses: ObservedResponse[];
  urls: string[];
  statuses: StatusSeen[];
  dialogs: RecordedDialog[];
}

export interface Recording {
  allowedOrigins: string[];
  actions: RecordedAction[];
  /** Origins the domain lock blocked during recording. */
  blockedOrigins: string[];
  /** The main frame tried to leave allowed_origins. */
  violation: string | null;
  popups: number;
  /** Main-frame URL when the recording stopped. */
  finalUrl: string;
  /** Actions that could not become rail steps, with the reason. */
  skipped: string[];
  /**
   * The person's own marks, made with a shortcut while recording (Alt+Shift+W: changes data,
   * Alt+Shift+D: deletes data): they raise the draft's risk and the agent cannot lower it.
   * `afterStep` = how many steps had been recorded (0 = before the first one).
   */
  marks?: RiskMark[];
}

export interface RiskMark {
  risk: 'write' | 'destructive';
  afterStep: number;
}

export interface RecordOptions {
  /** allowed_origins of the rail; the first one is the base for relative paths. */
  allowedOrigins: string[];
  /** Path or URL opened first; becomes the first `goto` step. */
  start: string;
  storageStatePath?: string;
  locale?: string;
  headless?: boolean;
  channel?: string;
  /** Also open Playwright Inspector to show the recorded steps as code. Default: when headed. */
  inspector?: boolean;
  /** A navigation this long after the last user action counts as not caused by the page. Default 1500 ms. */
  autoGotoQuietMs?: number;
  log?: (line: string) => void;
}

export interface RecordingSession {
  page: Page;
  /** Resolves when the user closes the window (or the browser goes away). */
  closed: Promise<void>;
  /** Finish: wait for pending checks, close the browser, return what was recorded. */
  stop(): Promise<Recording>;
}

// ------------------------------------------------------------------ page events (inject.ts)

const EVENT_KINDS = new Set(['extract', 'status', 'gesture', 'password', 'mark']);

interface Candidate {
  loc: Locator;
  unique: boolean;
}

interface PageEvent {
  t: string;
  seq: number;
  cands: Candidate[];
  hint?: string;
  text?: string;
}

const str = (v: unknown, max = 500): string | undefined => (typeof v === 'string' && v.length <= max ? v : undefined);

/** The page could send anything through the binding: keep only well-formed locators. */
function parseLocator(v: unknown, depth = 0): Locator | undefined {
  if (!v || typeof v !== 'object' || depth > 1) return undefined;
  const o = v as Record<string, unknown>;
  const loc: Locator = {};
  let primary = 0;
  for (const k of LOCATOR_PRIMARY_KEYS) {
    const s = str(o[k], 300);
    if (s !== undefined && s !== '') {
      loc[k] = s;
      primary++;
    }
  }
  if (primary !== 1) return undefined;
  if (o.name !== undefined) {
    const n = str(o.name, 300);
    if (n === undefined || loc.role === undefined) return undefined;
    loc.name = n;
  }
  if (o.within !== undefined) {
    const w = parseLocator(o.within, depth + 1);
    if (!w) return undefined;
    loc.within = w;
  }
  // `{{` would be read as a template; rails cannot contain it literally (rail-spec.md 7)
  return JSON.stringify(loc).includes('{{') ? undefined : loc;
}

export function parseEvent(raw: unknown): PageEvent | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  if (typeof o.t !== 'string' || !EVENT_KINDS.has(o.t) || !Number.isSafeInteger(o.seq) || !Array.isArray(o.cands)) return undefined;
  const cands: Candidate[] = [];
  for (const c of o.cands.slice(0, 40)) {
    const loc = parseLocator((c as { loc?: unknown } | null)?.loc);
    if (loc) cands.push({ loc, unique: (c as { unique?: unknown }).unique === true });
  }
  const ev: PageEvent = { t: o.t, seq: o.seq as number, cands };
  const hint = str(o.hint);
  if (hint !== undefined) ev.hint = hint;
  const text = str(o.text, 500);
  if (text !== undefined) ev.text = text;
  return ev;
}

/** First PageRail candidate that Playwright resolves to exactly the registered element. */
async function pickRegistered(page: Page, seq: number, cands: Candidate[]): Promise<LocatorPick | undefined> {
  for (const c of cands) {
    try {
      const l = toLocator(page, c.loc, {});
      if ((await l.count()) !== 1) continue;
      const same = await l.evaluate(
        (el, s) => el === (globalThis as unknown as { __pagerailRec?: { els: Record<number, unknown> } }).__pagerailRec?.els[s],
        seq,
        { timeout: 1000 },
      );
      if (same) return { locator: c.loc, verified: true, unique: true };
    } catch {
      break; // navigated away or closed: fall back to the in-page result
    }
  }
  const inPage = cands.find((c) => c.unique) ?? cands[0];
  return inPage ? { locator: inPage.loc, verified: false, unique: inPage.unique } : undefined;
}

// ------------------------------------------------------------------ Playwright recorder actions

/** One entry of Playwright's recorder in its "jsonl" language. */
interface PwAction {
  name: string;
  selector?: string;
  locator?: unknown;
  text?: string;
  options?: unknown[];
  key?: string;
  modifiers?: number;
  clickCount?: number;
  url?: string;
  button?: string;
  files?: string[];
  framePath?: unknown[];
  pageGuid?: string;
}

/**
 * How every action Playwright's recorder can report is handled. Kept complete on purpose:
 * test/unit/playwright-coverage.test.ts compares it with the installed Playwright.
 */
export const PW_ACTION_HANDLING: Record<string, { handling: 'step' | 'ignored' | 'skipped'; why?: string }> = {
  navigate: { handling: 'step' },
  click: { handling: 'step' },
  hover: { handling: 'step' },
  fill: { handling: 'step' },
  press: { handling: 'step' },
  select: { handling: 'step' },
  check: { handling: 'step' },
  uncheck: { handling: 'step' },
  setInputFiles: { handling: 'step' },
  openPage: { handling: 'ignored', why: 'rail 只在一个页面里执行' },
  closePage: { handling: 'ignored', why: 'rail 只在一个页面里执行' },
  assertText: { handling: 'skipped', why: 'Playwright 的断言工具不生成步骤；怎样算成功请写在讲解里，由 Agent 写成 evidence' },
  assertValue: { handling: 'skipped', why: 'Playwright 的断言工具不生成步骤；怎样算成功请写在讲解里，由 Agent 写成 evidence' },
  assertChecked: { handling: 'skipped', why: 'Playwright 的断言工具不生成步骤；怎样算成功请写在讲解里，由 Agent 写成 evidence' },
  assertVisible: { handling: 'skipped', why: 'Playwright 的断言工具不生成步骤；怎样算成功请写在讲解里，由 Agent 写成 evidence' },
  assertSnapshot: { handling: 'skipped', why: 'Playwright 的断言工具不生成步骤；怎样算成功请写在讲解里，由 Agent 写成 evidence' },
};

const baseName = (f: string) => f.replace(/^.*[\\/]/, '');

const ALT = 1;
const AUTO_GOTO_QUIET_MS = 1500;
const PRESS_KEYS = new Set(['Enter', 'Tab', 'Escape']);

export function parsePwAction(code: unknown): PwAction | undefined {
  if (typeof code !== 'string') return undefined;
  try {
    const o = JSON.parse(code) as PwAction;
    return o && typeof o === 'object' && typeof o.name === 'string' ? o : undefined;
  } catch {
    return undefined;
  }
}

interface RecorderSink {
  actionAdded?(page: Page, data: unknown, code: string): void;
  actionUpdated?(page: Page, data: unknown, code: string): void;
  signalAdded?(page: Page, data: unknown): void;
}
type RecorderContext = BrowserContext & {
  /** Without a sink, the one already set is kept. */
  _enableRecorder?(params: Record<string, unknown>, sink?: RecorderSink): Promise<void>;
};

export function describeAction(a: RecordedAction): string {
  const loc = a.pick ? ` ${describeLocator(a.pick.locator)}${a.pick.verified ? '' : a.pick.unique ? ' (未复核)' : ' (不唯一)'}` : '';
  switch (a.kind) {
    case 'goto':
      return `goto ${a.url}${a.auto ? '（非点击触发的导航）' : ''}`;
    case 'fill':
      return `fill${loc} ${a.sensitive ? '（密码类输入，值不录制）' : `（${[...(a.value ?? '')].length} 个字符）`}`;
    case 'select':
      return `select${loc} "${a.option}"`;
    case 'press':
      return `press${loc} ${a.key}`;
    case 'extract':
      return `输出字段${loc}`;
    default:
      return `${a.kind}${loc}`;
  }
}

/** Assign evidence to the step that was the latest when it happened. */
function attribute<T extends { at: number }>(actions: RecordedAction[], items: T[], put: (a: RecordedAction, item: T) => void): void {
  const steps = actions.filter((a) => a.kind !== 'extract');
  for (const item of items) {
    let owner: RecordedAction | undefined;
    for (const a of steps) if (a.at <= item.at) owner = a;
    if (owner) put(owner, item);
  }
}

export async function startRecording(opts: RecordOptions): Promise<RecordingSession> {
  const log = opts.log ?? (() => {});
  const base = opts.allowedOrigins[0];
  if (!base) throw new Error('allowedOrigins is empty');
  const startUrl = new URL(opts.start, base).href;

  const browser: Browser = await chromium.launch({
    headless: opts.headless ?? false,
    // top-left: Playwright Inspector opens at the right of the screen (its position is fixed by Playwright)
    args: ['--window-position=0,0'],
    ...(opts.channel ? { channel: opts.channel } : {}),
    ...proxyLaunchOptions(),
  });
  const context = (await browser.newContext({
    ...(opts.storageStatePath ? { storageState: await resolveStorageState(opts.storageStatePath, opts.allowedOrigins) } : {}),
    serviceWorkers: 'block',
    acceptDownloads: false,
    viewport: { width: 1280, height: 800 }, // same as the Executor: responsive layouts must match
    ...(opts.locale ? { locale: opts.locale } : {}),
  })) as RecorderContext;
  if (typeof context._enableRecorder !== 'function') {
    await browser.close();
    throw new Error('当前 Playwright 版本没有录制接口（BrowserContext._enableRecorder）；请使用 package.json 锁定的版本');
  }

  const rec: Recording = {
    allowedOrigins: opts.allowedOrigins, actions: [], blockedOrigins: [], violation: null, popups: 0, finalUrl: startUrl, skipped: [], marks: [],
  };
  const responses: ObservedResponse[] = [];
  const navs: Array<{ url: string; at: number }> = [];
  const statuses: Array<StatusSeen & { at: number }> = [];
  const dialogs: Array<RecordedDialog & { at: number }> = [];
  let page: Page | undefined;
  let chain: Promise<void> = Promise.resolve();
  let lastGesture = 0;
  let lastPassword = 0;
  /** The step action created from the latest Playwright recorder entry (for actionUpdated). */
  let lastPw: { action: RecordedAction; entry: PwAction } | undefined;
  let sawStart = false;
  let sawStartRequest = false;
  /** Last gesture or action: a navigation long after it was not caused by the page (address bar, reload). */
  let lastActivity = 0;
  let lastAutoGoto: { url: string; at: number } | undefined;

  const lock = await installDomainLock(context, opts.allowedOrigins, () => page);
  const steps = () => rec.actions.filter((a) => a.kind !== 'extract');
  const stepNo = (a: RecordedAction) => (a.kind === 'extract' ? '·' : steps().indexOf(a) + 1);
  const announce = (a: RecordedAction) => log(`  + ${stepNo(a)} ${describeAction(a)}`);

  /** A new action; its time is the gesture that caused it, so requests it triggered are attributed to it. */
  const newAction = (kind: ActionKind, extra: Partial<RecordedAction> = {}): RecordedAction => {
    const now = Date.now();
    const prev = rec.actions.at(-1)?.at ?? 0;
    const at = lastGesture > prev && now - lastGesture < 3000 ? lastGesture : now;
    lastGesture = 0;
    lastActivity = now;
    const a: RecordedAction = { kind, at: Math.max(at, prev), candidates: [], responses: [], urls: [], statuses: [], dialogs: [], ...extra };
    rec.actions.push(a);
    return a;
  };

  /** Locators confirmed per document: `${docNo}|faithful JSON` → confirmed form. */
  const confirmed = new Map<string, Locator>();
  let docNo = 0;

  /** The page, or the iframe (chain) the action happened in, for Playwright's own selectors. */
  const scope = (p: Page, entry: PwAction): Page | FrameLocator => {
    let sc: Page | FrameLocator = p;
    for (const sel of Array.isArray(entry.framePath) ? entry.framePath : []) sc = sc.frameLocator(String(sel));
    return sc;
  };

  /** Convert Playwright's locator, tighten it to exact matching when that still finds the same element. */
  const resolvePw = async (p: Page, entry: PwAction, frame: Locator | undefined): Promise<LocatorPick | string> => {
    const conv = fromPlaywrightLocator(entry.locator, frame);
    if ('problem' in conv) return conv.problem;
    const options = conv.loose ? [tighten(conv.locator), conv.locator] : [conv.locator];
    try {
      const target = entry.selector ? await scope(p, entry).locator(entry.selector).elementHandle({ timeout: 500 }) : null;
      if (target) {
        for (const loc of options) {
          const l = toLocator(p, loc, {});
          if ((await l.count()) !== 1) continue;
          if (await l.evaluate((el, t) => el === t, target, { timeout: 500 })) {
            confirmed.set(`${docNo}|${JSON.stringify(conv.locator)}`, loc);
            return { locator: loc, verified: true, unique: true };
          }
        }
      }
    } catch {
      /* navigated away: fall through */
    }
    // the same locator was already confirmed on this document (e.g. Enter in the field just filled)
    const known = confirmed.get(`${docNo}|${JSON.stringify(conv.locator)}`);
    if (known) return { locator: known, verified: true, unique: true };
    return { locator: conv.locator, verified: false, unique: true }; // Playwright's own form: unique by construction
  };

  const elementInfo = async (p: Page, entry: PwAction) => {
    if (!entry.selector) return undefined;
    try {
      return await scope(p, entry).locator(entry.selector).evaluate(
        (el) => ({ tag: (el as { tagName: string }).tagName, type: String((el as { type?: string }).type ?? '') }),
        undefined,
        { timeout: 500 },
      );
    } catch {
      return undefined;
    }
  };

  const onPwAction = (p: Page, code: string, updated: boolean) => {
    if (p !== page) return;
    const entry = parsePwAction(code);
    if (!entry) return;
    const handling = PW_ACTION_HANDLING[entry.name];
    if (handling?.handling === 'ignored') return;
    if (!updated && handling?.handling === 'skipped') {
      rec.skipped.push(`${entry.name}：${handling.why}`);
      return;
    }
    const frame = frameFromPath(entry.framePath);
    if (typeof frame === 'string') {
      if (!updated) rec.skipped.push(`${entry.name} 操作所在的 ${frame}：rail 不支持这种 iframe 定位，请手写`);
      return;
    }

    if (updated && lastPw && lastPw.entry.name === entry.name) {
      // Playwright merges typing into the previous fill, and a second click into a double click
      const a = lastPw.action;
      lastPw.entry = entry;
      if (entry.name === 'fill' && a.kind === 'fill' && !a.sensitive) a.value = entry.text ?? '';
      if (entry.name === 'click' && (entry.clickCount ?? 1) >= 2) a.kind = 'dblclick';
      return;
    }
    if (updated) return;

    switch (entry.name) {
      case 'navigate': {
        if (!sawStart) {
          sawStart = true; // our own page.goto(start)
          return;
        }
        // already recorded from the network side (see the request listener)
        if (lastAutoGoto && lastAutoGoto.url === entry.url && Date.now() - lastAutoGoto.at < 5000) return;
        // Inspector's "clear" re-reports the page as it is, with no navigation happening
        const lastNav = navs.at(-1);
        if (lastNav && lastNav.url === entry.url && p.url() === entry.url && Date.now() - lastNav.at > 1500) return;
        const a = newAction('goto', { url: entry.url ?? '', auto: true });
        announce(a);
        return;
      }
      case 'click': {
        if ((entry.modifiers ?? 0) & ALT) return; // Alt+click is an output field (inject.ts), never a step
        const prev = rec.actions.at(-1);
        // Enter in a form also "clicks" the default button (implicit submission): one step, not two
        if (entry.clickCount === 0 && prev?.kind === 'press' && prev.key === 'Enter' && Date.now() - prev.at < 1500) return;
        if (entry.modifiers) {
          rec.skipped.push('带修饰键（Ctrl / Shift / Meta）的点击（rail 不支持）');
          return;
        }
        if (entry.button && entry.button !== 'left') {
          rec.skipped.push(`${entry.button === 'right' ? '右键' : '中键'}点击（rail 只支持左键单击 / 双击）`);
          return;
        }
        break;
      }
      case 'fill':
      case 'select':
      case 'check':
      case 'uncheck':
      case 'hover':
      case 'setInputFiles':
        break;
      case 'press': {
        if (!PRESS_KEYS.has(entry.key ?? '') || entry.modifiers) {
          rec.skipped.push(`按键 ${entry.modifiers ? '组合键' : entry.key}（rail 只支持 Enter / Tab / Escape）`);
          return;
        }
        break;
      }
      default:
        rec.skipped.push(`${entry.name} 操作（rail 不支持）`);
        return;
    }

    // Choosing a file may also be reported as a "fill" with the browser's fake path (C:\fakepath\name)
    const fakePath = entry.name === 'fill' && /^[A-Za-z]:\\fakepath\\/.test(entry.text ?? '');
    const kind: ActionKind =
      entry.name === 'setInputFiles' || fakePath ? 'upload'
        : entry.name === 'click' && (entry.clickCount ?? 1) >= 2 ? 'dblclick'
          : (entry.name as ActionKind);
    const a = newAction(kind);
    lastPw = { action: a, entry };
    if (kind === 'upload') a.files = fakePath ? [baseName(entry.text ?? '')] : (entry.files ?? []).map((f) => baseName(String(f)));
    if (kind === 'fill') Object.assign(a, { value: entry.text ?? '' });
    if (kind === 'press') a.key = entry.key as PressKey;
    const passwordRecently = Date.now() - lastPassword < 2000;
    // start checking right away (the page may navigate any moment); only the log waits for its turn
    const resolved = resolvePw(p, entry, frame);
    const work = (async () => {
      const info = await elementInfo(p, entry);
      if (kind === 'fill' && info?.tag === 'INPUT' && info.type === 'file') {
        // a file chooser reported as text: an upload of the named file
        Object.assign(a, { kind: 'upload', files: [baseName(a.value ?? '')] });
        delete a.value;
      }
      if (a.kind === 'fill') {
        const sensitive = info ? info.tag === 'INPUT' && info.type === 'password' : passwordRecently;
        if (sensitive) Object.assign(a, { sensitive: true, value: '' }); // never keep a password
        a.multiline = info?.tag === 'TEXTAREA';
      }
      if (kind === 'select') {
        const value = String(entry.options?.[0] ?? '');
        // Playwright records option values; rails select by the visible label
        let label: string | undefined;
        try {
          label = await scope(p, entry).locator(entry.selector as string).evaluate(
            (el, v) => (el as unknown as { options: Array<{ value: string; label: string }> }).options
              ? [...(el as unknown as { options: Array<{ value: string; label: string }> }).options].find((o) => o.value === v)?.label
              : undefined,
            value,
            { timeout: 500 },
          );
        } catch {
          /* page changed */
        }
        a.option = label ?? value;
        if ((entry.options?.length ?? 0) > 1) rec.skipped.push('多选下拉框只保留了第一个选项');
      }
      const r = await resolved;
      if (typeof r === 'string') {
        rec.skipped.push(`第 ${stepNo(a)} 步 ${kind}：${r}，请手写定位器`);
        a.pick = undefined;
      } else {
        a.pick = r;
        a.candidates = [{ locator: r.locator, unique: true, verified: r.verified }];
      }
      if (a.kind === 'fill' || a.kind === 'select' || a.kind === 'upload') a.hint = hintFrom(a.pick?.locator);
    })();
    chain = chain.then(() => work).then(() => {
      if (rec.actions.includes(a)) announce(a);
    });
  };

  await context._enableRecorder({ mode: 'recording', recorderMode: 'api', language: 'jsonl' }, {
    actionAdded: (p, _data, code) => onPwAction(p, code, false),
    actionUpdated: (p, _data, code) => onPwAction(p, code, true),
  });
  // Playwright Inspector as the code view: a second call reuses the same recorder (Recorder.forContext),
  // so actions still reach the sink above and are still captured by the "api" recording tool; the
  // Inspector only shows them as code. Closing its window does not stop the recording.
  if (opts.inspector ?? !(opts.headless ?? false)) {
    await context._enableRecorder({ mode: 'recording', language: 'javascript' });
  }

  await context.exposeBinding(RECORDER_BINDING, (source, raw: unknown) => {
    if (!page || source.frame !== page.mainFrame()) return;
    const ev = parseEvent(raw);
    if (!ev) return;
    const p = page;
    const now = Date.now();
    switch (ev.t) {
      case 'gesture':
        lastGesture = now;
        lastActivity = now;
        return;
      case 'password':
        lastPassword = now;
        return;
      case 'mark': {
        // a page could send this too: a mark can only raise the risk, so a forged one costs an approval at most
        if (ev.hint !== 'write' && ev.hint !== 'destructive') return;
        const mark: RiskMark = { risk: ev.hint, afterStep: steps().length };
        rec.marks?.push(mark);
        log(`  ! 你标注了：${mark.afterStep ? `第 ${mark.afterStep} 步` : '这个操作'}${mark.risk === 'destructive' ? '会删除数据（destructive）' : '会改动数据（write）'}`);
        return;
      }
      case 'status':
        chain = chain.then(async () => {
          const pick = await pickRegistered(p, ev.seq, ev.cands);
          if (pick && ev.text) statuses.push({ pick, text: ev.text, at: now });
        });
        return;
      case 'extract': {
        const a: RecordedAction = { kind: 'extract', at: now, candidates: [], responses: [], urls: [], statuses: [], dialogs: [], hint: ev.hint ?? '' };
        rec.actions.push(a);
        chain = chain.then(async () => {
          const pick = await pickRegistered(p, ev.seq, ev.cands);
          if (pick) a.pick = pick;
          a.candidates = ev.cands.map((c) => ({ locator: c.loc, unique: c.unique, verified: pick?.verified === true && c.loc === pick.locator }));
          announce(a);
        });
        return;
      }
    }
  });
  await context.addInitScript(RECORDER_SCRIPT);

  const firstRequest = (req: Request): Request => {
    let r = req;
    for (let prev = r.redirectedFrom(); prev; prev = r.redirectedFrom()) r = prev;
    return r;
  };
  const isMain = (req: Request) => {
    try {
      return req.frame() === page?.mainFrame();
    } catch {
      return false;
    }
  };
  const sentAt = new WeakMap<Request, number>();

  page = await context.newPage();
  const main = page;
  context.on('page', (p) => {
    if (p === main) return;
    rec.popups++;
    log('  ! 页面打开了新窗口/标签页：执行时会被直接关闭，已关闭');
    void p.close().catch(() => {});
  });
  // Dialogs are left to the author: with a listener that does not answer, Playwright no longer
  // auto-dismisses them and the browser shows them as usual. The author's answer is read from CDP.
  const CHOICE: Record<string, string> = { accept: '确定', dismiss: '取消' };
  const open: Array<RecordedDialog & { at: number }> = [];
  main.on('dialog', (d) => {
    const item: RecordedDialog & { at: number } = { type: d.type() as DialogType, message: d.message().slice(0, 500), at: Date.now() };
    dialogs.push(item);
    open.push(item);
    log(`  ? 页面弹出了 ${item.type} 对话框，请在浏览器里自己选择`);
  });
  const cdp = await context.newCDPSession(main);
  await cdp.send('Page.enable');
  cdp.on('Page.javascriptDialogClosed', (e: { result: boolean; userInput?: string }) => {
    const item = open.shift();
    if (!item) return;
    item.action = e.result ? 'accept' : 'dismiss';
    if (item.type === 'prompt' && e.result) item.promptText = e.userInput ?? '';
    log(`    你选择了：${CHOICE[item.action]}${item.promptText !== undefined ? `（输入了 ${[...item.promptText].length} 个字符）` : ''}`);
  });
  main.on('domcontentloaded', () => {
    docNo++;
  });
  main.on('framenavigated', (f) => {
    if (f !== main.mainFrame()) return;
    rec.finalUrl = f.url();
    navs.push({ url: f.url(), at: Date.now() });
  });
  context.on('request', (req) => {
    if (!isMain(req) || firstRequest(req) !== req) return;
    const now = Date.now();
    sentAt.set(req, now);
    // Playwright's recorder only reports navigations a person starts in the browser UI; anything else
    // (scripts, automation, a reload) that is not close to a user action becomes a goto here
    if (req.isNavigationRequest() && sawStartRequest && now - lastActivity > (opts.autoGotoQuietMs ?? AUTO_GOTO_QUIET_MS)) {
      if (rec.actions.some((a) => a.kind === 'goto' && a.auto && a.url === req.url() && now - a.at < 5000)) return;
      lastAutoGoto = { url: req.url(), at: now };
      announce(newAction('goto', { url: req.url(), auto: true }));
    }
    if (req.isNavigationRequest()) sawStartRequest = true;
  });
  context.on('response', (resp) => {
    const req = resp.request();
    if (!isMain(req)) return;
    const type = req.resourceType();
    const nav = req.isNavigationRequest();
    if (!(nav || ((type === 'xhr' || type === 'fetch') && isWriteMethod(req.method())))) return;
    responses.push({ method: req.method(), url: req.url(), status: resp.status(), navigation: nav, at: sentAt.get(firstRequest(req)) ?? Date.now() });
  });

  let resolveClosed!: () => void;
  const closed = new Promise<void>((res) => (resolveClosed = res));
  main.once('close', () => resolveClosed());
  browser.once('disconnected', () => resolveClosed());

  const first = newAction('goto', { url: startUrl });
  announce(first);
  await main.goto(startUrl);

  let stopped: Promise<Recording> | undefined;
  return {
    page: main,
    closed,
    stop() {
      stopped ??= (async () => {
        // pending checks normally finish at once; a dialog nobody answered blocks the page, so do not wait forever
        await Promise.race([chain, new Promise((r) => setTimeout(r, 3000).unref())]);
        rec.blockedOrigins = [...lock.blockedOrigins];
        rec.violation = lock.violation;
        await browser.close().catch(() => {});
        attribute(rec.actions, responses, (a, r) => a.responses.push(r));
        attribute(rec.actions, navs, (a, n) => a.urls.push(n.url));
        attribute(rec.actions, statuses, (a, s) => a.statuses.push({ pick: s.pick, text: s.text }));
        attribute(rec.actions, dialogs, (a, { at: _at, ...d }) => a.dialogs.push(d));
        return rec;
      })();
      return stopped;
    },
  };
}

/** Parameter / field naming hint from a locator: its label, placeholder, name or test id. */
function hintFrom(l: Locator | undefined): string {
  if (!l) return '';
  return l.label ?? l.placeholder ?? l.name ?? l.testid ?? '';
}
