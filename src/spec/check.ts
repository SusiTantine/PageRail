/**
 * Static checks R1–R23 (rail-spec.md 8): one function per rule group, run in order by checkRail (RULES). Runs on a document that already passed the meta-schema.
 */
import { checkRegex, captureGroupCount } from './regex.js';
import { PARAM_REF, SNAKE_CASE, pathRefs, scanTemplate } from './template.js';
import {
  type ActionKey, type Expect, type Extractor, type Locator, type ParamSchema, type RailDoc, type ScalarExtractor, type Step,
  ADDED_STEP_ACTIONS, MAX_ADDED_STEPS, NON_ACTION_KEYS, STRONG_EVIDENCE_KEYS, actionOf, assertNever,
} from './types.js';

export type Level = 'error' | 'warning';
export interface Diagnostic {
  rule: string;
  level: Level;
  path: string;
  message: string;
}

export interface ActionInfo {
  mutates: boolean;
}

export interface CheckOptions {
  /** File name without directory, e.g. "wp_create_draft.rail.yaml" (R1). */
  fileName?: string;
  /** Registered custom actions (R15). */
  actions?: ReadonlyMap<string, ActionInfo>;
  /** Loaded auth profiles by name, or null to skip R11 / R23 (`check --no-profiles`). */
  profiles?: ReadonlyMap<string, { origin: string }> | null;
  /**
   * Level of R23 (the auth profile does not exist). 'warning' only where the rail can still be served and
   * the call itself reports that a login is needed (the MCP server and its hot reload); default 'error'.
   */
  missingProfile?: Level;
  /** The site table (sites.yaml); undefined skips R20 (rails compiled outside a rails directory, e.g. in tests). */
  sites?: ReadonlyMap<string, { origin: string; title: string }>;
}

type Ctx = 'url' | 'literal' | 'css' | 'none';
interface StringUse { path: string; ctx: Ctx; value: string }
interface RegexUse { path: string; src: string }
type Report = (rule: string, path: string, message: string) => void;

const ABSOLUTE_URL = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/**
 * State shared by the rules. Rules run in order (RULES); the early ones also collect what later ones check:
 * every string with the context it is rendered in (R4 / R17 / R22), every regex (R12), commit positions, origins.
 */
interface CheckContext {
  doc: RailDoc;
  opts: CheckOptions;
  err: Report;
  warn: Report;
  params: Record<string, ParamSchema>;
  required: Set<string>;
  strings: StringUse[];
  regexes: RegexUse[];
  /** goto origins, tested against allowed_origins once those are parsed (R5). */
  deferredGoto: Array<{ path: string; origin: string }>;
  usesCss: boolean;
  commitIdx: number[];
  firstCommit: number;
  origins: Set<string>;
  /** Parameters referenced by some template (R4). */
  used: Set<string>;
}

// ---------------------------------------------------------------- collectors

function str(c: CheckContext, path: string, ctx: Ctx, value: string | undefined): void {
  if (value !== undefined) c.strings.push({ path, ctx, value });
}

function collectLocator(c: CheckContext, loc: Locator, path: string): void {
  str(c, `${path}/name`, 'literal', loc.name);
  str(c, `${path}/label`, 'literal', loc.label);
  str(c, `${path}/text`, 'literal', loc.text);
  str(c, `${path}/placeholder`, 'literal', loc.placeholder);
  str(c, `${path}/alt`, 'literal', loc.alt);
  str(c, `${path}/title`, 'literal', loc.title);
  str(c, `${path}/has_text`, 'literal', loc.has_text);
  str(c, `${path}/role`, 'none', loc.role);
  str(c, `${path}/testid`, 'none', loc.testid);
  if (loc.css !== undefined) {
    c.usesCss = true;
    str(c, `${path}/css`, 'css', loc.css);
  }
  if (loc.within) collectLocator(c, loc.within, `${path}/within`);
  if (loc.frame) collectLocator(c, loc.frame, `${path}/frame`);
}

