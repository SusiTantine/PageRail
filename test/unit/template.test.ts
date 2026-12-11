import { describe, expect, it } from 'vitest';
import { pathRefs, render, scanTemplate, snakeFileName, soleRef, templateValue } from '../../src/spec/template.js';

describe('scanTemplate', () => {
  it('finds references', () => {
    expect(scanTemplate('/p?post={{post_id}}&t={{title}}')).toEqual({ refs: ['post_id', 'title'] });
  });
  it.each(['{{ title }}', '{{Title}}', '{{a.b}}', 'x {{title', '{{}}'])('flags malformed %s', (s) => {
    expect(scanTemplate(s).malformed).toBeDefined();
  });
});

describe('templateValue', () => {
  it('converts scalars', () => {
    expect(templateValue('x')).toBe('x');
    expect(templateValue(42)).toBe('42');
    expect(templateValue(true)).toBe('true');
  });
  it('never produces scientific notation (rejects non-safe numbers)', () => {
    expect(String(1e21)).toBe('1e+21'); // the problem being prevented
    expect(() => templateValue(1e21)).toThrow();
    expect(() => templateValue(0.1)).toThrow();
    expect(templateValue(Number.MAX_SAFE_INTEGER)).toBe('9007199254740991');
  });
});

describe('render', () => {
  it('URL-encodes in url context and keeps literals elsewhere', () => {
    const v = { q: 'a b&c/"d"' };
    expect(render('/s?q={{q}}', v, 'url')).toBe('/s?q=a%20b%26c%2F%22d%22');
    expect(render('{{q}}', v, 'literal')).toBe('a b&c/"d"');
  });
  it('throws on a missing parameter', () => {
    expect(() => render('{{nope}}', {}, 'literal')).toThrow(/nope/);
  });
  it('refuses "." and ".." in a URL path: they would change the page visited', () => {
    expect(() => render('/users/{{u}}/profile', { u: '..' }, 'url')).toThrow(/u/);
    expect(() => render('/users/{{u}}', { u: '.' }, 'url')).toThrow();
    expect(render('/users/{{u}}/profile', { u: '...' }, 'url')).toBe('/users/.../profile');
    expect(render('/s?q={{u}}', { u: '..' }, 'url')).toBe('/s?q=..');
    expect(render('{{u}}', { u: '..' }, 'literal')).toBe('..');
  });
  it('pathRefs lists the parameters in the path part only', () => {
    expect(pathRefs('/a/{{x}}/b?c={{y}}#{{z}}')).toEqual(['x']);
    expect(pathRefs('/a/{{x}}')).toEqual(['x']);
  });
});

describe('shared name patterns', () => {
  it('soleRef only accepts a string that is exactly one reference', () => {
    expect(soleRef('{{password}}')).toBe('password');
    expect(soleRef('x{{password}}')).toBeUndefined();
    expect(soleRef('{{Password}}')).toBeUndefined();
  });
  it('snakeFileName escapes the suffix and captures the name', () => {
    expect(snakeFileName('.state.json').exec('wp_admin.state.json')?.[1]).toBe('wp_admin');
    expect(snakeFileName('.state.json').exec('wp_admin_statexjson')).toBeNull();
    expect(snakeFileName('.yaml').exec('_x.yaml')).toBeNull();
  });
});
