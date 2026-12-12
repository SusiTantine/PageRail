/**
 * End-to-end tests against the Docker WordPress (demo/wordpress). Run with PAGERAIL_WP=1.
 * The oracle is wp-cli querying the database directly — never PageRail's own result.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ExecResult, Executor } from '../../src/executor/executor.js';
import type { AuthProfile } from '../../src/local/profiles.js';
import { type CompiledRail } from '../../src/spec/compile.js';
import { compileRailDir } from '../../src/rails/load.js';
import { demoRailsDir } from '../demo-rails.js';

const ORIGIN = 'http://localhost:8080';
const COMPOSE = join('demo', 'wordpress', 'docker-compose.yml');
// `npm run test:wp`, or PAGERAIL_WP=1 with any vitest invocation
const enabled = process.env.PAGERAIL_WP === '1' || process.env.npm_lifecycle_event === 'test:wp';

function wp(...args: string[]): string {
  return execFileSync('docker', ['compose', '-f', COMPOSE, 'run', '--rm', '-T', 'cli', ...args], {
    encoding: 'utf8',
    env: { ...process.env, MSYS_NO_PATHCONV: '1' },
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}
const postField = (id: number, field: string) => wp('post', 'get', String(id), `--field=${field}`);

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

describe.skipIf(!enabled)('WordPress end-to-end', () => {
  const profile: AuthProfile = { name: 'wp_admin', origin: ORIGIN, locale: 'en-US', loginUrlPattern: '/wp-login\\.php' };
  const statePath = join(mkdtempSync(join(tmpdir(), 'pagerail-it-')), 'wp_admin.state.json');
  const executor = new Executor({ trace: false });
  let rails: Map<string, CompiledRail>;

  beforeAll(async () => {
    execFileSync('bash', [join('demo', 'wordpress', 'reset.sh')], { stdio: 'ignore', env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
    await scriptedLogin(statePath); // after reset: the session token lives in the database
    const { rails: list, failures } = compileRailDir(demoRailsDir(), { profiles: new Map([['wp_admin', profile]]) });
    expect(failures.map((f) => f.message)).toEqual([]);
    rails = new Map(list.map((r) => [r.doc.name, r]));
  }, 120_000);
  afterAll(() => executor.close());

  async function call(name: string, params: Record<string, unknown>): Promise<ExecResult> {
    const rail = rails.get(name);
    if (!rail) throw new Error(`no rail ${name}`);
    expect(rail.validateParams(params)).toBe(true);
    return executor.run(
      { rail, params, profile, storageStatePath: statePath },
      { callId: `it-${name}`, deadline: Date.now() + rail.callTimeoutMs, onCommitting: () => true },
    );
  }

  const title = `Integration draft ${Date.now()}`;
  let postId = 0;

  it('wp_create_draft creates exactly one draft with the given title', async () => {
    const r = await call('wp_create_draft', { title });
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    postId = r.data?.post_id as number;
    expect(Number.isInteger(postId)).toBe(true);
    expect(postField(postId, 'post_title')).toBe(title);
    expect(postField(postId, 'post_status')).toBe('draft');
    expect(wp('post', 'list', '--post_type=post', '--post_status=draft', `--title=${title}`, '--format=count')).toBe('1');
  }, 90_000);

  it('wp_search_posts finds it', async () => {
    const r = await call('wp_search_posts', { query: title });
    expect(r.error).toBeUndefined();
    expect(r.data?.posts).toEqual([{ id: postId, title }]);
  }, 60_000);

  it('wp_trash_post stops at the precondition when the title does not match, leaving the post intact', async () => {
    const r = await call('wp_trash_post', { post_id: postId, expected_title: 'Some other post' });
    expect(r.error).toMatchObject({ code: 'ASSERTION_FAILED', step: 2 });
    expect(r.committed).toBe(false); // side_effect: none
    expect(postField(postId, 'post_status')).toBe('draft');
  }, 60_000);

  it('wp_trash_post moves the post to the trash', async () => {
    const r = await call('wp_trash_post', { post_id: postId, expected_title: title });
    expect(r.error).toBeUndefined();
    expect(r.data).toEqual({ trashed_id: postId });
    expect(postField(postId, 'post_status')).toBe('trash');
  }, 60_000);

  it('stores titles with quotes, ampersands, markup and double spaces exactly (literal parameter passing)', async () => {
    const tricky = `He said "hi" & <b>bold</b>  twice ${Date.now()}`;
    const r = await call('wp_create_draft', { title: tricky });
    expect(r.error).toBeUndefined();
    // WordPress strips disallowed HTML from titles for users without unfiltered_html; admin keeps it
    expect(postField(r.data?.post_id as number, 'post_title')).toBe(tricky);
  }, 90_000);
});
