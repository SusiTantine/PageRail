import { describe, expect, it } from 'vitest';
import { compileRailObject } from '../../src/spec/compile.js';
import { compileRailDir } from '../../src/rails/load.js';
import { demoRailsDir } from '../demo-rails.js';

const rail = () =>
  compileRailObject({
    name: 'demo_search',
    description: 'search',
    risk: 'read',
    allowed_origins: ['http://localhost:8080'],
    params: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 20 },
        page: { type: 'integer', minimum: 1, maximum: 100, default: 1 },
        note: { type: 'string', maxLength: 50, 'x-multiline': true, 'x-sensitive': true },
      },
    },
    steps: [{ goto: '/s?q={{query}}&p={{page}}', expect: { visible: { role: 'main' } } }],
    output: {
      rows: {
        from: 'list',
        each: { role: 'row' },
        max_items: 3,
        fields: {
          id: { from: 'attribute', name: 'id', capture: 'r-(\\d+)', type: 'integer' },
          title: { from: 'text', maxLength: 10 },
        },
      },
      total: { from: 'count', locator: { role: 'row' } },
      hint: { from: 'text', locator: { role: 'note' }, maxLength: 5, optional: true },
    },
  });

describe('params validation (server schema)', () => {
  const r = rail();
  const ok = (p: unknown) => r.validateParams(p);

  it('fills defaults', () => {
    const p: Record<string, unknown> = { query: 'abc' };
    expect(ok(p)).toBe(true);
    expect(p.page).toBe(1);
  });
  it('rejects extra fields, invisible characters and out-of-range integers', () => {
    expect(ok({ query: 'abc', extra: 1 })).toBe(false);
    expect(ok({ query: `a${String.fromCodePoint(0x200b)}b` })).toBe(false);
    expect(ok({ query: 'a\nb' })).toBe(false);
    expect(ok({ query: 'abc', page: 101 })).toBe(false);
  });
  it('rejects integers that lost precision in JSON.parse', () => {
    const big = JSON.parse('{"query":"a","page":9007199254740993}');
    expect(ok(big)).toBe(false);
  });
  it('allows newlines in x-multiline params', () => {
    expect(ok({ query: 'a', note: 'line1\nline2' })).toBe(true);
  });
  it('records sensitive params', () => {
    expect(r.sensitiveParams).toEqual(['note']);
  });
});

describe('published inputSchema', () => {
  const r = rail();
  it('adds _approval_id and strips vendor keywords and \\p{} patterns', () => {
    const props = r.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(props._approval_id).toMatchObject({ type: 'string' });
    expect(props.note).not.toHaveProperty('x-sensitive');
    expect(JSON.stringify(r.inputSchema)).not.toContain('\\p{');
    expect(r.inputSchema.additionalProperties).toBe(false);
  });
});

describe('outputSchema', () => {
  const r = rail();
  it('accepts well-formed data including truncation flags and null optionals', () => {
    expect(
      r.validateOutput({ rows: [{ id: 1, title: 'x', title_truncated: true }], rows_truncated: true, total: 1, hint: null }),
    ).toBe(true);
  });
  it('rejects extra fields, too many rows and over-long strings', () => {
    expect(r.validateOutput({ rows: [], total: 0, hint: null, extra: 1 })).toBe(false);
    expect(r.validateOutput({ rows: [1, 2, 3, 4].map((i) => ({ id: i, title: 'x' })), total: 4, hint: null })).toBe(false);
    expect(r.validateOutput({ rows: [], total: 0, hint: 'toolong' })).toBe(false);
  });
});

describe('demo rails', () => {
  it('all compile; only the expected css warning remains', () => {
    const { rails, failures } = compileRailDir(demoRailsDir(), { profiles: null });
    expect(failures.map((f) => f.message)).toEqual([]);
    expect(rails.map((r) => r.doc.name).sort()).toEqual(['wp_create_draft', 'wp_search_posts', 'wp_trash_post']);
    for (const r of rails) expect(r.warnings.map((w) => w.rule)).toEqual(['R9']);
  });
});
