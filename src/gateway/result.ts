/** The call envelope returned by every call (architecture.md 5). */
import type { ErrorCode } from '../errors.js';
import type { ApprovalReason } from '../store/db.js';

export type CallStatus = 'SUCCEEDED' | 'PENDING_APPROVAL' | 'REJECTED' | 'FAILED';
export type SideEffect = 'none' | 'unknown' | 'committed';

export interface CallResult {
  ok: boolean;
  call_id: string;
  rail: string;
  status: CallStatus;
  side_effect: SideEffect;
  data: Record<string, unknown> | null;
  error: { code: ErrorCode; message: string; step?: number; retry_after_s?: number } | null;
  approval: {
    id: string;
    reasons: ApprovalReason[];
    expires_at: string;
    conflict?: { call_id: string; at: string; status: string; data: Record<string, unknown> | null };
  } | null;
  trust: { data: 'untrusted_page_content' };
}

const nullable = (s: Record<string, unknown>) => ({ anyOf: [{ type: 'null' }, s] });

/** JSON Schema of the envelope for one rail; `dataSchema` is the rail's outputSchema. */
export function envelopeSchema(dataSchema: Record<string, unknown>): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['ok', 'call_id', 'rail', 'status', 'side_effect', 'data', 'error', 'approval', 'trust'],
    properties: {
      ok: { type: 'boolean' },
      call_id: { type: 'string' },
      rail: { type: 'string' },
      status: { enum: ['SUCCEEDED', 'PENDING_APPROVAL', 'REJECTED', 'FAILED'] },
      side_effect: { enum: ['none', 'unknown', 'committed'] },
      data: nullable(dataSchema),
      error: nullable({
        type: 'object',
        additionalProperties: false,
        required: ['code', 'message'],
        properties: {
          code: { type: 'string' },
          message: { type: 'string' },
          step: { type: 'integer' },
          retry_after_s: { type: 'integer' },
        },
      }),
      approval: nullable({
        type: 'object',
        additionalProperties: false,
        required: ['id', 'reasons', 'expires_at'],
        properties: {
          id: { type: 'string' },
          reasons: { type: 'array', items: { enum: ['collision', 'destructive'] } },
          expires_at: { type: 'string' },
          conflict: {
            type: 'object',
            additionalProperties: false,
            required: ['call_id', 'at', 'status', 'data'],
            properties: {
              call_id: { type: 'string' },
              at: { type: 'string' },
              status: { type: 'string' },
              data: nullable({ type: 'object' }),
            },
          },
        },
      }),
      trust: {
        type: 'object',
        additionalProperties: false,
        required: ['data'],
        properties: { data: { const: 'untrusted_page_content' } },
      },
    },
  };
}

/** Result of a batch call (`_items`): one envelope per item that was checked or run, in order. */
export interface BatchResult {
  ok: boolean;
  rail: string;
  batch: {
    total: number;
    succeeded: number;
    pending_approval: number;
    rejected: number;
    failed: number;
    not_run: number;
    /** Why the batch ended early; `index` is the item it stopped at (null: before any ran). */
    stopped: { index: number | null; code: ErrorCode; message: string } | null;
    message: string;
  };
  results: Array<CallResult & { index: number }>;
  trust: { data: 'untrusted_page_content' };
}

/**
 * JSON Schema of a batch result. Items in `results` are loose here (each is checked against the rail's
 * envelope schema separately), so the published outputSchema stays small.
 */
export function batchEnvelopeSchema(): Record<string, unknown> {
  const n = { type: 'integer', minimum: 0 };
  return {
    type: 'object',
    additionalProperties: false,
    required: ['ok', 'rail', 'batch', 'results', 'trust'],
    properties: {
      ok: { type: 'boolean' },
      rail: { type: 'string' },
      batch: {
        type: 'object',
        additionalProperties: false,
        required: ['total', 'succeeded', 'pending_approval', 'rejected', 'failed', 'not_run', 'stopped', 'message'],
        properties: {
          total: n, succeeded: n, pending_approval: n, rejected: n, failed: n, not_run: n,
          stopped: nullable({
            type: 'object',
            additionalProperties: false,
            required: ['index', 'code', 'message'],
            properties: { index: { anyOf: [{ type: 'null' }, n] }, code: { type: 'string' }, message: { type: 'string' } },
          }),
          message: { type: 'string' },
        },
      },
      results: { type: 'array', items: { type: 'object', required: ['index', 'status'] } },
      trust: { type: 'object', required: ['data'], properties: { data: { const: 'untrusted_page_content' } } },
    },
  };
}

/** The published outputSchema: a single-call envelope, or a batch result. */
export function toolOutputSchema(dataSchema: Record<string, unknown>): Record<string, unknown> {
  return { type: 'object', anyOf: [envelopeSchema(dataSchema), batchEnvelopeSchema()] };
}
