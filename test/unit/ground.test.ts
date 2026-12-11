import { describe, expect, it } from 'vitest';
import { type DraftMeta, checkGrounding, recordingFloor, riskFloor, riskOfAction, unify } from '../../src/recorder/ground.js';
import type { RecordedAction, Recording } from '../../src/recorder/record.js';
import { compileRailObject } from '../../src/spec/compile.js';
import type { Locator } from '../../src/spec/types.js';

const O = 'http://localhost:8080';
const META: DraftMeta = { name: 'wp_draft', risk: 'write', allowed_origins: [O], auth_profile: 'wp_admin' };
const cand = (locator: Locator, verified = true) => ({ locator, unique: true, verified });
const act = (kind: RecordedAction['kind'], extra: Partial<RecordedAction> = {}): RecordedAction => ({
  kind, at: 1000, candidates: [], responses: [], urls: [], statuses: [], dialogs: [], ...extra,
});
const TITLE = { role: 'textbox', name: 'Add title' };
const SAVE = { role: 'button', name: 'Save Draft' };

/** goto edit page → fill title → click Save Draft (sends a POST). */
const recording = (extra: RecordedAction[] = []): Recording => ({
  allowedOrigins: [O],
  actions: [
    act('goto', { url: `${O}/wp-admin/post.php?post=5&action=edit` }),
    act('fill', { candidates: [cand(TITLE)], value: 'Hello world' }),
    act('click', {
      candidates: [cand(SAVE)],
      responses: [{ method: 'POST', url: `${O}/wp-admin/post.php`, status: 302, navigation: true, at: 1000 }],
    }),
    ...extra,
  ],
  blockedOrigins: [], violation: null, popups: 0, finalUrl: `${O}/`, skipped: [],
});

const base = () => ({
  name: 'wp_draft',
  description: 'x',
  risk: 'write',
  allowed_origins: [O],
  auth_profile: 'wp_admin',
  params: {
    type: 'object',
    required: ['post_id', 'title'],
    properties: { post_id: { type: 'integer', minimum: 1, maximum: 1000000 }, title: { type: 'string', maxLength: 200 } },
  },
  steps: [
    { goto: '/wp-admin/post.php?post={{post_id}}&action=edit' },
    { fill: TITLE, value: '{{title}}' },
    { click: SAVE, commit: true, expect: { response: { method: 'POST', url_matches: '/wp-admin/post\\.php$', status: 302 } } },
  ] as unknown[],
});
const check = (doc: ReturnType<typeof base>, rec = recording(), meta = META) =>
  checkGrounding(compileRailObject(doc, { profiles: null }), rec, meta);
const errors = (r: ReturnType<typeof check>) => r.diagnostics.filter((d) => d.level === 'error').map((d) => `${d.rule} ${d.path}`);

describe('unify', () => {
  const params = { n: { type: 'integer' as const }, s: { type: 'string' as const } };
  it('solves templates against recorded strings, URL-decoding in url context', () => {
    expect(unify('/p?post={{n}}&q={{s}}', '/p?post=5&q=a%20b', 'url', {}, params)).toEqual({ n: 5, s: 'a b' });
    expect(unify('Edit “{{s}}”', 'Edit “Hello”', 'literal', {}, params)).toEqual({ s: 'Hello' });
  });
  it('uses known values and rejects conflicts or wrong types', () => {
    expect(unify('{{s}}!', 'Hi!', 'literal', { s: 'Hi' }, params)).toEqual({ s: 'Hi' });
    expect(unify('{{s}}!', 'Ho!', 'literal', { s: 'Hi' }, params)).toBeNull();
    expect(unify('/p?post={{n}}', '/p?post=abc', 'url', {}, params)).toBeNull();
    expect(unify('a{{s}}', 'b', 'literal', {}, params)).toBeNull();
  });
});

