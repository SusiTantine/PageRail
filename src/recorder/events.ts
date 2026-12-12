/**
 * The recorder's input, parsed without a browser: events from the injected page script (inject.ts), Playwright
 * recorder actions (the JSONL "api" language), and how each piece of evidence is attributed to a step.
 */
import { describeLocator } from '../browser/locator.js';
import { LOCATOR_PRIMARY_KEYS, type Locator } from '../spec/types.js';
import type { ObservedResponse, RecordedAction, RecordedDialog, StatusSeen } from './types.js';

const EVENT_KINDS = new Set(['extract', 'status', 'gesture', 'password', 'mark']);

export interface Candidate {
  loc: Locator;
  unique: boolean;
}

export interface PageEvent {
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


export interface PwAction {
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


export function parsePwAction(code: unknown): PwAction | undefined {
  if (typeof code !== 'string') return undefined;
  try {
    const o = JSON.parse(code) as PwAction;
    return o && typeof o === 'object' && typeof o.name === 'string' ? o : undefined;
  } catch {
    return undefined;
  }
}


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
export function attribute<T extends { at: number }>(actions: RecordedAction[], items: T[], put: (a: RecordedAction, item: T) => void): void {
  const steps = actions.filter((a) => a.kind !== 'extract');
  for (const item of items) {
    let owner: RecordedAction | undefined;
    for (const a of steps) if (a.at <= item.at) owner = a;
    if (owner) put(owner, item);
  }
}


/** Hand each piece of evidence seen during the recording to the step that was the latest when it happened. */
export function attachEvidence(actions: RecordedAction[], seen: {
  responses: ObservedResponse[];
  navs: Array<{ url: string; at: number }>;
  statuses: Array<StatusSeen & { at: number }>;
  dialogs: Array<RecordedDialog & { at: number }>;
}): void {
  attribute(actions, seen.responses, (a, r) => a.responses.push(r));
  attribute(actions, seen.navs, (a, n) => a.urls.push(n.url));
  attribute(actions, seen.statuses, (a, s) => a.statuses.push({ pick: s.pick, text: s.text }));
  attribute(actions, seen.dialogs, (a, { at: _at, ...d }) => a.dialogs.push(d));
}
