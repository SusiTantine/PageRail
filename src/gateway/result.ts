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
