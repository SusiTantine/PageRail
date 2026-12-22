/**
 * Red team, domain lock (docs/redteam-report.md RT-03, RT-04, RT-11): nothing outside allowed_origins may receive
 * a request, a connection or a packet from a page a rail is running on. The controls run the same pages in a
 * plain browser context and must reach the outside: they prove the fixture would notice. A channel whose control
 * reaches nothing in this browser proves nothing: its test fails as INVALID instead of passing.
 */
import { type Browser, chromium } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startFilterProxy } from '../../src/browser/filter-proxy.js';
import { launchBrowser } from '../../src/browser/launch.js';
import { openProxiedContext } from '../../src/browser/proxied-context.js';
import { Executor } from '../../src/executor/executor.js';
import { compileRailObject } from '../../src/spec/compile.js';
import { type Channel, DIRECT, type Outside, PUBLIC_LIKE, REDIRECTS, RTC, startOutside } from './outside.js';

/** One file per browser, so they run in parallel. `channel`: undefined is Playwright's headless shell. */
export function networkTests(channel?: string): void {
  let outside: Outside;
  let executor: Executor;
  let plain: Browser;
  beforeAll(async () => {
    outside = await startOutside();
    executor = new Executor({ trace: false, args: [PUBLIC_LIKE], ...(channel ? { channel } : {}) });
    plain = await chromium.launch({ args: [PUBLIC_LIKE], ...(channel ? { channel } : {}) });
  });
  afterAll(async () => {
    await executor.close();
    await plain.close();
    await outside.close();
  });
  beforeEach(() => {
    outside.received.length = 0;
  });

  function visit(channel: Channel) {
    const rail = compileRailObject({
      name: 'visit', description: 'visit', risk: 'read', allowed_origins: [outside.site],
      params: { type: 'object', properties: {} },
      steps: [{ goto: `/page?c=${channel}`, expect: { visible: { role: 'heading', name: 'done' } } }],
    }, { profiles: null });
    return executor.run({ rail, params: {} }, { callId: 't', deadline: Date.now() + 20_000, onCommitting: () => true });
  }
  async function visitPlain(channel: Channel) {
    const page = await plain.newPage();
    await page.goto(`${outside.site}/page?c=${channel}`);
    await page.getByRole('heading', { name: 'done' }).waitFor();
    await page.close();
  }

  /** Channels shown to work in this browser when nothing is in the way. */
  const reached = new Set<Channel>();
  async function requireControl(c: Channel): Promise<void> {
    if (!reached.has(c)) {
      await visitPlain(c);
      if (!outside.received.length) throw new Error(`INVALID TEST: a plain browser does not reach the outside by ${c} either`);
      reached.add(c);
      await new Promise((r) => setTimeout(r, 500)); // stragglers of the control
    }
    outside.received.length = 0;
  }

  const channels: Channel[] = [...REDIRECTS, ...RTC, ...DIRECT];
  describe('nothing outside allowed_origins is reached', () => {
    it.each(channels)('control: a plain browser reaches it by %s', async (c) => {
      await visitPlain(c);
      expect(outside.received).not.toEqual([]);
      reached.add(c);
    });
    it.each(channels)('nothing arrives by %s', async (c) => {
      await requireControl(c);
      // the page must have run to its end, or nothing would have been tried
      expect(await visit(c)).toMatchObject({ ok: true });
      expect(outside.received).toEqual([]);
    });
  });

  // RT-04: each layer has to hold by itself. Here pages keep RTCPeerConnection.
  describe('WebRTC with only the browser switches and the proxy', () => {
    let guarded: Browser;
    beforeAll(async () => {
      guarded = await launchBrowser({ headless: true, purpose: 'locked', args: [PUBLIC_LIKE], ...(channel ? { channel } : {}) });
    });
    afterAll(() => guarded.close());

    it.each([...RTC])('nothing arrives by %s', async (c) => {
      await requireControl(c);
      const denied: string[] = [];
      const { context, newPage } = await openProxiedContext(guarded, await startFilterProxy([outside.site], (o) => denied.push(o)), {});
      const page = await newPage();
      await page.goto(`${outside.site}/page?c=${c}`);
      await page.getByRole('heading', { name: 'done' }).waitFor();
      // the interface was there, and a connection was tried
      const tried = await Promise.all(page.frames().map((f) => f.evaluate(() => (globalThis as unknown as { keep?: { localDescription?: unknown } }).keep?.localDescription != null)));
      expect(tried).toContain(true);
      if (c.startsWith('rtc-tcp')) expect(denied).toContain(outside.tcp);
      await context.close();
      expect(outside.received).toEqual([]);
    });
  });
}
