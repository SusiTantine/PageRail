/** `{{param}}` templates (rail-spec.md 7). No expressions, filters, nesting or defaults. */

const TEMPLATE = /\{\{([^{}]*)\}\}/g;
const PARAM_NAME = /^[a-z][a-z0-9_]*$/;

export interface TemplateScan {
  refs: string[];
  /** Set when the string contains `{{` that is not a well-formed `{{param_name}}`. */
  malformed?: string;
}

export function scanTemplate(s: string): TemplateScan {
  const refs: string[] = [];
  let malformed: string | undefined;
  for (const m of s.matchAll(TEMPLATE)) {
    const inner = m[1] ?? '';
    if (PARAM_NAME.test(inner)) refs.push(inner);
    else malformed ??= m[0];
  }
  if (!malformed && s.replace(TEMPLATE, '').includes('{{')) malformed = '{{';
  return malformed ? { refs, malformed } : { refs };
}

export type RenderContext = 'url' | 'literal' | 'css';

/** Convert a parameter value to its template string form (rail-spec.md 7). */
export function templateValue(v: unknown): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') {
    // integers are guaranteed safe by R3; non-integer numbers are rejected by R17
    if (!Number.isSafeInteger(v)) throw new Error(`cannot template non-safe-integer number ${v}`);
    return String(v);
  }
  throw new Error(`cannot template value of type ${typeof v}`);
}

export function render(s: string, values: Record<string, unknown>, ctx: RenderContext): string {
  return s.replace(TEMPLATE, (_, name: string) => {
    if (!(name in values)) throw new Error(`template references missing parameter ${name}`);
    const v = templateValue(values[name]);
    return ctx === 'url' ? encodeURIComponent(v) : v;
  });
}
