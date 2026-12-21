import { describe, expect, it } from 'vitest';
import { displayJson, displayText, escapeUnsafe } from '../../src/display.js';
import { normalizeApprovalId } from '../../src/gateway/ids.js';

const cp = (...xs: number[]) => String.fromCodePoint(...xs);
const BS = String.fromCharCode(92);

describe('escapeUnsafe (approval prompt cannot be spoofed)', () => {
  it.each([
    ['bidi override', `abc${cp(0x202e)}fed`, `abc${BS}u202Efed`],
    ['zero-width space', `a${cp(0x200b)}b`, `a${BS}u200Bb`],
    ['ANSI escape', `${cp(0x1b)}[2J`, `${BS}u001B[2J`],
    ['line separator', `a${cp(0x2028)}b`, `a${BS}u2028b`],
    ['no-break space', `a${cp(0xa0)}b`, `a${BS}u00A0b`],
    ['Hangul filler', `a${cp(0x3164)}`, `a${BS}u3164`],
    ['tag character (astral)', `a${cp(0xe0041)}`, `a${BS}u{E0041}`],
  ])('%s', (_, input, expected) => {
    expect(escapeUnsafe(input)).toBe(expected);
  });

  it('keeps ordinary text, CJK and emoji', () => {
    expect(escapeUnsafe('标题 Title 😀')).toBe('标题 Title 😀');
  });

  it('displayText makes hidden white space visible and leaves single spaces alone', () => {
    expect(displayText('a b')).toBe('a b');
    expect(displayText(' a  b ')).toBe('␣a␣␣b␣');
    expect(displayText('a\n\nb')).toBe('a↵\n↵\nb');
    expect(displayText(42)).toBe('42');
  });

  it('displayJson escapes what JSON.stringify leaves raw', () => {
    const out = displayJson({ title: `ok${cp(0x202e)}` });
    expect(out).toBe(`{"title":"ok${BS}u202E"}`);
  });
});

describe('normalizeApprovalId (Crockford Base32)', () => {
  it('is case-insensitive and maps I/L→1, O→0', () => {
    expect(normalizeApprovalId('k7q2m9xd')).toBe('K7Q2M9XD');
    expect(normalizeApprovalId('O1IL2345')).toBe('01112345');
  });
  it('rejects malformed ids', () => {
    expect(normalizeApprovalId('short')).toBeNull();
    expect(normalizeApprovalId('ABCDEFGU')).toBeNull(); // U is not in Crockford's alphabet
  });
});
