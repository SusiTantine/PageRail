/**
 * Recording → rail draft (architecture.md 4.6). Pure function: no browser, fully unit-testable.
 *
 * The draft is meant to be reviewed: everything the recorder had to guess is reported in `notes`
 * (whole file) or `stepNotes` (per step), which to-yaml.ts writes as YAML comments.
 */
import { isWriteMethod } from '../http.js';
import { type DialogSpec, type Expect, type Extractor, type Locator, type ParamSchema, type RailDoc, type Risk, type Step, assertNever } from '../spec/types.js';
import type { ObservedResponse, RecordedAction, Recording, StatusSeen } from './types.js';

export interface BuildOptions {
  name: string;
  risk: Risk;
  authProfile?: string;
  /** Site code (sites.yaml). */
  site?: string;
  /** Keep typed values as literals instead of turning them into parameters. */
  literal?: boolean;
}

export interface BuiltRail {
  doc: RailDoc;
  /** Notes about the whole draft. */
  notes: string[];
  /** Notes per step, same indices as doc.steps. */
  stepNotes: string[][];
}

/** A non-GET request sent this long after an action is no longer attributed to it (background polling). */
export const MUTATION_WINDOW_MS = 3000;
const DEFAULT_MAX_LENGTH = 200;
const MULTILINE_MAX_LENGTH = 5000;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * URL → `url_matches` regex: the path with numeric segments generalized, then the query keys in order.
 * Query values: numbers → \d+, short lowercase words (e.g. action=edit) kept, anything else
 * (nonces, values the user typed) → [^&]*.
 */
export function urlPattern(url: string, typed: readonly string[] = []): string {
  const u = new URL(url);
  let p = escapeRe(u.pathname).replace(/\/\d+(?=\/|$)/g, '/\\d+');
  const query = u.search.slice(1);
  if (!query) return u.hash ? p : `${p}$`;
  const parts = query.split('&').map((pair) => {
    const i = pair.indexOf('=');
    const key = i < 0 ? pair : pair.slice(0, i);
    if (i < 0) return escapeRe(key);
    const raw = pair.slice(i + 1);
    let value: string;
    try {
      value = decodeURIComponent(raw.replace(/\+/g, ' '));
    } catch {
      value = raw;
    }
    let v: string;
    if (/^\d+$/.test(raw)) v = '\\d+';
    else if (/^[a-z_-]{1,20}$/.test(raw) && !typed.includes(value)) v = escapeRe(raw);
    else v = '[^&]*';
    return `${escapeRe(key)}=${v}`;
  });
  p += `\\?${parts.join('&')}`;
  return p;
}

/**
 * A stable phrase from a status message, for `expect.text.contains`: the first sentence, with digits
 * (counts, IDs) cut away. Undefined when nothing usable remains or it contains something the user typed.
 */
export function statusPhrase(text: string, typed: readonly string[] = []): string | undefined {
  // CJK full stops are not followed by a space
  const first = text.split(/(?<=[.!?])\s|(?<=[。！？])/u)[0]?.trim() ?? '';
  const segments = first.split(/\d+/u).map((s) => s.trim().replace(/^[^\p{L}]+/u, ''));
  const best = segments.reduce((a, b) => (b.length > a.length ? b : a), '');
  if ([...best].length < 4 || [...best].length > 80) return undefined;
  if (typed.some((t) => t.length >= 2 && best.includes(t))) return undefined;
  if (best.includes('{{')) return undefined;
  return best;
}

/** Hint (label, placeholder, name attribute …) → snake_case identifier, or undefined if nothing ASCII is left. */
export function toSnake(hint: string): string | undefined {
  const s = hint
    .normalize('NFKD')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^[^a-z]+/, '')
    .replace(/_+$/, '')
    .slice(0, 40)
    .replace(/_+$/, '');
  return s || undefined;
}

const unique = (base: string, used: Set<string>): string => {
  let n = base;
  for (let i = 2; used.has(n); i++) n = `${base}_${i}`;
  used.add(n);
  return n;
};

const sameOriginPath = (url: string, base: string): string => {
  const u = new URL(url);
  return u.origin === base ? `${u.pathname}${u.search}` : u.href;
};

