/**
 * Enabling a rail (`draft accept`, `rail put`) waits for the person's click in a window
 * (src/confirm/rail-confirm.ts): a script cannot decide, and the page shows the facts, not the agent's notes.
 */
import type { Page } from 'playwright';
import { describe, expect, it } from 'vitest';
import { type RailReview, confirmRail, lineDiff } from '../../src/confirm/rail-confirm.js';
import { compileRailObject } from '../../src/spec/compile.js';

const rail = compileRailObject({
  name: 'demo_delete',
  description: 'delete',
  risk: 'destructive',
  allowed_origins: ['http://localhost:1'],
  params: {
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'integer', minimum: 1, maximum: 1000 }, token: { type: 'string', maxLength: 20, 'x-sensitive': true } },
  },
  steps: [{ goto: '/x/{{id}}' }, { click: { role: 'button', name: 'Delete' }, commit: true, expect: { response: { url_matches: '/delete' } } }],
});

function open(review: Partial<RailReview> = {}) {
  let resolvePage!: (p: Page) => void;
  const opened = new Promise<Page>((res) => (resolvePage = res));
  const outcome = confirmRail(
    { rail, source: 'name: demo_delete\nrisk: destructive\n', startedBy: 'agent', ...review },
    { headless: true, onPage: resolvePage, timeoutMs: 20_000 },
  );
  const page = async () => {
    const p = await opened;
    await p.locator('#go:not([disabled])').waitFor();
    return p;
  };
  return { outcome, page };
}

describe('lineDiff', () => {
  it('marks removed and added lines', () => {
    expect(lineDiff('a\nb\nc', 'a\nB\nc\nd')).toEqual([
      { op: ' ', line: 'a' }, { op: '-', line: 'b' }, { op: '+', line: 'B' }, { op: ' ', line: 'c' }, { op: '+', line: 'd' },
    ]);
  });
});

describe('rail confirmation window', () => {
  it('only a real click on 启用 confirms; a script click does not', async () => {
    const w = open({
      steps: [{ text: '2. click [commit]', facts: ['录制时发出：GET http://localhost:1/delete?id=3 → 302（页面跳转）'], strong: true }],
      warnings: ['D8 something'],
    });
    const p = await w.page();
    const body = (await p.locator('body').textContent()) ?? '';
    expect(body).toContain('启用 rail「demo_delete」');
    expect(body).toContain('破坏性');
    expect(body).toContain('GET http://localhost:1/delete?id=3');
    expect(body).toContain('D8 something');
    expect(body).toContain('敏感');

    await p.locator('#go').evaluate((b) => (b as unknown as { click(): void }).click()); // untrusted
    await p.waitForTimeout(500);
    expect(await p.evaluate(() => (globalThis as { __pagerailDecision?: string }).__pagerailDecision)).toBeUndefined();

    await p.getByRole('button', { name: '启用' }).click();
    expect(await w.outcome).toBe('confirmed');
  }, 60_000);

  it('shows a replacement as a diff, and cancelling or closing writes nothing', async () => {
    const w = open({ previous: 'name: demo_delete\nrisk: write\n' });
    const p = await w.page();
    expect(await p.locator('h1').textContent()).toBe('替换 rail「demo_delete」');
    expect(await p.locator('#source .del').textContent()).toBe('- risk: write');
    expect(await p.locator('#source .add').textContent()).toBe('+ risk: destructive');
    await p.getByRole('button', { name: '取消' }).click();
    expect(await w.outcome).toBe('cancelled');

    const w2 = open();
    await (await w2.page()).close();
    expect(await w2.outcome).toBe('closed');
  }, 60_000);

  it('shows the risk floor and what the agent changed against the recorded skeleton', async () => {
    const w = open({
      floor: { risk: 'destructive', reasons: ['destructive：第 2 个录制操作发出了 GET /wp-admin/post.php（像是删除操作）'] },
      skeleton: { built: 'risk: destructive\nsteps: []\n', agent: 'risk: destructive\ndescription: added\nsteps: []\n' },
    });
    const p = await w.page();
    expect(await p.locator('#floor').textContent()).toBe('destructive');
    expect(await p.locator('#floor-reasons').textContent()).toContain('像是删除操作');
    expect(await p.locator('#skeleton .add').textContent()).toBe('+ description: added');
    await p.close();
    await w.outcome;

    const same = open({ floor: { risk: 'read', reasons: [] }, skeleton: { built: 'a: 1\n', agent: 'a: 1\n' } });
    const q = await same.page();
    expect(await q.locator('#floor').textContent()).toContain('没有看到写请求');
    expect(await q.locator('#skeleton').textContent()).toBe('（没有改动）');
    await q.close();
    await same.outcome;
    // rail put has neither: the sections are left out
    const put = open();
    const r = await put.page();
    expect(await r.locator('#floor-box').count()).toBe(0);
    expect(await r.locator('#skel-box').count()).toBe(0);
    await r.close();
    await put.outcome;
  }, 60_000);

  it('shows control and bidi characters escaped', async () => {
    const w = open({ source: 'description: "safe\u202Eevil"\n' });
    const p = await w.page();
    expect(await p.locator('#source').textContent()).toContain('\\u202E');
    await p.close();
    await w.outcome;
  }, 60_000);
});
