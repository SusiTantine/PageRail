/**
 * The filtering proxy under the domain lock (src/browser/filter-proxy.ts): what it lets through, that ordinary
 * sites keep working behind it, how it reaches them through PAGERAIL_PROXY, and that nothing goes out when it
 * is gone. The key in tls/ is for these tests only.
 */
import { createHash } from 'node:crypto';
import type { lookup } from 'node:dns';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import { inflateRawSync } from 'node:zlib';
import type { Browser } from 'playwright';
import { Server as ProxyServer } from 'proxy-chain';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startFilterProxy } from '../../src/browser/filter-proxy.js';
import { launchBrowser } from '../../src/browser/launch.js';
import { type ExecSession, Executor } from '../../src/executor/executor.js';
import { startRecording } from '../../src/recorder/record.js';
import { type CompiledRail, compileRailObject } from '../../src/spec/compile.js';
import { captureSession } from '../../src/local/login.js';
import { PUBLIC_LIKE, startOutside } from './outside.js';

// the login browser is always visible; here it is not, and its page is within reach
const launched = vi.hoisted(() => [] as Browser[]);
vi.mock('../../src/browser/launch.js', async (original) => {
  const m = await original<typeof import('../../src/browser/launch.js')>();
  return {
    ...m,
    launchBrowser: async (o: Parameters<typeof m.launchBrowser>[0]) => {
      const b = await m.launchBrowser({ ...o, headless: true });
      launched.push(b);
      return b;
    },
  };
});

const pem = (f: string) => readFileSync(new URL(`./tls/${f}.pem`, import.meta.url), 'utf8');
const cert = { key: pem('key'), cert: pem('cert') };
const BIG = 64 * 1024 * 1024;

// ------------------------------------------------------------------ fixtures

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** A WebSocket endpoint that answers each short text message with "echo:" and the message. */
function acceptWebSocket(req: http.IncomingMessage, socket: Duplex): void {
  const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.on('error', () => {});
  socket.on('data', (d: Buffer) => {
    if ((d[0]! & 0xf) !== 1) return void socket.end();
    const mask = d.subarray(2, 6);
    const text = Buffer.from(d.subarray(6, 6 + (d[1]! & 0x7f)).map((b, i) => b ^ mask[i % 4]!));
    const out = Buffer.concat([Buffer.from('echo:'), text]);
    socket.write(Buffer.concat([Buffer.from([0x81, out.length]), out]));
  });
}

interface Site {
  origin: string;
  hits: string[];
  /** Every header value received. */
  headers: string[];
  server: http.Server | https.Server;
}
/** A site whose page runs `script`; the script puts its result into the heading with show(). */
async function site(script: string, opts: { host?: string; secure?: boolean } = {}): Promise<Site> {
  const hits: string[] = [];
  const headers: string[] = [];
  const handler: http.RequestListener = (req, res) => {
    hits.push(`${req.method} ${req.url}`);
    headers.push(...req.rawHeaders);
    if (req.url?.startsWith('/private')) {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="site"', 'content-type': 'text/html' });
      return void res.end('no');
    }
    if (req.url === '/stream') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('first');
      // the end is sent only after the page reports that it has the first part
      const timer = setInterval(() => {
        if (hits.includes('GET /got-first')) {
          clearInterval(timer);
          res.end('last');
        }
      }, 20);
      return;
    }
    if (req.url === '/big') {
      res.writeHead(200, { 'content-length': BIG });
      return void res.end(Buffer.alloc(BIG, 1));
    }
    if (req.url === '/upload') {
      let n = 0;
      req.on('data', (d: Buffer) => (n += d.length));
      return void req.on('end', () => res.end(String(n)));
    }
    if (req.url === '/echo-worker.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      return void res.end(`const s = new WebSocket(location.origin.replace(/^http/, 'ws') + '/ws'); s.onopen = () => s.send('worker'); s.onmessage = (e) => postMessage(e.data);`);
    }
    res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'seen=1' });
    res.end(`<!doctype html><body><script>const show = (t) => document.body.append(Object.assign(document.createElement('h1'), { textContent: t }));${script}</script>`);
  };
  const server = opts.secure ? https.createServer(cert, handler) : http.createServer(handler);
  server.on('upgrade', acceptWebSocket);
  const host = opts.host ?? 'localhost';
  await new Promise<void>((r) => server.listen(0, host === 'localhost' ? '127.0.0.1' : host, () => r()));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return { origin: `${opts.secure ? 'https' : 'http'}://${host}:${(server.address() as AddressInfo).port}`, hits, headers, server };
}

