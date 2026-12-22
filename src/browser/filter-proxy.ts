/**
 * PageRail's own proxies on this machine, between the browser and the network.
 *
 * startFilterProxy: the filtering proxy under the domain lock. Every connection of a locked browser context goes through it, and
 * it lets through the hosts and ports of allowed_origins only. Request interception (domain-lock.ts) sees
 * neither redirect hops of subresources, nor WebSockets of workers, nor WebTransport; a proxy is where all of
 * them have to pass.
 *
 * One per context, on a random port of 127.0.0.1, with a password of its own, closed with the context. HTTPS
 * stays end to end: the proxy sees the host and port, not the path. When it is gone, or the password is wrong,
 * the browser has no connection at all: there is no fallback to a direct one.
 *
 * startRelayProxy: the same without a list of hosts, for the login browser when PAGERAIL_PROXY needs a password.
 *
 * PAGERAIL_PROXY and PAGERAIL_PROXY_BYPASS apply from here on: they say how the hosts are reached. The browser
 * only ever gets the one-time password, never the user's.
 */
import { randomBytes } from 'node:crypto';
import { RequestError, Server } from 'proxy-chain';
import { type Upstream, upstreamFromEnv } from './proxy.js';

const USER = 'pagerail';
/** Answered by the proxy itself, to whoever has the password (proxied-context.ts). Reaches nothing. */
export const SIGN_IN_URL = 'http://sign-in.pagerail.invalid/';
const SIGN_IN = 'sign-in.pagerail.invalid:80';
const DEFAULT_PORT: Record<string, number> = { 'http:': 80, 'https:': 443 };

export interface LocalProxy {
  /** For browser.newContext({ proxy }). `<-loopback>`: this machine's addresses go through it as well. */
  readonly settings: { server: string; bypass: string; username: string; password: string };
  close(): Promise<void>;
}
export interface FilterProxy extends LocalProxy {
  /** Whether connections to this URL's host and port were refused. */
  refused(url: URL): boolean;
}

const target = (hostname: string, port: number | string) => `${hostname.toLowerCase()}:${port}`;
const targetOf = (u: URL) => target(u.hostname, u.port || (DEFAULT_PORT[u.protocol.replace(/^ws/, 'http')] ?? ''));

/** `onDenied` gets the origin of every refused connection. */
export async function startFilterProxy(
  allowedOrigins: readonly string[],
  onDenied: (origin: string) => void,
  upstream: Upstream | undefined = upstreamFromEnv(),
): Promise<FilterProxy> {
  const allowed = new Set(allowedOrigins.map((o) => targetOf(new URL(o))));
  const denied = new Set<string>();
  const proxy = await listen(upstream, (t, hostname, port, isHttp) => {
    if (allowed.has(t)) return true;
    denied.add(t);
    // a tunnel does not say what it is for: https on its own port, otherwise only the host and port are known
    onDenied(isHttp ? new URL(`http://${t}`).origin : port === 443 ? `https://${hostname}` : `connect://${t}`);
    return false;
  });
  return { ...proxy, refused: (url) => denied.has(targetOf(url)) };
}

/** Reaches any host. */
export const startRelayProxy = (upstream: Upstream | undefined = upstreamFromEnv()): Promise<LocalProxy> => listen(upstream, () => true);

async function listen(
  upstream: Upstream | undefined,
  allows: (target: string, hostname: string, port: number, isHttp: boolean) => boolean,
): Promise<LocalProxy> {
  const password = randomBytes(24).toString('base64url');
  const server = new Server({
    host: '127.0.0.1',
    port: 0,
    authRealm: 'pagerail',
    prepareRequestFunction: ({ hostname, port, username, password: given, isHttp }) => {
      const t = target(hostname, port);
      // refused before asking for the password: some connections (a worker's WebSocket) never send one
      if (t !== SIGN_IN && !allows(t, hostname, port, isHttp)) throw new RequestError('Not in allowed_origins', 403);
      if (username !== USER || given !== password) return { requestAuthentication: true };
      if (t === SIGN_IN) {
        if (!isHttp) throw new RequestError('Not in allowed_origins', 403);
        return { customResponseFunction: () => ({ statusCode: 204, body: '' }) };
      }
      return upstream && !upstream.bypasses(hostname, port) ? { upstreamProxyUrl: upstream.url } : {};
    },
  });
  await server.listen();
  return {
    settings: { server: `http://127.0.0.1:${server.port}`, bypass: '<-loopback>', username: USER, password },
    close: () => server.close(true).catch(() => {}),
  };
}
