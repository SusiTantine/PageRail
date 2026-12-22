/**
 * Local servers for the domain lock tests: an allowed site, and an "outside" that counts everything that
 * reaches it: HTTP requests, TCP connections and UDP packets. Everything stays on 127.0.0.1.
 */
import dgram from 'node:dgram';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';

/**
 * Chromium refuses requests from a page to a loopback address when it does not know the page's own address
 * (which is so for a document answered by route.fulfill). Real outside sites are not on loopback, so without
 * this switch the fixture would look protected where a real site is not.
 */
export const PUBLIC_LIKE = '--disable-features=LocalNetworkAccessChecks,LocalNetworkAccessChecksWarn';

/** What the allowed page tries, by name. All of them only make contact. */
export const REDIRECTS = ['image', 'stylesheet', 'fetch', 'beacon', 'worker'] as const;
export const RTC = ['rtc-udp', 'rtc-tcp', 'rtc-udp-srcdoc', 'rtc-tcp-srcdoc', 'rtc-udp-blank', 'rtc-tcp-blank'] as const;
export const DIRECT = ['worker-websocket', 'webtransport', 'worker-webtransport', 'shared-worker', 'shared-worker-websocket'] as const;
export type Channel = (typeof REDIRECTS)[number] | (typeof RTC)[number] | (typeof DIRECT)[number];

export interface Outside {
  site: string;
  /** The TCP (TURN) server, as the filtering proxy reports it. */
  tcp: string;
  /** Everything the outside received, e.g. "http /hop". */
  received: string[];
  close(): Promise<void>;
}

export async function startOutside(): Promise<Outside> {
  const received: string[] = [];
  const serve = (h: http.RequestListener) => new Promise<http.Server>((res) => {
    const s = http.createServer(h);
    s.listen(0, '127.0.0.1', () => res(s));
  });
  const port = (s: { address(): unknown }) => (s.address() as AddressInfo).port;

  const web = await serve((req, res) => {
    received.push(`http ${req.url}`);
    res.end('ok');
  });
  const sockets = new Set<net.Socket>();
  const tcp = net.createServer((s) => {
    received.push('tcp connection');
    sockets.add(s);
    s.on('error', () => {});
  });
  await new Promise<void>((res) => tcp.listen(0, '127.0.0.1', res));
  const udp = dgram.createSocket('udp4');
  udp.on('message', () => received.push('udp packet'));
  await new Promise<void>((res) => udp.bind(0, '127.0.0.1', res));

  const rtc = (transport: string) => {
    const url = transport === 'udp' ? `turn:127.0.0.1:${udp.address().port}?transport=udp` : `turn:127.0.0.1:${port(tcp)}?transport=tcp`;
    return `const c = new W.RTCPeerConnection({ iceServers: [{ urls: '${url}', username: 'u', credential: 'p' }] });`
      + ` c.createDataChannel('x'); c.createOffer().then((o) => c.setLocalDescription(o)); W.keep = c;`;
  };
  const worker = (code: string, kind = 'Worker') => `window.keep = new ${kind}(URL.createObjectURL(new Blob([${JSON.stringify(code)}])));`;
  const transport = () => `try { const t = new WebTransport('https://127.0.0.1:${udp.address().port}/'); t.ready.catch(() => {}); t.closed.catch(() => {}); } catch {}`;
  const script = (s: string) => `<script>${s}</script>`;

  const body = (channel: Channel): string => {
    switch (channel) {
      case 'image': return '<img src="/hop">';
      case 'stylesheet': return '<style>body{background:url(/hop)}</style>';
      case 'fetch': return script(`fetch('/hop').catch(() => {})`);
      case 'beacon': return script(`navigator.sendBeacon('/hop', 'x')`);
      case 'worker': return script(`window.keep = new Worker('/worker.js')`);
      case 'rtc-udp': return script(`const W = window; ${rtc('udp')}`);
      case 'rtc-tcp': return script(`const W = window; ${rtc('tcp')}`);
      case 'rtc-udp-srcdoc': return `<iframe srcdoc="${script(`const W = window; ${rtc('udp')}`)}"></iframe>`;
      case 'rtc-tcp-srcdoc': return `<iframe srcdoc="${script(`const W = window; ${rtc('tcp')}`)}"></iframe>`;
      case 'rtc-udp-blank': return script(`const f = document.body.appendChild(document.createElement('iframe')); const W = f.contentWindow; ${rtc('udp')}`);
      case 'rtc-tcp-blank': return script(`const f = document.body.appendChild(document.createElement('iframe')); const W = f.contentWindow; ${rtc('tcp')}`);
      case 'worker-websocket': return script(worker(`new WebSocket('ws://127.0.0.1:${port(tcp)}/')`));
      case 'webtransport': return script(transport());
      case 'worker-webtransport': return script(worker(transport()));
      case 'shared-worker': return script(worker(`fetch('http://127.0.0.1:${port(web)}/hop', { mode: 'no-cors' }).catch(() => {})`, 'SharedWorker'));
      case 'shared-worker-websocket': return script(worker(`new WebSocket('ws://127.0.0.1:${port(tcp)}/')`, 'SharedWorker'));
    }
  };

  const allowed = await serve((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname === '/hop') {
      res.writeHead(302, { location: `http://127.0.0.1:${port(web)}/hop` });
      return res.end();
    }
    if (url.pathname === '/worker.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      return res.end(`fetch('/hop').catch(() => {})`);
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    // "done" appears late enough for the attempt to have gone out
    res.end(`<!doctype html><body>${body(url.searchParams.get('c') as Channel)}`
      + script(`setTimeout(() => document.body.append(Object.assign(document.createElement('h1'), { textContent: 'done' })), 1200)`));
  });

  return {
    site: `http://localhost:${port(allowed)}`,
    tcp: `connect://127.0.0.1:${port(tcp)}`,
    received,
    close: async () => {
      for (const s of sockets) s.destroy();
      udp.close();
      tcp.close();
      for (const s of [web, allowed]) {
        s.closeAllConnections();
        s.close();
      }
    },
  };
}
