#!/usr/bin/env node
/** PageRail CLI (architecture.md 4.5). */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Command } from 'commander';
import { chromium } from 'playwright';
import { stringify } from 'yaml';
import { displayJson } from '../display.js';
import { reviewApprovals } from '../gateway/approval-window.js';
import { normalizeApprovalId } from '../gateway/ids.js';
import { createMcpServer } from '../mcp/server.js';
import { paths } from '../paths.js';
import { proxyLaunchOptions } from '../proxy.js';
import { type AuthProfile, loadAllProfiles, loadProfile } from '../profiles.js';
import { putRail, putSite, removeRail, removeSite } from '../rails-admin.js';
import { findSite, loadSites } from '../sites.js';
import { createRuntime, openStore } from '../runtime.js';
import { type CompiledRail, compileRailDir, formatDiagnostic } from '../spec/compile.js';
import { registerRecordCommands } from './record-commands.js';
import type { CallRow } from '../store/db.js';

const program = new Command();
program.name('pagerail').description('Turn fixed web operations into safe, on-rails tools for AI agents');

// ---------------------------------------------------------------- check
program
  .command('check')
  .argument('[dir]', 'directory with *.rail.yaml', 'rails')
  .option('--no-profiles', 'skip auth profile checks (R11), e.g. in CI')
  .description('compile rails and run static checks')
  .action((dir: string, opts: { profiles: boolean }) => {
    const { rails, failures } = compileRailDir(dir, { profiles: opts.profiles ? loadAllProfiles() : null });
    for (const r of rails) {
      console.log(`ok    ${r.doc.name}`);
      for (const w of r.warnings) console.log(formatDiagnostic(w));
    }
    for (const f of failures) console.log(`FAIL  ${f.message}`);
    process.exitCode = failures.length ? 1 : 0;
  });

// ---------------------------------------------------------------- run
const collect = (v: string, prev: string[]) => [...prev, v];

function coerceParams(rail: CompiledRail | undefined, pairs: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const pair of pairs) {
    const i = pair.indexOf('=');
    if (i <= 0) throw new Error(`--param 须为 key=value 形式：${pair}`);
    const key = pair.slice(0, i);
    const raw = pair.slice(i + 1);
    const type = rail?.doc.params.properties[key]?.type;
    if (type === 'integer' || type === 'number') {
      const n = Number(raw);
      if (raw.trim() === '' || !Number.isFinite(n)) throw new Error(`参数 ${key} 应为数字`);
      out[key] = n;
    } else if (type === 'boolean') {
      if (raw !== 'true' && raw !== 'false') throw new Error(`参数 ${key} 应为 true 或 false`);
      out[key] = raw === 'true';
    } else out[key] = raw; // strings, _approval_id, and unknown keys (validation reports those)
  }
  return out;
}

interface BrowserOpts {
  rails: string;
  headless?: boolean;
  channel?: string;
  trace: boolean;
}
const browserOptions = (c: Command) =>
  c
    .option('--rails <dir>', 'rails directory', 'rails')
    .option('--headless', 'run without a visible browser window (by default the run is visible)')
    .option('--channel <channel>', 'browser channel, e.g. msedge')
    .option('--no-trace', 'do not save a trace on failure');

browserOptions(
  program
    .command('run')
    .argument('<rail>', 'rail name')
    .option('-p, --param <key=value>', 'parameter (repeatable); use _approval_id=<id> after an approval', collect, []),
)
  .description('call a rail once through the gateway (same policy as MCP calls)')
  .action(async (name: string, opts: BrowserOpts & { param: string[] }) => {
    const rt = createRuntime({ railsDir: opts.rails, trace: opts.trace, ...(opts.headless ? { headless: true } : {}), ...(opts.channel ? { channel: opts.channel } : {}) });
    try {
      const failed = rt.failures.find((f) => f.file?.includes(name));
      if (failed) {
        console.error(failed.message);
        process.exitCode = 2;
        return;
      }
      const params = coerceParams(rt.rails.find((r) => r.doc.name === name), opts.param);
      const result = await rt.gateway.call({ rail: name, params, origin: 'cli' });
      console.log(JSON.stringify(result, null, 2));
      process.exitCode = result.ok ? 0 : 1;
    } finally {
      await rt.close();
    }
  });

