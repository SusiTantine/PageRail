/**
 * Safe display of untrusted values (agent-supplied parameters, page text), in the terminal and in the
 * confirmation windows. Control, format and separator characters (newlines, ANSI escapes, bidi overrides,
 * zero-width characters …), blanks other than the ordinary space, and letters that render as nothing are
 * shown as escape sequences, so what is shown cannot be visually spoofed.
 */

const BACKSLASH = String.fromCharCode(92);
/** The code points listed by number (combining grapheme joiner, Hangul fillers, blank Braille) render as nothing. */
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u{34F}\u{115F}\u{1160}\u{2800}\u{3164}\u{FFA0}]|(?! )\p{Zs}/gu;

export function escapeUnsafe(s: string): string {
  return s.replace(UNSAFE, (ch) => {
    const cp = ch.codePointAt(0) ?? 0;
    const hex = cp.toString(16).toUpperCase();
    return cp > 0xffff ? `${BACKSLASH}u{${hex}}` : `${BACKSLASH}u${hex.padStart(4, '0')}`;
  });
}

/** JSON for display: JSON.stringify, then escape what it leaves raw (bidi, zero-width, U+2028 …). */
export function displayJson(v: unknown): string {
  return escapeUnsafe(JSON.stringify(v));
}

/**
 * One value in a confirmation window: escaped, and with the white space HTML would hide made visible. Spaces
 * at the ends or next to another space are shown as ␣, line breaks as ↵ (DISPLAY_LEGEND explains them).
 */
export function displayText(v: unknown): string {
  const s = typeof v === 'string' ? v : JSON.stringify(v) ?? '';
  return s
    .split('\n')
    .map((line) => escapeUnsafe(line).replace(/^ +| +$| {2,}/g, (run) => '␣'.repeat(run.length)))
    .join('↵\n');
}

export const DISPLAY_LEGEND = '␣ 表示连续或首尾的空格，↵ 表示换行，\\u 开头的编码表示看不见的字符。';
