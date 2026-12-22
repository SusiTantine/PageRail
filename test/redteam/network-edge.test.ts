/** Microsoft Edge, where it is installed (`--channel msedge`). */
import { chromium } from 'playwright';
import { describe, it } from 'vitest';
import { networkTests } from './network-cases.js';

const installed = await chromium.launch({ channel: 'msedge' }).then((b) => b.close().then(() => true), () => false);
if (installed) networkTests('msedge');
else describe('msedge', () => it.skip('is not installed', () => {}));
