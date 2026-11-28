import { describe, expect, it } from 'vitest';
import { codePointLength, invisibleCharPattern, normalize, truncateGraphemes } from '../../src/spec/normalize.js';

const cp = (...xs: number[]) => String.fromCodePoint(...xs);
const ZWNJ = cp(0x200c);
const ZWJ = cp(0x200d);
const FAMILY = cp(0x1f468) + ZWJ + cp(0x1f469) + ZWJ + cp(0x1f467); // man-woman-girl

describe('normalize', () => {
  it.each([
    ['double space', 'hello  world', 'hello world'],
    ['newline + indent', '\n    Hello\n  world  ', 'Hello world'],
    ['NBSP and ideographic space', `a${cp(0xa0)}b${cp(0x3000)}c`, 'a b c'],
    ['line / paragraph separator', `a${cp(0x2028)}b${cp(0x2029)}c`, 'a b c'],
    ['zero-width space', `hel${cp(0x200b)}lo`, 'hello'],
    ['bidi override', `abc${cp(0x202e)}def`, 'abcdef'],
    ['unicode tag characters', `hi${cp(0xe0041, 0xe0042)}`, 'hi'],
    ['NFD to NFC', `e${cp(0x301)}`, cp(0xe9)],
    ['C0 control', `a${cp(0x07)}b`, 'ab'],
  ])('%s', (_, input, expected) => {
    expect(normalize(input)).toBe(expected);
  });

  it('keeps ZWJ / ZWNJ (emoji sequences, Persian / Indic scripts)', () => {
    expect(normalize(FAMILY)).toBe(FAMILY);
    expect(normalize(`a${ZWNJ}b`)).toBe(`a${ZWNJ}b`);
  });
});

describe('invisibleCharPattern', () => {
  const single = new RegExp(invisibleCharPattern(false), 'u');
  const multi = new RegExp(invisibleCharPattern(true), 'u');

  it('accepts ordinary text, CJK and emoji ZWJ sequences', () => {
    expect(single.test(`Hello 世界 ${FAMILY}`)).toBe(true);
  });
  it.each([
    ['newline', 'a\nb'],
    ['tab', 'a\tb'],
    ['zero-width space', `a${cp(0x200b)}b`],
    ['bidi override', `a${cp(0x202e)}b`],
    ['line separator', `a${cp(0x2028)}b`],
    ['tag character', `a${cp(0xe0041)}b`],
  ])('single-line rejects %s', (_, s) => {
    expect(single.test(s)).toBe(false);
  });
  it('multiline allows \\n \\r \\t but still rejects format characters', () => {
    expect(multi.test('a\r\nb\tc')).toBe(true);
    expect(multi.test(`a${cp(0x200b)}b`)).toBe(false);
  });
});

describe('truncateGraphemes', () => {
  it('counts code points like ajv', () => {
    expect(codePointLength(cp(0x1f600))).toBe(1);
    expect(codePointLength(FAMILY)).toBe(5);
  });
  it('does not truncate short strings', () => {
    expect(truncateGraphemes('abc', 3)).toEqual({ value: 'abc', truncated: false });
  });
  it('never splits a grapheme cluster', () => {
    // "ab" + family (5 code points): limit 4 cannot fit the whole family emoji
    expect(truncateGraphemes(`ab${FAMILY}`, 4)).toEqual({ value: 'ab', truncated: true });
    expect(truncateGraphemes(`ab${FAMILY}c`, 7)).toEqual({ value: `ab${FAMILY}`, truncated: true });
  });
});
