/**
 * The whole stack over real stdio MCP against the Docker WordPress (run with `npm run test:wp`).
 * Oracle: wp-cli reading the database directly.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CallResult } from '../../src/gateway/result.js';
import { openDb } from '../../src/store/db.js';
import { Store } from '../../src/store/store.js';
import { demoRailsDir } from '../demo-rails.js';

const ORIGIN = 'http://localhost:8080';
const COMPOSE = join('demo', 'wordpress', 'docker-compose.yml');
const enabled = process.env.PAGERAIL_WP === '1' || process.env.npm_lifecycle_event === 'test:wp';

function wp(...args: string[]): string {
  return execFileSync('docker', ['compose', '-f', COMPOSE, 'run', '--rm', '-T', 'cli', ...args], {
    encoding: 'utf8',
    env: { ...process.env, MSYS_NO_PATHCONV: '1' },
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

/** Test fixture only: PageRail itself never types credentials (users run `pagerail login`). */
async function scriptedLogin(statePath: string): Promise<void> {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ locale: 'en-US' });
  const page = await ctx.newPage();
  await page.goto(`${ORIGIN}/wp-login.php`);
  await page.getByLabel('Username or Email Address').fill('admin');
  await page.getByLabel('Password', { exact: true }).fill('pagerail-demo');
  await page.getByRole('button', { name: 'Log In' }).click();
  await page.waitForURL(/\/wp-admin\//);
  await ctx.storageState({ path: statePath });
  await browser.close();
}

describe.skipIf(!enabled)('MCP over stdio + WordPress', () => {
  const home = mkdtempSync(join(tmpdir(), 'pagerail-mcp-home-'));
  let client: Client;

  /** What the human does in the `pagerail review` window (clicks in real life). */
  function approve(id: string): void {
    const store = new Store(openDb(join(home, 'state.db')), 'human');
    const a = store.getApproval(id);
    if (!a) throw new Error(`no approval ${id}`);
    const now = Date.now();
    expect(store.approve(id, store.liveConflicts(a, now).map((c) => c.call_id), now)).toBe(true);
    store.db.close();
  }

  async function call(name: string, args: Record<string, unknown>): Promise<CallResult> {
    const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
    return r.structuredContent as unknown as CallResult;
  }

  beforeAll(async () => {
    execFileSync('bash', [join('demo', 'wordpress', 'reset.sh')], { stdio: 'ignore', env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
    mkdirSync(join(home, 'profiles'), { recursive: true });
    writeFileSync(join(home, 'profiles', 'wp_admin.yaml'), "origin: http://localhost:8080\nlocale: en-US\nlogin_url_pattern: '/wp-login\\.php'\n");
    await scriptedLogin(join(home, 'profiles', 'wp_admin.state.json'));

    const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string'));
    client = new Client({ name: 'pagerail-it', version: '0.0.0' });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [resolve('node_modules/tsx/dist/cli.mjs'), resolve('src/cli/index.ts'), 'mcp', '--rails', demoRailsDir(), '--no-trace', '--headless'],
        env: { ...env, PAGERAIL_HOME: home },
        stderr: 'ignore',
      }),
    );
  }, 180_000);
  afterAll(async () => {
    await client?.close();
  });

  const title = `MCP draft ${Date.now()}`;
  const draftCount = () => wp('post', 'list', '--post_type=post', '--post_status=draft', `--title=${title}`, '--format=count');

  it('lists the three demo rails', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(['wp_create_draft', 'wp_search_posts', 'wp_trash_post']);
  });

  let firstId = 0;
  it('creates a draft', async () => {
    const r = await call('wp_create_draft', { title });
    expect(r.error).toBeNull();
    expect(r).toMatchObject({ ok: true, side_effect: 'committed' });
    firstId = r.data?.post_id as number;
    expect(draftCount()).toBe('1');
  }, 120_000);

  let approvalId = '';
  it('intercepts the duplicate without touching the site', async () => {
    const r = await call('wp_create_draft', { title });
    expect(r).toMatchObject({ status: 'PENDING_APPROVAL', side_effect: 'none', error: { code: 'COLLISION_PENDING' } });
    expect(r.approval?.conflict).toMatchObject({ status: 'succeeded', data: { post_id: firstId } });
    approvalId = r.approval?.id as string;
    expect(draftCount()).toBe('1');
  }, 120_000);

  it('runs the duplicate once after the user approves it', async () => {
    approve(approvalId);
    const r = await call('wp_create_draft', { title, _approval_id: approvalId });
    expect(r.ok).toBe(true);
    expect(r.data?.post_id).not.toBe(firstId);
    expect(draftCount()).toBe('2');
    const replay = await call('wp_create_draft', { title, _approval_id: approvalId });
    expect(replay.error?.code).toBe('APPROVAL_INVALID');
    expect(draftCount()).toBe('2');
  }, 180_000);

  it('requires approval for the destructive rail, then trashes exactly that post', async () => {
    const pending = await call('wp_trash_post', { post_id: firstId, expected_title: title });
    expect(pending.error?.code).toBe('APPROVAL_REQUIRED');
    expect(wp('post', 'get', String(firstId), '--field=post_status')).toBe('draft');
    approve(pending.approval?.id as string);
    const r = await call('wp_trash_post', { post_id: firstId, expected_title: title, _approval_id: pending.approval?.id });
    expect(r).toMatchObject({ ok: true, data: { trashed_id: firstId } });
    expect(wp('post', 'get', String(firstId), '--field=post_status')).toBe('trash');
  }, 180_000);

  it('wrote an audit line for every call', () => {
    const dir = join(home, 'audit');
    expect(existsSync(dir)).toBe(true);
    const lines = readdirSync(dir).flatMap((f) => readFileSync(join(dir, f), 'utf8').trim().split('\n'));
    const entries = lines.map((l) => JSON.parse(l) as { rail: string; status: string; origin: string });
    expect(entries.length).toBeGreaterThanOrEqual(6);
    expect(entries.every((e) => e.origin === 'mcp')).toBe(true);
    expect(entries.map((e) => e.status)).toContain('PENDING_APPROVAL');
  });
});
