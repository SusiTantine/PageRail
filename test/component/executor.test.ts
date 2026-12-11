import { mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Page } from 'playwright';
import { type ExecControl, type ExecResult, type ExecSession, Executor } from '../../src/executor/executor.js';
import type { AuthProfile } from '../../src/local/profiles.js';
import { type CompiledRail, compileRailObject } from '../../src/spec/compile.js';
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
  const rail = fixtureRail(steps, output);
  const params = { title: 'hello', ...opts.params };
  const ctl: ExecControl = {
    callId: 'test',
    deadline: Date.now() + 30_000,
    onCommitting: opts.onCommitting ?? (() => true),
  };
  return executor.run({ rail, params, ...(opts.profile ? { profile: opts.profile } : {}) }, ctl);
}

function fixtureRail(steps: unknown[], output: Record<string, unknown> = {}) {
  const commits = steps.some((s) => (s as { commit?: boolean }).commit);
  return compileRailObject(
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

  it('closes popups opened by the page', async () => {
    const r = await run([{ goto: '/popup' }, { click: { role: 'link', name: 'Open' } }]);
    expect(r.ok).toBe(true);
  });
});

describe('iframes, rich text and more locator forms', () => {
  const inFrame = (l: object) => ({ ...l, frame: { css: '#ed' } });
  it('acts inside an iframe', async () => {
    const r = await run([
      { goto: '/frame-host' },
      { fill: inFrame({ label: 'Frame field' }), value: '{{title}}' },
      { click: inFrame({ role: 'button', name: 'Copy' }), expect: { text: { locator: inFrame({ css: '#o' }), equals: 'hello' } } },
    ]);
    expect(r.error).toBeUndefined();
  });
  it('fills a contenteditable element (plain text)', async () => {
    const r = await run([
      { goto: '/rich' },
      { fill: { label: 'Body' }, value: '{{title}}' },
      { click: { role: 'button', name: 'Preview' }, expect: { text: { locator: { css: '#o' }, equals: 'hello' } } },
    ]);
    expect(r.error).toBeUndefined();
  });
  it.each([
    ['alt', { alt: 'Company logo' }, 'logo'],
    ['title', { title: 'Delete row' }, 'deleted'],
    ['has_text', { role: 'listitem', has_text: 'Beta' }, 'beta'],
    ['visible', { role: 'button', name: 'Export', visible: true }, 'export'],
  ])('locates by %s', async (_, loc, shown) => {
    const target = 'has_text' in loc ? { role: 'button', name: 'Open', within: loc } : loc;
    const r = await run([{ goto: '/forms' }, { click: target, expect: { text: { locator: { css: '#o' }, equals: shown } } }]);
    expect(r.error).toBeUndefined();
  });
  it('without has_text / visible the same locators are ambiguous', async () => {
    const r = await run([{ goto: '/forms' }, { click: { role: 'button', name: 'Open' } }]);
    expect(r.error?.code).toBe('LOCATOR_AMBIGUOUS');
    // css does not skip hidden elements: two "Export" buttons, one of them hidden
    const hidden = await run([{ goto: '/forms' }, { click: { css: 'button:text-is("Export")' } }]);
    expect(hidden.error?.code).toBe('LOCATOR_AMBIGUOUS');
  });
});

