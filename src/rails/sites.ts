/**
 * The site table (rail-spec.md 10, R20): `sites.yaml` next to the rails. Each site is written once — a short code, a
 * name and its entry URL — and rails refer to it by code (`site:`), with the code as their name prefix. Tool
 * descriptions carry only the name and a short host label, so a long URL costs context once, not once per rail.
 * Login settings stay separate (auth profiles, per user); the site table travels with the rails.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Document, parseDocument } from 'yaml';

export const SITES_FILE = 'sites.yaml';
/** No underscore: the code is the rail name prefix up to the first `_`, so it reads back unambiguously. */
export const SITE_CODE = /^[a-z][a-z0-9]{1,15}$/;
const TITLE_MAX = 40;
const LABEL_MAX = 40;

export interface Site {
  code: string;
  title: string;
  /** Entry URL as written (normalized). */
  url: string;
  origin: string;
}

export class SiteTableError extends Error {
  constructor(readonly problems: string[]) {
    super(`${SITES_FILE}: ${problems.join('; ')}`);
    this.name = 'SiteTableError';
  }
}

/** Problems with one entry, or the parsed site. */
export function checkSite(code: string, raw: unknown): Site | string[] {
  const problems: string[] = [];
  if (!SITE_CODE.test(code)) problems.push(`站点代号 "${code}" 须匹配 ${SITE_CODE.source}（小写字母开头，只含小写字母和数字，不含下划线）`);
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const extra = Object.keys(r).filter((k) => k !== 'title' && k !== 'url');
  if (extra.length) problems.push(`站点 ${code}：未知字段 ${extra.join(', ')}`);
  const title = r.title;
  if (typeof title !== 'string' || !title.trim() || title.length > TITLE_MAX || /[\r\n]/.test(title)) {
    problems.push(`站点 ${code}：title 须为 1–${TITLE_MAX} 个字符的单行文字`);
  }
  let url: URL | null = null;
  try {
    url = typeof r.url === 'string' ? new URL(r.url) : null;
  } catch {
    url = null;
  }
  if (!url || !/^https?:$/.test(url.protocol)) problems.push(`站点 ${code}：url 须为 http(s) 绝对地址`);
  else if (url.username || url.password) problems.push(`站点 ${code}：url 中不能带用户名或密码`);
  if (problems.length || !url) return problems;
  return { code, title: (title as string).trim(), url: url.href, origin: url.origin };
}

export function parseSites(src: string): Map<string, Site> {
  const doc = parseDocument(src, { schema: 'core', uniqueKeys: true, merge: false });
  if (doc.errors.length) throw new SiteTableError(doc.errors.map((e) => e.message));
  const raw = doc.toJS({ maxAliasCount: 0 }) as unknown;
  if (raw === null || raw === undefined) return new Map();
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new SiteTableError(['顶层须为"站点代号: { title, url }"的映射']);
  const out = new Map<string, Site>();
  const problems: string[] = [];
  for (const [code, entry] of Object.entries(raw as Record<string, unknown>)) {
    const s = checkSite(code, entry);
    if (Array.isArray(s)) problems.push(...s);
    else out.set(code, s);
  }
  if (problems.length) throw new SiteTableError(problems);
  return out;
}

export const sitesFile = (railsDir: string) => join(railsDir, SITES_FILE);

/** The site table of a rails directory; empty when there is none yet. */
export function loadSites(railsDir: string): Map<string, Site> {
  const f = sitesFile(railsDir);
  return existsSync(f) ? parseSites(readFileSync(f, 'utf8')) : new Map();
}

/** Short label for tool descriptions: host plus path, without query, cut to a fixed length. */
export function siteLabel(s: Site): string {
  const u = new URL(s.url);
  const path = u.pathname === '/' ? '' : u.pathname.replace(/\/$/, '');
  const full = `${u.host}${path}`;
  return full.length > LABEL_MAX ? `${full.slice(0, LABEL_MAX - 1)}…` : full;
}

/** The site of a URL by origin (longest matching entry path first); undefined when none matches. */
export function findSite(sites: ReadonlyMap<string, Site>, href: string): Site | undefined {
  let u: URL;
  try {
    u = new URL(href);
  } catch {
    return undefined;
  }
  return [...sites.values()]
    .filter((s) => s.origin === u.origin)
    .sort((a, b) => new URL(b.url).pathname.length - new URL(a.url).pathname.length)
    .find((s) => u.pathname.startsWith(new URL(s.url).pathname)) ?? [...sites.values()].find((s) => s.origin === u.origin);
}

/** Source of the site table with one entry set (comments and order kept) or removed (`entry` null). */
export function editSitesSource(src: string, code: string, entry: { title: string; url: string } | null): string {
  const doc = src.trim() ? parseDocument(src, { schema: 'core', uniqueKeys: true, merge: false }) : new Document({});
  if (entry) doc.setIn([code], doc.createNode({ title: entry.title, url: entry.url }));
  else doc.deleteIn([code]);
  const out = doc.toString();
  return /^\s*\{\}\s*$/.test(out) ? '' : out;
}

/** Write the table atomically (a watcher never sees half a file). */
export function writeSitesSource(railsDir: string, src: string): void {
  mkdirSync(railsDir, { recursive: true });
  const tmp = join(railsDir, `.${SITES_FILE}.${process.pid}.tmp`);
  writeFileSync(tmp, src);
  renameSync(tmp, sitesFile(railsDir));
}
