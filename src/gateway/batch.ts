/**
 * Batch calls (architecture.md 4.2(7)): one rail, many parameter sets, run one after another in a single call.
 * Every item is an ordinary Gateway call (validation, rate limits, approvals, idempotency, audit); the batch only
 * checks all items up front, paces itself on rate limits, and stops where carrying on would be unsafe.
 */
import type { ErrorCode } from '../errors.js';
import { checkUploads } from '../executor/uploads.js';
import { BATCH_MAX_ITEMS, type CompiledRail } from '../spec/compile.js';
import { newCallId, normalizeApprovalId } from './ids.js';
import type { BatchResult, CallResult } from './result.js';

const BUSY_WAIT_MS = 2_000;
const BUSY_MAX_TRIES = 30;

export interface BatchRequest {
  rail: string;
  /** Raw, unvalidated `_items`. */
  items: unknown;
  /** Other arguments sent next to `_items` (the batch is refused rather than guessing which was meant). */
  otherArgs?: string[];
  origin: 'mcp' | 'cli';
  signal?: AbortSignal;
  /** Fractional progress: items done plus the share of the current item's steps. */
  onProgress?: (done: number, total: number) => void;
  /** Applied to each item's envelope before the batch looks at it (the MCP adapter checks the output schema). */
  check?: (r: CallResult) => CallResult;
}

export interface BatchDeps {
  rail: CompiledRail | undefined;
  call: (params: unknown, onProgress: (done: number, total: number) => void) => Promise<CallResult>;
  /** Pending approvals are reviewed with `pagerail review` (otherwise `pagerail approve`). */
  approvalReview: boolean;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });

function rejected(rail: string, message: string): CallResult {
  return {
    ok: false, call_id: newCallId(), rail, status: 'REJECTED', side_effect: 'none', data: null,
    error: { code: 'INVALID_PARAMS', message }, approval: null, trust: { data: 'untrusted_page_content' },
  };
}

