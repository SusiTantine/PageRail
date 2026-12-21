/**
 * Red team, confirmation windows (docs/redteam-report.md): what the person sees must be what will run.
 * RT-xx tests fail until that finding is fixed; "control" tests pass before and after.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { type Browser, type Page, chromium } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { reviewApprovals } from '../../src/confirm/approval-window.js';
import { confirmTrialInPage } from '../../src/confirm/trial-confirm.js';
import { openValues, sealValues } from '../../src/local/local-key.js';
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

  const reveal = (p: Page, id: string) => p.locator(`[data-item="${id}"] .reveal`);
  /** state.db as it is on disk, with its write-ahead log. */
  const onDisk = () => [w.dbFile, `${w.dbFile}-wal`].filter((f) => existsSync(f)).map((f) => readFileSync(f, 'latin1')).join('');
  const sealedOf = (id: string) => (JSON.parse(w.store.getApproval(id)!.sealed!) as { data: string }).data;

  it('RT-06: a sensitive value is hidden, and shown on the person\'s click, so operations can be told apart', async () => {
    await review([{ title: 't', pin: 'account-one' }, { title: 't', pin: 'account  two' }], async (p, [a, b]) => {
      expect(await paramsOf(p, a!)).toContain('此值已隐藏，点击查看');
      expect(await p.content()).not.toContain('account');
      // a script's click does not count
      await p.evaluate(() => (globalThis as unknown as { document: { querySelectorAll(s: string): Array<{ click(): void }> } }).document.querySelectorAll('.reveal').forEach((x) => x.click()));
      await p.waitForTimeout(200);
      expect(await p.content()).not.toContain('account');
      await reveal(p, a!).click();
      await p.getByText('account-one').waitFor();
      expect(await paramsOf(p, b!)).not.toContain('account');
      await reveal(p, b!).click();
      await p.getByText('account␣␣two').waitFor(); // displayed as every other value
    });
  });

  it('RT-06: a plain parameter cannot pose as a hidden one', async () => {
    await review([{ title: '***' }], async (p, [a]) => {
      expect(await paramsOf(p, a!)).toBe('title\t***');
      expect(await reveal(p, a!).count()).toBe(0);
    });
  });

  it('RT-06: the value is in no result, log or file, and the encrypted copy goes once it is decided', async () => {
    const call = w.serve(mkRail('demo_delete', 'destructive'));
    const results = [await call('demo_delete', { title: 'a', pin: 'top-secret' }), await call('demo_delete', { title: 'b', pin: 'top-secret' })];
    const ids = results.map((r) => r.approval!.id);
    const sealed = ids.map(sealedOf);
    for (const s of sealed) expect(onDisk()).toContain(s);
    const lines: string[] = [];
    let page!: (p: Page) => void;
    const opened = new Promise<Page>((res) => (page = res));
    const done = reviewApprovals(w.store, { headless: true, lingerMs: 0, onPage: page, log: (l) => lines.push(l) });
    const p = await opened;
    await reveal(p, ids[0]!).click();
    await p.getByText('top-secret').waitFor();
    await p.locator(`[data-item="${ids[0]}"]`).getByRole('button', { name: '同意', exact: true }).click();
    await p.locator(`[data-item="${ids[1]}"]`).getByRole('button', { name: '拒绝', exact: true }).click();
    await p.locator('#submit').click();
    const result = await done;
    expect(result.items.map((i) => i.status)).toEqual(['approved', 'denied']);
    const audit = readdirSync(w.auditDir).map((f) => readFileSync(join(w.auditDir, f), 'utf8'));
    expect(JSON.stringify([results, result, lines, audit])).not.toContain('top-secret');
    expect(ids.map((id) => w.store.getApproval(id)!.sealed)).toEqual([null, null]);
    expect(onDisk()).not.toContain('top-secret');
    for (const s of sealed) expect(onDisk()).not.toContain(s);
  });

  it('RT-06: the encrypted copy goes when the approval expires or the rail changes', async () => {
    const call = w.serve(mkRail('demo_delete', 'destructive'));
    const id = (await call('demo_delete', { title: 'a', pin: 'x' })).approval!.id;
    const first = sealedOf(id);
    w.store.recoverExpired(Date.now() + w.store.opts.pendingTtlMs + 1);
    expect(w.store.getApproval(id)).toMatchObject({ status: 'expired', sealed: null });
    const next = (await call('demo_delete', { title: 'a', pin: 'x' })).approval!.id;
    const second = sealedOf(next);
    w.store.expireApprovalsForRail('demo_delete', Date.now());
    expect(w.store.getApproval(next)!.sealed).toBeNull();
    for (const s of [first, second]) expect(onDisk()).not.toContain(s);
  });

  it('RT-06: without a key the value is not stored, and the window says it cannot be checked', async () => {
    const call = w.serveWith({ seal: (v, id) => sealValues(v, id, () => { throw new Error('no credential store'); }) }, mkRail('demo_delete', 'destructive'));
    const id = (await call('demo_delete', { title: 'a', pin: 'x' })).approval!.id;
    expect(w.store.getApproval(id)!.sealed).toBeNull();
    await open(async (p) => {
      expect(await paramsOf(p, id)).toContain('无法核对');
      expect(await reveal(p, id).count()).toBe(0);
    });
  });

  it('RT-06: an encrypted value moved to another approval does not open', async () => {
    const sealed = sealValues({ pin: 'x' }, 'AAAAAAAA')!;
    expect(openValues(sealed, 'AAAAAAAA')).toEqual({ pin: 'x' });
    expect(openValues(sealed, 'BBBBBBBB')).toBeNull();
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
