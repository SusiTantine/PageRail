/** Append-only JSONL audit log, one line per call (architecture.md 4.2(6)). */
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export interface AuditEntry {
  ts: string;
  call_id: string;
  rail: string;
  origin: string;
  params_hash: string | null;
  params: Record<string, unknown> | null;
  status: string;
  code: string | null;
  side_effect: string;
  approval_id: string | null;
  duration_ms: number;
  steps_done?: number;
  blocked_requests?: string[];
  trace?: string | null;
}

export class AuditLog {
  constructor(private readonly dir: string) {}

  write(entry: AuditEntry): void {
    mkdirSync(this.dir, { recursive: true });
    const day = entry.ts.slice(0, 10);
    appendFileSync(join(this.dir, `${day}.jsonl`), `${JSON.stringify(entry)}\n`, 'utf8');
  }
}

/** Replace x-sensitive parameter values with "***". */
export function redact(params: Record<string, unknown>, sensitive: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) out[k] = sensitive.includes(k) ? '***' : v;
  return out;
}
