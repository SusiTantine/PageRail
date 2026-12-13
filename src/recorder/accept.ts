/**
 * What the person sees before a draft becomes a rail (`pagerail draft accept`): the steps next to what the
 * recording shows for each, the risk floor, and the skeleton PageRail builds from the recording itself.
 * buildAcceptReview is pure assembly; acceptDraft applies the rules (checks, trial of added steps) around the
 * window (confirm/rail-confirm.ts) and the write (rails/admin.ts), both passed in by the caller.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { describeLocator } from '../browser/locator.js';
import { isWriteMethod } from '../http.js';
import { NOT_CONFIRMED_TEXT, type RailConfirmOutcome, type RailReview, type RailReviewStep } from '../confirm/rail-confirm.js';
import type { PutResult } from '../rails/admin.js';
import { formatDiagnostic } from '../spec/compile.js';
import { actionOf } from '../spec/types.js';
import { buildRail, isMutating } from './build.js';
import { type DraftCheck, checkDraft } from './draft.js';
import { recordingFloor } from './ground.js';
import { type TrialResult, loadTrialResult, sourceHash } from './trial.js';
import type { Site } from '../spec/site.js';

/** A draft that passed checkDraft. */
export type CheckedDraft = Required<Pick<DraftCheck, 'rail' | 'grounding' | 'source'>> & DraftCheck;

/** Each step with the recorded action it was grounded on and the requests that action sent. */
export function reviewSteps(c: CheckedDraft): RailReviewStep[] {
  const actions = c.record.recording.actions;
  return c.rail.doc.steps.map((step, i) => {
    const idx = c.grounding.mapping[i];
    const a = idx === null || idx === undefined ? undefined : actions[idx];
    const facts: string[] = [];
    if (a && idx !== null && idx !== undefined) {
      facts.push(`录制操作 ${idx + 1}：${a.kind}${a.pick ? ` ${describeLocator(a.pick.locator)}` : a.url ? ` ${a.url}` : ''}`);
      const seen = a.responses.filter((r) => r.navigation || isWriteMethod(r.method));
      for (const r of seen.slice(0, 8)) facts.push(`录制时发出：${r.method} ${r.url} → ${r.status}${r.navigation ? '（页面跳转）' : ''}`);
      if (seen.length > 8) facts.push(`……另有 ${seen.length - 8} 个请求`);
    } else facts.push(step.added ? '录制中没有这一步（Agent 补充）' : '检查步骤，不操作页面');
    return {
      text: `${i + 1}. ${actionOf(step)}${step.commit ? ' [commit]' : ''}${step.added ? ' [补充]' : ''}`,
      facts,
      strong: !!step.commit || (!!a && isMutating(a)),
    };
  });
}

/**
 * The skeleton built from the recording next to the agent's rail, both through the same serializer so only
 * content differences show (not formatting or comments). Undefined when the recording cannot be built.
 */
export function skeletonOf(c: CheckedDraft): { built: string; agent: string } | undefined {
  const { meta, recording } = c.record;
  try {
    const built = buildRail(recording, {
      name: meta.name, risk: c.rail.doc.risk,
      ...(meta.site ? { site: meta.site } : {}), ...(meta.auth_profile ? { authProfile: meta.auth_profile } : {}),
    });
    return { built: stringifyYaml(built.doc), agent: stringifyYaml(parseYaml(c.source)) };
  } catch {
    return undefined;
  }
}

/** One line on the last trial run of this draft. */
export function trialNote(trial: TrialResult | undefined, changed: boolean): string {
  if (!trial) return '还没有试跑';
  return `试跑${trial.ok ? '成功' : `失败（${trial.code ?? '?'}${trial.step ? `，第 ${trial.step} 步` : ''}）`}，${new Date(trial.at).toLocaleString()}`
    + `，${trial.startedBy === 'agent' ? '由 Agent 发起' : '在终端发起'}、在浏览器中确认`
    + (changed ? '；试跑之后 rail 有修改' : '');
}

export interface AcceptReviewOptions {
  previous?: string;
  startedBy: RailReview['startedBy'];
  trial?: TrialResult;
  trialChanged: boolean;
  /** Accepting the recorder's own baseline: there is no agent version to compare. */
  baseline?: boolean;
}

export function buildAcceptReview(c: CheckedDraft, o: AcceptReviewOptions): RailReview {
  const skeleton = o.baseline ? undefined : skeletonOf(c);
  return {
    rail: c.rail, source: c.source, ...(o.previous !== undefined ? { previous: o.previous } : {}), startedBy: o.startedBy,
    steps: reviewSteps(c),
    warnings: c.diagnostics.filter((d) => d.level === 'warning').map((d) => formatDiagnostic(d).trim()),
    notes: [trialNote(o.trial, o.trialChanged)],
    floor: recordingFloor(c.record.recording, c.record.meta.risk),
    ...(skeleton !== undefined ? { skeleton } : {}),
  };
}

