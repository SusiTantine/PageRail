/** Expectations (rail-spec.md 4) on top of the playwright library API (not @playwright/test). */
import type { Page, Response } from 'playwright';
import { RailError } from '../errors.js';
import { normalize } from '../spec/normalize.js';
import { compileRailRegex } from '../spec/regex.js';
import { render } from '../spec/template.js';
import type { Expect, MatchMode, StatusSpec } from '../spec/types.js';
import { describeLocator, toLocator } from '../browser/locator.js';

const POLL_MS = 100;

export interface StepRuntime {
  page: Page;
  values: Record<string, unknown>;
  /** Absolute deadline (epoch ms) shared by the action and all expectations of the step. */
  deadline: number;
  /** All main-frame navigation URLs of the call so far. */
  navigations: string[];
  /** navigations.length when the step's action started. */
  navStart: number;
  stepIndex: number;
  label: string;
  /** Called on every poll; throws to abort (e.g. domain violation). */
  guard: () => void;
}

const remaining = (rt: StepRuntime) => Math.max(0, rt.deadline - Date.now());
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Transient errors while the page navigates; polling simply retries. */
function isTransient(e: unknown): boolean {
  const m = (e as Error)?.message ?? '';
  return /Execution context was destroyed|Target page, context or browser has been closed|frame was detached|Timeout \d+ms exceeded/i.test(m);
}

async function poll(rt: StepRuntime, describe: string, check: () => Promise<boolean>): Promise<void> {
  for (;;) {
    rt.guard();
    try {
      if (await check()) return;
    } catch (e) {
      if (e instanceof RailError) throw e;
      if (/strict mode violation/i.test((e as Error).message)) {
        throw new RailError('LOCATOR_AMBIGUOUS', `${rt.label}: ${describe} matched more than one element`, rt.stepIndex);
      }
      if (!isTransient(e)) throw e;
    }
    if (Date.now() >= rt.deadline) {
      throw new RailError('ASSERTION_FAILED', `${rt.label}: expect.${describe} not satisfied in time`, rt.stepIndex);
    }
    await sleep(Math.min(POLL_MS, remaining(rt)));
  }
}

function compare(actual: string | null, mode: MatchMode | undefined, equals?: string, contains?: string): boolean {
  if (actual === null) return false;
  const a = mode === 'exact' ? actual : normalize(actual);
  if (equals !== undefined) return a === (mode === 'exact' ? equals : normalize(equals));
  if (contains !== undefined) return a.includes(mode === 'exact' ? contains : normalize(contains));
  return false;
}

function statusMatches(status: number, spec: StatusSpec | undefined): boolean {
  const items = spec === undefined ? ['2xx', '3xx'] : Array.isArray(spec) ? spec : [spec];
  return items.some((s) => (typeof s === 'number' ? s === status : Math.floor(status / 100) === Number(s[0])));
}

/**
 * Arm the `response` expectation *before* the action runs (rail-spec.md 4.1).
 * Returns a function that awaits and checks it after the action.
 */
export function armResponse(rt: StepRuntime, exp: Expect | undefined): (() => Promise<void>) | null {
  const spec = exp?.response;
  if (!spec) return null;
  const re = compileRailRegex(spec.url_matches);
  const waiting: Promise<Response | Error> = rt.page
    .waitForResponse((r) => (!spec.method || r.request().method() === spec.method) && re.test(r.url()), {
      timeout: remaining(rt),
    })
    .catch((e: Error) => e); // never leave an unhandled rejection if the action throws
  return async () => {
    const r = await waiting;
    if (r instanceof Error) {
      throw new RailError('ASSERTION_FAILED', `${rt.label}: expect.response ${spec.method ?? ''} /${spec.url_matches}/ not observed in time`, rt.stepIndex);
    }
    if (!statusMatches(r.status(), spec.status)) {
      throw new RailError('ASSERTION_FAILED', `${rt.label}: expect.response /${spec.url_matches}/ returned status ${r.status()}`, rt.stepIndex);
    }
  };
}

