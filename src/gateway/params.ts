/** Parameter checks shared by single calls (gateway.ts) and the batch pre-check (batch.ts). */
import { checkUploads } from '../local/uploads.js';
import type { CompiledRail } from '../spec/compile.js';
import { isDotSegment, pathRefs } from '../spec/template.js';
import { normalizeApprovalId } from './ids.js';

export type ParsedParams =
  | { params: Record<string, unknown>; approvalId: string | null }
  | { code: 'INVALID_PARAMS' | 'APPROVAL_INVALID'; message: string };

/**
 * The call's parameters, before anything is counted or queued: `_approval_id` split off, the schema applied
 * (defaults filled), no "." / ".." in a URL path, uploads only from the upload directory. No state is changed;
 * the upload check reads the upload directory. Single calls and every item of a batch go through it.
 */
export function parseCallParams(rail: CompiledRail, input: unknown): ParsedParams {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? { ...(input as Record<string, unknown>) } : input;
  let approvalId: string | null = null;
  if (raw && typeof raw === 'object' && '_approval_id' in raw) {
    const v = (raw as Record<string, unknown>)._approval_id;
    delete (raw as Record<string, unknown>)._approval_id;
    approvalId = typeof v === 'string' ? normalizeApprovalId(v) : null;
    if (!approvalId) return { code: 'APPROVAL_INVALID', message: '_approval_id 格式不正确' };
  }
  if (!rail.validateParams(raw)) {
    const where = (rail.validateParams.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.keyword}`).join('; ');
    return { code: 'INVALID_PARAMS', message: `参数不符合 schema：${where}` };
  }
  const params = raw as Record<string, unknown>;
  // "." / ".." in a URL path would take the call to another page than the one recorded
  const dot = rail.doc.steps.flatMap((s) => ('goto' in s && typeof s.goto === 'string' ? pathRefs(s.goto) : [])).find((n) => isDotSegment(params[n]));
  if (dot) return { code: 'INVALID_PARAMS', message: `参数 ${dot} 不能是 "." 或 ".."：它在 URL 路径中，会改变访问的页面` };
  const upload = checkUploads(rail.doc.steps, params);
  if (upload) return { code: 'INVALID_PARAMS', message: `step ${upload.step}: 上传文件不可用（${upload.problem}）` };
  return { params, approvalId };
}
