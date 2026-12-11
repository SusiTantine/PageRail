/**
 * `pagerail record`, `pagerail draft check`, `pagerail draft accept` (architecture.md 4.6 / 4.7).
 *
 *   record  → the author records once and explains the business; writes the authoring bundle drafts/<name>/
 *   (the author's own agent writes drafts/<name>/<name>.rail.yaml following AGENT.md)
 *   check   → compile + static checks + grounding against the recording; the agent iterates on this
 *   try     → a trial run in a visible browser, after the person clicks "开始试跑" there
 *   accept  → the rail goes to rails/ once the person clicks 启用 in a window (started in a terminal or by the agent)
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import type { Command } from 'commander';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { profileStatePath } from '../auth-state.js';
import { displayJson, escapeUnsafe } from '../display.js';
import { paths } from '../paths.js';
import { type AuthProfile, loadAllProfiles, loadProfile } from '../profiles.js';
import { buildRail } from '../recorder/build.js';
import { writeBundle } from '../recorder/bundle.js';
import { type DraftCheck, checkDraft } from '../recorder/draft.js';
import { isWriteMethod } from '../http.js';
import { isMutating } from '../recorder/build.js';
import { type DraftMeta, riskFloor } from '../recorder/ground.js';
import { startRecording } from '../recorder/record.js';
import { toYaml } from '../recorder/to-yaml.js';
import {
  type TrialStarter, checkTrialParams, loadTrialFile, loadTrialResult, runTrial, saveTrialResult, sourceHash, trialNeedsConfirmation,
} from '../recorder/trial.js';
import { formatDiagnostic } from '../spec/compile.js';
import { describeLocator } from '../executor/locator.js';
import { type ParamSchema, actionOf } from '../spec/types.js';
import { NOT_CONFIRMED_TEXT, type RailConfirmOutcome, type RailReview, type RailReviewStep, confirmRail } from '../rail-confirm.js';
import { putRail } from '../rails-admin.js';
import { openStore } from '../runtime.js';
import { loadSites } from '../sites.js';

const RISKS = ['read', 'write', 'destructive'] as const;
const collect = (v: string, prev: string[]) => [...prev, v];

/** How the author's agent should invoke the CLI: from source (tsx) or the installed binary. */
const RISK_ORDER = ['read', 'write', 'destructive'] as const;
const cliPrefix = () => (import.meta.url.endsWith('.ts') ? 'npx tsx src/cli/index.ts' : 'pagerail');

async function readParagraph(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  console.log(question);
  const lines: string[] = [];
  for (;;) {
    const line = await rl.question('> ');
    if (!line.trim()) break;
    lines.push(line);
  }
  rl.close();
  return lines.join('\n');
}

/** `key=value` pairs → typed parameters (same rules as `pagerail run`). */
function coerce(props: Record<string, ParamSchema>, pairs: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const pair of pairs) {
    const i = pair.indexOf('=');
    if (i <= 0) throw new Error(`参数须为 key=value 形式：${pair}`);
    const key = pair.slice(0, i);
    const raw = pair.slice(i + 1);
    const type = props[key]?.type;
    if (type === 'integer' || type === 'number') {
      const n = Number(raw);
      if (raw.trim() === '' || !Number.isFinite(n)) throw new Error(`参数 ${key} 应为数字`);
      out[key] = n;
    } else if (type === 'boolean') {
      if (raw !== 'true' && raw !== 'false') throw new Error(`参数 ${key} 应为 true 或 false`);
      out[key] = raw === 'true';
    } else out[key] = raw;
  }
  return out;
}

const displayValue = (p: ParamSchema | undefined, v: unknown) => (p?.['x-sensitive'] ? '（敏感参数，不显示）' : displayJson(v));

function printDiagnostics(c: DraftCheck): void {
  for (const d of c.diagnostics) console.log(formatDiagnostic(d));
}

