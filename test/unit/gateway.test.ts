import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecControl, ExecInput, ExecResult, ExecSession } from '../../src/executor/executor.js';
import type { AuditEntry, AuditLog } from '../../src/gateway/audit.js';
import { Gateway, type GatewayOptions, type ProfileResolver, type RailExecutor, callOutcome } from '../../src/gateway/gateway.js';
import { paths } from '../../src/local/paths.js';
import { profileResolver } from '../../src/runtime.js';
import { parseCallParams } from '../../src/gateway/params.js';
import type { CallResult } from '../../src/gateway/result.js';
import { type CompiledRail, compileRailObject } from '../../src/spec/compile.js';
import { openDb } from '../../src/store/db.js';
import { Store } from '../../src/store/store.js';

// ------------------------------------------------------------------ fixtures

const saveStep = { click: { role: 'button', name: 'Save' }, commit: true, expect: { response: { url_matches: '/save' } } };
function mkRail(name: string, risk: 'read' | 'write' | 'destructive', extra: Record<string, unknown> = {}): CompiledRail {
  return compileRailObject({
    name,
    description: name,
    risk,
    allowed_origins: ['http://localhost:1'],
    params: { type: 'object', required: ['title'], properties: { title: { type: 'string', maxLength: 50 } } },
    steps: [{ goto: '/x?t={{title}}' }, ...(risk === 'read' ? [] : [saveStep])],
    ...extra,
  });
}
const RAILS = new Map(
  [
    mkRail('demo_create', 'write', { idempotency: { key: ['{{title}}'], window: '10m' } }),
    mkRail('demo_short', 'write', { idempotency: { key: ['{{title}}'], window: '1s' } }),
    mkRail('demo_delete', 'destructive'),
    mkRail('demo_delete_keyed', 'destructive', {
      idempotency: { key: ['{{title}}'], window: '10m' },
      params: { type: 'object', required: ['title', 'note'], properties: { title: { type: 'string', maxLength: 50 }, note: { type: 'string', maxLength: 50 } } },
    }),
    mkRail('demo_read', 'read'),
    mkRail('demo_limited', 'read', { rate_limit: { max: 2, per: '1m' } }),
    mkRail('demo_upload', 'write', { steps: [{ goto: '/x' }, { upload: { label: 'File' }, files: ['{{title}}'], commit: true }, saveStep] }),
    mkRail('demo_quick', 'read', { timeouts: { step: '1s', call: '1s' } }),
    mkRail('demo_path', 'read', { steps: [{ goto: '/users/{{title}}/profile' }] }),
  ].map((r) => [r.doc.name, r]),
);

type Behavior = (input: ExecInput, ctl: ExecControl) => Promise<ExecResult>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Stand-in for the batch's shared browser context: counts how often it was closed. */
class FakeSession implements ExecSession {
  closes = 0;
  async close(): Promise<void> {
    this.closes++;
  }
}

/** Fake executor: optionally commits, waits, then succeeds or fails as configured. */
class FakeExecutor implements RailExecutor {
  runs: Array<{ rail: string; start: number; end: number; session: ExecSession | undefined }> = [];
  sessions: FakeSession[] = [];
  openSession(): FakeSession {
    const s = new FakeSession();
    this.sessions.push(s);
    return s;
  }
  behavior: Behavior = async (input, ctl) => {
    const commits = input.rail.doc.steps.some((s) => s.commit);
    if (commits && !ctl.onCommitting()) return { ok: false, error: { code: 'INTERNAL', detail: 'lease lost' }, committed: false, stepsDone: 1, blockedRequests: [] };
    await sleep(this.delayMs);
    return { ok: true, data: {}, committed: commits, stepsDone: 2, blockedRequests: [] };
  };
  delayMs = 0;
  async run(input: ExecInput, ctl: ExecControl, session?: ExecSession): Promise<ExecResult> {
    const start = Date.now();
    try {
      return await this.behavior(input, ctl);
    } finally {
      this.runs.push({ rail: input.rail.doc.name, start, end: Date.now(), session });
    }
  }
}

const gateways: Gateway[] = [];
afterEach(() => {
  for (const g of gateways.splice(0)) g.close();
});

function setup(opts: Partial<GatewayOptions> = {}, dbFile?: string, owner = 'proc-A') {
  const file = dbFile ?? join(mkdtempSync(join(tmpdir(), 'pagerail-gw-')), 'state.db');
  const store = new Store(openDb(file), owner, { leaseMs: 15_000 });
  const exec = new FakeExecutor();
  const gw = new Gateway(RAILS, store, exec, () => undefined, null, { pollMs: 10, queueWaitMs: 1_000, ...opts });
  gateways.push(gw);
  const call = (rail: string, params: Record<string, unknown>, extra: { signal?: AbortSignal } = {}) =>
    gw.call({ rail, params, origin: 'cli', ...extra });
  /** Approve as the CLI does: waive exactly the conflicts visible now. */
  const approve = (id: string) => {
    const a = store.getApproval(id);
    if (!a) throw new Error('no approval');
    const now = Date.now();
    expect(store.approve(id, store.liveConflicts(a, now).map((c) => c.call_id), now)).toBe(true);
  };
  return { gw, store, exec, call, approve, file };
}

const code = (r: CallResult) => r.error?.code;

