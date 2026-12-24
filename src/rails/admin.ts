/**
 * Adding, replacing and removing rails, and the entries of the site table, in the rails directory (architecture.md 4.5).
 *
 * Used by `pagerail rail put` / `rail rm` and by `pagerail draft accept`. A rail is only written after it
 * compiles and passes the static checks, always as `<name>.rail.yaml` (R1), so it replaces exactly the rail
 * of the same name. The previous version is kept in ~/.pagerail/rail-history, and the
 * rail's pending / approved approvals expire: they were given for what the rail did before. A running
 * MCP server picks the change up by itself (hot reload).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { paths } from '../local/paths.js';
import { loadAllProfiles } from '../local/profiles.js';
import { type Site, SiteTableError, checkSite } from '../spec/site.js';
import { SITES_FILE, editSitesSource, loadSites, sitesFile, writeSitesSource } from './sites.js';
import { type CompiledRail, RailCompileError, compileRailSource, formatDiagnostic } from '../spec/compile.js';
import { compileRailDir } from './load.js';
import type { Store } from '../store/store.js';

export type PutResult =
  | { status: 'added' | 'replaced' | 'unchanged'; rail: string; file: string; risk: string; warnings: string[]; backup?: string; expired_approvals: number }
  | { status: 'invalid'; errors: string[] };

export type RemoveResult =
  | { status: 'removed'; rail: string; backup: string; expired_approvals: number }
  | { status: 'not_found'; rail: string };

export type SitePutResult =
  | { status: 'added' | 'replaced' | 'unchanged'; site: Site; rails: string[]; backup?: string; expired_approvals: number }
  | { status: 'invalid'; errors: string[] };

export type SiteRemoveResult =
  | { status: 'removed'; site: string; backup: string }
  | { status: 'in_use'; site: string; rails: string[] }
  | { status: 'not_found'; site: string };

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

function backup(file: string, name: string, ext = '.rail.yaml'): string {
  const dir = paths.railHistoryDir();
  mkdirSync(dir, { recursive: true });
  const to = join(dir, `${name}.${stamp()}${ext}`);
  writeFileSync(to, readFileSync(file));
  return to;
}

/** Rails in the directory by name (files that do not compile are skipped here). */
function railsByName(railsDir: string): Map<string, CompiledRail> {
  if (!existsSync(railsDir)) return new Map();
  const { rails } = compileRailDir(railsDir, { profiles: loadAllProfiles() });
  return new Map(rails.map((r) => [r.doc.name, r]));
}

export type RailPreview =
  | { status: 'ok'; rail: CompiledRail; file: string; /** Current source of the rail it would replace. */ previous?: string; unchanged: boolean }
  | { status: 'invalid'; errors: string[] };

/** Compile a rail as `putRail` would, without writing it: what the person is asked to confirm. */
export function previewRail(railsDir: string, source: string): RailPreview {
  let rail: CompiledRail;
  try {
    // no file name: it is written as <name>.rail.yaml whatever file it came from
    rail = compileRailSource(source, { profiles: loadAllProfiles(), sites: loadSites(railsDir) });
  } catch (e) {
    if (e instanceof SiteTableError) return { status: 'invalid', errors: e.problems.map((m) => `${SITES_FILE}: ${m}`) };
    if (e instanceof RailCompileError) return { status: 'invalid', errors: e.diagnostics.filter((d) => d.level === 'error').map((d) => formatDiagnostic(d).trim()) };
    throw e;
  }
  const file = join(railsDir, `${rail.doc.name}.rail.yaml`);
  const previous = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
  return { status: 'ok', rail, file, ...(previous !== undefined ? { previous } : {}), unchanged: previous === source };
}

export interface PutOptions {
  /**
   * The rail file as the person saw it when confirming (null: it did not exist). When it changed meanwhile
   * nothing is written: what was confirmed is no longer what would be replaced.
   */
  expectPrevious?: string | null;
}

