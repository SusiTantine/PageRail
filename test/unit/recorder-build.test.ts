import { describe, expect, it } from 'vitest';
import { buildRail, statusPhrase, toSnake, urlPattern } from '../../src/recorder/build.js';
import { parseEvent, parsePwAction } from '../../src/recorder/events.js';
import type { RecordedAction, Recording } from '../../src/recorder/types.js';
import { frameFromPath, fromPlaywrightLocator, tighten } from '../../src/recorder/pw-locator.js';
import { toYaml } from '../../src/recorder/to-yaml.js';
import { compileRailObject, compileRailSource } from '../../src/spec/compile.js';
import { checkRegex } from '../../src/spec/regex.js';
import type { Locator } from '../../src/spec/types.js';

const O = 'http://localhost:8080';
const pick = (locator: Locator, verified = true, unique = true) => ({ locator, verified, unique });
const act = (kind: RecordedAction['kind'], extra: Partial<RecordedAction> = {}): RecordedAction => ({
  kind, at: 1000, candidates: [], responses: [], urls: [], statuses: [], dialogs: [], ...extra,
});
const recording = (actions: RecordedAction[], extra: Partial<Recording> = {}): Recording => ({
  allowedOrigins: [O], actions, blockedOrigins: [], violation: null, popups: 0, finalUrl: `${O}/`, skipped: [], ...extra,
});
const post = (url: string, at = 1000) => ({ method: 'POST', url, status: 200, navigation: false, at });
const fill = (label: string, value: string, extra: Partial<RecordedAction> = {}) =>
  act('fill', { pick: pick({ label }), value, hint: label, ...extra });

describe('urlPattern', () => {
  it.each([
    [`${O}/wp-admin/post.php`, [], '/wp-admin/post\\.php$'],
    [`${O}/wp-admin/post.php?post=42&action=edit`, [], '/wp-admin/post\\.php\\?post=\\d+&action=edit'],
    [`${O}/wp-admin/post.php?post=42&action=trash&_wpnonce=a1b2c3`, [], '/wp-admin/post\\.php\\?post=\\d+&action=trash&_wpnonce=[^&]*'],
    [`${O}/wp-admin/edit.php?s=hello`, [], '/wp-admin/edit\\.php\\?s=hello'],
    [`${O}/wp-admin/edit.php?s=hello`, ['hello'], '/wp-admin/edit\\.php\\?s=[^&]*'],
    [`${O}/items/123/edit`, [], '/items/\\d+/edit$'],
    [`${O}/a+b(c)`, [], '/a\\+b\\(c\\)$'],
  ])('%s → %s', (url, typed, want) => {
    const p = urlPattern(url, typed);
    expect(p).toBe(want);
    expect(checkRegex(p)).toBeNull(); // R12
    expect(new RegExp(p, 'u').test(url)).toBe(true);
  });
});

describe('statusPhrase', () => {
  it.each([
    ['Post draft updated. Preview post Dismiss this notice.', 'Post draft updated.'],
    ['1 post moved to the Trash. Undo', 'post moved to the Trash.'],
    ['Saved item 42', 'Saved item'],
    ['已保存。查看', '已保存。'],
  ])('%s → %s', (text, want) => expect(statusPhrase(text)).toBe(want));

  it('gives up on numbers only, very short phrases and phrases with typed values', () => {
    expect(statusPhrase('42')).toBeUndefined();
    expect(statusPhrase('OK')).toBeUndefined();
    expect(statusPhrase('Draft "hello world" saved.', ['hello world'])).toBeUndefined();
  });
});

describe('toSnake', () => {
  it.each([
    ['Add title', 'add_title'],
    ['postTitle', 'post_title'],
    ['Search Posts:', 'search_posts'],
    ['post_title', 'post_title'],
  ])('%s → %s', (hint, want) => expect(toSnake(hint)).toBe(want));
  it('returns undefined when nothing ASCII remains', () => expect(toSnake('标题')).toBeUndefined());
});