// ------------------------------------------------------------------ tests

describe('basic flow', () => {
  it('runs a write rail and records succeeded / committed', async () => {
    const { call, store } = setup();
    const r = await call('demo_create', { title: 'a' });
    expect(r).toMatchObject({ ok: true, status: 'SUCCEEDED', side_effect: 'committed' });
    expect(store.getCall(r.call_id)?.state).toBe('succeeded');
  });

  it('rejects invalid params without echoing the value', async () => {
    const { call } = setup();
    const r = await call('demo_create', { title: 'x'.repeat(60) + 'SECRET', extra: 1 });
    expect(r).toMatchObject({ status: 'REJECTED', side_effect: 'none' });
    expect(code(r)).toBe('INVALID_PARAMS');
    expect(JSON.stringify(r)).not.toContain('SECRET');
  });

  it('rejects "." / ".." for a parameter in a URL path before anything runs', async () => {
    const { call, exec } = setup();
    const r = await call('demo_path', { title: '..' });
    expect(r).toMatchObject({ status: 'REJECTED', side_effect: 'none' });
    expect(code(r)).toBe('INVALID_PARAMS');
    expect(exec.runs.length).toBe(0);
    expect(await call('demo_path', { title: 'alice' })).toMatchObject({ ok: true });
  });

  it('read rails never collide', async () => {
    const { call } = setup();
    expect((await call('demo_read', { title: 'a' })).ok).toBe(true);
    expect((await call('demo_read', { title: 'a' })).ok).toBe(true);
  });
});

describe('collisions and approvals', () => {
  it('intercepts a duplicate, reuses the pending approval, and lets an approved retry through once', async () => {
    const { call, approve } = setup();
    const first = await call('demo_create', { title: 'dup' });
    const second = await call('demo_create', { title: 'dup' });
    expect(second).toMatchObject({ status: 'PENDING_APPROVAL', side_effect: 'none' });
    expect(code(second)).toBe('COLLISION_PENDING');
    expect(second.approval?.conflict).toMatchObject({ call_id: first.call_id, status: 'succeeded' });

    const third = await call('demo_create', { title: 'dup' });
    expect(third.approval?.id).toBe(second.approval?.id); // reused, not a new pending item

    const id = second.approval?.id as string;
    approve(id);
    const approved = await call('demo_create', { title: 'dup', _approval_id: id.toLowerCase() }); // case-insensitive
    expect(approved.status).toBe('SUCCEEDED');
    const replay = await call('demo_create', { title: 'dup', _approval_id: id });
    expect(code(replay)).toBe('APPROVAL_INVALID'); // single use
  });

  it('with batch review, a call needing approval is recorded and the agent carries on; a retry before the decision keeps waiting', async () => {
    const { call, approve, exec } = setup();
    const pending = await call('demo_delete', { title: 'x' });
    expect(code(pending)).toBe('APPROVAL_REQUIRED');
    const id = pending.approval?.id as string;
    expect(pending.error?.message).toContain('先继续处理这一批里的其余操作');
    expect(pending.error?.message).toContain('pagerail review');
    expect(pending.error?.message).not.toContain('pagerail approve');

    // the agent retries before the user decided: still pending, nothing executed
    const early = await call('demo_delete', { title: 'x', _approval_id: id });
    expect(early).toMatchObject({ status: 'PENDING_APPROVAL', side_effect: 'none', approval: { id } });
    expect(early.error?.message).toContain('还没有处理');
    expect(early.error?.message).toContain('pagerail review');
    // a pending approval id with other parameters is still invalid
    expect(code(await call('demo_delete', { title: 'y', _approval_id: id }))).toBe('APPROVAL_INVALID');
    expect(exec.runs).toEqual([]);

    approve(id);
    expect((await call('demo_delete', { title: 'x', _approval_id: id })).status).toBe('SUCCEEDED');
  });

  it('pending approvals last long enough for a batch, approved ones an hour', async () => {
    const { call, store } = setup();
    const t0 = Date.now();
    const pending = await call('demo_delete', { title: 'ttl' });
    const a = store.getApproval(pending.approval?.id as string);
    expect((a?.expires_at ?? 0) - t0).toBeGreaterThanOrEqual(4 * 3_600_000 - 5_000);
    expect(store.approve(a?.id as string, [], t0)).toBe(true);
    expect(store.getApproval(a?.id as string)?.expires_at).toBe(t0 + 3_600_000);
  });

  it('points the user at the review window: no command approves by itself', async () => {
    const { call } = setup();
    const msg = (await call('demo_delete', { title: 'x' })).error?.message ?? '';
    expect(msg).toMatch(/审批 [0-9A-Z]{8}/);
    expect(msg).toContain('pagerail review');
    expect(msg).not.toContain('pagerail approve');
  });

  it('an approval is bound to its parameters', async () => {
    const { call, approve } = setup();
    await call('demo_create', { title: 'p1' });
    const pending = await call('demo_create', { title: 'p1' });
    approve(pending.approval?.id as string);
    const other = await call('demo_create', { title: 'p2', _approval_id: pending.approval?.id });
    expect(code(other)).toBe('APPROVAL_INVALID');
  });

  it('an approval only waives the conflicts it was granted for', async () => {
    const { call, approve, store, exec } = setup();
    await call('demo_create', { title: 'w' });
    const pending = await call('demo_create', { title: 'w' });
    approve(pending.approval?.id as string);
    // a new in-flight duplicate appears after the approval
    exec.delayMs = 300;
    const racing = call('demo_create', { title: 'w', _approval_id: pending.approval?.id });
    await sleep(50);
    const newcomer = await call('demo_create', { title: 'w' });
    expect(code(newcomer)).toBe('COLLISION_PENDING');
    expect(newcomer.approval?.conflict?.status).toBe('committing'); // the fake commits first, then works
    expect((await racing).ok).toBe(true);
    expect(store.getApproval(pending.approval?.id as string)?.status).toBe('used');
  });

  it('destructive rails need approval every time (and repeating one is also a collision)', async () => {
    const { call, approve } = setup();
    const r1 = await call('demo_delete', { title: 'x' });
    expect(code(r1)).toBe('APPROVAL_REQUIRED');
    expect(r1.approval?.reasons).toEqual(['destructive']);
    approve(r1.approval?.id as string);
    expect((await call('demo_delete', { title: 'x', _approval_id: r1.approval?.id })).ok).toBe(true);
    // default idempotency key = all params, so repeating the same delete is destructive AND a collision
    const r2 = await call('demo_delete', { title: 'x' });
    expect(r2.status).toBe('PENDING_APPROVAL');
    expect(r2.approval?.reasons).toEqual(['destructive', 'collision']);
    // a different target is only destructive
    expect((await call('demo_delete', { title: 'y' })).approval?.reasons).toEqual(['destructive']);
  });

  it('a new approval lists every reason, also those an earlier approval had covered', async () => {
    // two deletes that count as the same operation (same key), approved together, then retried one by one
    const { call, approve } = setup();
    const [a, b] = [{ title: 'k', note: '1' }, { title: 'k', note: '2' }];
    const askA = await call('demo_delete_keyed', a);
    const askB = await call('demo_delete_keyed', b);
    approve(askA.approval?.id as string);
    approve(askB.approval?.id as string);
    const doneA = await call('demo_delete_keyed', { ...a, _approval_id: askA.approval?.id });
    expect(doneA.ok).toBe(true);
    const again = await call('demo_delete_keyed', { ...b, _approval_id: askB.approval?.id });
    expect(again.approval?.reasons).toEqual(['destructive', 'collision']);
    expect(again.approval?.conflict?.call_id).toBe(doneA.call_id);
    // one more decision is enough
    approve(again.approval?.id as string);
    expect((await call('demo_delete_keyed', { ...b, _approval_id: again.approval?.id })).ok).toBe(true);
  });

  it('a denial puts the same operation on cooldown', async () => {
    const { call, store } = setup();
    const r = await call('demo_delete', { title: 'no' });
    expect(store.deny(r.approval?.id as string, Date.now())).toBe(true);
    expect(code(await call('demo_delete', { title: 'no' }))).toBe('APPROVAL_DENIED');
  });

  it('two concurrent identical calls: exactly one executes', async () => {
    const { call, exec } = setup();
    exec.delayMs = 200;
    const [a, b] = await Promise.all([call('demo_create', { title: 'race' }), call('demo_create', { title: 'race' })]);
    expect([a.status, b.status].sort()).toEqual(['PENDING_APPROVAL', 'SUCCEEDED']);
    expect(exec.runs).toHaveLength(1);
  });
});

