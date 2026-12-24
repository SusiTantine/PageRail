/**
 * Gateway (architecture.md 3.1, 4.2): the policy layer every call goes through.
 * params → rate limit → denial cooldown → approval pre-check → enqueue transaction → FIFO executor lock
 * → Executor (with CAS before the first commit step) → final CAS → audit.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { ApprovalReason, ErrorCode } from '../errors.js';
import type { ExecControl, ExecInput, ExecResult, ExecSession } from '../executor/executor.js';
import type { ProfileAuth } from '../local/auth-state.js';
import { loginCommand } from '../spec/check.js';
import type { CompiledRail } from '../spec/compile.js';
import { idempotencyValues } from '../spec/idempotency.js';
import type { ApprovalRow, CallRow, CallState } from '../store/db.js';
import type { Store } from '../store/store.js';
import { type AuditLog, redact } from './audit.js';
import { canonicalJson, newApprovalId, keyedHash, newCallId } from './ids.js';
import { parseCallParams } from './params.js';
import { type BatchRequest, runBatch } from './batch.js';
import type { BatchResult, CallResult, CallStatus, SideEffect } from './result.js';

export interface RailExecutor {
  run(input: ExecInput, ctl: ExecControl, session?: ExecSession): Promise<ExecResult>;
  /** A context the items of one batch share (executor.ts); without it every item gets a fresh one. */
  openSession?(): ExecSession;
}

export interface CallRequest {
  rail: string;
  /** Raw, unvalidated input; may contain `_approval_id`. */
  params: unknown;
  origin: 'mcp' | 'cli';
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
  /** The batch's shared browser context (callBatch). */
  session?: ExecSession;
}

/**
 * A rail's auth profile at call time: its login, undefined when the profile does not exist, or why it may not
 * be used by this rail (a configuration problem, reported as CONFIG_INVALID).
 */
export type ProfileLookup = ProfileAuth | { problem: string } | undefined;

export interface ProfileResolver {
  (name: string, rail: CompiledRail): ProfileLookup;
}

export interface GatewayOptions {
  queueMax: number;
  queueWaitMs: number;
  pollMs: number;
  heartbeatMs: number;
  recoverEveryMs: number;
  denyCooldownMs: number;
  globalRate: { max: number; perMs: number };
  /** Extra time allowed past the execution deadline before the Gateway gives up waiting. */
  execGraceMs: number;
  now: () => number;
  /**
   * Key of the parameter hashes, by the id state.db knows (local/local-key.ts, set in runtime.ts). Default: a
   * random key of this process, so a forgotten option never leads to hashes that can be reversed.
   */
  hashKey: (known: string | null) => Buffer | null;
  /** Encrypts the sensitive parameters of a pending approval (local/local-key.ts). Default: they are not kept. */
  seal: (values: Record<string, unknown>, approvalId: string) => string | null;
}

const processKey = randomBytes(32);

/** Attempts at recording a result; each waits up to 5 s for state.db by itself (busy_timeout, db.ts). */
const FINISH_TRIES = 3;
const FINISH_RETRY_MS = 200;