describe('parseEvent (the page can call the binding with anything)', () => {
  const ev = (cands: unknown[], t = 'extract') => parseEvent({ t, seq: 1, cands });
  it('keeps well-formed locators, including within', () => {
    const loc = { role: 'button', name: 'Edit', within: { css: '#row-2' } };
    expect(ev([{ loc, unique: true }])?.cands).toEqual([{ loc, unique: true }]);
  });
  it('drops malformed candidates', () => {
    const bad = [
      { loc: { role: 'button', css: 'x' } }, // two primary keys
      { loc: { label: 'x', name: 'y' } }, // name without role
      { loc: { text: '{{title}}' } }, // would be read as a template
      { loc: { css: 'a', within: { css: 'b', within: { css: 'c' } } } }, // nested too deep
      { loc: { text: 42 } },
      null,
    ];
    expect(ev(bad)?.cands).toEqual([]);
  });
  it('rejects unknown event types and malformed envelopes', () => {
    expect(ev([], 'eval')).toBeUndefined();
    // steps come only from Playwright's recorder: the page cannot inject a click or fill through the binding
    for (const t of ['click', 'fill', 'goto', 'press']) expect(ev([], t)).toBeUndefined();
    expect(parseEvent({ t: 'click', seq: 'x', cands: [] })).toBeUndefined();
    expect(parseEvent(null)).toBeUndefined();
  });
});