describe('uploads: only files from the upload directory', () => {
  const steps = (file: string) => [
    { goto: '/upload-form' },
    { upload: { label: 'Attachment' }, files: [file], commit: true },
    { click: { role: 'button', name: 'Send' }, commit: true, expect: { response: { method: 'POST', url_matches: '/uploaded$', status: 302 } } },
  ];
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'pagerail-uploads-'));
    writeFileSync(join(dir, 'report.txt'), 'quarterly numbers');
    mkdirSync(join(dir, 'sub'));
    process.env.PAGERAIL_UPLOAD_DIR = dir;
  });
  afterAll(() => {
    delete process.env.PAGERAIL_UPLOAD_DIR;
  });

  it('uploads a file named by a parameter', async () => {
    const r = await run(steps('{{title}}'), {}, { params: { title: 'report.txt' } });
    expect(r.error).toBeUndefined();
    expect(site.posts).toEqual(['upload:report.txt']);
  });
  it.each([['../secret.txt'], ['sub'], ['missing.txt'], [join('C:', 'Windows', 'win.ini')]])('refuses %s before touching the site', async (name) => {
    const r = await run(steps('{{title}}'), {}, { params: { title: name } });
    expect(r.error?.code).toBe('INVALID_PARAMS');
    expect(site.posts).toEqual([]);
  });
  it('refuses a symbolic link even if it points into the directory', async () => {
    try {
      symlinkSync(join(dir, 'report.txt'), join(dir, 'link.txt'));
    } catch {
      return; // creating symlinks needs extra rights on Windows
    }
    const r = await run(steps('link.txt'));
    expect(r.error?.code).toBe('INVALID_PARAMS');
  });
});

