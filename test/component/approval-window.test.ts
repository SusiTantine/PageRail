/**
 * Batch approval review (`pagerail review`, src/confirm/approval-window.ts) with a real browser: calls
 * that need approval are only recorded; after the batch one window lists them all; the person decides per
 * operation, and only their clicks count.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecControl, ExecInput, ExecResult } from '../../src/executor/executor.js';
import { reviewApprovals } from '../../src/confirm/approval-window.js';
import { Gateway, type RailExecutor } from '../../src/gateway/gateway.js';
import { type CompiledRail, compileRailObject } from '../../src/spec/compile.js';
import { openDb } from '../../src/store/db.js';
import { Store } from '../../src/store/store.js';

function mkRail(name: string, risk: 'write' | 'destructive', extra: Record<string, unknown> = {}): CompiledRail {
  return compileRailObject({
    name,
    description: name,
    risk,
    allowed_origins: ['http://localhost:1'],
    params: {
      type: 'object',
      required: ['title'],
      properties: { title: { type: 'string', maxLength: 50 }, token: { type: 'string', maxLength: 50, 'x-sensitive': true } },
    },
    steps: [{ goto: '/x' }, { click: { role: 'button', name: 'Save' }, commit: true, expect: { response: { url_matches: '/save' } } }],
    ...extra,
  });
}
const RAILS = new Map(
  [
    mkRail('demo_create', 'write', { idempotency: { key: ['{{title}}'], window: '10m' } }),
    mkRail('demo_short', 'write', { idempotency: { key: ['{{title}}'], window: '4s' } }),
    mkRail('demo_delete', 'destructive'),
  ].map((r) => [r.doc.name, r]),
);

class FakeExecutor implements RailExecutor {
  runs = 0;
  async run(_input: ExecInput, ctl: ExecControl): Promise<ExecResult> {
    this.runs++;
    if (!ctl.onCommitting()) return { ok: false, error: { code: 'INTERNAL', detail: 'lease lost' }, committed: false, stepsDone: 1, blockedRequests: [] };
    return { ok: true, data: { post_id: 41 + this.runs }, committed: true, stepsDone: 2, blockedRequests: [] };
  }
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

type Doc = { document: { querySelector(s: string): { click(): void } } };

function setup() {
  const store = new Store(openDb(join(mkdtempSync(join(tmpdir(), 'pagerail-aw-')), 'state.db')), 'proc-A', { leaseMs: 15_000 });
  const exec = new FakeExecutor();
  const gw = new Gateway(RAILS, store, exec, () => undefined, null, { pollMs: 10, queueWaitMs: 1_000 });
  cleanups.push(() => gw.close());
  const call = (rail: string, params: Record<string, unknown>) => gw.call({ rail, params, origin: 'mcp' });
  /** Start a review round; `page()` resolves with its window once the list is shown. */
  const review = () => {
    let resolvePage!: (p: Page) => void;
    const opened = new Promise<Page>((res) => (resolvePage = res));
    const result = reviewApprovals(store, { headless: true, lingerMs: 0, onPage: resolvePage });
    const page = async () => {
      const p = await opened;
      await p.locator('[data-item]').first().waitFor();
      return p;
    };
    return { result, page };
  };
  const item = (p: Page, id: string) => p.locator(`[data-item="${id}"]`);
  const choose = (p: Page, id: string, label: '同意' | '拒绝' | '暂不处理') => item(p, id).getByRole('button', { name: label, exact: true }).click();
  return { store, exec, call, review, item, choose };
}

