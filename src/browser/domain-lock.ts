/**
 * Domain lock (architecture.md 4.3): decides per request, and is what reports DOMAIN_BLOCKED and WRITE_BLOCKED.
 * It does not see everything a page can send; the filtering proxy (filter-proxy.ts) underneath does. Layers:
 *  1. context.route: abort requests to non-allowlisted origins (before they are sent)
 *  2. navigation requests are fetched with maxRedirects: 0 and their Location checked (single-hop redirects)
 *  3. request events: detect redirect hops that bypassed the route; the proxy refuses them. Should one be
 *     answered all the same, the call must stop
 */
import type { BrowserContext, Page, Request, Route } from 'playwright';
import { SIGN_IN_URL } from './filter-proxy.js';
import { isWriteMethod } from '../http.js';

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const PASS_SCHEMES = new Set(['about:', 'data:', 'blob:']);

export interface DomainLock {
  /** Origins of blocked (or detected-leaked) requests, deduplicated, in order. */
  readonly blockedOrigins: string[];
  /** Set when the main frame tried to leave the allowlist; the call must fail with DOMAIN_BLOCKED. */
  violation: string | null;
  /**
   * While true, write requests (any method but GET / HEAD / OPTIONS) are aborted before they are sent
   * (steps marked `added`, R21).
   */
  blockWrites: boolean;
  /** HTTP method of the first write request aborted by `blockWrites`; the call must fail with WRITE_BLOCKED. */
  writeViolation: string | null;
  /** Note the origin of a request that was refused (also called for the filtering proxy). */
  record(origin: string): void;
  /** Clear what the previous call recorded (a context shared by the items of a batch, executor.ts). */
  reset(): void;
}

export async function installDomainLock(
  context: BrowserContext,
  allowedOrigins: readonly string[],
  mainPage: () => Page | undefined,
  /** Whether the filtering proxy refused this target. */
  refused: (url: URL) => boolean,
): Promise<DomainLock> {
  const allowed = new Set(allowedOrigins);
  const lock: DomainLock = {
    blockedOrigins: [],
    violation: null,
    blockWrites: false,
    writeViolation: null,
    record: (origin) => record(origin),
    reset() {
      lock.blockedOrigins.length = 0;
      lock.violation = null;
      lock.blockWrites = false;
      lock.writeViolation = null;
    },
  };

  const record = (origin: string) => {
    if (!lock.blockedOrigins.includes(origin)) lock.blockedOrigins.push(origin);
  };
  const isMainFrameNav = (req: Request) => {
    if (!req.isNavigationRequest()) return false;
    try {
      return req.frame() === mainPage()?.mainFrame();
    } catch {
      return false; // frame not available (e.g. service worker)
    }
  };
  const flag = (req: Request, origin: string) => {
    record(origin);
    if (isMainFrameNav(req)) lock.violation ??= origin;
  };
  const originOf = (url: string): { scheme: string; origin: string } => {
    const u = new URL(url);
    return { scheme: u.protocol, origin: u.origin };
  };

  await context.route('**/*', async (route) => {
    try {
      await handle(route);
    } catch {
      // The page or context was closed mid-request (e.g. a popup we just closed): nothing left to protect.
    }
  });

  async function handle(route: Route): Promise<void> {
    const req = route.request();
    const { scheme, origin } = originOf(req.url());
    if (PASS_SCHEMES.has(scheme) || req.url() === SIGN_IN_URL) return route.continue();
    if (!allowed.has(origin)) {
      flag(req, origin === 'null' ? scheme : origin);
      return route.abort('blockedbyclient');
    }
    if (lock.blockWrites && isWriteMethod(req.method())) {
      lock.writeViolation ??= req.method(); // method only: the URL may carry parameter values
      return route.abort('blockedbyclient');
    }
    if (!req.isNavigationRequest()) return route.continue();

    // Layer 2: perform the navigation ourselves without following redirects, so we can see Location.
    let resp;
    try {
      resp = await route.fetch({ maxRedirects: 0 });
    } catch {
      return route.abort('failed');
    }
    if (REDIRECT_STATUS.has(resp.status())) {
      const loc = resp.headers().location;
      if (loc) {
        const target = new URL(loc, req.url());
        if (!PASS_SCHEMES.has(target.protocol) && !allowed.has(target.origin)) {
          flag(req, target.origin);
          return route.abort('blockedbyclient');
        }
      }
    }
    return route.fulfill({ response: resp });
  }

  // Layer 3: redirect hops are not routed; detect those that left the allowlist.
  context.on('request', (req) => {
    if (!req.redirectedFrom()) return;
    const { scheme, origin } = originOf(req.url());
    if (PASS_SCHEMES.has(scheme) || allowed.has(origin)) return;
    flag(req, origin);
  });

  // An answer from outside that the proxy did not give: something got through.
  context.on('response', (res) => {
    if (!res.request().redirectedFrom()) return;
    const u = new URL(res.url());
    if (!PASS_SCHEMES.has(u.protocol) && !allowed.has(u.origin) && !refused(u)) lock.violation ??= u.origin;
  });

  await context.routeWebSocket(/.*/, (ws) => {
    const origin = new URL(ws.url().replace(/^ws/, 'http')).origin;
    if (allowed.has(origin)) ws.connectToServer();
    else {
      record(origin);
      void ws.close();
    }
  });

  return lock;
}
