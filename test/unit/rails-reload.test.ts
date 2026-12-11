/**
 * Rails that change while PageRail runs: `pagerail rail put` / `rm` (src/rails-admin.ts), the runtime's
 * reload and directory watch (src/runtime.ts), and the MCP tool list following it (tools/list_changed).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import { createMcpServer } from '../../src/mcp/server.js';
import { paths } from '../../src/local/paths.js';
import { putRail, removeRail } from '../../src/rails-admin.js';
import { type Runtime, createRuntime, openStore } from '../../src/runtime.js';
import type { Store } from '../../src/store/store.js';

const railYaml = (name: string, risk: 'read' | 'write' | 'destructive' = 'destructive', description = name) =>
  stringify({
    name,
    description,
    risk,
    site: 'demo',
    allowed_origins: ['http://localhost:1'],
    params: { type: 'object', required: ['title'], properties: { title: { type: 'string', maxLength: 50 } } },
    steps: [
      { goto: '/x?t={{title}}' },
      ...(risk === 'read' ? [] : [{ click: { role: 'button', name: 'Save' }, commit: true, expect: { response: { url_matches: '/save' } } }]),
    ],
  });

let prevHome: string | undefined;
let railsDir: string;
let work: string;
const closers: Array<() => unknown> = [];

beforeEach(() => {
  prevHome = process.env.PAGERAIL_HOME;
  process.env.PAGERAIL_HOME = mkdtempSync(join(tmpdir(), 'pagerail-home-'));
  railsDir = mkdtempSync(join(tmpdir(), 'pagerail-rails-'));
  writeFileSync(join(railsDir, 'sites.yaml'), 'demo:\n  title: 演示站\n  url: http://localhost:1/\n');
  work = mkdtempSync(join(tmpdir(), 'pagerail-work-'));
});
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
  if (prevHome === undefined) delete process.env.PAGERAIL_HOME;
  else process.env.PAGERAIL_HOME = prevHome;
});

function store(): Store {
  const s = openStore();
  closers.push(() => s.db.close());
  return s;
}

/** A pending approval for this rail, as the Gateway would create it. */
function pendingApproval(s: Store, rail: string): string {
  return s.createOrReusePending({
    newId: () => Math.random().toString(36).slice(2, 10).toUpperCase(),
    rail, paramsHash: `h-${rail}`, keyHash: null, windowMs: null, paramsPreview: '{}', reasons: ['destructive'], conflictCallId: null, now: Date.now(),
  }).id;
}

describe('rail put / rm', () => {
  it('adds, replaces (keeping the old version, expiring its approvals), and removes a rail', () => {
    const s = store();
    expect(putRail(railsDir, railYaml('demo_del'), s)).toMatchObject({ status: 'added', rail: 'demo_del', risk: 'destructive', expired_approvals: 0 });
    expect(putRail(railsDir, railYaml('demo_del'), s)).toMatchObject({ status: 'unchanged' });

    const id = pendingApproval(s, 'demo_del');
    const other = pendingApproval(s, 'demo_other');
    const replaced = putRail(railsDir, railYaml('demo_del', 'destructive', 'changed'), s);
    expect(replaced).toMatchObject({ status: 'replaced', expired_approvals: 1 });
    expect(readFileSync((replaced as { backup: string }).backup, 'utf8')).toBe(railYaml('demo_del'));
    expect(readFileSync(join(railsDir, 'demo_del.rail.yaml'), 'utf8')).toContain('changed');
    expect(s.getApproval(id)?.status).toBe('expired');
    expect(s.getApproval(other)?.status).toBe('pending'); // other rails are not affected

    const removed = removeRail(railsDir, 'demo_del', s);
    expect(removed).toMatchObject({ status: 'removed', rail: 'demo_del' });
    expect(existsSync(join(railsDir, 'demo_del.rail.yaml'))).toBe(false);
    expect(readdirSync(paths.railHistoryDir())).toHaveLength(2);
    expect(removeRail(railsDir, 'demo_del', s)).toEqual({ status: 'not_found', rail: 'demo_del' });
  });

  it('writes nothing when the rail file changed after the person saw it', () => {
    const s = store();
    expect(putRail(railsDir, railYaml('demo_new'), s, { expectPrevious: null })).toMatchObject({ status: 'added' });
    // shown as new, but meanwhile someone wrote it
    expect(putRail(railsDir, railYaml('demo_new', 'destructive', 'v2'), s, { expectPrevious: null })).toMatchObject({ status: 'invalid' });
    // shown with a previous version that is no longer the one on disk
    expect(putRail(railsDir, railYaml('demo_new', 'destructive', 'v2'), s, { expectPrevious: 'something else' })).toMatchObject({ status: 'invalid' });
    expect(readFileSync(join(railsDir, 'demo_new.rail.yaml'), 'utf8')).toBe(railYaml('demo_new'));
    expect(putRail(railsDir, railYaml('demo_new', 'destructive', 'v2'), s, { expectPrevious: railYaml('demo_new') })).toMatchObject({ status: 'replaced' });
  });

  it('writes nothing that would not compile, and names the file after the rail', () => {
    const s = store();
    expect(putRail(railsDir, railYaml('Bad Name'), s).status).toBe('invalid');
    expect(readdirSync(railsDir)).toEqual(['sites.yaml']);
    expect(putRail(railsDir, railYaml('demo_x'), s)).toMatchObject({ status: 'added', file: join(railsDir, 'demo_x.rail.yaml') });
  });

  it('the CLI prints JSON for ls / put / rm', () => {
    const cli = (...args: string[]) => {
      try {
        return { code: 0, json: JSON.parse(execFileSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'src/cli/index.ts', 'rail', ...args, '--rails', railsDir], {
          env: process.env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
        }).trim()) };
      } catch (e) {
        const x = e as { status?: number; stdout?: string };
        return { code: x.status, json: JSON.parse(String(x.stdout).trim()) };
      }
    };
    // adding or changing a rail opens a window for the person (test/component/rail-confirm.test.ts);
    // the CLI answers without one when nothing would be written
    const bad = join(work, 'bad.rail.yaml');
    writeFileSync(bad, railYaml('Bad Name', 'read'));
    expect(cli('put', bad)).toMatchObject({ code: 1, json: { status: 'invalid' } });
    const f = join(work, 'mine.rail.yaml');
    writeFileSync(f, railYaml('demo_read', 'read'));
    writeFileSync(join(railsDir, 'demo_read.rail.yaml'), railYaml('demo_read', 'read'));
    expect(cli('put', f)).toMatchObject({ code: 0, json: { status: 'unchanged', rail: 'demo_read' } });
    expect(cli('ls')).toMatchObject({ code: 0, json: { rails: [{ name: 'demo_read', risk: 'read', required: ['title'] }], invalid: [] } });
    expect(cli('rm', 'demo_read')).toMatchObject({ code: 0, json: { status: 'removed' } });
    expect(cli('rm', 'demo_read')).toMatchObject({ code: 1, json: { status: 'not_found' } });
  }, 60_000);
});