describe('side-effect aware collision rules', () => {
  it('failed_none does not collide; failed_unknown always does', async () => {
    const { call, exec, store } = setup();
    exec.behavior = async () => ({ ok: false, error: { code: 'LOCATOR_NOT_FOUND', detail: 'x' }, committed: false, stepsDone: 0, blockedRequests: [] });
    const none = await call('demo_short', { title: 'n' });
    expect(none).toMatchObject({ status: 'FAILED', side_effect: 'none' });
    expect(store.getCall(none.call_id)?.state).toBe('failed_none');

    exec.behavior = async (_i, ctl) => {
      ctl.onCommitting();
      return { ok: false, error: { code: 'ASSERTION_FAILED', detail: 'x' }, committed: true, stepsDone: 2, blockedRequests: [] };
    };
    const unknown = await call('demo_short', { title: 'n' }); // allowed: previous was failed_none
    expect(unknown).toMatchObject({ status: 'FAILED', side_effect: 'unknown' });

    await sleep(1_100); // well past the 1s window
    const after = await call('demo_short', { title: 'n' });
    expect(code(after)).toBe('COLLISION_PENDING'); // failed_unknown collides regardless of the window
    expect(after.approval?.conflict?.status).toBe('failed_unknown');
  });

  it('succeeded stops colliding after the window', async () => {
    const { call } = setup();
    expect((await call('demo_short', { title: 's' })).ok).toBe(true);
    expect(code(await call('demo_short', { title: 's' }))).toBe('COLLISION_PENDING');
    await sleep(1_100);
    expect((await call('demo_short', { title: 's' })).ok).toBe(true);
  });
});

