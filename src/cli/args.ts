/** Command-line argument helpers shared by the CLI commands. */
import type { ParamSchema } from '../spec/types.js';

/** commander collector for repeatable options. */
export const collect = (v: string, prev: string[]) => [...prev, v];

/** `key=value` pairs → typed parameters, by the declared schema type. Unknown keys stay strings (validation reports them). */
export function coerceParams(props: Record<string, ParamSchema>, pairs: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const pair of pairs) {
    const i = pair.indexOf('=');
    if (i <= 0) throw new Error(`参数须为 key=value 形式：${pair}`);
    const key = pair.slice(0, i);
    const raw = pair.slice(i + 1);
    const type = props[key]?.type;
    if (type === 'integer' || type === 'number') {
      const n = Number(raw);
      if (raw.trim() === '' || !Number.isFinite(n)) throw new Error(`参数 ${key} 应为数字`);
      out[key] = n;
    } else if (type === 'boolean') {
      if (raw !== 'true' && raw !== 'false') throw new Error(`参数 ${key} 应为 true 或 false`);
      out[key] = raw === 'true';
    } else out[key] = raw;
  }
  return out;
}
