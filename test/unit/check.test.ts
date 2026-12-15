import { describe, expect, it } from 'vitest';
import type { Diagnostic } from '../../src/spec/check.js';
import { type CompileOptions, RailCompileError, compileRailObject } from '../../src/spec/compile.js';

/** A valid write rail with no warnings; each test mutates one aspect of it. */
function base(): any {
  return {
    name: 'demo_create',
    description: 'create a thing',
    risk: 'write',
    allowed_origins: ['http://localhost:8080'],
    params: {
      type: 'object',
      required: ['title'],
      properties: { title: { type: 'string', minLength: 1, maxLength: 50 } },
    },
    idempotency: { key: ['{{title}}'], window: '10m' },
    steps: [
      { goto: '/new', expect: { visible: { label: 'Title' } } },
      { fill: { label: 'Title' }, value: '{{title}}' },
      {
        click: { role: 'button', name: 'Save' },
        commit: true,
        expect: { response: { method: 'POST', url_matches: '/save$', status: 302 } },
      },
    ],
    output: { id: { from: 'url', capture: 'id=(\\d+)', type: 'integer' } },
  };
}

function diagnostics(mutate: (r: any) => void, opts: CompileOptions = {}): Diagnostic[] {
  const r = base();
  mutate(r);
  try {
    return compileRailObject(r, opts).warnings;
  } catch (e) {
    if (e instanceof RailCompileError) return e.diagnostics;
    throw e;
  }
}
const errors = (ds: Diagnostic[]) => ds.filter((d) => d.level === 'error').map((d) => d.rule);
const warnings = (ds: Diagnostic[]) => ds.filter((d) => d.level === 'warning').map((d) => d.rule);

describe('baseline', () => {
  it('compiles with no diagnostics', () => {
    expect(diagnostics(() => {})).toEqual([]);
  });
});

describe('meta-schema (SCHEMA)', () => {
  it.each<[string, (r: any) => void]>([
    ['two action keys in one step', (r) => { r.steps[1].click = { role: 'button' }; }],
    ['locator with two primary keys', (r) => { r.steps[1].fill = { label: 'Title', css: '#t' }; }],
    ['name without role', (r) => { r.steps[1].fill = { label: 'Title', name: 'x' }; }],
    ['fill without value', (r) => { delete r.steps[1].value; }],
    ['value on a click step', (r) => { r.steps[2].value = 'x'; }],
    ['unknown top-level key', (r) => { r.extra = 1; }],
    ['array param type', (r) => { r.params.properties.tags = { type: 'array' }; }],
    ['minimum on a string param', (r) => { r.params.properties.title.minimum = 1; }],
    ['nested list output', (r) => {
      r.output.rows = { from: 'list', each: { css: 'tr' }, max_items: 5, fields: { sub: { from: 'list', each: { css: 'td' }, max_items: 1, fields: {} } } };
    }],
    ['max_items over 100', (r) => { r.output.rows = { from: 'list', each: { role: 'row' }, max_items: 101, fields: { t: { from: 'text', maxLength: 5 } } }; }],
  ])('rejects %s', (_, m) => {
    expect(errors(diagnostics(m))).toContain('SCHEMA');
  });
});

describe('R1 file name', () => {
  it('must match the rail name', () => {
    expect(errors(diagnostics(() => {}, { file: 'rails/other.rail.yaml' }))).toContain('R1');
    expect(errors(diagnostics(() => {}, { file: 'rails/demo_create.rail.yaml' }))).toEqual([]);
  });
});

describe('R2 params', () => {
  it.each<[string, (r: any) => void]>([
    ['leading underscore', (r) => { r.params.properties._x = { type: 'boolean' }; }],
    ['camelCase', (r) => { r.params.properties.myTitle = { type: 'boolean' }; }],
    ['required references unknown param', (r) => { r.params.required.push('ghost'); }],
  ])('%s', (_, m) => {
    expect(errors(diagnostics(m))).toContain('R2');
  });
});

