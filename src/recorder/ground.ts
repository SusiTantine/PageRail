/**
 * Grounding check (architecture.md 4.7): a rail written by an authoring agent may only do what the author
 * actually did while recording. Pure function over the compiled rail and the authoritative recording.
 *
 *  D1  name / site / allowed_origins / auth_profile are fixed by the author; risk may only be raised
 *  D2  every acting step maps, in order, to a recorded action of the same kind
 *  D3  its locator is one of that action's unique candidates (parameters substituted with the recorded values)
 *  D4  fill values / select options / goto URLs equal what was recorded, after substitution
 *  D5  steps mapped to actions that sent a write request are commit steps (write / destructive)
 *  D6  the recorded values satisfy the parameter constraints the agent wrote
 *  D7  (warning) output locators that never appeared in the recording
 *  D8  (warning) recorded actions the rail leaves out
 *  D9  dialogs: declared exactly where one appeared, answered the way the author answered it
 *  D10 (warning) steps marked `added`: not in the recording, shown to the author (limits: R21)
 */
import type { Diagnostic } from '../spec/check.js';
import { type CompiledRail, DEFAULT_IDEMPOTENCY_WINDOW_MS } from '../spec/compile.js';
import { normalize } from '../spec/normalize.js';
import { compileRailRegex } from '../spec/regex.js';
import { render, templateValue } from '../spec/template.js';
import { type Locator, LOCATOR_PRIMARY_KEYS, type ParamSchema, type Risk, type Step, actionOf, maxRisk, riskRank } from '../spec/types.js';
import { isWriteMethod } from '../http.js';
import { MUTATION_WINDOW_MS, buildRail, isMutating } from './build.js';
import type { RecordedAction, Recording } from './record.js';

export interface DraftMeta {
  name: string;
  risk: Risk;
  allowed_origins: string[];
  auth_profile?: string;
  /** Site code from `record --site` (bundles recorded before the site table have none). */
  site?: string;
}

export interface GroundingResult {
  diagnostics: Diagnostic[];
  /** For each rail step: index into recording.actions, or null (assert / wait_for / ungrounded). */
  mapping: Array<number | null>;
  /** Parameter values reconstructed from the recording. */
  samples: Record<string, unknown>;
}

const TEMPLATE = /\{\{([a-z][a-z0-9_]*)\}\}/g;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
type Samples = Record<string, unknown>;
type Ctx = 'literal' | 'url' | 'css';

function parseSample(raw: string, schema: ParamSchema | undefined): unknown {
  switch (schema?.type) {
    case 'integer':
      return /^-?\d+$/.test(raw) ? Number(raw) : undefined;
    case 'boolean':
      return raw === 'true' ? true : raw === 'false' ? false : undefined;
    case 'number':
      return undefined; // R17: never templated
    default:
      return raw;
  }
}

/**
 * Solve `template` = `actual`: parameters already in `samples` are substituted, the others become
 * capture groups. Returns the extended samples, or null when no assignment makes them equal.
 */
export function unify(template: string, actual: string, ctx: Ctx, samples: Samples, params: Record<string, ParamSchema>): Samples | null {
  const order: string[] = [];
  let re = '^';
  let last = 0;
  for (const m of template.matchAll(TEMPLATE)) {
    re += escapeRe(template.slice(last, m.index));
    const name = m[1] as string;
    if (name in samples) {
      const v = templateValue(samples[name]);
      re += escapeRe(ctx === 'url' ? encodeURIComponent(v) : v);
    } else if (order.includes(name)) {
      re += `\\${order.indexOf(name) + 1}`;
    } else {
      order.push(name);
      re += ctx === 'url' ? '([^/?#&=]+?)' : ctx === 'css' ? '(\\d+)' : '([\\s\\S]+?)';
    }
    last = (m.index as number) + m[0].length;
  }
  re += `${escapeRe(template.slice(last))}$`;
  const m = new RegExp(re, 'u').exec(actual);
  if (!m) return null;
  const out = { ...samples };
  for (const [i, name] of order.entries()) {
    let raw = m[i + 1] as string;
    if (ctx === 'url') {
      try {
        raw = decodeURIComponent(raw);
      } catch {
        return null;
      }
    }
    const v = parseSample(raw, params[name]);
    if (v === undefined) return null;
    out[name] = v;
  }
  return out;
}

