/**
 * Text normalization shared by expectation comparison and output extraction
 * (rail-spec.md 4.4 / 5).
 *
 * Invisible characters are built with String.fromCodePoint on purpose: writing
 * their escape sequences directly in source has proven fragile with tooling
 * (escapes silently became the real invisible characters).
 */

const ZWNJ = String.fromCodePoint(0x200c);
const ZWJ = String.fromCodePoint(0x200d);

/** Cc / Cf characters, except whitespace controls (handled by \s) and ZWNJ / ZWJ. */
const CONTROL_OR_FORMAT = new RegExp(`(?![\\t\\n\\v\\f\\r${ZWNJ}${ZWJ}])[\\p{Cc}\\p{Cf}]`, 'gu');

export function normalize(s: string): string {
  return s
    .normalize('NFC')
    .replace(CONTROL_OR_FORMAT, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * JSON Schema `pattern` injected into every string parameter (rail-spec.md 1.1).
 * Rejects Cc / Cf / Zl / Zp except ZWNJ / ZWJ; multiline params additionally allow \n \r \t.
 * Compiled by ajv with the `u` flag (ajv default).
 */
export function invisibleCharPattern(multiline: boolean): string {
  const allowed = (multiline ? '\\n\\r\\t' : '') + ZWNJ + ZWJ;
  return `^(?:[${allowed}]|[^\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}])*$`;
}

/** Number of Unicode code points, the unit ajv uses for minLength / maxLength. */
export function codePointLength(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * Truncate to at most `max` code points without splitting a grapheme cluster.
 * Returns the (possibly) truncated string and whether truncation happened.
 */
export function truncateGraphemes(s: string, max: number): { value: string; truncated: boolean } {
  if (codePointLength(s) <= max) return { value: s, truncated: false };
  let out = '';
  let used = 0;
  for (const { segment } of segmenter.segment(s)) {
    const len = codePointLength(segment);
    if (used + len > max) break;
    out += segment;
    used += len;
  }
  return { value: out, truncated: true };
}