describe('queue', () => {
  it('BUSY when the queue is full — no record left behind, approval not consumed', async () => {
    const { call, exec, store, approve } = setup({ queueMax: 1 });
    // prepare an approval to check it survives BUSY
    const d = await call('demo_delete', { title: 'q' });
    approve(d.approval?.id as string);

    exec.delayMs = 400;
    const running = call('demo_create', { title: 'q1' });
    await sleep(50);
    const queued = call('demo_create', { title: 'q2' });
    await sleep(50);
    const busy = await call('demo_delete', { title: 'q', _approval_id: d.approval?.id });
    expect(code(busy)).toBe('BUSY');
    expect(store.getApproval(d.approval?.id as string)?.status).toBe('approved');
    expect((await running).ok).toBe(true);
    expect((await queued).ok).toBe(true);
  });

  it('queue timeout abandons without side effects and restores the approval', async () => {
    const { call, exec, store, approve } = setup({ queueWaitMs: 150 });
    const d = await call('demo_delete', { title: 't' });
    approve(d.approval?.id as string);
    exec.delayMs = 500;
    const blocker = call('demo_create', { title: 'block' });
    await sleep(50);
    const r = await call('demo_delete', { title: 't', _approval_id: d.approval?.id });
    expect(r).toMatchObject({ status: 'FAILED', side_effect: 'none' });
    expect(code(r)).toBe('TIMEOUT');
    expect(store.getCall(r.call_id)?.state).toBe('abandoned');
    expect(store.getApproval(d.approval?.id as string)?.status).toBe('approved');
    await blocker;
  });

  it('client cancellation while queued', async () => {
    const { call, exec, store } = setup();
    exec.delayMs = 400;
    const blocker = call('demo_create', { title: 'c1' });
    await sleep(50);
    const ac = new AbortController();
    const p = call('demo_create', { title: 'c2' }, { signal: ac.signal });
    await sleep(50);
    ac.abort();
    const r = await p;
    expect(code(r)).toBe('CANCELLED');
    expect(store.getCall(r.call_id)?.state).toBe('abandoned');
    await blocker;
  });

  it('serializes execution across processes sharing one database', async () => {
    const a = setup();
    const b = setup({}, a.file, 'proc-B');
    a.exec.delayMs = 150;
    b.exec.delayMs = 150;
    const results = await Promise.all([
      a.call('demo_read', { title: '1' }),
      b.call('demo_read', { title: '2' }),
      a.call('demo_read', { title: '3' }),
      b.call('demo_read', { title: '4' }),
    ]);
    expect(results.every((r) => r.ok)).toBe(true);
    const runs = [...a.exec.runs, ...b.exec.runs].sort((x, y) => x.start - y.start);
    for (let i = 1; i < runs.length; i++) expect(runs[i]!.start).toBeGreaterThanOrEqual(runs[i - 1]!.end);
  });
});

describe('leases and crash recovery', () => {
  function insertOrphan(store: Store, state: string, title: string) {
    const gw = gateways.at(-1)!;
    const keyHash = gw.keyHash(RAILS.get('demo_create')!, { title });
    store.db
      .prepare(
        `INSERT INTO calls (call_id, rail, key_hash, params_hash, state, owner, lease_until, enqueued_at, started_at, origin)
         VALUES (?, 'demo_create', ?, 'h', ?, 'dead-proc', ?, ?, ?, 'mcp')`,
      )
      .run(`orphan-${state}`, keyHash, state, Date.now() - 1, Date.now() - 60_000, Date.now() - 60_000);
  }

  it('an expired running row becomes failed_none and no longer blocks', async () => {
    const { call, store } = setup();
    insertOrphan(store, 'running', 'crash1');
    const r = await call('demo_create', { title: 'crash1' });
    expect(r.ok).toBe(true);
    expect(store.getCall('orphan-running')?.state).toBe('failed_none');
  });

  it('an expired committing row becomes failed_unknown and collides', async () => {
    const { call, store } = setup();
    insertOrphan(store, 'committing', 'crash2');
    const r = await call('demo_create', { title: 'crash2' });
    expect(code(r)).toBe('COLLISION_PENDING');
    expect(store.getCall('orphan-committing')?.state).toBe('failed_unknown');
  });

  it('lease lost before the commit step: the executor is told not to act', async () => {
    const { call, exec, store } = setup();
    exec.behavior = async (input, ctl) => {
      // simulate a long stall during which another process recovered our row
      store.db.prepare(`UPDATE calls SET lease_until = 0 WHERE call_id = ?`).run(ctl.callId);
      store.recoverExpired(Date.now());
      const allowed = ctl.onCommitting();
      return allowed
        ? { ok: true, data: {}, committed: true, stepsDone: 2, blockedRequests: [] }
        : { ok: false, error: { code: 'INTERNAL', detail: 'lease lost' }, committed: false, stepsDone: 1, blockedRequests: [] };
    };
    const r = await call('demo_create', { title: 'lease' });
    expect(r).toMatchObject({ status: 'FAILED', side_effect: 'none' });
    expect(store.getCall(r.call_id)?.state).toBe('failed_none');
  });
});