export const DEFAULT_GATEWAY_OPTIONS: GatewayOptions = {
  queueMax: 5,
  queueWaitMs: 20_000,
  pollMs: 200,
  heartbeatMs: 5_000,
  recoverEveryMs: 30_000,
  denyCooldownMs: 10 * 60_000,
  globalRate: { max: 30, perMs: 60_000 },
  execGraceMs: 10_000,
  now: () => Date.now(),
  hashKey: () => processKey,
  seal: () => null,
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const iso = (ms: number) => new Date(ms).toISOString();

const APPROVAL_INVALID_TEXT = '审批不存在、未批准、已使用、已过期，或与本次参数不一致';

/** The envelope of one call, and a shortcut for a failed one. */
function envelope(callId: string, rail: string) {
  const base = (status: CallStatus, side: SideEffect): CallResult => ({
    ok: status === 'SUCCEEDED',
    call_id: callId,
    rail,
    status,
    side_effect: side,
    data: null,
    error: null,
    approval: null,
    trust: { data: 'untrusted_page_content' },
  });
  const fail = (status: CallStatus, code: ErrorCode, message: string, side: SideEffect = 'none', extra: Partial<NonNullable<CallResult['error']>> = {}) => {
    const r = base(status, side);
    r.error = { code, message, ...extra };
    return r;
  };
  return { base, fail };
}

/**
 * How a finished run is recorded and reported (architecture.md 4.3): a read rail never has side effects; a write
 * that failed after reaching its commit step may have changed the site.
 */
export function callOutcome(rail: CompiledRail, exec: Pick<ExecResult, 'ok' | 'committed'>): { state: CallState; side: SideEffect } {
  const writeLike = rail.doc.risk !== 'read';
  const state: CallState = exec.ok ? 'succeeded' : writeLike && exec.committed ? 'failed_unknown' : 'failed_none';
  const side: SideEffect = !writeLike ? 'none' : exec.ok ? 'committed' : exec.committed ? 'unknown' : 'none';
  return { state, side };
}

export class Gateway {
  readonly opts: GatewayOptions;
  private timers: NodeJS.Timeout[] = [];
  private key: Buffer | undefined;
  /** Calls in progress: the ones whose leases the heartbeat renews. */
  private readonly active = new Set<string>();

  constructor(
    private rails: ReadonlyMap<string, CompiledRail>,
    private readonly store: Store,
    private readonly executor: RailExecutor,
    private readonly profiles: ProfileResolver,
    private readonly audit: AuditLog | null,
    opts: Partial<GatewayOptions> = {},
  ) {
    this.opts = { ...DEFAULT_GATEWAY_OPTIONS, ...opts };
    const hb = setInterval(() => this.safe(() => { if (this.active.size) this.store.heartbeat(this.active, this.opts.now()); }), this.opts.heartbeatMs);
    const rc = setInterval(() => this.safe(() => {
      const now = this.opts.now();
      this.store.recoverExpired(now);
      this.store.pruneRateEvents(now - 24 * 3_600_000);
    }), this.opts.recoverEveryMs);
    hb.unref();
    rc.unref();
    this.timers.push(hb, rc);
    this.safe(() => this.store.recoverExpired(this.opts.now()));
  }

  /**
   * Swap in a newly compiled set of rails (hot reload). Calls already running keep the rail they started
   * with; new calls see the new set.
   */
  setRails(rails: ReadonlyMap<string, CompiledRail>): void {
    this.rails = rails;
  }

  /**
   * Many parameter sets for one rail, one ordinary call each (batch.ts). The items share one browser context
   * (opened by the first item that runs), so the batch does not open and close a window per item.
   */
  async callBatch(req: BatchRequest): Promise<BatchResult> {
    const rail = this.rails.get(req.rail);
    const session = this.executor.openSession?.();
    try {
      return await runBatch(req, {
        rail,
        call: (params, onProgress) => this.call({
          rail: req.rail, params, origin: req.origin, onProgress, ...(req.signal ? { signal: req.signal } : {}), ...(session ? { session } : {}),
        }),
      });
    } finally {
      await session?.close();
    }
  }

  close(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  private safe(fn: () => void): void {
    try {
      fn();
    } catch {
      /* a failed heartbeat / recovery is retried on the next tick; a row not updated is recovered once its lease is over */
    }
  }

  async call(req: CallRequest): Promise<CallResult> {
    const callId = newCallId();
    this.active.add(callId);
    try {
      return await this.callAs(callId, req);
    } finally {
      this.active.delete(callId);
    }
  }

  private async callAs(callId: string, req: CallRequest): Promise<CallResult> {
    const t0 = this.opts.now();
    const rail = this.rails.get(req.rail);
    const { base, fail } = envelope(callId, req.rail);
    if (!rail) return fail('REJECTED', 'INVALID_PARAMS', `unknown rail "${req.rail}"`);

    // ---- parameters: split off _approval_id, validate (fills defaults), path and upload checks ----
    const parsed = parseCallParams(rail, req.params);
    if ('code' in parsed) {
      if (parsed.code === 'INVALID_PARAMS') this.store.addRateEvent(rail.doc.name, t0, 'INVALID_PARAMS');
      return this.finishAudit(req, rail, null, null, fail('REJECTED', parsed.code, parsed.message), t0);
    }
    const { params, approvalId } = parsed;
    let why = `本机密钥与 state.db 记录的不一致，无法识别重复操作和已有审批。请恢复原来的系统凭据或 PAGERAIL_STATE_KEY；确认不再需要这些记录时，可以移走 state.db 重新开始`;
    let usable = false;
    try {
      usable = this.hashKey() !== undefined;
    } catch (e) {
      why = (e as Error).message;
    }
    if (!usable) return this.finishAudit(req, rail, params, null, fail('REJECTED', 'CONFIG_INVALID', `${why}。没有执行，请告知用户`), t0);
    const paramsHash = this.hash(canonicalJson(params));
    const done = (r: CallResult, approval: string | null = approvalId, exec?: ExecResult) =>
      this.finishAudit(req, rail, params, paramsHash, r, t0, approval, exec);

    // ---- rate limit (RATE_LIMITED rejections themselves are not counted) ----
    const limited = this.rateLimited(rail, t0);
    if (limited !== null) {
      this.store.addRateEvent(rail.doc.name, t0, 'RATE_LIMITED');
      return done(fail('REJECTED', 'RATE_LIMITED', '调用过于频繁，请稍后再试', 'none', { retry_after_s: limited }), null);
    }
    this.store.addRateEvent(rail.doc.name, t0, null);

    // ---- denial cooldown ----
    if (this.store.recentDenial(rail.doc.name, paramsHash, t0 - this.opts.denyCooldownMs)) {
      return done(fail('REJECTED', 'APPROVAL_DENIED', '用户近期已拒绝过相同操作，不要重试，请告知用户'), null);
    }

    // ---- approval pre-check (read-only) ----
    if (approvalId && !this.store.approvalValid(approvalId, rail.doc.name, rail.contentHash, paramsHash, t0)) {
      // retried before the user decided: still waiting (and show the window again if it was closed)
      const a = this.store.getApproval(approvalId);
      if (a && a.status === 'pending' && a.rail === rail.doc.name && a.rail_hash === rail.contentHash && a.params_hash === paramsHash && a.expires_at > t0) {
        const reasons = JSON.parse(a.reasons) as ApprovalReason[];
        return done(this.pendingResult(base('PENDING_APPROVAL', 'none'), a, reasons, null, true), a.id);
      }
      return done(fail('REJECTED', 'APPROVAL_INVALID', APPROVAL_INVALID_TEXT));
    }

    // ---- the profile must be usable and logged in before we queue anything ----
    let auth: ProfileAuth | undefined;
    const profileName = rail.doc.auth_profile;
    if (profileName) {
      const found = this.profiles(profileName, rail);
      if (found && 'problem' in found) {
        return done(fail('REJECTED', 'CONFIG_INVALID', `${found.problem}。这是本机配置问题，重新登录不能解决，没有执行；`
          + `请告知用户检查 profile 配置（~/.pagerail/profiles/${profileName}.yaml）和 rail 的 allowed_origins`));
      }
      if (!found || !existsSync(found.statePath)) {
        // a profile that does not exist yet is created by the same command, given the site's address
        const cmd = loginCommand(profileName, found ? undefined : rail.site?.origin ?? rail.doc.allowed_origins[0]);
        return done(fail('FAILED', 'AUTH_EXPIRED', `尚未登录：请运行 ${cmd}（会打开浏览器窗口，请用户在窗口中登录后关闭窗口），然后重试`));
      }
      auth = found;
    }

    // ---- enqueue transaction ----
    const keyHash = this.keyHash(rail, params);
    const enq = this.store.enqueue({
      callId,
      rail: rail.doc.name,
      risk: rail.doc.risk,
      keyHash,
      windowMs: rail.idempotency?.windowMs ?? 0,
      paramsHash,
      railHash: rail.contentHash,
      origin: req.origin,
      approvalId,
      queueMax: this.opts.queueMax,
      now: this.opts.now(),
    });
    if (enq.kind === 'approval_invalid') return done(fail('REJECTED', 'APPROVAL_INVALID', APPROVAL_INVALID_TEXT));
    if (enq.kind === 'busy') return done(fail('REJECTED', 'BUSY', '排队数已满，请稍后重试'));
    if (enq.kind === 'needs_approval') {
      const hidden = Object.entries(params).filter(([k]) => rail.sensitiveParams.includes(k));
      const approval = this.store.createOrReusePending({
        newId: newApprovalId,
        rail: rail.doc.name,
        railHash: rail.contentHash,
        paramsHash,
        keyHash,
        windowMs: rail.idempotency?.windowMs ?? null,
        paramsPreview: JSON.stringify(redact(params, rail.sensitiveParams)),
        reasons: enq.reasons,
        conflictCallId: enq.conflict?.call_id ?? null,
        ...(hidden.length ? { sensitive: hidden.map(([k]) => k), seal: (id: string) => this.opts.seal(Object.fromEntries(hidden), id) } : {}),
        now: this.opts.now(),
      });
      return done(this.pendingResult(base('PENDING_APPROVAL', 'none'), approval, enq.reasons, enq.conflict), approval.id);
    }

    // ---- wait for the global executor lock (FIFO) ----
    const waited = await this.waitForLock(callId, req.signal);
    if (waited === 'CANCELLED') return done(fail('FAILED', 'CANCELLED', '客户端已取消（排队中，未执行）'));
    if (waited === 'TIMEOUT') return done(fail('FAILED', 'TIMEOUT', '排队等待超时（未执行）'));

    // ---- execute ----
    const { exec, committedHere } = await this.execute(callId, rail, params, auth, req);
    // the batch's next item must not run on this page: after a timeout the steps may even still be running
    if (!exec.ok) await req.session?.close();

    // read the commit flag only now: after a hard timeout the steps may have reached the commit step meanwhile
    const { state, side } = callOutcome(rail, { ok: exec.ok, committed: exec.committed || committedHere() });
    await this.recordEnd(() => this.store.finish(callId, state, side, exec.error?.code ?? null, exec.ok ? exec.data : undefined, this.opts.now()));
    const r = base(exec.ok ? 'SUCCEEDED' : 'FAILED', side);
    if (exec.ok) r.data = exec.data ?? {};
    else if (exec.error) r.error = { code: exec.error.code, message: exec.error.detail, ...(exec.error.step ? { step: exec.error.step } : {}) };
    return done(r, approvalId, exec);
  }

  /**
   * The steps have run: whatever happens to state.db now, the caller must learn the result. When it cannot be
   * recorded, the row's lease runs out and it is recovered as after a crash (failed_unknown once committing).
   */
  private async recordEnd(write: () => void): Promise<void> {
    for (let i = 1; ; i++) {
      try {
        return write();
      } catch {
        if (i === FINISH_TRIES) return;
        await sleep(FINISH_RETRY_MS);
      }
    }
  }

  /** Wait for the global executor lock; a queued call that gives up never ran. */
  private async waitForLock(callId: string, signal: AbortSignal | undefined): Promise<'acquired' | 'CANCELLED' | 'TIMEOUT'> {
    const waitUntil = this.opts.now() + this.opts.queueWaitMs;
    for (;;) {
      const now = this.opts.now();
      if (signal?.aborted) {
        this.safe(() => this.store.abandon(callId, 'CANCELLED', now));
        return 'CANCELLED';
      }
      if (now >= waitUntil) {
        this.safe(() => this.store.abandon(callId, 'TIMEOUT', now));
        return 'TIMEOUT';
      }
      let acquired = false;
      this.safe(() => (acquired = this.store.tryAcquire(callId, now))); // state.db busy: still queued, try again
      if (acquired) return 'acquired';
      await sleep(this.opts.pollMs);
    }
  }

  /**
   * Run the rail under the call timeout plus a grace period. The executor reports reaching the commit step
   * through onCommitting (a CAS in the store); `committedHere` reads that flag at the time it is asked.
   */
  private async execute(
    callId: string, rail: CompiledRail, params: Record<string, unknown>,
    auth: ProfileAuth | undefined, req: CallRequest,
  ): Promise<{ exec: ExecResult; committedHere: () => boolean }> {
    let committedHere = false;
    const flag = () => committedHere;
    const ctl: ExecControl = {
      callId,
      deadline: this.opts.now() + rail.callTimeoutMs,
      onCommitting: () => {
        const ok = this.store.casCommitting(callId, this.opts.now());
        if (ok) committedHere = true;
        return ok;
      },
      onStepDone: (d, t) => req.onProgress?.(d, t),
    };
    const failed = (code: 'TIMEOUT' | 'INTERNAL', detail: string): ExecResult =>
      ({ ok: false, error: { code, detail }, committed: committedHere, stepsDone: 0, blockedRequests: [] });
    let hardTimer: NodeJS.Timeout | undefined;
    try {
      const hardTimeout = new Promise<ExecResult>((resolve) => {
        hardTimer = setTimeout(() => resolve(failed('TIMEOUT', 'execution exceeded the call timeout')), rail.callTimeoutMs + this.opts.execGraceMs);
      });
      const exec = await Promise.race([
        this.executor.run({ rail, params, ...(auth ? { profile: auth.profile, storageStatePath: auth.statePath } : {}) }, ctl, req.session),
        hardTimeout,
      ]);
      return { exec, committedHere: flag };
    } catch {
      return { exec: failed('INTERNAL', 'executor crashed'), committedHere: flag };
    } finally {
      clearTimeout(hardTimer);
    }
  }

  // ------------------------------------------------------------------ helpers

  private hashKey(): Buffer | undefined {
    return (this.key ??= this.store.useHashKey(this.opts.hashKey));
  }

  private hash(s: string): string {
    const key = this.hashKey();
    if (!key) throw new Error('no hash key');
    return keyedHash(key, s);
  }

  /** Idempotency key (architecture.md 4.2(3)); null for read rails. */
  keyHash(rail: CompiledRail, params: Record<string, unknown>): string | null {
    const values = idempotencyValues(rail, params);
    return values ? this.hash(JSON.stringify([rail.doc.name, ...values])) : null;
  }

  /** Seconds to wait, or null if not limited. */
  private rateLimited(rail: CompiledRail, now: number): number | null {
    const checks: Array<{ rail: string | null; max: number; perMs: number }> = [
      { rail: rail.doc.name, ...rail.rateLimit },
      { rail: null, ...this.opts.globalRate },
    ];
    for (const c of checks) {
      const { n, oldest } = this.store.rateCount(c.rail, now - c.perMs);
      if (n >= c.max) return Math.max(1, Math.ceil(((oldest ?? now) + c.perMs - now) / 1000));
    }
    return null;
  }

  private pendingResult(r: CallResult, a: ApprovalRow, reasons: ApprovalReason[], conflict: CallRow | null, stillWaiting = false): CallResult {
    const collision = reasons.includes('collision');
    const why = `${collision ? '相同操作正在进行、刚刚成功过或上次结果不明' : '破坏性操作'}，需要用户确认。`;
    // Approvals are reviewed in batches (`pagerail review`, approval-window.ts): only the person's clicks in
    // that window approve anything; there is no command that approves by itself.
    const how = `已记录为待审批（审批 ${a.id}），没有执行。先继续处理这一批里的其余操作；全部做完后运行 pagerail review，`
      + `由用户在弹出的窗口里逐条同意或拒绝，再对用户同意的操作带 _approval_id 重试。`;
    r.error = {
      code: collision ? 'COLLISION_PENDING' : 'APPROVAL_REQUIRED',
      message: stillWaiting
        ? `用户还没有处理这条审批（${a.id}），没有执行。请运行 pagerail review 让用户审批，用户同意后再重试。`
        : `${why}${how}`,
    };
    r.approval = { id: a.id, reasons, expires_at: iso(a.expires_at) };
    if (conflict) {
      r.approval.conflict = {
        call_id: conflict.call_id,
        at: iso(conflict.ended_at ?? conflict.started_at ?? conflict.enqueued_at),
        status: conflict.state,
        data: conflict.data_json ? (JSON.parse(conflict.data_json) as Record<string, unknown>) : null,
      };
    }
    return r;
  }

  private finishAudit(
    req: CallRequest,
    rail: CompiledRail,
    params: Record<string, unknown> | null,
    paramsHash: string | null,
    r: CallResult,
    t0: number,
    approvalId: string | null = null,
    exec?: ExecResult,
  ): CallResult {
    try {
      this.audit?.write({
        ts: iso(t0),
        call_id: r.call_id,
        rail: rail.doc.name,
        origin: req.origin,
        params_hash: paramsHash,
        params: params ? redact(params, rail.sensitiveParams) : null,
        status: r.status,
        code: r.error?.code ?? null,
        side_effect: r.side_effect,
        approval_id: approvalId,
        duration_ms: this.opts.now() - t0,
        ...(exec ? { steps_done: exec.stepsDone, blocked_requests: exec.blockedRequests, trace: exec.tracePath ?? null } : {}),
      });
    } catch {
      /* auditing must never change the call result */
    }
    return r;
  }
}
