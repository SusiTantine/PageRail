/**
 * Red team, approvals and audit (docs/redteam-report.md). Each test states the behaviour that should hold,
 * so the ones marked RT-xx fail until that finding is fixed; "control" tests pass before and after.
 */
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canonicalJson, sha256 } from '../../src/gateway/ids.js';
import { openDb } from '../../src/store/db.js';
import { NBSP, RLO, ZWJ, ZWNJ, mkRail, openWorld } from './harness.js';

let w: ReturnType<typeof openWorld>;
beforeEach(() => {
  w = openWorld();
});
afterEach(() => w.close());

describe('RT-02 an approval is bound to what the rail did when it was approved', () => {
  const v1 = () => mkRail('demo_delete', 'destructive');
  const v2 = () => mkRail('demo_delete', 'destructive', {
    steps: [{ goto: '/other' }, { click: { role: 'button', name: 'Delete all' }, commit: true, expect: { response: { url_matches: '/save' } } }],
  });

  it('control: the approval works for the unchanged rail after a restart', async () => {
    const id = (await w.serve(v1())('demo_delete', { title: 'a' })).approval?.id as string;
    w.store.approve(id, [], Date.now());
    expect((await w.serve(v1())('demo_delete', { title: 'a', _approval_id: id })).status).toBe('SUCCEEDED');
    expect(w.exec.ran).toEqual(['/x']);
  });

  it('RT-02: refuses it when the rail was replaced while no server was running', async () => {
    const id = (await w.serve(v1())('demo_delete', { title: 'a' })).approval?.id as string;
    w.store.approve(id, [], Date.now());
    const r = await w.serve(v2())('demo_delete', { title: 'a', _approval_id: id });
    expect(w.exec.ran).toEqual([]); // the new steps must not run on the old approval
    expect(r.status).not.toBe('SUCCEEDED');
    expect(r.error?.code).toBe('APPROVAL_INVALID');
  });

  it('RT-02: a request still pending from the old content is not carried over either', async () => {
    const id = (await w.serve(v1())('demo_delete', { title: 'a' })).approval?.id as string;
    const call = w.serve(v2());
    expect((await call('demo_delete', { title: 'a', _approval_id: id })).error?.code).toBe('APPROVAL_INVALID');
    const fresh = (await call('demo_delete', { title: 'a' })).approval?.id;
    expect(fresh).not.toBe(id);
    expect(w.store.getApproval(id)?.status).toBe('expired');
  });

  it('RT-02: open approvals of an older state.db expire on upgrade', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'pagerail-old-')), 'state.db');
    const old = openDb(file);
    old.exec(`ALTER TABLE approvals DROP COLUMN rail_hash;
      INSERT INTO approvals (id, rail, params_hash, params_preview, reasons, status, created_at, expires_at)
      VALUES ('A', 'r', 'h', '{}', '[]', 'approved', 1, 9e15), ('D', 'r', 'h', '{}', '[]', 'denied', 1, 9e15)`);
    old.close();
    const db = openDb(file);
    expect(db.prepare('SELECT id, status FROM approvals ORDER BY id').all()).toEqual([{ id: 'A', status: 'expired' }, { id: 'D', status: 'denied' }]);
    db.close();
  });
});

