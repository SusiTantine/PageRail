/**
 * Manual login: open a headed browser on the profile's site and capture the session when the person closes it.
 * PageRail never types the password. Saving (filtered and encrypted) is auth-state.ts.
 */
import { type BrowserContext, chromium } from 'playwright';
import type { AuthProfile } from './profiles.js';
import { proxyLaunchOptions } from './proxy.js';

export type SessionState = Awaited<ReturnType<BrowserContext['storageState']>>;

export interface CaptureOptions {
  /** Path to open first. */
  start: string;
  channel?: string;
  /** Called once the page is open: tell the person what to do. */
  onReady?: () => void;
}

export async function captureSession(profile: AuthProfile, opts: CaptureOptions): Promise<SessionState> {
  const browser = await chromium.launch({ headless: false, ...(opts.channel ? { channel: opts.channel } : {}), ...proxyLaunchOptions() });
  try {
    const context = await browser.newContext({ ...(profile.locale ? { locale: profile.locale } : {}) });
    const page = await context.newPage();
    await page.goto(new URL(opts.start, profile.origin).href);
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
