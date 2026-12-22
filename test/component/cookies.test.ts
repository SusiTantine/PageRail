/**
 * Navigations are fetched by PageRail's process (domain-lock.ts), everything else by the browser. A saved login
 * works only if both send the same cookies, by the rules of RFC 6265.
 */
import { writeFileSync, mkdtempSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { Executor } from '../../src/executor/executor.js';
import { encryptState } from '../../src/local/auth-state.js';
import { stateKey } from '../../src/local/local-key.js';
import { compileRailObject } from '../../src/spec/compile.js';

const received: Record<string, string[]> = {};
const server = http.createServer((req, res) => {
  const { pathname, searchParams } = new URL(req.url ?? '/', 'http://x');
  received[`${searchParams.get('by')} ${pathname}`] = (req.headers.cookie ?? '').split('; ').filter(Boolean).sort();
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(`<h1>ok</h1><script>fetch(location.pathname + '?by=browser').then(() => document.body.append(Object.assign(document.createElement('h2'), { textContent: 'done' })))</script>`);
});
const executor = new Executor({ trace: false });
let origin: string;
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://app.site.localhost:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await executor.close();
  server.closeAllConnections();
  server.close();
});

it.each([
  ['/api', ['host=1', 'parent-domain=1', 'path-api=1']],
  ['/api/x', ['host=1', 'parent-domain=1', 'path-api=1', 'path-api-slash=1']],
  ['/apiv2', ['host=1', 'parent-domain=1']],
])('a saved login sends the same cookies to %s either way', async (path, cookies) => {
  const cookie = (name: string, domain: string, p = '/') => ({ name, value: '1', domain, path: p, expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' as const });
  const file = join(mkdtempSync(join(tmpdir(), 'pagerail-cookies-')), 'p.state.enc');
  writeFileSync(file, JSON.stringify(encryptState({
    cookies: [
      cookie('host', 'app.site.localhost'),
      cookie('parent-domain', '.site.localhost'),
      cookie('parent-host-only', 'site.localhost'), // for site.localhost itself, not for app.site.localhost
      cookie('path-api', 'app.site.localhost', '/api'),
      cookie('path-api-slash', 'app.site.localhost', '/api/'),
    ],
    origins: [],
  }, stateKey())));
  const rail = compileRailObject({
    name: 'visit', description: 'visit', risk: 'read', allowed_origins: [origin], params: { type: 'object', properties: {} },
    steps: [{ goto: `${path}?by=pagerail`, expect: { visible: { role: 'heading', name: 'done' } } }],
  }, { profiles: null });
  const r = await executor.run({ rail, params: {}, storageStatePath: file }, { callId: 't', deadline: Date.now() + 20_000, onCommitting: () => true });
  expect(r).toMatchObject({ ok: true });
  expect(received[`browser ${path}`]).toEqual([...cookies].sort());
  expect(received[`pagerail ${path}`]).toEqual([...cookies].sort());
});
