/**
 * Batch approval review: `pagerail review` (architecture.md 4.2(4)).
 *
 * Calls that need the user's approval (a destructive rail, or a collision) are not executed: the Gateway
 * records them as pending approvals and the agent carries on with the rest of its batch. When the batch is
 * done the agent runs `pagerail review` (outside MCP, so there is no request timeout): one window on the
 * user's computer lists every pending approval, with a summary by reason, each operation's reasons,
 * parameters and the live state of the conflicting calls. The person chooses 同意 / 拒绝 / 暂不处理 per
 * operation and submits; the command then prints the state of each approval and exits.
 *
 * Only the person's clicks count (browser-confirm.ts): choices and the submit are recorded on trusted
 * clicks only. Approving re-reads the conflicts and waives exactly the ones shown; when they changed, that operation is shown again with a notice and the window waits for another
 * submit. The window is its own visible browser, whether or not rails run headless.
 */
import type { Page } from 'playwright';
import { DECISION_SCRIPT, waitForDecision } from './browser-confirm.js';
import type { ApprovalRow } from '../store/db.js';
import type { Store } from '../store/store.js';
import { openValues } from '../local/local-key.js';
import { launchBrowser } from '../browser/launch.js';
import { DISPLAY_LEGEND, displayText } from '../display.js';

export interface ReviewOptions {
  channel?: string;
  log?: (line: string) => void;
  /** How long the outcome stays visible after the submit. Default 3 s. */
  lingerMs?: number;
  /** Tests only: the window is always visible otherwise. */
  headless?: boolean;
  /** Tests only: how the encrypted sensitive values are opened (default: local-key.ts). */
  open?: (sealed: string | null, approvalId: string) => Record<string, unknown> | null;
  /** Tests only. */
  onPage?: (page: Page) => void;
}

export interface ReviewItem {
  approval_id: string;
  rail: string;
  reasons: string[];
  /** Redacted parameters, as shown to the person (so the agent can match its retry). */
  params: Record<string, unknown>;
  /** approved: retry with `_approval_id`; denied: do not retry; pending: not decided (or to be chosen again). */
  status: string;
  /** Set when an approval could not be granted because the conflicting calls changed meanwhile. */
  note?: string;
}

export interface ReviewResult {
  /** submitted: the person submitted their choices; closed: the window was closed first; none: nothing was pending. */
  outcome: 'submitted' | 'closed' | 'none';
  items: ReviewItem[];
}

const CALL_STATE_LABEL: Record<string, string> = {
  queued: '排队中',
  running: '执行中',
  committing: '提交中',
  succeeded: '已成功',
  failed_unknown: '结果不明（可能已生效）',
};

const REASON_LABEL: Record<string, string> = {
  destructive: '破坏性操作',
  collision: '重复操作（相同操作正在进行、刚刚成功过或上次结果不明）',
};
const REASON_SHORT: Record<string, string> = { destructive: '破坏性操作', collision: '重复操作' };

const when = (ms: number | null) => (ms ? new Date(ms).toLocaleString() : '-');

