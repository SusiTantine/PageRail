/**
 * Trial run of a draft rail (architecture.md 4.7), before it is accepted.
 *
 * The recording already performed the operation once, so a trial must not blindly repeat it with the
 * recorded values: the parameters come from the author (command line or prompts) or from `trial.json`,
 * which the authoring agent fills with one item of the business data the author gave in the brief.
 * A write / destructive trial whose idempotency key equals the recording's is flagged as a duplicate.
 *
 * The author's terminal or the author's agent may start a trial; either way it runs in a visible browser.
 * A write / destructive trial does nothing until the person clicks "开始试跑" on the confirmation page shown
 * in that window; a read trial runs at once (trialNeedsConfirmation).
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { confirmTrialInPage } from '../confirm/trial-confirm.js';
import { type ExecResult, Executor } from '../executor/executor.js';
import { paths } from '../local/paths.js';
import type { AuthProfile } from '../local/profiles.js';
import type { CompiledRail } from '../spec/compile.js';
import { idempotencyValues } from '../spec/idempotency.js';
import { isMutating } from './build.js';
import type { GroundingResult } from './ground.js';
import type { Recording } from './types.js';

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

/**
 * Whether the person must click "开始试跑" first. Not for a read rail, unless one of its steps stands for a
 * recorded action that sent a write request (D5 only checks that for write / destructive rails).
 */
export function trialNeedsConfirmation(rail: CompiledRail, grounding: GroundingResult, recording: Recording): boolean {
  if (rail.doc.risk !== 'read') return true;
  return grounding.mapping.some((i) => i !== null && recording.actions[i] !== undefined && isMutating(recording.actions[i]));
}

export interface TrialResult {
  at: string;
  ok: boolean;
  /** sha256 of the rail source that was tried, to tell whether it changed afterwards. */
  railSha256: string;
  code?: string;
  step?: number;
  committed: boolean;
  /** Who started it; either way the person confirmed it by clicking in the trial's browser window. */
  startedBy?: TrialStarter;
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
  channel?: string;
  /** Where the trial data came from (trial.json's note), shown on the confirmation page. */
  source?: string;
  /** Who started the trial, shown on the confirmation page. */
  startedBy: TrialStarter;
  /** Show the confirmation page and wait for "开始试跑" (trialNeedsConfirmation). Default true. */
  confirm?: boolean;
  /** How long the confirmation page waits for the person. Default 5 minutes. */
  confirmTimeoutMs?: number;
  /** How long the final page stays visible after the run before the window closes by itself. Default 5 s. */
  keepOpenMs?: number;
  log?: (line: string) => void;
  /** Tests only: the CLI always runs trials in a visible browser. */
  headless?: boolean;
  /** Tests only: the page the trial runs in, as soon as it exists. */
  onPage?: (page: Page) => void;
}

export type TrialStarter = 'terminal' | 'agent';

export type TrialOutcome =
  | { status: 'not_confirmed'; reason: 'cancelled' | 'timeout' | 'closed' }
  | { status: 'ran'; result: ExecResult };

const MINUTES_5 = 5 * 60 * 1000;
const FINAL_PAGE_MS = 5_000;
/**
 * Run the draft once, exactly as a real call would execute (same executor, session and domain lock), in a
 * visible browser: the window first shows what is about to run, and nothing happens until the person
 * clicks "开始试跑" there. After the run the final page stays visible for a few seconds, then the window closes
 * and the call returns: the result never waits for the person to close anything.
 */
export async function runTrial(rail: CompiledRail, params: Record<string, unknown>, opts: TrialRunOptions): Promise<TrialOutcome> {
  const log = opts.log ?? (() => {});
  const executor = new Executor({ headless: opts.headless ?? false, trace: true, ...(opts.channel ? { channel: opts.channel } : {}) });
  let notConfirmed: 'cancelled' | 'timeout' | 'closed' | undefined;
  let confirmedAt: number | undefined;
  try {
    const result = await executor.run(
      { rail, params, ...(opts.profile ? { profile: opts.profile } : {}), ...(opts.storageStatePath ? { storageStatePath: opts.storageStatePath } : {}) },
      {
        callId: `trial-${rail.doc.name}-${Date.now()}`,
        // counted from the person's confirmation, not from opening the window
        get deadline() {
          return (confirmedAt ?? Date.now()) + rail.callTimeoutMs;
        },
        onCommitting: () => true,
        beforeSteps: async (page) => {
          opts.onPage?.(page);
          if (opts.confirm === false) {
            // read rail: reads the site only, so it runs at once (still in a visible window)
            confirmedAt = Date.now();
            log('只读操作，不需要确认，直接开始试跑。');
            return;
          }
          log('请在打开的浏览器窗口中查看试跑内容，点击“开始试跑”或“取消”。');
          const decision = await confirmTrialInPage(page, { rail, params, startedBy: opts.startedBy, ...(opts.source ? { source: opts.source } : {}) }, opts.confirmTimeoutMs ?? MINUTES_5);
          if (decision !== 'go') {
            notConfirmed = decision;
            throw new Error('trial not confirmed');
          }
          confirmedAt = Date.now();
          log('已确认，开始试跑。');
        },
        afterSteps: async (page) => {
          if (notConfirmed || page.isClosed()) return;
          // the run is over: show the final page for a moment, then end by itself (closing it ends at once)
          const ms = opts.keepOpenMs ?? FINAL_PAGE_MS;
          if (ms > 0) log(`试跑结束，最终页面停留 ${Math.round(ms / 1000)} 秒后窗口自动关闭。`);
          await new Promise<void>((res) => {
            const t = setTimeout(res, ms);
            t.unref();
            page.once('close', () => {
              clearTimeout(t);
              res();
            });
          });
        },
      },
    );
    return notConfirmed ? { status: 'not_confirmed', reason: notConfirmed } : { status: 'ran', result };
  } finally {
    await executor.close();
  }
}
