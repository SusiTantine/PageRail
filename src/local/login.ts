/**
 * Manual login: open a headed browser on the profile's site and capture the session when the person closes it.
 * PageRail never types the password. Saving (filtered and encrypted) is auth-state.ts.
 */
import type { BrowserContext } from 'playwright';
import type { AuthProfile } from './profiles.js';
import { launchBrowser } from '../browser/launch.js';
import { openSiteContext } from '../browser/proxied-context.js';

export type SessionState = Awaited<ReturnType<BrowserContext['storageState']>>;

export interface CaptureOptions {
  /** Path to open first. */
  start: string;
  channel?: string;
  /** Called once the page is open: tell the person what to do. */
  onReady?: () => void;
}

const PROXY_FAILED = '无法通过 PAGERAIL_PROXY 打开网站：请检查代理是否可用、用户名和密码是否正确。没有改用直连';

export async function captureSession(profile: AuthProfile, opts: CaptureOptions): Promise<SessionState> {
  const browser = await launchBrowser({ headless: false, purpose: 'site', ...(opts.channel ? { channel: opts.channel } : {}) });
  try {
    const { context, newPage, relayed } = await openSiteContext(browser, { ...(profile.locale ? { locale: profile.locale } : {}) });
    const page = await newPage();
    const url = new URL(opts.start, profile.origin).href;
    const response = await page.goto(url).catch((e: unknown) => {
      throw relayed && /ERR_(TUNNEL|PROXY)_/.test(String(e)) ? new Error(PROXY_FAILED) : e;
    });
    // for http sites the relay answers itself, with a status no website uses
    if (relayed && response && response.status() >= 590) throw new Error(PROXY_FAILED);
    opts.onReady?.();

    // Snapshot the session periodically: closing the last window may tear the context down.
    let last: SessionState | undefined;
    const timer = setInterval(() => {
      context.storageState().then((s) => (last = s), () => {});
    }, 1000);
    await new Promise<void>((res) => {
      page.once('close', () => res());
      browser.once('disconnected', () => res());
    });
    clearInterval(timer);
    const state = await context.storageState().catch(() => last);
    if (!state) throw new Error('未能读取登录态');
    return state;
  } finally {
    await browser.close().catch(() => {});
  }
}