describe('state.db cannot be written', () => {
  /** Two processes on one state.db, a short lease, and a third connection that can hold the write lock. */
  function world() {
    const file = join(mkdtempSync(join(tmpdir(), 'pagerail-busy-')), 'state.db');
    const audited: AuditEntry[] = [];
    const audit = { write: (e: AuditEntry) => void audited.push(e) } as unknown as AuditLog;
    const process_ = (owner: string) => {
      const store = new Store(openDb(file), owner, { leaseMs: 600 });
      store.db.pragma('busy_timeout = 20');
      const exec = new FakeExecutor();
      const gw = new Gateway(RAILS, store, exec, () => undefined, audit, { pollMs: 10, queueWaitMs: 5_000, heartbeatMs: 50, hashKey: () => KEY });
      gateways.push(gw);
      return { store, exec, call: (title: string) => gw.call({ rail: 'demo_create', params: { title }, origin: 'mcp' }) };
    };
    const other = openDb(file);
    return { a: process_('proc-A'), b: process_('proc-B'), audited, lock: () => void other.exec('BEGIN IMMEDIATE'), unlock: () => void other.exec('COMMIT') };
  }
  const KEY = Buffer.alloc(32, 7);
  const commitThen = (then: () => void): Behavior => async (_input, ctl) => {
    if (!ctl.onCommitting()) throw new Error('lease lost');
    then();
    return { ok: true, data: { id: 1 }, committed: true, stepsDone: 2, blockedRequests: [] };
  };

  it('when the result cannot be recorded, the caller and the audit log still get it, and other calls go on', async () => {
    const { a, b, audited, lock, unlock } = world();
    a.exec.behavior = commitThen(lock);
    const r = await a.call('one');
    expect(r).toMatchObject({ status: 'SUCCEEDED', side_effect: 'committed', data: { id: 1 } });
    expect(audited).toEqual([expect.objectContaining({ call_id: r.call_id, status: 'SUCCEEDED', side_effect: 'committed' })]);
    unlock();
    // the record is not kept alive: once its lease is over it counts as "may have taken effect"
    expect((await b.call('two')).status).toBe('SUCCEEDED');
    expect(b.store.getCall(r.call_id)).toMatchObject({ state: 'failed_unknown', side_effect: 'unknown' });
    expect(code(await b.call('one'))).toBe('COLLISION_PENDING');
  });

  it('a short lock is waited out: the result is recorded', async () => {
    const { a, lock, unlock } = world();
    a.exec.behavior = commitThen(() => {
      lock();
      setTimeout(unlock, 60);
    });
    const r = await a.call('one');
    expect(r.status).toBe('SUCCEEDED');
    expect(a.store.getCall(r.call_id)?.state).toBe('succeeded');
  });

  it('a queued call survives a lock while it waits', async () => {
    const { a, b, lock, unlock } = world();
    a.exec.delayMs = 150;
    const first = a.call('one');
    await sleep(30);
    const second = b.call('two'); // queued behind the first
    await sleep(30);
    lock();
    setTimeout(unlock, 80);
    expect((await second).status).toBe('SUCCEEDED');
    expect((await first).status).toBe('SUCCEEDED');
  });

  it('a call that is still running keeps its lease', async () => {
    const { a, b } = world();
    a.exec.delayMs = 1_500; // longer than the lease
    const r = await Promise.all([a.call('one'), sleep(50).then(() => b.call('two'))]);
    expect(r.map((x) => x.status)).toEqual(['SUCCEEDED', 'SUCCEEDED']);
    expect(a.store.getCall(r[0].call_id)?.state).toBe('succeeded');
  });
});

describe('rate limiting', () => {
  it('limits per rail and does not count RATE_LIMITED rejections', async () => {
    const { call, store } = setup();
    expect((await call('demo_limited', { title: '1' })).ok).toBe(true);
    expect((await call('demo_limited', { title: '2' })).ok).toBe(true);
    const r = await call('demo_limited', { title: '3' });
    expect(code(r)).toBe('RATE_LIMITED');
    expect(r.error?.retry_after_s).toBeGreaterThan(0);
    await call('demo_limited', { title: '4' });
    expect(store.rateCount('demo_limited', 0).n).toBe(2);
  });

  it('invalid calls count toward the limit (stops a looping agent)', async () => {
    const { call } = setup();
    await call('demo_limited', { title: 1 });
    await call('demo_limited', { title: 2 });
    expect(code(await call('demo_limited', { title: 'ok' }))).toBe('RATE_LIMITED');
  });
});

describe('uploads', () => {
  it('only files from the upload directory get queued; anything else is rejected before execution', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pagerail-up-'));
    writeFileSync(join(dir, 'ok.txt'), 'x');
    mkdirSync(join(dir, 'folder'));
    process.env.PAGERAIL_UPLOAD_DIR = dir;
    try {
      const { call, exec } = setup();
      expect((await call('demo_upload', { title: 'ok.txt' })).status).toBe('SUCCEEDED');
      for (const bad of ['../ok.txt', '..\\ok.txt', 'sub\\ok.txt', 'folder', 'missing.txt', 'C:x', '..']) {
        const r = await call('demo_upload', { title: bad });
        expect(r).toMatchObject({ status: 'REJECTED', side_effect: 'none', error: { code: 'INVALID_PARAMS' } });
        expect(r.error?.message).not.toContain(dir);
      }
      expect(exec.runs.map((x) => x.rail)).toEqual(['demo_upload']); // only the good one reached the executor
    } finally {
      delete process.env.PAGERAIL_UPLOAD_DIR;
    }
  });
});

