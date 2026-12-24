/** Shared setup of the red-team regression tests: a real Store and Gateway, an executor that only records. */
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExecControl, ExecInput, ExecResult } from '../../src/executor/executor.js';
import { AuditLog } from '../../src/gateway/audit.js';
import { Gateway, type GatewayOptions, type RailExecutor } from '../../src/gateway/gateway.js';
import { sealValues } from '../../src/local/local-key.js';
import { type CompiledRail, compileRailObject } from '../../src/spec/compile.js';
import { openDb } from '../../src/store/db.js';
import { Store } from '../../src/store/store.js';

export const ZWJ = String.fromCodePoint(0x200d);
export const ZWNJ = String.fromCodePoint(0x200c);
export const NBSP = String.fromCodePoint(0xa0);
export const RLO = String.fromCodePoint(0x202e);

export function mkRail(name: string, risk: 'write' | 'destructive', extra: Record<string, unknown> = {}): CompiledRail {
  return compileRailObject({
    name,
    description: name,
    risk,
    allowed_origins: ['http://localhost:1'],
    params: {
      type: 'object',
      required: ['title'],
      properties: { title: { type: 'string', maxLength: 50 }, pin: { type: 'string', maxLength: 50, 'x-sensitive': true } },
    },
    steps: [{ goto: '/x' }, { click: { role: 'button', name: 'Save' }, commit: true, expect: { response: { url_matches: '/save' } } }],
    ...extra,
  });
}

/** Records the first step of every rail it is asked to run; touches no network. */
export class RecordingExecutor implements RailExecutor {
  ran: string[] = [];
  data: Record<string, unknown> = {};
  async run(input: ExecInput, ctl: ExecControl): Promise<ExecResult> {
    this.ran.push(String((input.rail.doc.steps[0] as { goto?: unknown }).goto));
    if (!ctl.onCommitting()) throw new Error('lease lost');
    return { ok: true, data: this.data, committed: true, stepsDone: 2, blockedRequests: [] };
  }
}

export function openWorld() {
  const dir = mkdtempSync(join(tmpdir(), 'pagerail-redteam-'));
  const auditDir = join(dir, 'audit');
  const dbFile = join(dir, 'state.db');
  const store = new Store(openDb(dbFile), 'proc-A');
  const exec = new RecordingExecutor();
  const gateways: Gateway[] = [];
  const key = randomBytes(32);
  /** A server process serving these rails; a second one stands for a restart (same state.db). */
  const serve = (...rails: CompiledRail[]) => serveWith({}, ...rails);
  const serveWith = (opts: Partial<GatewayOptions>, ...rails: CompiledRail[]) => {
    const gw = new Gateway(new Map(rails.map((r) => [r.doc.name, r])), store, exec, () => undefined, new AuditLog(auditDir), { pollMs: 5, hashKey: () => key, seal: (v, id) => sealValues(v, id), ...opts });
    gateways.push(gw);
    return (rail: string, params: Record<string, unknown>) => gw.call({ rail, params, origin: 'mcp' });
  };
  const close = () => {
    for (const g of gateways) g.close();
    store.db.close();
  };
  return { dbFile, store, exec, auditDir, serve, serveWith, close };
}
