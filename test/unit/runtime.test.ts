import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withStore } from '../../src/runtime.js';
import type { Store } from '../../src/store/store.js';

describe('withStore', () => {
  const prev = process.env.PAGERAIL_HOME;
  beforeEach(() => {
    process.env.PAGERAIL_HOME = mkdtempSync(join(tmpdir(), 'pagerail-rt-'));
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.PAGERAIL_HOME;
    else process.env.PAGERAIL_HOME = prev;
  });

  it('closes the store after a sync result, a thrown error and a settled promise', async () => {
    let seen: Store | undefined;
    expect(withStore((s) => { seen = s; return s.listPending(Date.now()).length; })).toBe(0);
    expect(seen?.db.open).toBe(false);
    expect(() => withStore((s) => { seen = s; throw new Error('boom'); })).toThrow('boom');
    expect(seen?.db.open).toBe(false);
    await expect(withStore(async (s) => { seen = s; throw new Error('later'); })).rejects.toThrow('later');
    expect(seen?.db.open).toBe(false);
  });
});
