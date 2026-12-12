/**
 * Spec Compiler (architecture.md 4.1): YAML → meta-schema → static checks → CompiledRail.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { Ajv, type ErrorObject, type ValidateFunction } from 'ajv';
import { parseDocument } from 'yaml';
import { type ActionInfo, type CheckOptions, type Diagnostic, checkRail } from './check.js';
import { parseDuration } from './duration.js';
import { railMetaSchema } from './meta-schema.js';
import { invisibleCharPattern } from './normalize.js';
import { type Site, SiteTableError } from './site.js';
import { loadSites } from '../rails/sites.js';
import type { Extractor, ParamSchema, RailDoc, ScalarExtractor } from './types.js';

export const DEFAULT_STEP_TIMEOUT_MS = 10_000;
export const DEFAULT_CALL_TIMEOUT_MS = 120_000;
export const DEFAULT_RATE_LIMIT = { max: 10, perMs: 60_000 };
export const DEFAULT_IDEMPOTENCY_WINDOW_MS = 10 * 60_000;
const VENDOR_KEYWORDS = ['x-sensitive', 'x-multiline'];

export interface CompiledRail {
  doc: RailDoc;
  file?: string;
  /** The rail's site from the site table (absent when compiled without one). */
  site?: Site;
  /** Full server-side parameter schema (author schema + injected constraints). */
  paramsSchema: Record<string, unknown>;
  /** Schema published as the MCP tool inputSchema (no \p{…} patterns, plus _approval_id). */
  inputSchema: Record<string, unknown>;
  /** Schema of `data` on success. */
  outputSchema: Record<string, unknown>;
  /** Validates and fills defaults in place. */
  validateParams: ValidateFunction;
  validateOutput: ValidateFunction;
  sensitiveParams: string[];
  stepTimeoutMs: number;
  callTimeoutMs: number;
  rateLimit: { max: number; perMs: number };
  idempotency: { keyTemplates: string[] | null; windowMs: number } | null;
  warnings: Diagnostic[];
}

export class RailCompileError extends Error {
  constructor(
    readonly file: string | undefined,
    readonly diagnostics: Diagnostic[],
  ) {
    const errors = diagnostics.filter((d) => d.level === 'error');
    super(`${file ?? 'rail'}: ${errors.length} error(s)\n${errors.map(formatDiagnostic).join('\n')}`);
    this.name = 'RailCompileError';
  }
}

export function formatDiagnostic(d: Diagnostic): string {
  return `  [${d.rule}] ${d.level === 'error' ? 'error' : 'warn '} ${d.path} — ${d.message}`;
}

// ---------- ajv instances ----------

const metaAjv = new Ajv({ allErrors: true, strictTypes: false, discriminator: true });
const validateMeta = metaAjv.compile(railMetaSchema as unknown as Record<string, unknown>);

/** Runtime validator for params and outputs. Exported so the Gateway can validate custom action args. */
export const runtimeAjv = new Ajv({ allErrors: true, useDefaults: true, strictTypes: false });
runtimeAjv.addVocabulary(VENDOR_KEYWORDS);

function ajvDiagnostics(rule: string, errors: ErrorObject[] | null | undefined): Diagnostic[] {
  return (errors ?? []).map((e) => ({
    rule,
    level: 'error' as const,
    path: e.instancePath || '/',
    message: `${e.message ?? 'invalid'}${e.params && Object.keys(e.params).length ? ` ${JSON.stringify(e.params)}` : ''}`,
  }));
}

// ---------- schema builders ----------

function stripVendor(p: ParamSchema): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(p)) if (!VENDOR_KEYWORDS.includes(k)) out[k] = v;
  return out;
}

export function buildParamsSchema(doc: RailDoc): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (const [name, p] of Object.entries(doc.params.properties)) {
    properties[name] =
      p.type === 'string'
        ? { ...p, allOf: [{ type: 'string', pattern: invisibleCharPattern(Boolean(p['x-multiline'])) }] }
        : { ...p };
  }
  return { type: 'object', additionalProperties: false, required: doc.params.required ?? [], properties };
}

/** Most parameter sets one batch call (`_items`) may carry. */
export const BATCH_MAX_ITEMS = 200;

export function buildInputSchema(doc: RailDoc): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (const [name, p] of Object.entries(doc.params.properties)) properties[name] = stripVendor(p);
  properties._approval_id = {
    type: 'string',
    pattern: '^[0-9A-Za-z]{8}$',
    description: '用户批准后提供的审批 ID（仅在收到 COLLISION_PENDING / APPROVAL_REQUIRED 后使用）',
  };
  // Batch calls (architecture.md 4.2(7)). The root cannot require the params any more (a batch call has only
  // `_items`), so the required names go into the description; the server checks every call in full.
  const required = doc.params.required ?? [];
  properties._items = {
    type: 'array',
    minItems: 1,
    maxItems: BATCH_MAX_ITEMS,
    items: { type: 'object' },
    description: `批量调用：每一项是一次调用的参数（字段同上，可各自带 _approval_id），按顺序逐条执行。`
      + `用 _items 时不要再传其他参数。`,
  };
  return {
    type: 'object',
    additionalProperties: false,
    description: `单次调用直接传参数${required.length ? `（必填：${required.join('、')}）` : ''}；批量调用只传 _items，每一项同样${required.length ? '需要这些必填参数' : '按单次调用的参数填写'}。`,
    properties,
  };
}

function scalarOutputSchema(f: ScalarExtractor): Record<string, unknown> {
  const type = f.type ?? (f.from === 'count' ? 'integer' : 'string');
  const base: Record<string, unknown> = { type };
  for (const k of ['maxLength', 'enum', 'pattern', 'minimum', 'maximum'] as const) {
    if (f[k] !== undefined) base[k] = f[k];
  }
  return f.optional ? { anyOf: [{ type: 'null' }, base] } : base;
}

