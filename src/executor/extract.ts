/** Output extraction (rail-spec.md 5). */
import type { Locator as PwLocator, Page } from 'playwright';
import { RailError } from '../errors.js';
import { normalize, truncateGraphemes } from '../spec/normalize.js';
import { compileRailRegex } from '../spec/regex.js';
import type { Extractor, ScalarExtractor } from '../spec/types.js';
import { describeLocator, toLocator } from '../browser/locator.js';

export interface ExtractContext {
  page: Page;
  values: Record<string, unknown>;
  /** How long a required field may wait for its element to appear. */
  waitMs: number;
}

const isStrict = (e: unknown) => /strict mode violation/i.test((e as Error)?.message ?? '');

export async function extractOutput(
  ctx: ExtractContext,
  fields: Record<string, Extractor>,
): Promise<Record<string, unknown>> {
  const data: Record<string, unknown> = {};
  for (const [name, ex] of Object.entries(fields)) {
    if (ex.from === 'list') {
      const rows = toLocator(ctx.page, ex.each, ctx.values);
      const n = await rows.count();
      const items: Record<string, unknown>[] = [];
      for (let i = 0; i < Math.min(n, ex.max_items); i++) {
        const row = rows.nth(i);
        const item: Record<string, unknown> = {};
        for (const [fname, f] of Object.entries(ex.fields)) await extractScalar(ctx, fname, f, item, row, `${name}[${i}].${fname}`);
        items.push(item);
      }
      data[name] = items;
      if (n > ex.max_items) data[`${name}_truncated`] = true;
      continue;
    }
    await extractScalar(ctx, name, ex, data, null, name);
  }
  return data;
}

async function extractScalar(
  ctx: ExtractContext,
  name: string,
  f: ScalarExtractor,
  into: Record<string, unknown>,
  row: PwLocator | null,
  label: string,
): Promise<void> {
  const type = f.type ?? (f.from === 'count' ? 'integer' : 'string');
  let raw: string | number | null;

  if (f.from === 'url') {
    raw = capture(ctx.page.url(), f.capture, label);
  } else if (f.from === 'count') {
    raw = await toLocator(row ?? ctx.page, f.locator, ctx.values).count();
  } else {
    // text / attribute: the row itself when no locator is given inside a list
    const loc = f.locator ? toLocator(row ?? ctx.page, f.locator, ctx.values) : row;
    if (!loc) throw new RailError('INTERNAL', `output ${label}: missing locator`);
    const desc = f.locator ? describeLocator(f.locator) : 'row';
    const present = await waitPresent(loc, f.optional ? 0 : ctx.waitMs, label, desc);
    if (!present) {
      if (f.optional) {
        into[name] = null;
        return;
      }
      throw new RailError('OUTPUT_INVALID', `output ${label}: element ${desc} not found`);
    }
    try {
      if (f.from === 'text') raw = await loc.innerText({ timeout: 2000 });
      else {
        const v = await loc.getAttribute(f.name, { timeout: 2000 });
        raw = v === null ? null : f.capture !== undefined ? capture(v, f.capture, label) : v;
      }
    } catch (e) {
      if (isStrict(e)) throw new RailError('LOCATOR_AMBIGUOUS', `output ${label}: ${desc} matched more than one element`);
      throw e;
    }
  }

  if (raw === null) {
    if (f.optional) {
      into[name] = null;
      return;
    }
    throw new RailError('OUTPUT_INVALID', `output ${label}: no value`);
  }
  if (typeof raw === 'number') {
    into[name] = raw;
    return;
  }
  const text = normalize(raw);
  if (type === 'string') {
    const t = truncateGraphemes(text, f.maxLength ?? Number.MAX_SAFE_INTEGER);
    into[name] = t.value;
    if (t.truncated) into[`${name}_truncated`] = true;
    return;
  }
  const ok = type === 'integer' ? /^-?\d+$/.test(text) : /^-?\d+(\.\d+)?$/.test(text);
  const num = Number(text);
  if (!ok || (type === 'integer' && !Number.isSafeInteger(num)) || !Number.isFinite(num)) {
    throw new RailError('OUTPUT_INVALID', `output ${label}: not a valid ${type}`);
  }
  into[name] = num;
}

function capture(s: string, src: string, label: string): string | null {
  const m = compileRailRegex(src).exec(s);
  if (!m) return null;
  const g = m[1];
  if (g === undefined) throw new RailError('OUTPUT_INVALID', `output ${label}: capture group did not participate`);
  return g;
}

/** Wait until the locator has ≥ 1 match (up to waitMs); fail on > 1 (strictness). */
async function waitPresent(loc: PwLocator, waitMs: number, label: string, desc: string): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const n = await loc.count();
    if (n > 1) throw new RailError('LOCATOR_AMBIGUOUS', `output ${label}: ${desc} matched ${n} elements`);
    if (n === 1) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
}
