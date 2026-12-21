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
});

describe('RT-07 a repeat that looks the same is treated as a repeat', () => {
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

  it.each(variants)('RT-07: held as a collision with a %s', async (_n, title) => {
    const call = w.serve(rail());
    await call('demo_create', { title: 'Hello' });
    expect((await call('demo_create', { title })).error?.code).toBe('COLLISION_PENDING');
    expect(w.exec.ran).toHaveLength(1);
  });

  it.each(variants)('RT-07: still refused after a denial with a %s', async (_n, title) => {
    const call = w.serve(rail());
    await call('demo_create', { title: 'Hello' });
    w.store.deny((await call('demo_create', { title: 'Hello' })).approval!.id, Date.now());
    expect((await call('demo_create', { title })).error?.code).toBe('APPROVAL_DENIED');
    expect(w.exec.ran).toHaveLength(1);
  });
});
