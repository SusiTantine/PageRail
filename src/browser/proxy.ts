/**
 * The user's proxy (PAGERAIL_PROXY), for whatever reaches websites. Rail runs, trials and recordings use it
 * behind the filtering proxy (filter-proxy.ts), which does not follow the system proxy: where websites can only
 * be reached through a proxy, it has to be given here. The login browser uses it directly, or through a relay
 * when it needs a password.
 *
 * The password stays in this module and filter-proxy.ts. Playwright never gets it: it would send it to any site
 * that answers 401, and write it into traces (docs/redteam-report.md RT-13).
 *
 *   PAGERAIL_PROXY         proxy server, e.g. http://127.0.0.1:7890 or socks5://127.0.0.1:7891
 *                          (http / https / socks5; user:password@ in the address for http / https only)
 *   PAGERAIL_PROXY_BYPASS  extra hosts that skip the proxy, comma-separated (e.g. ".corp.example.com,10.0.0.5");
 *                          this machine (localhost, 127.0.0.1, ::1) always does
 */

/** The proxy as anything outside the proxy modules may know it. */
export interface UserProxy {
  server: string;
  bypass: string;
  /** Only upstreamFromEnv() has the user name and password. */
  needsPassword: boolean;
}

/**
 * This machine. Listing any loopback host also stops Playwright from adding Chromium's `<-loopback>` rule
 * (which would send loopback through the proxy). `[::1]` is the form the domain lock's own requests are
 * matched by (URL hostnames keep the brackets); `::1` is the form Chromium's list understands.
 */
const LOCAL_BYPASS = ['localhost', '127.0.0.1', '::1', '[::1]'];

export class ProxyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProxyConfigError';
  }
}

function parse(env: NodeJS.ProcessEnv): { url: URL; bypass: string } | undefined {
  const raw = env.PAGERAIL_PROXY?.trim();
  if (!raw) return undefined;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ProxyConfigError(`环境变量 PAGERAIL_PROXY 不是合法的代理地址，应形如 http://127.0.0.1:7890`);
  }
  if (!['http:', 'https:', 'socks5:'].includes(u.protocol)) {
    throw new ProxyConfigError(`环境变量 PAGERAIL_PROXY 只支持 http、https 或 socks5 代理，当前为 ${u.protocol.replace(/:$/, '')}`);
  }
  if (!u.hostname || (u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) {
    throw new ProxyConfigError('环境变量 PAGERAIL_PROXY 只写协议、主机和端口，例如 http://127.0.0.1:7890');
  }
  if (u.protocol === 'socks5:' && (u.username || u.password)) {
    throw new ProxyConfigError('浏览器不支持带用户名密码的 socks5 代理：请改用 http 代理，或去掉用户名密码');
  }
  const extra = (env.PAGERAIL_PROXY_BYPASS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return { url: u, bypass: [...new Set([...LOCAL_BYPASS, ...extra])].join(',') };
}

/** The proxy from the environment, or undefined when none is set. Throws ProxyConfigError on a bad value. */
export function proxyFromEnv(env: NodeJS.ProcessEnv = process.env): UserProxy | undefined {
  const p = parse(env);
  if (!p) return undefined;
  return { server: `${p.url.protocol}//${p.url.host}`, bypass: p.bypass, needsPassword: !!(p.url.username || p.url.password) };
}

/** The user's proxy as PageRail's own local proxies use it (filter-proxy.ts only). */
export interface Upstream {
  /** With credentials; never logged. */
  url: string;
  /** Whether this host is reached directly. */
  bypasses(hostname: string, port: number): boolean;
}

export function upstreamFromEnv(env: NodeJS.ProcessEnv = process.env): Upstream | undefined {
  const p = parse(env);
  if (!p) return undefined;
  const rules = p.bypass.split(',').map((r) => r.toLowerCase());
  return {
    url: p.url.href.replace(/^socks5:/, 'socks5h:'), // names are resolved by the proxy
    // "host", ".suffix" or "*.suffix", each optionally with ":port"
    bypasses: (hostname, port) => {
      const h = hostname.toLowerCase();
      return rules.some((r) => {
        if (r === h) return true;
        const m = /^(.+?)(?::(\d+))?$/.exec(r);
        const host = (m?.[1] ?? '').replace(/^\*\./, '.');
        if (m?.[2] && Number(m[2]) !== port) return false;
        return host.startsWith('.') ? h.endsWith(host) || h === host.slice(1) : h === host;
      });
    },
  };
}
