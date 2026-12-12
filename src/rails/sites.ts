/** The site table file `sites.yaml` in a rails directory: loading, editing and atomic writes. Content rules: spec/site.ts. */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Document, parseDocument } from 'yaml';
import { type Site, parseSites } from '../spec/site.js';

export const SITES_FILE = 'sites.yaml';
export const sitesFile = (railsDir: string) => join(railsDir, SITES_FILE);

/** The site table of a rails directory; empty when there is none yet. */
export function loadSites(railsDir: string): Map<string, Site> {
  const f = sitesFile(railsDir);
  return existsSync(f) ? parseSites(readFileSync(f, 'utf8')) : new Map();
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