export function registerRecordCommands(program: Command): void {
  program
    .command('record')
    .argument('<name>', 'rail name, e.g. wp_create_draft')
    .requiredOption('--risk <risk>', 'read | write | destructive (decided by the author, never guessed)')
    .requiredOption('--site <code>', 'site from the site table (pagerail site ls); the rail name must start with "<code>_"')
    .option('--rails <dir>', 'rails directory (its sites.yaml is the site table)', 'rails')
    .option('--profile <profile>', 'use the session saved by `pagerail login` (sets auth_profile)')
    .option('--allow-origin <origin>', 'additional allowed origin (repeatable)', collect, [])
    .option('--start <path>', "path or URL to open first; becomes the first goto step (default: the site's entry URL)")
    .option('--brief <file>', 'file with your explanation of the business and requirements (otherwise asked in the terminal)')
    .option('--drafts <dir>', 'where to write the authoring bundle', 'drafts')
    .option('--literal', 'baseline draft: keep typed values as literals instead of parameters')
    .option('--force', 'overwrite an existing bundle')
    .option('--channel <channel>', 'browser channel, e.g. msedge')
    .option('--no-inspector', 'do not open Playwright Inspector, the window showing the recorded steps as code. Only when the user explicitly asks for it: an agent starting the recording must not add this on its own')
    .description('record the operation once and explain it; writes an authoring bundle for your agent to turn into a rail')
    .action(async (name: string, opts: {
      risk: string; site: string; rails: string; profile?: string; allowOrigin: string[]; start?: string; brief?: string;
      drafts: string; literal?: boolean; force?: boolean; channel?: string; inspector: boolean;
    }) => {
      if (!/^[a-z][a-z0-9_]{2,63}$/.test(name)) throw new Error('rail 名须匹配 ^[a-z][a-z0-9_]{2,63}$');
      if (!(RISKS as readonly string[]).includes(opts.risk)) throw new Error('--risk 须为 read、write 或 destructive');
      const site = loadSites(opts.rails).get(opts.site);
      if (!site) throw new Error(`站点表（${opts.rails}/sites.yaml）里没有站点 "${opts.site}"：先用 pagerail site put 登记（pagerail site ls 查看已有站点）`);
      if (!name.startsWith(`${site.code}_`)) throw new Error(`rail 名须以站点代号开头：${site.code}_…`);
      const dir = join(opts.drafts, name);
      if (existsSync(dir) && !opts.force) throw new Error(`${dir} 已存在；用 --force 覆盖`);

      let profile: AuthProfile | undefined;
      let statePath: string | undefined;
      if (opts.profile) {
        if (!existsSync(paths.profileConfig(opts.profile))) {
          throw new Error(
            `profile "${opts.profile}" 不存在，请先登录一次：pagerail login ${opts.profile} --origin ${site.origin}` +
              '（或者不用 --profile，匿名录制）',
          );
        }
        profile = loadProfile(opts.profile);
        statePath = profileStatePath(opts.profile);
        if (!existsSync(statePath)) throw new Error(`profile "${opts.profile}" 还没有登录态，请先运行 pagerail login ${opts.profile}`);
      }
      const extra = [...(profile ? [profile.origin] : []), ...opts.allowOrigin].map((o) => new URL(o).origin);
      const allowed = [...new Set([site.origin, ...extra])];
      const meta: DraftMeta = {
        name, risk: opts.risk as DraftMeta['risk'], site: site.code, allowed_origins: allowed, ...(opts.profile ? { auth_profile: opts.profile } : {}),
      };

      const interactive = process.stdin.isTTY === true && !opts.brief;
      let brief = opts.brief ? readFileSync(opts.brief, 'utf8') : '';
      if (interactive) {
        brief = await readParagraph(
          '先讲讲这个操作：它在业务上做什么、哪些值由调用方提供（有什么限制）、怎样算成功、要返回什么、什么情况必须停下。\n' +
            '（可以多行，空行结束；直接回车跳过，录完还能补充）',
        );
      }

      console.log('\n录制中：请在打开的浏览器窗口里把操作完整做一遍。');
      if (opts.inspector) {
        console.log('  - 另一个窗口是 Playwright Inspector，实时显示录下的步骤代码（仅供查看；以 PageRail 记录为准，关掉它不影响录制）');
      }
      console.log('  - 按住 Alt 点击元素：把它的文字加为输出字段（不会触发点击）');
      console.log('  - 做完会改动数据的一步后按 Alt+Shift+W，会删除数据的按 Alt+Shift+D：PageRail 据此提高风险等级，Agent 不能调低');
      console.log('  - 页面弹出的对话框（确认框、离开提示等）由你自己选择，PageRail 会记下你的选择');
      console.log('  - 完成后关闭浏览器窗口，或在这里按 Ctrl+C');
      const session = await startRecording({
        allowedOrigins: allowed,
        start: opts.start ?? site.url,
        ...(statePath ? { storageStatePath: statePath } : {}),
        ...(profile?.locale ? { locale: profile.locale } : {}),
        ...(opts.channel ? { channel: opts.channel } : {}),
        inspector: opts.inspector,
        log: (l) => console.log(l),
      });
      await new Promise<void>((res) => {
        void session.closed.then(res);
        process.once('SIGINT', () => res());
      });
      const recording = await session.stop();

      // the system's floor: what the recorded actions sent decides the lowest risk (only ever raised)
      const floor = riskFloor(recording.actions.map((a, i) => ({ a, i })).filter(({ a }) => a.kind !== 'extract'));
      for (const m of recording.marks ?? []) {
        if (RISK_ORDER.indexOf(m.risk) > RISK_ORDER.indexOf(floor.risk)) floor.risk = m.risk;
        floor.reasons.push(`${m.risk}：你在录制时标注（${m.afterStep ? `第 ${m.afterStep} 步之后` : '开始时'}）`);
      }
      if (RISK_ORDER.indexOf(floor.risk) > RISK_ORDER.indexOf(meta.risk)) {
        console.log(`\n录制中看到的请求说明这个操作至少是 ${floor.risk}，risk 已从 ${meta.risk} 调高为 ${floor.risk}：`);
        for (const r of floor.reasons) console.log(`  - ${r}`);
        meta.risk = floor.risk;
      }

      if (interactive) {
        const more = await readParagraph('\n录制结束。还有要补充的吗？（空行结束，直接回车跳过）');
        if (more.trim()) brief = brief.trim() ? `${brief.trim()}\n\n（录制后补充）\n${more}` : more;
      }

      const built = buildRail(recording, { name, risk: meta.risk, site: site.code, ...(opts.profile ? { authProfile: opts.profile } : {}), ...(opts.literal ? { literal: true } : {}) });
      const baselineYaml = toYaml(built, ['录制器按规则推断的基线草稿，供编写 rail 的 Agent 参考；不会被直接启用。']);
      const cli = cliPrefix();
      writeBundle({
        dir, meta, brief, recording, baselineYaml, baselineNotes: built.notes,
        checkCmd: `${cli} draft check ${name}${opts.drafts !== 'drafts' ? ` --drafts ${opts.drafts}` : ''}`,
        acceptCmd: `${cli} draft accept ${name}${opts.drafts !== 'drafts' ? ` --drafts ${opts.drafts}` : ''}`,
        tryCmd: `${cli} draft try ${name}${opts.drafts !== 'drafts' ? ` --drafts ${opts.drafts}` : ''}`,
      });
      const steps = recording.actions.filter((a) => a.kind !== 'extract').length;
      console.log(`\n已生成录制包 ${dir}（${steps} 个操作，${brief.trim() ? '有说明' : '没有说明'}）`);
      console.log('下一步：');
      console.log(`  1. 让你的 Agent 阅读 ${join(dir, 'AGENT.md')}，按要求编写 ${join(dir, `${name}.rail.yaml`)}`);
      console.log(`  2. Agent 用 ${cli} draft check ${name} 检查并修改，直到没有 error`);
      console.log(`  3. （可选）用新的数据试跑一次：${cli} draft try ${name}，在弹出的浏览器窗口里点击确认后执行（Agent 征得你同意后也可以发起）`);
      console.log(`  4. 启用：${cli} draft accept ${name}（你或 Agent 运行都会弹出窗口，你在窗口里点“启用”后才生效）`);
      console.log(`  （不用 Agent 时：${cli} draft accept ${name} --baseline 审阅录制器自己的草稿）`);
    });

  const draft = program.command('draft').description('check and accept rails written from a recording');

  draft
    .command('check')
    .argument('<name>', 'rail name')
    .option('--drafts <dir>', 'authoring bundles directory', 'drafts')
    .option('--baseline', "check the recorder's baseline draft instead")
    .option('--rails <dir>', 'rails directory the rail will go into (its site table is checked)', 'rails')
    .option('--no-profiles', 'skip auth profile checks (R11)')
    .description('compile, static checks, and grounding against the recording (run by the authoring agent)')
    .action((name: string, opts: { drafts: string; rails: string; baseline?: boolean; profiles: boolean }) => {
      const c = checkDraft(name, {
        draftsDir: opts.drafts, profiles: opts.profiles ? loadAllProfiles() : null, sites: loadSites(opts.rails), ...(opts.baseline ? { baseline: true } : {}),
      });
      printDiagnostics(c);
      const errors = c.diagnostics.filter((d) => d.level === 'error').length;
      const warnings = c.diagnostics.length - errors;
      console.log(c.ok ? `通过（${warnings} 条 warning）。征得作者同意后用 draft accept ${name} 启用。` : `未通过：${errors} 条 error，${warnings} 条 warning。`);
      process.exitCode = c.ok ? 0 : 1;
    });

  draft
    .command('try')
    .argument('<name>', 'rail name')
    .option('--drafts <dir>', 'authoring bundles directory', 'drafts')
    .option('--baseline', "try the recorder's baseline draft instead")
    .option('--rails <dir>', 'rails directory the rail will go into (its site table is checked)', 'rails')
    .option('-p, --param <key=value>', 'trial parameter (repeatable, terminal only); otherwise trial.json or prompts', collect, [])
    .option('--channel <channel>', 'browser channel, e.g. msedge')
    .description('run the draft once with new trial data, in a visible browser (it really acts on the site); write / destructive drafts wait for you to confirm in that window first')
    .action(async (name: string, opts: { drafts: string; rails: string; baseline?: boolean; param: string[]; channel?: string }) => {
      // Started from the author's terminal, or by the author's agent (no terminal, JSON result on stdout).
      // Either way the trial runs in a visible browser; write / destructive trials wait for the person to click
      // "开始试跑" there, read trials run at once (trialNeedsConfirmation).
      const tty = process.stdin.isTTY === true && process.stdout.isTTY === true;
      const say = (line: string) => (tty ? console.log(line) : console.error(line));
      const finish = (status: string, extra: Record<string, unknown>, code: number) => {
        if (!tty) console.log(JSON.stringify({ status, ...extra }));
        process.exitCode = code;
      };

      const c = checkDraft(name, { draftsDir: opts.drafts, profiles: loadAllProfiles(), sites: loadSites(opts.rails), ...(opts.baseline ? { baseline: true } : {}) });
      if (!c.ok || !c.rail || !c.grounding || c.source === undefined) {
        if (tty) printDiagnostics(c);
        say(`检查未通过，先修改 rail 再试跑（${cliPrefix()} draft check ${name} 查看详情）。`);
        return finish('check_failed', { errors: c.diagnostics.filter((d) => d.level === 'error').length }, 1);
      }
      const rail = c.rail;
      const source = c.source;
      const props = rail.doc.params.properties;
      const required = new Set(rail.doc.params.required ?? []);
      const startedBy: TrialStarter = tty ? 'terminal' : 'agent';

      // 1. trial data: command line > trial.json (one item of the author's business data) > ask.
      //    Started by the agent: trial.json only, so the data the person agreed to in the chat is the data used.
      let params: Record<string, unknown> | undefined;
      let dataSource: string | undefined;
      const rl = tty ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
      try {
        if (!rl) {
          if (opts.param.length) {
            say('由 Agent 发起的试跑只使用 trial.json 中的数据，不接受 -p。');
            return finish('invalid_params', { errors: ['use trial.json'] }, 2);
          }
          const tf = loadTrialFile(join(opts.drafts, name));
          if (!tf) {
            say('没有 trial.json：请先向作者要一组新的试跑数据，写入 trial.json，并得到作者同意后再试跑。');
            return finish('no_trial_data', {}, 2);
          }
          params = tf.params;
          dataSource = tf.source;
        } else if (opts.param.length) {
          params = coerce(props, opts.param);
        } else {
          const tf = loadTrialFile(join(opts.drafts, name));
          if (tf) {
            console.log(`试跑数据（trial.json${tf.source ? `，${escapeUnsafe(tf.source)}` : ''}）：`);
            for (const [k, v] of Object.entries(tf.params)) console.log(`  ${k} = ${displayValue(props[k], v)}`);
            const a = await rl.question('用这组数据试跑？输入 y 使用，其他输入改为逐项填写：');
            if (a.trim().toLowerCase() === 'y') {
              params = tf.params;
              dataSource = tf.source;
            }
          }
        }
        if (!params && rl) {
          console.log('请输入试跑数据（不要用录制时的数据，录制时已经执行过一次）：');
          params = {};
          for (const [k, p] of Object.entries(props)) {
            const hint = [p.type, required.has(k) ? '必填' : '可选，回车跳过', p.maxLength !== undefined ? `最多 ${p.maxLength} 字` : '', p.enum ? `可选值 ${p.enum.join(' / ')}` : '']
              .filter(Boolean).join('，');
            for (;;) {
              const raw = await rl.question(`  ${k}（${hint}）${p.description ? ` ${p.description}` : ''}：`);
              if (raw === '' && !required.has(k)) break;
              try {
                Object.assign(params, coerce(props, [`${k}=${raw}`]));
                break;
              } catch (e) {
                console.log(`    ${(e as Error).message}`);
              }
            }
          }
        }

        // 2. validate, and catch a repeat of what the recording already wrote
        const t = checkTrialParams(rail, params ?? {}, c.grounding.samples);
        if (!t.params) {
          say(`试跑数据不满足参数约束：${t.errors.join('；')}`);
          return finish('invalid_params', { errors: t.errors }, 1);
        }
        if (t.duplicatesRecording) {
          if (!rl) {
            say('这组数据的幂等键与录制时的数据相同：录制时已经写入过一次，试跑会产生重复数据。请换一组数据。');
            return finish('duplicates_recording', {}, 1);
          }
          console.log('！这组数据的幂等键与录制时的数据相同：录制时已经写入过一次，继续会产生重复数据。');
          if ((await rl.question('仍然用它试跑？输入 y 继续，其他输入取消：')).trim().toLowerCase() !== 'y') return void console.log('已取消。');
        }
        rl?.close();

        // 3. run exactly as a real call would, after the person confirms it in the browser window
        let profile: AuthProfile | undefined;
        let statePath: string | undefined;
        if (rail.doc.auth_profile) {
          profile = loadProfile(rail.doc.auth_profile);
          statePath = profileStatePath(rail.doc.auth_profile);
        }
        const confirm = trialNeedsConfirmation(rail, c.grounding, c.record.recording);
        say(confirm
          ? `将打开浏览器窗口，在 ${rail.doc.allowed_origins[0]} 上试跑；在窗口里点击“开始试跑”之前不会做任何操作。`
          : `将打开浏览器窗口，在 ${rail.doc.allowed_origins[0]} 上试跑（只读操作，不需要确认，直接执行）。`);
        const outcome = await runTrial(rail, t.params, {
          startedBy,
          confirm,
          ...(profile ? { profile } : {}), ...(statePath ? { storageStatePath: statePath } : {}),
          ...(opts.channel ? { channel: opts.channel } : {}), ...(dataSource ? { source: dataSource } : {}),
          log: say,
        });
        if (outcome.status === 'not_confirmed') {
          const why = { cancelled: '在浏览器中点了取消', timeout: '5 分钟内没有在浏览器中确认', closed: '浏览器窗口被关闭' }[outcome.reason];
          say(`没有试跑：${why}。网站没有任何改动。`);
          return finish('not_confirmed', { reason: outcome.reason }, 1);
        }
        const r = outcome.result;
        saveTrialResult(name, {
          at: new Date().toISOString(), ok: r.ok, railSha256: sourceHash(source), committed: r.committed, startedBy,
          ...(r.error ? { code: r.error.code, ...(r.error.step !== undefined ? { step: r.error.step } : {}) } : {}),
        });
        if (r.ok) {
          say(`试跑成功。返回数据：${displayJson(r.data ?? {})}`);
          say(`请作者确认网站上的结果符合预期；作者同意后用 ${cliPrefix()} draft accept ${name} 启用。`);
          return finish('ok', { data: r.data ?? {} }, 0);
        }
        const side = r.committed ? '可能已经改动了网站数据，请到网站上核实' : '还没有到提交步骤，网站数据没有改动';
        say(`试跑失败：${r.error?.code}${r.error?.step ? `（第 ${r.error.step} 步）` : ''} ${r.error?.detail ?? ''}`);
        say(`  ${side}${r.tracePath ? `；执行记录：${r.tracePath}（npx playwright show-trace 查看）` : ''}`);
        return finish('failed', {
          code: r.error?.code, ...(r.error?.step !== undefined ? { step: r.error.step } : {}), detail: r.error?.detail ?? '',
          committed: r.committed, ...(r.tracePath ? { trace: r.tracePath } : {}),
        }, 1);
      } finally {
        rl?.close();
      }
    });

  draft
    .command('accept')
    .argument('<name>', 'rail name')
    .option('--drafts <dir>', 'authoring bundles directory', 'drafts')
    .option('--rails <dir>', 'rails directory', 'rails')
    .option('--baseline', "accept the recorder's baseline draft instead of the agent's")
    .option('--force', 'overwrite an existing rail')
    .option('--channel <channel>', 'browser channel, e.g. msedge')
    .description('enable the draft as a rail, once you click 启用 in the window that opens (run in your terminal, or by your agent after asking you in the chat)')
    .action(async (name: string, opts: AcceptOptions & { channel?: string }) => {
      // Started in the author's terminal or by the author's agent (then the result is a JSON line on stdout).
      const tty = process.stdin.isTTY === true && process.stdout.isTTY === true;
      const say = (line: string) => (tty ? console.log(line) : console.error(line));
      const { code, ...result } = await acceptDraft(name, opts, {
        tty, say,
        confirm: (review) => confirmRail(review, { ...(opts.channel ? { channel: opts.channel } : {}), log: say }),
      });
      if (!tty) console.log(JSON.stringify(result));
      process.exitCode = code;
    });
}