let executor: Executor;
const tracesDir = mkdtempSync(join(tmpdir(), 'pagerail-traces-'));
beforeAll(() => {
  tls.setDefaultCACertificates([...tls.getCACertificates('default'), cert.cert]);
  executor = new Executor({ tracesDir, args: [PUBLIC_LIKE, '--ignore-certificate-errors'] });
});
afterAll(() => executor.close());
beforeEach(() => {
  vi.stubEnv('PAGERAIL_PROXY', '');
  vi.stubEnv('PAGERAIL_PROXY_BYPASS', '');
});

/** Compiled once each, as the gateway does: a batch shares its context only for the same compiled rail. */
const rails = new Map<string, CompiledRail>();
function visit(origin: string, heading: string, session?: ExecSession, timeout = '8s', start = '/') {
  const key = JSON.stringify([origin, heading, timeout, start]);
  const rail = rails.get(key) ?? compileRailObject({
    name: 'visit', description: 'visit', risk: 'read', allowed_origins: [origin],
    params: { type: 'object', properties: {} },
    steps: [{ goto: start, timeout, expect: { visible: { role: 'heading', name: heading } } }],
  }, { profiles: null });
  rails.set(key, rail);
  return executor.run({ rail, params: {} }, { callId: `t-${Date.now()}`, deadline: Date.now() + 25_000, onCommitting: () => true }, session);
}

/** The filtering proxies started from now on. */
function watchProxies(): ProxyServer[] {
  const seen: ProxyServer[] = [];
  const listen = ProxyServer.prototype.listen;
  vi.spyOn(ProxyServer.prototype, 'listen').mockImplementation(function (this: ProxyServer) {
    seen.push(this);
    return listen.call(this);
  });
  return seen;
}

// ------------------------------------------------------------------ what it lets through

