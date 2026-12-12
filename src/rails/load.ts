/** Loading the rails of a directory: each *.rail.yaml compiled against the directory's site table. */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type CompileOptions, type CompiledRail, RailCompileError, compileRailSource } from '../spec/compile.js';
import { SiteTableError } from '../spec/site.js';
import { SITES_FILE, loadSites } from './sites.js';

export function compileRailFile(file: string, opts: Omit<CompileOptions, 'file'> = {}): CompiledRail {
  return compileRailSource(readFileSync(file, 'utf8'), { ...opts, file });
}

export interface DirResult {
  rails: CompiledRail[];
  failures: RailCompileError[];
}

/**
 * Compile every *.rail.yaml in a directory against the directory's site table (sites.yaml, unless `sites` is
 * given); also enforces name uniqueness (R1). A site table that does not parse is a failure of its own, and
 * the rails are then checked against an empty table.
 */
export function compileRailDir(dir: string, opts: Omit<CompileOptions, 'file'> = {}): DirResult {
  const rails: CompiledRail[] = [];
  const failures: RailCompileError[] = [];
  let sites = opts.sites;
  if (!sites) {
    try {
      sites = loadSites(dir);
    } catch (e) {
      if (!(e instanceof SiteTableError)) throw e;
      failures.push(new RailCompileError(join(dir, SITES_FILE), e.problems.map((m) => ({ rule: 'R20', level: 'error' as const, path: '/', message: m }))));
      sites = new Map();
    }
  }
  opts = { ...opts, sites };
  const seen = new Map<string, string>();
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.rail.yaml')).sort()) {
    const file = join(dir, f);
    try {
      const r = compileRailFile(file, opts);
      const prev = seen.get(r.doc.name);
      if (prev) {
        failures.push(new RailCompileError(file, [
          { rule: 'R1', level: 'error', path: '/name', message: `rail 名 "${r.doc.name}" 与 ${prev} 重复` },
        ]));
        continue;
      }
      seen.set(r.doc.name, f);
      rails.push(r);
    } catch (e) {
      if (e instanceof RailCompileError) failures.push(e);
      else throw e;
    }
  }
  return { rails, failures };
}