/** Add a rail, or replace the one with the same name, from YAML source. */
export function putRail(railsDir: string, source: string, store: Store, opts: PutOptions = {}): PutResult {
  const preview = previewRail(railsDir, source);
  if (preview.status === 'invalid') return preview;
  const { rail, file: target } = preview;
  const name = rail.doc.name;

  const warnings = rail.warnings.map((w) => formatDiagnostic(w).trim());
  const base = { rail: name, file: target, risk: rail.doc.risk, warnings };
  const existed = existsSync(target);
  if (opts.expectPrevious !== undefined) {
    const now = existed ? readFileSync(target, 'utf8') : null;
    if (now !== opts.expectPrevious) return { status: 'invalid', errors: [`${target} 在你确认期间被改动过，没有写入；请重新运行查看最新内容`] };
  }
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

/**
 * Add a site, or change its name or address. Refused when a rail of this site would no longer compile
 * (e.g. the new address is not among its allowed_origins), or would be allowed on another website: a rail that
 * leaves allowed_origins out takes it from here, and that is for the person to confirm (`rail put`). Approvals of the site's rails expire on a change
 * of address: they were given for operations on the old one.
 */
export function putSite(railsDir: string, code: string, entry: { title: string; url: string }, store: Store): SitePutResult {
  const checked = checkSite(code, entry);
  if (Array.isArray(checked)) return { status: 'invalid', errors: checked };
  let current: Map<string, Site>;
  try {
    current = loadSites(railsDir);
  } catch (e) {
    if (e instanceof SiteTableError) return { status: 'invalid', errors: e.problems.map((m) => `${SITES_FILE}: ${m}`) };
    throw e;
  }
  const prev = current.get(code);
  const before = existsSync(railsDir) ? compileRailDir(railsDir, { profiles: loadAllProfiles(), sites: current }) : { rails: [], failures: [] };
  const rails = before.rails.filter((r) => r.doc.site === code).map((r) => r.doc.name);
  if (prev && prev.title === checked.title && prev.url === checked.url) return { status: 'unchanged', site: checked, rails, expired_approvals: 0 };

  const next = new Map(current).set(code, checked);
  const after = existsSync(railsDir) ? compileRailDir(railsDir, { profiles: loadAllProfiles(), sites: next }) : { rails: [], failures: [] };
  const ok = new Set(after.rails.map((r) => r.doc.name));
  const broken = before.rails.filter((r) => !ok.has(r.doc.name));
  if (broken.length) {
    const why = after.failures.flatMap((f) => f.diagnostics.filter((d) => d.level === 'error').map((d) => `${f.file ?? ''}${formatDiagnostic(d)}`.trim()));
    return { status: 'invalid', errors: [`修改后这些 rail 无法通过检查：${broken.map((r) => r.doc.name).join('、')}`, ...why] };
  }

  const origins = new Map(after.rails.map((r) => [r.doc.name, r.doc.allowed_origins.join(' ')]));
  const moved = before.rails.filter((r) => origins.get(r.doc.name) !== r.doc.allowed_origins.join(' ')).map((r) => r.doc.name);
  if (moved.length) {
    return { status: 'invalid', errors: [`这些 rail 没有写 allowed_origins，改站点地址会让它们改去操作另一个网站：${moved.join('、')}。`
      + `请先在 rail 里写明 allowed_origins（同时包含新旧地址），用 pagerail rail put 由用户确认后，再修改站点`] };
  }

  const file = sitesFile(railsDir);
  const src = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const saved = src ? backup(file, 'sites', '.yaml') : undefined;
  writeSitesSource(railsDir, editSitesSource(src, code, { title: checked.title, url: checked.url }));
  let expired = 0;
  if (prev && prev.url !== checked.url) for (const r of rails) expired += store.expireApprovalsForRail(r, Date.now());
  return { status: prev ? 'replaced' : 'added', site: checked, rails, ...(saved ? { backup: saved } : {}), expired_approvals: expired };
}

/** Remove a site that no rail uses any more. */
export function removeSite(railsDir: string, code: string): SiteRemoveResult {
  const file = sitesFile(railsDir);
  const sites = loadSites(railsDir);
  if (!sites.has(code)) return { status: 'not_found', site: code };
  const users = !existsSync(railsDir) ? [] : compileRailDir(railsDir, { profiles: loadAllProfiles(), sites }).rails.filter((r) => r.doc.site === code).map((r) => r.doc.name);
  if (users.length) return { status: 'in_use', site: code, rails: users };
  const saved = backup(file, 'sites', '.yaml');
  writeSitesSource(railsDir, editSitesSource(readFileSync(file, 'utf8'), code, null));
  return { status: 'removed', site: code, backup: saved };
}

/** Remove a rail (its file is kept in the history directory). */
export function removeRail(railsDir: string, name: string, store: Store): RemoveResult {
  const file = railsByName(railsDir).get(name)?.file ?? join(railsDir, `${name}.rail.yaml`);
  if (!existsSync(file)) return { status: 'not_found', rail: name };
  const saved = backup(file, name); // a copy: the history may be on another drive than the rails
  rmSync(file);
  return { status: 'removed', rail: name, backup: saved, expired_approvals: store.expireApprovalsForRail(name, Date.now()) };
}