describe('buildRail', () => {
  it('does not change the recording it is given (a focusing click merged into the fill, repeated fills)', () => {
    const rec = recording([
      act('goto', { url: `${O}/form` }),
      act('click', { pick: pick({ label: 'Title' }), urls: [`${O}/form#t`] }),
      fill('Title', 'a', { responses: [post(`${O}/autosave`)] }),
      fill('Title', 'ab', { statuses: [{ pick: pick({ css: '#m' }), text: 'Saved' }] }),
      act('click', { pick: pick({ role: 'button', name: 'Save' }), responses: [post(`${O}/save`)] }),
    ]);
    const before = JSON.stringify(rec);
    const first = JSON.stringify(buildRail(rec, { name: 'x_form', risk: 'write' }).doc);
    expect(JSON.stringify(rec)).toBe(before);
    expect(JSON.stringify(buildRail(rec, { name: 'x_form', risk: 'write' }).doc)).toBe(first);
  });

  it('destructive GET link: falls back to the last step as commit, with evidence from the navigation', () => {
    const rec = recording(
      [
        act('goto', { url: `${O}/wp-admin/post.php?post=5&action=edit`, urls: [`${O}/wp-admin/post.php?post=5&action=edit`] }),
        act('click', {
          pick: pick({ role: 'link', name: 'Move to Trash' }),
          responses: [{ method: 'GET', url: `${O}/wp-admin/post.php?post=5&action=trash&_wpnonce=ab12cd`, status: 302, navigation: true, at: 1000 }],
          urls: [`${O}/wp-admin/edit.php?post_type=post&trashed=1&ids=5`, `${O}/wp-admin/edit.php?post_type=post`],
          statuses: [{ pick: pick({ css: '#message' }), text: '1 post moved to the Trash. Undo' }],
        }),
      ],
      { finalUrl: `${O}/wp-admin/edit.php?post_type=post` },
    );
    const b = buildRail(rec, { name: 'wp_trash', risk: 'destructive', authProfile: 'wp_admin' });
    expect(b.doc.steps[1]).toEqual({
      click: { role: 'link', name: 'Move to Trash' },
      commit: true,
      expect: {
        response: { method: 'GET', url_matches: '/wp-admin/post\\.php\\?post=\\d+&action=trash&_wpnonce=[^&]*', status: 302 },
        url_matches: '/wp-admin/edit\\.php\\?post_type=post&trashed=\\d+&ids=\\d+',
        text: { locator: { css: '#message' }, contains: 'post moved to the Trash.' },
      },
    });
    expect(b.doc.output).toBeUndefined(); // the final URL has no numeric id left
    expect(b.doc.auth_profile).toBe('wp_admin');
    expect(b.stepNotes[1]?.join()).toContain('没有观察到写请求');
    expect(b.notes.join()).toContain('没有参数');
    expect(() => compileRailObject(b.doc, { profiles: null })).not.toThrow();
  });

  it('marks only steps that sent a write request shortly after the action (background polling is ignored)', () => {
    const rec = recording([
      act('goto', { url: `${O}/form`, responses: [post(`${O}/heartbeat`, 1000 + 5000)] }),
      fill('Title', 'hi'),
      act('click', { pick: pick({ role: 'button', name: 'Save' }), responses: [post(`${O}/api/save`)] }),
    ]);
    const b = buildRail(rec, { name: 'save_it', risk: 'write' });
    expect(b.doc.steps.map((s) => s.commit ?? false)).toEqual([false, false, true]);
    // an xhr POST is evidence too; no navigation happened, so no url_matches
    expect(b.doc.steps[2]?.expect).toEqual({ response: { method: 'POST', url_matches: '/api/save$', status: 200 } });
  });

  it('prefers the form submission over an xhr sent at the same moment (e.g. an autosave on blur)', () => {
    const rec = recording([
      act('goto', { url: `${O}/edit` }),
      act('click', {
        pick: pick({ role: 'button', name: 'Save' }),
        responses: [post(`${O}/ajax`), { method: 'POST', url: `${O}/save`, status: 302, navigation: true, at: 1000 }],
      }),
    ]);
    expect(buildRail(rec, { name: 'save_it', risk: 'write' }).doc.steps[1]?.expect?.response?.url_matches).toBe('/save$');
  });

  it('read rail: never commits, but reports write requests', () => {
    const rec = recording([act('goto', { url: `${O}/x` }), act('click', { pick: pick({ text: 'Go' }), responses: [post(`${O}/track`)] })]);
    const b = buildRail(rec, { name: 'look_up', risk: 'read' });
    expect(b.doc.steps.some((s) => s.commit)).toBe(false);
    expect(b.stepNotes[1]?.join()).toContain('POST /track');
    expect(b.notes.join()).toContain('没有定义 output');
  });

  it('parameters: collapse repeated fills, clear empty ones, unique names, multiline, literal mode', () => {
    const actions = [
      act('goto', { url: `${O}/f` }),
      fill('Title', 'a'),
      fill('Title', 'ab'),
      fill('Body', 'line1\nline2', { multiline: true }),
      fill('Title', '', { pick: pick({ css: '#t2' }) }),
      fill('Title', 'second', { pick: pick({ css: '#t3' }) }),
      fill('标题', 'x', { pick: pick({ label: '标题' }) }),
    ];
    const b = buildRail(recording(actions), { name: 'many_fields', risk: 'read' });
    expect(b.doc.steps.slice(1)).toEqual([
      { fill: { label: 'Title' }, value: '{{title}}' },
      { fill: { label: 'Body' }, value: '{{body}}' },
      { clear: { css: '#t2' } },
      { fill: { css: '#t3' }, value: '{{title_2}}' },
      { fill: { label: '标题' }, value: '{{value}}' },
    ]);
    expect(b.doc.params.required).toEqual(['title', 'body', 'title_2', 'value']);
    expect(b.doc.params.properties.body).toEqual({ type: 'string', minLength: 1, maxLength: 5000, 'x-multiline': true });

    const lit = buildRail(recording([act('goto', { url: `${O}/f` }), fill('A', 'fixed'), fill('B', 'x {{y}}')]), { name: 'lit_rail', risk: 'read', literal: true });
    expect(lit.doc.steps.slice(1)).toEqual([
      { fill: { label: 'A' }, value: 'fixed' },
      { fill: { label: 'B' }, value: '{{b}}' }, // a literal "{{" is not allowed in rails
    ]);
  });

  it('flags locators that could not be verified or are not unique, and names output fields', () => {
    const rec = recording([
      act('goto', { url: `${O}/x` }),
      act('click', { pick: pick({ text: 'A' }, false, true) }),
      act('click', { pick: pick({ css: 'button' }, false, false) }),
      act('extract', { pick: pick({ css: '#total' }), hint: 'total' }),
      act('extract', { pick: pick({ css: 'p.x' }, false, false), hint: '' }),
    ]);
    const b = buildRail(rec, { name: 'flags_rail', risk: 'read' });
    expect(b.stepNotes[1]?.join()).toContain('没能用 Playwright 复核');
    expect(b.stepNotes[2]?.join()).toContain('LOCATOR_AMBIGUOUS');
    expect(Object.keys(b.doc.output ?? {})).toEqual(['total', 'field_1']);
    expect(b.notes.join()).toContain('输出字段 field_1');
  });

  it('write rails get integer outputs from numeric query parameters of the final URL', () => {
    const rec = recording(
      [act('goto', { url: `${O}/new` }), act('click', { pick: pick({ role: 'button', name: 'Save' }), responses: [post(`${O}/save`)] })],
      { finalUrl: `${O}/wp-admin/post.php?post=42&action=edit&ids=7` },
    );
    expect(buildRail(rec, { name: 'save_it', risk: 'write' }).doc.output).toEqual({
      post_id: { from: 'url', capture: '[?&]post=(\\d+)', type: 'integer' },
      ids: { from: 'url', capture: '[?&]ids=(\\d+)', type: 'integer' },
    });
  });
});