describe('R3 bounds', () => {
  it.each<[string, (r: any) => void]>([
    ['string without maxLength', (r) => { delete r.params.properties.title.maxLength; }],
    ['integer without maximum', (r) => { r.params.properties.n = { type: 'integer', minimum: 0 }; }],
    ['integer maximum beyond 2^53-1', (r) => { r.params.properties.n = { type: 'integer', minimum: 0, maximum: 2 ** 53 }; }],
    ['minimum > maximum', (r) => { r.params.properties.n = { type: 'integer', minimum: 5, maximum: 1 }; }],
    ['default violating its own schema', (r) => { r.params.properties.lang = { type: 'string', maxLength: 2, default: 'english' }; }],
  ])('%s', (_, m) => {
    expect(errors(diagnostics(m))).toContain('R3');
  });
});

describe('R4 / R17 templates', () => {
  it.each<[string, (r: any) => void]>([
    ['undeclared reference', (r) => { r.steps[1].value = '{{ghost}}'; }],
    ['optional param without default', (r) => {
      r.params.properties.sub = { type: 'string', maxLength: 5 };
      r.steps[1].value = '{{sub}}';
    }],
    ['template inside a regex', (r) => { r.steps[2].expect.response.url_matches = '/save/{{title}}'; }],
    ['string param inside css', (r) => { r.steps[1].fill = { css: '#{{title}}' }; }],
    ['negative-capable integer inside css', (r) => {
      r.params.properties.n = { type: 'integer', minimum: -1, maximum: 9 };
      r.params.required.push('n');
      r.steps[1].fill = { css: '#row-{{n}}' };
    }],
    ['malformed template', (r) => { r.steps[1].value = '{{ title }}'; }],
  ])('%s', (_, m) => {
    expect(errors(diagnostics(m))).toContain('R4');
  });

  it('allows an optional param with a default', () => {
    const ds = diagnostics((r) => {
      r.params.properties.sub = { type: 'string', maxLength: 5, default: 'x' };
      r.steps[1].value = '{{title}} {{sub}}';
    });
    expect(errors(ds)).toEqual([]);
  });

  it('allows a non-negative integer inside css (with R9 warning)', () => {
    const ds = diagnostics((r) => {
      r.params.properties.n = { type: 'integer', minimum: 0, maximum: 9 };
      r.params.required.push('n');
      r.steps[1].fill = { css: '#row-{{n}}' };
    });
    expect(errors(ds)).toEqual([]);
    expect(warnings(ds)).toContain('R9');
  });

  it('warns about unused params', () => {
    const ds = diagnostics((r) => { r.params.properties.unused = { type: 'boolean' }; });
    expect(warnings(ds)).toContain('R4');
  });

  it('R17: number params cannot be templated', () => {
    const ds = diagnostics((r) => {
      r.params.properties.price = { type: 'number', minimum: 0, maximum: 10 };
      r.params.required.push('price');
      r.steps[1].value = '{{price}}';
    });
    expect(errors(ds)).toContain('R17');
  });
});

describe('R5 origins and goto', () => {
  it.each<[string, (r: any) => void]>([
    ['origin with trailing slash', (r) => { r.allowed_origins = ['http://localhost:8080/']; }],
    ['non-http origin', (r) => { r.allowed_origins = ['ftp://localhost']; }],
    ['absolute goto outside the allowlist', (r) => { r.steps[0].goto = 'http://evil.test/new'; }],
    ['template in goto host', (r) => { r.steps[0].goto = 'http://{{title}}.test/new'; }],
    ['relative goto without leading slash', (r) => { r.steps[0].goto = 'new'; }],
    ['protocol-relative goto', (r) => { r.steps[0].goto = '//evil.test/new'; }],
  ])('%s', (_, m) => {
    expect(errors(diagnostics(m))).toContain('R5');
  });

  it('allows an absolute goto inside the allowlist', () => {
    expect(errors(diagnostics((r) => { r.steps[0].goto = 'http://localhost:8080/new?t={{title}}'; }))).toEqual([]);
  });
});

