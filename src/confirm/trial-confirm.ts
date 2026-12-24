/**
 * The trial's confirmation page, shown in the trial's own window before anything happens (recorder/trial.ts).
 * Only a real click of the person counts (browser-confirm.ts); the page has no network access and the values
 * are set as text, never as HTML.
 */
import type { Page } from 'playwright';
import { DISPLAY_LEGEND, displayText } from '../display.js';
import type { CompiledRail } from '../spec/compile.js';
import { DECISION_SCRIPT, waitForDecision } from './browser-confirm.js';

const RISK_TEXT: Record<string, string> = {
  read: '只读操作：只读取页面，不改动网站数据',
  write: '写入操作：会在网站上真实写入数据',
  destructive: '破坏性操作：会在网站上真实删除或覆盖数据，可能无法恢复',
};

const CONFIRM_HTML = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>PageRail 试跑确认</title>
<style>
body{font:15px/1.6 system-ui,sans-serif;margin:40px auto;max-width:760px;color:#222}
h1{font-size:22px;margin:0 0 16px}
.risk{padding:10px 14px;border-radius:6px;margin:12px 0;background:#fff4e6;border:1px solid #e8590c}
.risk.read{background:#ebfbee;border-color:#2b8a3e}.risk.destructive{background:#fff5f5;border-color:#c92a2a;font-weight:600}
table{border-collapse:collapse;width:100%;margin:12px 0}td{border:1px solid #ddd;padding:6px 10px;vertical-align:top;word-break:break-all;white-space:pre-wrap}
td:first-child{width:180px;color:#555;white-space:nowrap}
.muted{color:#777;font-size:13px}
button{font:inherit;padding:8px 22px;margin-right:12px;cursor:pointer;border-radius:6px;border:1px solid #888;background:#fff}
#go{background:#1c7ed6;color:#fff;border-color:#1c7ed6}button:disabled{opacity:.5;cursor:default}
#state{margin-top:14px;font-weight:600}
</style></head><body>
<h1>确认试跑 rail「<span id="name"></span>」</h1>
<div>站点：<b id="site"></b></div>
<div id="risk" class="risk"></div>
<div>发起方：<span id="by"></span></div>
<div class="muted" id="source"></div>
<table id="params"></table>
<p class="muted">点击“开始试跑”后，PageRail 会在这个窗口里按 rail 的步骤真实执行一次（共 <span id="steps"></span> 步），你可以看着它操作。试跑结束后，最终页面会停留几秒，然后窗口自动关闭；结果会报告给发起试跑的终端或 Agent。${DISPLAY_LEGEND}</p>
<button id="go" type="button" data-decision="go" disabled>开始试跑</button><button id="cancel" type="button" data-decision="cancel" disabled>取消</button>
<div id="state"></div>
<script>${DECISION_SCRIPT}</script>
<script>
(() => {
  const $ = (id) => document.getElementById(id);
  window.__pagerailState = (text) => { $('state').textContent = text; };
  window.__pagerailShow = (d) => {
    $('name').textContent = d.name;
    $('site').textContent = d.site;
    $('risk').textContent = d.riskText;
    $('risk').className = 'risk ' + d.risk;
    $('by').textContent = d.by;
    $('source').textContent = d.source ? '数据来源（Agent 填写，未经核实）：' + d.source : '';
    $('steps').textContent = String(d.steps);
    const t = $('params');
    if (!d.params.length) t.insertRow().insertCell().textContent = '（这个 rail 没有参数）';
    for (const [k, v] of d.params) {
      const r = t.insertRow();
      r.insertCell().textContent = k;
      r.insertCell().textContent = v;
    }
    // only now that everything is shown can the person decide
    window.__pagerailSetButtons(true);
  };
})();
</script></body></html>`;

export interface TrialConfirmInfo {
  rail: CompiledRail;
  params: Record<string, unknown>;
  startedBy: 'terminal' | 'agent';
  /** Where the trial data came from (trial.json's note). */
  source?: string;
}

export type TrialDecision = 'go' | 'cancelled' | 'timeout' | 'closed';

/** Show what is about to run and wait for the person's click; the page's status line tells them the outcome. */
export async function confirmTrialInPage(page: Page, info: TrialConfirmInfo, timeoutMs: number): Promise<TrialDecision> {
  const { rail, params } = info;
  const sensitive = new Set(rail.sensitiveParams);
  await page.setContent(CONFIRM_HTML);
  await page.evaluate((d) => (globalThis as unknown as { __pagerailShow(x: unknown): void }).__pagerailShow(d), {
    name: displayText(rail.doc.name),
    site: displayText(rail.doc.allowed_origins[0] ?? ''),
    risk: rail.doc.risk,
    riskText: RISK_TEXT[rail.doc.risk] ?? rail.doc.risk,
    by: info.startedBy === 'agent' ? 'Agent（由你在这里确认）' : '终端',
    source: displayText(info.source ?? ''),
    steps: rail.doc.steps.length,
    params: Object.entries(params).map(([k, v]) => [displayText(k), sensitive.has(k) ? '●●●●（敏感参数，不显示）' : displayText(v)]),
  });
  const decision = await waitForDecision(page, timeoutMs);
  const state = (text: string) =>
    page.evaluate((t) => (globalThis as unknown as { __pagerailState(s: string): void }).__pagerailState(t), text).catch(() => {});
  if (decision.kind === 'chosen' && decision.value === 'go') {
    await state('已确认，正在试跑……');
    return 'go';
  }
  await state('已取消，可以关闭这个窗口。');
  return decision.kind === 'chosen' ? 'cancelled' : decision.kind;
}
