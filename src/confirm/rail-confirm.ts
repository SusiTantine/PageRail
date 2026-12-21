/**
 * Enabling or replacing a rail needs the person's click in a window (`draft accept`, `rail put`).
 *
 * Whether a terminal is interactive says nothing about who is at the keyboard: an agent with a shell can
 * allocate a pseudo-terminal. So the decision is taken where only the person can act, as for trials and
 * approvals (browser-confirm.ts): a local page in a browser PageRail starts itself (pipe, no debugging
 * port), whose buttons count trusted clicks only.
 *
 * The window shows what the system knows, not what the agent says about it: the rail source, what changed
 * against the current version, for each step the recorded action it stands for and the write requests that
 * action sent, and the warnings. The agent's own notes (NOTES.md) are not shown here.
 */
import type { Page } from 'playwright';
import { DECISION_SCRIPT, waitForDecision } from './browser-confirm.js';
import { DISPLAY_LEGEND, displayText, escapeUnsafe } from '../display.js';
import type { CompiledRail } from '../spec/compile.js';
import { launchBrowser } from '../browser/launch.js';

export interface RailReviewStep {
  /** e.g. "3. click [commit]". */
  text: string;
  /** Facts recorded by PageRail for this step (recorded action, requests sent). */
  facts: string[];
  /** Shown highlighted: a commit step, or one sent write requests while recording. */
  strong?: boolean;
}

export interface RailReview {
  rail: CompiledRail;
  source: string;
  /** Source of the rail being replaced; undefined when the rail is new. */
  previous?: string;
  /** Who asked for it: shown in the window. */
  startedBy: 'terminal' | 'agent';
  /** Per-step facts (recorded rails); omitted for `rail put`. */
  steps?: RailReviewStep[];
  warnings?: string[];
  /** Further facts, e.g. the trial result. */
  notes?: string[];
  /**
   * The rail PageRail itself builds from the recording (recorded rails): shown as a diff against the rail
   * being confirmed, i.e. what the agent changed.
   */
  skeleton?: { built: string; agent: string };
  /** The lowest risk the recording asks for, and why (recorded requests, the person's marks). */
  floor?: { risk: string; reasons: string[] };
}

export interface RailConfirmOptions {
  channel?: string;
  /** How long the window waits. Default 10 minutes. */
  timeoutMs?: number;
  log?: (line: string) => void;
  /** Tests only: the window is always visible otherwise. */
  headless?: boolean;
  /** Tests only. */
  onPage?: (page: Page) => void;
}

export type RailConfirmOutcome = 'confirmed' | 'cancelled' | 'timeout' | 'closed';

const RISK_TEXT: Record<string, string> = {
  read: '只读：只读取页面，不改动网站数据',
  write: '写入：会在网站上写入数据',
  destructive: '破坏性：会删除或覆盖网站数据，每次调用都要你审批',
};

/** Line diff (longest common subsequence); rails are small. */
export function lineDiff(before: string, after: string): Array<{ op: ' ' | '-' | '+'; line: string }> {
  const a = before.split('\n');
  const b = after.split('\n');
  const n = a.length;
  const m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const out: Array<{ op: ' ' | '-' | '+'; line: string }> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ op: ' ', line: a[i]! });
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) out.push({ op: '-', line: a[i++]! });
    else out.push({ op: '+', line: b[j++]! });
  }
  while (i < n) out.push({ op: '-', line: a[i++]! });
  while (j < m) out.push({ op: '+', line: b[j++]! });
  return out;
}