/** Same locator (including its exactness), parameters solved against the candidate's literal strings. */
function unifyLocator(rail: Locator, cand: Locator, samples: Samples, params: Record<string, ParamSchema>): Samples | null {
  if ((rail.exact ?? true) !== (cand.exact ?? true)) return null;
  const keys = (l: Locator) => [...LOCATOR_PRIMARY_KEYS, 'name' as const].filter((k) => l[k] !== undefined);
  const rk = keys(rail);
  if (rk.join() !== keys(cand).join()) return null;
  let s: Samples | null = samples;
  for (const k of rk) {
    s = unify(rail[k] as string, cand[k] as string, k === 'css' ? 'css' : 'literal', s, params);
    if (!s) return null;
  }
  if (!!rail.within !== !!cand.within) return null;
  return rail.within && cand.within ? unifyLocator(rail.within, cand.within, s, params) : s;
}

function locatorOf(step: Step): Locator | undefined {
  const k = actionOf(step);
  const v = (step as unknown as Record<string, unknown>)[k];
  return v && typeof v === 'object' && k !== 'wait_for' && k !== 'assert' ? (v as Locator) : undefined;
}

const RECORDED_KIND: Partial<Record<string, RecordedAction['kind']>> = {
  goto: 'goto', click: 'click', dblclick: 'dblclick', hover: 'hover', fill: 'fill', clear: 'fill', select: 'select', check: 'check', uncheck: 'uncheck', press: 'press', upload: 'upload',
};

// ---- risk floor from what the recording shows (only ever raises the risk; never lowered by the agent)

/** Words in a request URL that name a deletion (WordPress: action=trash&_wpnonce=…, /posts/3/delete …). */
const DESTRUCTIVE_WORDS = new Set(['delete', 'trash', 'destroy', 'purge', 'remove', 'erase', 'wipe', 'drop']);
/** Query parameters that carry an anti-CSRF token: a GET with one is usually meant to change something. */
const NONCE_PARAM = /^(?:_?wpnonce|nonce|_?csrf(?:_?token)?|csrfmiddlewaretoken|_token|authenticity_token|xsrf(?:_?token)?)$/i;

function urlWords(u: URL): string[] {
  const parts = [u.pathname, ...[...u.searchParams].flat()];
  return parts.flatMap((p) => p.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/)).filter(Boolean);
}

export interface RiskEvidence {
  risk: Risk;
  /** What in the recording asks for it, e.g. "POST /wp-admin/post.php". */
  reason: string;
}

/** The lowest risk one recorded action asks for, with the reason; undefined = nothing seen. */
export function riskOfAction(a: RecordedAction): RiskEvidence | undefined {
  let best: RiskEvidence | undefined;
  const raise = (risk: Risk, reason: string) => {
    if (!best || riskRank(risk) > riskRank(best.risk)) best = { risk, reason };
  };
  if (a.kind === 'upload') raise('write', '上传了文件');
  for (const r of a.responses) {
    if (r.at - a.at > MUTATION_WINDOW_MS) continue;
    let u: URL;
    try {
      u = new URL(r.url);
    } catch {
      continue;
    }
    const what = `${r.method} ${u.origin}${u.pathname}`;
    const destructive = r.method === 'DELETE' || urlWords(u).some((w) => DESTRUCTIVE_WORDS.has(w));
    const write = isWriteMethod(r.method);
    const nonce = !write && [...u.searchParams.keys()].some((k) => NONCE_PARAM.test(k));
    if ((write || nonce) && destructive) raise('destructive', `发出了 ${what}（像是删除操作）`);
    else if (write) raise('write', `发出了 ${what}`);
    else if (nonce) raise('write', `发出了带防伪令牌的 ${what}（这类 GET 通常会改动数据）`);
  }
  return best;
}

