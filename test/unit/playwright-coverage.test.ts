/**
 * Every action and every locator kind the installed Playwright's recorder can produce must have an
 * explicit handling in PageRail (converted, or skipped with a reason). The lists are read from Playwright's
 * own code generators, so an upgrade that adds a new one fails here instead of being silently dropped.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PW_LOCATOR_KINDS } from '../../src/recorder/pw-locator.js';
import { PW_ACTION_HANDLING } from '../../src/recorder/record.js';

const require = createRequire(import.meta.url);
const bundle = readFileSync(join(dirname(require.resolve('playwright-core/package.json')), 'lib', 'coreBundle.js'), 'utf8');

/** `case "x":` labels inside the first `method(` body found after `className`. */
function switchCases(className: string, method: string, span = 6000): string[] {
  const c = bundle.indexOf(className);
  expect(c, `${className} not found in playwright-core`).toBeGreaterThan(0);
  const m = bundle.indexOf(method, c);
  expect(m, `${className}.${method} not found`).toBeGreaterThan(0);
  const body = bundle.slice(m, m + span);
  return [...new Set([...body.matchAll(/case "([A-Za-z-]+)":/g)].map((x) => x[1] as string))].sort();
}

describe('coverage of Playwright recorder output', () => {
  it('every recorder action has an explicit handling', () => {
    const actions = switchCases('JavaScriptLanguageGenerator = class', '_generateActionCall(');
    expect(actions.length).toBeGreaterThanOrEqual(10); // the extraction itself still works
    expect(actions).toEqual(Object.keys(PW_ACTION_HANDLING).sort());
  });

  it('every locator kind has an explicit handling', () => {
    const kinds = switchCases('JavaScriptLocatorFactory = class', 'generateLocator(');
    expect(kinds.length).toBeGreaterThanOrEqual(15);
    expect(kinds).toEqual(Object.keys(PW_LOCATOR_KINDS).sort());
  });

  it('everything not converted says why', () => {
    for (const [k, v] of Object.entries(PW_ACTION_HANDLING)) if (v.handling !== 'step') expect(v.why, k).toBeTruthy();
    for (const [k, v] of Object.entries(PW_LOCATOR_KINDS)) if (!v.supported) expect(v.why, k).toBeTruthy();
  });
});
