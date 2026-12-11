/** Structured locator → Playwright Locator (rail-spec.md 2). */
import type { FrameLocator, Locator as PwLocator, Page } from 'playwright';
import { render } from '../spec/template.js';
import type { Locator } from '../spec/types.js';

type Root = Page | PwLocator | FrameLocator;
type AriaRole = Parameters<Page['getByRole']>[0];

export function toLocator(root: Root, loc: Locator, values: Record<string, unknown>): PwLocator {
  // iframe first, then the scope inside it, then the element itself
  let base: Root = loc.frame ? toLocator(root, loc.frame, values).contentFrame() : root;
  if (loc.within) base = toLocator(base, loc.within, values);
  const exact = loc.exact ?? true;
  const lit = (s: string) => render(s, values, 'literal');
  let l: PwLocator;
  if (loc.role !== undefined) {
    const opts: { name?: string; exact?: boolean } = {};
    if (loc.name !== undefined) {
      opts.name = lit(loc.name);
      opts.exact = exact;
    }
    l = base.getByRole(loc.role as AriaRole, opts);
  } else if (loc.label !== undefined) l = base.getByLabel(lit(loc.label), { exact });
  else if (loc.placeholder !== undefined) l = base.getByPlaceholder(lit(loc.placeholder), { exact });
  else if (loc.testid !== undefined) l = base.getByTestId(loc.testid);
  else if (loc.text !== undefined) l = base.getByText(lit(loc.text), { exact });
  else if (loc.alt !== undefined) l = base.getByAltText(lit(loc.alt), { exact });
  else if (loc.title !== undefined) l = base.getByTitle(lit(loc.title), { exact });
  else if (loc.css !== undefined) l = base.locator(render(loc.css, values, 'css'));
  else throw new Error('locator has no primary key');
  if (loc.has_text !== undefined) l = l.filter({ hasText: lit(loc.has_text) });
  if (loc.visible) l = l.filter({ visible: true });
  return l;
}

/** Human-readable description built from the *unrendered* rail text (no parameter values). */
export function describeLocator(loc: Locator): string {
  const parts: string[] = [];
  if (loc.role !== undefined) parts.push(`role=${loc.role}${loc.name !== undefined ? ` name="${loc.name}"` : ''}`);
  if (loc.label !== undefined) parts.push(`label="${loc.label}"`);
  if (loc.placeholder !== undefined) parts.push(`placeholder="${loc.placeholder}"`);
  if (loc.testid !== undefined) parts.push(`testid="${loc.testid}"`);
  if (loc.text !== undefined) parts.push(`text="${loc.text}"`);
  if (loc.alt !== undefined) parts.push(`alt="${loc.alt}"`);
  if (loc.title !== undefined) parts.push(`title="${loc.title}"`);
  if (loc.css !== undefined) parts.push(`css="${loc.css}"`);
  if (loc.has_text !== undefined) parts.push(`has_text="${loc.has_text}"`);
  if (loc.visible) parts.push('visible');
  let self = parts.join(' ');
  if (loc.within) self = `${self} within (${describeLocator(loc.within)})`;
  if (loc.frame) self = `${self} in frame (${describeLocator(loc.frame)})`;
  return self;
}
