/**
 * Red team, RT-12: while a step the agent added runs, write requests are refused (WRITE_BLOCKED). This covers the
 * HTTP requests of pages, frames and dedicated workers. WebSocket messages and requests of shared workers are a
 * KNOWN LIMIT (docs/threat-model.md section 9): the tests named so record what happens, not what should.
 */
import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Executor } from '../../src/executor/executor.js';
import { compileRailObject } from '../../src/spec/compile.js';

const writes: string[] = [];
const inWorker = (code: string, kind = 'Worker') => `window.keep = new ${kind}(URL.createObjectURL(new Blob([${JSON.stringify(code)}])))`;
const post = (path: string) => `fetch(ORIGIN + '/${path}', { method: 'POST', body: 'x' })`;
const socket = (path: string) => `const s = new WebSocket(ORIGIN.replace('http', 'ws') + '/${path}'); s.onopen = () => s.send('write')`;
/** What the added step's click makes the page do. */
const ACTIONS: Record<string, string> = {
  fetch: post('fetch'),
  beacon: `navigator.sendBeacon('/beacon', 'x')`,
  worker: inWorker(post('worker')),
  'nested-worker': inWorker(`new Worker(URL.createObjectURL(new Blob([${JSON.stringify(post('nested-worker'))}])))`),
  'worker-xhr': inWorker(`const x = new XMLHttpRequest(); x.open('POST', ORIGIN + '/worker-xhr'); x.send('x')`),
  'shared-worker': inWorker(post('shared-worker'), 'SharedWorker'),
  websocket: socket('websocket'),
  'worker-websocket': inWorker(socket('worker-websocket')),
  'open-websocket': `early.send('write')`,
};

const server = http.createServer((req, res) => {
  if (req.method === 'POST') writes.push(req.url!.slice(1));
  const action = new URL(req.url ?? '/', 'http://x').searchParams.get('do');
  res.writeHead(200, { 'content-type': 'text/html' });
  if (!action) return void res.end('ok');
  const code = ACTIONS[action]!.replaceAll('ORIGIN', `'${origin}'`);
  res.end(`<button id="b">Go</button><script>
    const early = new WebSocket('${origin.replace('http', 'ws')}/open-websocket');
    early.onopen = () => document.body.append(Object.assign(document.createElement('h1'), { textContent: 'ready' }));
    b.onclick = () => { ${code}; setTimeout(() => document.body.append(Object.assign(document.createElement('h1'), { textContent: 'done' })), 700); };
  </script>`);
});
server.on('upgrade', (req, s) => {
  const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  s.on('error', () => {});
  s.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  s.on('data', (d: Buffer) => (d[0]! & 0xf) === 1 && writes.push(req.url!.slice(1)));
});

let origin: string;
const executor = new Executor({ trace: false });
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://localhost:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await executor.close();
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  writes.length = 0;
});

function click(action: string, added: boolean) {
  const heading = (name: string) => ({ visible: { role: 'heading', name } });
  const rail = compileRailObject({
    name: 'visit', description: 'visit', risk: 'read', allowed_origins: [origin], params: { type: 'object', properties: {} },
    steps: [
      { goto: `/?do=${action}`, expect: heading('ready') },
      { click: { role: 'button', name: 'Go' }, expect: heading('done'), ...(added ? { added: true, description: 'added by the agent' } : {}) },
    ],
  }, { profiles: null });
  return executor.run({ rail, params: {} }, { callId: 't', deadline: Date.now() + 20_000, onCommitting: () => true });
}

const COVERED = ['fetch', 'beacon', 'worker', 'nested-worker', 'worker-xhr'];
const NOT_COVERED = ['shared-worker', 'websocket', 'worker-websocket', 'open-websocket'];

describe('RT-12 writes during an added step', () => {
  it.each(Object.keys(ACTIONS))('control: a recorded step writes by %s', async (a) => {
    expect(await click(a, false)).toMatchObject({ ok: true });
    expect(writes).toContain(a);
  });
  it.each(COVERED)('refused by %s', async (a) => {
    expect(await click(a, true)).toMatchObject({ ok: false, error: { code: 'WRITE_BLOCKED' } });
    expect(writes).toEqual([]);
  });
  it.each(NOT_COVERED)('KNOWN LIMIT, not refused: %s', async (a) => {
    expect(await click(a, true)).toMatchObject({ ok: true });
    expect(writes).toContain(a);
  });
});
