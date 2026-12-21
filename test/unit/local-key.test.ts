/** Key of the parameter hashes (src/local/local-key.ts): which one is used, with and without a master key. */
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashKey, keyId } from '../../src/local/local-key.js';
import { paths } from '../../src/local/paths.js';

const master = () => Buffer.alloc(32, 3);
const none = () => {
  throw new Error('no credential store');
};
beforeEach(() => vi.stubEnv('PAGERAIL_HOME', mkdtempSync(join(tmpdir(), 'pagerail-key-'))));
afterEach(() => vi.unstubAllEnvs());

describe('hashKey', () => {
  it('is derived from the master key, and is not the master key', () => {
    const k = hashKey(null, master)!;
    expect(k.equals(master())).toBe(false);
    expect(hashKey(keyId(k), master)?.equals(k)).toBe(true);
    expect(existsSync(paths.localKey())).toBe(false);
  });

  it('without a master key: a random key in a file, the same from then on', () => {
    vi.stubEnv('PAGERAIL_STATE_KEY', '');
    const k = hashKey(null, none)!;
    expect(k).toHaveLength(32);
    expect(hashKey(keyId(k), none)?.equals(k)).toBe(true);
    // also when a credential store becomes available later
    expect(hashKey(keyId(k), master)?.equals(k)).toBe(true);
  });

  it('null when the key state.db was written with is not available; no new key is made up', () => {
    vi.stubEnv('PAGERAIL_STATE_KEY', '');
    expect(hashKey(keyId(hashKey(null, master)!), none)).toBeNull();
    expect(existsSync(paths.localKey())).toBe(false);
  });
});
