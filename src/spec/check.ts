/**
 * Static checks R1–R17 (rail-spec.md 8). Runs on a document that already passed the meta-schema.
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
  /** Loaded auth profiles by name, or null to skip R11 (`check --no-profiles`). */
  profiles?: ReadonlyMap<string, { origin: string }> | null;
  /** The site table (sites.yaml); undefined skips R20 (rails compiled outside a rails directory, e.g. in tests). */
  sites?: ReadonlyMap<string, { origin: string; title: string }>;
}

type Ctx = 'url' | 'literal' | 'css' | 'none';
interface StringUse { path: string; ctx: Ctx; value: string }
interface RegexUse { path: string; src: string }

const ABSOLUTE_URL = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

export function checkRail(doc: RailDoc, opts: CheckOptions = {}): Diagnostic[] {
  const out: Diagnostic[] = [];
  const err = (rule: string, path: string, message: string) => out.push({ rule, level: 'error', path, message });
  const warn = (rule: string, path: string, message: string) => out.push({ rule, level: 'warning', path, message });

  const strings: StringUse[] = [];
  const regexes: RegexUse[] = [];
  /** goto origins, tested against allowed_origins once those are parsed (R5). */
  const deferredGoto: Array<{ path: string; origin: string }> = [];
  let usesCss = false;

  // ---------- collectors ----------
  const str = (path: string, ctx: Ctx, value: string | undefined) => {
    if (value !== undefined) strings.push({ path, ctx, value });
  };
  const locator = (loc: Locator, path: string) => {
    str(`${path}/name`, 'literal', loc.name);
    str(`${path}/label`, 'literal', loc.label);
    str(`${path}/text`, 'literal', loc.text);
    str(`${path}/placeholder`, 'literal', loc.placeholder);
    str(`${path}/alt`, 'literal', loc.alt);
    str(`${path}/title`, 'literal', loc.title);
    str(`${path}/has_text`, 'literal', loc.has_text);
    str(`${path}/role`, 'none', loc.role);
    str(`${path}/testid`, 'none', loc.testid);
    if (loc.css !== undefined) {
      usesCss = true;
      str(`${path}/css`, 'css', loc.css);
    }
    if (loc.within) locator(loc.within, `${path}/within`);
    if (loc.frame) locator(loc.frame, `${path}/frame`);
  };
  const expectation = (e: Expect, path: string) => {
    if (e.response) {
      str(`${path}/response/url_matches`, 'none', e.response.url_matches);
      regexes.push({ path: `${path}/response/url_matches`, src: e.response.url_matches });
    }
    if (e.url_matches !== undefined) {
      str(`${path}/url_matches`, 'none', e.url_matches);
      regexes.push({ path: `${path}/url_matches`, src: e.url_matches });
    }
    if (e.text) {
      locator(e.text.locator, `${path}/text/locator`);
      str(`${path}/text/equals`, 'literal', e.text.equals);
      str(`${path}/text/contains`, 'literal', e.text.contains);
    }
    str(`${path}/text_visible`, 'literal', e.text_visible);
    if (e.title) {
      str(`${path}/title/equals`, 'literal', e.title.equals);
      str(`${path}/title/contains`, 'literal', e.title.contains);
    }
    if (e.visible) locator(e.visible, `${path}/visible`);
    if (e.hidden) locator(e.hidden, `${path}/hidden`);
    if (e.value) {
      locator(e.value.locator, `${path}/value/locator`);
      str(`${path}/value/equals`, 'literal', e.value.equals);
    }
    if (e.checked) locator(e.checked.locator, `${path}/checked/locator`);
    if (e.enabled) locator(e.enabled.locator, `${path}/enabled/locator`);
    if (e.attribute) {
      locator(e.attribute.locator, `${path}/attribute/locator`);
      str(`${path}/attribute/name`, 'none', e.attribute.name);
      str(`${path}/attribute/equals`, 'literal', e.attribute.equals);
      if (e.attribute.matches !== undefined) {
        str(`${path}/attribute/matches`, 'none', e.attribute.matches);
        regexes.push({ path: `${path}/attribute/matches`, src: e.attribute.matches });
      }
    }
    if (e.count) locator(e.count.locator, `${path}/count/locator`);
  };
  const anyStrings = (v: unknown, path: string) => {
    if (typeof v === 'string') str(path, 'literal', v);
    else if (Array.isArray(v)) v.forEach((x, i) => anyStrings(x, `${path}/${i}`));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) anyStrings(x, `${path}/${k}`);
  };

  // ---------- R2 / R3: params ----------
  const params = doc.params.properties;
  const required = new Set(doc.params.required ?? []);
  for (const r of required) if (!(r in params)) err('R2', '/params/required', `required 引用了未声明的参数 "${r}"`);
  for (const [name, p] of Object.entries(params)) {
    const path = `/params/properties/${name}`;
    if (!SNAKE_CASE.test(name)) err('R2', path, `参数名 "${name}" 须为 snake_case 且不以 "_" 开头`);
    checkParamBounds(name, p, path, err);
    if (p.pattern !== undefined) regexes.push({ path: `${path}/pattern`, src: p.pattern });
  }

  // ---------- steps ----------
  const commitIdx: number[] = [];
  doc.steps.forEach((step, i) => {
    const path = `/steps/${i}`;
    const action = actionOf(step);
    collectStep(step, action, path);
    if (step.commit) commitIdx.push(i);
    if (step.expect) expectation(step.expect, `${path}/expect`);

    // R14: response only on action steps
    const hasResponse = Boolean(step.expect?.response) || (action === 'assert' && Boolean((step as { assert: Expect }).assert.response));
    if (hasResponse && NON_ACTION_KEYS.includes(action)) {
      err('R14', path, `"${action}" 步骤没有浏览器动作，不能使用 response 期望`);
    }
    // R18: a dialog is opened by an action
    if (step.dialog) {
      if (NON_ACTION_KEYS.includes(action)) err('R18', `${path}/dialog`, `"${action}" 步骤没有浏览器动作，不会弹出对话框`);
      str(`${path}/dialog/message_contains`, 'literal', step.dialog.message_contains);
      str(`${path}/dialog/prompt_text`, 'literal', step.dialog.prompt_text);
    }
  });

  function collectStep(step: Step, action: ActionKey, path: string) {
    const s = step as unknown as Record<string, unknown>;
    switch (action) {
      case 'goto': {
        const target = s.goto as string;
        str(`${path}/goto`, 'url', target);
        checkGoto(target, `${path}/goto`);
        break;
      }
      case 'fill':
        locator(s.fill as Locator, `${path}/fill`);
        str(`${path}/value`, 'literal', s.value as string);
        break;
      case 'select':
        locator(s.select as Locator, `${path}/select`);
        str(`${path}/option`, 'literal', s.option as string);
        break;
      case 'wait_for': {
        const w = s.wait_for as { visible?: Locator; hidden?: Locator; url_matches?: string };
        if (w.visible) locator(w.visible, `${path}/wait_for/visible`);
        if (w.hidden) locator(w.hidden, `${path}/wait_for/hidden`);
        if (w.url_matches !== undefined) {
          str(`${path}/wait_for/url_matches`, 'none', w.url_matches);
          regexes.push({ path: `${path}/wait_for/url_matches`, src: w.url_matches });
        }
        break;
      }
      case 'assert':
        expectation(s.assert as Expect, `${path}/assert`);
        break;
      case 'custom':
        anyStrings(s.args, `${path}/args`);
        break;
      case 'upload':
        locator(s.upload as Locator, `${path}/upload`);
        (s.files as string[]).forEach((f, j) => str(`${path}/files/${j}`, 'literal', f));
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
        locator(s[action] as Locator, `${path}/${action}`);
        break;
      default:
        assertNever(action, 'step action');
    }
    str(`${path}/description`, 'none', step.description);
  }

  // ---------- R5: origins and goto ----------
  const origins = new Set<string>();
  doc.allowed_origins.forEach((o, i) => {
    const path = `/allowed_origins/${i}`;
    if (o.includes('{{')) return err('R5', path, 'allowed_origins 中不能使用模板');
    let u: URL;
    try {
      u = new URL(o);
    } catch {
      return err('R5', path, `"${o}" 不是合法的 URL`);
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return err('R5', path, `"${o}" 必须是 http 或 https`);
    if (u.origin !== o) return err('R5', path, `"${o}" 必须是纯 origin（scheme://host[:port]，不带路径或结尾斜杠），应为 "${u.origin}"`);
    origins.add(u.origin);
  });

  function checkGoto(target: string, path: string) {
    if (target.startsWith('//')) return err('R5', path, '不支持协议相对 URL（//host/…），请写相对路径或完整 URL');
    if (!ABSOLUTE_URL.test(target)) {
      if (!target.startsWith('/')) err('R5', path, '相对路径必须以 "/" 开头');
      return;
    }
    // absolute URL: scheme://host[:port] must be static and allowlisted
    const m = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*)/.exec(target);
    const originPart = m?.[1] ?? target;
    if (originPart.includes('{{')) return err('R5', path, '绝对 URL 的 scheme/host/port 部分不能使用模板');
    let origin: string;
    try {
      origin = new URL(originPart).origin;
    } catch {
      return err('R5', path, `"${target}" 不是合法的 URL`);
    }
    // allowed_origins are parsed after the steps; defer the membership test
    deferredGoto.push({ path, origin });
  }
  for (const g of deferredGoto) {
    if (!origins.has(g.origin)) err('R5', g.path, `goto 的 origin "${g.origin}" 不在 allowed_origins 中`);
  }

  // ---------- R6 / R7 / R13: commit steps ----------
  if (doc.risk === 'read') {
    for (const i of commitIdx) err('R6', `/steps/${i}/commit`, 'read rail 不得有 commit 步骤');
  } else if (commitIdx.length === 0) {
    err('R6', '/steps', `${doc.risk} rail 至少需要一个 commit: true 步骤`);
  }
  // The first commit step marks where side effects may begin; the last one must prove success.
  const lastCommit = commitIdx.at(-1);
  if (lastCommit !== undefined) {
    const e = doc.steps[lastCommit]?.expect;
    if (!e) {
      err('R7', `/steps/${lastCommit}`, '最后一个 commit 步骤必须有 expect，用来证明操作确实成功');
    } else if (!STRONG_EVIDENCE_KEYS.some((k) => e[k] !== undefined)) {
      err('R13', `/steps/${lastCommit}/expect`, '最后一个 commit 步骤的 expect 至少需要一项强证据：response、url_matches 或 text');
    }
  }

  // ---------- R15 / R16: custom actions ----------
  const firstCommit = commitIdx.length ? Math.min(...commitIdx) : Infinity;
  doc.steps.forEach((step, i) => {
    if (!('custom' in step)) return;
    const path = `/steps/${i}/custom`;
    warn('R16', path, `使用了自定义动作 "${step.custom}"，请审阅其实现`);
    const info = opts.actions?.get(step.custom);
    if (!info) return err('R15', path, `自定义动作 "${step.custom}" 未注册`);
    if (info.mutates) {
      if (doc.risk === 'read') err('R15', path, `会改动数据的自定义动作 "${step.custom}" 不能用于 read rail`);
      else if (!step.commit && i < firstCommit) {
        err('R15', path, `会改动数据的自定义动作 "${step.custom}" 所在步骤须标 commit: true，或位于第一个 commit 步骤之后`);
      }
    }
  });

  // ---------- R19: uploads send a local file to the site ----------
  doc.steps.forEach((step, i) => {
    if (!('upload' in step)) return;
    const path = `/steps/${i}/upload`;
    if (doc.risk === 'read') err('R19', path, 'upload 会把本地文件发送到网站，不能用于 read rail');
    else if (!step.commit && i < firstCommit) err('R19', path, 'upload 步骤须标 commit: true，或位于第一个 commit 步骤之后');
    for (const [j, f] of (step.files as string[]).entries()) {
      const literal = f.replace(PARAM_REF, 'x');
      if (/[\\/]|^\.\.?$|\0/.test(literal)) err('R19', `/steps/${i}/files/${j}`, '文件名只能是上传目录里的文件名，不能包含路径');
    }
  });

  // ---------- R21: steps added without a recorded counterpart ----------
  const addedIdx: number[] = [];
  doc.steps.forEach((step, i) => {
    if (!step.added) return;
    const path = `/steps/${i}`;
    const action = actionOf(step);
    if (action === 'assert' || action === 'wait_for') {
      return err('R21', `${path}/added`, `"${action}" 步骤不操作页面，本来就不需要对应录制操作，不要标 added`);
    }
    addedIdx.push(i);
    if (!ADDED_STEP_ACTIONS.includes(action)) err('R21', path, `补充的步骤（added）不能使用 "${action}"，只能用 ${ADDED_STEP_ACTIONS.join('、')}`);
    if (step.commit) err('R21', `${path}/commit`, '补充的步骤（added）不能是 commit 步骤：会改动数据的操作必须来自录制');
    if (step.dialog) err('R21', `${path}/dialog`, '补充的步骤（added）不能声明 dialog：确认框类操作必须来自录制');
    if (!step.description?.trim()) err('R21', `${path}/description`, '补充的步骤（added）须在 description 里写明为什么补这一步');
  });
  if (addedIdx.length > MAX_ADDED_STEPS) {
    err('R21', '/steps', `补充的步骤（added）最多 ${MAX_ADDED_STEPS} 个，当前 ${addedIdx.length} 个；缺得多时请重新录制`);
  }

  // ---------- output (R8) ----------
  for (const [name, ex] of Object.entries(doc.output ?? {})) {
    checkExtractor(name, ex, `/output/${name}`, false);
  }

  function checkExtractor(name: string, ex: Extractor, path: string, inList: boolean) {
    if (!SNAKE_CASE.test(name)) err('R8', path, `输出字段名 "${name}" 须为 snake_case`);
    if (name.endsWith('_truncated')) err('R8', path, `输出字段名不能以 "_truncated" 结尾（保留给截断标记）`);
    if (ex.from === 'list') {
      locator(ex.each, `${path}/each`);
      for (const [fname, f] of Object.entries(ex.fields)) checkExtractor(fname, f, `${path}/fields/${fname}`, true);
      return;
    }
    const f = ex as ScalarExtractor;
    const type = f.type ?? (f.from === 'count' ? 'integer' : 'string');
    if (f.from === 'count' && type !== 'integer') err('R8', `${path}/type`, 'count 提取器的类型只能是 integer');
    if (type === 'string' && f.maxLength === undefined) err('R8', path, 'string 类型的输出字段必须声明 maxLength');
    if ((f.from === 'text' || f.from === 'attribute') && !f.locator && !inList) {
      err('R8', path, `"${f.from}" 提取器只有在 list 的 fields 中才能省略 locator（表示行本身）`);
    }
    if ('locator' in f && f.locator) locator(f.locator, `${path}/locator`);
    const capture = f.from === 'url' || f.from === 'attribute' ? f.capture : undefined;
    if (capture !== undefined) {
      regexes.push({ path: `${path}/capture`, src: capture });
      try {
        const n = captureGroupCount(capture);
        if (n !== 1) err('R8', `${path}/capture`, `capture 正则必须恰好有一个捕获组（当前 ${n} 个）`);
      } catch {
        /* invalid regex is reported by R12 */
      }
    }
    if (f.pattern !== undefined) regexes.push({ path: `${path}/pattern`, src: f.pattern });
  }

  // ---------- R4 / R17: templates ----------
  const used = new Set<string>();
  for (const s of strings) {
    const scan = scanTemplate(s.value);
    if (scan.malformed) err('R4', s.path, `模板写法不合法："${scan.malformed}"，只支持 {{param_name}}`);
    for (const ref of scan.refs) {
      used.add(ref);
      const p = params[ref];
      if (s.ctx === 'none') {
        err('R4', s.path, `此处不允许使用模板 {{${ref}}}`);
        continue;
      }
      if (!p) {
        err('R4', s.path, `模板引用了未声明的参数 "${ref}"`);
        continue;
      }
      if (!required.has(ref) && p.default === undefined) {
        err('R4', s.path, `模板引用的参数 "${ref}" 必须在 required 中或声明 default`);
      }
      if (p.type === 'number') err('R17', s.path, `number 类型参数 "${ref}" 不能用于模板`);
      if (s.ctx === 'css' && (p.type !== 'integer' || (p.minimum ?? -1) < 0)) {
        err('R4', s.path, `css 定位器中只能插入 minimum ≥ 0 的 integer 参数，"${ref}" 不满足`);
      }
    }
  }
  for (const [i, k] of (doc.idempotency?.key ?? []).entries()) {
    const path = `/idempotency/key/${i}`;
    const scan = scanTemplate(k);
    if (scan.malformed) err('R4', path, `模板写法不合法："${scan.malformed}"`);
    for (const ref of scan.refs) {
      used.add(ref);
      const p = params[ref];
      if (!p) err('R4', path, `幂等键引用了未声明的参数 "${ref}"`);
      else if (!required.has(ref) && p.default === undefined) {
        err('R4', path, `幂等键引用的参数 "${ref}" 必须在 required 中或声明 default`);
      }
    }
  }
  // ---------- R22: free text where it decides what is visited or acted on ----------
  const free = (p: ParamSchema | undefined) => p?.type === 'string' && p.enum === undefined && p.pattern === undefined;
  const flagged = new Set<string>();
  for (const s of strings) {
    if (s.ctx !== 'url' && !/\/(?:locator|within|click|fill|select|check|uncheck|hover|press|upload|clear)\b/.test(s.path)) continue;
    // in a URL only the path decides which page is visited; query values are encoded and stay values
    for (const ref of s.ctx === 'url' ? pathRefs(s.value) : scanTemplate(s.value).refs) {
      if (!free(params[ref]) || flagged.has(`${ref} ${s.ctx}`)) continue;
      flagged.add(`${ref} ${s.ctx}`);
      warn('R22', s.path, s.ctx === 'url'
        ? `自由文本参数 "${ref}" 进入了 URL 路径：调用方能借它改变访问的页面，请用 pattern 或 enum 限定格式`
        : `自由文本参数 "${ref}" 决定操作哪个元素：调用方能借它指向页面上别的元素，请用 pattern 或 enum 限定格式`);
    }
  }
  for (const name of Object.keys(params)) {
    if (!used.has(name)) warn('R4', `/params/properties/${name}`, `参数 "${name}" 声明了但没有被使用`);
  }

  // ---------- R9 / R10 ----------
  if (usesCss) warn('R9', '/', '使用了 css 定位器：对样式改版更脆弱，优先使用 role / label / testid');
  if (doc.risk === 'read' && doc.idempotency) warn('R10', '/idempotency', 'read rail 的 idempotency 将被忽略');

  // ---------- R11: auth profile ----------
  if (doc.auth_profile && opts.profiles !== null && opts.profiles !== undefined) {
    const prof = opts.profiles.get(doc.auth_profile);
    if (!prof) err('R11', '/auth_profile', `找不到 auth profile "${doc.auth_profile}"（~/.pagerail/profiles/${doc.auth_profile}.yaml）`);
    else if (!origins.has(prof.origin)) {
      err('R11', '/auth_profile', `profile "${doc.auth_profile}" 的 origin "${prof.origin}" 不在 allowed_origins 中`);
    }
  }

  // ---------- R20: site ----------
  if (opts.sites) {
    if (!doc.site) {
      err('R20', '/site', `缺少 site：每个 rail 须声明所属站点（sites.yaml 中的代号），名称以"代号_"开头`);
    } else {
      const site = opts.sites.get(doc.site);
      if (!site) err('R20', '/site', `站点表 sites.yaml 中没有站点 "${doc.site}"：先登记站点（pagerail site put）`);
      else if (!origins.has(site.origin)) err('R20', '/site', `站点 "${doc.site}" 的地址 ${site.origin} 不在 allowed_origins 中`);
      if (!doc.name.startsWith(`${doc.site}_`)) err('R20', '/name', `rail 名须以站点代号开头："${doc.site}_…"`);
    }
  }

  // ---------- R12: regexes ----------
  for (const r of regexes) {
    const problem = checkRegex(r.src);
    if (!problem) continue;
    if (problem.kind === 'invalid') err('R12', r.path, `正则无法以 u 标志编译：${problem.message}`);
    else if (problem.kind === 'unsafe') err('R12', r.path, '正则可能存在灾难性回溯（嵌套量词），请改写');
    else warn('R12', r.path, 'ReDoS 检测器无法分析该正则，请人工确认没有嵌套量词');
  }

  // ---------- R1: file name ----------
  if (opts.fileName !== undefined && opts.fileName !== `${doc.name}.rail.yaml`) {
    err('R1', '/name', `文件名应为 "${doc.name}.rail.yaml"（当前为 "${opts.fileName}"）`);
  }

  return out;
}

function checkParamBounds(
  name: string,
  p: ParamSchema,
  path: string,
  err: (rule: string, path: string, message: string) => void,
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