function collectExpect(c: CheckContext, e: Expect, path: string): void {
  if (e.response) {
    str(c, `${path}/response/url_matches`, 'none', e.response.url_matches);
    c.regexes.push({ path: `${path}/response/url_matches`, src: e.response.url_matches });
  }
  if (e.url_matches !== undefined) {
    str(c, `${path}/url_matches`, 'none', e.url_matches);
    c.regexes.push({ path: `${path}/url_matches`, src: e.url_matches });
  }
  if (e.text) {
    collectLocator(c, e.text.locator, `${path}/text/locator`);
    str(c, `${path}/text/equals`, 'literal', e.text.equals);
    str(c, `${path}/text/contains`, 'literal', e.text.contains);
  }
  str(c, `${path}/text_visible`, 'literal', e.text_visible);
  if (e.title) {
    str(c, `${path}/title/equals`, 'literal', e.title.equals);
    str(c, `${path}/title/contains`, 'literal', e.title.contains);
  }
  if (e.visible) collectLocator(c, e.visible, `${path}/visible`);
  if (e.hidden) collectLocator(c, e.hidden, `${path}/hidden`);
  if (e.value) {
    collectLocator(c, e.value.locator, `${path}/value/locator`);
    str(c, `${path}/value/equals`, 'literal', e.value.equals);
  }
  if (e.checked) collectLocator(c, e.checked.locator, `${path}/checked/locator`);
  if (e.enabled) collectLocator(c, e.enabled.locator, `${path}/enabled/locator`);
  if (e.attribute) {
    collectLocator(c, e.attribute.locator, `${path}/attribute/locator`);
    str(c, `${path}/attribute/name`, 'none', e.attribute.name);
    str(c, `${path}/attribute/equals`, 'literal', e.attribute.equals);
    if (e.attribute.matches !== undefined) {
      str(c, `${path}/attribute/matches`, 'none', e.attribute.matches);
      c.regexes.push({ path: `${path}/attribute/matches`, src: e.attribute.matches });
    }
  }
  if (e.count) collectLocator(c, e.count.locator, `${path}/count/locator`);
}

function collectAny(c: CheckContext, v: unknown, path: string): void {
  if (typeof v === 'string') str(c, path, 'literal', v);
  else if (Array.isArray(v)) v.forEach((x, i) => collectAny(c, x, `${path}/${i}`));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) collectAny(c, x, `${path}/${k}`);
}

function collectStep(c: CheckContext, step: Step, action: ActionKey, path: string): void {
  const s = step as unknown as Record<string, unknown>;
  switch (action) {
    case 'goto': {
      const target = s.goto as string;
      str(c, `${path}/goto`, 'url', target);
      checkGotoForm(c, target, `${path}/goto`);
      break;
    }
    case 'fill':
      collectLocator(c, s.fill as Locator, `${path}/fill`);
      str(c, `${path}/value`, 'literal', s.value as string);
      break;
    case 'select':
      collectLocator(c, s.select as Locator, `${path}/select`);
      str(c, `${path}/option`, 'literal', s.option as string);
      break;
    case 'wait_for': {
      const w = s.wait_for as { visible?: Locator; hidden?: Locator; url_matches?: string };
      if (w.visible) collectLocator(c, w.visible, `${path}/wait_for/visible`);
      if (w.hidden) collectLocator(c, w.hidden, `${path}/wait_for/hidden`);
      if (w.url_matches !== undefined) {
        str(c, `${path}/wait_for/url_matches`, 'none', w.url_matches);
        c.regexes.push({ path: `${path}/wait_for/url_matches`, src: w.url_matches });
      }
      break;
    }
    case 'assert':
      collectExpect(c, s.assert as Expect, `${path}/assert`);
      break;
    case 'custom':
      collectAny(c, s.args, `${path}/args`);
      break;
    case 'upload':
      collectLocator(c, s.upload as Locator, `${path}/upload`);
      (s.files as string[]).forEach((f, j) => str(c, `${path}/files/${j}`, 'literal', f));
      break;
    case 'go_back':
    case 'reload':
      break;
    case 'check':
    case 'uncheck':
    case 'click':
    case 'dblclick':
    case 'hover':
    case 'clear':
    case 'press':
      collectLocator(c, s[action] as Locator, `${path}/${action}`);
      break;
    default:
      assertNever(action, 'step action');
  }
  str(c, `${path}/description`, 'none', step.description);
}

