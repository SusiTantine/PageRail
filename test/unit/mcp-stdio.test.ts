/**
 * `pagerail mcp` as an MCP client starts it: a child process on stdio, in a clean home where nobody has run
 * `pagerail login` yet. Rails whose auth profile does not exist are served (R23 is a warning there) and a call
 * reports that a login is needed; a profile whose origin the rail does not allow still keeps a set out (R11).
 */
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'vitest';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
});

/** Start `pagerail mcp` on `railsDir` with HOME and PAGERAIL_HOME in a fresh temporary directory. */
async function startServer(railsDir: string) {
  const home = mkdtempSync(join(tmpdir(), 'pagerail-clean-home-'));
  const pagerailHome = join(home, '.pagerail');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['node_modules/tsx/dist/cli.mjs', 'src/cli/index.ts', 'mcp', '--rails', railsDir, '--headless'],
    env: { ...process.env, HOME: home, USERPROFILE: home, PAGERAIL_HOME: pagerailHome } as Record<string, string>,
    cwd: process.cwd(),
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
  const client = new Client({ name: 'stdio-test', version: '0.0.0' });
  clients.push(client);
  let listChanged = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, async () => { listChanged++; });
  await client.connect(transport); // initialize
  // the warnings are written before the server connects; "serving" comes right after
  for (let i = 0; i < 100 && !stderr.includes('serving'); i++) await sleep(50);
  return { client, pagerailHome, stderr: () => stderr, listChanged: () => listChanged };
}

const names = async (client: Client) => (await client.listTools()).tools.map((t) => t.name).sort();

describe('pagerail mcp before any login', () => {
  it('starts with the repository rails, lists their tools, and a call asks for a login', async () => {
    const { client, stderr } = await startServer('rails');
    expect(await names(client)).toEqual(['wp_create_draft', 'wp_search_posts', 'wp_trash_post']);
    expect(stderr().match(/\[R23\] warn /g)).toHaveLength(3);
    expect(stderr()).toContain('pagerail login wp_admin --origin http://localhost:8080');
    expect(stderr()).not.toContain('refusing to start');

    const r = await client.callTool({ name: 'wp_search_posts', arguments: { query: 'hello' } });
    expect(r.isError).toBe(true);
    const text = (r.content as Array<{ type: string; text: string }>).map((c) => c.text).join('\n');
    expect(text).toContain('AUTH_EXPIRED');
    expect(text).toContain('尚未登录');
    expect(text).toContain('pagerail login wp_admin');
  });

  it('hot reload serves a rail whose profile is missing, and keeps the set when a profile origin is not allowed', async () => {
    const railsDir = mkdtempSync(join(tmpdir(), 'pagerail-rails-'));
    cpSync('rails', railsDir, { recursive: true });
    const { client, pagerailHome, stderr, listChanged } = await startServer(railsDir);
    const railFile = (name: string, profile: string) => [
      `name: ${name}`,
      'description: 列出文章',
      'risk: read',
      'site: wp',
      `auth_profile: ${profile}`,
      'params: { type: object, required: [q], properties: { q: { type: string, maxLength: 50 } } }',
      'steps:',
      '  - goto: "/wp-admin/edit.php?s={{q}}"',
      '',
    ].join('\n');
    const waitFor = async (cond: () => boolean) => {
      for (let i = 0; i < 200 && !cond(); i++) await sleep(50);
    };

    // a profile nobody has created: the rail joins the set
    writeFileSync(join(railsDir, 'wp_list_mine.rail.yaml'), railFile('wp_list_mine', 'nobody'));
    await waitFor(() => listChanged() > 0);
    expect(await names(client)).toEqual(['wp_create_draft', 'wp_list_mine', 'wp_search_posts', 'wp_trash_post']);

    // a profile for another site: the new set is refused, the previous one stays
    mkdirSync(join(pagerailHome, 'profiles'), { recursive: true });
    writeFileSync(join(pagerailHome, 'profiles', 'other_admin.yaml'), 'origin: http://other.example:1\n');
    writeFileSync(join(railsDir, 'wp_list_other.rail.yaml'), railFile('wp_list_other', 'other_admin'));
    await waitFor(() => stderr().includes('still serving the previous'));
    expect(stderr()).toContain('[R11] error');
    expect(stderr()).toContain('still serving the previous 4 rail(s)');
    expect(await names(client)).toEqual(['wp_create_draft', 'wp_list_mine', 'wp_search_posts', 'wp_trash_post']);
  });
});

describe('pagerail mcp when the client goes away', () => {
  it('answers what it was sent, then exits by itself once stdin is closed', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pagerail-stdin-'));
    // one process (no tsx wrapper), so that its exit is the server's exit
    const p = spawn(process.execPath, ['--import', 'tsx', 'src/cli/index.ts', 'mcp', '--rails', 'rails', '--headless'], {
      env: { ...process.env, PAGERAIL_HOME: home }, stdio: ['pipe', 'pipe', 'ignore'],
    });
    try {
      let stdout = '';
      p.stdout.on('data', (d: Buffer) => { stdout += d.toString('utf8'); });
      const exit = new Promise<number | null>((resolve) => { p.on('close', (code) => resolve(code)); });
      const send = (m: object) => p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
      send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
      send({ method: 'notifications/initialized' });
      send({ id: 2, method: 'tools/list' });
      p.stdin.end();
      expect(await Promise.race([exit, sleep(15_000).then(() => 'still running')])).toBe(0);
      const ids = stdout.trim().split('\n').map((l) => (JSON.parse(l) as { id?: number }).id);
      expect(ids).toEqual([1, 2]);
    } finally {
      p.kill();
    }
  });
});
