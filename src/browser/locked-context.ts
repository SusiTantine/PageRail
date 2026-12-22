/**
 * A browser context that reaches allowed_origins only; rails (executor.ts, also for trials) and recordings
 * (recorder/record.ts) run in one. Two layers: the domain lock decides per request and reports it
 * (DOMAIN_BLOCKED, WRITE_BLOCKED); the filtering proxy underneath stops whatever interception does not see.
 * WebRTC does not use proxies for UDP, so the browser is started with a policy against that (launch.ts, purpose
 * 'locked') and pages do not get the interface.
 */
import type { Browser, Page } from 'playwright';
import { type DomainLock, installDomainLock } from './domain-lock.js';
import { startFilterProxy } from './filter-proxy.js';
import { type ContextOptions, type OpenedContext, openProxiedContext } from './proxied-context.js';

/** Runs in every page and frame before its own scripts. Workers have no RTCPeerConnection. */
const removeWebRtc = () => {
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
    Object.defineProperty(globalThis, name, { value: undefined, writable: false, configurable: false });
  }
};

/** `browser` must have been launched with purpose 'locked'. */
export async function openLockedContext(
  browser: Browser,
  allowedOrigins: readonly string[],
  mainPage: () => Page | undefined,
  options: Omit<ContextOptions, 'serviceWorkers'> = {},
): Promise<OpenedContext & { lock: DomainLock }> {
  let lock: DomainLock | undefined;
  const early: string[] = [];
  const proxy = await startFilterProxy(allowedOrigins, (origin) => (lock ? lock.record(origin) : early.push(origin)));
  // interception does not see what a service worker requests
  const opened = await openProxiedContext(browser, proxy, { ...options, serviceWorkers: 'block' });
  try {
    await opened.context.addInitScript(removeWebRtc);
    lock = await installDomainLock(opened.context, allowedOrigins, mainPage, (url) => proxy.refused(url));
    for (const o of early) lock.record(o);
    return { ...opened, lock };
  } catch (e) {
    await opened.context.close().catch(() => {});
    throw e;
  }
}
