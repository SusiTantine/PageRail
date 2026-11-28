/**
 * Safe terminal display of untrusted values (agent-supplied parameters).
 * Control, format and separator characters (newlines, ANSI escapes, bidi overrides, zero-width
 * characters …) are shown as escape sequences so the approval prompt cannot be visually spoofed.
 */

const BACKSLASH = String.fromCharCode(92);
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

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