describe('batch calls (_items)', () => {
  const batch = (gw: Gateway, rail: string, items: unknown, extra: { signal?: AbortSignal; otherArgs?: string[]; onProgress?: (d: number, t: number) => void } = {}) =>
    gw.callBatch({ rail, items, origin: 'cli', ...extra });

  it('runs every item in order as an ordinary call, with progress', async () => {
    const { gw, exec, store } = setup();
    const progress: number[] = [];
    const r = await batch(gw, 'demo_create', [{ title: 'b1' }, { title: 'b2' }, { title: 'b3' }], { onProgress: (d) => progress.push(d) });
    expect(r.ok).toBe(true);
    expect(r.batch).toMatchObject({ total: 3, succeeded: 3, pending_approval: 0, failed: 0, not_run: 0, stopped: null });
    expect(r.results.map((x) => [x.index, x.status, x.side_effect])).toEqual([[0, 'SUCCEEDED', 'committed'], [1, 'SUCCEEDED', 'committed'], [2, 'SUCCEEDED', 'committed']]);
    expect(exec.runs).toHaveLength(3);
    for (const x of r.results) expect(store.getCall(x.call_id)?.state).toBe('succeeded');
    expect(progress.at(-1)).toBe(3);
    expect(progress).toEqual([...progress].sort((a, b) => a - b)); // never goes backwards
  });

  it('checks all items first: one bad row and nothing runs', async () => {
    const { gw, exec } = setup();
    const r = await batch(gw, 'demo_create', [{ title: 'ok' }, { title: 7 }, 'x', { title: 'ok2', _approval_id: 'bad' }]);
    expect(exec.runs).toHaveLength(0);
    expect(r.ok).toBe(false);
    expect(r.batch).toMatchObject({ total: 4, rejected: 3, not_run: 1, stopped: { index: null, code: 'INVALID_PARAMS' } });
    expect(r.results.map((x) => x.index)).toEqual([1, 2, 3]);
    expect(r.batch.stopped?.message).toContain('第 2、3、4 项');
  });

  it('the pre-check is the single-call check: a "." path segment in any item stops the batch before it runs', async () => {
    const { gw, exec } = setup();
    const r = await batch(gw, 'demo_path', [{ title: 'alice' }, { title: '..' }]);
    expect(exec.runs).toHaveLength(0);
    expect(r.batch).toMatchObject({ rejected: 1, not_run: 1, stopped: { code: 'INVALID_PARAMS' } });
    expect(r.results[0]?.error?.message).toContain('"." 或 ".."');
  });

  it('refuses empty, oversized, mixed-in arguments and unknown rails without running anything', async () => {
    const { gw, exec } = setup();
    expect((await batch(gw, 'demo_create', [])).batch.stopped?.code).toBe('INVALID_PARAMS');
    expect((await batch(gw, 'demo_create', 'nope')).batch.stopped?.code).toBe('INVALID_PARAMS');
    expect((await batch(gw, 'demo_create', Array.from({ length: 201 }, (_, i) => ({ title: `t${i}` })))).batch.stopped?.message).toContain('200');
    expect((await batch(gw, 'demo_create', [{ title: 'a' }], { otherArgs: ['title'] })).batch.stopped?.message).toContain('title');
    expect((await batch(gw, 'nope', [{ title: 'a' }])).batch.stopped?.message).toContain('unknown rail');
    expect(exec.runs).toHaveLength(0);
  });

  it('records approvals and carries on; approved items go through in a later batch with _approval_id', async () => {
    const { gw, exec, approve } = setup();
    const r = await batch(gw, 'demo_create', [{ title: 'dup' }, { title: 'dup' }, { title: 'other' }]);
    expect(r.results.map((x) => x.status)).toEqual(['SUCCEEDED', 'PENDING_APPROVAL', 'SUCCEEDED']);
    expect(r.batch).toMatchObject({ succeeded: 2, pending_approval: 1, stopped: null });
    expect(r.batch.message).toContain('_approval_id');

    const del = await batch(gw, 'demo_delete', [{ title: 'x' }, { title: 'y' }]);
    expect(del.batch).toMatchObject({ pending_approval: 2, stopped: null });
    expect(exec.runs).toHaveLength(2);

    const ids = [r.results[1]!.approval!.id, del.results[1]!.approval!.id];
    ids.forEach(approve);
    const retryCreate = await batch(gw, 'demo_create', [{ title: 'dup', _approval_id: ids[0] }]);
    const retryDelete = await batch(gw, 'demo_delete', [{ title: 'y', _approval_id: ids[1] }]);
    expect(retryCreate.ok && retryDelete.ok).toBe(true);
    expect(exec.runs).toHaveLength(4);
  });

  it('stops at a failure, and at a result that may have taken effect', async () => {
    const { gw, exec } = setup();
    exec.behavior = async (input, ctl) => {
      const title = (input.params as { title: string }).title;
      if (title === 'boom') return { ok: false, error: { code: 'LOCATOR_NOT_FOUND', detail: 'step 1: not found', step: 1 }, committed: false, stepsDone: 1, blockedRequests: [] };
      if (title === 'half') {
        ctl.onCommitting();
        return { ok: false, error: { code: 'ASSERTION_FAILED', detail: 'step 2: no response', step: 2 }, committed: true, stepsDone: 2, blockedRequests: [] };
      }
      ctl.onCommitting();
      return { ok: true, data: {}, committed: true, stepsDone: 2, blockedRequests: [] };
    };
    const failed = await batch(gw, 'demo_create', [{ title: 'f1' }, { title: 'boom' }, { title: 'f3' }]);
    expect(failed.batch).toMatchObject({ succeeded: 1, failed: 1, not_run: 1, stopped: { index: 1, code: 'LOCATOR_NOT_FOUND' } });
    const unknown = await batch(gw, 'demo_create', [{ title: 'half' }, { title: 'u2' }]);
    expect(unknown.results[0]).toMatchObject({ side_effect: 'unknown' });
    expect(unknown.batch).toMatchObject({ not_run: 1, stopped: { index: 0, code: 'ASSERTION_FAILED' } });
    expect(unknown.batch.stopped?.message).toContain('核实');
    expect(exec.runs).toHaveLength(3);
  });

  it('waits out rate limits instead of failing the item', async () => {
    const { gw, exec } = setup({ globalRate: { max: 2, perMs: 1_000 } });
    const t0 = Date.now();
    const r = await batch(gw, 'demo_read', [{ title: 'a' }, { title: 'b' }, { title: 'c' }]);
    expect(r.ok).toBe(true);
    expect(exec.runs).toHaveLength(3);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
  });

  it('stops when the client cancels', async () => {
    const { gw, exec } = setup();
    exec.delayMs = 150;
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const r = await batch(gw, 'demo_read', [{ title: 'a' }, { title: 'b' }, { title: 'c' }], { signal: ac.signal });
    expect(r.batch).toMatchObject({ succeeded: 1, not_run: 2, stopped: { index: 1, code: 'CANCELLED' } });
    expect(exec.runs).toHaveLength(1);
  });

  it('the items share one browser context, closed when the batch ends; single calls get none', async () => {
    const { gw, exec, call } = setup();
    const r = await batch(gw, 'demo_create', [{ title: 's1' }, { title: 's2' }, { title: 's3' }]);
    expect(r.ok).toBe(true);
    expect(exec.sessions).toHaveLength(1);
    const session = exec.sessions[0]!;
    for (const x of exec.runs) expect(x.session).toBe(session);
    expect(session.closes).toBe(1);
    await call('demo_create', { title: 'single' });
    expect(exec.runs.at(-1)!.session).toBeUndefined();
  });

  it('an item that does not succeed closes the shared context at once', async () => {
    const { gw, exec } = setup();
    exec.behavior = async (input) => {
      if ((input.params as { title: string }).title === 'boom') {
        return { ok: false, error: { code: 'LOCATOR_NOT_FOUND', detail: 'step 1: not found', step: 1 }, committed: false, stepsDone: 0, blockedRequests: [] };
      }
      return { ok: true, data: {}, committed: false, stepsDone: 1, blockedRequests: [] };
    };
    await batch(gw, 'demo_read', [{ title: 'a' }, { title: 'boom' }]);
    expect(exec.sessions[0]!.closes).toBe(2); // after the failed item, and again (a no-op) when the batch ends
  });

  it('a call timeout closes the shared context while the steps may still be running', async () => {
    const { gw, exec } = setup({ execGraceMs: 50 });
    let closesWhenStepsEnded = -1;
    exec.behavior = async () => {
      await sleep(1_300);
      closesWhenStepsEnded = exec.sessions[0]!.closes;
      return { ok: true, data: {}, committed: false, stepsDone: 1, blockedRequests: [] };
    };
    const r = await batch(gw, 'demo_quick', [{ title: 'a' }, { title: 'b' }]);
    expect(r.batch.stopped?.code).toBe('TIMEOUT');
    expect(exec.sessions[0]!.closes).toBeGreaterThanOrEqual(1); // closed by the timeout, not left to the stray steps
    await sleep(400);
    expect(closesWhenStepsEnded).toBe(2);
  });
});

