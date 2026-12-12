/** Checking an agent-written draft: compile + static checks + grounding against the authoritative recording. */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Diagnostic } from '../spec/check.js';
import type { Site } from '../rails/sites.js';
import { type CompiledRail, RailCompileError, compileRailSource } from '../spec/compile.js';
import { type DraftRecord, draftRailFile, loadDraftRecord } from './bundle.js';
import { type GroundingResult, checkGrounding } from './ground.js';

export interface DraftCheck {
  record: DraftRecord;
  file: string;
  source?: string;
  rail?: CompiledRail;
  grounding?: GroundingResult;
  /** Compile errors, static-check warnings and grounding diagnostics, in that order. */
  diagnostics: Diagnostic[];
  ok: boolean;
}

export interface DraftCheckOptions {
  draftsDir: string;
  profiles: ReadonlyMap<string, { origin: string }> | null;
  /** The site table of the rails directory the rail will go into (R20); undefined skips the site checks. */
  sites?: ReadonlyMap<string, Site>;
  /** Check baseline.rail.yaml (the recorder's own draft) instead of the agent's file. */
  baseline?: boolean;
  /** Use this record instead of loading it from PAGERAIL_HOME (tests). */
  record?: DraftRecord;
}

export function checkDraft(name: string, opts: DraftCheckOptions): DraftCheck {
  const record = opts.record ?? loadDraftRecord(name);
  const dir = join(opts.draftsDir, name);
  const file = opts.baseline ? join(dir, 'baseline.rail.yaml') : draftRailFile(dir, name);
  const out: DraftCheck = { record, file, diagnostics: [], ok: false };
  if (!existsSync(file)) {
    out.diagnostics.push({ rule: 'FILE', level: 'error', path: '/', message: `找不到 ${file}${opts.baseline ? '' : '：请让 Agent 按 AGENT.md 编写'}` });
    return out;
  }
  out.source = readFileSync(file, 'utf8');
  try {
    // compile under the final file name, so R1 (file name = rail name) applies to the baseline too
    out.rail = compileRailSource(out.source, { file: draftRailFile(dir, name), profiles: opts.profiles, ...(opts.sites ? { sites: opts.sites } : {}) });
  } catch (e) {
    if (!(e instanceof RailCompileError)) throw e;
    out.diagnostics.push(...e.diagnostics);
    return out;
  }
  out.diagnostics.push(...out.rail.warnings);
  out.grounding = checkGrounding(out.rail, record.recording, record.meta);
  out.diagnostics.push(...out.grounding.diagnostics);
  out.ok = !out.diagnostics.some((d) => d.level === 'error');
  return out;
}
