/**
 * The three demo rails and the site table, copied into a fresh directory: tests must not depend on whatever else the user
 * keeps in rails/ (rails they recorded and accepted themselves, for example).
 */
import { copyFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const DEMO_RAILS = ['wp_create_draft', 'wp_search_posts', 'wp_trash_post'] as const;

export function demoRailsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pagerail-demo-rails-'));
  for (const name of DEMO_RAILS) copyFileSync(join('rails', `${name}.rail.yaml`), join(dir, `${name}.rail.yaml`));
  copyFileSync(join('rails', 'sites.yaml'), join(dir, 'sites.yaml'));
  return dir;
}