/** The lowest risk a set of recorded actions asks for: the system's floor; the rail may only be riskier. */
export function riskFloor(actions: Array<{ a: RecordedAction; i: number }>): { risk: Risk; reasons: string[] } {
  let risk: Risk = 'read';
  const reasons: string[] = [];
  for (const { a, i } of actions) {
    const e = riskOfAction(a);
    if (!e) continue;
    if (riskRank(e.risk) > riskRank(risk)) risk = e.risk;
    reasons.push(`${e.risk}：第 ${i + 1} 个录制操作${e.reason}`);
  }
  return { risk, reasons };
}

/**
 * The floor for a whole recording: what its actions sent, the person's marks (Alt+Shift+W / D) and, when given,
 * the risk set when recording. Only ever raises.
 */
export function recordingFloor(recording: Recording, setAtRecording?: Risk): { risk: Risk; reasons: string[] } {
  const floor = riskFloor(recording.actions.map((a, i) => ({ a, i })).filter(({ a }) => a.kind !== 'extract'));
  for (const m of recording.marks ?? []) {
    floor.risk = maxRisk(floor.risk, m.risk);
    floor.reasons.push(`${m.risk}：你在录制时标注（${m.afterStep ? `第 ${m.afterStep} 步之后` : '开始时'}）`);
  }
  if (setAtRecording && riskRank(setAtRecording) > riskRank(floor.risk)) {
    floor.risk = setAtRecording;
    floor.reasons.unshift(`${setAtRecording}：录制时指定`);
  }
  return floor;
}

/** Try to explain `step` with recorded action `a`; returns extended samples or a reason. */
function matchStep(step: Step, a: RecordedAction, base: string, samples: Samples, params: Record<string, ParamSchema>): Samples | { reason: 'D3' | 'D4'; message: string } {
  const k = actionOf(step);
  const s = step as unknown as Record<string, unknown>;
  let out: Samples | null = samples;

  if (k === 'goto') {
    const t = s.goto as string;
    const recorded = new URL(a.url as string);
    const actual = t.startsWith('/') && recorded.origin === base ? `${recorded.pathname}${recorded.search}${recorded.hash}` : recorded.href;
    out = unify(t, actual, 'url', samples, params);
    return out ?? { reason: 'D4', message: `goto 地址与录制的不一致（录制的是 ${actual}）` };
  }

  // locator first: every acting step other than goto has one
  const loc = locatorOf(step) as Locator;
  let found: Samples | null = null;
  for (const c of a.candidates) {
    if (!c.unique) continue;
    found = unifyLocator(loc, c.locator, samples, params);
    if (found) break;
  }
  if (!found) return { reason: 'D3', message: '定位器不在该录制操作的唯一候选中（候选见 recording.json）' };
  out = found;

  if (k === 'fill') {
    const v = s.value as string;
    if (a.sensitive) {
      const m = /^\{\{([a-z][a-z0-9_]*)\}\}$/.exec(v);
      if (!m || params[m[1] as string]?.['x-sensitive'] !== true) {
        return { reason: 'D4', message: '录制的是密码类输入：value 必须只是一个声明了 x-sensitive 的参数' };
      }
      return out;
    }
    if (a.value === '') return { reason: 'D4', message: '录制时这里被清空了，应使用 clear 步骤' };
    const u = unify(v, a.value as string, 'literal', out, params);
    return u ?? { reason: 'D4', message: '填写的值与录制的不一致（字面量不同，或参数与其他步骤推出的值冲突）' };
  }
  if (k === 'clear' && a.value !== '') return { reason: 'D4', message: '录制时这里填写了内容，不是清空' };
  if (k === 'select') {
    const u = unify(s.option as string, a.option as string, 'literal', out, params);
    return u ?? { reason: 'D4', message: '选择的选项与录制的不一致' };
  }
  if (k === 'press' && s.key !== a.key) return { reason: 'D4', message: `录制的按键是 ${a.key}` };
  if (k === 'upload') {
    const files = s.files as string[];
    const recorded = a.files ?? [];
    if (files.length !== recorded.length) return { reason: 'D4', message: `录制时上传了 ${recorded.length} 个文件` };
    for (const [j, f] of files.entries()) {
      const u = unify(f, recorded[j] as string, 'literal', out, params);
      if (!u) return { reason: 'D4', message: '上传的文件名与录制的不一致' };
      out = u;
    }
  }
  return out;
}