describe('R6 / R7 / R13 commit steps', () => {
  it('R6: write rail needs a commit step', () => {
    expect(errors(diagnostics((r) => { delete r.steps[2].commit; }))).toContain('R6');
  });
  it('R6: read rail must not commit', () => {
    expect(errors(diagnostics((r) => { r.risk = 'read'; delete r.idempotency; }))).toContain('R6');
  });
  it('R7: the last commit step needs expect', () => {
    expect(errors(diagnostics((r) => { delete r.steps[2].expect; }))).toContain('R7');
  });
  it('R7 / R13 only apply to the last commit step (earlier ones just mark the side-effect boundary)', () => {
    // e.g. WordPress autosaves on title blur, so the fill step is already a commit step
    expect(errors(diagnostics((r) => { r.steps[1].commit = true; }))).toEqual([]);
  });
  it('R13: text_visible alone is not strong evidence', () => {
    expect(errors(diagnostics((r) => { r.steps[2].expect = { text_visible: 'Saved' }; }))).toContain('R13');
  });
  it.each([
    ['url_matches', { url_matches: '/done' }],
    ['scoped text', { text: { locator: { role: 'status' }, contains: 'Saved' } }],
  ])('R13: %s is strong evidence', (_, exp) => {
    expect(errors(diagnostics((r) => { r.steps[2].expect = exp; }))).toEqual([]);
  });
});

describe('R8 output', () => {
  it.each<[string, (r: any) => void]>([
    ['string field without maxLength', (r) => { r.output.t = { from: 'text', locator: { role: 'heading' } }; }],
    ['capture with two groups', (r) => { r.output.id.capture = '(id)=(\\d+)'; }],
    ['text without locator outside a list', (r) => { r.output.t = { from: 'text', maxLength: 5 }; }],
    ['field name ending with _truncated', (r) => { r.output.x_truncated = { from: 'count', locator: { role: 'row' } }; }],
  ])('%s', (_, m) => {
    expect(errors(diagnostics(m))).toContain('R8');
  });

  it('allows text without locator inside list fields', () => {
    const ds = diagnostics((r) => {
      r.output.rows = { from: 'list', each: { role: 'row' }, max_items: 5, fields: { t: { from: 'text', maxLength: 9 } } };
    });
    expect(errors(ds)).toEqual([]);
  });
});

describe('R10 / R11 / R12', () => {
  it('R10: read rail with idempotency warns', () => {
    const ds = diagnostics((r) => {
      r.risk = 'read';
      delete r.steps[2].commit;
      delete r.steps[2].expect;
    });
    expect(warnings(ds)).toContain('R10');
  });

  it('R11 / R23: origin mismatch / missing profile / skipped', () => {
    const withProfile = (r: any) => { r.auth_profile = 'wp_admin'; };
    const mismatch = new Map([['wp_admin', { origin: 'http://other:1' }]]);
    expect(errors(diagnostics(withProfile, { profiles: mismatch }))).toEqual(['R11']);
    expect(errors(diagnostics(withProfile, { profiles: new Map([['wp_admin', { origin: 'http://localhost:8080' }]]) }))).toEqual([]);
    expect(errors(diagnostics(withProfile, { profiles: null }))).toEqual([]);
    // a missing profile is an error by default; the login command it names carries the origin a new profile needs
    const missing = diagnostics(withProfile, { profiles: new Map() });
    expect(errors(missing)).toEqual(['R23']);
    expect(missing[0]?.message).toContain('pagerail login wp_admin --origin http://localhost:8080');
  });

  it('R23 is a warning only when asked; R11 stays an error either way', () => {
    const withProfile = (r: any) => { r.auth_profile = 'wp_admin'; };
    const missing = diagnostics(withProfile, { profiles: new Map(), missingProfile: 'warning' });
    expect(errors(missing)).toEqual([]);
    expect(warnings(missing)).toEqual(['R23']);
    expect(errors(diagnostics(withProfile, { profiles: new Map(), missingProfile: 'error' }))).toEqual(['R23']);
    const mismatch = new Map([['wp_admin', { origin: 'http://other:1' }]]);
    expect(errors(diagnostics(withProfile, { profiles: mismatch, missingProfile: 'warning' }))).toEqual(['R11']);
    expect(errors(diagnostics(withProfile, { profiles: mismatch, missingProfile: 'error' }))).toEqual(['R11']);
  });

  it.each<[string, (r: any) => void]>([
    ['nested quantifier in url_matches', (r) => { r.steps[2].expect.response.url_matches = '(a+)+$'; }],
    ['invalid regex', (r) => { r.steps[2].expect.response.url_matches = '(unclosed'; }],
    ['unsafe param pattern', (r) => { r.params.properties.title.pattern = '^(\\w+\\s?)*$'; }],
  ])('R12: %s', (_, m) => {
    expect(errors(diagnostics(m))).toContain('R12');
  });
});

