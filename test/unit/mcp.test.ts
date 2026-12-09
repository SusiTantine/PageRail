import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ExecControl, ExecInput, ExecResult } from '../../src/executor/executor.js';
import { Gateway } from '../../src/gateway/gateway.js';
import { createMcpServer } from '../../src/mcp/server.js';
import { compileRailObject } from '../../src/spec/compile.js';
import { openDb } from '../../src/store/db.js';
import { Store } from '../../src/store/store.js';

const rail = (name: string, risk: 'read' | 'write' | 'destructive') =>
  compileRailObject({
    name,
    description: `${name} description`,
    risk,
    allowed_origins: ['http://localhost:1'],
    params: { type: 'object', required: ['title'], properties: { title: { type: 'string', maxLength: 50 } } },
    steps: [
      { goto: '/x?t={{title}}' },
      ...(risk === 'read' ? [] : [{ click: { role: 'button', name: 'Save' }, commit: true, expect: { response: { url_matches: '/save' } } }]),
    ],
    output: { id: { from: 'url', capture: 'id=(\\d+)', type: 'integer' } },
  });
const rails = [rail('demo_create', 'write'), rail('demo_delete', 'destructive'), rail('demo_read', 'read')];

const fakeExecutor = {
  async run(input: ExecInput, ctl: ExecControl): Promise<ExecResult> {
    const steps = input.rail.doc.steps;
    let committed = false;
    for (const [i, s] of steps.entries()) {
      if (s.commit && !committed) committed = ctl.onCommitting();
      ctl.onStepDone?.(i + 1, steps.length);
    }
    return { ok: true, data: { id: 7 }, committed, stepsDone: steps.length, blockedRequests: [] };
  },
};

let client: Client;
let gateway: Gateway;

beforeAll(async () => {
  const store = new Store(openDb(join(mkdtempSync(join(tmpdir(), 'pagerail-mcp-')), 'state.db')), 'mcp-test');
  gateway = new Gateway(new Map(rails.map((r) => [r.doc.name, r])), store, fakeExecutor, () => undefined, null, { pollMs: 10 });
  const server = createMcpServer(gateway, rails);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(clientSide);
});
afterAll(async () => {
  await client.close();
  gateway.close();
});

describe('tools/list', () => {
  it('exposes exactly one tool per rail and nothing for approvals', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(['demo_create', 'demo_delete', 'demo_read']);
    expect(tools.some((t) => /approv/i.test(t.name))).toBe(false);
  });

  it('declares annotations, schemas and the untrusted-data note', async () => {
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.demo_read?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.demo_create?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    expect(byName.demo_delete?.annotations).toMatchObject({ destructiveHint: true });
    expect(byName.demo_create?.description).toContain('不可信内容');
    expect(byName.demo_create?.inputSchema.properties).toHaveProperty('_approval_id');
    expect(JSON.stringify(byName.demo_create?.inputSchema)).not.toContain('\\p{');
    expect(byName.demo_create?.outputSchema).toBeDefined();
  });
});

describe('tools/call', () => {
  it('returns the envelope as structuredContent (validated by the SDK client against outputSchema)', async () => {
    const r = await client.callTool({ name: 'demo_create', arguments: { title: 'mcp' } });
    expect(r.isError).toBe(false);
    expect(r.structuredContent).toMatchObject({ ok: true, status: 'SUCCEEDED', side_effect: 'committed', data: { id: 7 } });
    const text = (r.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
    expect(JSON.parse(text)).toEqual(r.structuredContent);
  });

  it('marks pending approvals as errors and tells the agent what to do', async () => {
    const r = await client.callTool({ name: 'demo_create', arguments: { title: 'mcp' } });
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toMatchObject({ status: 'PENDING_APPROVAL', error: { code: 'COLLISION_PENDING' } });
    expect((r.structuredContent as { error: { message: string } }).error.message).toMatch(/审批 [0-9A-Z]{8}.*pagerail review/);
  });

  it('sends progress notifications when asked', async () => {
    const progress: number[] = [];
    const r = await client.callTool({ name: 'demo_read', arguments: { title: 'p' } }, undefined, {
      onprogress: (p) => progress.push(p.progress),
    });
    expect(r.isError).toBe(false);
    expect(progress).toEqual([1]);
  });

  it('runs a batch with _items and returns per-item envelopes (validated by the SDK client)', async () => {
    const progress: number[] = [];
    const r = await client.callTool({ name: 'demo_read', arguments: { _items: [{ title: 'b1' }, { title: 'b2' }] } }, undefined, {
      onprogress: (p) => progress.push(p.progress),
    });
    expect(r.isError).toBe(false);
    expect(r.structuredContent).toMatchObject({
      ok: true,
      batch: { total: 2, succeeded: 2, stopped: null },
      results: [{ index: 0, status: 'SUCCEEDED', data: { id: 7 } }, { index: 1, status: 'SUCCEEDED' }],
    });
    expect(progress.at(-1)).toBe(2);

    const mixed = await client.callTool({ name: 'demo_read', arguments: { title: 'x', _items: [{ title: 'b1' }] } });
    expect(mixed.isError).toBe(true);
    expect(mixed.structuredContent).toMatchObject({ batch: { stopped: { code: 'INVALID_PARAMS' } } });
  });

  it('publishes _items, with the required params named in the schema description', async () => {
    const { tools } = await client.listTools();
    const schema = tools.find((t) => t.name === 'demo_create')?.inputSchema as Record<string, unknown>;
    expect(schema.properties).toHaveProperty('_items');
    expect(schema.required).toBeUndefined();
    expect(schema.description).toContain('必填：title');
  });

  it('rejects invalid arguments and unknown tools', async () => {
    const bad = await client.callTool({ name: 'demo_read', arguments: { title: 42 } });
    expect(bad.structuredContent).toMatchObject({ status: 'REJECTED', error: { code: 'INVALID_PARAMS' } });
    const unknown = await client.callTool({ name: 'nope', arguments: {} });
    expect(unknown.isError).toBe(true);
  });
});
