/**
 * Waiting for a person's decision on a PageRail confirmation page (trial runs, approvals).
 *
 * The pages are local (`page.setContent`, no network); their buttons set `window.__pagerailDecision` only
 * on a trusted click (`event.isTrusted`), so a script cannot decide for the person. The browser is started
 * by PageRail without a remote debugging port, so an agent cannot reach the window either.
 */
import type { Page } from 'playwright';

export type Decision = { kind: 'chosen'; value: string } | { kind: 'closed' } | { kind: 'timeout' };

const read = () => (globalThis as unknown as { __pagerailDecision?: string }).__pagerailDecision;

/** Resolves with the button the person clicked, or when the window is closed / the time is up. */
export async function waitForDecision(page: Page, timeoutMs: number): Promise<Decision> {
  if (page.isClosed()) return { kind: 'closed' };
  let onClose!: () => void;
  const closed = new Promise<Decision>((res) => {
    onClose = () => res({ kind: 'closed' });
    page.once('close', onClose);
  });
  try {
    return await Promise.race([
      page
        .waitForFunction(read, undefined, { timeout: Math.max(1, timeoutMs), polling: 200 })
        .then(async (h) => ({ kind: 'chosen', value: String(await h.jsonValue()) }) as Decision),
      closed,
    ]).catch((): Decision => (page.isClosed() ? { kind: 'closed' } : { kind: 'timeout' }));
  } finally {
    page.off('close', onClose);
  }
}

/** Script shared by the confirmation pages: buttons with `data-decision` decide on a trusted click. */
export const DECISION_SCRIPT = `
(() => {
  const buttons = () => [...document.querySelectorAll('button[data-decision]')];
  window.__pagerailSetButtons = (enabled) => { for (const b of buttons()) b.disabled = !enabled; };
  window.__pagerailReset = () => { window.__pagerailDecision = undefined; window.__pagerailSetButtons(true); };
  for (const b of buttons()) {
    b.addEventListener('click', (e) => {
      if (!e.isTrusted || window.__pagerailDecision) return;
      window.__pagerailSetButtons(false);
      window.__pagerailDecision = b.dataset.decision;
    });
  }
})();
`;