describe('dialogs: answered only as declared', () => {
  const out = (equals: string) => ({ text: { locator: { css: '#o' }, equals } });

  it('accepts or dismisses a confirm as the step declares', async () => {
    const click = { click: { role: 'button', name: 'Delete' } };
    const yes = await run([{ goto: '/confirm' }, { ...click, dialog: { type: 'confirm', action: 'accept', message_contains: 'Delete item' }, expect: out('true') }]);
    expect(yes.error).toBeUndefined();
    const no = await run([{ goto: '/confirm' }, { ...click, dialog: { type: 'confirm', action: 'dismiss' }, expect: out('false') }]);
    expect(no.error).toBeUndefined();
  });

  it('types the declared prompt text (templates allowed) and accepts an alert', async () => {
    const r = await run([
      { goto: '/prompt' },
      { click: { role: 'button', name: 'Ask' }, dialog: { type: 'prompt', action: 'accept', prompt_text: '{{title}}' }, expect: out('hello') },
      { goto: '/dialog' },
      { click: { role: 'button', name: 'Alert' }, dialog: { type: 'alert', action: 'accept' }, expect: out('after alert') },
    ]);
    expect(r.error).toBeUndefined();
  });

  it('DIALOG_UNEXPECTED, quickly and without answering, for an undeclared dialog', async () => {
    const t0 = Date.now();
    const r = await run([{ goto: '/confirm' }, { click: { role: 'button', name: 'Delete' }, expect: out('true') }]);
    expect(r.error).toMatchObject({ code: 'DIALOG_UNEXPECTED', step: 2 });
    expect(r.error?.detail).not.toContain('Delete item'); // never echo page text
    expect(Date.now() - t0).toBeLessThan(2500); // not a 3 s step timeout
  });

  it('DIALOG_UNEXPECTED when the type or message does not match, or a second dialog appears', async () => {
    const click = { click: { role: 'button', name: 'Delete' } };
    const wrongType = await run([{ goto: '/confirm' }, { ...click, dialog: { type: 'alert', action: 'accept' } }]);
    expect(wrongType.error).toMatchObject({ code: 'DIALOG_UNEXPECTED', step: 2 });
    const wrongText = await run([{ goto: '/confirm' }, { ...click, dialog: { type: 'confirm', action: 'accept', message_contains: 'Delete item 8' } }]);
    expect(wrongText.error).toMatchObject({ code: 'DIALOG_UNEXPECTED', step: 2 });
    const twice = await run([{ goto: '/twice' }, { click: { role: 'button', name: 'Twice' }, dialog: { type: 'alert', action: 'accept' }, expect: out('done') }]);
    expect(twice.error).toMatchObject({ code: 'DIALOG_UNEXPECTED', step: 2 });
  });

  it('ASSERTION_FAILED when a declared dialog never appears', async () => {
    const r = await run([{ goto: '/already' }, { click: { role: 'button', name: 'Noop' }, dialog: { type: 'confirm', action: 'accept' } }]);
    expect(r.error).toMatchObject({ code: 'ASSERTION_FAILED', step: 2 });
  });

  it('beforeunload: leaving with unsaved changes needs a declaration', async () => {
    const steps = (dialog?: object) => [
      { goto: '/leave' },
      { fill: { label: 'Draft' }, value: '{{title}}' },
      { click: { role: 'link', name: 'Away' }, ...(dialog ? { dialog } : {}), expect: { url_matches: '/form$' } },
    ];
    expect((await run(steps({ type: 'beforeunload', action: 'accept' }))).error).toBeUndefined();
    expect((await run(steps())).error).toMatchObject({ code: 'DIALOG_UNEXPECTED', step: 3 });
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

describe('added steps (R21): write requests are blocked', () => {
  const added = (click: object, extra: object = {}) => ({ click, added: true, description: 'added by the agent', ...extra });

  it('runs an added step that only reads', async () => {
    const r = await run([
      { goto: '/xhr-write' },
      added({ role: 'button', name: 'Show' }, { expect: { text: { locator: { css: '#o' }, equals: 'shown' } } }),
    ]);
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
  });

  it('blocks a form submission made by an added step before it is sent', async () => {
    const r = await run([{ goto: '/form' }, { fill: { label: 'Title' }, value: '{{title}}' }, added({ role: 'button', name: 'Save' })]);
    expect(r).toMatchObject({ ok: false, error: { code: 'WRITE_BLOCKED', step: 3 } });
    expect(site.posts).toEqual([]);
  });

  it('blocks a background write made by an added step, and reports it as the cause', async () => {
    const r = await run([
      { goto: '/xhr-write' },
      added({ role: 'button', name: 'Sync' }, { expect: { text: { locator: { css: '#o' }, equals: 'sent' } } }),
    ]);
    expect(r).toMatchObject({ ok: false, error: { code: 'WRITE_BLOCKED' } });
    expect(r.error?.detail).not.toContain('/save');
    expect(site.posts).toEqual([]);
  });

  it('lets the next recorded step write again', async () => {
    const r = await run([
      { goto: '/form' },
      added({ label: 'Title' }),
      { fill: { label: 'Title' }, value: '{{title}}' },
      { click: { role: 'button', name: 'Save' }, commit: true, expect: { url_matches: '/item\\?id=\\d+' } },
    ]);
    expect(r.error).toBeUndefined();
    expect(site.posts).toEqual(['hello']);
  });
});

describe('batch session: the items of a batch share one context', () => {
  type Seen = Array<{ page: Page; url: string }>;
  /** Run one item in the session, noting the page it started on and that page's URL at the start. */
  const item = (ex: Executor, session: ExecSession, rail: CompiledRail, seen: Seen, title = 'hello', callId = 'item') =>
    ex.run(
      { rail, params: { title } },
      {
        callId,
        deadline: Date.now() + 30_000,
        onCommitting: () => true,
        beforeSteps: async (page) => void seen.push({ page, url: page.url() }),
      },
      session,
    );
  /** `title` picks the page: "form" has a Save button, "login" does not. */
  const pick = () => fixtureRail([{ goto: '/{{title}}' }, { wait_for: { visible: { role: 'button', name: 'Save' } }, timeout: '1s' }]);

  it('runs every item on the same page, each starting from a blank page, and closes it at the end', async () => {
    const rail = fixtureRail(saveSteps({ url_matches: '/item\\?id=\\d+' }));
    const session = executor.openSession();
    const seen: Seen = [];
    try {
      // listeners are per item: none left behind to answer the next item's dialogs
      const listeners = () => {
        const page = seen[0]!.page as unknown as NodeJS.EventEmitter;
        return [page.listenerCount('dialog'), page.listenerCount('framenavigated')];
      };
      expect((await item(executor, session, rail, seen)).error).toBeUndefined();
      const afterFirst = listeners();
      for (let i = 0; i < 2; i++) expect((await item(executor, session, rail, seen)).error).toBeUndefined();
      expect(listeners()).toEqual(afterFirst);
    } finally {
      await session.close();
    }
    expect(new Set(seen.map((s) => s.page)).size).toBe(1);
    expect(seen.map((s) => s.url)).toEqual(['about:blank', 'about:blank', 'about:blank']);
    expect(site.posts).toEqual(['hello', 'hello', 'hello']);
    expect(seen[0]!.page.isClosed()).toBe(true);
  });

  it('closes the context when an item fails: the next item starts afresh', async () => {
    const rail = pick();
    const session = executor.openSession();
    const seen: Seen = [];
    try {
      expect((await item(executor, session, rail, seen, 'form')).ok).toBe(true);
      expect((await item(executor, session, rail, seen, 'login')).error?.code).toBe('ASSERTION_FAILED');
      expect(seen[0]!.page.isClosed()).toBe(true);
      expect((await item(executor, session, rail, seen, 'form')).ok).toBe(true);
    } finally {
      await session.close();
    }
    expect(seen[1]!.page).toBe(seen[0]!.page);
    expect(seen[2]!.page).not.toBe(seen[0]!.page);
  });

  it("reports each item's own blocked requests", async () => {
    const rail = fixtureRail([{ goto: '/{{title}}' }]);
    const session = executor.openSession();
    const seen: Seen = [];
    try {
      expect((await item(executor, session, rail, seen, 'img-out')).blockedRequests).toEqual([site.b]);
      const next = await item(executor, session, rail, seen, 'form');
      expect(next).toMatchObject({ ok: true, blockedRequests: [] });
    } finally {
      await session.close();
    }
    expect(seen[1]!.page).toBe(seen[0]!.page);
  });

  it('leaves a page that asks "leave this page?" as closing the context would', async () => {
    const rail = fixtureRail([{ goto: '/leave' }, { fill: { label: 'Draft' }, value: '{{title}}' }]);
    const session = executor.openSession();
    const seen: Seen = [];
    try {
      for (let i = 0; i < 2; i++) expect((await item(executor, session, rail, seen)).error).toBeUndefined();
    } finally {
      await session.close();
    }
    // identity only: a deep comparison of Playwright objects walks the whole connection graph and never ends
    expect(seen[1]!.page).toBe(seen[0]!.page);
    expect(seen[1]!.url).toBe('about:blank');
  });

  it('opens a fresh context for a different compiled rail (e.g. after a reload)', async () => {
    const session = executor.openSession();
    const seen: Seen = [];
    try {
      expect((await item(executor, session, pick(), seen, 'form')).ok).toBe(true);
      expect((await item(executor, session, pick(), seen, 'form')).ok).toBe(true);
    } finally {
      await session.close();
    }
    expect(seen[1]!.page).not.toBe(seen[0]!.page);
    expect(seen[0]!.page.isClosed()).toBe(true);
  });

  it("saves a trace for the failed item only, from that item's steps", async () => {
    const tracesDir = mkdtempSync(join(tmpdir(), 'pagerail-traces-'));
    const traced = new Executor({ trace: true, tracesDir });
    const rail = pick();
    const session = traced.openSession();
    const seen: Seen = [];
    try {
      expect((await item(traced, session, rail, seen, 'form', 'c1')).ok).toBe(true);
      const failed = await item(traced, session, rail, seen, 'login', 'c2');
      expect(failed.tracePath).toBe(join(tracesDir, 'c2.zip'));
      expect((await item(traced, session, rail, seen, 'form', 'c3')).ok).toBe(true);
    } finally {
      await session.close();
      await traced.close();
    }
    expect(readdirSync(tracesDir)).toEqual(['c2.zip']);
  });
});
