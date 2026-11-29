/**
 * Approval windows (architecture.md 4.2(4)). When a call needs the user's approval (a destructive rail,
 * or a collision), the MCP server shows it in a visible browser window on the user's computer: the
 * operation, the reasons, the parameters and the live state of the conflicting calls. Only the person's
 * click there approves or denies it (browser-confirm.ts); the decision is written exactly as
 * `pagerail approve` / `deny` would. The agent learns about it from the call result and retries.
 */
import { type Browser, type Page, chromium } from 'playwright';
import { DECISION_SCRIPT, waitForDecision } from '../browser-confirm.js';
import type { ApprovalRow, CallRow } from '../store/db.js';
import type { Store } from '../store/store.js';

export interface ApprovalWindowOptions {
  channel?: string;
  log?: (line: string) => void;
  /** How long the result stays visible after a decision unless the person closes the window. */
  lingerMs?: number;
  /** Tests only: the windows are always visible otherwise. */
  headless?: boolean;
  /** Tests only. */
  onPage?: (approvalId: string, page: Page) => void;
}

export const CALL_STATE_LABEL: Record<string, string> = {
  queued: '排队中',
  running: '执行中',
  committing: '提交中',
  succeeded: '已成功',
  failed_unknown: '结果不明（可能已生效）',
};

const REASON_LABEL: Record<string, string> = {
  destructive: '破坏性操作：每次执行都需要你确认',
  collision: '重复操作：相同的操作正在进行、刚刚成功过，或上次结果不明',
};

const when = (ms: number | null) => (ms ? new Date(ms).toLocaleString() : '-');
const shown = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));