const CHOICE = { accept: '确定', dismiss: '取消' } as const;

/** D9: the step's `dialog` must match what happened while recording. */
function checkDialog(
  step: Step, a: RecordedAction, path: string, samples: Samples, params: Record<string, ParamSchema>,
  err: (rule: string, path: string, message: string) => void, warn: (rule: string, path: string, message: string) => void,
): Samples {
  const recorded = a.dialogs[0];
  const d = step.dialog;
  if (!recorded) {
    if (d) err('D9', `${path}/dialog`, '录制时这一步没有弹出对话框');
    return samples;
  }
  if (!d) {
    err('D9', path, `录制时这一步弹出了 ${recorded.type} 对话框；不声明 dialog 的话，执行时会以 DIALOG_UNEXPECTED 停下`);
    return samples;
  }
  if (d.type !== recorded.type) err('D9', `${path}/dialog/type`, `录制时弹出的是 ${recorded.type} 对话框`);
  if (!recorded.action) {
    warn('D9', `${path}/dialog/action`, '录制结束时这个对话框还没有被回答，无法核对 action');
  } else if (d.action !== recorded.action) {
    err('D9', `${path}/dialog/action`, `录制时作者选择的是"${CHOICE[recorded.action]}"（${recorded.action}）`);
  }
  let out = samples;
  if (d.message_contains !== undefined) {
    // the declared text must occur in the recorded message (parameters may stand for recorded values)
    const msg = normalize(recorded.message);
    const t = normalize(d.message_contains);
    const u = unifyContained(t, msg, out, params);
    if (!u) err('D9', `${path}/dialog/message_contains`, '不是录制到的对话框提示文字的一部分');
    else out = u;
  }
  if (d.prompt_text !== undefined) {
    const u = recorded.promptText !== undefined ? unify(d.prompt_text, recorded.promptText, 'literal', out, params) : null;
    if (!u) err('D9', `${path}/dialog/prompt_text`, '与录制时在对话框中输入的内容不一致');
    else out = u;
  }
  return out;
}

const PRE = 'zz_pagerail_pre';
const POST = 'zz_pagerail_post';
const PAD = String.fromCharCode(1);

/** `template` (with parameters) occurs somewhere inside `text`: unify it with free text on both sides. */
function unifyContained(template: string, text: string, samples: Samples, params: Record<string, ParamSchema>): Samples | null {
  if (!template.includes('{{')) return text.includes(template) ? samples : null;
  const u = unify(`{{${PRE}}}${template}{{${POST}}}`, `${PAD}${text}${PAD}`, 'literal', samples, params);
  if (!u) return null;
  const { [PRE]: _a, [POST]: _b, ...rest } = u;
  return rest;
}

