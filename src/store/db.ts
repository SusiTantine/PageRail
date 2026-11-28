/**
 * SQLite store shared by all PageRail processes (architecture.md 6).
 * Every check-then-write happens inside a synchronous BEGIN IMMEDIATE transaction.
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';

export type CallState =
  | 'queued'
  | 'running'
  | 'committing'
  | 'succeeded'
  | 'failed_none'
  | 'failed_unknown'
  | 'abandoned';

export const IN_FLIGHT: readonly CallState[] = ['queued', 'running', 'committing'];

export interface CallRow {
  call_id: string;
  rail: string;
  key_hash: string | null;
  params_hash: string;
  state: CallState;
  code: string | null;
  side_effect: string | null;
  data_json: string | null;
  approval_id: string | null;
  owner: string | null;
  lease_until: number | null;
  enqueued_at: number;
  started_at: number | null;
  ended_at: number | null;
  origin: string;
}

export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'used' | 'expired';
export type ApprovalReason = 'collision' | 'destructive';

export interface ApprovalRow {
  id: string;
  rail: string;
  params_hash: string;
  key_hash: string | null;
  window_ms: number | null;
  params_preview: string;
  reasons: string; // JSON ApprovalReason[]
  conflict_call_id: string | null;
  waived_call_ids: string; // JSON string[]
  status: ApprovalStatus;
  created_at: number;
  decided_at: number | null;
  expires_at: number;
  used_by: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS calls (
  call_id     TEXT PRIMARY KEY,
  rail        TEXT NOT NULL,
  key_hash    TEXT,
  params_hash TEXT NOT NULL,
  state       TEXT NOT NULL,
  code        TEXT,
  side_effect TEXT,
  data_json   TEXT,
  approval_id TEXT,
  owner       TEXT,
  lease_until INTEGER,
  enqueued_at INTEGER NOT NULL,
  started_at  INTEGER,
  ended_at    INTEGER,
  origin      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS calls_by_key   ON calls (rail, key_hash);
CREATE INDEX IF NOT EXISTS calls_by_state ON calls (state, enqueued_at);

CREATE TABLE IF NOT EXISTS executor_lock (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  owner       TEXT,
  call_id     TEXT,
  lease_until INTEGER
);
INSERT OR IGNORE INTO executor_lock (id) VALUES (1);

CREATE TABLE IF NOT EXISTS approvals (
  id               TEXT PRIMARY KEY,
  rail             TEXT NOT NULL,
  params_hash      TEXT NOT NULL,
  key_hash         TEXT,
  window_ms        INTEGER,
  params_preview   TEXT NOT NULL,
  reasons          TEXT NOT NULL,
  conflict_call_id TEXT,
  waived_call_ids  TEXT NOT NULL DEFAULT '[]',
  status           TEXT NOT NULL,
  created_at       INTEGER NOT NULL,
  decided_at       INTEGER,
  expires_at       INTEGER NOT NULL,
  used_by          TEXT
);
CREATE INDEX IF NOT EXISTS approvals_by_params ON approvals (rail, params_hash, status);

CREATE TABLE IF NOT EXISTS rate_events (
  rail TEXT NOT NULL,
  at   INTEGER NOT NULL,
  code TEXT
);
CREATE INDEX IF NOT EXISTS rate_events_by_at ON rate_events (at);
`;

export function openDb(file: string): Database.Database {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  return db;
}

export type Db = Database.Database;