export interface AcceptOptions { drafts: string; rails: string; baseline?: boolean; force?: boolean }

export interface AcceptIo {
  tty: boolean;
  say: (line: string) => void;
  /** Shows the rail to the person and waits for the click (confirmRail; tests pass a headless one). */
  confirm: (review: RailReview) => Promise<RailConfirmOutcome>;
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
  const c = checkDraft(name, { draftsDir: opts.drafts, profiles: loadAllProfiles(), sites: loadSites(opts.rails), ...(opts.baseline ? { baseline: true } : {}) });
  if (!c.ok || !c.rail || !c.grounding || c.source === undefined) {
    if (tty) printDiagnostics(c);
    say('检查未通过，不能启用。');
    return finish('check_failed', { errors: c.diagnostics.filter((d) => d.level === 'error').length }, 1);
  }
  const trial = loadTrialResult(name);
  const trialChanged = !!trial && trial.railSha256 !== sourceHash(c.source);
  // steps added without a recording (R21): only checked by a trial of exactly this version
  const added = c.rail.doc.steps.flatMap((s, i) => (s.added ? [{ step: i + 1, description: s.description ?? '' }] : []));
  if (added.length && !(trial?.ok && !trialChanged)) {
    say(`这个 rail 有 ${added.length} 个补充的步骤（录制中没有），启用前须在当前版本上试跑成功`
      + `（${!trial ? '还没有试跑' : !trial.ok ? '上次试跑失败' : '试跑之后 rail 有修改'}）：先运行 ${cliPrefix()} draft try ${name}。`);
    return finish('trial_required', { added_steps: added }, 1);
  }
  const tried = !trial
    ? '还没有试跑'
    : `试跑${trial.ok ? '成功' : `失败（${trial.code ?? '?'}${trial.step ? `，第 ${trial.step} 步` : ''}）`}，${new Date(trial.at).toLocaleString()}`
      + `，${trial.startedBy === 'agent' ? '由 Agent 发起' : '在终端发起'}、在浏览器中确认`
      + (trialChanged ? '；试跑之后 rail 有修改' : '');

