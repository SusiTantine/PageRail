/**
 * Adding, replacing and removing rails in the rails directory (architecture.md 4.5).
 *
 * Used by `pagerail rail put` / `rail rm` and by `pagerail draft accept`. A rail is only written after it
 * compiles and passes the static checks, always as `<name>.rail.yaml` (R1), so it replaces exactly the rail
 * of the same name. The previous version is kept in ~/.pagerail/rail-history, and the
 * rail's pending / approved approvals expire: they were given for what the rail did before. A running
 * MCP server picks the change up by itself (hot reload).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { paths } from './paths.js';
import { loadAllProfiles } from './profiles.js';
import { type CompiledRail, RailCompileError, compileRailDir, compileRailSource, formatDiagnostic } from './spec/compile.js';
import type { Store } from './store/store.js';

export type PutResult =
  | { status: 'added' | 'replaced' | 'unchanged'; rail: string; file: string; risk: string; warnings: string[]; backup?: string; expired_approvals: number }
  | { status: 'invalid'; errors: string[] };

export type RemoveResult =
  | { status: 'removed'; rail: string; backup: string; expired_approvals: number }
  | { status: 'not_found'; rail: string };

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

function backup(file: string, name: string): string {
  const dir = paths.railHistoryDir();
  mkdirSync(dir, { recursive: true });
  const to = join(dir, `${name}.${stamp()}.rail.yaml`);
  writeFileSync(to, readFileSync(file));
  return to;
}

/** Rails in the directory by name (files that do not compile are skipped here). */
function railsByName(railsDir: string): Map<string, CompiledRail> {
  if (!existsSync(railsDir)) return new Map();
  const { rails } = compileRailDir(railsDir, { profiles: loadAllProfiles() });
  return new Map(rails.map((r) => [r.doc.name, r]));
}

/** Add a rail, or replace the one with the same name, from YAML source. */
export function putRail(railsDir: string, source: string, store: Store): PutResult {
  let rail: CompiledRail;
  try {
    // no file name: it is written as <name>.rail.yaml whatever file it came from
    rail = compileRailSource(source, { profiles: loadAllProfiles() });
  } catch (e) {
    if (e instanceof RailCompileError) return { status: 'invalid', errors: e.diagnostics.filter((d) => d.level === 'error').map((d) => formatDiagnostic(d).trim()) };
    throw e;
  }
  const name = rail.doc.name;
  const target = join(railsDir, `${name}.rail.yaml`);

  const warnings = rail.warnings.map((w) => formatDiagnostic(w).trim());
  const base = { rail: name, file: target, risk: rail.doc.risk, warnings };
  const existed = existsSync(target);
  if (existed && readFileSync(target, 'utf8') === source) return { status: 'unchanged', ...base, expired_approvals: 0 };

  mkdirSync(railsDir, { recursive: true });
  const saved = existed ? backup(target, name) : undefined;
  // write next to it, then rename: a watcher never sees half a file
  const tmp = join(railsDir, `.${name}.${process.pid}.tmp`);
  writeFileSync(tmp, source);
  renameSync(tmp, target);
  const expired = existed ? store.expireApprovalsForRail(name, Date.now()) : 0;
  return { status: existed ? 'replaced' : 'added', ...base, ...(saved ? { backup: saved } : {}), expired_approvals: expired };
}

/** Remove a rail (its file is kept in the history directory). */
export function removeRail(railsDir: string, name: string, store: Store): RemoveResult {
  const file = railsByName(railsDir).get(name)?.file ?? join(railsDir, `${name}.rail.yaml`);
  if (!existsSync(file)) return { status: 'not_found', rail: name };
  const saved = backup(file, name); // a copy: the history may be on another drive than the rails
  rmSync(file);
  return { status: 'removed', rail: name, backup: saved, expired_approvals: store.expireApprovalsForRail(name, Date.now()) };
}