/**
 * Check every non-response expectation. `actionStep` selects the url_matches semantics:
 * on action steps it requires a main-frame navigation after the action started (rail-spec.md 4.2).
 */
export async function checkExpect(rt: StepRuntime, exp: Expect, actionStep: boolean): Promise<void> {
  const { page, values } = rt;
  const lit = (s: string) => render(s, values, 'literal');
  const opt = (s: string | undefined) => (s === undefined ? undefined : lit(s));

  if (exp.url_matches !== undefined) {
    const re = compileRailRegex(exp.url_matches);
    await poll(rt, `url_matches /${exp.url_matches}/`, async () =>
      actionStep ? rt.navigations.slice(rt.navStart).some((u) => re.test(u)) : re.test(page.url()),
    );
  }
  if (exp.visible) {
    const loc = toLocator(page, exp.visible, values);
    await poll(rt, `visible ${describeLocator(exp.visible)}`, () => loc.isVisible());
  }
  if (exp.hidden) {
    const loc = toLocator(page, exp.hidden, values);
    await poll(rt, `hidden ${describeLocator(exp.hidden)}`, async () => (await loc.count()) === 0 || !(await loc.isVisible()));
  }
  if (exp.text) {
    const t = exp.text;
    const loc = toLocator(page, t.locator, values);
    const want = t.equals !== undefined ? `equals "${t.equals}"` : `contains "${t.contains}"`;
    await poll(rt, `text ${describeLocator(t.locator)} ${want}`, async () =>
      compare(await loc.innerText({ timeout: Math.min(1000, remaining(rt)) }), t.match, opt(t.equals), opt(t.contains)),
    );
  }
  if (exp.text_visible !== undefined) {
    const loc = page.getByText(lit(exp.text_visible)).filter({ visible: true });
    await poll(rt, `text_visible "${exp.text_visible}"`, async () => (await loc.count()) > 0);
  }
  if (exp.title) {
    const t = exp.title;
    await poll(rt, 'title', async () => compare(await page.title(), t.match, opt(t.equals), opt(t.contains)));
  }
  if (exp.value) {
    const v = exp.value;
    const loc = toLocator(page, v.locator, values);
    await poll(rt, `value ${describeLocator(v.locator)} equals "${v.equals}"`, async () =>
      compare(await loc.inputValue({ timeout: Math.min(1000, remaining(rt)) }), v.match, lit(v.equals)),
    );
  }
  if (exp.checked) {
    const c = exp.checked;
    const loc = toLocator(page, c.locator, values);
    await poll(rt, `checked ${describeLocator(c.locator)}`, async () => (await loc.isChecked({ timeout: Math.min(1000, remaining(rt)) })) === c.equals);
  }
  if (exp.enabled) {
    const c = exp.enabled;
    const loc = toLocator(page, c.locator, values);
    await poll(rt, `enabled ${describeLocator(c.locator)}`, async () => (await loc.isEnabled({ timeout: Math.min(1000, remaining(rt)) })) === c.equals);
  }
  if (exp.attribute) {
    const a = exp.attribute;
    const loc = toLocator(page, a.locator, values);
    const re = a.matches !== undefined ? compileRailRegex(a.matches) : null;
    await poll(rt, `attribute ${a.name} of ${describeLocator(a.locator)}`, async () => {
      const v = await loc.getAttribute(a.name, { timeout: Math.min(1000, remaining(rt)) });
      if (v === null) return false;
      return re ? re.test(v) : compare(v, a.match, opt(a.equals));
    });
  }
  if (exp.count) {
    const c = exp.count;
    const loc = toLocator(page, c.locator, values);
    await poll(rt, `count ${describeLocator(c.locator)} equals ${c.equals}`, async () => (await loc.count()) === c.equals);
  }
}
