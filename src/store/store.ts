/**
 * State operations used by the Gateway and the approval CLI (architecture.md 4.2, 6).
 * All methods are synchronous; methods that decide and write run in one IMMEDIATE transaction.
 */
import type { ApprovalReason } from '../errors.js';
import type { ApprovalRow, CallRow, CallState, Db } from './db.js';
import { IN_FLIGHT } from './db.js';
import type { Risk } from '../spec/types.js';
import { KEYED, rekey } from '../gateway/ids.js';
import { keyId } from '../local/local-key.js';

export interface StoreOptions {
  /** Lease validity; holders renew well before it expires. */
  leaseMs: number;
  /**
   * Validity of a pending approval. Long enough for a whole batch: approvals are collected while the agent
   * works through it and reviewed together at the end (approval-window.ts).
   */
  pendingTtlMs: number;
  /** Validity of an approved approval, counted from approval time: the agent then retries them one by one. */
  approvedTtlMs: number;
}

export const DEFAULT_STORE_OPTIONS: StoreOptions = { leaseMs: 15_000, pendingTtlMs: 4 * 3_600_000, approvedTtlMs: 3_600_000 };

export interface EnqueueArgs {
  callId: string;
  rail: string;
  risk: Risk;
  keyHash: string | null;
  windowMs: number;
  paramsHash: string;
  /** CompiledRail.contentHash: an approval given for other content is not accepted. */
  railHash: string;
  origin: string;
  approvalId: string | null;
  queueMax: number;
  now: number;
}

export type EnqueueResult =
  | { kind: 'queued' }
  | { kind: 'busy' }
  | { kind: 'approval_invalid' }
  | { kind: 'needs_approval'; reasons: ApprovalReason[]; conflict: CallRow | null };

const inFlightSql = IN_FLIGHT.map((s) => `'${s}'`).join(',');

export class Store {
  readonly opts: StoreOptions;

  constructor(
    readonly db: Db,
    /** Identity of this process instance (lease owner). */
    readonly owner: string,
    opts: Partial<StoreOptions> = {},
  ) {
    this.opts = { ...DEFAULT_STORE_OPTIONS, ...opts };
  }