function sameLocator(a: Locator, b: Locator): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function checkGrounding(rail: CompiledRail, rec: Recording, meta: DraftMeta): GroundingResult {
  const doc = rail.doc;
  const params = doc.params.properties;
  const diagnostics: Diagnostic[] = [];
  const err = (rule: string, path: string, message: string) => diagnostics.push({ rule, level: 'error', path, message });
  const warn = (rule: string, path: string, message: string) => diagnostics.push({ rule, level: 'warning', path, message });

  // ---- D1 fixed fields
  if (doc.name !== meta.name) err('D1', '/name', `name 必须是 "${meta.name}"`);
  if (meta.site && doc.site !== meta.site) err('D1', '/site', `site 必须是 ${meta.site}`);
  if (JSON.stringify(doc.allowed_origins) !== JSON.stringify(meta.allowed_origins)) {
    err('D1', '/allowed_origins', `allowed_origins 由录制时的命令行决定，必须是 ${JSON.stringify(meta.allowed_origins)}`);
  }
  if ((doc.auth_profile ?? null) !== (meta.auth_profile ?? null)) err('D1', '/auth_profile', `auth_profile 必须是 ${meta.auth_profile ?? '（不设置）'}`);
  if (riskRank(doc.risk) < riskRank(meta.risk)) err('D1', '/risk', `risk 只能保持或调高，不能低于录制时指定的 ${meta.risk}`);

  // ---- D2–D5 steps ↔ recorded actions, in order
  const base = meta.allowed_origins[0] as string;
  const recorded = rec.actions.map((a, i) => ({ a, i })).filter(({ a }) => a.kind !== 'extract');
  const mapping: Array<number | null> = [];
  const used = new Set<number>();
  let samples: Samples = {};
  let cursor = 0;

  doc.steps.forEach((step, si) => {
    const path = `/steps/${si}`;
    const k = actionOf(step);
    if (k === 'assert' || k === 'wait_for') return void mapping.push(null);
    if (step.added) {
      // not checked against the recording; R21 limits what it may be, and every run blocks its write requests
      warn('D10', path, `补充的步骤（录制中没有）：${step.description ?? k}。须事先得到作者同意；执行时这一步不能发出写请求，启用前须在当前版本上试跑成功`);
      return void mapping.push(null);
    }
    const kind = RECORDED_KIND[k];
    if (!kind) {
      err('D2', path, `${k} 步骤没有对应的录制操作；录制包里的 rail 只能使用录制到的操作（custom 等需人工另行添加）`);
      return void mapping.push(null);
    }
    let firstReason: { reason: 'D3' | 'D4'; message: string; at: number } | undefined;
    for (let j = cursor; j < recorded.length; j++) {
      const { a, i } = recorded[j] as { a: RecordedAction; i: number };
      if (a.kind !== kind) continue;
      const r = matchStep(step, a, base, samples, params);
      if ('reason' in r) {
        firstReason ??= { ...(r as { reason: 'D3' | 'D4'; message: string }), at: i + 1 };
        continue;
      }
      samples = r;
      mapping.push(i);
      used.add(i);
      cursor = j + 1;
      samples = checkDialog(step, a, path, samples, params, err, warn);
      if (riskRank(doc.risk) > 0 && isMutating(a) && !step.commit) {
        err('D5', `${path}/commit`, `对应的录制操作（第 ${i + 1} 个）发出过写请求，这一步必须标 commit: true`);
      }
      return;
    }
    mapping.push(null);
    if (k === 'hover') return void warn('D2', path, '录制中没有对应的悬停操作，未经核对：请在试跑中确认它不会改动数据');
    if (firstReason) err(firstReason.reason, path, `第 ${firstReason.at} 个录制操作：${firstReason.message}`);
    else err('D2', path, `录制中（按顺序，在上一步对应的操作之后）没有可对应的 ${kind} 操作`);
  });

  // ---- D6 recorded values vs the agent's parameter constraints
  const probe = structuredClone(samples);
  if (!rail.validateParams(probe)) {
    for (const e of rail.validateParams.errors ?? []) {
      if (e.keyword === 'required') continue;
      const name = e.instancePath.split('/')[1] ?? '';
      if (!(name in samples)) continue;
      err('D6', `/params/properties/${name}`, `录制时的值不满足参数约束（${e.keyword}）：约束要能接受真实的输入`);
    }
  }
  for (const name of doc.params.required ?? []) {
    if (!(name in samples) && params[name]?.default === undefined) {
      warn('D6', `/params/properties/${name}`, '这个参数没能从录制中还原出取值，无法核对它的约束');
    }
  }

  // ---- D7 output locators
  const known = rec.actions.flatMap((a) => [...a.candidates.map((c) => c.locator), ...a.statuses.map((s) => s.pick.locator)]);
  for (const [name, ex] of Object.entries(doc.output ?? {})) {
    if (ex.from === 'list') {
      warn('D7', `/output/${name}`, '列表输出无法通过录制核对，请试跑确认');
      continue;
    }
    const loc = 'locator' in ex ? ex.locator : undefined;
    if (loc && !known.some((k) => sameLocator(k, loc))) warn('D7', `/output/${name}`, '这个定位器没有在录制中出现过，请试跑确认');
  }

  // ---- D8 recorded actions left out
  for (const { a, i } of recorded) {
    if (used.has(i)) continue;
    warn('D8', '/steps', `第 ${i + 1} 个录制操作（${a.kind}）没有出现在 rail 中${isMutating(a) ? '；它发出过写请求' : ''}`);
  }

  // ---- D11 risk floor: what the recorded actions the rail uses actually sent
  const floor = riskFloor(recorded.filter(({ i }) => used.has(i)));
  if (riskRank(doc.risk) < riskRank(floor.risk)) {
    err('D11', '/risk', `录制显示这些步骤至少是 ${floor.risk}，risk 不能更低（${floor.reasons.filter((r) => r.startsWith(floor.risk)).join('；')}）`);
  }

  // ---- D12 the recorder's evidence and duplicate protection are the floor: may be tightened, not loosened
  if (riskRank(doc.risk) > 0) checkFloorKept(rail, rec, meta, samples, err);

  return { diagnostics, mapping, samples };
}

