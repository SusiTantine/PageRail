/** The one place PageRail launches Chromium. */
import { type Browser, chromium } from 'playwright';
import { proxyLaunchOptions } from './proxy.js';

export interface LaunchOptions {
  headless: boolean;
  /** Browser channel, e.g. msedge. */
  channel?: string;
  /**
   * 'site': reaches websites (runs, trials, recording, login), so it uses PAGERAIL_PROXY.
   * 'local': only shows PageRail's own pages (confirmation windows), never through a proxy.
   */
  purpose: 'site' | 'local';
  args?: string[];
}

export function launchBrowser(o: LaunchOptions): Promise<Browser> {
  return chromium.launch({
    headless: o.headless,
    ...(o.args ? { args: o.args } : {}),
    ...(o.channel ? { channel: o.channel } : {}),
    ...(o.purpose === 'site' ? proxyLaunchOptions() : {}),
  });
}
