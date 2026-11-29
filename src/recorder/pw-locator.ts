/**
 * Playwright recorder locator (its "jsonl" language) → rail Locator (rail-spec.md 2).
 *
 * Playwright's generator guarantees the locator was unique when it was generated, with its own matching
 * rules: names and texts default to case-insensitive substring matching (`exact: false`). The faithful
 * conversion therefore keeps `exact: false`; record.ts tightens it to exact matching when Playwright
 * confirms that still finds the same single element.
 *
 * A chain `A >> B` (B inside A) becomes `{ ...B, within: A }`. Forms rails do not support
 * (nth / first / last, filters, frames, alt / title, xpath, role attributes) are reported, not approximated.
 */
import type { Locator } from '../spec/types.js';

export interface PwLocator {
  kind: string;
  body: unknown;
  options?: { name?: unknown; exact?: unknown; attrs?: unknown; includeHidden?: unknown };
  next?: PwLocator;
}

export type Converted = { locator: Locator; loose: boolean } | { problem: string };

const MAX_DEPTH = 3;

function segment(l: PwLocator): { loc: Locator; loose: boolean } | string {
  const o = l.options ?? {};
  const loose = o.exact !== true;
  const text = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined);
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
    case 'text': {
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
      const v = text(l.body);
      if (!v) return '空选择器';
      if (/^(xpath=|\/\/|\.\.)/.test(v) || v.includes('internal:') || v.includes('>>')) return `选择器 ${v}`;
      return { loc: { css: v.replace(/^css=/, '') }, loose: false };
    }
    default:
      return `Playwright 定位方式 ${l.kind}`;
  }
}

export function fromPlaywrightLocator(pw: unknown): Converted {
  const chain: PwLocator[] = [];
  for (let l = pw as PwLocator | undefined; l; l = l.next) {
    if (typeof l !== 'object' || typeof l.kind !== 'string') return { problem: '格式不正确' };
    chain.push(l);
    if (chain.length > MAX_DEPTH) return { problem: `链式定位超过 ${MAX_DEPTH} 层` };
  }
  if (!chain.length) return { problem: '没有定位器' };
  let out: Locator | undefined;
  let loose = false;
  for (const l of chain) {
    const s = segment(l);
    if (typeof s === 'string') return { problem: `rail 不支持${s}` };
    loose ||= s.loose;
    out = out ? { ...s.loc, within: out } : s.loc;
  }
  const locator = out as Locator;
  if (JSON.stringify(locator).includes('{{')) return { problem: '定位器文字中含有 "{{"' };
  return { locator, loose };
}

/** The same locator with every `exact: false` removed (exact matching, the rail default). */
export function tighten(l: Locator): Locator {
  const { exact: _e, within, ...rest } = l;
  return within ? { ...rest, within: tighten(within) } : rest;
}