describe('call phases', () => {
  it('callOutcome: read rails never have side effects; a failed write is unknown once it reached commit', () => {
    const read = mkRail('demo_r', 'read');
    const write = mkRail('demo_w', 'write');
    expect(callOutcome(read, { ok: false, committed: true })).toEqual({ state: 'failed_none', side: 'none' });
    expect(callOutcome(read, { ok: true, committed: false })).toEqual({ state: 'succeeded', side: 'none' });
    expect(callOutcome(write, { ok: true, committed: true })).toEqual({ state: 'succeeded', side: 'committed' });
    expect(callOutcome(write, { ok: false, committed: true })).toEqual({ state: 'failed_unknown', side: 'unknown' });
    expect(callOutcome(write, { ok: false, committed: false })).toEqual({ state: 'failed_none', side: 'none' });
  });

  it('parseCallParams splits off _approval_id and rejects before anything is counted', () => {
    const rail = mkRail('demo_path', 'read', { steps: [{ goto: '/users/{{title}}/profile' }] });
    expect(parseCallParams(rail, { title: 'alice' })).toEqual({ params: { title: 'alice' }, approvalId: null });
    expect(parseCallParams(rail, { title: 'alice', _approval_id: 'nope' })).toMatchObject({ code: 'APPROVAL_INVALID' });
    expect(parseCallParams(rail, { title: '.' })).toMatchObject({ code: 'INVALID_PARAMS' });
    expect(parseCallParams(rail, {})).toMatchObject({ code: 'INVALID_PARAMS' });
    expect(parseCallParams(rail, [1])).toMatchObject({ code: 'INVALID_PARAMS' });
  });
});