  /**
   * The key this state.db's parameter hashes were made with, chosen by `find` from its id (null: none yet).
   * Bare hashes left by an older version are converted, so earlier calls still count as duplicates.
   * Undefined when the key is not available: nothing recorded could be recognized any more.
   */
  useHashKey(find: (known: string | null) => Buffer | null): Buffer | undefined {
    let converted = 0;
    const key = this.db.transaction((): Buffer | undefined => {
      const row = this.db.prepare(`SELECT value FROM meta WHERE name = 'hash_key_id'`).get() as { value: string } | undefined;
      const k = find(row?.value ?? null);
      if (!k || (row && row.value !== keyId(k))) return undefined;
      if (!row) this.db.prepare(`INSERT INTO meta (name, value) VALUES ('hash_key_id', ?)`).run(keyId(k));
      for (const table of ['calls', 'approvals']) for (const column of ['params_hash', 'key_hash']) {
        const bare = this.db.prepare(`SELECT DISTINCT ${column} AS h FROM ${table} WHERE ${column} IS NOT NULL AND substr(${column}, 1, ${KEYED.length}) <> '${KEYED}'`).all() as Array<{ h: string }>;
        const update = this.db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`);
        for (const { h } of bare) converted += update.run(rekey(k, h), h).changes;
      }
      return k;
    }).immediate();
    if (converted) this.flushLog();
    return key;
  }

  /** Empty the write-ahead log, which still holds the previous content of changed rows. Best effort. */
  private flushLog(): void {
    try {
      this.db.pragma('wal_checkpoint(TRUNCATE)');
    } catch {
      /* another process is reading: a later checkpoint does it */
    }
  }

  // ------------------------------------------------------------------ calls

  getCall(callId: string): CallRow | undefined {
    return this.db.prepare('SELECT * FROM calls WHERE call_id = ?').get(callId) as CallRow | undefined;
  }

  /**
   * Recover rows whose lease expired (their owner died or stalled) — architecture.md 6.1.
   * queued → abandoned, running → failed_none (approval restored); committing → failed_unknown.
   */
  recoverExpired(now: number): number {
    const tx = this.db.transaction(() => {
      const sealed = this.expireApprovalsInTx(now);
      return { n: this.recoverExpiredInTx(now), sealed };
    });
    const r = tx.immediate();
    if (r.sealed) this.flushLog();
    return r.n;
  }

  /** Approvals past their time; their encrypted values go with them. Returns how many had such values. */
  private expireApprovalsInTx(now: number): number {
    const sealed = this.db.prepare(`SELECT COUNT(*) AS n FROM approvals WHERE status IN ('pending','approved') AND expires_at <= ? AND sealed IS NOT NULL`).get(now) as { n: number };
    this.db.prepare(`UPDATE approvals SET status = 'expired', sealed = NULL WHERE status IN ('pending','approved') AND expires_at <= ?`).run(now);
    return sealed.n;
  }

  private recoverExpiredInTx(now: number): number {
    const rows = this.db
      .prepare(`SELECT call_id, state, approval_id FROM calls WHERE state IN (${inFlightSql}) AND lease_until < ?`)
      .all(now) as Pick<CallRow, 'call_id' | 'state' | 'approval_id'>[];
    const to: Record<string, [CallState, string]> = {
      queued: ['abandoned', 'none'],
      running: ['failed_none', 'none'],
      committing: ['failed_unknown', 'unknown'],
    };
    const upd = this.db.prepare(
      `UPDATE calls SET state = ?, side_effect = ?, code = 'LEASE_EXPIRED', ended_at = ?, owner = NULL, lease_until = NULL
        WHERE call_id = ? AND state = ?`,
    );
    for (const r of rows) {
      const target = to[r.state];
      if (!target) continue;
      upd.run(target[0], target[1], now, r.call_id, r.state);
      if (r.approval_id && r.state !== 'committing') this.restoreApprovalInTx(r.approval_id, now);
    }
    this.db
      .prepare('UPDATE executor_lock SET owner = NULL, call_id = NULL, lease_until = NULL WHERE lease_until < ?')
      .run(now);
    return rows.length;
  }

  /**
   * Collision candidates for one idempotency key (architecture.md 4.2(3)):
   * every in-flight row, plus the latest succeeded/failed_unknown row if it still counts.
   */
  findCollisions(rail: string, keyHash: string, windowMs: number, now: number): CallRow[] {
    const inFlight = this.db
      .prepare(`SELECT * FROM calls WHERE rail = ? AND key_hash = ? AND state IN (${inFlightSql}) ORDER BY enqueued_at, call_id`)
      .all(rail, keyHash) as CallRow[];
    const last = this.db
      .prepare(
        `SELECT * FROM calls WHERE rail = ? AND key_hash = ? AND state IN ('succeeded','failed_unknown')
          ORDER BY ended_at DESC, call_id DESC LIMIT 1`,
      )
      .get(rail, keyHash) as CallRow | undefined;
    const out = [...inFlight];
    if (last && (last.state === 'failed_unknown' || (last.ended_at ?? 0) >= now - windowMs)) out.push(last);
    return out;
  }

  /**
   * The enqueue transaction (architecture.md 3.1): recover → approval reasons → capacity → write queued → consume approval.
   */
  enqueue(a: EnqueueArgs): EnqueueResult {
    const tx = this.db.transaction((): EnqueueResult => {
      this.recoverExpiredInTx(a.now);

      let approval: ApprovalRow | undefined;
      if (a.approvalId) {
        approval = this.getApproval(a.approvalId);
        if (!this.approvalUsable(approval, a.rail, a.railHash, a.paramsHash, a.now)) return { kind: 'approval_invalid' };
      }
      const waivedReasons = new Set<string>(approval ? (JSON.parse(approval.reasons) as string[]) : []);
      const waivedCalls = new Set<string>(approval ? (JSON.parse(approval.waived_call_ids) as string[]) : []);

      const destructive = a.risk === 'destructive';
      const collisions = a.keyHash ? this.findCollisions(a.rail, a.keyHash, a.windowMs, a.now) : [];
      const unseen = collisions.find((c) => !waivedCalls.has(c.call_id));
      if ((destructive && !waivedReasons.has('destructive')) || unseen) {
        // a new approval replaces the given one, which it does not build on: it needs every reason, not only the new one
        const reasons: ApprovalReason[] = [...(destructive ? ['destructive' as const] : []), ...(collisions.length ? ['collision' as const] : [])];
        return { kind: 'needs_approval', reasons, conflict: unseen ?? collisions[0] ?? null };
      }

      const queued = this.db.prepare(`SELECT COUNT(*) AS n FROM calls WHERE state = 'queued'`).get() as { n: number };
      if (queued.n >= a.queueMax) return { kind: 'busy' };

      this.db
        .prepare(
          `INSERT INTO calls (call_id, rail, key_hash, params_hash, state, approval_id, owner, lease_until, enqueued_at, origin)
           VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)`,
        )
        .run(a.callId, a.rail, a.keyHash, a.paramsHash, a.approvalId, this.owner, a.now + this.opts.leaseMs, a.now, a.origin);
      if (approval) {
        this.db.prepare(`UPDATE approvals SET status = 'used', used_by = ? WHERE id = ? AND status = 'approved'`).run(a.callId, approval.id);
      }
      return { kind: 'queued' };
    });
    return tx.immediate();
  }

  /** Take the global executor lock if it is free and our call is the oldest queued one (global FIFO). */
  tryAcquire(callId: string, now: number): boolean {
    const tx = this.db.transaction((): boolean => {
      this.recoverExpiredInTx(now);
      const lock = this.db.prepare('SELECT owner, call_id, lease_until FROM executor_lock WHERE id = 1').get() as {
        owner: string | null;
        call_id: string | null;
      };
      if (lock.owner && !(lock.owner === this.owner && lock.call_id === callId)) return false;
      const head = this.db
        .prepare(`SELECT call_id FROM calls WHERE state = 'queued' ORDER BY enqueued_at, call_id LIMIT 1`)
        .get() as { call_id: string } | undefined;
      if (head?.call_id !== callId) return false;
      const lease = now + this.opts.leaseMs;
      const started = this.db
        .prepare(`UPDATE calls SET state = 'running', started_at = ?, lease_until = ? WHERE call_id = ? AND state = 'queued' AND owner = ?`)
        .run(now, lease, callId, this.owner);
      if (started.changes !== 1) return false;
      this.db.prepare('UPDATE executor_lock SET owner = ?, call_id = ?, lease_until = ? WHERE id = 1').run(this.owner, callId, lease);
      return true;
    });
    return tx.immediate();
  }

  /** Leave the queue without executing (queue timeout / cancel). Restores a consumed approval. */
  abandon(callId: string, code: string, now: number): boolean {
    const tx = this.db.transaction((): boolean => {
      const row = this.getCall(callId);
      const r = this.db
        .prepare(
          `UPDATE calls SET state = 'abandoned', side_effect = 'none', code = ?, ended_at = ?, owner = NULL, lease_until = NULL
            WHERE call_id = ? AND state = 'queued' AND owner = ?`,
        )
        .run(code, now, callId, this.owner);
      if (r.changes === 1 && row?.approval_id) this.restoreApprovalInTx(row.approval_id, now);
      return r.changes === 1;
    });
    return tx.immediate();
  }

  /** CAS running → committing, only while we still hold the lease and the executor lock (architecture.md 4.3). */
  casCommitting(callId: string, now: number): boolean {
    try {
      const tx = this.db.transaction((): boolean => {
        const lock = this.db.prepare('SELECT owner, call_id, lease_until FROM executor_lock WHERE id = 1').get() as {
          owner: string | null;
          call_id: string | null;
          lease_until: number | null;
        };
        if (lock.owner !== this.owner || lock.call_id !== callId || (lock.lease_until ?? 0) <= now) return false;
        const r = this.db
          .prepare(
            `UPDATE calls SET state = 'committing', lease_until = ?
              WHERE call_id = ? AND owner = ? AND state = 'running' AND lease_until > ?`,
          )
          .run(now + this.opts.leaseMs, callId, this.owner, now);
        return r.changes === 1;
      });
      return tx.immediate();
    } catch {
      return false; // e.g. SQLITE_BUSY: treat as "cannot prove we still own it"
    }
  }

  /**
   * Final transition (CAS on owner and current state). If recovery already rewrote the row, it is left
   * as is — the recovered state is always the more conservative one. Releases the executor lock.
   */
  finish(callId: string, state: CallState, sideEffect: string, code: string | null, data: unknown, now: number): boolean {
    const tx = this.db.transaction((): boolean => {
      const row = this.getCall(callId);
      const r = this.db
        .prepare(
          `UPDATE calls SET state = ?, side_effect = ?, code = ?, data_json = ?, ended_at = ?, owner = NULL, lease_until = NULL
            WHERE call_id = ? AND owner = ? AND state IN ('running','committing')`,
        )
        .run(state, sideEffect, code, data === undefined ? null : JSON.stringify(data), now, callId, this.owner);
      this.db
        .prepare('UPDATE executor_lock SET owner = NULL, call_id = NULL, lease_until = NULL WHERE id = 1 AND owner = ? AND call_id = ?')
        .run(this.owner, callId);
      if (r.changes === 1 && state === 'failed_none' && row?.approval_id) this.restoreApprovalInTx(row.approval_id, now);
      return r.changes === 1;
    });
    return tx.immediate();
  }

  /**
   * Renew the leases of this process's calls that are still in progress. A row left behind by a call that
   * could not record its end is not among them: its lease runs out and it is recovered like after a crash.
   */
  heartbeat(callIds: Iterable<string>, now: number): void {
    const lease = now + this.opts.leaseMs;
    const tx = this.db.transaction(() => {
      for (const id of callIds) {
        this.db.prepare(`UPDATE calls SET lease_until = ? WHERE call_id = ? AND owner = ? AND state IN (${inFlightSql})`).run(lease, id, this.owner);
        this.db.prepare('UPDATE executor_lock SET lease_until = ? WHERE id = 1 AND owner = ? AND call_id = ?').run(lease, this.owner, id);
      }
    });
    tx.immediate();
  }

  // -------------------------------------------------------------- approvals

  getApproval(id: string): ApprovalRow | undefined {
    return this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as ApprovalRow | undefined;
  }

  private approvalUsable(a: ApprovalRow | undefined, rail: string, railHash: string, paramsHash: string, now: number): a is ApprovalRow {
    return !!a && a.status === 'approved' && a.rail === rail && a.rail_hash === railHash && a.params_hash === paramsHash && a.expires_at > now;
  }

  /** Read-only pre-check before the enqueue transaction. */
  approvalValid(id: string, rail: string, railHash: string, paramsHash: string, now: number): boolean {
    return this.approvalUsable(this.getApproval(id), rail, railHash, paramsHash, now);
  }

  /** Create a pending approval, or refresh an existing one for the same rail + params (architecture.md 4.2(4)). */
  createOrReusePending(args: {
    newId: () => string;
    rail: string;
    railHash?: string;
    paramsHash: string;
    keyHash: string | null;
    windowMs: number | null;
    paramsPreview: string;
    reasons: ApprovalReason[];
    conflictCallId: string | null;
    /** Encrypts the sensitive parameters for this approval (local-key.ts); null when that is not possible. */
    seal?: (approvalId: string) => string | null;
    /** Names of the parameters hidden in `paramsPreview`. */
    sensitive?: string[];
    now: number;
  }): ApprovalRow {
    const tx = this.db.transaction((): ApprovalRow => {
      this.expireApprovalsInTx(args.now);
      // asked for before the rail changed: the person must not decide on it any more
      this.db.prepare(`UPDATE approvals SET status = 'expired', sealed = NULL WHERE rail = ? AND status IN ('pending','approved') AND rail_hash IS NOT ?`).run(args.rail, args.railHash ?? null);
      const existing = this.db
        .prepare(`SELECT * FROM approvals WHERE rail = ? AND params_hash = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1`)
        .get(args.rail, args.paramsHash) as ApprovalRow | undefined;
      if (existing) {
        this.db
          .prepare('UPDATE approvals SET reasons = ?, conflict_call_id = ?, key_hash = ?, window_ms = ?, params_preview = ?, sealed = COALESCE(sealed, ?) WHERE id = ?')
          .run(JSON.stringify(args.reasons), args.conflictCallId, args.keyHash, args.windowMs, args.paramsPreview, args.seal?.(existing.id) ?? null, existing.id);
        return this.getApproval(existing.id) as ApprovalRow;
      }
      const id = args.newId();
      this.db
        .prepare(
          `INSERT INTO approvals (id, rail, params_hash, key_hash, window_ms, params_preview, reasons, conflict_call_id, status, created_at, expires_at, rail_hash, sealed, sensitive)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
        )
        .run(id, args.rail, args.paramsHash, args.keyHash, args.windowMs, args.paramsPreview, JSON.stringify(args.reasons),
          args.conflictCallId, args.now, args.now + this.opts.pendingTtlMs, args.railHash ?? null, args.seal?.(id) ?? null, JSON.stringify(args.sensitive ?? []));
      return this.getApproval(id) as ApprovalRow;
    });
    return tx.immediate();
  }

  /** Most recent denial for the same rail + params since `since`, if any (denial cooldown). */
  recentDenial(rail: string, paramsHash: string, since: number): ApprovalRow | undefined {
    return this.db
      .prepare(`SELECT * FROM approvals WHERE rail = ? AND params_hash = ? AND status = 'denied' AND decided_at >= ? ORDER BY decided_at DESC LIMIT 1`)
      .get(rail, paramsHash, since) as ApprovalRow | undefined;
  }

  listPending(now: number): ApprovalRow[] {
    return this.db
      .prepare(`SELECT * FROM approvals WHERE status = 'pending' AND expires_at > ? ORDER BY created_at`)
      .all(now) as ApprovalRow[];
  }

  /** Current collisions for an approval, i.e. what the user sees at approval time. */
  liveConflicts(a: ApprovalRow, now: number): CallRow[] {
    if (!a.key_hash) return [];
    return this.findCollisions(a.rail, a.key_hash, a.window_ms ?? 0, now);
  }

  /** pending → approved, waiving exactly the conflicts the user was shown. */
  approve(id: string, waivedCallIds: string[], now: number): boolean {
    const r = this.db
      .prepare(
        `UPDATE approvals SET status = 'approved', decided_at = ?, expires_at = ?, waived_call_ids = ?, sealed = NULL
          WHERE id = ? AND status = 'pending' AND expires_at > ?`,
      )
      .run(now, now + this.opts.approvedTtlMs, JSON.stringify(waivedCallIds), id, now);
    if (r.changes) this.flushLog();
    return r.changes === 1;
  }

  /**
   * A rail was changed or removed: its pending and approved (unused) approvals no longer describe what
   * would run, so they expire. Returns how many.
   */
  expireApprovalsForRail(rail: string, now: number): number {
    const n = this.db
      .prepare(`UPDATE approvals SET status = 'expired', sealed = NULL, decided_at = COALESCE(decided_at, ?) WHERE rail = ? AND status IN ('pending','approved')`)
      .run(now, rail).changes;
    if (n) this.flushLog();
    return n;
  }

  deny(id: string, now: number): boolean {
    const r = this.db
      .prepare(`UPDATE approvals SET status = 'denied', sealed = NULL, decided_at = ? WHERE id = ? AND status = 'pending'`)
      .run(now, id);
    if (r.changes) this.flushLog();
    return r.changes === 1;
  }

  private restoreApprovalInTx(id: string, now: number): void {
    this.db
      .prepare(`UPDATE approvals SET status = 'approved', used_by = NULL WHERE id = ? AND status = 'used' AND expires_at > ?`)
      .run(id, now);
  }

  // ----------------------------------------------------------- rate limits

  /** Count events in [since, now) for one rail (or all rails), excluding RATE_LIMITED rejections. */
  rateCount(rail: string | null, since: number): { n: number; oldest: number | null } {
    const row = (
      rail === null
        ? this.db.prepare(`SELECT COUNT(*) AS n, MIN(at) AS oldest FROM rate_events WHERE at >= ? AND (code IS NULL OR code != 'RATE_LIMITED')`).get(since)
        : this.db
            .prepare(`SELECT COUNT(*) AS n, MIN(at) AS oldest FROM rate_events WHERE rail = ? AND at >= ? AND (code IS NULL OR code != 'RATE_LIMITED')`)
            .get(rail, since)
    ) as { n: number; oldest: number | null };
    return row;
  }

  addRateEvent(rail: string, at: number, code: string | null): void {
    this.db.prepare('INSERT INTO rate_events (rail, at, code) VALUES (?, ?, ?)').run(rail, at, code);
  }

  pruneRateEvents(before: number): void {
    this.db.prepare('DELETE FROM rate_events WHERE at < ?').run(before);
  }
}