// ---------------------------------------------------------------- mcp
browserOptions(program.command('mcp'))
  .description('start the MCP server on stdio (one tool per rail)')
  .action(async (opts: BrowserOpts) => {
    // stdout carries JSON-RPC: every diagnostic goes to stderr
    const log = (m: string) => process.stderr.write(`[pagerail] ${m}\n`);
    const rt = createRuntime({
      railsDir: opts.rails, trace: opts.trace,
      ...(opts.headless ? { headless: true } : {}), ...(opts.channel ? { channel: opts.channel } : {}),
    });
    if (rt.failures.length) {
      for (const f of rt.failures) log(f.message);
      log('refusing to start with invalid rails (no partial tool sets)');
      await rt.close();
      process.exitCode = 1;
      return;
    }
    for (const r of rt.rails) for (const w of r.warnings) log(`${r.doc.name}: ${formatDiagnostic(w).trim()}`);
    const server = createMcpServer(rt.gateway, rt.rails, log);
    // hot reload: follow the rails directory; a set with any invalid rail is never swapped in
    const stopWatching = rt.watch((r) => {
      if (!r.ok) {
        for (const f of r.failures) log(f.message);
        log(`rails changed but some do not compile: still serving the previous ${rt.rails.length} rail(s)`);
        return;
      }
      if (!r.added.length && !r.changed.length && !r.removed.length) return;
      for (const rail of r.rails) if ([...r.added, ...r.changed].includes(rail.doc.name)) {
        for (const w of rail.warnings) log(`${rail.doc.name}: ${formatDiagnostic(w).trim()}`);
      }
      log(`reloaded rails: added [${r.added.join(', ')}] changed [${r.changed.join(', ')}] removed [${r.removed.join(', ')}]`
        + (r.expiredApprovals ? `; ${r.expiredApprovals} approval(s) of changed/removed rails expired` : ''));
      void server.setRails(r.rails);
    });
    let closing = false;
    const shutdown = async () => {
      if (closing) return;
      closing = true;
      stopWatching();
      await server.close().catch(() => {});
      await rt.close();
    };
    server.onclose = () => void shutdown();
    process.once('SIGINT', () => void shutdown().then(() => process.exit(0)));
    process.once('SIGTERM', () => void shutdown().then(() => process.exit(0)));
    await server.connect(new StdioServerTransport());
    log(`serving ${rt.rails.length} rail(s): ${rt.rails.map((r) => r.doc.name).join(', ')}`);
  });

// ---------------------------------------------------------------- approvals
const STATE_LABEL: Record<string, string> = {
  queued: '排队中',
  running: '执行中',
  committing: '提交中',
  succeeded: '已成功',
  failed_unknown: '结果不明（可能已生效）',
};
const when = (ms: number | null) => (ms ? new Date(ms).toLocaleString() : '-');

function describeConflict(c: CallRow): string {
  const data = c.data_json ? `，结果 ${displayJson(JSON.parse(c.data_json))}` : '';
  return `  - ${c.call_id}：${STATE_LABEL[c.state] ?? c.state}，${when(c.ended_at ?? c.started_at ?? c.enqueued_at)}${data}`;
}

program
  .command('pending')
  .description('list approvals waiting for a decision')
  .action(() => {
    const store = openStore();
    const list = store.listPending(Date.now());
    if (!list.length) console.log('没有待审批项。');
    for (const a of list) {
      console.log(`${a.id}  ${a.rail}  原因 ${(JSON.parse(a.reasons) as string[]).join('+')}  创建于 ${when(a.created_at)}`);
      console.log(`          参数 ${displayJson(JSON.parse(a.params_preview))}`);
    }
    store.db.close();
  });

