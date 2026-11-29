/**
 * Playwright recorder locator (its "jsonl" language) → rail Locator (rail-spec.md 2).
 *
 * Playwright's generator guarantees the locator was unique when it was generated, with its own matching
 * rules: names and texts default to case-insensitive substring matching (`exact: false`). The faithful
 * conversion therefore keeps `exact: false`; record.ts tightens it to exact matching when Playwright
 * confirms that still finds the same single element.
 *
 * A chain is read left to right: `A >> B` (B inside A) becomes `{ ...B, within: A }`; a filter
 * (`has-text`, `visible`) applies to what is on its left; `frame-locator` / `frame` enter an iframe, and
 * everything after it gets `frame:`. Forms rails do not support are reported, not approximated.
 */
import type { Locator } from '../spec/types.js';

export interface PwLocator {
  kind: string;
  body: unknown;
  options?: { name?: unknown; exact?: unknown; attrs?: unknown; includeHidden?: unknown };
  next?: PwLocator;
}

export type Converted = { locator: Locator; loose: boolean } | { problem: string };

/**
 * How every locator kind Playwright can generate is handled. Kept complete on purpose:
 * test/unit/playwright-coverage.test.ts compares it with the installed Playwright.
 */
export const PW_LOCATOR_KINDS: Record<string, { supported: boolean; why?: string }> = {
  role: { supported: true },
  label: { supported: true },
  placeholder: { supported: true },
  text: { supported: true },
  alt: { supported: true },
  title: { supported: true },
  'test-id': { supported: true },
  default: { supported: true },
  'has-text': { supported: true },
  visible: { supported: true },
  'frame-locator': { supported: true },
  frame: { supported: true },
  nth: { supported: false, why: '按序号选择（nth）：定位器必须唯一，选第几个就是猜' },
  first: { supported: false, why: '取第一个（first）：定位器必须唯一，选第几个就是猜' },
  last: { supported: false, why: '取最后一个（last）：定位器必须唯一，选第几个就是猜' },
  'has-not-text': { supported: false, why: '排除某段文字的筛选（hasNotText）' },
  has: { supported: false, why: '按子元素筛选（has）' },
  hasNot: { supported: false, why: '按子元素排除（hasNot）' },
  and: { supported: false, why: '同时满足两个定位器（and）' },
  or: { supported: false, why: '满足任一定位器（or）' },
  chain: { supported: false, why: '嵌套的定位器表达式（locator(locator)）' },
};

const MAX_DEPTH = 6;
const text = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined);

/** A selector string from Playwright (frame paths, `default` bodies) as a rail css locator, if it is plain css. */
export function cssFromSelector(sel: unknown): Locator | string {
  const v = text(sel);
  if (!v) return '空选择器';
  if (/^(xpath=|\/\/|\.\.)/.test(v) || v.includes('internal:') || v.includes('>>')) return `选择器 ${v}`;
  return { css: v.replace(/^css=/, '') };
}

function primary(l: PwLocator): { loc: Locator; loose: boolean } | string {
  const o = l.options ?? {};
  const loose = o.exact !== true;
  switch (l.kind) {
    case 'role': {
      const role = text(l.body);
      if (!role) return 'role 为空';
      if (Array.isArray(o.attrs) && o.attrs.length) return `role 的属性条件（${o.attrs.map((a) => (a as { name?: string }).name).join(', ')}）`;
      if (o.includeHidden) return 'includeHidden';
      if (o.name === undefined) return { loc: { role }, loose: false };
      const name = text(o.name);
      if (!name) return '正则形式的 name';
      return { loc: loose ? { role, name, exact: false } : { role, name }, loose };
    }
    case 'label':
    case 'placeholder':
    case 'text':
    case 'alt':
    case 'title': {
      const v = text(l.body);
      if (!v) return `正则形式的 ${l.kind}`;
      const loc: Locator = { [l.kind]: v };
      if (loose) loc.exact = false;
      return { loc, loose };
    }
    case 'test-id': {
      const v = text(l.body);
      return v ? { loc: { testid: v }, loose: false } : '正则形式的 test id';
    }
    case 'default': {
      const c = cssFromSelector(l.body);
      return typeof c === 'string' ? c : { loc: c, loose: false };
    }
    default: {
      const k = PW_LOCATOR_KINDS[l.kind];
      return k?.why ?? `未知的 Playwright 定位方式 ${l.kind}`;
    }
  }
}

export function fromPlaywrightLocator(pw: unknown, frame?: Locator): Converted {
  const chain: PwLocator[] = [];
  for (let l = pw as PwLocator | undefined; l; l = l.next) {
    if (typeof l !== 'object' || typeof l.kind !== 'string') return { problem: '格式不正确' };
    chain.push(l);
    if (chain.length > MAX_DEPTH) return { problem: `链式定位超过 ${MAX_DEPTH} 层` };
  }
  if (!chain.length) return { problem: '没有定位器' };
  let cur: Locator | undefined; // what is on the left
  let inFrame = frame; // the iframe everything on the right is inside
  let loose = false;
  for (const l of chain) {
    if (l.kind === 'has-text' || l.kind === 'visible') {
      if (!cur) return { problem: `rail 不支持没有定位对象的筛选 ${l.kind}` };
      if (l.kind === 'visible') {
        if (l.body !== 'true' && l.body !== true) return { problem: 'rail 不支持只选不可见元素的筛选' };
        cur.visible = true;
      } else {
        const v = text(l.body);
        if (!v) return { problem: 'rail 不支持正则形式的 hasText' };
        if (cur.has_text !== undefined) return { problem: 'rail 不支持同一层的多个 hasText 筛选' };
        cur.has_text = v;
      }
      continue;
    }
    if (l.kind === 'frame' || l.kind === 'frame-locator') {
      let iframe: Locator;
      if (l.kind === 'frame') {
        if (!cur) return { problem: 'contentFrame 前面没有 iframe 定位器' };
        iframe = cur;
      } else {
        const c = cssFromSelector(l.body);
        if (typeof c === 'string') return { problem: `rail 不支持 iframe ${c}` };
        iframe = cur ? { ...c, within: cur } : c;
      }
      if (inFrame) iframe.frame = inFrame;
      inFrame = iframe;
      cur = undefined;
      continue;
    }
    const p = primary(l);
    if (typeof p === 'string') return { problem: `rail 不支持${p}` };
    loose ||= p.loose;
    const next: Locator = p.loc;
    if (cur) next.within = cur;
    else if (inFrame) next.frame = inFrame;
    cur = next;
  }
  if (!cur) return { problem: '定位器停在 iframe 上，没有指向元素' };
  // `frame` goes on the outermost element locator: the innermost `within` of the chain
  const locator = cur;
  if (JSON.stringify(locator).includes('{{')) return { problem: '定位器文字中含有 "{{"' };
  return { locator, loose };
}

/** The iframe chain of a recorded action (`framePath`: outermost first) as a rail frame locator. */
export function frameFromPath(framePath: unknown): Locator | undefined | string {
  if (!Array.isArray(framePath) || !framePath.length) return undefined;
  let frame: Locator | undefined;
  for (const sel of framePath) {
    const c = cssFromSelector(sel);
    if (typeof c === 'string') return `iframe ${c}`;
    frame = frame ? { ...c, frame } : c;
  }
  return frame;
}

/** The same locator with every `exact: false` removed (exact matching, the rail default). */
export function tighten(l: Locator): Locator {
  const { exact: _e, within, frame, ...rest } = l;
  return { ...rest, ...(within ? { within: tighten(within) } : {}), ...(frame ? { frame: tighten(frame) } : {}) };
}
