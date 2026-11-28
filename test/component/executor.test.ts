import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type ExecControl, type ExecResult, Executor } from '../../src/executor/executor.js';
import type { AuthProfile } from '../../src/profiles.js';
import { compileRailObject } from '../../src/spec/compile.js';
import { type FixtureSite, startFixtureSite } from './fixture-site.js';

let site: FixtureSite;
let executor: Executor;

beforeAll(async () => {
  site = await startFixtureSite();
  executor = new Executor({ trace: false });
});
afterAll(async () => {
  await executor.close();
  await site.close();
});
beforeEach(() => {
  site.bHits.length = 0;
  site.posts.length = 0;
});

interface RunOpts {
  params?: Record<string, unknown>;
  profile?: AuthProfile;
  onCommitting?: () => boolean;
}

/** Build a rail around the given steps/output (read rail unless a step commits) and run it. */
async function run(steps: unknown[], output: Record<string, unknown> = {}, opts: RunOpts = {}): Promise<ExecResult> {
  const commits = steps.some((s) => (s as { commit?: boolean }).commit);
  const rail = compileRailObject(
    {
      name: 'fixture_rail',
      description: 'fixture',
      risk: commits ? 'write' : 'read',
      allowed_origins: [site.a],
      params: { type: 'object', required: ['title'], properties: { title: { type: 'string', maxLength: 50 } } },
      timeouts: { step: '3s' },
      steps,
      output,
    },
    { profiles: null },
  );
  const params = { title: 'hello', ...opts.params };
  const ctl: ExecControl = {
    callId: 'test',
    deadline: Date.now() + 30_000,
    onCommitting: opts.onCommitting ?? (() => true),
  };
  return executor.run({ rail, params, ...(opts.profile ? { profile: opts.profile } : {}) }, ctl);
}

const saveSteps = (expectSave: Record<string, unknown>) => [
  { goto: '/form' },
  { fill: { label: 'Title' }, value: '{{title}}' },
  { click: { role: 'button', name: 'Save' }, commit: true, expect: expectSave },
];

describe('happy path', () => {
  it('fills, submits, verifies with strong evidence and extracts', async () => {
    const r = await run(
      saveSteps({
        response: { method: 'POST', url_matches: '/save$', status: 302 },
        url_matches: '/item\\?id=\\d+',
        text: { locator: { role: 'status' }, contains: 'Saved item' },
      }),
      { id: { from: 'url', capture: 'id=(\\d+)', type: 'integer' } },
    );
    expect(r.error).toBeUndefined();
    expect(r).toMatchObject({ ok: true, committed: true, stepsDone: 3, data: { id: 42 } });
    expect(site.posts).toEqual(['hello']);
  });

  it('waits for late-rendered content without sleeps', async () => {
    const r = await run([{ goto: '/slow', expect: { visible: { role: 'heading', name: 'Loaded' } } }]);
    expect(r.ok).toBe(true);
  });

  it('dismisses dialogs and keeps going', async () => {
    const r = await run([
      { goto: '/dialog' },
      { click: { role: 'button', name: 'Alert' }, expect: { text: { locator: { css: '#o' }, equals: 'after alert' } } },
    ]);
    expect(r.ok).toBe(true);
  });

  it('closes popups opened by the page', async () => {
    const r = await run([{ goto: '/popup' }, { click: { role: 'link', name: 'Open' } }]);
    expect(r.ok).toBe(true);
  });
});

describe('fail-stop', () => {
  it('LOCATOR_AMBIGUOUS when two elements match', async () => {
    const r = await run([{ goto: '/dup' }, { click: { role: 'button', name: 'Save' } }]);
    expect(r.error).toMatchObject({ code: 'LOCATOR_AMBIGUOUS', step: 2 });
  });

  it('LOCATOR_NOT_FOUND when the element is missing', async () => {
    const r = await run([{ goto: '/form' }, { click: { role: 'button', name: 'Publish' }, timeout: '1s' }]);
    expect(r.error).toMatchObject({ code: 'LOCATOR_NOT_FOUND', step: 2 });
  });

  it('ASSERTION_FAILED when scoped text does not match (a decoy elsewhere on the page does not count)', async () => {
    const r = await run(
      saveSteps({ text: { locator: { role: 'status' }, contains: 'Saved item 999' } }),
    );
    expect(r.error?.code).toBe('ASSERTION_FAILED');
    expect(r.committed).toBe(true); // side_effect would be "unknown"
  });

  it('ASSERTION_FAILED when the response status is wrong', async () => {
    const r = await run([
      { goto: '/fail-form' },
      { click: { role: 'button', name: 'Save' }, commit: true, expect: { response: { method: 'POST', url_matches: '/fail-save$' } } },
    ]);
    expect(r.error?.code).toBe('ASSERTION_FAILED');
    expect(r.error?.detail).toContain('500');
  });

  it('error messages never contain parameter values', async () => {
    const r = await run([{ goto: '/form' }, { click: { role: 'button', name: '{{title}}' }, timeout: '1s' }], {}, {
      params: { title: 'SECRET-VALUE' },
    });
    expect(r.error?.code).toBe('LOCATOR_NOT_FOUND');
    expect(JSON.stringify(r)).not.toContain('SECRET-VALUE');
  });
});