/** R5, the form of a goto target; its origin is tested once allowed_origins are parsed. */
function checkGotoForm(c: CheckContext, target: string, path: string): void {
  if (target.startsWith('//')) return c.err('R5', path, '不支持协议相对 URL（//host/…），请写相对路径或完整 URL');
  if (!ABSOLUTE_URL.test(target)) {
    if (!target.startsWith('/')) c.err('R5', path, '相对路径必须以 "/" 开头');
    return;
  }
  // absolute URL: scheme://host[:port] must be static and allowlisted
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*)/.exec(target);
  const originPart = m?.[1] ?? target;
  if (originPart.includes('{{')) return c.err('R5', path, '绝对 URL 的 scheme/host/port 部分不能使用模板');
  let origin: string;
  try {
    origin = new URL(originPart).origin;
  } catch {
    return c.err('R5', path, `"${target}" 不是合法的 URL`);
  }
  c.deferredGoto.push({ path, origin });
}

// ---------------------------------------------------------------- rules, in order

/** R2 / R3: parameter names and bounds. */
function ruleParams(c: CheckContext): void {
  for (const r of c.required) if (!(r in c.params)) c.err('R2', '/params/required', `required 引用了未声明的参数 "${r}"`);
  for (const [name, p] of Object.entries(c.params)) {
    const path = `/params/properties/${name}`;
    if (!SNAKE_CASE.test(name)) c.err('R2', path, `参数名 "${name}" 须为 snake_case 且不以 "_" 开头`);
    checkParamBounds(name, p, path, c.err);
    if (p.pattern !== undefined) c.regexes.push({ path: `${path}/pattern`, src: p.pattern });
  }
}

/** Walk the steps: collect strings and regexes, goto form (R5), response and dialog only on actions (R14 / R18). */
function ruleSteps(c: CheckContext): void {
  c.doc.steps.forEach((step, i) => {
    const path = `/steps/${i}`;
    const action = actionOf(step);
    collectStep(c, step, action, path);
    if (step.commit) c.commitIdx.push(i);
    if (step.expect) collectExpect(c, step.expect, `${path}/expect`);

    const hasResponse = Boolean(step.expect?.response) || (action === 'assert' && Boolean((step as { assert: Expect }).assert.response));
    if (hasResponse && NON_ACTION_KEYS.includes(action)) {
      c.err('R14', path, `"${action}" 步骤没有浏览器动作，不能使用 response 期望`);
    }
    if (step.dialog) {
      if (NON_ACTION_KEYS.includes(action)) c.err('R18', `${path}/dialog`, `"${action}" 步骤没有浏览器动作，不会弹出对话框`);
      str(c, `${path}/dialog/message_contains`, 'literal', step.dialog.message_contains);
      str(c, `${path}/dialog/prompt_text`, 'literal', step.dialog.prompt_text);
    }
  });
  c.firstCommit = c.commitIdx.length ? Math.min(...c.commitIdx) : Infinity;
}