program
  .command('review')
  .option('--channel <channel>', 'browser channel, e.g. msedge')
  .description('open the review window with every pending approval; the user decides each one, then the result is printed as JSON')
  .action(async (opts: { channel?: string }) => {
    // Run by the agent after a batch (outside MCP: no request timeout). It waits until the user submits
    // or closes the window; it cannot approve anything by itself.
    const store = openStore();
    try {
      const pending = store.listPending(Date.now()).length;
      if (pending) process.stderr.write(`已打开审批窗口（${pending} 项待审批），等待用户逐条处理并提交……\n`);
      const r = await reviewApprovals(store, {
        ...(opts.channel ? { channel: opts.channel } : {}),
        log: (l) => process.stderr.write(`${l}\n`),
      });
      const count = (s: string) => r.items.filter((i) => i.status === s).length;
      const message =
        r.outcome === 'none' ? '目前没有待审批的操作。'
          : `${r.outcome === 'submitted' ? '用户已提交' : '用户关闭了窗口，没有提交'}：同意 ${count('approved')} 项，拒绝 ${count('denied')} 项，`
            + `未处理 ${count('pending')} 项。approved 的操作带 _approval_id 用原参数重试；denied 的不要重试；pending 的仍在等待，可以稍后再运行 pagerail review。`;
      console.log(JSON.stringify({ ...r, message }));
    } finally {
      store.db.close();
    }
  });

program
  .command('approve')
  .argument('<id>', 'approval id')
  .description('review and approve a pending operation (interactive terminal only)')
  .action(async (raw: string) => {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      console.error('pagerail approve 必须由用户本人在交互式终端中运行。');
      process.exitCode = 2;
      return;
    }
    const id = normalizeApprovalId(raw);
    const store = openStore();
    try {
      const a = id ? store.getApproval(id) : undefined;
      const now = Date.now();
      if (!a) return void (console.error('找不到这条审批。'), (process.exitCode = 1));
      if (a.status !== 'pending' || a.expires_at <= now) return void (console.error(`这条审批当前状态为 ${a.status}，无法批准。`), (process.exitCode = 1));

      const reasons = JSON.parse(a.reasons) as string[];
      const conflicts = store.liveConflicts(a, now);
      console.log(`审批 ${a.id}`);
      console.log(`  rail：${a.rail}`);
      console.log(`  原因：${reasons.map((r) => (r === 'destructive' ? '破坏性操作' : '重复操作（碰撞）')).join('、')}`);
      console.log(`  参数：${displayJson(JSON.parse(a.params_preview))}`);
      console.log(`  参数哈希：${a.params_hash.slice(0, 16)}`);
      if (reasons.includes('collision')) {
        console.log(conflicts.length ? '  当前冲突的调用（实时状态）：' : '  当前已没有冲突的调用。');
        for (const c of conflicts) console.log(describeConflict(c));
      }
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await rl.question('确认批准这次操作？输入 y 确认，其他任意输入取消：');
      rl.close();
      if (answer.trim().toLowerCase() !== 'y') return void console.log('已取消，未做任何更改。');

      const now2 = Date.now();
      const shown = conflicts.map((c) => c.call_id).sort().join(',');
      const live = store.liveConflicts(a, now2).map((c) => c.call_id);
      if ([...live].sort().join(',') !== shown) {
        console.error('冲突状态在你确认期间发生了变化，请重新运行 pagerail approve 查看最新情况。');
        process.exitCode = 1;
        return;
      }
      if (!store.approve(a.id, live, now2)) return void (console.error('批准失败：审批已不是待审批状态。'), (process.exitCode = 1));
      console.log(`已批准，1 小时内有效。请让 Agent 带上 _approval_id=${a.id} 重试同一操作。`);
    } finally {
      store.db.close();
    }
  });