describe('R14 / R15 / R16', () => {
  it('R14: response on an assert step', () => {
    const ds = diagnostics((r) => {
      r.steps.splice(1, 0, { assert: { response: { url_matches: '/x' } } });
    });
    expect(errors(ds)).toContain('R14');
  });
  it('R14: response on a wait_for step', () => {
    const ds = diagnostics((r) => {
      r.steps.splice(1, 0, { wait_for: { visible: { role: 'main' } }, expect: { response: { url_matches: '/x' } } });
    });
    expect(errors(ds)).toContain('R14');
  });

  const withCustom = (r: any) => { r.steps.splice(2, 0, { custom: 'rich_text', args: { text: '{{title}}' } }); };
  it('R15: unregistered custom action (and R16 warning)', () => {
    const ds = diagnostics(withCustom);
    expect(errors(ds)).toContain('R15');
    expect(warnings(ds)).toContain('R16');
  });
  it('R15: mutating action before the first commit step', () => {
    const actions = new Map([['rich_text', { mutates: true }]]);
    expect(errors(diagnostics(withCustom, { actions }))).toContain('R15');
  });
  it('R15: non-mutating action is fine', () => {
    const actions = new Map([['rich_text', { mutates: false }]]);
    expect(errors(diagnostics(withCustom, { actions }))).toEqual([]);
  });
});

describe('R18 dialog declarations', () => {
  it('allows a dialog on an action step, with templates in its strings', () => {
    const ds = diagnostics((r) => {
      r.steps[2].dialog = { type: 'confirm', action: 'accept', message_contains: 'Save {{title}}?' };
    });
    expect(errors(ds)).toEqual([]);
  });
  it('rejects a dialog on assert / wait_for, unknown parameters and malformed declarations', () => {
    expect(errors(diagnostics((r) => r.steps.splice(1, 0, { assert: { visible: { label: 'Title' } }, dialog: { type: 'alert', action: 'accept' } })))).toContain('R18');
    expect(errors(diagnostics((r) => (r.steps[2].dialog = { type: 'confirm', action: 'accept', message_contains: '{{nope}}' })))).toContain('R4');
    // prompt_text only for an accepted prompt; type and action are required
    expect(errors(diagnostics((r) => (r.steps[2].dialog = { type: 'confirm', action: 'accept', prompt_text: 'x' })))).toContain('SCHEMA');
    expect(errors(diagnostics((r) => (r.steps[2].dialog = { type: 'prompt', action: 'dismiss', prompt_text: 'x' })))).toContain('SCHEMA');
    expect(errors(diagnostics((r) => (r.steps[2].dialog = { type: 'confirm' })))).toContain('SCHEMA');
  });
});