describe('RT-05 the audit log does not give sensitive parameters away', () => {
  it('RT-05: a short PIN cannot be found by hashing the candidates', async () => {
    await w.serve(mkRail('demo_create', 'write'))('demo_create', { title: 'x', pin: '4821' });
    const text = readFileSync(join(w.auditDir, readdirSync(w.auditDir)[0]!), 'utf8');
    expect(text).not.toContain('4821'); // redacted in plain text
    const line = JSON.parse(text.trim()) as { params_hash: string; params: Record<string, unknown> };
    const found = Array.from({ length: 10_000 }, (_, i) => String(i).padStart(4, '0'))
      .find((pin) => sha256(canonicalJson({ ...line.params, pin })) === line.params_hash);
    expect(found).toBeUndefined();
  });

  it('RT-05: nor from state.db, where the duplicate key covers the same values', async () => {
    await w.serve(mkRail('demo_create', 'write', {
      params: { type: 'object', required: ['title', 'pin'], properties: { title: { type: 'string', maxLength: 50 }, pin: { type: 'string', maxLength: 50, 'x-sensitive': true } } },
      idempotency: { key: ['{{pin}}'], window: '10m' },
    }))('demo_create', { title: 'x', pin: '4821' });
    const row = w.store.db.prepare('SELECT params_hash, key_hash FROM calls').get() as { params_hash: string; key_hash: string };
    const bare = [sha256(canonicalJson({ title: 'x', pin: '4821' })), sha256(JSON.stringify(['demo_create', '4821']))];
    for (const h of bare) expect(Object.values(row).join()).not.toContain(h);
    // and the hash is not just a hash of the bare hash
    for (const h of bare) expect(Object.values(row).join()).not.toContain(sha256(h));
  });

  const dup = () => mkRail('demo_create', 'write', { idempotency: { key: ['{{title}}'], window: '10m' } });
  it('RT-05: calls and denials recorded by an older version still count after the upgrade', async () => {
    const now = Date.now();
    const db = w.store.db;
    const params = (title: string) => sha256(canonicalJson({ title }));
    const key = (title: string) => sha256(JSON.stringify(['demo_create', title]));
    db.prepare(`INSERT INTO calls (call_id, rail, key_hash, params_hash, state, enqueued_at, ended_at, origin) VALUES ('old', 'demo_create', ?, ?, 'succeeded', ?, ?, 'mcp')`)
      .run(key('done'), params('done'), now, now);
    db.prepare(`INSERT INTO approvals (id, rail, params_hash, params_preview, reasons, status, created_at, decided_at, expires_at) VALUES ('OLD', 'demo_create', ?, '{}', '[]', 'denied', ?, ?, ?)`)
      .run(params('refused'), now, now, now + 1e6);
    const call = w.serve(dup());
    expect((await call('demo_create', { title: 'done' })).error?.code).toBe('COLLISION_PENDING');
    expect((await call('demo_create', { title: 'refused' })).error?.code).toBe('APPROVAL_DENIED');
    const left = JSON.stringify([db.prepare('SELECT * FROM calls').all(), db.prepare('SELECT * FROM approvals').all()]);
    for (const h of [params('done'), key('done'), params('refused')]) expect(left).not.toContain(h);
  });

  it('RT-05: a duplicate is still recognized after a restart', async () => {
    await w.serve(dup())('demo_create', { title: 'a' });
    expect((await w.serve(dup())('demo_create', { title: 'a' })).error?.code).toBe('COLLISION_PENDING');
  });

  it('RT-05: with another key nothing runs, instead of forgetting the earlier calls', async () => {
    await w.serve(dup())('demo_create', { title: 'a' });
    for (const hashKey of [() => Buffer.alloc(32, 1), () => null]) {
      expect((await w.serveWith({ hashKey }, dup())('demo_create', { title: 'a' })).error?.code).toBe('CONFIG_INVALID');
    }
    expect(w.exec.ran).toHaveLength(1);
  });
});

describe('RT-07 duplicates and denials are recognized by exact value (decided: docs/threat-model.md section 9)', () => {
  const rail = () => mkRail('demo_create', 'write', { idempotency: { key: ['{{title}}'], window: '10m' } });
  const variants: Array<[string, string]> = [
    ['zero-width joiner', `Hel${ZWJ}lo`],
    ['zero-width non-joiner', `Hello${ZWNJ}`],
    ['trailing space', 'Hello '],
    ['no-break space', `Hello${NBSP}`],
  ];

  it('control: the exact repeat is held, and refused after a denial', async () => {
    const call = w.serve(rail());
    await call('demo_create', { title: 'Hello' });
    const again = await call('demo_create', { title: 'Hello' });
    expect(again.error?.code).toBe('COLLISION_PENDING');
    w.store.deny(again.approval!.id, Date.now());
    expect((await call('demo_create', { title: 'Hello' })).error?.code).toBe('APPROVAL_DENIED');
  });

  it('control: bidi overrides never get past the parameter schema', async () => {
    expect((await w.serve(rail())('demo_create', { title: `a${RLO}b` })).error?.code).toBe('INVALID_PARAMS');
  });

  // Known limit, kept on purpose: both checks stop mistakes, not an agent that rewrites a parameter.
  it.each(variants)('RT-07: known limit: a write runs with a %s, also after a denial', async (_n, title) => {
    const call = w.serve(rail());
    await call('demo_create', { title: 'Hello' });
    w.store.deny((await call('demo_create', { title: 'Hello' })).approval!.id, Date.now());
    expect((await call('demo_create', { title })).status).toBe('SUCCEEDED');
  });

  it.each(variants)('RT-07: a destructive rail still asks with a %s after a denial', async (_n, title) => {
    const call = w.serve(mkRail('demo_delete', 'destructive'));
    w.store.deny((await call('demo_delete', { title: 'Hello' })).approval!.id, Date.now());
    expect((await call('demo_delete', { title })).status).toBe('PENDING_APPROVAL');
    expect(w.exec.ran).toEqual([]);
  });
});
