/**
 * A browser context behind one of PageRail's own proxies (filter-proxy.ts), which closes with it. The only place
 * where a password reaches Playwright, and it is the proxy's one-time password, never the user's.
 */
import type { Browser, BrowserContext, BrowserContextOptions, Page } from 'playwright';
import { type LocalProxy, SIGN_IN_URL, startRelayProxy } from './filter-proxy.js';
import { proxyFromEnv } from './proxy.js';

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

export type ContextOptions = Omit<BrowserContextOptions, 'proxy' | 'httpCredentials'>;
export interface OpenedContext {
  context: BrowserContext;
  /** Pages have to be opened with this. */
  newPage(): Promise<Page>;
}

/** Takes over `proxy`: closed with the context, or right away when there is none. */
export async function openProxiedContext(browser: Browser, proxy: LocalProxy, options: ContextOptions): Promise<OpenedContext> {
  let context: BrowserContext | undefined;
  try {
    const opened = await browser.newContext({ ...options, proxy: proxy.settings });
    context = opened;
    opened.once('close', () => void proxy.close());
    confinePassword(opened);
    return {
      context: opened,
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

/**
 * A context that reaches any website, for logging in; `browser` must have been launched with purpose 'site'.
 * `relayed`: PAGERAIL_PROXY needs a password, so it is reached through a relay that knows it.
 */
export async function openSiteContext(browser: Browser, options: ContextOptions): Promise<OpenedContext & { relayed: boolean }> {
  if (proxyFromEnv()?.needsPassword) return { ...(await openProxiedContext(browser, await startRelayProxy(), options)), relayed: true };
  const context = await browser.newContext(options);
  return { context, newPage: () => context.newPage(), relayed: false };
}