describe('toYaml', () => {
  it('writes notes as comments and round-trips through the compiler', () => {
    const rec = recording(
      [
        act('goto', { url: `${O}/form` }),
        fill('Title', 'hi'),
        act('click', { pick: pick({ role: 'button', name: 'Save' }, false), responses: [post(`${O}/save`)] }),
      ],
      { blockedOrigins: ['https://cdn.example'] },
    );
    const b = buildRail(rec, { name: 'yaml_rail', risk: 'write' });
    const yaml = toYaml(b, ['header']);
    expect(yaml.startsWith('# header\n# TODO: 域名锁拦截了')).toBe(true);
    expect(yaml).toMatch(/ {2}# TODO: 定位器只经过页面内的近似检查[^\n]*\n( {2}# [^\n]*\n)* {2}- click: \{ role: button, name: Save \}/);
    expect(yaml).toContain('  properties:\n    title: { type: string, minLength: 1, maxLength: 200 }');
    const rail = compileRailSource(yaml, { file: 'yaml_rail.rail.yaml', profiles: null });
    expect(rail.doc).toEqual(b.doc);
  });
});

describe('fromPlaywrightLocator (Playwright recorder "jsonl" locators)', () => {
  const role = (body: string, name?: string, exact = false) => ({ kind: 'role', body, options: { attrs: [], exact, ...(name ? { name } : {}) } });
  it.each([
    ['role + name (loose)', role('button', 'Save'), { role: 'button', name: 'Save', exact: false }, true],
    ['role + name (exact)', role('button', 'Save', true), { role: 'button', name: 'Save' }, false],
    ['role without name', { kind: 'role', body: 'status', options: { attrs: [] } }, { role: 'status' }, false],
    ['label', { kind: 'label', body: 'Sort', options: { exact: false } }, { label: 'Sort', exact: false }, true],
    ['test id', { kind: 'test-id', body: 'submit' }, { testid: 'submit' }, false],
    ['css', { kind: 'default', body: '#row-2' }, { css: '#row-2' }, false],
    ['chain → within', { kind: 'default', body: '#row-2', next: role('button', 'Edit') }, { role: 'button', name: 'Edit', exact: false, within: { css: '#row-2' } }, true],
    ['alt', { kind: 'alt', body: 'Logo', options: { exact: true } }, { alt: 'Logo' }, false],
    ['title', { kind: 'title', body: 'Delete row', options: { exact: false } }, { title: 'Delete row', exact: false }, true],
    ['has-text filter', { kind: 'role', body: 'listitem', options: { attrs: [] }, next: { kind: 'has-text', body: 'Beta' } }, { role: 'listitem', has_text: 'Beta' }, false],
    ['visible filter', { kind: 'default', body: 'button', next: { kind: 'visible', body: 'true' } }, { css: 'button', visible: true }, false],
    ['frame-locator', { kind: 'frame-locator', body: '#ed', next: role('button', 'Copy') }, { role: 'button', name: 'Copy', exact: false, frame: { css: '#ed' } }, true],
    ['contentFrame', { kind: 'default', body: 'iframe.a', next: { kind: 'frame', body: '', next: { kind: 'test-id', body: 'x' } } }, { testid: 'x', frame: { css: 'iframe.a' } }, false],
    ['nested iframes and within', { kind: 'frame-locator', body: '#outer', next: { kind: 'frame-locator', body: '#inner', next: { kind: 'default', body: '#row', next: role('button', 'Go') } } },
      { role: 'button', name: 'Go', exact: false, within: { css: '#row', frame: { css: '#inner', frame: { css: '#outer' } } } }, true],
  ])('%s', (_, pw, locator, loose) => expect(fromPlaywrightLocator(pw)).toEqual({ locator, loose }));

  it.each([
    ['nth', { kind: 'default', body: 'button', next: { kind: 'nth', body: '1' } }],
    ['role attributes', { kind: 'role', body: 'heading', options: { attrs: [{ name: 'level', value: 2 }] } }],
    ['xpath', { kind: 'default', body: '//div' }],
    ['frame', { kind: 'frame-locator', body: 'iframe' }],
    ['has-not-text', { kind: 'default', body: 'li', next: { kind: 'has-not-text', body: 'x' } }],
    ['visible: false', { kind: 'default', body: 'li', next: { kind: 'visible', body: 'false' } }],
    ['a locator that stops at an iframe', { kind: 'frame-locator', body: '#ed' }],
    ['regex name', { kind: 'role', body: 'button', options: { attrs: [], name: { source: 'x' } } }],
    ['template-like text', { kind: 'text', body: '{{title}}', options: {} }],
  ])('reports %s instead of approximating it', (_, pw) => expect(fromPlaywrightLocator(pw)).toHaveProperty('problem'));

  it('frameFromPath: the iframe chain of an action, outermost first', () => {
    expect(frameFromPath(['#outer', 'iframe[name="ed"]'])).toEqual({ css: 'iframe[name="ed"]', frame: { css: '#outer' } });
    expect(frameFromPath([])).toBeUndefined();
    expect(typeof frameFromPath(['internal:role=x'])).toBe('string');
    // a recorded action inside the iframe gets it as `frame`
    expect(fromPlaywrightLocator(role('button', 'Copy', true), { css: '#ed' })).toEqual({ locator: { role: 'button', name: 'Copy', frame: { css: '#ed' } }, loose: false });
  });

  it('tighten removes exact: false at every level', () => {
    expect(tighten({ role: 'button', name: 'Edit', exact: false, within: { label: 'Row', exact: false } })).toEqual({
      role: 'button', name: 'Edit', within: { label: 'Row' },
    });
  });

  it('parsePwAction accepts the recorder JSON and nothing else', () => {
    expect(parsePwAction('{"name":"click","selector":"x"}')).toEqual({ name: 'click', selector: 'x' });
    expect(parsePwAction('not json')).toBeUndefined();
    expect(parsePwAction('{"selector":"x"}')).toBeUndefined();
    expect(parsePwAction(42)).toBeUndefined();
  });
});

describe('buildRail with Playwright-recorded actions', () => {
  it('folds a focusing click into the fill / select that follows it', () => {
    const tb = { role: 'textbox', name: 'Title' };
    const rec = recording([
      act('goto', { url: `${O}/f` }),
      act('click', { pick: pick(tb) }),
      fill('Title', 'x', { pick: pick(tb) }),
      act('click', { pick: pick({ label: 'Sort' }) }),
      act('select', { pick: pick({ label: 'Sort' }), option: 'Oldest' }),
      act('dblclick', { pick: pick({ text: 'Row' }) }),
      act('press', { pick: pick(tb), key: 'Tab' }),
    ], { skipped: ['iframe 中的 click 操作（rail 不支持 iframe）'] });
    const b = buildRail(rec, { name: 'fold_rail', risk: 'read' });
    expect(b.doc.steps.slice(1)).toEqual([
      { fill: tb, value: '{{title}}' },
      { select: { label: 'Sort' }, option: 'Oldest' },
      { dblclick: { text: 'Row' } },
      { press: tb, key: 'Tab' },
    ]);
    expect(b.notes.join()).toContain('iframe');
  });
});

describe('buildRail: dialogs', () => {
  const click = (dialogs: RecordedAction['dialogs']) =>
    recording([act('goto', { url: `${O}/x` }), act('click', { pick: pick({ role: 'button', name: 'Delete' }), dialogs })]);

  it('declares the dialog the author answered, with a stable piece of its message', () => {
    const b = buildRail(click([{ type: 'confirm', message: 'Delete item 7? This cannot be undone.', action: 'dismiss' }]), { name: 'dlg_rail', risk: 'read' });
    expect(b.doc.steps[1]?.dialog).toEqual({ type: 'confirm', action: 'dismiss', message_contains: 'Delete item' });
  });
  it('beforeunload and prompt get a note; unanswered and repeated dialogs are reported', () => {
    const leave = buildRail(click([{ type: 'beforeunload', message: '', action: 'accept' }]), { name: 'dlg_rail', risk: 'read' });
    expect(leave.doc.steps[1]?.dialog).toEqual({ type: 'beforeunload', action: 'accept' });
    expect(leave.stepNotes[1]?.join()).toContain('未保存的修改');
    const prompt = buildRail(click([{ type: 'prompt', message: 'Name?', action: 'accept', promptText: 'Ann' }]), { name: 'dlg_rail', risk: 'read' });
    expect(prompt.doc.steps[1]?.dialog).toEqual({ type: 'prompt', action: 'accept', message_contains: 'Name?', prompt_text: 'Ann' });
    const open = buildRail(click([{ type: 'alert', message: 'Saved!' }]), { name: 'dlg_rail', risk: 'read' });
    expect(open.doc.steps[1]?.dialog).toBeUndefined();
    expect(open.stepNotes[1]?.join()).toContain('还没有被回答');
    const two = buildRail(click([{ type: 'alert', message: 'one', action: 'accept' }, { type: 'alert', message: 'two', action: 'accept' }]), { name: 'dlg_rail', risk: 'read' });
    expect(two.stepNotes[1]?.join()).toContain('每步只能声明一个');
  });
});