function objectOutputSchema(fields: Record<string, Extractor>): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [name, ex] of Object.entries(fields)) {
    if (ex.from === 'list') {
      properties[name] = { type: 'array', maxItems: ex.max_items, items: objectOutputSchema(ex.fields) };
      properties[`${name}_truncated`] = { type: 'boolean' };
      required.push(name);
      continue;
    }
    properties[name] = scalarOutputSchema(ex);
    const type = ex.type ?? (ex.from === 'count' ? 'integer' : 'string');
    if (type === 'string') properties[`${name}_truncated`] = { type: 'boolean' };
    required.push(name); // optional fields are present as null
  }
  return { type: 'object', additionalProperties: false, required, properties };
}

export function buildOutputSchema(doc: RailDoc): Record<string, unknown> {
  return objectOutputSchema(doc.output ?? {});
}

// ---------- entry points ----------

export interface CompileOptions extends Omit<CheckOptions, 'fileName' | 'sites'> {
  file?: string;
  /** The site table; undefined skips the site checks (R20). */
  sites?: ReadonlyMap<string, Site>;
}

export function compileRailSource(src: string, opts: CompileOptions = {}): CompiledRail {
  const file = opts.file;
  const ydoc = parseDocument(src, { schema: 'core', uniqueKeys: true, merge: false, prettyErrors: true });
  if (ydoc.errors.length) {
    throw new RailCompileError(
      file,
      ydoc.errors.map((e) => ({ rule: 'YAML', level: 'error', path: '/', message: e.message })),
    );
  }
  let raw: unknown;
  try {
    raw = ydoc.toJS({ maxAliasCount: 0 });
  } catch (e) {
    throw new RailCompileError(file, [{ rule: 'YAML', level: 'error', path: '/', message: (e as Error).message }]);
  }
  return compileRailObject(raw, opts);
}

export function compileRailObject(raw: unknown, opts: CompileOptions = {}): CompiledRail {
  const file = opts.file;
  if (!validateMeta(raw)) throw new RailCompileError(file, ajvDiagnostics('SCHEMA', validateMeta.errors));
  const doc = raw as RailDoc;
  const site = doc.site ? opts.sites?.get(doc.site) : undefined;
  if (!doc.allowed_origins) {
    // left out: the site's address is the only allowed origin
    if (!site) {
      throw new RailCompileError(file, [{ rule: 'R5', level: 'error', path: '/allowed_origins', message: '缺少 allowed_origins（声明了已登记的 site 时可以省略）' }]);
    }
    doc.allowed_origins = [site.origin];
  }

  const checkOpts: CheckOptions = {};
  if (file !== undefined) checkOpts.fileName = basename(file);
  if (opts.actions !== undefined) checkOpts.actions = opts.actions;
  if (opts.profiles !== undefined) checkOpts.profiles = opts.profiles;
  if (opts.sites !== undefined) checkOpts.sites = opts.sites;
  const diagnostics = checkRail(doc, checkOpts);

  // R3 (cont.): defaults must satisfy their own parameter schema
  const paramsSchema = buildParamsSchema(doc);
  for (const [name, p] of Object.entries(doc.params.properties)) {
    if (p.default === undefined) continue;
    // ajv (strict) refuses `default` at a schema root, so validate against the schema without it
    const { default: _ignored, ...own } = (paramsSchema.properties as Record<string, Record<string, unknown>>)[name] ?? {};
    const v = runtimeAjv.compile(own);
    if (!v(p.default)) {
      diagnostics.push({
        rule: 'R3',
        level: 'error',
        path: `/params/properties/${name}/default`,
        message: `default 不满足参数自身的约束：${runtimeAjv.errorsText(v.errors)}`,
      });
    }
  }

  if (diagnostics.some((d) => d.level === 'error')) throw new RailCompileError(file, diagnostics);

  const outputSchema = buildOutputSchema(doc);
  const writeLike = doc.risk !== 'read';
  const compiled: CompiledRail = {
    doc,
    paramsSchema,
    inputSchema: buildInputSchema(doc),
    outputSchema,
    validateParams: runtimeAjv.compile(paramsSchema),
    validateOutput: runtimeAjv.compile(outputSchema),
    sensitiveParams: Object.entries(doc.params.properties).filter(([, p]) => p['x-sensitive']).map(([n]) => n),
    stepTimeoutMs: doc.timeouts?.step ? parseDuration(doc.timeouts.step) : DEFAULT_STEP_TIMEOUT_MS,
    callTimeoutMs: doc.timeouts?.call ? parseDuration(doc.timeouts.call) : DEFAULT_CALL_TIMEOUT_MS,
    rateLimit: doc.rate_limit
      ? { max: doc.rate_limit.max, perMs: parseDuration(doc.rate_limit.per) }
      : { ...DEFAULT_RATE_LIMIT },
    idempotency: writeLike
      ? {
          keyTemplates: doc.idempotency?.key ?? null,
          windowMs: doc.idempotency?.window ? parseDuration(doc.idempotency.window) : DEFAULT_IDEMPOTENCY_WINDOW_MS,
        }
      : null,
    warnings: diagnostics.filter((d) => d.level === 'warning'),
  };
  if (file !== undefined) compiled.file = file;
  if (site) compiled.site = site;
  return compiled;
}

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
      failures.push(new RailCompileError(join(dir, 'sites.yaml'), e.problems.map((m) => ({ rule: 'R20', level: 'error' as const, path: '/', message: m }))));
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

export type { ActionInfo, Diagnostic };