describe('checkGrounding', () => {
  it('accepts a rail that only does what was recorded, and reconstructs the parameter values', () => {
    const r = check(base());
    expect(errors(r)).toEqual([]);
    expect(r.mapping).toEqual([0, 1, 2]);
    expect(r.samples).toEqual({ post_id: 5, title: 'Hello world' });
  });

  it('D1: the author fixes name, origins and profile; risk may only go up', () => {
    expect(errors(check({ ...base(), allowed_origins: [O, 'https://evil.example'] }))).toContain('D1 /allowed_origins');
    expect(errors(check({ ...base(), risk: 'read', steps: base().steps.map((s) => ({ ...(s as object), commit: undefined })) }))).toContain('D1 /risk');
    expect(errors(check({ ...base(), risk: 'destructive' }))).toEqual([]);
  });

  it('D12: the recorded evidence and the duplicate window may be tightened, not loosened', () => {
    const withExpect = (expect: object) => {
      const doc = base();
      doc.steps[2] = { click: SAVE, commit: true, expect };
      return doc;
    };
    // as recorded: each action has the element the person used (the recorder's baseline needs it)
    const picked = recording();
    for (const a of picked.actions) if (a.candidates[0]) a.pick = { ...a.candidates[0] };
    // the recorder found the POST: dropping it for a weaker check is refused
    expect(errors(check(withExpect({ text: { locator: { css: '#message' }, contains: 'saved' } }), picked))).toContain('D12 /steps/2/expect');
    // a pattern any page of the site satisfies proves nothing
    expect(errors(check(withExpect({ response: { method: 'POST', url_matches: '.*', status: 302 } })))).toContain('D12 /steps/2/expect/response/url_matches');
    expect(errors(check(withExpect({ response: { method: 'POST', url_matches: '/wp-admin/post\\.php$', status: 302 }, url_matches: 'localhost' })))).toContain('D12 /steps/2/expect/url_matches');
    // stricter is fine
    expect(errors(check(withExpect({ response: { method: 'POST', url_matches: '/wp-admin/post\\.php$', status: 302 }, text: { locator: { css: '#message' }, contains: 'saved' } })))).toEqual([]);
    // the window that catches repeated calls: longer is fine, shorter is not
    expect(errors(check({ ...base(), idempotency: { window: '1m' } } as ReturnType<typeof base>))).toContain('D12 /idempotency/window');
    expect(errors(check({ ...base(), idempotency: { key: ['{{post_id}}'], window: '1h' } } as ReturnType<typeof base>))).toEqual([]);
  });

  it('D11: what the recording sent sets the lowest risk, whatever was given at record time', () => {
    // recorded with --risk read (e.g. run by an agent), but the click sent a POST
    const readMeta = { ...META, risk: 'read' as const };
    const readDoc = { ...base(), risk: 'read', steps: base().steps.map((s) => ({ ...(s as object), commit: undefined, expect: undefined })) };
    expect(errors(check(readDoc, recording(), readMeta))).toContain('D11 /risk');
    expect(errors(check(base(), recording(), readMeta))).toEqual([]);
    // a read rail that leaves the POST out does not inherit it
    const onlyRead = { ...readDoc, steps: readDoc.steps.slice(0, 2) };
    expect(errors(check(onlyRead, recording(), readMeta))).not.toContain('D11 /risk');
  });

  it('D11: a GET with an anti-CSRF token counts as a write, a delete-like one as destructive', () => {
    const get = (url: string) => act('click', { responses: [{ method: 'GET', url, status: 302, navigation: true, at: 1000 }] });
    expect(riskOfAction(get(`${O}/wp-admin/edit.php?post_type=post`))).toBeUndefined();
    expect(riskOfAction(get(`${O}/wp-admin/options.php?page=x&_wpnonce=abc`))?.risk).toBe('write');
    expect(riskOfAction(get(`${O}/wp-admin/post.php?post=5&action=trash&_wpnonce=abc`))?.risk).toBe('destructive');
    // a delete-like word alone in a plain GET (a page about deleting) is not evidence
    expect(riskOfAction(get(`${O}/help/delete-account`))).toBeUndefined();
    const del = act('click', { responses: [{ method: 'DELETE', url: `${O}/wp-json/wp/v2/posts/5`, status: 200, navigation: false, at: 1000 }] });
    expect(riskOfAction(del)?.risk).toBe('destructive');
    expect(riskOfAction(act('click', { responses: [{ method: 'POST', url: `${O}/api/deletePost`, status: 200, navigation: false, at: 1000 }] }))?.risk).toBe('destructive');
    // requests long after the action are not attributed to it
    expect(riskOfAction(act('click', { responses: [{ method: 'POST', url: `${O}/x`, status: 200, navigation: false, at: 999_999 }] }))).toBeUndefined();
    expect(riskOfAction(act('upload'))?.risk).toBe('write');
    const f = riskFloor([{ a: get(`${O}/wp-admin/post.php?post=5&action=trash&_wpnonce=abc`), i: 3 }]);
    expect(f.risk).toBe('destructive');
    expect(f.reasons[0]).toContain('第 4 个录制操作');
  });

  it('recordingFloor adds the marks and the risk set at recording, and only raises', () => {
    const rec = recording(); // Save Draft sends a POST: write
    expect(recordingFloor(rec).risk).toBe('write');
    expect(recordingFloor({ ...rec, marks: [{ risk: 'destructive', afterStep: 2 }] }).risk).toBe('destructive');
    const set = recordingFloor(rec, 'destructive');
    expect(set.risk).toBe('destructive');
    expect(set.reasons[0]).toBe('destructive：录制时指定');
    expect(recordingFloor(rec, 'read').risk).toBe('write'); // a lower setting never lowers the floor
  });

  it('D2: steps that were never recorded are rejected; assert and wait_for are free', () => {
    const doc = base();
    doc.steps.splice(2, 0, { click: { role: 'button', name: 'Delete all' } });
    expect(errors(check(doc))).toContain('D3 /steps/2'); // a click happened later, but not on this element
    const order = base();
    order.steps = [order.steps[0], order.steps[2], order.steps[1]];
    expect(errors(check(order)).some((e) => e.endsWith('/steps/2'))).toBe(true);
    const extra = base();
    extra.steps.splice(1, 0, { assert: { visible: TITLE } }, { reload: true });
    expect(errors(check(extra))).toEqual(['D2 /steps/2']);
    const hover = base();
    hover.steps.splice(1, 0, { hover: SAVE });
    const h = check(hover);
    expect(errors(h)).toEqual([]);
    expect(h.diagnostics.map((d) => d.rule)).toContain('D2');
  });

  it('D10: added steps skip the recording check, are listed as warnings, and do not move the cursor', () => {
    const doc = base();
    doc.steps.splice(1, 0, { click: { role: 'tab', name: 'Advanced' }, added: true, description: 'open the tab first' });
    const r = check(doc);
    expect(errors(r)).toEqual([]);
    expect(r.mapping).toEqual([0, null, 1, 2]);
    expect(r.diagnostics.filter((d) => d.rule === 'D10').map((d) => d.path)).toEqual(['/steps/1']);
    // the same step without the marker is an ungrounded step
    const plain = base();
    plain.steps.splice(1, 0, { click: { role: 'tab', name: 'Advanced' } });
    expect(errors(check(plain)).length).toBeGreaterThan(0);
  });

  it('D3: locators must be a recorded candidate; templates may stand for recorded values; exactness must match', () => {
    const loose = base();
    loose.steps[2] = { ...(loose.steps[2] as object), click: { ...SAVE, exact: false } };
    expect(errors(check(loose))).toContain('D3 /steps/2');
    const rec = recording();
    (rec.actions[2] as RecordedAction).candidates = [cand({ role: 'button', name: 'Save “Hello world”' })];
    const tpl = base();
    tpl.steps[2] = { ...(tpl.steps[2] as object), click: { role: 'button', name: 'Save “{{title}}”' } };
    expect(errors(check(tpl, rec))).toEqual([]);
  });

  it('D4: values must equal the recording once parameters are substituted', () => {
    const lit = base();
    lit.steps[1] = { fill: TITLE, value: 'DELETE EVERYTHING' };
    expect(errors(check(lit))).toContain('D4 /steps/1');
    const url = base();
    url.steps[0] = { goto: '/wp-admin/post.php?post={{post_id}}&action=trash' };
    expect(errors(check(url))).toContain('D4 /steps/0');
    const rec = recording();
    Object.assign(rec.actions[1] as RecordedAction, { sensitive: true, value: '' });
    expect(errors(check(base(), rec))).toContain('D4 /steps/1'); // password needs an x-sensitive parameter
    const pw = base();
    (pw.params.properties.title as Record<string, unknown>)['x-sensitive'] = true;
    expect(errors(check(pw, rec))).toEqual([]);
  });

  it('D5: a step whose recorded action sent a write request must be a commit step', () => {
    const doc = base();
    doc.steps.push({ assert: { url_matches: 'post' } });
    doc.steps[2] = { click: SAVE, commit: true, expect: { response: { method: 'POST', url_matches: '/x', status: 302 } } };
    expect(errors(check(doc))).toEqual([]);
    // make the fill the mutating one: then it must commit too
    const rec = recording();
    (rec.actions[1] as RecordedAction).responses = [{ method: 'POST', url: `${O}/wp-admin/admin-ajax.php`, status: 200, navigation: false, at: 1000 }];
    expect(errors(check(base(), rec))).toContain('D5 /steps/1/commit');
  });

  it('D6: the recorded values must satisfy the parameter constraints', () => {
    const doc = base();
    doc.params.properties.title = { type: 'string', maxLength: 5 };
    expect(errors(check(doc))).toContain('D6 /params/properties/title');
    const range = base();
    range.params.properties.post_id = { type: 'integer', minimum: 10, maximum: 20 };
    expect(errors(check(range))).toContain('D6 /params/properties/post_id');
  });

  it('D7 / D8: unknown output locators and recorded actions left out are warnings', () => {
    const rec = recording([act('extract', { candidates: [cand({ css: '#message' })] }), act('click', { candidates: [cand({ text: 'Preview' })] })]);
    const doc = { ...base(), output: { msg: { from: 'text', locator: { css: '#message' }, type: 'string', maxLength: 100 }, other: { from: 'text', locator: { css: '#nope' }, type: 'string', maxLength: 100 } } };
    const r = check(doc, rec);
    expect(errors(r)).toEqual([]);
    const warnings = r.diagnostics.filter((d) => d.level === 'warning').map((d) => `${d.rule} ${d.path}`);
    expect(warnings).toEqual(['D7 /output/other', 'D8 /steps']);
  });
});