program
  .command('deny')
  .argument('<id>', 'approval id')
  .description('deny a pending operation')
  .action((raw: string) => {
    const id = normalizeApprovalId(raw);
    const store = openStore();
    const ok = id ? store.deny(id, Date.now()) : false;
    console.log(ok ? `已拒绝 ${id}。10 分钟内相同操作会被直接拒绝。` : '找不到待审批的这条记录。');
    process.exitCode = ok ? 0 : 1;
    store.db.close();
  });

// ---------------------------------------------------------------- rails
// Adding, changing and removing rails. The author's agent may run these after the author explicitly
// agreed in the chat (skills/pagerail/SKILL.md); a running MCP server reloads the rails by itself.
const rail = program.command('rail').description('list, add / replace and remove rails (a running MCP server reloads them)');

rail
  .command('ls')
  .option('--rails <dir>', 'rails directory', 'rails')
  .option('--site <code>', 'only the rails of this site')
  .description('list the rails as JSON')
  .action((opts: { rails: string; site?: string }) => {
    const { rails, failures } = existsSync(opts.rails) ? compileRailDir(opts.rails, { profiles: loadAllProfiles() }) : { rails: [], failures: [] };
    console.log(JSON.stringify({
      rails: rails.filter((r) => !opts.site || r.doc.site === opts.site).map((r) => ({
        name: r.doc.name,
        description: r.doc.description,
        risk: r.doc.risk,
        site: r.doc.site ?? null,
        params: r.doc.params.properties,
        required: r.doc.params.required ?? [],
        ...(r.doc.auth_profile ? { auth_profile: r.doc.auth_profile } : {}),
        file: r.file,
      })),
      invalid: failures.map((f) => ({ file: f.file, errors: f.diagnostics.filter((d) => d.level === 'error').map((d) => formatDiagnostic(d).trim()) })),
    }));
  });

rail
  .command('put')
  .argument('<file>', 'rail YAML to add, or to replace the rail with the same name')
  .option('--rails <dir>', 'rails directory', 'rails')
  .description('add or replace a rail after compiling and checking it; the previous version is kept in the history')
  .action((file: string, opts: { rails: string }) => {
    const store = openStore();
    try {
      const r = putRail(opts.rails, readFileSync(file, 'utf8'), store);
      console.log(JSON.stringify(r));
      process.exitCode = r.status === 'invalid' ? 1 : 0;
    } finally {
      store.db.close();
    }
  });

rail
  .command('rm')
  .argument('<name>', 'rail name')
  .option('--rails <dir>', 'rails directory', 'rails')
  .description('remove a rail; its file is kept in the history')
  .action((name: string, opts: { rails: string }) => {
    const store = openStore();
    try {
      const r = removeRail(opts.rails, name, store);
      console.log(JSON.stringify(r));
      process.exitCode = r.status === 'removed' ? 0 : 1;
    } finally {
      store.db.close();
    }
  });

// ---------------------------------------------------------------- site
const site = program.command('site').description('the site table (sites.yaml in the rails directory): list, add / change and remove sites');

site
  .command('ls')
  .option('--rails <dir>', 'rails directory', 'rails')
  .option('--url <url>', 'only the site this URL belongs to (e.g. a link the user pasted)')
  .description('list the sites as JSON, with the rails of each')
  .action((opts: { rails: string; url?: string }) => {
    const sites = loadSites(opts.rails);
    const { rails } = existsSync(opts.rails) ? compileRailDir(opts.rails, { profiles: loadAllProfiles(), sites }) : { rails: [] };
    const match = opts.url ? findSite(sites, opts.url) : undefined;
    const list = opts.url ? (match ? [match] : []) : [...sites.values()];
    console.log(JSON.stringify({
      sites: list.map((s) => ({ code: s.code, title: s.title, url: s.url, rails: rails.filter((r) => r.doc.site === s.code).map((r) => r.doc.name) })),
    }));
  });