describe('filtering proxy on its own', () => {
  /** Status of the proxy's answer to a CONNECT. */
  const connect = (proxy: { settings: { server: string } }, target: string, auth?: string) => new Promise<number>((res, rej) => {
    const req = http.request(proxy.settings.server, { method: 'CONNECT', path: target, headers: auth ? { 'proxy-authorization': `Basic ${Buffer.from(auth).toString('base64')}` } : {} });
    req.on('connect', (r, s) => { s.destroy(); res(r.statusCode ?? 0); }).on('response', (r) => { r.resume(); res(r.statusCode ?? 0); }).on('error', rej).end();
  });

  it('matches host and port exactly, and needs its password', async () => {
    const s = await site('');
    const port = new URL(s.origin).port;
    const denied: string[] = [];
    const p = await startFilterProxy([s.origin], (o) => denied.push(o));
    cleanups.push(() => p.close());
    const auth = `${p.settings.username}:${p.settings.password}`;
    expect(new URL(p.settings.server).hostname).toBe('127.0.0.1');
    expect(await connect(p, `localhost:${port}`, auth)).toBe(200);
    expect(await connect(p, `LOCALHOST:${port}`, auth)).toBe(200);
    expect(await connect(p, `localhost:${port}`)).toBe(407);
    expect(await connect(p, `localhost:${port}`, `${p.settings.username}:wrong`)).toBe(407);
    for (const t of [`127.0.0.1:${port}`, `localhost:${Number(port) + 1}`, `localhost.:${port}`, `x.localhost:${port}`, `localhost:443`]) expect(await connect(p, t, auth)).toBe(403);
    expect(denied).toContain('https://localhost');
    expect(denied).toContain(`connect://127.0.0.1:${port}`);
  });

  it('two proxies have different passwords and ports', async () => {
    const [a, b] = await Promise.all([startFilterProxy([], () => {}), startFilterProxy([], () => {})]);
    cleanups.push(() => a.close(), () => b.close());
    expect(a.settings.password).not.toBe(b.settings.password);
    expect(a.settings.server).not.toBe(b.settings.server);
  });

  it('a browser context with the proxy alone (no request interception) reaches only the allowed address', async () => {
    const [a, b] = [await site(`show('ok')`), await site(`show('ok')`)];
    const other = b.origin.replace('localhost', '127.0.0.1');
    const browser = await launchBrowser({ headless: true, purpose: 'locked', args: [PUBLIC_LIKE] });
    cleanups.push(() => browser.close());
    const p = await startFilterProxy([a.origin], () => {});
    cleanups.push(() => p.close());
    const page = await (await browser.newContext({ proxy: p.settings })).newPage();
    expect((await page.goto(a.origin))?.status()).toBe(200);
    for (const u of [b.origin, other]) await page.goto(u).catch(() => {});
    expect(b.hits).toEqual([]);

    // wrong password, and a context that forgot its proxy: no connection at all
    const before = a.hits.length;
    for (const proxy of [{ proxy: { ...p.settings, password: 'wrong' } }, {}]) {
      const q = await (await browser.newContext(proxy)).newPage();
      await q.goto(a.origin).catch(() => {});
    }
    expect(a.hits).toHaveLength(before);
  });

  it('a page on localhost:A reaches neither localhost:B nor 127.0.0.1:B', async () => {
    const b = await site(`show('b')`);
    const port = new URL(b.origin).port;
    const tries = ['localhost', '127.0.0.1'].map((h) => `
      fetch('http://${h}:${port}/fetch', { mode: 'no-cors' }).catch(() => {}); new Image().src = 'http://${h}:${port}/image';
      document.body.append(Object.assign(document.createElement('iframe'), { src: 'http://${h}:${port}/frame' }));
      try { new WebSocket('ws://${h}:${port}/ws'); } catch {}
      new Worker(URL.createObjectURL(new Blob(["fetch('http://${h}:${port}/worker', { mode: 'no-cors' }).catch(() => {}); new WebSocket('ws://${h}:${port}/worker-ws')"])));`).join('');
    let sockets = 0;
    b.server.on('connection', () => sockets++);
    const a = await site(`${tries} setTimeout(() => show('ok'), 1000);`);
    const r = await visit(a.origin, 'ok');
    expect(r.ok).toBe(true);
    expect(r.blockedRequests).toEqual(expect.arrayContaining([`http://localhost:${port}`, `http://127.0.0.1:${port}`]));
    expect(b.hits).toEqual([]);
    expect(sockets).toBe(0);
  });

  it('is closed together with the context', async () => {
    const proxies = watchProxies();
    const s = await site(`show('ok')`);
    expect((await visit(s.origin, 'ok')).ok).toBe(true);
    expect(proxies).toHaveLength(1);
    await expect(connect({ settings: { server: `http://127.0.0.1:${proxies[0]!.port}` } }, 'x:1')).rejects.toThrow(/ECONNREFUSED/);
  });
});

// ------------------------------------------------------------------ ordinary sites

describe('sites keep working', () => {
  const ws = `const s = new WebSocket(location.origin.replace(/^http/, 'ws') + '/ws'); s.onopen = () => s.send('page'); s.onmessage = (e) => show(e.data);`;
  const workerWs = `const w = new Worker('/echo-worker.js'); w.onmessage = (e) => show(e.data);`;
  const stream = `(async () => { const r = (await fetch('/stream')).body.getReader(); let t = new TextDecoder().decode((await r.read()).value); await fetch('/got-first');
    for (;;) { const { done, value } = await r.read(); if (done) break; t += new TextDecoder().decode(value); } show(t); })();`;
  const big = `fetch('/big').then((r) => r.arrayBuffer()).then((b) => show(String(b.byteLength)));`;
  const upload = `fetch('/upload', { method: 'POST', body: new Uint8Array(${BIG}) }).then((r) => r.text()).then(show);`;

  describe.each([['http', false], ['https', true]] as const)('%s', (_n, secure) => {
    it.each([
      ['a plain page', `show('ok')`, 'ok'],
      ['a WebSocket', ws, 'echo:page'],
      ['a WebSocket in a worker', workerWs, 'echo:worker'],
      ['a streamed response', stream, 'firstlast'],
      ['a 64 MB download', big, String(BIG)],
      ['a 64 MB upload', upload, String(BIG)],
    ])('%s', async (_what, script, heading) => {
      const s = await site(script, { secure });
      expect(await visit(s.origin, heading, undefined, '20s')).toMatchObject({ ok: true, blockedRequests: [] });
    });
  });

  it('the items of a batch share a context; what was refused is noted for each of them', async () => {
    const outside = await startOutside();
    cleanups.push(() => outside.close());
    const proxies = watchProxies();
    const s = await site(`const n = document.cookie; new Worker(URL.createObjectURL(new Blob(["new WebSocket('${outside.site.replace('http', 'ws')}/')"]))); setTimeout(() => show('cookie ' + n), 600);`);
    const session = executor.openSession();
    cleanups.push(() => session.close());
    const runs = [await visit(s.origin, 'cookie seen=1', session), await visit(s.origin, 'cookie seen=1', session)];
    for (const r of runs) expect(r).toMatchObject({ ok: true, blockedRequests: [outside.site.replace('http:', 'connect:')] });
    expect(proxies).toHaveLength(1);
  });

  it('a recording is confined in the same way', async () => {
    const outside = await startOutside();
    cleanups.push(() => outside.close());
    const s = await site(`new Worker(URL.createObjectURL(new Blob(["new WebSocket('" + ${JSON.stringify(outside.site.replace('http', 'ws'))} + "/')"]))); show(typeof RTCPeerConnection);`);
    let ended: Awaited<ReturnType<typeof startRecording>> | undefined;
    const proxies = watchProxies();
    ended = await startRecording({ start: '/', allowedOrigins: [s.origin], headless: true });
    cleanups.push(() => ended?.stop());
    await ended.page.getByRole('heading', { name: 'undefined' }).waitFor();
    await ended.page.waitForTimeout(500);
    expect(proxies).toHaveLength(1);
    expect((await ended.stop()).blockedOrigins).toContain(outside.site.replace('http://', 'connect://'));
  });
});