const stripHash = (url: string) => url.replace(/#.*$/, '');
/** A write request (not GET / HEAD / OPTIONS) sent within MUTATION_WINDOW_MS of the action. */
export const isMutation = (r: ObservedResponse, a: RecordedAction) => isWriteMethod(r.method) && r.at - a.at <= MUTATION_WINDOW_MS;

/** The recorded action sent a write request right after it. */
export const isMutating = (a: RecordedAction) => a.responses.some((r) => isMutation(r, a));

function locatorNote(a: RecordedAction): string | undefined {
  if (!a.pick) return undefined;
  if (!a.pick.unique) return '录制时没有找到唯一的定位器：执行时会报 LOCATOR_AMBIGUOUS，请改写（例如用 within 限定范围）';
  if (!a.pick.verified) return '定位器只经过页面内的近似检查，录制时页面已跳转，没能用 Playwright 复核唯一性，请确认';
  return undefined;
}

export function buildRail(rec: Recording, opts: BuildOptions): BuiltRail {
  const base = rec.allowedOrigins[0] as string;
  const notes: string[] = [];
  const typed = rec.actions.filter((a) => a.kind === 'fill' && !a.sensitive && a.value).map((a) => a.value as string);

  const same = (x?: RecordedAction, y?: RecordedAction) => !!x?.pick && !!y?.pick && JSON.stringify(x.pick.locator) === JSON.stringify(y.pick.locator);
  // copies: merging below moves evidence between actions, and the caller's recording must stay as recorded
  // (it is written to recording.json and built again by the grounding check and the accept review)
  const stepActions = rec.actions
    .filter((a) => a.kind !== 'extract')
    .map((a) => ({ ...a, responses: [...a.responses], urls: [...a.urls], statuses: [...a.statuses] }));
  // Consecutive fills of the same field: keep the last one.
  // A click that only focused the field filled / selected right after it is not a step either.
  const actions: RecordedAction[] = [];
  for (const [i, a] of stepActions.entries()) {
    const next = stepActions[i + 1];
    if (a.kind === 'click' && (next?.kind === 'fill' || next?.kind === 'select') && same(a, next)) {
      next.responses.unshift(...a.responses);
      next.urls.unshift(...a.urls);
      next.statuses.unshift(...a.statuses);
      continue;
    }
    const prev = actions[actions.length - 1];
    if (a.kind === 'fill' && prev?.kind === 'fill' && same(prev, a)) {
      a.responses.unshift(...prev.responses);
      a.urls.unshift(...prev.urls);
      a.statuses.unshift(...prev.statuses);
      actions.pop();
    }
    if (a.kind !== 'goto' && !a.pick) {
      notes.push(`有一个 ${a.kind} 操作没能生成任何定位器，已跳过`);
      continue;
    }
    actions.push(a);
  }

  const properties: Record<string, ParamSchema> = {};
  const required: string[] = [];
  const usedParams = new Set<string>();
  const steps: Step[] = [];
  const stepNotes: string[][] = [];

  for (const a of actions) {
    const sn: string[] = [];
    const ln = locatorNote(a);
    if (ln) sn.push(ln);
    const loc = a.pick?.locator as Locator;
    let step: Step;
    switch (a.kind) {
      case 'goto':
        step = { goto: sameOriginPath(a.url as string, base) };
        if (a.auto) sn.push('这次导航不是由页面内的点击或回车触发的（地址栏输入、刷新或页面脚本跳转），已记为 goto，请确认是否需要');
        break;
      case 'click':
      case 'dblclick':
      case 'check':
      case 'uncheck':
        step = { [a.kind]: loc } as unknown as Step;
        break;
      case 'press':
        step = { press: loc, key: a.key ?? 'Enter' };
        break;
      case 'hover':
        step = { hover: loc };
        break;
      case 'upload': {
        // the file is chosen by name from the upload directory (rail-spec.md 3.3)
        const files = (a.files ?? []).map((f) => {
          const name = unique(toSnake(a.hint ?? '') ?? 'file', usedParams);
          properties[name] = { type: 'string', minLength: 1, maxLength: 255, pattern: '^[^\\\\/:]+$', description: `上传目录中的文件名（录制时为 ${f}）` };
          required.push(name);
          return `{{${name}}}`;
        });
        step = { upload: loc, files: files.length ? files : ['{{file}}'] };
        sn.push(`上传：执行时只能从上传目录（PAGERAIL_UPLOAD_DIR，默认 ~/.pagerail/uploads）里选文件；录制时选的是 ${(a.files ?? []).join(', ') || '（未知）'}，试跑前请把要上传的文件放进去`);
        if (!files.length) {
          properties.file = { type: 'string', minLength: 1, maxLength: 255, pattern: '^[^\\\\/:]+$' };
          required.push('file');
        }
        break;
      }
      case 'select':
        step = { select: loc, option: a.option as string };
        break;
      case 'fill': {
        if (!a.sensitive && a.value === '') {
          step = { clear: loc };
          break;
        }
        if (opts.literal && !a.sensitive) {
          step = { fill: loc, value: a.value as string };
          if (a.value?.includes('{{')) {
            sn.push('录制的值包含 "{{"，rail 中不能出现字面量 "{{"，已改为参数');
          } else break;
        }
        const name = unique(toSnake(a.hint ?? '') ?? 'value', usedParams);
        const schema: ParamSchema = a.multiline
          ? { type: 'string', minLength: 1, maxLength: MULTILINE_MAX_LENGTH, 'x-multiline': true }
          : { type: 'string', minLength: 1, maxLength: DEFAULT_MAX_LENGTH };
        if (a.sensitive) {
          schema['x-sensitive'] = true;
          sn.push(`密码类输入框：录制器不记录它的值，已设为敏感参数 ${name}。登录请改用 pagerail login 保存的登录态`);
        }
        properties[name] = schema;
        required.push(name);
        step = { fill: loc, value: `{{${name}}}` };
        break;
      }
      case 'extract':
        throw new Error('unexpected action extract'); // output fields are not steps
      default:
        assertNever(a.kind, 'recorded action');
    }
    const [first, ...more] = a.dialogs;
    if (first?.action) {
      const spec: DialogSpec = { type: first.type, action: first.action };
      const phrase = statusPhrase(first.message, typed);
      if (phrase && first.type !== 'beforeunload') spec.message_contains = phrase;
      if (first.promptText !== undefined) spec.prompt_text = first.promptText;
      step.dialog = spec;
      if (first.type === 'beforeunload') {
        sn.push(`离开页面时页面提示有未保存的修改（beforeunload），录制时你选择了${first.action === 'accept' ? '离开' : '留下'}；请确认这是预期的`);
      } else if (first.promptText !== undefined) {
        sn.push('prompt 对话框里输入的内容已作为字面量写入 prompt_text；如果它应由调用方提供，请改为参数');
      }
    } else if (first) {
      sn.push(`这一步弹出了 ${first.type} 对话框，但录制结束时它还没有被回答；请补上 dialog 声明，否则执行时会以 DIALOG_UNEXPECTED 停下`);
    }
    if (more.length) {
      sn.push(`这一步弹出了 ${a.dialogs.length} 个对话框；rail 每步只能声明一个，执行到第二个时会以 DIALOG_UNEXPECTED 停下`);
    }
    steps.push(step);
    stepNotes.push(sn);
  }

  if (!steps.length) throw new Error('没有录制到任何步骤');

  // ---- commit steps
  const writeLike = opts.risk !== 'read';
  // uploading sends a local file to the site: always a side effect (R19)
  const mutating = actions.map((a) => a.kind === 'upload' || isMutating(a));
  let lastCommit = -1;
  if (writeLike) {
    mutating.forEach((m, i) => {
      if (m) {
        (steps[i] as Step).commit = true;
        lastCommit = i;
      }
    });
    if (lastCommit < 0) {
      lastCommit = steps.length - 1;
      (steps[lastCommit] as Step).commit = true;
      stepNotes[lastCommit]?.push('录制时没有观察到写请求（POST / PUT / PATCH / DELETE），已把最后一步标为 commit；请确认副作用从哪一步开始');
    }
  } else {
    mutating.forEach((m, i) => {
      if (!m) return;
      if (actions[i]?.kind === 'upload') {
        stepNotes[i]?.push('这一步上传了文件，read rail 不允许上传（R19）；请把 risk 改为 write');
        return;
      }
      const r = actions[i]?.responses.find((x) => isMutation(x, actions[i] as RecordedAction));
      stepNotes[i]?.push(`这一步发出了 ${r?.method} ${r ? new URL(r.url).pathname : ''}，但 risk 为 read；如果它会改动数据，请把 risk 改为 write`);
    });
  }

  // ---- evidence on the last commit step (write) / the last step (read)
  const target = writeLike ? lastCommit : steps.length - 1;
  const ta = actions[target] as RecordedAction;
  const expect: Expect = {};
  const mutation = ta.responses.filter((r) => isMutation(r, ta));
  const resp = mutation.find((r) => r.navigation) ?? mutation[0] ?? ta.responses.find((r) => r.navigation);
  if (writeLike && resp) {
    expect.response = { method: resp.method, url_matches: urlPattern(resp.url, typed), status: resp.status };
  }
  const before = stripHash(actions.slice(0, target).flatMap((a) => a.urls).at(-1) ?? (actions[0]?.url as string));
  const landed = ta.urls.map(stripHash).find((u) => u !== before);
  if (landed) expect.url_matches = urlPattern(landed, typed);
  if (writeLike) {
    const earlier = new Set(actions.slice(0, target).flatMap((a) => a.statuses.map((s) => s.text)));
    const status = ta.statuses.find((s: StatusSeen) => s.pick.unique && !earlier.has(s.text) && statusPhrase(s.text, typed));
    if (status) expect.text = { locator: status.pick.locator, contains: statusPhrase(status.text, typed) as string };
  }
  if (Object.keys(expect).length) (steps[target] as Step).expect = expect;
  if (writeLike && !expect.response && !expect.url_matches && !expect.text) {
    stepNotes[target]?.push('没能从录制中得到强证据（response / url_matches / text），静态检查 R13 会报错；请手写一项能证明操作成功的期望');
  } else if (writeLike) {
    stepNotes[target]?.push('expect 由录制推断：请确认它只在操作成功时才成立');
  }

  // ---- output
  const output: Record<string, Extractor> = {};
  const usedFields = new Set<string>();
  let n = 0;
  for (const a of rec.actions) {
    if (a.kind !== 'extract' || !a.pick) continue;
    const name = unique(toSnake(a.hint ?? '') ?? `field_${++n}`, usedFields);
    output[name] = { from: 'text', locator: a.pick.locator, type: 'string', maxLength: DEFAULT_MAX_LENGTH };
    const ln = locatorNote(a);
    if (ln) notes.push(`输出字段 ${name}：${ln}`);
  }
  if (writeLike) {
    const u = new URL(rec.finalUrl);
    for (const [key, value] of u.searchParams) {
      if (!/^\d+$/.test(value) || !/^[A-Za-z][\w-]*$/.test(key)) continue;
      const snake = toSnake(key);
      if (!snake) continue;
      const name = unique(snake.endsWith('id') || snake.endsWith('ids') ? snake : `${snake}_id`, usedFields);
      output[name] = { from: 'url', capture: `[?&]${escapeRe(key)}=(\\d+)`, type: 'integer' };
    }
  }
  if (!writeLike && !Object.keys(output).length) {
    notes.push('没有定义 output：read rail 通常需要返回数据。录制时按住 Alt 点击元素可以把它的文字加为输出字段，列表请参照 rail-spec.md 第 5 节手写');
  }

  // ---- whole-file notes
  for (const s of rec.skipped ?? []) notes.push(`录制时跳过了：${s}`);
  if (rec.blockedOrigins.length) {
    notes.push(`域名锁拦截了这些来源的请求：${rec.blockedOrigins.join(', ')}。执行时同样会拦截；如果页面依赖它们，请用 --allow-origin 重新录制`);
  }
  if (rec.violation) notes.push(`页面曾试图跳转到白名单之外的 ${rec.violation}，执行到这里会以 DOMAIN_BLOCKED 停止`);
  if (rec.popups) notes.push(`页面打开过 ${rec.popups} 个新窗口；rail 不支持弹出窗口，执行时会被直接关闭`);
  if (writeLike && !rec.actions.some((a) => a.kind === 'fill' && !a.sensitive)) {
    notes.push('这条 rail 没有参数：幂等键为空，窗口期内的每次重复调用都会被拦截，等待用户审批');
  }

  const doc: RailDoc = {
    name: opts.name,
    description: 'TODO：写给 Agent 的说明——这条 rail 做什么、各参数的含义、返回什么（录制生成的草稿）',
    risk: opts.risk,
    ...(opts.site ? { site: opts.site } : {}),
    allowed_origins: rec.allowedOrigins,
    ...(opts.authProfile ? { auth_profile: opts.authProfile } : {}),
    params: { type: 'object', ...(required.length ? { required } : {}), properties },
    steps,
    ...(Object.keys(output).length ? { output } : {}),
  };
  return { doc, notes, stepNotes };
}
