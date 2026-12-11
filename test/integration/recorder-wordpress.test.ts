/**
 * Recorder end-to-end on the Docker WordPress (run with `npm run test:wp`):
 * record "create a draft" once, compile the draft, replay it with a different title,
 * and check the result with wp-cli (never with PageRail's own result).
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Executor } from '../../src/executor/executor.js';
import type { AuthProfile } from '../../src/local/profiles.js';
import { buildRail } from '../../src/recorder/build.js';
import { checkGrounding } from '../../src/recorder/ground.js';
import { startRecording } from '../../src/recorder/record.js';
import { toYaml } from '../../src/recorder/to-yaml.js';
import { compileRailSource } from '../../src/spec/compile.js';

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

describe.skipIf(!enabled)('recorder on WordPress', () => {
  const profile: AuthProfile = { name: 'wp_admin', origin: ORIGIN, locale: 'en-US', loginUrlPattern: '/wp-login\\.php' };
  const statePath = join(mkdtempSync(join(tmpdir(), 'pagerail-rec-')), 'wp_admin.state.json');
  const executor = new Executor({ trace: false });

  beforeAll(async () => {
    execFileSync('bash', [join('demo', 'wordpress', 'reset.sh')], { stdio: 'ignore', env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
    await scriptedLogin(statePath); // after reset: the session token lives in the database
  }, 120_000);
  afterAll(() => executor.close());

  it('records "create a draft"; the draft compiles and replays with a new title', async () => {
    const stamp = Date.now();
    const s = await startRecording({
      allowedOrigins: [ORIGIN],
      start: '/wp-admin/post-new.php',
      storageStatePath: statePath,
      locale: 'en-US',
      headless: true,
    });
    await s.page.getByLabel('Add title').fill(`Recorded original ${stamp}`);
    await s.page.getByRole('button', { name: 'Save Draft' }).click({ delay: 100 });
    await s.page.waitForURL(/post\.php\?post=\d+&action=edit/);
    await s.page.waitForTimeout(800);
    const rec = await s.stop();

    const built = buildRail(rec, { name: 'wp_recorded_draft', risk: 'write', authProfile: 'wp_admin' });
    const rail = compileRailSource(toYaml(built), { file: 'wp_recorded_draft.rail.yaml', profiles: new Map([['wp_admin', profile]]) });

    // locators come from Playwright's recorder; `exact: false` remains only where it could not be confirmed in time
    const steps = JSON.parse(JSON.stringify(rail.doc.steps), (k, v) => (k === 'exact' && v === false ? undefined : v)) as typeof rail.doc.steps;
    expect(steps[0]).toMatchObject({ goto: '/wp-admin/post-new.php' });
    expect(steps).toContainEqual({ fill: { role: 'textbox', name: 'Add title' }, value: '{{add_title}}' });
    // the same evidence the hand-written wp_create_draft uses, inferred from the recording
    const last = steps.at(-1);
    expect(last).toMatchObject({
      click: { role: 'button', name: 'Save Draft' },
      commit: true,
      expect: {
        response: { method: 'POST', url_matches: '/wp-admin/post\\.php$', status: 302 },
        text: { locator: { css: '#message' }, contains: 'Post draft updated.' },
      },
    });
    expect(last?.expect?.url_matches).toMatch(/^\/wp-admin\/post\\\.php\\\?post=\\d\+&action=edit/);
    expect(rail.doc.output).toEqual({ post_id: { from: 'url', capture: '[?&]post=(\\d+)', type: 'integer' } });
    const g = checkGrounding(rail, rec, { name: 'wp_recorded_draft', risk: 'write', allowed_origins: [ORIGIN], auth_profile: 'wp_admin' });
    expect(g.diagnostics.filter((d) => d.level === 'error')).toEqual([]);

    const title = `Recorded replay ${stamp}`;
    const params = { add_title: title };
    expect(rail.validateParams(params)).toBe(true);
    const r = await executor.run(
      { rail, params, profile, storageStatePath: statePath },
      { callId: 'it-recorded', deadline: Date.now() + rail.callTimeoutMs, onCommitting: () => true },
    );
    expect(r.error).toBeUndefined();
    const id = r.data?.post_id as number;
    expect(wp('post', 'get', String(id), '--field=post_title')).toBe(title);
    expect(wp('post', 'get', String(id), '--field=post_status')).toBe('draft');
    expect(wp('post', 'list', '--post_type=post', '--post_status=draft', `--title=${title}`, '--format=count')).toBe('1');
  }, 120_000);

  it('records a body typed into TinyMCE (an iframe); the draft replays with a new title and body', async () => {
    const stamp = Date.now();
    const s = await startRecording({ allowedOrigins: [ORIGIN], start: '/wp-admin/post-new.php', storageStatePath: statePath, locale: 'en-US', headless: true });
    await s.page.getByLabel('Add title').fill(`Rich original ${stamp}`);
    const editor = s.page.frameLocator('#content_ifr');
    await editor.locator('body').click();
    await s.page.keyboard.type('First body text');
    await s.page.waitForTimeout(2000); // like a person: WordPress ignores Save while its autosave is in flight
    await s.page.getByRole('button', { name: 'Save Draft' }).click({ delay: 100 });
    await s.page.waitForURL(/post\.php\?post=\d+&action=edit/);
    await s.page.waitForTimeout(800);
    const rec = await s.stop();

    const built = buildRail(rec, { name: 'wp_rich_draft', risk: 'write', authProfile: 'wp_admin' });
    const rail = compileRailSource(toYaml(built), { file: 'wp_rich_draft.rail.yaml', profiles: new Map([['wp_admin', profile]]) });
    const fills = rail.doc.steps.filter((st) => 'fill' in st) as Array<{ fill: { frame?: unknown }; value: string }>;
    expect(fills).toHaveLength(2);
    expect(fills[1]?.fill.frame).toBeDefined(); // the body is typed inside the editor iframe
    const g = checkGrounding(rail, rec, { name: 'wp_rich_draft', risk: 'write', allowed_origins: [ORIGIN], auth_profile: 'wp_admin' });
    expect(g.diagnostics.filter((d) => d.level === 'error')).toEqual([]);

    const names = Object.keys(rail.doc.params.properties);
    expect(names).toHaveLength(2);
    const title = `Rich replay ${stamp}`;
    const params = { [names[0] as string]: title, [names[1] as string]: 'Second body text' };
    expect(rail.validateParams(params)).toBe(true);
    const r = await executor.run(
      { rail, params, profile, storageStatePath: statePath },
      { callId: 'it-rich', deadline: Date.now() + rail.callTimeoutMs, onCommitting: () => true },
    );
    expect(r.error).toBeUndefined();
    const id = r.data?.post_id as number;
    expect(wp('post', 'get', String(id), '--field=post_title')).toBe(title);
    expect(wp('post', 'get', String(id), '--field=post_content')).toContain('Second body text');
  }, 120_000);
});