const PAGE = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>PageRail 待审批操作</title>
<style>
body{font:15px/1.6 system-ui,sans-serif;margin:24px auto;max-width:900px;color:#222;padding:0 16px}
h1{font-size:22px;margin:0 0 8px}
.summary{padding:10px 14px;border-radius:6px;background:#f1f3f5;margin:8px 0 16px}
.item{border:1px solid #ddd;border-radius:8px;padding:12px 14px;margin:12px 0}
.item.destructive{border-color:#c92a2a}
.item h2{font-size:16px;margin:0 0 6px}
.reason{display:inline-block;padding:1px 8px;border-radius:4px;background:#fff4e6;border:1px solid #e8590c;font-size:13px;margin-right:6px}
.reason.destructive{background:#fff5f5;border-color:#c92a2a;font-weight:600}
table{border-collapse:collapse;width:100%;margin:8px 0}td{border:1px solid #eee;padding:4px 8px;vertical-align:top;word-break:break-all;white-space:pre-wrap}
td button{font:inherit;padding:0 8px;cursor:pointer}
td:first-child{width:160px;color:#555;white-space:nowrap}
ul{margin:4px 0;padding-left:20px}li{word-break:break-all;white-space:pre-wrap}
.muted{color:#777;font-size:13px}.notice{color:#c92a2a;font-weight:600;margin:6px 0}
.choices button{font:inherit;padding:4px 14px;margin-right:8px;cursor:pointer;border-radius:6px;border:1px solid #aaa;background:#fff}
.choices button.on.approve{background:#2b8a3e;color:#fff;border-color:#2b8a3e}
.choices button.on.deny{background:#c92a2a;color:#fff;border-color:#c92a2a}
.choices button.on.skip{background:#868e96;color:#fff;border-color:#868e96}
.bar{position:sticky;bottom:0;background:#fff;padding:12px 0;border-top:1px solid #ddd}
.bar button{font:inherit;padding:8px 22px;margin-right:12px;cursor:pointer;border-radius:6px;border:1px solid #888;background:#fff}
#submit{background:#1c7ed6;color:#fff;border-color:#1c7ed6}button:disabled{opacity:.5;cursor:default}
#state{margin-top:8px;font-weight:600}
</style></head><body>
<h1>待审批的操作</h1>
<div class="summary" id="summary"></div>
<p class="muted">逐条选择“同意”“拒绝”或“暂不处理”，然后点“提交”。同意的操作在 1 小时内有效，Agent 重试时才会真正执行；拒绝的操作 10 分钟内不会再被执行；暂不处理的下次审阅时会再出现。${DISPLAY_LEGEND}</p>
<div id="items"></div>
<div class="bar">
  <button type="button" id="all-approve">全部同意</button><button type="button" id="all-deny">全部拒绝</button>
  <button type="button" id="submit" data-decision="submit" disabled>提交</button>
  <div id="state"></div>
</div>
<script>${DECISION_SCRIPT}</script>
<script>
(() => {
  const $ = (id) => document.getElementById(id);
  // the person's choices, recorded on trusted clicks only
  const choices = {};
  window.__pagerailChoices = () => ({ ...choices });
  window.__pagerailState = (text) => { $('state').textContent = text; };
  const mark = (id) => {
    for (const b of document.querySelectorAll('[data-item="' + id + '"] .choices button')) {
      b.classList.toggle('on', (choices[id] || 'skip') === b.dataset.choice);
    }
  };
  const setAll = (e, value) => {
    if (!e.isTrusted) return;
    for (const el of document.querySelectorAll('[data-item]')) { choices[el.dataset.item] = value; mark(el.dataset.item); }
  };
  $('all-approve').addEventListener('click', (e) => setAll(e, 'approve'));
  $('all-deny').addEventListener('click', (e) => setAll(e, 'deny'));
  // a sensitive value: hidden until the person asks for it, fetched from PageRail only then
  const value = (cell, id, name, v) => {
    if (typeof v === 'string') { cell.textContent = v; return; }
    if (!v.available) { cell.textContent = '此值已隐藏，无法核对（没有保存原值）'; cell.className = 'notice'; return; }
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'reveal';
    b.textContent = '此值已隐藏，点击查看';
    b.addEventListener('click', async (e) => {
      if (!e.isTrusted) return;
      const text = await window.__pagerailReveal(id, name);
      if (text === null) { cell.textContent = '此值已隐藏，无法核对（没有保存原值）'; cell.className = 'notice'; }
      else cell.textContent = text;
    });
    cell.appendChild(b);
  };
  window.__pagerailShow = (d) => {
    $('summary').textContent = d.summary;
    const box = $('items');
    box.textContent = '';
    for (const id of Object.keys(choices)) delete choices[id];
    for (const it of d.items) {
      const div = document.createElement('div');
      div.className = 'item' + (it.reasons.some((r) => r[0] === 'destructive') ? ' destructive' : '');
      div.dataset.item = it.id;
      const h = document.createElement('h2');
      h.textContent = it.rail;
      div.appendChild(h);
      for (const [kind, text] of it.reasons) {
        const s = document.createElement('span');
        s.className = 'reason ' + kind;
        s.textContent = text;
        div.appendChild(s);
      }
      if (it.notice) div.appendChild(Object.assign(document.createElement('div'), { className: 'notice', textContent: it.notice }));
      const t = document.createElement('table');
      if (!it.params.length) t.insertRow().insertCell().textContent = '（没有参数）';
      for (const [k, v] of it.params) { const r = t.insertRow(); r.insertCell().textContent = k; value(r.insertCell(), it.id, k, v); }
      div.appendChild(t);
      if (it.collision) {
        div.appendChild(Object.assign(document.createElement('div'), { className: 'muted', textContent: '之前的相同操作（实时状态）：' }));
        const ul = document.createElement('ul');
        if (!it.conflicts.length) ul.appendChild(document.createElement('li')).textContent = '当前已没有冲突的调用。';
        for (const c of it.conflicts) ul.appendChild(document.createElement('li')).textContent = c;
        div.appendChild(ul);
      }
      div.appendChild(Object.assign(document.createElement('div'), { className: 'muted', textContent: '审批编号 ' + it.id + '，创建于 ' + it.created }));
      const ch = document.createElement('div');
      ch.className = 'choices';
      for (const [value, label] of [['approve', '同意'], ['deny', '拒绝'], ['skip', '暂不处理']]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = value;
        b.dataset.choice = value;
        b.textContent = label;
        b.addEventListener('click', (e) => { if (!e.isTrusted) return; choices[it.id] = value; mark(it.id); });
        ch.appendChild(b);
      }
      div.appendChild(ch);
      box.appendChild(div);
      mark(it.id);
    }
    $('state').textContent = d.state;
    window.__pagerailReset();
    window.__pagerailSetButtons(d.items.length > 0);
  };
})();
</script></body></html>`;

/**
 * One review round: show every pending approval, wait (without a time limit other than the approvals'
 * own expiry) for the person to submit or close the window, apply their choices, return each state.
 */
export async function reviewApprovals(store: Store, opts: ReviewOptions = {}): Promise<ReviewResult> {
  const pending = store.listPending(Date.now());
  if (!pending.length) return { outcome: 'none', items: [] };

  /** What each approval's conflicts were when last shown (the ones an approval may waive). */
  const seen = new Map<string, string[]>();
  const notes = new Map<string, string>();
  const involved = pending.map((a) => a.id);
  let outcome: ReviewResult['outcome'] = 'closed';

  const browser = await launchBrowser({ headless: opts.headless ?? false, purpose: 'local', ...(opts.channel ? { channel: opts.channel } : {}) });
  try {
    const page = await (await browser.newContext({ viewport: { width: 1000, height: 800 } })).newPage();
    opts.onPage?.(page);
    const open = opts.open ?? openValues;
    /** Original values by approval, while it is pending. Never logged, never part of the result. */
    const originals = (a: ApprovalRow | undefined) => (a?.status === 'pending' && involved.includes(a.id) ? open(a.sealed, a.id) : null);
    await page.exposeFunction('__pagerailReveal', (id: string, name: string): string | null => {
      const v = originals(store.getApproval(id));
      return v && Object.hasOwn(v, name) ? displayText(v[name]) : null;
    });
    await page.setContent(PAGE);
    const state = (text: string) =>
      page.evaluate((t) => (globalThis as unknown as { __pagerailState(s: string): void }).__pagerailState(t), text).catch(() => {});

    let showing: ApprovalRow[] = pending;
    for (;;) {
      const now = Date.now();
      const rows = showing.map((a) => store.getApproval(a.id)).filter((a): a is ApprovalRow => !!a && a.status === 'pending' && a.expires_at > now);
      if (!rows.length) break;
      const counts = new Map<string, number>();
      const items = rows.map((a) => {
        const conflicts = store.liveConflicts(a, now);
        // approving waives these conflicts, so they are shown even when they came up after the approval was asked for
        const reasons = [...new Set([...(JSON.parse(a.reasons) as string[]), ...(conflicts.length ? ['collision'] : [])])];
        for (const r of reasons) counts.set(r, (counts.get(r) ?? 0) + 1);
        const values = originals(a);
        const hidden = new Set(a.sensitive ? (JSON.parse(a.sensitive) as string[]) : []);
        seen.set(a.id, conflicts.map((c) => c.call_id).sort());
        return {
          id: a.id,
          rail: displayText(a.rail),
          created: when(a.created_at),
          notice: notes.get(a.id) ?? '',
          reasons: reasons.map((r) => [r, REASON_LABEL[r] ?? r]),
          params: Object.entries(JSON.parse(a.params_preview) as Record<string, unknown>).map(([k, v]) => [
            displayText(k),
            hidden.has(k) ? { available: !!values && Object.hasOwn(values, k) } : displayText(v),
          ]),
          collision: reasons.includes('collision'),
          conflicts: conflicts.map((c) =>
            `${CALL_STATE_LABEL[c.state] ?? c.state}，${when(c.ended_at ?? c.started_at ?? c.enqueued_at)}${c.data_json ? `，结果 ${displayText(c.data_json)}` : ''}（调用 ${c.call_id}）`),
        };
      });
      const summary = `共 ${rows.length} 项待审批：${[...counts].map(([r, n]) => `${REASON_SHORT[r] ?? r} ${n} 项`).join('，')}`;
      await page.evaluate((d) => (globalThis as unknown as { __pagerailShow(x: unknown): void }).__pagerailShow(d), {
        summary,
        items,
        state: notes.size ? '有操作需要你重新选择，其余已提交。' : '',
      });
      await page.bringToFront().catch(() => {});

      const latest = Math.max(...rows.map((a) => a.expires_at));
      const decision = await waitForDecision(page, latest - Date.now());
      if (decision.kind !== 'chosen') break; // closed (or everything expired): undecided approvals stay pending
      outcome = 'submitted';
      const choices = await page.evaluate(() => (globalThis as unknown as { __pagerailChoices(): Record<string, string> }).__pagerailChoices());
      const t = Date.now();
      notes.clear();
      const again: ApprovalRow[] = [];
      let approved = 0;
      let denied = 0;
      for (const a of rows) {
        const choice = choices[a.id];
        if (choice === 'deny') {
          if (store.deny(a.id, t)) denied++;
        } else if (choice === 'approve') {
          const fresh = store.getApproval(a.id);
          if (!fresh || fresh.status !== 'pending') continue;
          // waive exactly the conflicts the person saw
          const live = store.liveConflicts(fresh, t).map((c) => c.call_id).sort();
          if (live.join(',') !== (seen.get(a.id) ?? []).join(',')) {
            notes.set(a.id, '之前的相同操作在你审阅期间有了变化，请查看最新情况后重新选择。');
            again.push(fresh);
            continue;
          }
          if (store.approve(a.id, live, t)) approved++;
        }
      }
      opts.log?.(`已提交：同意 ${approved} 项，拒绝 ${denied} 项${again.length ? `，${again.length} 项需要重新选择` : ''}。`);
      if (!again.length) {
        await state(`已提交：同意 ${approved} 项，拒绝 ${denied} 项。窗口即将关闭。`);
        await new Promise<void>((res) => {
          const timer = setTimeout(res, opts.lingerMs ?? 3_000);
          page.once('close', () => {
            clearTimeout(timer);
            res();
          });
        });
        break;
      }
      showing = again;
    }
  } finally {
    await browser.close().catch(() => {});
  }

  const items = involved.flatMap((id) => {
    const a = store.getApproval(id);
    if (!a) return [];
    const note = notes.get(id);
    return [{
      approval_id: a.id,
      rail: a.rail,
      reasons: JSON.parse(a.reasons) as string[],
      params: JSON.parse(a.params_preview) as Record<string, unknown>,
      status: a.status,
      ...(note ? { note } : {}),
    }];
  });
  return { outcome, items };
}
