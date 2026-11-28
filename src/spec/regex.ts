import safeRegex from 'safe-regex2';

/** Compile a rail regex the way the runtime does (always with the `u` flag). */
export function compileRailRegex(src: string): RegExp {
  return new RegExp(src, 'u');
}

/** Number of capturing groups in a regex source. */
export function captureGroupCount(src: string): number {
  // Matching the empty alternative always succeeds; the result length reveals the group count.
  const m = new RegExp(`${src}|`, 'u').exec('');
  return m ? m.length - 1 : 0;
}

export type RegexProblem = { kind: 'invalid'; message: string } | { kind: 'unsafe' } | { kind: 'unanalyzable' };

/** R12: compiles with `u`, and passes the ReDoS heuristic of safe-regex2. */
export function checkRegex(src: string): RegexProblem | null {
  try {
    compileRailRegex(src);
  } catch (e) {
    return { kind: 'invalid', message: (e as Error).message };
  }
  try {
    return safeRegex(src) ? null : { kind: 'unsafe' };
  } catch {
    // safe-regex2's parser does not understand every `u`-mode construct (e.g. \p{…})
    return { kind: 'unanalyzable' };
  }
}