describe('auth profile at call time', () => {
  const prevHome = process.env.PAGERAIL_HOME;
  afterEach(() => {
    if (prevHome === undefined) delete process.env.PAGERAIL_HOME;
    else process.env.PAGERAIL_HOME = prevHome;
  });

  const authRail = mkRail('demo_auth', 'write', { auth_profile: 'demo_admin' });
  function setupAuth(resolver: ProfileResolver) {
    const store = new Store(openDb(join(mkdtempSync(join(tmpdir(), 'pagerail-gw-')), 'state.db')), 'proc-A');
    const exec = new FakeExecutor();
    const gw = new Gateway(new Map([[authRail.doc.name, authRail]]), store, exec, resolver, null, { pollMs: 10, queueWaitMs: 1_000 });
    gateways.push(gw);
    const calls = () => (store.db.prepare('SELECT COUNT(*) AS n FROM calls').get() as { n: number }).n;
    return { gw, exec, calls, call: (title: string) => gw.call({ rail: 'demo_auth', params: { title }, origin: 'mcp' }) };
  }
  /** A temporary PAGERAIL_HOME with profile demo_admin at `origin` (and its login state file when `loggedIn`). */
  function home(profile?: { yaml: string; loggedIn?: boolean }) {
    process.env.PAGERAIL_HOME = mkdtempSync(join(tmpdir(), 'pagerail-home-'));
    if (!profile) return;
    mkdirSync(paths.profilesDir(), { recursive: true });
    writeFileSync(paths.profileConfig('demo_admin'), profile.yaml);
    if (profile.loggedIn) writeFileSync(paths.profileState('demo_admin'), '{}');
  }
  const resolverOver = () => profileResolver(() => new Map());

  it('a profile that does not exist: AUTH_EXPIRED with the login command, not queued, no browser', async () => {
    home();
    const { call, exec, calls } = setupAuth(resolverOver());
    const r = await call('a');
    expect(r).toMatchObject({ ok: false, status: 'FAILED', side_effect: 'none' });
    expect(code(r)).toBe('AUTH_EXPIRED');
    expect(r.error?.message).toContain('尚未登录');
    expect(r.error?.message).toContain('pagerail login demo_admin --origin http://localhost:1');
    expect(exec.runs).toHaveLength(0);
    expect(calls()).toBe(0);
  });

  it('a profile with no login state yet: AUTH_EXPIRED without --origin (the profile exists)', async () => {
    home({ yaml: 'origin: http://localhost:1\n' });
    const { call, exec, calls } = setupAuth(resolverOver());
    const r = await call('a');
    expect(code(r)).toBe('AUTH_EXPIRED');
    expect(r.error?.message).toContain('pagerail login demo_admin（');
    expect(exec.runs).toHaveLength(0);
    expect(calls()).toBe(0);
  });

  it.each([
    ['its origin is not allowed by the rail', 'origin: http://other:1\n', '不在 allowed_origins 中'],
    ['its file does not parse', 'origin: [unclosed\n', '无法读取'],
  ])('a profile loaded at call time whose %s: CONFIG_INVALID, not AUTH_EXPIRED, not queued', async (_, yaml, text) => {
    home({ yaml, loggedIn: true });
    const { call, exec, calls } = setupAuth(resolverOver());
    const r = await call('a');
    expect(r).toMatchObject({ ok: false, status: 'REJECTED', side_effect: 'none' });
    expect(code(r)).toBe('CONFIG_INVALID');
    expect(r.error?.message).toContain(text);
    expect(r.error?.message).toContain('重新登录不能解决');
    expect(exec.runs).toHaveLength(0);
    expect(calls()).toBe(0);
  });

  it('the origin is tested per calling rail, also for a profile already loaded', async () => {
    home({ yaml: 'origin: http://localhost:1\n', loggedIn: true });
    const loaded = new Map([['demo_admin', { name: 'demo_admin', origin: 'http://localhost:1' }]]);
    const resolve = profileResolver(() => loaded);
    expect(resolve('demo_admin', authRail)).toMatchObject({ statePath: paths.profileState('demo_admin') });
    const elsewhere = mkRail('demo_elsewhere', 'write', { auth_profile: 'demo_admin', allowed_origins: ['http://localhost:2'] });
    expect(resolve('demo_admin', elsewhere)).toEqual({ problem: 'profile "demo_admin" 的 origin "http://localhost:1" 不在 allowed_origins 中' });
  });

  it('a batch stops at the first CONFIG_INVALID item', async () => {
    home({ yaml: 'origin: http://other:1\n', loggedIn: true });
    const { gw, exec } = setupAuth(resolverOver());
    const r = await gw.callBatch({ rail: 'demo_auth', items: [{ title: 'a' }, { title: 'b' }], origin: 'mcp' });
    expect(r.batch.stopped).toMatchObject({ index: 0, code: 'CONFIG_INVALID' });
    expect(r.results).toHaveLength(1);
    expect(exec.runs).toHaveLength(0);
  });
});