site
  .command('put')
  .argument('<code>', 'site code: lowercase letters and digits, also the name prefix of its rails (e.g. wp)')
  .requiredOption('--title <title>', 'name of the site, as people call it')
  .requiredOption('--url <url>', 'entry URL of the site')
  .option('--rails <dir>', 'rails directory', 'rails')
  .description("add a site, or change its name or address (refused when one of its rails would no longer pass the checks)")
  .action((code: string, opts: { title: string; url: string; rails: string }) => {
    const store = openStore();
    try {
      const r = putSite(opts.rails, code, { title: opts.title, url: opts.url }, store);
      console.log(JSON.stringify(r));
      process.exitCode = r.status === 'invalid' ? 1 : 0;
    } finally {
      store.db.close();
    }
  });

site
  .command('rm')
  .argument('<code>', 'site code')
  .option('--rails <dir>', 'rails directory', 'rails')
  .description('remove a site that no rail uses; the previous table is kept in the history')
  .action((code: string, opts: { rails: string }) => {
    const r = removeSite(opts.rails, code);
    console.log(JSON.stringify(r));
    process.exitCode = r.status === 'removed' ? 0 : 1;
  });

// ---------------------------------------------------------------- login
program
  .command('login')
  .argument('<profile>', 'profile name, e.g. wp_admin')
  .option('--origin <origin>', 'site origin (required when the profile does not exist yet)')
  .option('--login-url-pattern <regex>', 'URL pattern of the login page, used to detect AUTH_EXPIRED')
  .option('--start <path>', 'path to open first', '/')
  .option('--channel <channel>', 'browser channel, e.g. msedge')
  .description('log in manually in a browser window and save the session (PageRail never types your password)')
  .action(async (name: string, opts: { origin?: string; loginUrlPattern?: string; start: string; channel?: string }) => {
    if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new Error('profile 名须为 snake_case');
    const configPath = paths.profileConfig(name);
    let profile: AuthProfile;
    if (existsSync(configPath)) profile = loadProfile(name);
    else {
      if (!opts.origin) throw new Error(`profile "${name}" 不存在，请用 --origin 指定站点`);
      const origin = new URL(opts.origin).origin;
      mkdirSync(dirname(configPath), { recursive: true });
      const cfg: Record<string, string> = { origin, locale: 'en-US' };
      if (opts.loginUrlPattern) cfg.login_url_pattern = opts.loginUrlPattern;
      writeFileSync(configPath, stringify(cfg));
      profile = loadProfile(name);
      console.log(`已创建 ${configPath}`);
    }

    const browser = await chromium.launch({ headless: false, ...(opts.channel ? { channel: opts.channel } : {}), ...proxyLaunchOptions() });
    const context = await browser.newContext({ ...(profile.locale ? { locale: profile.locale } : {}) });
    const page = await context.newPage();
    await page.goto(new URL(opts.start, profile.origin).href);
    console.log('请在打开的浏览器窗口中手动登录；登录完成后关闭该窗口，登录态会自动保存。');

    // Snapshot the session periodically: closing the last window may tear the context down.
    let last: Awaited<ReturnType<typeof context.storageState>> | undefined;
    const timer = setInterval(() => {
      context.storageState().then((s) => (last = s), () => {});
    }, 1000);
    await new Promise<void>((res) => {
      page.once('close', () => res());
      browser.once('disconnected', () => res());
    });
    clearInterval(timer);
    const finalState = await context.storageState().catch(() => last);
    await browser.close().catch(() => {});
    if (!finalState) throw new Error('未能读取登录态');

    const statePath = paths.profileState(name);
    writeFileSync(statePath, JSON.stringify(finalState, null, 2), { mode: 0o600 });
    try {
      chmodSync(statePath, 0o600);
    } catch {
      /* not supported on every platform */
    }
    const host = new URL(profile.origin).hostname;
    const n = finalState.cookies.filter((c) => host.endsWith(c.domain.replace(/^\./, ''))).length;
    console.log(`已保存登录态到 ${statePath}（该站点 cookie ${n} 个）`);
  });

// ---------------------------------------------------------------- record / draft
registerRecordCommands(program);

program.parseAsync().catch((e: Error) => {
  console.error(e.message);
  process.exitCode = 2;
});
