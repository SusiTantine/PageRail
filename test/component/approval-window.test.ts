/**
 * Approval windows (src/gateway/approval-window.ts) with a real browser: a call that needs approval opens
 * a window; only a real click there approves or denies it, exactly as `pagerail approve` / `deny` would.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecControl, ExecInput, ExecResult } from '../../src/executor/executor.js';
import { ApprovalWindows } from '../../src/gateway/approval-window.js';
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
    mkRail('demo_short', 'write', { idempotency: { key: ['{{title}}'], window: '1s' } }),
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

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function setup() {
  const store = new Store(openDb(join(mkdtempSync(join(tmpdir(), 'pagerail-aw-')), 'state.db')), 'proc-A', { leaseMs: 15_000 });
  const pages: Array<{ id: string; page: Page }> = [];
  const windows = new ApprovalWindows(store, { headless: true, lingerMs: 0, onPage: (id, page) => pages.push({ id, page }) });
  const exec = new FakeExecutor();
  const gw = new Gateway(RAILS, store, exec, () => undefined, null, { pollMs: 10, queueWaitMs: 1_000, onApprovalPending: (id) => windows.show(id) });
  cleanups.push(() => gw.close(), () => windows.close());
  const call = (rail: string, params: Record<string, unknown>) => gw.call({ rail, params, origin: 'mcp' });
  const page = async (n = 0) => {
    for (let i = 0; i < 100 && !pages[n]; i++) await new Promise((r) => setTimeout(r, 50));
    const p = pages[n]?.page;
    if (!p) throw new Error('no approval window');
    await p.locator('#approve:not([disabled])').waitFor(); // enabled only once everything is shown
    return p;
  };
  return { store, windows, exec, call, page, pages };
}

type Doc = { document: { getElementById(id: string): { click(): void } } };

describe('approval windows', () => {
  it('shows a collision with the live conflict; only a real click approves it, waiving exactly what was shown', async () => {
    const { store, windows, exec, call, page, pages } = setup();
    const first = await call('demo_create', { title: 'dup', token: 'secret-1' });
    expect(first.ok).toBe(true);
    const pending = await call('demo_create', { title: 'dup', token: 'secret-1' });
    const id = pending.approval?.id as string;
    expect(pending.error?.code).toBe('COLLISION_PENDING');

    const p = await page();
    expect(await p.locator('#rail').textContent()).toBe('demo_create');
    expect(await p.locator('#params').textContent()).toContain('dup');
    expect(await p.locator('body').textContent()).not.toContain('secret-1'); // sensitive parameter redacted
    expect(await p.locator('#conflicts').textContent()).toContain('已成功');
    expect(await p.locator('#conflicts').textContent()).toContain('"post_id":42');

    // the agent calls again while the window is open: the same window, not a second one
    await call('demo_create', { title: 'dup', token: 'secret-1' });
    expect(pages.map((x) => x.id)).toEqual([id]);

    // a click made by a script is not the person's
    await p.evaluate(() => (globalThis as unknown as Doc).document.getElementById('approve').click());
    await p.waitForTimeout(500);
    expect(store.getApproval(id)?.status).toBe('pending');

    await p.locator('#approve').click();
    await windows.idle();
    const a = store.getApproval(id);
    expect(a?.status).toBe('approved');
    expect(JSON.parse(a?.waived_call_ids ?? '[]')).toEqual([first.call_id]);
    expect((await call('demo_create', { title: 'dup', token: 'secret-1', _approval_id: id })).status).toBe('SUCCEEDED');
    expect(exec.runs).toBe(2);
  });

  it('a denied destructive call is refused afterwards, without running', async () => {
    const { store, windows, exec, call, page } = setup();
    const pending = await call('demo_delete', { title: 'x' });
    const id = pending.approval?.id as string;
    const p = await page();
    expect(await p.locator('#reasons').textContent()).toContain('破坏性操作');
    await p.locator('#deny').click();
    await windows.idle();
    expect(store.getApproval(id)?.status).toBe('denied');
    expect((await call('demo_delete', { title: 'x' })).error?.code).toBe('APPROVAL_DENIED');
    expect(exec.runs).toBe(0);
  });

  it('asks again when the conflicts changed while the window was open', async () => {
    const { store, windows, call, page } = setup();
    await call('demo_short', { title: 'q' });
    const pending = await call('demo_short', { title: 'q' }); // collides within the 1 s window
    const id = pending.approval?.id as string;
    const p = await page();
    expect(await p.locator('#conflicts').textContent()).toContain('已成功');
    await p.waitForTimeout(1200); // the earlier call no longer collides
    await p.locator('#approve').click();
    await p.locator('#notice').filter({ hasText: '有了变化' }).waitFor();
    expect(store.getApproval(id)?.status).toBe('pending');
    expect(await p.locator('#conflicts').textContent()).toContain('当前已没有冲突的调用');
    await p.locator('#approve').click();
    await windows.idle();
    expect(store.getApproval(id)).toMatchObject({ status: 'approved', waived_call_ids: '[]' });
  });

  it('closing the window leaves the approval pending; a retry opens it again', async () => {
    const { store, windows, call, page, pages } = setup();
    const pending = await call('demo_delete', { title: 'z' });
    const id = pending.approval?.id as string;
    await (await page()).close();
    await windows.idle();
    expect(store.getApproval(id)?.status).toBe('pending');
    const again = await call('demo_delete', { title: 'z', _approval_id: id });
    expect(again.status).toBe('PENDING_APPROVAL');
    await page(1);
    expect(pages.map((x) => x.id)).toEqual([id, id]);
  });
});