const PAGE = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>PageRail 需要你确认</title>
<style>
body{font:15px/1.6 system-ui,sans-serif;margin:32px auto;max-width:760px;color:#222;padding:0 16px}
h1{font-size:22px;margin:0 0 12px}
.reason{padding:8px 14px;border-radius:6px;margin:8px 0;background:#fff4e6;border:1px solid #e8590c}
.reason.destructive{background:#fff5f5;border-color:#c92a2a;font-weight:600}
table{border-collapse:collapse;width:100%;margin:12px 0}td{border:1px solid #ddd;padding:6px 10px;vertical-align:top;word-break:break-all}
td:first-child{width:180px;color:#555;white-space:nowrap}
h2{font-size:16px;margin:18px 0 6px}ul{margin:4px 0;padding-left:20px}li{word-break:break-all}
.muted{color:#777;font-size:13px}.notice{color:#c92a2a;font-weight:600;margin:10px 0}
button{font:inherit;padding:8px 22px;margin-right:12px;cursor:pointer;border-radius:6px;border:1px solid #888;background:#fff}
#approve{background:#1c7ed6;color:#fff;border-color:#1c7ed6}button:disabled{opacity:.5;cursor:default}
#state{margin-top:14px;font-weight:600}
</style></head><body>
<h1>Agent 请求执行「<span id="rail"></span>」</h1>
<div id="reasons"></div>
<h2>参数</h2>
<table id="params"></table>
<div id="conflicts-box"><h2>之前的相同操作（实时状态）</h2><ul id="conflicts"></ul></div>
<p class="muted">审批编号 <span id="id"></span>，<span id="expires"></span> 前有效。批准后只放行这一次、这组参数的调用；Agent 重试时才会真正执行。</p>
<div class="notice" id="notice"></div>
<button id="approve" type="button" data-decision="approve" disabled>批准</button><button id="deny" type="button" data-decision="deny" disabled>拒绝</button>
<div id="state"></div>
<script>${DECISION_SCRIPT}</script>
<script>
(() => {
  const $ = (id) => document.getElementById(id);
  window.__pagerailState = (text) => { $('state').textContent = text; };
  window.__pagerailShow = (d) => {
    $('rail').textContent = d.rail;
    $('id').textContent = d.id;
    $('expires').textContent = d.expires;
    $('notice').textContent = d.notice;
    $('state').textContent = '';
    const r = $('reasons');
    r.textContent = '';
    for (const [kind, text] of d.reasons) {
      const div = document.createElement('div');
      div.className = 'reason ' + kind;
      div.textContent = text;
      r.appendChild(div);
    }
    const t = $('params');
    t.textContent = '';
    if (!d.params.length) t.insertRow().insertCell().textContent = '（没有参数）';
    for (const [k, v] of d.params) {
      const row = t.insertRow();
      row.insertCell().textContent = k;
      row.insertCell().textContent = v;
    }
    $('conflicts-box').style.display = d.collision ? '' : 'none';
    const ul = $('conflicts');
    ul.textContent = '';
    if (d.collision && !d.conflicts.length) ul.appendChild(document.createElement('li')).textContent = '当前已没有冲突的调用。';
    for (const c of d.conflicts) ul.appendChild(document.createElement('li')).textContent = c;
    window.__pagerailReset();
  };
})();
</script></body></html>`;

function view(a: ApprovalRow, conflicts: CallRow[], notice: string) {
  const reasons = JSON.parse(a.reasons) as string[];
  const preview = JSON.parse(a.params_preview) as Record<string, unknown>;
  return {
    id: a.id,
    rail: a.rail,
    expires: when(a.expires_at),
    notice,
    reasons: reasons.map((r) => [r, REASON_LABEL[r] ?? r]),
    params: Object.entries(preview).map(([k, v]) => [k, shown(v)]),
    collision: reasons.includes('collision'),
    conflicts: conflicts.map((c) =>
      `${CALL_STATE_LABEL[c.state] ?? c.state}，${when(c.ended_at ?? c.started_at ?? c.enqueued_at)}${c.data_json ? `，结果 ${c.data_json}` : ''}（调用 ${c.call_id}）`),
  };
}

export class ApprovalWindows {
  private browser: Promise<Browser> | undefined;
  private readonly open = new Map<string, Page>();
  private readonly running = new Set<Promise<void>>();

  constructor(
    private readonly store: Store,
    private readonly opts: ApprovalWindowOptions = {},
  ) {}

  /** Show the window for a pending approval, or bring it to the front if it is already open. Never throws. */
  show(id: string): void {
    const page = this.open.get(id);
    if (page && !page.isClosed()) {
      void page.bringToFront().catch(() => {});
      return;
    }
    const run: Promise<void> = this.run(id)
      .catch((e: unknown) => this.opts.log?.(`approval window ${id}: ${(e as Error).message}`))
      .finally(() => {
        this.open.delete(id);
        this.running.delete(run);
      });
    this.running.add(run);
  }

  /** Tests: resolves once every window has finished. */
  async idle(): Promise<void> {
    while (this.running.size) await Promise.all([...this.running]);
  }

  async close(): Promise<void> {
    const b = this.browser;
    this.browser = undefined;
    if (b) await (await b).close().catch(() => {});
    await this.idle();
  }

  private getBrowser(): Promise<Browser> {
    if (!this.browser) {
      const b = chromium.launch({ headless: this.opts.headless ?? false, ...(this.opts.channel ? { channel: this.opts.channel } : {}) });
      this.browser = b;
      b.then(
        (browser) => browser.once('disconnected', () => { if (this.browser === b) this.browser = undefined; }),
        () => { if (this.browser === b) this.browser = undefined; }, // try again next time
      );
    }
    return this.browser;
  }

  private async run(id: string): Promise<void> {
    const context = await (await this.getBrowser()).newContext({ viewport: { width: 900, height: 760 } });
    try {
      const page = await context.newPage();
      this.open.set(id, page);
      this.opts.onPage?.(id, page);
      await page.setContent(PAGE);
      const state = (text: string) =>
        page.evaluate((t) => (globalThis as unknown as { __pagerailState(s: string): void }).__pagerailState(t), text).catch(() => {});
      let notice = '';
      for (;;) {
        const a = this.store.getApproval(id);
        const now = Date.now();
        if (!a || a.status !== 'pending' || a.expires_at <= now) {
          await state(a?.status === 'approved' ? '这条审批已经批准过了。' : '这条审批已失效（已处理或已过期）。');
          break;
        }
        const shownConflicts = this.store.liveConflicts(a, now);
        await page.evaluate((d) => (globalThis as unknown as { __pagerailShow(x: unknown): void }).__pagerailShow(d), view(a, shownConflicts, notice));
        await page.bringToFront().catch(() => {});
        const decision = await waitForDecision(page, a.expires_at - now);
        if (decision.kind !== 'chosen') return; // closed or expired: the approval stays pending until it expires
        const now2 = Date.now();
        if (decision.value === 'deny') {
          const ok = this.store.deny(id, now2);
          await state(ok ? '已拒绝。10 分钟内相同的操作会被直接拒绝。' : '这条审批已失效（已处理或已过期）。');
          break;
        }
        // as `pagerail approve`: waive exactly the conflicts the person saw
        const seen = shownConflicts.map((c) => c.call_id).sort().join(',');
        const live = this.store.liveConflicts(a, now2).map((c) => c.call_id);
        if ([...live].sort().join(',') !== seen) {
          notice = '之前的相同操作在你确认期间有了变化，请查看最新情况后重新确认。';
          continue;
        }
        const ok = this.store.approve(id, live, now2);
        await state(ok ? '已批准，15 分钟内有效。Agent 重试后就会执行，这个窗口可以关闭了。' : '批准失败：这条审批已不是待审批状态。');
        break;
      }
      // leave the outcome visible for a moment
      await new Promise<void>((res) => {
        const t = setTimeout(res, this.opts.lingerMs ?? 20_000);
        t.unref();
        page.once('close', () => {
          clearTimeout(t);
          res();
        });
      });
    } finally {
      await context.close().catch(() => {});
    }
  }
}