const PAGE = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>PageRail 启用 rail</title>
<style>
body{font:15px/1.6 system-ui,sans-serif;margin:24px auto;max-width:960px;color:#222;padding:0 16px}
h1{font-size:22px;margin:0 0 8px}h2{font-size:17px;margin:20px 0 6px}
.risk{padding:10px 14px;border-radius:6px;margin:12px 0;background:#fff4e6;border:1px solid #e8590c}
.risk.read{background:#ebfbee;border-color:#2b8a3e}.risk.destructive{background:#fff5f5;border-color:#c92a2a;font-weight:600}
table{border-collapse:collapse;width:100%;margin:8px 0}td{border:1px solid #eee;padding:4px 8px;vertical-align:top;word-break:break-all;white-space:pre-wrap}
td:first-child{width:200px;color:#555}
ol{padding-left:0;list-style:none}li{white-space:pre-wrap;margin:4px 0;padding:4px 8px;border-left:3px solid #ddd}li.strong{border-left-color:#c92a2a;background:#fff5f5}
.fact{color:#555;font-size:13px;margin-left:12px}
pre{background:#f8f9fa;border:1px solid #eee;padding:8px;overflow:auto;font-size:13px;line-height:1.45;margin:6px 0}
pre span{display:block;white-space:pre}pre .add{background:#d3f9d8}pre .del{background:#ffe3e3}
.muted{color:#777;font-size:13px}.warn{color:#c92a2a}
.bar{position:sticky;bottom:0;background:#fff;padding:12px 0;border-top:1px solid #ddd}
.bar button{font:inherit;padding:8px 22px;margin-right:12px;cursor:pointer;border-radius:6px;border:1px solid #888;background:#fff}
#go{background:#1c7ed6;color:#fff;border-color:#1c7ed6}button:disabled{opacity:.5;cursor:default}
#state{margin-top:8px;font-weight:600}
</style></head><body>
<h1 id="title"></h1>
<div>站点：<b id="origins"></b>　发起方：<span id="by"></span></div>
<div id="risk" class="risk"></div>
<p class="muted">这里显示的都是 PageRail 自己记录和计算的内容（rail 原文、改动、录制时每一步实际发出的请求、风险下限），不包含 Agent 写的说明。确认无误再点“启用”。${DISPLAY_LEGEND}</p>
<h2>参数</h2><table id="params"></table>
<div id="steps-box"><h2>步骤</h2><ol id="steps"></ol></div>
<div id="warn-box"><h2>warning</h2><ul id="warnings" class="warn"></ul></div>
<div id="floor-box"><h2>风险下限（由录制决定）</h2><div id="floor"></div><ul id="floor-reasons" class="muted"></ul></div>
<div id="notes-box"><h2>其他</h2><ul id="notes"></ul></div>
<div id="skel-box"><h2>与 PageRail 从录制生成的骨架相比，Agent 改了哪些地方（绿色为 Agent 新增，红色为去掉）</h2><pre id="skeleton"></pre></div>
<h2 id="src-title"></h2><pre id="source"></pre>
<div class="bar">
  <button type="button" id="go" data-decision="go" disabled>启用</button><button type="button" id="cancel" data-decision="cancel" disabled>取消</button>
  <div id="state"></div>
</div>
<script>${DECISION_SCRIPT}</script>
<script>
(() => {
  const $ = (id) => document.getElementById(id);
  const add = (parent, tag, text, cls) => { const e = document.createElement(tag); e.textContent = text; if (cls) e.className = cls; parent.appendChild(e); return e; };
  window.__pagerailState = (text) => { $('state').textContent = text; };
  window.__pagerailShow = (d) => {
    $('title').textContent = d.title;
    $('origins').textContent = d.origins;
    $('by').textContent = d.by;
    $('risk').textContent = '风险：' + d.riskText;
    $('risk').className = 'risk ' + d.risk;
    if (!d.params.length) $('params').insertRow().insertCell().textContent = '（没有参数）';
    for (const [k, v] of d.params) { const r = $('params').insertRow(); r.insertCell().textContent = k; r.insertCell().textContent = v; }
    if (!d.steps) $('steps-box').remove();
    else for (const s of d.steps) {
      const li = add($('steps'), 'li', s.text, s.strong ? 'strong' : '');
      for (const f of s.facts) add(li, 'div', f, 'fact');
    }
    if (!d.warnings.length) $('warn-box').remove(); else for (const w of d.warnings) add($('warnings'), 'li', w);
    if (!d.notes.length) $('notes-box').remove(); else for (const n of d.notes) add($('notes'), 'li', n);
    if (!d.floor) $('floor-box').remove();
    else {
      $('floor').textContent = d.floor.risk + (d.floor.reasons.length ? '' : '（录制中没有看到写请求，你也没有标注）');
      for (const r of d.floor.reasons) add($('floor-reasons'), 'li', r);
    }
    if (!d.skeleton) $('skel-box').remove();
    else if (!d.skeleton.some(([op]) => op !== ' ')) add($('skeleton'), 'span', '（没有改动）');
    else for (const [op, line] of d.skeleton) add($('skeleton'), 'span', op + ' ' + line, op === '+' ? 'add' : op === '-' ? 'del' : '');
    $('src-title').textContent = d.diff ? '与当前版本相比的改动（绿色为新增，红色为删除）' : 'rail 原文';
    for (const [op, line] of d.lines) add($('source'), 'span', op + ' ' + line, op === '+' ? 'add' : op === '-' ? 'del' : '');
    window.__pagerailSetButtons(true);
  };
})();
</script></body></html>`;

/** Show the rail in its own visible window and wait for the person to click 启用 or 取消. */
export async function confirmRail(review: RailReview, opts: RailConfirmOptions = {}): Promise<RailConfirmOutcome> {
  const doc = review.rail.doc;
  const sensitive = new Set(review.rail.sensitiveParams);
  const lines = review.previous === undefined
    ? review.source.split('\n').map((line) => [' ', line])
    : lineDiff(review.previous, review.source).map((d) => [d.op, d.line]);
  const data = {
    title: `${review.previous === undefined ? '启用' : '替换'} rail「${displayText(doc.name)}」`,
    origins: doc.allowed_origins.map(displayText).join('、'),
    by: review.startedBy === 'agent' ? 'Agent（需要你在这里确认）' : '终端',
    risk: doc.risk,
    riskText: RISK_TEXT[doc.risk] ?? doc.risk,
    params: Object.entries(doc.params.properties).map(([k, p]) => [
      displayText(k),
      displayText(`${JSON.stringify(p)}${doc.params.required?.includes(k) ? '，必填' : ''}${sensitive.has(k) ? '，敏感' : ''}`),
    ]),
    steps: review.steps?.map((s) => ({ text: displayText(s.text), facts: s.facts.map(displayText), strong: !!s.strong })),
    warnings: (review.warnings ?? []).map(displayText),
    notes: (review.notes ?? []).map(displayText),
    diff: review.previous !== undefined,
    lines: lines.map(([op, line]) => [op, escapeUnsafe(line ?? '')]),
    floor: review.floor ? { risk: displayText(review.floor.risk), reasons: review.floor.reasons.map(displayText) } : null,
    skeleton: review.skeleton === undefined ? null : lineDiff(review.skeleton.built, review.skeleton.agent).map((x) => [x.op, escapeUnsafe(x.line)]),
  };

  const browser = await launchBrowser({ headless: opts.headless ?? false, purpose: 'local', ...(opts.channel ? { channel: opts.channel } : {}) });
  try {
    const page = await (await browser.newContext({ viewport: { width: 1000, height: 800 } })).newPage();
    opts.onPage?.(page);
    await page.setContent(PAGE);
    await page.evaluate((d) => (globalThis as unknown as { __pagerailShow(x: unknown): void }).__pagerailShow(d), data);
    await page.bringToFront().catch(() => {});
    opts.log?.('请在打开的窗口中查看这个 rail，点击“启用”或“取消”。');
    const decision = await waitForDecision(page, opts.timeoutMs ?? 10 * 60_000);
    if (decision.kind !== 'chosen') return decision.kind;
    return decision.value === 'go' ? 'confirmed' : 'cancelled';
  } finally {
    await browser.close().catch(() => {});
  }
}

export const NOT_CONFIRMED_TEXT: Record<Exclude<RailConfirmOutcome, 'confirmed'>, string> = {
  cancelled: '在窗口中点了取消',
  timeout: '10 分钟内没有在窗口中确认',
  closed: '窗口被关闭',
};
