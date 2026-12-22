/**
 * A browser context that reaches allowed_origins only; rails (executor.ts, also for trials) and recordings
 * (recorder/record.ts) run in one. Two layers: the domain lock decides per request and reports it
 * (DOMAIN_BLOCKED, WRITE_BLOCKED); the filtering proxy underneath stops whatever interception does not see.
 * WebRTC does not use proxies for UDP, so the browser is started with a policy against that (launch.ts, purpose
 * 'locked') and pages do not get the interface.
 */
import type { Browser, BrowserContext, BrowserContextOptions, Page } from 'playwright';
import { type DomainLock, installDomainLock } from './domain-lock.js';
import { SIGN_IN_URL, startFilterProxy } from './filter-proxy.js';

/** Runs in every page and frame before its own scripts. Workers have no RTCPeerConnection. */
const removeWebRtc = () => {
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
    Object.defineProperty(globalThis, name, { value: undefined, writable: false, configurable: false });
  }
};

interface Credentials { username?: string; password?: string; origin?: string }

/**
 * Playwright keeps the proxy's password in the context's options, twice, and that would give it away:
 *  - as credentials for whatever asks for a password, so any site answering 401 would be sent it. Limited here
 *    to the proxy's own sign-in address (signIn below);
 *  - in traces, which contain the options. A property that is not enumerable still works but is not written.
 * Refuses to go on when the options do not look as expected.
 */
function confinePassword(context: BrowserContext): void {
  const impl = (context as unknown as { _connection?: { toImpl?(x: unknown): { _options?: { proxy?: Credentials; httpCredentials?: Credentials } } } })._connection?.toImpl?.(context);
  const { proxy, httpCredentials } = impl?._options ?? {};
  if (!proxy?.password || !httpCredentials?.password) {
    throw new Error('当前 Playwright 版本的内部结构不同，无法保证代理密码不外泄；请使用 package.json 锁定的版本');
  }
  httpCredentials.origin = new URL(SIGN_IN_URL).origin;
  for (const c of [proxy, httpCredentials]) Object.defineProperty(c, 'password', { enumerable: false });
}

/**
 * Let the browser give the proxy its password now. Navigations are fetched by PageRail's process, so otherwise
 * the browser's first own connection would be asked for it, and a WebSocket or a request with a body cannot answer.
 */
async function signIn(page: Page): Promise<void> {
  await page.evaluate((url) => fetch(url, { mode: 'no-cors' }).then(() => {}), SIGN_IN_URL);
}

/** `browser` must have been launched with purpose 'locked'. */
export async function openLockedContext(
  browser: Browser,
  allowedOrigins: readonly string[],
  mainPage: () => Page | undefined,
  options: Omit<BrowserContextOptions, 'proxy' | 'serviceWorkers'> = {},
): Promise<{ context: BrowserContext; lock: DomainLock; newPage(): Promise<Page> }> {
  let lock: DomainLock | undefined;
  const early: string[] = [];
  const proxy = await startFilterProxy(allowedOrigins, (origin) => (lock ? lock.record(origin) : early.push(origin)));
  let context: BrowserContext | undefined;
  try {
    // interception does not see what a service worker requests
    context = await browser.newContext({ ...options, serviceWorkers: 'block', proxy: proxy.settings });
    context.once('close', () => void proxy.close());
    confinePassword(context);
    const opened = context;
    await context.addInitScript(removeWebRtc);
    lock = await installDomainLock(context, allowedOrigins, mainPage, (url) => proxy.refused(url));
    for (const o of early) lock.record(o);
    return {
      context,
      lock,
      async newPage() {
        const page = await opened.newPage();
        await signIn(page);
        return page;
      },
    };
  } catch (e) {
    await context?.close().catch(() => {});
    await proxy.close();
    throw e;
  }
}
