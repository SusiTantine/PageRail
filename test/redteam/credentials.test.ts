/**
 * Red team, RT-13: the user name and password of PAGERAIL_PROXY never reach Playwright, whichever way a browser
 * is started. Playwright would send them to any website answering 401 and write them into traces.
 */
import { readFileSync, readdirSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Browser, type Page, chromium } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { reviewApprovals } from '../../src/confirm/approval-window.js';
import { confirmRail } from '../../src/confirm/rail-confirm.js';
import { Executor } from '../../src/executor/executor.js';
import { captureSession } from '../../src/local/login.js';
import { startRecording } from '../../src/recorder/record.js';
import { runTrial } from '../../src/recorder/trial.js';
import { compileRailObject } from '../../src/spec/compile.js';
import { mkRail, openWorld } from './harness.js';

const SECRETS = ['us@er', 'us%40er', 's3cret/pw', 's3cret%2Fpw', Buffer.from('us@er:s3cret/pw').toString('base64')];

/** Everything handed to Playwright, and everything printed. */
let handed: Array<{ to: string; args: unknown }>;
let printed: string;
let browsers: Browser[];
let origin: string;
const server = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<h1>ok</h1>');
});
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://localhost:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

beforeEach(() => {
  handed = [];
  printed = '';
  browsers = [];
  vi.stubEnv('PAGERAIL_PROXY', 'http://us%40er:s3cret%2Fpw@127.0.0.1:1');
  vi.stubEnv('PAGERAIL_PROXY_BYPASS', '');
  const launch = chromium.launch.bind(chromium);
  vi.spyOn(chromium, 'launch').mockImplementation(async (o) => {
    handed.push({ to: 'launch', args: o });
    const b = await launch({ ...o, headless: true });
    browsers.push(b);
    const newContext = b.newContext.bind(b);
    b.newContext = async (c) => {
      handed.push({ to: 'newContext', args: c });
      const context = await newContext(c);
      const setCredentials = context.setHTTPCredentials.bind(context);
      context.setHTTPCredentials = (x) => {
        handed.push({ to: 'setHTTPCredentials', args: x });
        return setCredentials(x);
      };
      return context;
    };
    return b;
  });
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream) as (...a: unknown[]) => boolean;
    vi.spyOn(stream, 'write').mockImplementation(((...a: unknown[]) => {
      printed += String(a[0]);
      return write(...a);
    }) as typeof stream.write);
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const readRail = () => compileRailObject({
  name: 'visit', description: 'visit', risk: 'read', allowed_origins: [origin], params: { type: 'object', properties: {} },
  steps: [{ goto: '/', expect: { visible: { role: 'heading', name: 'ok' } } }],
}, { profiles: null });
const pageOf = async () => {
  await vi.waitFor(() => expect(browsers.at(-1)?.contexts()[0]?.pages()[0]).toBeDefined(), { timeout: 10_000 });
  return browsers.at(-1)!.contexts()[0]!.pages()[0]!;
};

/** Every way a browser is started, by the source file that does it. Returns whatever the caller gets to see. */
const ENTRIES: Record<string, { file: string; run: (log: (l: string) => void, channel: { channel?: string }) => Promise<unknown> }> = {
  'run / mcp': {
    file: 'executor/executor.ts',
    run: async (_log, channel) => {
      const e = new Executor(channel);
      const r = await e.run({ rail: readRail(), params: {} }, { callId: 't', deadline: Date.now() + 20_000, onCommitting: () => true });
      await e.close();
      expect(r.ok).toBe(true);
      return r;
    },
  },
  'draft try': {
    file: 'executor/executor.ts',
    run: async (log, channel) => {
      const r = await runTrial(readRail(), {}, { startedBy: 'terminal', confirm: false, keepOpenMs: 0, log, ...channel });
      expect(r).toMatchObject({ status: 'ran', result: { ok: true } });
      return r;
    },
  },
  record: {
    file: 'recorder/record.ts',
    run: async (log, channel) => {
      const r = await startRecording({ start: '/', allowedOrigins: [origin], headless: true, log, ...channel });
      await r.page.getByRole('heading', { name: 'ok' }).waitFor();
      return r.stop();
    },
  },
  login: {
    file: 'local/login.ts',
    run: async (_log, channel) => {
      let ready!: () => void;
      const opened = new Promise<void>((res) => (ready = res));
      const session = captureSession({ name: 'p', origin }, { start: '/', onReady: ready, ...channel });
      await Promise.race([opened, session]);
      await (await pageOf()).close();
      return session;
    },
  },
  review: {
    file: 'confirm/approval-window.ts',
    run: async (log, channel) => {
      const w = openWorld();
      await w.serve(mkRail('demo_delete', 'destructive'))('demo_delete', { title: 'a' });
      const done = reviewApprovals(w.store, { lingerMs: 0, log, ...channel });
      const page: Page = await pageOf();
      await page.locator('[data-item]').first().waitFor();
      await page.close();
      const r = await done;
      w.close();
      return r;
    },
  },
  'draft accept / rail put': {
    file: 'confirm/rail-confirm.ts',
    run: async (log, channel) => {
      const done = confirmRail({ rail: mkRail('demo_delete', 'destructive'), source: 'x', startedBy: 'agent' }, { timeoutMs: 20_000, log, ...channel });
      const page = await pageOf();
      await page.locator('#go:not([disabled])').waitFor();
      await page.close();
      return done;
    },
  },
};

// every command that opens a browser also has to work with the installed Edge, which README recommends
const edge = await chromium.launch({ channel: 'msedge' }).then((b) => b.close().then(() => true), () => false);
describe.each([['the bundled Chromium', {}, true], ['msedge', { channel: 'msedge' }, edge]] as const)('RT-13 the password of PAGERAIL_PROXY is not given to Playwright: %s', (_b, channel, installed) => {
  it.skipIf(!installed).each(Object.entries(ENTRIES))('%s', async (_name, { run }) => {
    const log: string[] = [];
    const result = await run((l) => log.push(l), channel);
    expect(handed[0]!.args).toMatchObject(channel);
    expect(handed.map((h) => h.to)).toEqual(expect.arrayContaining(['launch', 'newContext']));
    const seen = JSON.stringify([handed, result ?? null, log]) + printed;
    for (const secret of SECRETS) expect(seen).not.toContain(secret);
    // the environment is an argument too: without it the browser would inherit PageRail's
    const { env } = handed[0]!.args as { env?: Record<string, string> };
    expect(Object.keys(env ?? {}).length).toBeGreaterThan(0);
    expect(Object.keys(env ?? {}).map((k) => k.toUpperCase())).not.toEqual(expect.arrayContaining(['PAGERAIL_PROXY']));
    expect(env).not.toHaveProperty('PAGERAIL_STATE_KEY');
  });
});

describe('RT-13 a new way in would be noticed', () => {
  const src = fileURLToPath(new URL('../../src', import.meta.url));
  const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'))
    .map((f) => ({ file: relative(src, join(src, f)).replaceAll('\\', '/'), text: readFileSync(join(src, f), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '') }));
  const using = (re: RegExp) => files.filter((f) => re.test(f.text)).map((f) => f.file).sort();

  it('only launch.ts launches, and every caller is covered above', () => {
    expect(using(/\bchromium\b|\bfirefox\b|\bwebkit\b/)).toEqual(['browser/launch.ts']);
    expect(using(/launchPersistentContext|launchServer|connectOverCDP/)).toEqual([]);
    expect(using(/(?<!function )\blaunchBrowser\(/)).toEqual([...new Set(Object.values(ENTRIES).map((e) => e.file))].sort());
  });

  it('contexts for websites are created in one place', () => {
    expect(using(/\.newContext\(/)).toEqual(['browser/proxied-context.ts', 'confirm/approval-window.ts', 'confirm/rail-confirm.ts']);
  });

  it('only the proxy modules can read the credentials', () => {
    expect(using(/upstreamFromEnv/)).toEqual(['browser/filter-proxy.ts', 'browser/proxy.ts']);
    // launch.ts names the variable to keep it from the browser
    expect(using(/PAGERAIL_PROXY\b(?!_)/).filter((f) => /env\.PAGERAIL_PROXY|env\[/.test(files.find((x) => x.file === f)!.text))).toEqual(['browser/proxy.ts']);
  });
});