/** Problems with one item, checked before anything runs; null when the item is fine. */
function itemProblem(rail: CompiledRail, item: unknown): string | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return '每一项必须是参数对象';
  const params = structuredClone(item) as Record<string, unknown>;
  if ('_items' in params) return '项内不能再嵌套 _items';
  if ('_approval_id' in params) {
    const v = params._approval_id;
    if (typeof v !== 'string' || !normalizeApprovalId(v)) return '_approval_id 格式不正确';
    delete params._approval_id;
  }
  if (!rail.validateParams(params)) {
    return `参数不符合 schema：${(rail.validateParams.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.keyword}`).join('; ')}`;
  }
  const upload = checkUploads(rail.doc.steps, params);
  return upload ? `step ${upload.step}: 上传文件不可用（${upload.problem}）` : null;
}

export async function runBatch(req: BatchRequest, deps: BatchDeps): Promise<BatchResult> {
  const results: BatchResult['results'] = [];
  const total = Array.isArray(req.items) ? req.items.length : 0;
  const finish = (stopped: BatchResult['batch']['stopped']): BatchResult => {
    const count = (s: CallResult['status']) => results.filter((r) => r.status === s).length;
    const batch = {
      total,
      succeeded: count('SUCCEEDED'),
      pending_approval: count('PENDING_APPROVAL'),
      rejected: count('REJECTED'),
      failed: count('FAILED'),
      not_run: total - results.length,
      stopped,
      message: '',
    };
    const parts = [`共 ${total} 项：成功 ${batch.succeeded}，待审批 ${batch.pending_approval}，被拒绝 ${batch.rejected}，失败 ${batch.failed}，未执行 ${batch.not_run}。`];
    if (stopped) parts.push(stopped.message);
    if (batch.pending_approval) {
      parts.push(deps.approvalReview
        ? '待审批的项没有执行：这一批其余操作都做完后运行 pagerail review，让用户逐条审批，再把用户同意的项各自带上 _approval_id、用原参数重新批量调用。'
        : '待审批的项没有执行：请让用户在终端用 pagerail approve 批准，再把批准的项各自带上 _approval_id、用原参数重新批量调用。');
    }
    if (batch.rejected) parts.push('被拒绝的项见各自的 error。');
    batch.message = parts.join('');
    return { ok: total > 0 && batch.succeeded === total, rail: req.rail, batch, results, trust: { data: 'untrusted_page_content' } };
  };
  const stop = (index: number | null, code: ErrorCode, message: string) => finish({ index, code, message });

  const rail = deps.rail;
  if (!rail) return stop(null, 'INVALID_PARAMS', `unknown rail "${req.rail}"`);
  if (req.otherArgs?.length) return stop(null, 'INVALID_PARAMS', `用 _items 时不要再传其他参数（收到了 ${req.otherArgs.join('、')}），整批未执行。`);
  if (!Array.isArray(req.items) || total === 0) return stop(null, 'INVALID_PARAMS', '_items 必须是非空数组，整批未执行。');
  if (total > BATCH_MAX_ITEMS) return stop(null, 'INVALID_PARAMS', `_items 最多 ${BATCH_MAX_ITEMS} 项，请分成几批调用；整批未执行。`);

  // ---- check every item first: a batch with a bad row does not start ----
  const items = req.items as unknown[];
  const bad: number[] = [];
  items.forEach((item, index) => {
    const problem = itemProblem(rail, item);
    if (problem) {
      bad.push(index);
      results.push({ index, ...rejected(req.rail, problem) });
    }
  });
  if (bad.length) {
    return stop(null, 'INVALID_PARAMS', `第 ${bad.map((i) => i + 1).join('、')} 项（index ${bad.join(', ')}）参数不合格，整批未执行；修正后重新调用整批。`);
  }

  // ---- run one after another ----
  for (const [index, item] of items.entries()) {
    if (req.signal?.aborted) return stop(index, 'CANCELLED', `客户端已取消，从第 ${index + 1} 项起未执行。`);
    const onProgress = (d: number, t: number) => req.onProgress?.(index + (t > 0 ? Math.min(d / t, 1) : 0), total);
    let r: CallResult;
    let busyTries = 0;
    for (;;) {
      r = await deps.call(item, onProgress);
      if (req.check) r = req.check(r);
      const code = r.error?.code;
      // not executed, nothing happened: pace and try the same item again
      if (code === 'RATE_LIMITED') {
        await sleep((r.error?.retry_after_s ?? 1) * 1000, req.signal);
      } else if (code === 'BUSY' && ++busyTries < BUSY_MAX_TRIES) {
        await sleep(BUSY_WAIT_MS, req.signal);
      } else break;
      if (req.signal?.aborted) return stop(index, 'CANCELLED', `客户端已取消，从第 ${index + 1} 项起未执行。`);
    }
    results.push({ index, ...r });
    req.onProgress?.(index + 1, total);

    const rest = total - index - 1;
    const left = rest ? `后面 ${rest} 项未执行。` : '';
    if (r.error?.code === 'AUTH_EXPIRED') {
      return stop(index, 'AUTH_EXPIRED', `第 ${index + 1} 项发现登录失效，整批已停止，${left}请让用户登录（pagerail login）后，只把未完成的项重新批量调用。`);
    }
    if (r.side_effect === 'unknown') {
      return stop(index, r.error?.code ?? 'INTERNAL', `第 ${index + 1} 项结果不明（可能已经生效），整批已停止，${left}不要自动重试这一项，请用户到网站上核实。`);
    }
    if (r.status === 'FAILED') {
      return stop(index, r.error?.code ?? 'INTERNAL', `第 ${index + 1} 项执行失败，整批已停止（页面可能已变化），${left}先告诉用户失败原因。`);
    }
    if (r.error?.code === 'BUSY') {
      return stop(index, 'BUSY', `第 ${index + 1} 项一直排不上队，整批已停止，${left}请稍后只把未完成的项重新批量调用。`);
    }
  }
  return finish(null);
}