/** R5: allowed_origins are plain http(s) origins; every goto stays inside them. */
function ruleOrigins(c: CheckContext): void {
  c.doc.allowed_origins.forEach((o, i) => {
    const path = `/allowed_origins/${i}`;
    if (o.includes('{{')) return c.err('R5', path, 'allowed_origins 中不能使用模板');
    let u: URL;
    try {
      u = new URL(o);
    } catch {
      return c.err('R5', path, `"${o}" 不是合法的 URL`);
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return c.err('R5', path, `"${o}" 必须是 http 或 https`);
    if (u.origin !== o) return c.err('R5', path, `"${o}" 必须是纯 origin（scheme://host[:port]，不带路径或结尾斜杠），应为 "${u.origin}"`);
    c.origins.add(u.origin);
  });
  for (const g of c.deferredGoto) {
    if (!c.origins.has(g.origin)) c.err('R5', g.path, `goto 的 origin "${g.origin}" 不在 allowed_origins 中`);
  }
}

/** R6 / R7 / R13: the first commit step marks where side effects may begin; the last one must prove success. */
function ruleCommits(c: CheckContext): void {
  const { doc, commitIdx } = c;
  if (doc.risk === 'read') {
    for (const i of commitIdx) c.err('R6', `/steps/${i}/commit`, 'read rail 不得有 commit 步骤');
  } else if (commitIdx.length === 0) {
    c.err('R6', '/steps', `${doc.risk} rail 至少需要一个 commit: true 步骤`);
  }
  const lastCommit = commitIdx.at(-1);
  if (lastCommit !== undefined) {
    const e = doc.steps[lastCommit]?.expect;
    if (!e) {
      c.err('R7', `/steps/${lastCommit}`, '最后一个 commit 步骤必须有 expect，用来证明操作确实成功');
    } else if (!STRONG_EVIDENCE_KEYS.some((k) => e[k] !== undefined)) {
      c.err('R13', `/steps/${lastCommit}/expect`, '最后一个 commit 步骤的 expect 至少需要一项强证据：response、url_matches 或 text');
    }
  }
}

/** R15 / R16: custom actions. */
function ruleCustom(c: CheckContext): void {
  c.doc.steps.forEach((step, i) => {
    if (!('custom' in step)) return;
    const path = `/steps/${i}/custom`;
    c.warn('R16', path, `使用了自定义动作 "${step.custom}"，请审阅其实现`);
    const info = c.opts.actions?.get(step.custom);
    if (!info) return c.err('R15', path, `自定义动作 "${step.custom}" 未注册`);
    if (info.mutates) {
      if (c.doc.risk === 'read') c.err('R15', path, `会改动数据的自定义动作 "${step.custom}" 不能用于 read rail`);
      else if (!step.commit && i < c.firstCommit) {
        c.err('R15', path, `会改动数据的自定义动作 "${step.custom}" 所在步骤须标 commit: true，或位于第一个 commit 步骤之后`);
      }
    }
  });
}

/** R19: uploads send a local file to the site. */
function ruleUploads(c: CheckContext): void {
  c.doc.steps.forEach((step, i) => {
    if (!('upload' in step)) return;
    const path = `/steps/${i}/upload`;
    if (c.doc.risk === 'read') c.err('R19', path, 'upload 会把本地文件发送到网站，不能用于 read rail');
    else if (!step.commit && i < c.firstCommit) c.err('R19', path, 'upload 步骤须标 commit: true，或位于第一个 commit 步骤之后');
    for (const [j, f] of (step.files as string[]).entries()) {
      const literal = f.replace(PARAM_REF, 'x');
      if (/[\\/]|^\.\.?$|\0/.test(literal)) c.err('R19', `/steps/${i}/files/${j}`, '文件名只能是上传目录里的文件名，不能包含路径');
    }
  });
}

/** R21: steps added without a recorded counterpart. */
function ruleAdded(c: CheckContext): void {
  const addedIdx: number[] = [];
  c.doc.steps.forEach((step, i) => {
    if (!step.added) return;
    const path = `/steps/${i}`;
    const action = actionOf(step);
    if (action === 'assert' || action === 'wait_for') {
      return c.err('R21', `${path}/added`, `"${action}" 步骤不操作页面，本来就不需要对应录制操作，不要标 added`);
    }
    addedIdx.push(i);
    if (!ADDED_STEP_ACTIONS.includes(action)) c.err('R21', path, `补充的步骤（added）不能使用 "${action}"，只能用 ${ADDED_STEP_ACTIONS.join('、')}`);
    if (step.commit) c.err('R21', `${path}/commit`, '补充的步骤（added）不能是 commit 步骤：会改动数据的操作必须来自录制');
    if (step.dialog) c.err('R21', `${path}/dialog`, '补充的步骤（added）不能声明 dialog：确认框类操作必须来自录制');
    if (!step.description?.trim()) c.err('R21', `${path}/description`, '补充的步骤（added）须在 description 里写明为什么补这一步');
  });
  if (addedIdx.length > MAX_ADDED_STEPS) {
    c.err('R21', '/steps', `补充的步骤（added）最多 ${MAX_ADDED_STEPS} 个，当前 ${addedIdx.length} 个；缺得多时请重新录制`);
  }
}

/** R8: output fields (also collects their locators and regexes). */
function ruleOutput(c: CheckContext): void {
  for (const [name, ex] of Object.entries(c.doc.output ?? {})) checkExtractor(c, name, ex, `/output/${name}`, false);
}

function checkExtractor(c: CheckContext, name: string, ex: Extractor, path: string, inList: boolean): void {
  if (!SNAKE_CASE.test(name)) c.err('R8', path, `输出字段名 "${name}" 须为 snake_case`);
  if (name.endsWith('_truncated')) c.err('R8', path, `输出字段名不能以 "_truncated" 结尾（保留给截断标记）`);
  if (ex.from === 'list') {
    collectLocator(c, ex.each, `${path}/each`);
    for (const [fname, f] of Object.entries(ex.fields)) checkExtractor(c, fname, f, `${path}/fields/${fname}`, true);
    return;
  }
  const f = ex as ScalarExtractor;
  const type = f.type ?? (f.from === 'count' ? 'integer' : 'string');
  if (f.from === 'count' && type !== 'integer') c.err('R8', `${path}/type`, 'count 提取器的类型只能是 integer');
  if (type === 'string' && f.maxLength === undefined) c.err('R8', path, 'string 类型的输出字段必须声明 maxLength');
  if ((f.from === 'text' || f.from === 'attribute') && !f.locator && !inList) {
    c.err('R8', path, `"${f.from}" 提取器只有在 list 的 fields 中才能省略 locator（表示行本身）`);
  }
  if ('locator' in f && f.locator) collectLocator(c, f.locator, `${path}/locator`);
  const capture = f.from === 'url' || f.from === 'attribute' ? f.capture : undefined;
  if (capture !== undefined) {
    c.regexes.push({ path: `${path}/capture`, src: capture });
    try {
      const n = captureGroupCount(capture);
      if (n !== 1) c.err('R8', `${path}/capture`, `capture 正则必须恰好有一个捕获组（当前 ${n} 个）`);
    } catch {
      /* invalid regex is reported by R12 */
    }
  }
  if (f.pattern !== undefined) c.regexes.push({ path: `${path}/pattern`, src: f.pattern });
}

/** R4 / R17: every template refers to a declared, always-present parameter that fits where it is rendered. */
function ruleTemplates(c: CheckContext): void {
  const { params, required, used } = c;
  for (const s of c.strings) {
    const scan = scanTemplate(s.value);
    if (scan.malformed) c.err('R4', s.path, `模板写法不合法："${scan.malformed}"，只支持 {{param_name}}`);
    for (const ref of scan.refs) {
      used.add(ref);
      const p = params[ref];
      if (s.ctx === 'none') {
        c.err('R4', s.path, `此处不允许使用模板 {{${ref}}}`);
        continue;
      }
      if (!p) {
        c.err('R4', s.path, `模板引用了未声明的参数 "${ref}"`);
        continue;
      }
      if (!required.has(ref) && p.default === undefined) {
        c.err('R4', s.path, `模板引用的参数 "${ref}" 必须在 required 中或声明 default`);
      }
      if (p.type === 'number') c.err('R17', s.path, `number 类型参数 "${ref}" 不能用于模板`);
      if (s.ctx === 'css' && (p.type !== 'integer' || (p.minimum ?? -1) < 0)) {
        c.err('R4', s.path, `css 定位器中只能插入 minimum ≥ 0 的 integer 参数，"${ref}" 不满足`);
      }
    }
  }
  for (const [i, k] of (c.doc.idempotency?.key ?? []).entries()) {
    const path = `/idempotency/key/${i}`;
    const scan = scanTemplate(k);
    if (scan.malformed) c.err('R4', path, `模板写法不合法："${scan.malformed}"`);
    for (const ref of scan.refs) {
      used.add(ref);
      const p = params[ref];
      if (!p) c.err('R4', path, `幂等键引用了未声明的参数 "${ref}"`);
      else if (!required.has(ref) && p.default === undefined) {
        c.err('R4', path, `幂等键引用的参数 "${ref}" 必须在 required 中或声明 default`);
      }
    }
  }
}

/** R22: free text where it decides what is visited or acted on. */
function ruleFreeText(c: CheckContext): void {
  const free = (p: ParamSchema | undefined) => p?.type === 'string' && p.enum === undefined && p.pattern === undefined;
  const flagged = new Set<string>();
  for (const s of c.strings) {
    if (s.ctx !== 'url' && !/\/(?:locator|within|click|fill|select|check|uncheck|hover|press|upload|clear)\b/.test(s.path)) continue;
    // in a URL only the path decides which page is visited; query values are encoded and stay values
    for (const ref of s.ctx === 'url' ? pathRefs(s.value) : scanTemplate(s.value).refs) {
      if (!free(c.params[ref]) || flagged.has(`${ref} ${s.ctx}`)) continue;
      flagged.add(`${ref} ${s.ctx}`);
      c.warn('R22', s.path, s.ctx === 'url'
        ? `自由文本参数 "${ref}" 进入了 URL 路径：调用方能借它改变访问的页面，请用 pattern 或 enum 限定格式`
        : `自由文本参数 "${ref}" 决定操作哪个元素：调用方能借它指向页面上别的元素，请用 pattern 或 enum 限定格式`);
    }
  }
}

/** R4: declared but never used. */
function ruleUnusedParams(c: CheckContext): void {
  for (const name of Object.keys(c.params)) {
    if (!c.used.has(name)) c.warn('R4', `/params/properties/${name}`, `参数 "${name}" 声明了但没有被使用`);
  }
}

/** R9 / R10. */
function ruleAdvice(c: CheckContext): void {
  if (c.usesCss) c.warn('R9', '/', '使用了 css 定位器：对样式改版更脆弱，优先使用 role / label / testid');
  if (c.doc.risk === 'read' && c.doc.idempotency) c.warn('R10', '/idempotency', 'read rail 的 idempotency 将被忽略');
}

/**
 * R11's test: why a profile may not be used by a rail with these allowed origins, or undefined if it may.
 * Also run when a call loads a profile that did not exist at startup (runtime.ts profileResolver).
 */
export function profileOriginProblem(name: string, origin: string, allowedOrigins: Iterable<string>): string | undefined {
  for (const o of allowedOrigins) if (o === origin) return undefined;
  return `profile "${name}" 的 origin "${origin}" 不在 allowed_origins 中`;
}

/** The command that creates profile `name` and logs in; `origin` is needed only while the profile does not exist. */
export const loginCommand = (name: string, origin?: string): string =>
  `pagerail login ${name}${origin ? ` --origin ${origin}` : ''}`;

/** R11: the auth profile's origin is allowed. R23: the profile exists (its level: opts.missingProfile). */
function ruleAuthProfile(c: CheckContext): void {
  const { doc, opts } = c;
  if (!doc.auth_profile || opts.profiles === null || opts.profiles === undefined) return;
  const prof = opts.profiles.get(doc.auth_profile);
  if (!prof) {
    const origin = (doc.site ? opts.sites?.get(doc.site)?.origin : undefined) ?? doc.allowed_origins[0];
    const report = opts.missingProfile === 'warning' ? c.warn : c.err;
    report('R23', '/auth_profile', `找不到 auth profile "${doc.auth_profile}"（~/.pagerail/profiles/${doc.auth_profile}.yaml）：`
      + `调用这个 rail 之前需要先运行 ${loginCommand(doc.auth_profile, origin)}`);
    return;
  }
  const problem = profileOriginProblem(doc.auth_profile, prof.origin, c.origins);
  if (problem) c.err('R11', '/auth_profile', problem);
}

/** R20: the site is in the site table, its origin is allowed, and the name carries its code. */
function ruleSite(c: CheckContext): void {
  const { doc, opts } = c;
  if (!opts.sites) return;
  if (!doc.site) {
    c.err('R20', '/site', `缺少 site：每个 rail 须声明所属站点（sites.yaml 中的代号），名称以"代号_"开头`);
    return;
  }
  const site = opts.sites.get(doc.site);
  if (!site) c.err('R20', '/site', `站点表 sites.yaml 中没有站点 "${doc.site}"：先登记站点（pagerail site put）`);
  else if (!c.origins.has(site.origin)) c.err('R20', '/site', `站点 "${doc.site}" 的地址 ${site.origin} 不在 allowed_origins 中`);
  if (!doc.name.startsWith(`${doc.site}_`)) c.err('R20', '/name', `rail 名须以站点代号开头："${doc.site}_…"`);
}

/** R12: every regex compiles with the u flag and has no catastrophic backtracking. */
function ruleRegexes(c: CheckContext): void {
  for (const r of c.regexes) {
    const problem = checkRegex(r.src);
    if (!problem) continue;
    if (problem.kind === 'invalid') c.err('R12', r.path, `正则无法以 u 标志编译：${problem.message}`);
    else if (problem.kind === 'unsafe') c.err('R12', r.path, '正则可能存在灾难性回溯（嵌套量词），请改写');
    else c.warn('R12', r.path, 'ReDoS 检测器无法分析该正则，请人工确认没有嵌套量词');
  }
}

/** R1: the file is named after the rail. */
function ruleFileName(c: CheckContext): void {
  const { doc, opts } = c;
  if (opts.fileName !== undefined && opts.fileName !== `${doc.name}.rail.yaml`) {
    c.err('R1', '/name', `文件名应为 "${doc.name}.rail.yaml"（当前为 "${opts.fileName}"）`);
  }
}

/**
 * The rules in the order they run. Collecting rules come before the rules that read what they collect:
 * ruleSteps and ruleOutput fill strings / regexes, ruleOrigins fills origins, ruleTemplates fills used.
 */
const RULES: ReadonlyArray<(c: CheckContext) => void> = [
  ruleParams, ruleSteps, ruleOrigins, ruleCommits, ruleCustom, ruleUploads, ruleAdded, ruleOutput,
  ruleTemplates, ruleFreeText, ruleUnusedParams, ruleAdvice, ruleAuthProfile, ruleSite, ruleRegexes, ruleFileName,
];

export function checkRail(doc: RailDoc, opts: CheckOptions = {}): Diagnostic[] {
  const out: Diagnostic[] = [];
  const c: CheckContext = {
    doc, opts,
    err: (rule, path, message) => out.push({ rule, level: 'error', path, message }),
    warn: (rule, path, message) => out.push({ rule, level: 'warning', path, message }),
    params: doc.params.properties,
    required: new Set(doc.params.required ?? []),
    strings: [], regexes: [], deferredGoto: [], usesCss: false,
    commitIdx: [], firstCommit: Infinity, origins: new Set(), used: new Set(),
  };
  for (const rule of RULES) rule(c);
  return out;
}

function checkParamBounds(
  name: string,
  p: ParamSchema,
  path: string,
  err: Report,
) {
  if (p.type === 'string') {
    if (p.maxLength === undefined) err('R3', path, `string 参数 "${name}" 必须声明 maxLength`);
    if (p.minLength !== undefined && p.maxLength !== undefined && p.minLength > p.maxLength) {
      err('R3', path, `参数 "${name}" 的 minLength 大于 maxLength`);
    }
  }
  if (p.type === 'integer') {
    if (p.minimum === undefined || p.maximum === undefined) {
      err('R3', path, `integer 参数 "${name}" 必须同时声明 minimum 和 maximum`);
    }
    for (const k of ['minimum', 'maximum'] as const) {
      const v = p[k];
      if (v !== undefined && !Number.isSafeInteger(v)) {
        err('R3', `${path}/${k}`, `integer 参数 "${name}" 的 ${k} 必须是 ±(2^53−1) 以内的整数`);
      }
    }
  }
  if (p.minimum !== undefined && p.maximum !== undefined && p.minimum > p.maximum) {
    err('R3', path, `参数 "${name}" 的 minimum 大于 maximum`);
  }
}