describe('batch approval review', () => {
  it('collects approvals during the batch, then the person decides each one in a single window', async () => {
    const { store, exec, call, review, item, choose } = setup();
    expect(await reviewApprovals(store, { headless: true })).toEqual({ outcome: 'none', items: [] }); // nothing pending: no window

    // the batch: one duplicate, two destructive calls; nothing is executed
    const first = await call('demo_create', { title: 'dup', token: 'secret-1' });
    const dup = (await call('demo_create', { title: 'dup', token: 'secret-1' })).approval?.id as string;
    const delA = (await call('demo_delete', { title: 'a' })).approval?.id as string;
    const delB = (await call('demo_delete', { title: 'b' })).approval?.id as string;
    expect(exec.runs).toBe(1);

    // end of the batch: the agent runs `pagerail review`
    const round = review();
    const p = await round.page();
    expect(await p.locator('#summary').textContent()).toBe('共 3 项待审批：重复操作 1 项，破坏性操作 2 项');
    expect(await p.locator('[data-item]').count()).toBe(3);
    expect(await p.locator('body').textContent()).not.toContain('secret-1'); // sensitive parameter redacted
    expect(await item(p, dup).textContent()).toContain('已成功');
    expect(await item(p, dup).textContent()).toContain('"post_id":42');

    // a script can neither choose nor submit
    await p.evaluate((id) => {
      const d = (globalThis as unknown as Doc).document;
      d.querySelector(`[data-item="${id}"] .choices .approve`).click();
      d.querySelector('#submit').click();
    }, delA);
    await p.waitForTimeout(500);
    expect(store.getApproval(delA)?.status).toBe('pending');

    // the person: approve the duplicate and A, deny B... then changes their mind on A
    await choose(p, dup, '同意');
    await choose(p, delA, '同意');
    await choose(p, delB, '拒绝');
    await choose(p, delA, '暂不处理');
    await p.locator('#submit').click();
    const r = await round.result; // the round ends with the submit
    expect(r.outcome).toBe('submitted');
    expect(Object.fromEntries(r.items.map((i) => [i.approval_id, i.status]))).toEqual({ [dup]: 'approved', [delA]: 'pending', [delB]: 'denied' });
    expect(r.items.find((i) => i.approval_id === dup)?.params).toEqual({ title: 'dup', token: '***' });
    expect(JSON.parse(store.getApproval(dup)?.waived_call_ids ?? '[]')).toEqual([first.call_id]);
    expect(p.isClosed()).toBe(true);

    // the agent retries what was approved; the denied one is refused; A keeps waiting
    expect((await call('demo_create', { title: 'dup', token: 'secret-1', _approval_id: dup })).status).toBe('SUCCEEDED');
    expect((await call('demo_delete', { title: 'b' })).error?.code).toBe('APPROVAL_DENIED');
    expect((await call('demo_delete', { title: 'a', _approval_id: delA })).status).toBe('PENDING_APPROVAL');
    expect(exec.runs).toBe(2);

    // the next round shows only what is still pending
    const next = review();
    const p2 = await next.page();
    expect(await p2.locator('[data-item]').count()).toBe(1);
    await choose(p2, delA, '同意');
    await p2.locator('#submit').click();
    expect((await next.result).items).toEqual([expect.objectContaining({ approval_id: delA, status: 'approved' })]);
  });

  it('asks again, in the same window, when the conflicts changed while the person was reviewing', async () => {
    const { store, call, review, choose } = setup();
    await call('demo_short', { title: 'q' });
    const id = (await call('demo_short', { title: 'q' })).approval?.id as string; // collides within the 4 s window
    const round = review();
    const p = await round.page();
    expect(await p.locator(`[data-item="${id}"]`).textContent()).toContain('已成功');
    // wait until the earlier call no longer collides
    const a = store.getApproval(id)!;
    for (let i = 0; i < 100 && store.liveConflicts(a, Date.now()).length; i++) await p.waitForTimeout(100);
    await choose(p, id, '同意');
    await p.locator('#submit').click();
    await p.locator(`[data-item="${id}"] .notice`).filter({ hasText: '有了变化' }).waitFor();
    expect(store.getApproval(id)?.status).toBe('pending');
    expect(await p.locator(`[data-item="${id}"]`).textContent()).toContain('当前已没有冲突的调用');
    await choose(p, id, '同意');
    await p.locator('#submit').click();
    expect((await round.result).items).toEqual([expect.objectContaining({ approval_id: id, status: 'approved' })]);
    expect(store.getApproval(id)).toMatchObject({ status: 'approved', waived_call_ids: '[]' });
  });

  it('shows a duplicate that appeared after the approval was asked for: nothing is waived unseen', async () => {
    const { store, call, review, item, choose } = setup();
    // the same destructive call twice: the first one's approval is granted, the second is asked for before it runs
    const first = (await call('demo_delete', { title: 'order-1' })).approval?.id as string;
    expect(store.approve(first, [], Date.now())).toBe(true);
    const asked = await call('demo_delete', { title: 'order-1' });
    const second = asked.approval?.id as string;
    expect(asked.approval?.reasons).toEqual(['destructive']);
    const done = await call('demo_delete', { title: 'order-1', _approval_id: first });
    expect(done.status).toBe('SUCCEEDED');

    const round = review();
    const p = await round.page();
    expect(await p.locator('#summary').textContent()).toBe('共 1 项待审批：破坏性操作 1 项，重复操作 1 项');
    const text = await item(p, second).textContent();
    expect(text).toContain('破坏性操作');
    expect(text).toContain('重复操作');
    expect(text).toContain('已成功');
    expect(text).toContain(done.call_id);
    await choose(p, second, '同意');
    await p.locator('#submit').click();
    await round.result;
    expect(JSON.parse(store.getApproval(second)?.waived_call_ids ?? '[]')).toEqual([done.call_id]);
  });

  it('closing the window decides nothing', async () => {
    const { store, call, review } = setup();
    const id = (await call('demo_delete', { title: 'z' })).approval?.id as string;
    const round = review();
    await (await round.page()).close();
    expect(await round.result).toMatchObject({ outcome: 'closed', items: [{ approval_id: id, status: 'pending' }] });
    expect(store.getApproval(id)?.status).toBe('pending');
  });

  it('the command prints JSON and opens nothing when no approval is pending', () => {
    const home = mkdtempSync(join(tmpdir(), 'pagerail-home-'));
    const out = execFileSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'src/cli/index.ts', 'review'], {
      env: { ...process.env, PAGERAIL_HOME: home }, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    });
    expect(JSON.parse(out.trim().split('\n').at(-1) ?? '')).toEqual({ outcome: 'none', items: [], message: '目前没有待审批的操作。' });
  });
});
