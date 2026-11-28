/** Structured locator → Playwright Locator (rail-spec.md 2). */
import type { Locator as PwLocator, Page } from 'playwright';
import { render } from '../spec/template.js';
import type { Locator } from '../spec/types.js';

type Root = Page | PwLocator;
type AriaRole = Parameters<Page['getByRole']>[0];

export function toLocator(root: Root, loc: Locator, values: Record<string, unknown>): PwLocator {
  const base = loc.within ? toLocator(root, loc.within, values) : root;
  const exact = loc.exact ?? true;
  const lit = (s: string) => render(s, values, 'literal');
  if (loc.role !== undefined) {
    const opts: { name?: string; exact?: boolean } = {};
    if (loc.name !== undefined) {
      opts.name = lit(loc.name);
      opts.exact = exact;
    }
    return base.getByRole(loc.role as AriaRole, opts);
  }
  if (loc.label !== undefined) return base.getByLabel(lit(loc.label), { exact });
  if (loc.placeholder !== undefined) return base.getByPlaceholder(lit(loc.placeholder), { exact });
  if (loc.testid !== undefined) return base.getByTestId(loc.testid);
  if (loc.text !== undefined) return base.getByText(lit(loc.text), { exact });
  if (loc.css !== undefined) return base.locator(render(loc.css, values, 'css'));
  throw new Error('locator has no primary key');
}

/** Human-readable description built from the *unrendered* rail text (no parameter values). */
export function describeLocator(loc: Locator): string {
  const parts: string[] = [];
  if (loc.role !== undefined) parts.push(`role=${loc.role}${loc.name !== undefined ? ` name="${loc.name}"` : ''}`);
  if (loc.label !== undefined) parts.push(`label="${loc.label}"`);
  if (loc.placeholder !== undefined) parts.push(`placeholder="${loc.placeholder}"`);
  if (loc.testid !== undefined) parts.push(`testid="${loc.testid}"`);
  if (loc.text !== undefined) parts.push(`text="${loc.text}"`);
  if (loc.css !== undefined) parts.push(`css="${loc.css}"`);
  const self = parts.join(' ');
  return loc.within ? `${self} within (${describeLocator(loc.within)})` : self;
}
