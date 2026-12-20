/**
 * Red team, domain lock (docs/redteam-report.md RT-03, RT-04): nothing outside allowed_origins may receive
 * a request, a connection or a packet from a page a rail is running on. The controls run the same pages in a
 * plain browser context and must reach the outside: they prove the fixture would notice.
 */
import { type Browser, chromium } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Executor } from '../../src/executor/executor.js';
import { compileRailObject } from '../../src/spec/compile.js';
import { type Channel, DIRECT, type Outside, PUBLIC_LIKE, REDIRECTS, RTC, startOutside } from './outside.js';

vi.mock('../../src/browser/launch.js', async (original) => {
  const real = await original<typeof import('../../src/browser/launch.js')>();
  return { ...real, launchBrowser: (o: Parameters<typeof real.launchBrowser>[0]) => real.launchBrowser({ ...o, args: [...(o.args ?? []), PUBLIC_LIKE] }) };
});

let outside: Outside;
let executor: Executor;
let plain: Browser;
beforeAll(async () => {
  outside = await startOutside();
  executor = new Executor({ trace: false });
  plain = await chromium.launch({ args: [PUBLIC_LIKE] });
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

const channels: Channel[] = [...REDIRECTS, ...RTC, ...DIRECT];
describe('nothing outside allowed_origins is reached', () => {
  it.each(channels)('control: a plain browser reaches it by %s', async (c) => {
    await visitPlain(c);
    expect(outside.received).not.toEqual([]);
  });
  it.each(channels)('nothing arrives by %s', async (c) => {
    await visit(c);
    expect(outside.received).toEqual([]);
  });
});