/** A URL on the site nothing should ever match: a pattern that matches it proves nothing. */
const PROBE_PATH = '/zq__pagerail_probe__zq';

function checkFloorKept(
  rail: CompiledRail, rec: Recording, meta: DraftMeta, samples: Samples, err: (rule: string, path: string, message: string) => void,
): void {
  const doc = rail.doc;
  if ((rail.idempotency?.windowMs ?? DEFAULT_IDEMPOTENCY_WINDOW_MS) < DEFAULT_IDEMPOTENCY_WINDOW_MS) {
    err('D12', '/idempotency/window', `重复调用保护的时间窗只能延长，不能短于默认的 ${DEFAULT_IDEMPOTENCY_WINDOW_MS / 60_000} 分钟`);
  }
  const last = doc.steps.map((s, i) => (s.commit ? i : -1)).filter((i) => i >= 0).at(-1);
  if (last === undefined) return; // R6 reports it
  const exp = doc.steps[last]?.expect ?? {};
  const path = `/steps/${last}/expect`;

  // every kind of evidence the recorder found must stay
  let baseline: Step | undefined;
  try {
    baseline = buildRail(rec, { name: meta.name, risk: doc.risk }).doc.steps.filter((s) => s.commit).at(-1);
  } catch {
    /* nothing recorded: D2 reports it */
  }
  const kinds = { response: '请求（response）', url_matches: '跳转后的地址（url_matches）', text: '状态提示文字（text）' } as const;
  for (const k of Object.keys(kinds) as Array<keyof typeof kinds>) {
    if (baseline?.expect?.[k] !== undefined && exp[k] === undefined) {
      err('D12', path, `录制推断出的成功证据「${kinds[k]}」不能去掉：可以改写得更严格，不能放宽`);
    }
  }

  // and no pattern so broad that any address on the site satisfies it
  const probe = `${meta.allowed_origins[0]}${PROBE_PATH}`;
  const tooBroad = (src: string | undefined) => {
    if (src === undefined) return false;
    try {
      return compileRailRegex(render(src, samples, 'literal')).test(probe);
    } catch {
      return false; // unrendered template or invalid regex: reported elsewhere
    }
  };
  if (tooBroad(exp.response?.url_matches)) err('D12', `${path}/response/url_matches`, '这个模式过于宽泛，网站上随便一个地址都能满足，不能证明操作成功');
  if (tooBroad(exp.url_matches)) err('D12', `${path}/url_matches`, '这个模式过于宽泛，网站上随便一个地址都能满足，不能证明操作成功');
}