describe('hot reload', () => {
  function runtime(): Runtime {
    const rt = createRuntime({ railsDir, trace: false, headless: true });
    closers.push(() => rt.close());
    return rt;
  }

  it('swaps in the new set, expires approvals of changed or removed rails, and keeps the old set when a rail is invalid', async () => {
    writeFileSync(join(railsDir, 'demo_a.rail.yaml'), railYaml('demo_a'));
    writeFileSync(join(railsDir, 'demo_b.rail.yaml'), railYaml('demo_b'));
    const rt = runtime();
    const s = store();
    const onA = pendingApproval(s, 'demo_a');
    const onB = pendingApproval(s, 'demo_b');

    writeFileSync(join(railsDir, 'demo_a.rail.yaml'), railYaml('demo_a', 'destructive', 'changed'));
    writeFileSync(join(railsDir, 'demo_c.rail.yaml'), railYaml('demo_c', 'read'));
    const r = rt.reload();
    expect(r).toMatchObject({ ok: true, added: ['demo_c'], changed: ['demo_a'], removed: [], expiredApprovals: 1 });
    expect(rt.rails.map((x) => x.doc.name)).toEqual(['demo_a', 'demo_b', 'demo_c']);
    expect(s.getApproval(onA)?.status).toBe('expired');
    expect(s.getApproval(onB)?.status).toBe('pending');
    // the Gateway uses the new set
    expect((await rt.gateway.call({ rail: 'demo_c', params: { title: 1 }, origin: 'cli' })).error?.code).toBe('INVALID_PARAMS');

    // an invalid file anywhere: nothing changes, not even the valid edits next to it
    writeFileSync(join(railsDir, 'demo_b.rail.yaml'), railYaml('demo_b', 'destructive', 'changed too'));
    writeFileSync(join(railsDir, 'demo_d.rail.yaml'), 'name: [');
    const bad = rt.reload();
    expect(bad.ok).toBe(false);
    expect(bad.failures).toHaveLength(1);
    expect(rt.rails.map((x) => x.doc.name)).toEqual(['demo_a', 'demo_b', 'demo_c']);
    expect(s.getApproval(onB)?.status).toBe('pending');

    // fixed: the pending edits go through together, and removed rails disappear
    writeFileSync(join(railsDir, 'demo_d.rail.yaml'), railYaml('demo_d', 'read'));
    removeRail(railsDir, 'demo_c', s);
    expect(rt.reload()).toMatchObject({ ok: true, added: ['demo_d'], changed: ['demo_b'], removed: ['demo_c'] });
    expect(s.getApproval(onB)?.status).toBe('expired');
    expect((await rt.gateway.call({ rail: 'demo_c', params: { title: 'x' }, origin: 'cli' })).error?.message).toContain('unknown rail');
  });

  it('watches the rails directory by itself', async () => {
    const rt = runtime();
    const seen: string[][] = [];
    const stop = rt.watch((r) => seen.push(r.added), 200);
    closers.push(stop);
    putRail(railsDir, railYaml('demo_w', 'read'), store());
    for (let i = 0; i < 50 && !seen.some((a) => a.includes('demo_w')); i++) await new Promise((res) => setTimeout(res, 100));
    expect(seen.flat()).toContain('demo_w');
    expect(rt.rails.map((x) => x.doc.name)).toEqual(['demo_w']);
  });

  it('the MCP tool list follows, with a tools/list_changed notification', async () => {
    writeFileSync(join(railsDir, 'demo_a.rail.yaml'), railYaml('demo_a', 'read'));
    const rt = runtime();
    const server = createMcpServer(rt.gateway, rt.rails);
    const [c, sv] = InMemoryTransport.createLinkedPair();
    await server.connect(sv);
    const client = new Client({ name: 'reload-client', version: '0.0.0' });
    let notified = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => { notified++; });
    await client.connect(c);
    closers.push(() => client.close());
    expect(client.getServerCapabilities()?.tools).toEqual({ listChanged: true });
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['demo_a']);

    writeFileSync(join(railsDir, 'demo_b.rail.yaml'), railYaml('demo_b', 'read'));
    await server.setRails(rt.reload().rails);
    for (let i = 0; i < 20 && !notified; i++) await new Promise((res) => setTimeout(res, 50));
    expect(notified).toBe(1);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['demo_a', 'demo_b']);
  });
});
