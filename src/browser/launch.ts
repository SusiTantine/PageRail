/** The one place PageRail launches Chromium. */
import { type Browser, chromium } from 'playwright';
import { proxyFromEnv } from './proxy.js';

export interface LaunchOptions {
  headless: boolean;
  /** Browser channel, e.g. msedge. */
  channel?: string;
  /**
   * 'locked': for contexts from locked-context.ts (runs, trials, recording). Each brings its own proxy;
   * the browser itself has one that leads nowhere, so a context without its own reaches nothing.
   * 'site': for contexts from openSiteContext (login only): reaches any website, through PAGERAIL_PROXY when set.
   * 'local': only shows PageRail's own pages (confirmation windows), never through a proxy.
   */
  purpose: 'locked' | 'site' | 'local';
  args?: string[];
}

/** WebRTC may not send UDP around the proxy (the switch has two names, depending on the browser). */
const NO_DIRECT_UDP = ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--webrtc-ip-handling-policy=disable_non_proxied_udp'];
const NOWHERE = { server: 'http://127.0.0.1:9', bypass: '<-loopback>' };

/** What the browser's process has no use for, and must not be handed. */
const SECRET_ENV = new Set(['PAGERAIL_PROXY', 'PAGERAIL_STATE_KEY']);
const browserEnv = () => Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined && !SECRET_ENV.has(e[0].toUpperCase())));

function proxyFor(purpose: LaunchOptions['purpose']): { proxy?: { server: string; bypass: string } } {
  if (purpose === 'local') return {};
  if (purpose === 'locked') return { proxy: NOWHERE };
  const p = proxyFromEnv();
  if (!p) return {}; // follows the system proxy
  return { proxy: p.needsPassword ? NOWHERE : { server: p.server, bypass: p.bypass } };
}

export function launchBrowser(o: LaunchOptions): Promise<Browser> {
  return chromium.launch({
    headless: o.headless,
    args: [...(o.purpose === 'locked' ? NO_DIRECT_UDP : []), ...(o.args ?? [])],
    env: browserEnv(),
    ...proxyFor(o.purpose),
    ...(o.channel ? { channel: o.channel } : {}),
  });
}
