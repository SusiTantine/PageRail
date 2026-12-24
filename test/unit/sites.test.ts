/**
 * The site table (src/rails/sites.ts): parsing, the R20 checks, `pagerail site put / rm`, hot reload when a site
 * moves, and what the MCP server shows (a short label per tool, the full table once in the instructions).
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import { createMcpServer } from '../../src/mcp/server.js';
import { putSite, removeSite } from '../../src/rails/admin.js';
import { createRuntime, openStore } from '../../src/runtime.js';
import { findSite, parseSites, siteLabel } from '../../src/spec/site.js';
import { RailCompileError, compileRailObject } from '../../src/spec/compile.js';
import { compileRailDir } from '../../src/rails/load.js';
import type { Store } from '../../src/store/store.js';

const SITES = parseSites([
  'hr:',
  '  title: 人事系统',
  '  url: https://oa.example.com/portal/hr/index.html?from=menu',
  'oa:',
  '  title: 办公门户',
  '  url: https://oa.example.com/',
].join('\n'));

const railDoc = (over: Record<string, unknown> = {}) => ({
  name: 'hr_find_person',
  description: 'find a person',
  risk: 'read',
  site: 'hr',
  params: { type: 'object', required: ['q'], properties: { q: { type: 'string', maxLength: 20 } } },
  steps: [{ goto: '/portal/hr/search?q={{q}}' }],
  ...over,
});
const errorsOf = (raw: unknown, sites = SITES): string[] => {
  try {
    compileRailObject(raw, { sites });
    return [];
  } catch (e) {
    if (!(e instanceof RailCompileError)) throw e;
    return e.diagnostics.filter((d) => d.level === 'error').map((d) => `${d.rule} ${d.path}`);
  }
};

describe('site table', () => {
  it('parses entries and refuses bad ones', () => {
    expect(SITES.get('hr')).toEqual({ code: 'hr', title: '人事系统', url: 'https://oa.example.com/portal/hr/index.html?from=menu', origin: 'https://oa.example.com' });
    for (const bad of [
      'hr_oa:\n  title: x\n  url: https://a.example/', // underscore: the prefix would be ambiguous
      'hr:\n  url: https://a.example/',
      'hr:\n  title: x\n  url: ftp://a.example/',
      'hr:\n  title: x\n  url: https://u:p@a.example/',
      'hr:\n  title: x\n  url: https://a.example/\n  extra: 1',
      '- hr',
    ]) expect(() => parseSites(bad), bad).toThrow();
  });

  it('labels a site briefly, and finds the site of a URL', () => {
    expect(siteLabel(SITES.get('oa')!)).toBe('oa.example.com');
    expect(siteLabel(SITES.get('hr')!)).toBe('oa.example.com/portal/hr/index.html');
    const long = parseSites('x1:\n  title: x\n  url: https://a-very-long-host-name.example-group.com.cn/some/deep/path/\n').get('x1')!;
    expect(siteLabel(long)).toHaveLength(40);
    expect(siteLabel(long).endsWith('…')).toBe(true);
    // same host: the entry whose path matches wins
    expect(findSite(SITES, 'https://oa.example.com/portal/hr/index.html?id=3')?.code).toBe('hr');
    expect(findSite(SITES, 'https://oa.example.com/mail')?.code).toBe('oa');
    expect(findSite(SITES, 'https://other.example/')).toBeUndefined();
  });
});

describe('R20 and allowed_origins from the site', () => {
  it('fills allowed_origins from the site when left out', () => {
    const r = compileRailObject(railDoc(), { sites: SITES });
    expect(r.doc.allowed_origins).toEqual(['https://oa.example.com']);
    expect(r.site?.code).toBe('hr');
  });

  it('requires a known site, the name prefix, and the site among allowed_origins', () => {
    expect(errorsOf(railDoc({ site: undefined, allowed_origins: ['https://oa.example.com'] }))).toEqual(['R20 /site']);
    expect(errorsOf(railDoc({ site: 'crm' }))).toEqual(['R5 /allowed_origins']); // nothing to fill it from
    expect(errorsOf(railDoc({ site: 'crm', allowed_origins: ['https://oa.example.com'] }))).toEqual(['R20 /site', 'R20 /name']);
    expect(errorsOf(railDoc({ name: 'oa_find_person' }))).toEqual(['R20 /name']);
    expect(errorsOf(railDoc({ allowed_origins: ['https://other.example'] }))).toContain('R20 /site');
    expect(errorsOf(railDoc({ site: undefined, allowed_origins: undefined }))).toEqual(['R5 /allowed_origins']);
  });

  it('is skipped without a site table (rails compiled on their own)', () => {
    expect(() => compileRailObject(railDoc({ site: undefined, allowed_origins: ['https://oa.example.com'] }))).not.toThrow();
  });

  it('a rails directory with a broken site table reports it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pagerail-sites-'));
    writeFileSync(join(dir, 'sites.yaml'), 'Bad:\n  title: x\n  url: nope\n');
    const { failures } = compileRailDir(dir, { profiles: null });
    expect(failures.map((f) => f.file)).toEqual([join(dir, 'sites.yaml')]);
  });
});

// ------------------------------------------------------------------ site put / rm, reload, MCP

let prevHome: string | undefined;
let railsDir: string;
const closers: Array<() => unknown> = [];
beforeEach(() => {
  prevHome = process.env.PAGERAIL_HOME;
  process.env.PAGERAIL_HOME = mkdtempSync(join(tmpdir(), 'pagerail-home-'));
  railsDir = mkdtempSync(join(tmpdir(), 'pagerail-rails-'));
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
const writeRail = (doc: Record<string, unknown>) => writeFileSync(join(railsDir, `${doc.name as string}.rail.yaml`), stringify(doc));
const pending = (s: Store, rail: string) => s.createOrReusePending({
  newId: () => Math.random().toString(36).slice(2, 10).toUpperCase(),
  rail, paramsHash: `h-${rail}`, keyHash: null, windowMs: null, paramsPreview: '{}', reasons: ['destructive'], conflictCallId: null, now: Date.now(),
}).id;

describe('site put / rm', () => {
  it('adds and changes sites, keeping comments; refuses a change that breaks a rail', () => {
    const s = store();
    writeFileSync(join(railsDir, 'sites.yaml'), '# 我们的站点\n');
    expect(putSite(railsDir, 'hr', { title: '人事系统', url: 'https://oa.example.com/hr/' }, s)).toMatchObject({ status: 'added', rails: [] });
    writeRail(railDoc({ steps: [{ goto: '/hr/search?q={{q}}' }] }));
    writeRail(railDoc({ name: 'hr_pinned', allowed_origins: ['https://oa.example.com'], steps: [{ goto: '/hr/x?q={{q}}' }] }));
    expect(putSite(railsDir, 'hr', { title: '人事系统', url: 'https://oa.example.com/hr/' }, s)).toMatchObject({ status: 'unchanged', rails: ['hr_find_person', 'hr_pinned'] });

    // hr_pinned lists its origins itself: moving the site to another host breaks it, so nothing is written
    const moved = putSite(railsDir, 'hr', { title: '人事系统', url: 'https://hr.example.com/' }, s);
    expect(moved.status).toBe('invalid');
    expect(JSON.stringify(moved)).toContain('hr_pinned');
    expect(readFileSync(join(railsDir, 'sites.yaml'), 'utf8')).toContain('https://oa.example.com/hr/');

    // a new entry path on the same host is fine; approvals of the site's rails expire with the address
    const id = pending(s, 'hr_find_person');
    const r = putSite(railsDir, 'hr', { title: '人事', url: 'https://oa.example.com/hr/v2/' }, s);
    expect(r).toMatchObject({ status: 'replaced', expired_approvals: 1 });
    expect(s.getApproval(id)?.status).toBe('expired');
    expect(readFileSync(join(railsDir, 'sites.yaml'), 'utf8')).toMatch(/^# 我们的站点\n/);

    expect(putSite(railsDir, 'Bad', { title: 'x', url: 'https://a.example/' }, s).status).toBe('invalid');
  });

  it('refuses to move a site to another host while a rail takes its allowed_origins from it', () => {
    const s = store();
    putSite(railsDir, 'hr', { title: '人事系统', url: 'https://oa.example.com/' }, s);
    writeRail(railDoc()); // no allowed_origins of its own, no profile
    const id = pending(s, 'hr_find_person');
    const before = readFileSync(join(railsDir, 'sites.yaml'), 'utf8');
    for (const url of ['https://attacker.example/', 'http://oa.example.com/', 'https://oa.example.com:8443/']) {
      const r = putSite(railsDir, 'hr', { title: '人事系统', url }, s);
      expect(r.status, url).toBe('invalid');
      expect(JSON.stringify(r)).toContain('hr_find_person');
      expect(JSON.stringify(r)).toContain('allowed_origins');
    }
    expect(readFileSync(join(railsDir, 'sites.yaml'), 'utf8')).toBe(before);
    expect(s.getApproval(id)?.status).toBe('pending');

    // a rail that lists both hosts itself was confirmed with both: the site may move between them
    writeRail(railDoc({ allowed_origins: ['https://oa.example.com', 'https://hr.example.com'], steps: [{ goto: 'https://oa.example.com/search?q={{q}}' }] }));
    expect(putSite(railsDir, 'hr', { title: '人事系统', url: 'https://hr.example.com/' }, s)).toMatchObject({ status: 'replaced', expired_approvals: 1 });
  });

  it('removes a site only when no rail uses it', () => {
    const s = store();
    putSite(railsDir, 'hr', { title: '人事系统', url: 'https://oa.example.com/' }, s);
    putSite(railsDir, 'crm', { title: '客户系统', url: 'https://crm.example.com/' }, s);
    writeRail(railDoc());
    expect(removeSite(railsDir, 'hr')).toEqual({ status: 'in_use', site: 'hr', rails: ['hr_find_person'] });
    expect(removeSite(railsDir, 'crm')).toMatchObject({ status: 'removed', site: 'crm' });
    expect(removeSite(railsDir, 'crm')).toEqual({ status: 'not_found', site: 'crm' });
    expect([...parseSites(readFileSync(join(railsDir, 'sites.yaml'), 'utf8')).keys()]).toEqual(['hr']);
  });

  it('the CLI lists sites with their rails, and finds the site of a link', () => {
    const s = store();
    putSite(railsDir, 'hr', { title: '人事系统', url: 'https://oa.example.com/' }, s);
    writeRail(railDoc());
    const cli = (...args: string[]) => JSON.parse(execFileSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'src/cli/index.ts', 'site', ...args, '--rails', railsDir], {
      env: process.env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    }).trim()) as unknown;
    expect(cli('ls')).toEqual({ sites: [{ code: 'hr', title: '人事系统', url: 'https://oa.example.com/', rails: ['hr_find_person'] }] });
    expect(cli('ls', '--url', 'https://oa.example.com/portal/hr/search?q=1')).toMatchObject({ sites: [{ code: 'hr' }] });
    expect(cli('ls', '--url', 'https://elsewhere.example/')).toEqual({ sites: [] });
  }, 60_000);
});

describe('runtime and MCP', () => {
  it('a site moving counts as a change of its rails on reload', () => {
    const s = store();
    putSite(railsDir, 'hr', { title: '人事系统', url: 'https://oa.example.com/' }, s);
    writeRail(railDoc());
    const rt = createRuntime({ railsDir, trace: false, headless: true });
    closers.push(() => rt.close());
    const id = pending(s, 'hr_find_person');
    writeFileSync(join(railsDir, 'sites.yaml'), 'hr:\n  title: 人事系统\n  url: https://oa2.example.com/\n');
    expect(rt.reload()).toMatchObject({ ok: true, changed: ['hr_find_person'], expiredApprovals: 1 });
    expect(s.getApproval(id)?.status).toBe('expired');
    expect(rt.rails[0]?.doc.allowed_origins).toEqual(['https://oa2.example.com']);
  });

  it('shows a short site label per tool and the full table once in the instructions', async () => {
    const s = store();
    putSite(railsDir, 'hr', { title: '人事系统', url: 'https://oa.example.com/portal/hr/index.html?from=menu' }, s);
    writeRail(railDoc());
    writeRail(railDoc({ name: 'hr_list_people' }));
    const rt = createRuntime({ railsDir, trace: false, headless: true });
    closers.push(() => rt.close());
    const server = createMcpServer(rt.gateway, rt.rails);
    const [c, sv] = InMemoryTransport.createLinkedPair();
    await server.connect(sv);
    const client = new Client({ name: 'sites-client', version: '0.0.0' });
    await client.connect(c);
    closers.push(() => client.close());

    const { tools } = await client.listTools();
    for (const t of tools) {
      expect(t.description).toContain('站点：人事系统（oa.example.com/portal/hr/index.html）');
      expect(t.description).not.toContain('from=menu');
    }
    const instructions = client.getInstructions() ?? '';
    expect(instructions).toContain('- hr：人事系统 https://oa.example.com/portal/hr/index.html?from=menu');
    expect(instructions.split('oa.example.com').length - 1).toBe(1); // the full address once, however many rails
  });
});
