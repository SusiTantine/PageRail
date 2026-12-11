/** `{{param}}` templates (rail-spec.md 7). No expressions, filters, nesting or defaults. */

const TEMPLATE = /\{\{([^{}]*)\}\}/g;
const SNAKE_SRC = '[a-z][a-z0-9_]*';
/** Names of parameters, output fields and auth profiles. */
export const SNAKE_CASE = new RegExp(`^${SNAKE_SRC}$`);
/** Well-formed `{{param}}` references (global: use with matchAll / replace only). */
export const PARAM_REF = new RegExp(`\\{\\{(${SNAKE_SRC})\\}\\}`, 'g');
/** The parameter name when `s` is exactly one `{{param}}` and nothing else. */
export const soleRef = (s: string): string | undefined => new RegExp(`^\\{\\{(${SNAKE_SRC})\\}\\}$`).exec(s)?.[1];
/** A file name `<snake_case><suffix>`; group 1 is the name. */
export const snakeFileName = (suffix: string) => new RegExp(`^(${SNAKE_SRC})${suffix.replace(/[.]/g, '\\.')}$`);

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
    if (SNAKE_CASE.test(inner)) refs.push(inner);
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

/** Parameters templated into the path of a URL (before any `?` or `#`). */
export function pathRefs(url: string): string[] {
  const end = url.search(/[?#]/);
  return scanTemplate(end < 0 ? url : url.slice(0, end)).refs;
}

/**
 * A value that would change which path a URL points to: encodeURIComponent leaves "." and ".." as they are,
 * and the browser resolves them (also as %2e) as "this" / "parent" directory.
 */
export const isDotSegment = (v: unknown): boolean => v === '.' || v === '..';

export function render(s: string, values: Record<string, unknown>, ctx: RenderContext): string {
  const end = ctx === 'url' ? s.search(/[?#]/) : -1;
  return s.replace(TEMPLATE, (_, name: string, offset: number) => {
    if (!(name in values)) throw new Error(`template references missing parameter ${name}`);
    const v = templateValue(values[name]);
    if (ctx === 'url' && (end < 0 || offset < end) && isDotSegment(v)) throw new Error(`参数 ${name} 的值 "${v}" 会改变 URL 指向的路径`);
    return ctx === 'url' ? encodeURIComponent(v) : v;
  });
}