describe('R22 free text that decides where to go or what to act on', () => {
  it('warns for an unconstrained string in a URL or a locator, not for a constrained one', () => {
    expect(warnings(diagnostics((r) => { r.steps[0].goto = '/new/{{title}}'; }))).toContain('R22');
    // a query value is encoded and stays a value (a search term, say)
    expect(warnings(diagnostics((r) => { r.steps[0].goto = '/new?t={{title}}'; }))).not.toContain('R22');
    expect(warnings(diagnostics((r) => { r.steps[2].click.name = 'Save {{title}}'; }))).toContain('R22');
    expect(warnings(diagnostics((r) => {
      r.steps[0].goto = '/new/{{title}}';
      r.params.properties.title.pattern = '^[a-z]+$';
    }))).not.toContain('R22');
    expect(warnings(diagnostics((r) => {
      r.steps[2].click.name = 'Save {{title}}';
      r.params.properties.title.enum = ['a', 'b'];
    }))).not.toContain('R22');
    // filling a field with free text is what fields are for
    expect(warnings(diagnostics(() => {}))).not.toContain('R22');
  });
});

describe('R19 uploads', () => {
  const upload = (files: string[], extra: object = {}) => ({ upload: { label: 'File' }, files, ...extra });
  it('accepts an upload of a parameter-named file as a commit step', () => {
    expect(errors(diagnostics((r) => r.steps.splice(2, 0, upload(['{{title}}'], { commit: true }))))).toEqual([]);
  });
  it('rejects uploads in read rails, before the first commit, or with paths', () => {
    expect(errors(diagnostics((r) => r.steps.splice(2, 0, upload(['{{title}}']))))).toContain('R19');
    expect(errors(diagnostics((r) => r.steps.splice(2, 0, upload(['../{{title}}'], { commit: true }))))).toContain('R19');
    expect(errors(diagnostics((r) => r.steps.splice(2, 0, upload(['C:\\x.txt'], { commit: true }))))).toContain('R19');
    const read = diagnostics((r) => {
      r.risk = 'read';
      delete r.idempotency;
      r.steps = [r.steps[0], upload(['a.txt'])];
    });
    expect(errors(read)).toContain('R19');
    expect(errors(diagnostics((r) => r.steps.splice(2, 0, { upload: { label: 'File' }, files: [] })))).toContain('SCHEMA');
  });
});

describe('R21 added steps', () => {
  const added = (extra: object = {}) => ({ click: { role: 'tab', name: 'Advanced' }, added: true, description: 'open the tab first', ...extra });
  it('accepts an added non-commit step with a description', () => {
    expect(errors(diagnostics((r) => r.steps.splice(1, 0, added())))).toEqual([]);
  });
  it('rejects added commit steps, dialogs, missing descriptions and disallowed actions', () => {
    expect(errors(diagnostics((r) => r.steps.splice(1, 0, added({ commit: true }))))).toContain('R21');
    expect(errors(diagnostics((r) => r.steps.splice(1, 0, added({ dialog: { type: 'confirm', action: 'accept' } }))))).toContain('R21');
    expect(errors(diagnostics((r) => r.steps.splice(1, 0, added({ description: ' ' }))))).toContain('R21');
    expect(errors(diagnostics((r) => r.steps.splice(1, 0, { dblclick: { role: 'tab', name: 'A' }, added: true, description: 'x' })))).toContain('R21');
    expect(errors(diagnostics((r) => r.steps.splice(1, 0, { reload: true, added: true, description: 'x' })))).toContain('R21');
  });
  it('rejects added on assert / wait_for and more than three added steps', () => {
    expect(errors(diagnostics((r) => r.steps.splice(1, 0, { wait_for: { visible: { label: 'Title' } }, added: true, description: 'x' })))).toContain('R21');
    expect(errors(diagnostics((r) => r.steps.splice(1, 0, added(), added(), added())))).toEqual([]);
    expect(errors(diagnostics((r) => r.steps.splice(1, 0, added(), added(), added(), added())))).toContain('R21');
  });
  it('only accepts added: true in the meta-schema', () => {
    expect(errors(diagnostics((r) => r.steps.splice(1, 0, added({ added: false }))))).toContain('SCHEMA');
  });
});