export interface AcceptOptions {
  drafts: string;
  rails: string;
  baseline?: boolean;
  force?: boolean;
  /** Loaded by the caller: the auth profiles and the rails directory's site table (checkDraft). */
  profiles: ReadonlyMap<string, { origin: string }>;
  sites: ReadonlyMap<string, Site>;
  /** How to invoke the CLI, for the messages (e.g. `pagerail`). */
  cli: string;
}

export interface AcceptIo {
  tty: boolean;
  say: (line: string) => void;
  /** Shows the rail to the person and waits for the click (confirmRail; tests pass a headless one). */
  confirm: (review: RailReview) => Promise<RailConfirmOutcome>;
  /** Writes the rail, unless the file is no longer `previous` (rails/admin.ts putRail). */
  write: (source: string, previous: string | undefined) => PutResult;
}

/** `draft accept`: checks the draft again, and writes it to rails/ only once the person clicked 启用. */
export async function acceptDraft(name: string, opts: AcceptOptions, io: AcceptIo): Promise<{ status: string; code: number } & Record<string, unknown>> {
  // Nothing is written until the person clicks 启用 in the window (rail-confirm.ts).
  const { tty, say } = io;
  const finish = (status: string, extra: Record<string, unknown>, code: number) => ({ status, ...extra, code });
  const out = join(opts.rails, `${name}.rail.yaml`);
  if (existsSync(out) && !opts.force) {
    say(`${out} 已存在；用 --force 覆盖`);
    return finish('exists', { file: out }, 1);
  }
  const c = checkDraft(name, { draftsDir: opts.drafts, profiles: opts.profiles, sites: opts.sites, ...(opts.baseline ? { baseline: true } : {}) });
  if (!c.ok || !c.rail || !c.grounding || c.source === undefined) {
    if (tty) for (const d of c.diagnostics) say(formatDiagnostic(d));
    say('检查未通过，不能启用。');
    return finish('check_failed', { errors: c.diagnostics.filter((d) => d.level === 'error').length }, 1);
  }
  const trial = loadTrialResult(name);
  const trialChanged = !!trial && trial.railSha256 !== sourceHash(c.source);
  // steps added without a recording (R21): only checked by a trial of exactly this version
  const added = c.rail.doc.steps.flatMap((s, i) => (s.added ? [{ step: i + 1, description: s.description ?? '' }] : []));
  if (added.length && !(trial?.ok && !trialChanged)) {
    say(`这个 rail 有 ${added.length} 个补充的步骤（录制中没有），启用前须在当前版本上试跑成功`
      + `（${!trial ? '还没有试跑' : !trial.ok ? '上次试跑失败' : '试跑之后 rail 有修改'}）：先运行 ${opts.cli} draft try ${name}。`);
    return finish('trial_required', { added_steps: added }, 1);
  }
  // 1. the person decides in a window, whoever started this (an interactive terminal proves nothing)
  const previous = existsSync(out) ? readFileSync(out, 'utf8') : undefined;
  const review = buildAcceptReview({ ...c, rail: c.rail, grounding: c.grounding, source: c.source }, {
    ...(previous !== undefined ? { previous } : {}), startedBy: tty ? 'terminal' : 'agent',
    ...(trial ? { trial } : {}), trialChanged, ...(opts.baseline ? { baseline: true } : {}),
  });
  say(`将打开窗口展示 rail ${name}；在窗口里点击“启用”之前不会写入。`);
  const outcome = await io.confirm(review);
  if (outcome !== 'confirmed') {
    say(`没有启用：${NOT_CONFIRMED_TEXT[outcome]}。`);
    return finish('not_confirmed', { reason: outcome }, 1);
  }

  // 2. write exactly what was shown
  const r = io.write(c.source, previous);
  if (r.status === 'invalid') {
    say(`不能启用：${r.errors.join('；')}`);
    return finish('check_failed', { errors: r.errors.length }, 1);
  }
  say(`已启用：${r.file}${r.backup ? `（旧版本已备份到 ${r.backup}）` : ''}。正在运行的 PageRail MCP 服务会自动加载它，`
    + 'Agent 的工具列表随之更新；调用时同样经过 Gateway 的校验、限流、碰撞与审批。');
  return finish('accepted', {
    file: out,
    risk: c.rail.doc.risk,
    warnings: c.diagnostics.filter((d) => d.level === 'warning').length,
    added_steps: added,
    trial: trial ? { ok: trial.ok, changed_since: trialChanged, ...(trial.code ? { code: trial.code } : {}) } : null,
  }, 0);
}