  // 1. the person decides in a window, whoever started this (an interactive terminal proves nothing)
  const actions = c.record.recording.actions;
  const steps: RailReviewStep[] = c.rail.doc.steps.map((step, i) => {
    const k = actionOf(step);
    const idx = c.grounding?.mapping[i];
    const a = idx === null || idx === undefined ? undefined : actions[idx];
    const facts: string[] = [];
    if (a) {
      facts.push(`录制操作 ${idx! + 1}：${a.kind}${a.pick ? ` ${describeLocator(a.pick.locator)}` : a.url ? ` ${a.url}` : ''}`);
      const seen = a.responses.filter((r) => r.navigation || isWriteMethod(r.method));
      for (const r of seen.slice(0, 8)) facts.push(`录制时发出：${r.method} ${r.url} → ${r.status}${r.navigation ? '（页面跳转）' : ''}`);
      if (seen.length > 8) facts.push(`……另有 ${seen.length - 8} 个请求`);
    } else facts.push(step.added ? '录制中没有这一步（Agent 补充）' : '检查步骤，不操作页面');
    return {
      text: `${i + 1}. ${k}${step.commit ? ' [commit]' : ''}${step.added ? ' [补充]' : ''}`,
      facts,
      strong: !!step.commit || (!!a && isMutating(a)),
    };
  });
  const previous = existsSync(out) ? readFileSync(out, 'utf8') : undefined;
  // the facts PageRail itself holds: the risk floor, and the skeleton it builds from the authoritative recording
  const { meta, recording } = c.record;
  const floor = riskFloor(recording.actions.map((a, i) => ({ a, i })).filter(({ a }) => a.kind !== 'extract'));
  for (const m of recording.marks ?? []) {
    if (RISK_ORDER.indexOf(m.risk) > RISK_ORDER.indexOf(floor.risk)) floor.risk = m.risk;
    floor.reasons.push(`${m.risk}：你在录制时标注（${m.afterStep ? `第 ${m.afterStep} 步之后` : '开始时'}）`);
  }
  if (RISK_ORDER.indexOf(meta.risk) > RISK_ORDER.indexOf(floor.risk)) {
    floor.risk = meta.risk;
    floor.reasons.unshift(`${meta.risk}：录制时指定`);
  }
  let skeleton: { built: string; agent: string } | undefined;
  if (!opts.baseline) {
    try {
      // both sides through the same serializer: only content differences show, not formatting or comments
      const built = buildRail(recording, {
        name, risk: c.rail.doc.risk, ...(meta.site ? { site: meta.site } : {}), ...(meta.auth_profile ? { authProfile: meta.auth_profile } : {}),
      });
      skeleton = { built: stringifyYaml(built.doc), agent: stringifyYaml(parseYaml(c.source)) };
    } catch {
      /* nothing to compare with */
    }
  }
  say(`将打开窗口展示 rail ${name}；在窗口里点击“启用”之前不会写入。`);
  const outcome = await io.confirm(
    {
      rail: c.rail, source: c.source, ...(previous !== undefined ? { previous } : {}), startedBy: tty ? 'terminal' : 'agent', steps,
      warnings: c.diagnostics.filter((d) => d.level === 'warning').map((d) => formatDiagnostic(d).trim()),
      notes: [tried],
      floor,
      ...(skeleton !== undefined ? { skeleton } : {}),
    },
  );
  if (outcome !== 'confirmed') {
    say(`没有启用：${NOT_CONFIRMED_TEXT[outcome]}。`);
    return finish('not_confirmed', { reason: outcome }, 1);
  }

  // 2. write exactly what was shown
  const store = openStore();
  try {
    const r = putRail(opts.rails, c.source, store, { expectPrevious: previous ?? null });
    if (r.status === 'invalid') {
      say(`不能启用：${r.errors.join('；')}`);
      return finish('check_failed', { errors: r.errors.length }, 1);
    }
    say(`已启用：${r.file}${r.backup ? `（旧版本已备份到 ${r.backup}）` : ''}。正在运行的 PageRail MCP 服务会自动加载它，`
      + 'Agent 的工具列表随之更新；调用时同样经过 Gateway 的校验、限流、碰撞与审批。');
  } finally {
    store.db.close();
  }
  return finish('accepted', {
    file: out,
    risk: c.rail.doc.risk,
    warnings: c.diagnostics.filter((d) => d.level === 'warning').length,
    added_steps: added,
    trial: trial ? { ok: trial.ok, changed_since: trialChanged, ...(trial.code ? { code: trial.code } : {}) } : null,
  }, 0);
}
