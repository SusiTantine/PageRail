/**
 * `pagerail record`, `pagerail draft check`, `pagerail draft accept` (architecture.md 4.6 / 4.7).
 *
 *   record  → the author records once and explains the business; writes the authoring bundle drafts/<name>/
 *   (the author's own agent writes drafts/<name>/<name>.rail.yaml following AGENT.md)
 *   check   → compile + static checks + grounding against the recording; the agent iterates on this
 *   accept  → the author reviews in an interactive terminal; only then the rail goes to rails/
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import type { Command } from 'commander';
import { displayJson, escapeUnsafe } from '../display.js';
import { paths } from '../paths.js';
import { type AuthProfile, loadAllProfiles, loadProfile } from '../profiles.js';
import { buildRail } from '../recorder/build.js';
import { writeBundle } from '../recorder/bundle.js';
import { type DraftCheck, checkDraft } from '../recorder/draft.js';
import type { DraftMeta } from '../recorder/ground.js';
import { startRecording } from '../recorder/record.js';
import { toYaml } from '../recorder/to-yaml.js';
import { checkTrialParams, loadTrialFile, loadTrialResult, runTrial, saveTrialResult, sourceHash } from '../recorder/trial.js';
import { formatDiagnostic } from '../spec/compile.js';
import { describeLocator } from '../executor/locator.js';
import { type ParamSchema, actionOf } from '../spec/types.js';

const RISKS = ['read', 'write', 'destructive'] as const;
const collect = (v: string, prev: string[]) => [...prev, v];

/** How the author's agent should invoke the CLI: from source (tsx) or the installed binary. */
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
    .option('--profile <profile>', 'use the session saved by `pagerail login` (sets auth_profile and the origin)')
    .option('--origin <origin>', 'site origin (when not using --profile)')
    .option('--allow-origin <origin>', 'additional allowed origin (repeatable)', collect, [])
    .option('--start <path>', 'path or URL to open first; becomes the first goto step', '/')
    .option('--brief <file>', 'file with your explanation of the business and requirements (otherwise asked in the terminal)')
    .option('--drafts <dir>', 'where to write the authoring bundle', 'drafts')
    .option('--literal', 'baseline draft: keep typed values as literals instead of parameters')
    .option('--force', 'overwrite an existing bundle')
    .option('--channel <channel>', 'browser channel, e.g. msedge')
    .option('--no-inspector', 'do not open Playwright Inspector (the window showing the recorded steps as code)')
    .description('record the operation once and explain it; writes an authoring bundle for your agent to turn into a rail')
    .action(async (name: string, opts: {
      risk: string; profile?: string; origin?: string; allowOrigin: string[]; start: string; brief?: string;
      drafts: string; literal?: boolean; force?: boolean; channel?: string; inspector: boolean;
    }) => {
      if (!/^[a-z][a-z0-9_]{2,63}$/.test(name)) throw new Error('rail 名须匹配 ^[a-z][a-z0-9_]{2,63}$');
      if (!(RISKS as readonly string[]).includes(opts.risk)) throw new Error('--risk 须为 read、write 或 destructive');
      const dir = join(opts.drafts, name);
      if (existsSync(dir) && !opts.force) throw new Error(`${dir} 已存在；用 --force 覆盖`);

      let profile: AuthProfile | undefined;
      let statePath: string | undefined;
      if (opts.profile) {
        if (!existsSync(paths.profileConfig(opts.profile))) {
          throw new Error(
            `profile "${opts.profile}" 不存在，请先登录一次：pagerail login ${opts.profile} --origin <站点 origin>` +
              '（或者不用 --profile，改用 --origin 匿名录制）',
          );
        }
        profile = loadProfile(opts.profile);
        statePath = paths.profileState(opts.profile);
        if (!existsSync(statePath)) throw new Error(`profile "${opts.profile}" 还没有登录态，请先运行 pagerail login ${opts.profile}`);
      }
      const originRaw = profile?.origin ?? opts.origin;
      if (!originRaw) throw new Error('请用 --profile 或 --origin 指定站点');
      const origin = new URL(originRaw).origin;
      const allowed = [origin, ...opts.allowOrigin.map((o) => new URL(o).origin).filter((o) => o !== origin)];
      const meta: DraftMeta = { name, risk: opts.risk as DraftMeta['risk'], allowed_origins: allowed, ...(opts.profile ? { auth_profile: opts.profile } : {}) };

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
      console.log('  - 页面弹出的对话框（确认框、离开提示等）由你自己选择，PageRail 会记下你的选择');
      console.log('  - 完成后关闭浏览器窗口，或在这里按 Ctrl+C');
      const session = await startRecording({
        allowedOrigins: allowed,
        start: opts.start,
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

      if (interactive) {
        const more = await readParagraph('\n录制结束。还有要补充的吗？（空行结束，直接回车跳过）');
        if (more.trim()) brief = brief.trim() ? `${brief.trim()}\n\n（录制后补充）\n${more}` : more;
      }

      const built = buildRail(recording, { name, risk: meta.risk, ...(opts.profile ? { authProfile: opts.profile } : {}), ...(opts.literal ? { literal: true } : {}) });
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
      console.log(`  3. （可选）你本人运行 ${cli} draft try ${name} 用新的数据试跑一次`);
      console.log(`  4. 你本人运行 ${cli} draft accept ${name} 审阅并启用`);
      console.log(`  （不用 Agent 时：${cli} draft accept ${name} --baseline 审阅录制器自己的草稿）`);
    });

  const draft = program.command('draft').description('check and accept rails written from a recording');

  draft
    .command('check')
    .argument('<name>', 'rail name')
    .option('--drafts <dir>', 'authoring bundles directory', 'drafts')
    .option('--baseline', "check the recorder's baseline draft instead")
    .option('--no-profiles', 'skip auth profile checks (R11)')
    .description('compile, static checks, and grounding against the recording (run by the authoring agent)')
    .action((name: string, opts: { drafts: string; baseline?: boolean; profiles: boolean }) => {
      const c = checkDraft(name, { draftsDir: opts.drafts, profiles: opts.profiles ? loadAllProfiles() : null, ...(opts.baseline ? { baseline: true } : {}) });
      printDiagnostics(c);
      const errors = c.diagnostics.filter((d) => d.level === 'error').length;
      const warnings = c.diagnostics.length - errors;
      console.log(c.ok ? `通过（${warnings} 条 warning）。请作者运行 draft accept ${name} 审阅。` : `未通过：${errors} 条 error，${warnings} 条 warning。`);
      process.exitCode = c.ok ? 0 : 1;
    });

  draft
    .command('try')
    .argument('<name>', 'rail name')
    .option('--drafts <dir>', 'authoring bundles directory', 'drafts')
    .option('--baseline', "try the recorder's baseline draft instead")
    .option('-p, --param <key=value>', 'trial parameter (repeatable); otherwise trial.json or prompts', collect, [])
    .option('--headed', 'show the browser window')
    .option('--channel <channel>', 'browser channel, e.g. msedge')
    .description('run the draft once with trial data you confirm (interactive terminal only; it really acts on the site)')
    .action(async (name: string, opts: { drafts: string; baseline?: boolean; param: string[]; headed?: boolean; channel?: string }) => {
      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        console.error('pagerail draft try 会真实操作网站，必须由作者本人在交互式终端中运行。');
        process.exitCode = 2;
        return;
      }
      const c = checkDraft(name, { draftsDir: opts.drafts, profiles: loadAllProfiles(), ...(opts.baseline ? { baseline: true } : {}) });
      if (!c.ok || !c.rail || !c.grounding || c.source === undefined) {
        printDiagnostics(c);
        console.error('检查未通过，先修改 rail 再试跑。');
        process.exitCode = 1;
        return;
      }
      const rail = c.rail;
      const source = c.source;
      const props = rail.doc.params.properties;
      const required = new Set(rail.doc.params.required ?? []);
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      let answered = false;
      try {
        // 1. trial data: command line > trial.json (one item of the author's business data) > ask
        let params: Record<string, unknown> | undefined;
        if (opts.param.length) params = coerce(props, opts.param);
        else {
          const tf = loadTrialFile(join(opts.drafts, name));
          if (tf) {
            console.log(`试跑数据（trial.json${tf.source ? `，${escapeUnsafe(tf.source)}` : ''}）：`);
            for (const [k, v] of Object.entries(tf.params)) console.log(`  ${k} = ${displayValue(props[k], v)}`);
            const a = await rl.question('用这组数据试跑？输入 y 使用，其他输入改为逐项填写：');
            if (a.trim().toLowerCase() === 'y') params = tf.params;
          }
        }
        if (!params) {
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
        const t = checkTrialParams(rail, params, c.grounding.samples);
        if (!t.params) {
          console.error(`试跑数据不满足参数约束：${t.errors.join('；')}`);
          process.exitCode = 1;
          return;
        }
        if (t.duplicatesRecording) {
          console.log('！这组数据的幂等键与录制时的数据相同：录制时已经写入过一次，继续会产生重复数据。');
          if ((await rl.question('仍然用它试跑？输入 y 继续，其他输入取消：')).trim().toLowerCase() !== 'y') return void console.log('已取消。');
        }
        const site = rail.doc.allowed_origins[0];
        const what = rail.doc.risk === 'read' ? '只读操作' : rail.doc.risk === 'write' ? '写入操作' : '破坏性操作';
        if ((await rl.question(`将在 ${site} 上真实执行一次${what}。输入 y 开始试跑，其他输入取消：`)).trim().toLowerCase() !== 'y') {
          return void console.log('已取消。');
        }
        answered = true;
        rl.close();

        // 3. run exactly as a real call would
        let profile: AuthProfile | undefined;
        let statePath: string | undefined;
        if (rail.doc.auth_profile) {
          profile = loadProfile(rail.doc.auth_profile);
          statePath = paths.profileState(rail.doc.auth_profile);
        }
        const r = await runTrial(rail, t.params, {
          ...(profile ? { profile } : {}), ...(statePath ? { storageStatePath: statePath } : {}),
          ...(opts.headed ? { headed: true } : {}), ...(opts.channel ? { channel: opts.channel } : {}),
        });
        saveTrialResult(name, {
          at: new Date().toISOString(), ok: r.ok, railSha256: sourceHash(source), committed: r.committed,
          ...(r.error ? { code: r.error.code, ...(r.error.step !== undefined ? { step: r.error.step } : {}) } : {}),
        });
        if (r.ok) {
          console.log(`试跑成功。返回数据：${displayJson(r.data ?? {})}`);
          console.log(`请到网站上确认结果符合预期，然后运行 ${cliPrefix()} draft accept ${name}。`);
        } else {
          const side = r.committed ? '可能已经改动了网站数据，请到网站上核实' : '还没有到提交步骤，网站数据没有改动';
          console.log(`试跑失败：${r.error?.code}${r.error?.step ? `（第 ${r.error.step} 步）` : ''} ${r.error?.detail ?? ''}`);
          console.log(`  ${side}${r.tracePath ? `；执行记录：${r.tracePath}（npx playwright show-trace 查看）` : ''}`);
          process.exitCode = 1;
        }
      } finally {
        if (!answered) rl.close();
      }
    });

  draft
    .command('accept')
    .argument('<name>', 'rail name')
    .option('--drafts <dir>', 'authoring bundles directory', 'drafts')
    .option('--rails <dir>', 'rails directory', 'rails')
    .option('--baseline', "accept the recorder's baseline draft instead of the agent's")
    .option('--force', 'overwrite an existing rail')
    .description('review the draft and enable it (interactive terminal only)')
    .action(async (name: string, opts: { drafts: string; rails: string; baseline?: boolean; force?: boolean }) => {
      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        console.error('pagerail draft accept 必须由作者本人在交互式终端中运行。');
        process.exitCode = 2;
        return;
      }
      const out = join(opts.rails, `${name}.rail.yaml`);
      if (existsSync(out) && !opts.force) throw new Error(`${out} 已存在；用 --force 覆盖`);
      const c = checkDraft(name, { draftsDir: opts.drafts, profiles: loadAllProfiles(), ...(opts.baseline ? { baseline: true } : {}) });
      if (!c.ok || !c.rail || !c.grounding || c.source === undefined) {
        printDiagnostics(c);
        console.error('检查未通过，不能启用。');
        process.exitCode = 1;
        return;
      }

      const show = (s: string) => s.split('\n').map(escapeUnsafe).join('\n');
      console.log(`===== ${c.file} =====`);
      console.log(show(c.source));
      console.log('===== 每一步对应的录制操作 =====');
      const actions = c.record.recording.actions;
      c.rail.doc.steps.forEach((step, i) => {
        const k = actionOf(step);
        const idx = c.grounding?.mapping[i];
        const a = idx === null || idx === undefined ? undefined : actions[idx];
        const what = a ? `录制操作 ${idx! + 1}（${a.kind}${a.pick ? ` ${describeLocator(a.pick.locator)}` : a.url ? ` ${a.url}` : ''}）` : '（检查步骤，不操作页面）';
        console.log(show(`  ${i + 1}. ${k}${step.commit ? ' [commit]' : ''} ← ${what}`));
      });
      const warnings = c.diagnostics.filter((d) => d.level === 'warning');
      if (warnings.length) {
        console.log('===== warning =====');
        for (const d of warnings) console.log(show(formatDiagnostic(d)));
      }
      const notesFile = join(opts.drafts, name, 'NOTES.md');
      if (!opts.baseline && existsSync(notesFile)) {
        console.log('===== Agent 的说明（NOTES.md） =====');
        console.log(show(readFileSync(notesFile, 'utf8').slice(0, 8000)));
      }
      const trial = loadTrialResult(name);
      const tried = !trial
        ? `还没有试跑（可以先运行 ${cliPrefix()} draft try ${name}）`
        : `${trial.ok ? '成功' : `失败（${trial.code ?? '?'}${trial.step ? `，第 ${trial.step} 步` : ''}）`}，${new Date(trial.at).toLocaleString()}`
          + (trial.railSha256 !== sourceHash(c.source) ? '；试跑之后 rail 有修改' : '');
      console.log('==========');
      console.log(`试跑：${tried}`);
      console.log(`risk: ${c.rail.doc.risk}　参数: ${Object.keys(c.rail.doc.params.properties).join(', ') || '（无）'}　commit 步骤: ${c.rail.doc.steps.flatMap((s, i) => (s.commit ? [i + 1] : [])).join(', ') || '（无）'}`);

      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await rl.question(`确认启用为 ${out}？输入 y 确认，其他任意输入取消：`);
      rl.close();
      if (answer.trim().toLowerCase() !== 'y') return void console.log('已取消，未做任何更改。');
      mkdirSync(opts.rails, { recursive: true });
      writeFileSync(out, c.source);
      console.log(`已启用：${out}。Agent 现在可以通过 MCP 调用它（调用时同样经过 Gateway 的校验、限流、碰撞与审批）。`);
    });
}
