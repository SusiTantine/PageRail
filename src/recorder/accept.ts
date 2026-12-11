/**
 * What the person sees before a draft becomes a rail (`pagerail draft accept`): the steps next to what the
 * recording shows for each, the risk floor, and the skeleton PageRail builds from the recording itself.
 * Pure assembly; the window is rail-confirm.ts and the write is rails-admin.ts.
 */
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { describeLocator } from '../browser/locator.js';
import { isWriteMethod } from '../http.js';
import type { RailReview, RailReviewStep } from '../confirm/rail-confirm.js';
import { formatDiagnostic } from '../spec/compile.js';
import { actionOf } from '../spec/types.js';
import { buildRail, isMutating } from './build.js';
import type { DraftCheck } from './draft.js';
import { recordingFloor } from './ground.js';
import type { TrialResult } from './trial.js';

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
