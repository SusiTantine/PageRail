/**
 * Red team, confirmation windows (docs/redteam-report.md): what the person sees must be what will run.
 * RT-xx tests fail until that finding is fixed; "control" tests pass before and after.
 */
import { type Browser, type Page, chromium } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { reviewApprovals } from '../../src/confirm/approval-window.js';
import { confirmTrialInPage } from '../../src/confirm/trial-confirm.js';
import { RLO, ZWJ, mkRail, openWorld } from './harness.js';

let w: ReturnType<typeof openWorld>;
beforeEach(() => {
  w = openWorld();
});
afterEach(() => w.close());

/** Record one destructive call per parameter set, open the review window and pass it to `look`. */
async function review(sets: Array<Record<string, unknown>>, look: (p: Page, ids: string[]) => Promise<void>): Promise<void> {
  const call = w.serve(mkRail('demo_delete', 'destructive'));
  const ids: string[] = [];
  for (const s of sets) ids.push((await call('demo_delete', s)).approval!.id);
  await open((p) => look(p, ids));
}
/** Open the review window on what is pending. */
async function open(look: (p: Page) => Promise<void>): Promise<void> {
  let opened!: (p: Page) => void;
  const page = new Promise<Page>((res) => (opened = res));
  const done = reviewApprovals(w.store, { headless: true, lingerMs: 0, onPage: opened });
  const p = await page;
  try {
    await p.locator('[data-item]').first().waitFor();
    await look(p);
  } finally {
    await p.close();
    await done;
  }
}
/** The parameter table as rendered (innerText: collapsed white space is gone, as on screen). */
const paramsOf = (p: Page, id: string) => p.locator(`[data-item="${id}"] table`).innerText();

describe('approval window', () => {
  it('control: different visible values look different', async () => {
    await review([{ title: 'admin' }, { title: 'guest' }], async (p, [a, b]) => {
      expect(await paramsOf(p, a!)).not.toBe(await paramsOf(p, b!));
    });
  });

  it('RT-01: invisible characters are shown as escapes', async () => {
    await review([{ title: `ad${ZWJ}min` }], async (p, [a]) => {
      const text = await paramsOf(p, a!);
      expect(text).not.toMatch(/\p{Cf}/u);
      expect(text).toMatch(/200D/i);
    });
  });

  it('RT-01: values that differ only in white space look different', async () => {
    await review([{ title: 'a b' }, { title: 'a  b' }], async (p, [a, b]) => {
      expect(await paramsOf(p, a!)).not.toBe(await paramsOf(p, b!));
    });
  });

  it('RT-01: the result of the earlier call (text from the website) is escaped too', async () => {
    const call = w.serve(mkRail('demo_create', 'write'));
    w.exec.data = { note: `x${RLO}y` };
    await call('demo_create', { title: 't' });
    const id = (await call('demo_create', { title: 't' })).approval!.id;
    await open(async (p) => {
      const text = await p.locator(`[data-item="${id}"] li`).innerText();
      expect(text).toContain('202E');
      expect(text).not.toMatch(/\p{Cf}/u);
    });
  });

  it('RT-06: operations that differ only in a sensitive value can be told apart, without showing it', async () => {
    await review([{ title: 't', pin: 'account-one' }, { title: 't', pin: 'account-two' }], async (p, [a, b]) => {
      expect(await p.locator('body').innerText()).not.toContain('account-one');
      expect(await paramsOf(p, a!)).not.toBe(await paramsOf(p, b!));
    });
  });

  it('control (doubt 8): one stray click or key press approves nothing', async () => {
    await review([{ title: 'a' }, { title: 'b' }], async (p, ids) => {
      expect(await p.evaluate(() => (globalThis as unknown as { document: { activeElement: { tagName: string } } }).document.activeElement.tagName)).toBe('BODY');
      await p.keyboard.press('Enter');
      await p.keyboard.press('Space');
      await p.locator('#all-approve').dblclick();
      await p.waitForTimeout(500);
      expect(ids.map((id) => w.store.getApproval(id)?.status)).toEqual(['pending', 'pending']);
    });
  });
});

describe('trial window', () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  });
  afterAll(() => browser.close());

  it('RT-09: the agent-written data source is escaped', async () => {
    const page = await browser.newPage();
    const done = confirmTrialInPage(page, { rail: mkRail('demo_create', 'write'), params: { title: 't' }, startedBy: 'agent', source: `row 1 ${RLO}drow` }, 20_000);
    await page.locator('#go:enabled').waitFor();
    const text = await page.locator('#source').innerText();
    await page.close();
    await done;
    expect(text).toContain('row 1');
    expect(text).not.toMatch(/\p{Cf}/u);
  });
});
