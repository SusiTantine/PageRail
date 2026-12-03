/**
 * Proxy for every browser PageRail starts to reach websites (recording, rail runs and trials, login).
 *
 * The browser itself follows the system proxy, but the domain lock fetches navigations from PageRail's own
 * process (executor/domain-lock.ts), which does not: behind a proxy those requests fail unless the proxy is
 * given here, and then both go through it.
 *
 *   PAGERAIL_PROXY         proxy server, e.g. http://127.0.0.1:7890 or socks5://127.0.0.1:7891
 *                          (http / https / socks5; user:password@ in the address for http / https only)
 *   PAGERAIL_PROXY_BYPASS  extra hosts that skip the proxy, comma-separated (e.g. ".corp.example.com,10.0.0.5");
 *                          this machine (localhost, 127.0.0.1, ::1) always does
 */

export interface BrowserProxy {
  server: string;
  bypass: string;
  username?: string;
  password?: string;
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

/** The proxy from the environment, or undefined when none is set. Throws ProxyConfigError on a bad value. */
export function proxyFromEnv(env: NodeJS.ProcessEnv = process.env): BrowserProxy | undefined {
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
  const proxy: BrowserProxy = {
    server: `${u.protocol}//${u.host}`,
    bypass: [...new Set([...LOCAL_BYPASS, ...extra])].join(','),
  };
  if (u.username) proxy.username = decodeURIComponent(u.username);
  if (u.password) proxy.password = decodeURIComponent(u.password);
  return proxy;
}

/** Launch options to spread into chromium.launch(). */
export function proxyLaunchOptions(env: NodeJS.ProcessEnv = process.env): { proxy?: BrowserProxy } {
  const proxy = proxyFromEnv(env);
  return proxy ? { proxy } : {};
}
