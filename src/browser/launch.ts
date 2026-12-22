/** The one place PageRail launches Chromium. */
import { type Browser, chromium } from 'playwright';
import { proxyLaunchOptions } from './proxy.js';

export interface LaunchOptions {
  headless: boolean;
  /** Browser channel, e.g. msedge. */
  channel?: string;
  /**
   * 'locked': for contexts from locked-context.ts (runs, trials, recording). Each brings its own proxy;
   * the browser itself has one that leads nowhere, so a context without its own reaches nothing.
   * 'site': reaches any website (login only), through PAGERAIL_PROXY when set.
   * 'local': only shows PageRail's own pages (confirmation windows), never through a proxy.
   */
  purpose: 'locked' | 'site' | 'local';
  args?: string[];
}

/** WebRTC may not send UDP around the proxy (the switch has two names, depending on the browser). */
const NO_DIRECT_UDP = ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--webrtc-ip-handling-policy=disable_non_proxied_udp'];
const NOWHERE = { server: 'http://127.0.0.1:9', bypass: '<-loopback>' };

export function launchBrowser(o: LaunchOptions): Promise<Browser> {
  return chromium.launch({
    headless: o.headless,
    args: [...(o.purpose === 'locked' ? NO_DIRECT_UDP : []), ...(o.args ?? [])],
    ...(o.purpose === 'locked' ? { proxy: NOWHERE } : {}),
    ...(o.channel ? { channel: o.channel } : {}),
    ...(o.purpose === 'site' ? proxyLaunchOptions() : {}),
  });
}