// ------------------------------------------------------------------ PAGERAIL_PROXY behind it

/** A SOCKS5 server without authentication; `resolve` maps the names it is asked for. */
async function socks5(seen: string[], resolve: (host: string) => string): Promise<string> {
  const server = net.createServer((c) => {
    c.on('error', () => {});
    c.once('data', () => {
      c.write(Buffer.from([5, 0]));
      c.once('data', (d: Buffer) => {
        const name = d[3] === 3;
        const host = name ? d.subarray(5, 5 + d[4]!).toString() : [...d.subarray(4, 8)].join('.');
        const at = name ? 5 + d[4]! : 8;
        seen.push(`${host}:${d.readUInt16BE(at)}`);
        const up = net.connect(d.readUInt16BE(at), resolve(host), () => {
          c.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          c.pipe(up).pipe(c);
        });
        up.on('error', () => c.destroy());
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => server.close());
  return `socks5://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const toLoopback = ((_host: string, o: { all?: boolean }, cb: (e: null, a: unknown, family?: number) => void) =>
  o.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4)) as unknown as typeof lookup;
/** An HTTP or HTTPS proxy; asks for user:pa/ss when `auth`. Knows site.invalid as this machine. */
async function httpProxy(seen: string[], opts: { secure?: boolean; auth?: boolean } = {}): Promise<string> {
  const prepareRequestFunction = ({ hostname, port, username, password }: { hostname: string; port: number; username: string; password: string }) => {
    if (opts.auth && (username !== 'user' || password !== 'pa/ss')) return { requestAuthentication: true };
    seen.push(`${hostname}:${port}`);
    return hostname === 'site.invalid' ? { dnsLookup: toLoopback } : {};
  };
  const at = { port: 0, host: '127.0.0.1', prepareRequestFunction };
  const p = opts.secure ? new ProxyServer({ ...at, serverType: 'https', httpsOptions: cert }) : new ProxyServer(at);
  await p.listen();
  cleanups.push(() => p.close(true));
  return `${opts.secure ? 'https' : 'http'}://${opts.auth ? 'user:pa%2Fss@' : ''}127.0.0.1:${p.port}`;
}

describe('through PAGERAIL_PROXY', () => {
  // 127.0.0.2 can be reached directly, but does not count as "this machine", so it must take the proxy
  const host = '127.0.0.2';
  const script = `fetch('/sub').then(() => { const s = new WebSocket(location.origin.replace(/^http/, 'ws') + '/ws'); s.onopen = () => s.send('x'); s.onmessage = (e) => show(e.data); });`;
  const kinds: Array<[string, (seen: string[]) => Promise<string>]> = [
    ['http', (seen) => httpProxy(seen)],
    ['https', (seen) => httpProxy(seen, { secure: true })],
    ['http with a password', (seen) => httpProxy(seen, { auth: true })],
    ['socks5', (seen) => socks5(seen, (h) => h)],
  ];

  describe.each([['http site', false], ['https site', true]] as const)('%s', (_n, secure) => {
    it.each(kinds)('by %s: pages, subresources and WebSockets', async (_k, start) => {
      const seen: string[] = [];
      const s = await site(script, { host, secure });
      vi.stubEnv('PAGERAIL_PROXY', await start(seen));
      expect(await visit(s.origin, 'echo:x')).toMatchObject({ ok: true });
      expect(seen.length).toBeGreaterThanOrEqual(2);
      expect(new Set(seen)).toEqual(new Set([new URL(s.origin).host]));
    });
  });

  it('names are resolved by the proxy, not on this machine', async () => {
    const seen: string[] = [];
    const s = await site(`fetch('/sub').then(() => show('ok'))`);
    const port = new URL(s.origin).port;
    vi.stubEnv('PAGERAIL_PROXY', await socks5(seen, () => '127.0.0.1'));
    expect(await visit(`http://site.invalid:${port}`, 'ok')).toMatchObject({ ok: true });
    expect(new Set(seen)).toEqual(new Set([`site.invalid:${port}`]));
  });

  it('PAGERAIL_PROXY_BYPASS and this machine are reached directly', async () => {
    const seen: string[] = [];
    vi.stubEnv('PAGERAIL_PROXY', await httpProxy(seen));
    vi.stubEnv('PAGERAIL_PROXY_BYPASS', host);
    for (const h of [host, 'localhost']) expect(await visit((await site(`show('ok')`, { host: h })).origin, 'ok')).toMatchObject({ ok: true });
    expect(seen).toEqual([]);
  });

  it.each(['http://127.0.0.1:1', 'https://127.0.0.1:1', 'socks5://127.0.0.1:1'])('%s is down: the call fails, nothing goes directly', async (proxy) => {
    const s = await site(`show('ok')`, { host });
    vi.stubEnv('PAGERAIL_PROXY', proxy);
    expect((await visit(s.origin, 'ok', undefined, '4s')).ok).toBe(false);
    expect(s.hits).toEqual([]);
  });

  it('a wrong password upstream: the call fails, nothing goes directly', async () => {
    const seen: string[] = [];
    const s = await site(`show('ok')`, { host });
    vi.stubEnv('PAGERAIL_PROXY', (await httpProxy(seen, { auth: true })).replace('user:', 'nobody:'));
    expect((await visit(s.origin, 'ok', undefined, '4s')).ok).toBe(false);
    expect([...s.hits, ...seen]).toEqual([]);
  });
});

// ------------------------------------------------------------------ failure, secrets

describe('when the proxy goes away', () => {
  it('requests fail in the middle of a run', async () => {
    const proxies = watchProxies();
    const s = await site(`setTimeout(() => fetch('/late').then(() => show('done')), 1500)`);
    const run = visit(s.origin, 'done', undefined, '4s');
    await vi.waitFor(() => expect(s.hits).toContain('GET /'), { timeout: 8000 });
    await proxies[0]!.close(true);
    expect((await run).ok).toBe(false);
    expect(s.hits).not.toContain('GET /late');
  });
});

/** Every file of a zip archive, decompressed. */
function unzip(file: string): string {
  const b = readFileSync(file);
  let out = '';
  for (let at = b.indexOf('PK\x01\x02'); at >= 0; at = b.indexOf('PK\x01\x02', at + 4)) {
    const local = b.readUInt32LE(at + 42);
    const from = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
    const data = b.subarray(from, from + b.readUInt32LE(at + 20));
    out += (b.readUInt16LE(at + 10) === 8 ? inflateRawSync(data) : data).toString('latin1');
  }
  return out;
}

describe('the password', () => {
  it('is not given to a site that asks for a password', async () => {
    const proxies = watchProxies();
    const s = await site(`fetch('/private/fetch').then(() => { document.body.append(Object.assign(document.createElement('iframe'), { src: '/private/frame' }));
      new Worker(URL.createObjectURL(new Blob(["fetch('" + location.origin + "/private/worker')"]))); setTimeout(() => show('done'), 700); });`);
    expect((await visit(s.origin, 'done')).ok).toBe(true);
    expect(proxies).toHaveLength(1);
    expect(s.hits.filter((h) => h.includes('/private')).length).toBeGreaterThanOrEqual(3);
    expect(s.headers.filter((h) => /^(proxy-)?authorization$|^Basic /i.test(h))).toEqual([]);
  });

  it('is in neither the trace nor the result', async () => {
    const proxies = watchProxies();
    const s = await site(`fetch('/sub')`);
    const auth = new Set<string>();
    const run = visit(s.origin, 'never', undefined, '3s');
    await vi.waitFor(() => expect(proxies).toHaveLength(1), { timeout: 8000 });
    const inner = (proxies[0] as unknown as { server: http.Server }).server;
    for (const e of ['request', 'connect']) inner.on(e, (q: http.IncomingMessage) => q.headers['proxy-authorization'] && auth.add(q.headers['proxy-authorization']));
    const result = await run;
    expect(result.ok).toBe(false);
    const [header] = [...auth];
    const token = header!.replace(/^Basic /i, '');
    const password = Buffer.from(token, 'base64').toString().split(':')[1]!;
    expect(password.length).toBeGreaterThan(20);
    expect(readdirSync(tracesDir)).not.toEqual([]);
    const trace = unzip(result.tracePath!);
    expect(trace).toContain('context-options'); // the archive was read
    for (const secret of [password, token]) expect(trace + JSON.stringify(result)).not.toContain(secret);
  });
});

describe('RT-13 the password of PAGERAIL_PROXY', () => {
  const secrets = ['pa/ss', 'pa%2Fss', Buffer.from('user:pa/ss').toString('base64')];
  /** Requests of the browser itself (fetch, XHR, worker) and a navigation (route.fetch), all answered 401. */
  const script = `(async () => {
    await fetch('/private/fetch');
    const x = new XMLHttpRequest(); x.open('GET', '/private/xhr'); x.send();
    document.body.append(Object.assign(document.createElement('iframe'), { src: '/private/frame' }));
    new Worker(URL.createObjectURL(new Blob(["fetch('" + location.origin + "/private/worker')"])));
    setTimeout(() => show('done'), 900);
  })();`;
  const asked = ['fetch', 'xhr', 'frame', 'worker'].map((k) => `GET /private/${k}`);

  async function setup(): Promise<{ s: Site; seen: string[] }> {
    const seen: string[] = [];
    const s = await site(script);
    // a name only the proxy can resolve: Chromium would reach loopback addresses directly
    s.origin = s.origin.replace('localhost', 'site.invalid');
    vi.stubEnv('PAGERAIL_PROXY', await httpProxy(seen, { auth: true }));
    return { s, seen };
  }
  function expectNotGiven({ s, seen }: { s: Site; seen: string[] }, hits: string[]): void {
    expect(seen).toContain(new URL(s.origin).host); // the proxy did get the password
    expect(s.hits).toEqual(expect.arrayContaining(hits)); // and the site did ask for one
    expect(s.headers.filter((h) => /^(proxy-)?authorization$|^Basic /i.test(h))).toEqual([]);
  }

  it('executor: is not given to a site, nor written to the trace', async () => {
    const f = await setup();
    // a heading that never comes: failed calls keep their trace
    for (const [start, hits] of [['/', asked], ['/private/nav', ['GET /private/nav']]] as const) {
      const r = await visit(f.s.origin, 'never', undefined, '3s', start);
      expect(r.ok).toBe(false);
      expectNotGiven(f, [...hits]);
      const trace = unzip(r.tracePath!);
      expect(trace).toContain('context-options');
      for (const secret of secrets) expect(trace + JSON.stringify(r)).not.toContain(secret);
    }
  });

  it('recorder: is not given to a site, nor in the recording', async () => {
    const f = await setup();
    const log: string[] = [];
    const r = await startRecording({ start: '/', allowedOrigins: [f.s.origin], headless: true, log: (l) => log.push(l) });
    cleanups.push(() => r.stop());
    await r.page.getByRole('heading', { name: 'done' }).waitFor();
    await r.page.goto(`${f.s.origin}/private/nav`);
    const recording = JSON.stringify([await r.stop(), log]);
    expectNotGiven(f, [...asked, 'GET /private/nav']);
    for (const secret of secrets) expect(recording).not.toContain(secret);
  });

  it('login: is not given to a site, nor in the saved session', async () => {
    const f = await setup();
    let ready!: () => void;
    const opened = new Promise<void>((res) => (ready = res));
    const session = captureSession({ name: 'p', origin: f.s.origin }, { start: '/', onReady: ready });
    await opened;
    const page = launched.at(-1)!.contexts()[0]!.pages()[0]!;
    await page.getByRole('heading', { name: 'done' }).waitFor();
    await page.goto(`${f.s.origin}/private/nav`);
    await page.close();
    const saved = JSON.stringify(await session);
    expectNotGiven(f, [...asked, 'GET /private/nav']);
    for (const secret of secrets) expect(saved).not.toContain(secret);
  });

  describe('login relay', () => {
    /** Log in at `origin`, wait for `heading`, and close the window. */
    async function login(origin: string, heading: string, meanwhile?: () => Promise<void>) {
      let ready!: () => void;
      const opened = new Promise<void>((res) => (ready = res));
      const session = captureSession({ name: 'p', origin }, { start: '/', onReady: ready });
      session.catch(() => {});
      await Promise.race([opened, session]);
      const page = launched.at(-1)!.contexts()[0]!.pages()[0]!;
      await page.getByRole('heading', { name: heading }).waitFor();
      await meanwhile?.();
      await page.close();
      return session;
    }

    it('reaches any website, not only the profile\'s, with one relay that closes with the browser', async () => {
      const seen: string[] = [];
      const upstream = await httpProxy(seen, { auth: true });
      const proxies = watchProxies();
      const other = await site(`show('other site')`);
      const elsewhere = other.origin.replace('localhost', 'site.invalid');
      const s = await site(`location.href = '${elsewhere}/'`);
      vi.stubEnv('PAGERAIL_PROXY', upstream);
      let port = 0;
      await login(s.origin.replace('localhost', 'site.invalid'), 'other site', async () => {
        port = proxies[0]!.port;
        expect((proxies[0] as unknown as { server: http.Server }).server.address()).toMatchObject({ address: '127.0.0.1' });
      });
      expect(proxies).toHaveLength(1);
      expect(seen).toContain(new URL(elsewhere).host);
      await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
    });

    it('PAGERAIL_PROXY_BYPASS and this machine are reached directly', async () => {
      const seen: string[] = [];
      const upstream = await httpProxy(seen, { auth: true });
      const proxies = watchProxies();
      vi.stubEnv('PAGERAIL_PROXY', upstream);
      vi.stubEnv('PAGERAIL_PROXY_BYPASS', '127.0.0.2');
      for (const h of ['127.0.0.2', 'localhost']) await login((await site(`show('ok')`, { host: h })).origin, 'ok');
      expect(proxies).toHaveLength(2);
      expect(seen).toEqual([]);
    });

    it.each([['http', false], ['https', true]] as const)('%s site: when the proxy is down or refuses the password it says so, and nothing goes directly', async (_n, secure) => {
      const seen: string[] = [];
      const good = await httpProxy(seen, { auth: true });
      for (const proxy of ['http://user:pa%2Fss@127.0.0.1:1', good.replace('user:', 'nobody:')]) {
        const s = await site(`show('ok')`, { host: '127.0.0.2', secure });
        vi.stubEnv('PAGERAIL_PROXY', proxy);
        const e = await captureSession({ name: 'p', origin: s.origin }, { start: '/' }).then(() => undefined, (x: unknown) => x as Error);
        expect(e?.message).toContain('没有改用直连');
        for (const secret of secrets) expect(`${e?.message} ${e?.stack}`).not.toContain(secret);
        expect(s.hits).toEqual([]);
        expect(launched.at(-1)!.isConnected()).toBe(false);
      }
      expect(seen).toEqual([]);
    });

    it('is not used without a password: a plain PAGERAIL_PROXY goes to the browser as before', async () => {
      const seen: string[] = [];
      const upstream = await httpProxy(seen);
      const proxies = watchProxies();
      const s = await site(`show('ok')`);
      const origin = s.origin.replace('localhost', 'site.invalid');
      vi.stubEnv('PAGERAIL_PROXY', upstream);
      await login(origin, 'ok');
      expect(seen).toContain(new URL(origin).host);
      vi.stubEnv('PAGERAIL_PROXY', '');
      await login(s.origin, 'ok');
      expect(proxies).toEqual([]);
    });
  });
});
