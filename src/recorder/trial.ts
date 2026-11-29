/**
 * Trial run of a draft rail (architecture.md 4.7), before it is accepted.
 *
 * The recording already performed the operation once, so a trial must not blindly repeat it with the
 * recorded values: the parameters come from the author (command line or prompts) or from `trial.json`,
 * which the authoring agent fills with one item of the business data the author gave in the brief.
 * A write / destructive trial whose idempotency key equals the recording's is flagged as a duplicate.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Executor } from '../executor/executor.js';
import { paths } from '../paths.js';
import type { AuthProfile } from '../profiles.js';
import type { CompiledRail } from '../spec/compile.js';
import { idempotencyValues } from '../spec/idempotency.js';

export const TRIAL_FILE = 'trial.json';

export interface TrialFile {
  params: Record<string, unknown>;
  /** Which item of the author's business data this is, in the agent's words. */
  source?: string;
}

export function loadTrialFile(bundleDir: string): TrialFile | undefined {
  const f = join(bundleDir, TRIAL_FILE);
  if (!existsSync(f)) return undefined;
  const raw = JSON.parse(readFileSync(f, 'utf8')) as unknown;
  const o = raw as Partial<TrialFile> | null;
  if (!o || typeof o !== 'object' || !o.params || typeof o.params !== 'object' || Array.isArray(o.params)) {
    throw new Error(`${f} 的格式应为 { "params": { … }, "source": "…" }`);
  }
  return { params: o.params, ...(typeof o.source === 'string' ? { source: o.source.slice(0, 500) } : {}) };
}

export interface TrialCheck {
  /** Parameters after validation (defaults filled), when valid. */
  params?: Record<string, unknown>;
  errors: string[];
  /** write / destructive only: the idempotency key equals the recording's — this would write the same thing again. */
  duplicatesRecording: boolean;
}

/**
 * Validate the trial parameters and compare them with what the recording already wrote.
 * `recorded` are the parameter values reconstructed by the grounding check.
 */
export function checkTrialParams(rail: CompiledRail, params: Record<string, unknown>, recorded: Record<string, unknown>): TrialCheck {
  const p = structuredClone(params);
  if (!rail.validateParams(p)) {
    // never echo the values: they may be sensitive
    const errors = (rail.validateParams.errors ?? []).map((e) => `${e.instancePath || '参数'} ${e.keyword}${e.keyword === 'required' ? `（缺少 ${String((e.params as { missingProperty?: string }).missingProperty)}）` : ''}`);
    return { errors, duplicatesRecording: false };
  }
  let duplicatesRecording = false;
  if (rail.doc.risk !== 'read') {
    try {
      const mine = idempotencyValues(rail, p);
      const theirs = idempotencyValues(rail, { ...p, ...recorded });
      duplicatesRecording = JSON.stringify(mine) === JSON.stringify(theirs);
    } catch {
      duplicatesRecording = false; // the recording does not determine every key value
    }
  }
  return { params: p, errors: [], duplicatesRecording };
}

export interface TrialResult {
  at: string;
  ok: boolean;
  /** sha256 of the rail source that was tried, to tell whether it changed afterwards. */
  railSha256: string;
  code?: string;
  step?: number;
  committed: boolean;
}

export const sourceHash = (source: string) => createHash('sha256').update(source).digest('hex');

export function saveTrialResult(name: string, r: TrialResult): void {
  writeFileSync(join(paths.draftRecord(name), 'trial-result.json'), JSON.stringify(r));
}

export function loadTrialResult(name: string): TrialResult | undefined {
  const f = join(paths.draftRecord(name), 'trial-result.json');
  return existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8')) as TrialResult) : undefined;
}

export interface TrialRunOptions {
  profile?: AuthProfile;
  storageStatePath?: string;
  headed?: boolean;
  channel?: string;
}

/** Run the draft once, exactly as a real call would execute (same executor, session and domain lock). */
export async function runTrial(rail: CompiledRail, params: Record<string, unknown>, opts: TrialRunOptions) {
  const executor = new Executor({ headless: !opts.headed, trace: true, ...(opts.channel ? { channel: opts.channel } : {}) });
  try {
    return await executor.run(
      { rail, params, ...(opts.profile ? { profile: opts.profile } : {}), ...(opts.storageStatePath ? { storageStatePath: opts.storageStatePath } : {}) },
      { callId: `trial-${rail.doc.name}-${Date.now()}`, deadline: Date.now() + rail.callTimeoutMs, onCommitting: () => true },
    );
  } finally {
    await executor.close();
  }
}