describe('D9 dialogs', () => {
  const withDialog = (d: Partial<RecordedAction['dialogs'][number]> = {}) => {
    const rec = recording();
    (rec.actions[2] as RecordedAction).dialogs = [{ type: 'confirm', message: 'Save “Hello world” now?', action: 'accept', ...d }];
    return rec;
  };
  const declare = (dialog: object) => {
    const doc = base();
    doc.steps[2] = { ...(doc.steps[2] as object), dialog };
    return doc;
  };

  it('accepts the declaration that matches the author’s answer; message_contains may use parameters', () => {
    expect(errors(check(declare({ type: 'confirm', action: 'accept', message_contains: 'now?' }), withDialog()))).toEqual([]);
    expect(errors(check(declare({ type: 'confirm', action: 'accept', message_contains: 'Save “{{title}}”' }), withDialog()))).toEqual([]);
  });

  it('rejects a flipped answer, a wrong type or text, a missing or an invented declaration', () => {
    expect(errors(check(declare({ type: 'confirm', action: 'dismiss' }), withDialog()))).toEqual(['D9 /steps/2/dialog/action']);
    expect(errors(check(declare({ type: 'alert', action: 'accept' }), withDialog()))).toEqual(['D9 /steps/2/dialog/type']);
    expect(errors(check(declare({ type: 'confirm', action: 'accept', message_contains: 'Delete everything' }), withDialog()))).toEqual(['D9 /steps/2/dialog/message_contains']);
    expect(errors(check(base(), withDialog()))).toEqual(['D9 /steps/2']);
    expect(errors(check(declare({ type: 'confirm', action: 'accept' })))).toEqual(['D9 /steps/2/dialog']);
  });

  it('prompt text must equal what the author typed; an unanswered dialog only warns about the action', () => {
    const prompt = withDialog({ type: 'prompt', promptText: 'Hello world' });
    expect(errors(check(declare({ type: 'prompt', action: 'accept', prompt_text: '{{title}}' }), prompt))).toEqual([]);
    expect(errors(check(declare({ type: 'prompt', action: 'accept', prompt_text: 'other' }), prompt))).toEqual(['D9 /steps/2/dialog/prompt_text']);
    const open = withDialog({ action: undefined });
    const r = check(declare({ type: 'confirm', action: 'accept' }), open);
    expect(errors(r)).toEqual([]);
    expect(r.diagnostics.some((d) => d.rule === 'D9' && d.level === 'warning')).toBe(true);
  });
});