describe('url_matches semantics', () => {
  it('is not satisfied by a URL that already matched before the action', async () => {
    const r = await run([
      { goto: '/already?x=1' },
      { click: { role: 'button', name: 'Noop' }, timeout: '1s', expect: { url_matches: 'x=1' } },
    ]);
    expect(r.error?.code).toBe('ASSERTION_FAILED');
  });

  it('is satisfied by a History API navigation (SPA)', async () => {
    const r = await run([{ goto: '/spa' }, { click: { role: 'button', name: 'Go' }, expect: { url_matches: '/spa/done$' } }]);
    expect(r.ok).toBe(true);
  });
});

describe('domain lock', () => {
  it('blocks a single-hop redirect before the request is sent', async () => {
    const r = await run([{ goto: '/redirect-out' }]);
    expect(r.error?.code).toBe('DOMAIN_BLOCKED');
    expect(site.bHits).toEqual([]);
    expect(r.blockedRequests).toContain(site.b);
  });

  it('detects a multi-hop redirect chain (the outside request is sent, the call still fails)', async () => {
    const r = await run([{ goto: '/chain' }]);
    expect(r.error?.code).toBe('DOMAIN_BLOCKED');
    expect(site.bHits).toEqual(['/chain']); // documented limitation: detected after the fact
  });

  it('blocks outside subresources without failing the call', async () => {
    const r = await run([{ goto: '/img-out', expect: { visible: { role: 'heading', name: 'with image' } } }]);
    expect(r.ok).toBe(true);
    expect(site.bHits).toEqual([]);
    expect(r.blockedRequests).toEqual([site.b]);
  });
});

describe('auth and commit control', () => {
  it('AUTH_EXPIRED when redirected to the login page — reported instead of waiting for expectations to time out', async () => {
    const profile: AuthProfile = { name: 'p', origin: site.a, loginUrlPattern: '/login$' };
    const t0 = Date.now();
    const r = await run([{ goto: '/secret', expect: { visible: { role: 'heading', name: 'Dashboard' } } }], {}, { profile });
    expect(r.error).toMatchObject({ code: 'AUTH_EXPIRED', step: 1 });
    expect(Date.now() - t0).toBeLessThan(2500); // step timeout is 3s: we must not have waited for it
  });

  it('aborts before the commit step when the lease is lost, without acting', async () => {
    const r = await run(saveSteps({ response: { url_matches: '/save$' } }), {}, { onCommitting: () => false });
    expect(r.error?.code).toBe('INTERNAL');
    expect(r.committed).toBe(false);
    expect(site.posts).toEqual([]);
  });
});

describe('extraction', () => {
  it('normalizes, truncates by grapheme, flags truncation and caps list length', async () => {
    const r = await run([{ goto: '/list' }], {
      rows: {
        from: 'list',
        each: { css: "#the-list tr[id^='row-']" },
        max_items: 3,
        fields: {
          id: { from: 'attribute', name: 'id', capture: 'row-(\\d+)', type: 'integer' },
          title: { from: 'text', locator: { css: 'td.title' }, maxLength: 12 },
        },
      },
      missing: { from: 'text', locator: { role: 'note' }, maxLength: 5, optional: true },
    });
    expect(r.error).toBeUndefined();
    expect(r.data).toEqual({
      rows: [
        { id: 1, title: 'First post' },
        { id: 2, title: 'Hidden' },
        { id: 3, title: 'A very long ', title_truncated: true },
      ],
      rows_truncated: true,
      missing: null,
    });
  });

  it('LOCATOR_AMBIGUOUS when a scalar output locator matches several elements', async () => {
    const r = await run([{ goto: '/dup' }], { b: { from: 'text', locator: { role: 'button' }, maxLength: 9 } });
    expect(r.error?.code).toBe('LOCATOR_AMBIGUOUS');
  });
});
