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
import { DECISION_SCRIPT, waitForDecision } from '../confirm/browser-confirm.js';
import { type ExecResult, Executor } from '../executor/executor.js';
import { paths } from '../local/paths.js';
import type { AuthProfile } from '../local/profiles.js';
import type { CompiledRail } from '../spec/compile.js';
import { idempotencyValues } from '../spec/idempotency.js';
import { isMutating } from './build.js';
import type { GroundingResult } from './ground.js';
import type { Recording } from './record.js';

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
const RISK_TEXT: Record<string, string> = {
  read: '只读操作：只读取页面，不改动网站数据',
  write: '写入操作：会在网站上真实写入数据',
  destructive: '破坏性操作：会在网站上真实删除或覆盖数据，可能无法恢复',
};

/**
 * Shown in the trial's own window before anything happens. Only a real click of the person counts
 * (`isTrusted`); the page has no network access and the values are set as text, never as HTML.
 */
const CONFIRM_HTML = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>PageRail 试跑确认</title>
<style>
body{font:15px/1.6 system-ui,sans-serif;margin:40px auto;max-width:760px;color:#222}
h1{font-size:22px;margin:0 0 16px}
.risk{padding:10px 14px;border-radius:6px;margin:12px 0;background:#fff4e6;border:1px solid #e8590c}
.risk.read{background:#ebfbee;border-color:#2b8a3e}.risk.destructive{background:#fff5f5;border-color:#c92a2a;font-weight:600}
table{border-collapse:collapse;width:100%;margin:12px 0}td{border:1px solid #ddd;padding:6px 10px;vertical-align:top;word-break:break-all}
td:first-child{width:180px;color:#555;white-space:nowrap}
.muted{color:#777;font-size:13px}
button{font:inherit;padding:8px 22px;margin-right:12px;cursor:pointer;border-radius:6px;border:1px solid #888;background:#fff}
#go{background:#1c7ed6;color:#fff;border-color:#1c7ed6}button:disabled{opacity:.5;cursor:default}
#state{margin-top:14px;font-weight:600}
</style></head><body>
<h1>确认试跑 rail「<span id="name"></span>」</h1>
<div>站点：<b id="site"></b></div>
<div id="risk" class="risk"></div>
<div>发起方：<span id="by"></span></div>
<div class="muted" id="source"></div>
<table id="params"></table>
<p class="muted">点击“开始试跑”后，PageRail 会在这个窗口里按 rail 的步骤真实执行一次（共 <span id="steps"></span> 步），你可以看着它操作。试跑结束后，最终页面会停留几秒，然后窗口自动关闭；结果会报告给发起试跑的终端或 Agent。</p>
<button id="go" type="button" data-decision="go" disabled>开始试跑</button><button id="cancel" type="button" data-decision="cancel" disabled>取消</button>
<div id="state"></div>
<script>${DECISION_SCRIPT}</script>
<script>
(() => {
  const $ = (id) => document.getElementById(id);
  window.__pagerailState = (text) => { $('state').textContent = text; };
  window.__pagerailShow = (d) => {
    $('name').textContent = d.name;
    $('site').textContent = d.site;
    $('risk').textContent = d.riskText;
    $('risk').className = 'risk ' + d.risk;
    $('by').textContent = d.by;
    $('source').textContent = d.source ? '数据来源：' + d.source : '';
    $('steps').textContent = String(d.steps);
    const t = $('params');
    if (!d.params.length) t.insertRow().insertCell().textContent = '（这个 rail 没有参数）';
    for (const [k, v] of d.params) {
      const r = t.insertRow();
      r.insertCell().textContent = k;
      r.insertCell().textContent = v;
    }
    // only now that everything is shown can the person decide
    window.__pagerailSetButtons(true);
  };
})();
</script></body></html>`;

const shown = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));

/**
 * Run the draft once, exactly as a real call would execute (same executor, session and domain lock), in a
 * visible browser: the window first shows what is about to run, and nothing happens until the person
 * clicks "开始试跑" there. After the run the final page stays visible for a few seconds, then the window closes
 * and the call returns: the result never waits for the person to close anything.
 */
export async function runTrial(rail: CompiledRail, params: Record<string, unknown>, opts: TrialRunOptions): Promise<TrialOutcome> {
  const log = opts.log ?? (() => {});
  const executor = new Executor({ headless: opts.headless ?? false, trace: true, ...(opts.channel ? { channel: opts.channel } : {}) });
  const sensitive = new Set(rail.sensitiveParams);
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
          await page.setContent(CONFIRM_HTML);
          await page.evaluate((d) => (globalThis as unknown as { __pagerailShow(x: unknown): void }).__pagerailShow(d), {
            name: rail.doc.name,
            site: rail.doc.allowed_origins[0] ?? '',
            risk: rail.doc.risk,
            riskText: RISK_TEXT[rail.doc.risk] ?? rail.doc.risk,
            by: opts.startedBy === 'agent' ? 'Agent（由你在这里确认）' : '终端',
            source: opts.source ?? '',
            steps: rail.doc.steps.length,
            params: Object.entries(params).map(([k, v]) => [k, sensitive.has(k) ? '●●●●（敏感参数，不显示）' : shown(v)]),
          });
          log('请在打开的浏览器窗口中查看试跑内容，点击“开始试跑”或“取消”。');
          const decision = await waitForDecision(page, opts.confirmTimeoutMs ?? MINUTES_5);
          const go = decision.kind === 'chosen' && decision.value === 'go';
          const state = (text: string) =>
            page.evaluate((t) => (globalThis as unknown as { __pagerailState(s: string): void }).__pagerailState(t), text).catch(() => {});
          if (!go) {
            notConfirmed = decision.kind === 'chosen' ? 'cancelled' : decision.kind;
            await state('已取消，可以关闭这个窗口。');
            throw new Error('trial not confirmed');
          }
          await state('已确认，正在试跑……');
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
