/** Idempotency key values (rail-spec.md 6): the rendered key templates, or every parameter by name. */
import type { CompiledRail } from './compile.js';
import { render } from './template.js';

export function idempotencyValues(rail: CompiledRail, params: Record<string, unknown>): unknown[] | null {
  if (!rail.idempotency) return null;
  const nfc = (v: unknown) => (typeof v === 'string' ? v.normalize('NFC') : v);
  return rail.idempotency.keyTemplates
    ? rail.idempotency.keyTemplates.map((t) => nfc(render(t, params, 'literal')))
    : Object.keys(rail.doc.params.properties).sort().map((k) => nfc(params[k] ?? null));
}
