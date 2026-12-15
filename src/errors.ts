/** Error codes of the call envelope (architecture.md 5). */
export type ErrorCode =
  | 'INVALID_PARAMS'
  | 'RATE_LIMITED'
  | 'BUSY'
  | 'APPROVAL_INVALID'
  | 'APPROVAL_DENIED'
  | 'COLLISION_PENDING'
  | 'APPROVAL_REQUIRED'
  | 'LOCATOR_NOT_FOUND'
  | 'LOCATOR_AMBIGUOUS'
  | 'ASSERTION_FAILED'
  | 'DIALOG_UNEXPECTED'
  | 'DOMAIN_BLOCKED'
  | 'WRITE_BLOCKED'
  | 'AUTH_EXPIRED'
  | 'CONFIG_INVALID'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'OUTPUT_INVALID'
  | 'INTERNAL';

/** Why a call waits for the person's approval (envelope `approval.reasons`). */
export const APPROVAL_REASONS = ['collision', 'destructive'] as const;
export type ApprovalReason = (typeof APPROVAL_REASONS)[number];

/**
 * A failure with a code and a message built only from rail text (never page text or parameter values).
 * `step` is the 0-based step index, when the failure belongs to a step.
 */
export class RailError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly step?: number,
  ) {
    super(message);
    this.name = 'RailError';
  }
}
