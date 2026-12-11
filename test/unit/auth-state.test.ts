/** Saved login state: encrypted, only the site's cookies, never written in plaintext (src/local/auth-state.ts). */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type StorageState, decryptState, domainMatches, encryptState, filterState, profileStatePath, resolveStorageState, saveProfileState,
} from '../../src/local/auth-state.js';
import { paths } from '../../src/local/paths.js';

const cookie = (name: string, domain: string) => ({
  name, value: `secret-${name}`, domain, path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' as const,
});
const state: StorageState = {
  cookies: [cookie('own', 'wp.example.com'), cookie('parent', '.example.com'), cookie('other', 'mail.google.com'), cookie('lookalike', 'evil-example.com')],
  origins: [
    { origin: 'https://wp.example.com', localStorage: [{ name: 'a', value: '1' }] },
    { origin: 'https://tracker.example.net', localStorage: [{ name: 'b', value: '2' }] },
  ],
};

describe('domainMatches', () => {
  it('matches the host and its parent domains only', () => {
    expect(domainMatches('wp.example.com', 'wp.example.com')).toBe(true);
    expect(domainMatches('wp.example.com', '.example.com')).toBe(true);
    expect(domainMatches('example.com', 'evil-example.com')).toBe(false);
    expect(domainMatches('evil-example.com', 'example.com')).toBe(false);
  });
});

describe('filterState', () => {
  it("keeps only the cookies sent to the origins and the origins' own localStorage", () => {
    const f = filterState(state, ['https://wp.example.com']);
    expect(f.cookies.map((c) => c.name)).toEqual(['own', 'parent']);
    expect(f.origins.map((o) => o.origin)).toEqual(['https://wp.example.com']);
  });
});

describe('encrypted profile state', () => {
  let home: string;
  const prev = { home: process.env.PAGERAIL_HOME, key: process.env.PAGERAIL_STATE_KEY };
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pagerail-auth-'));
    process.env.PAGERAIL_HOME = home;
    process.env.PAGERAIL_STATE_KEY = randomBytes(32).toString('base64'); // not the system credential store
  });
  afterEach(() => {
    for (const [k, v] of [['PAGERAIL_HOME', prev.home], ['PAGERAIL_STATE_KEY', prev.key]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('writes no cookie in plaintext, and reads back only the site', async () => {
    const saved = await saveProfileState('wp_admin', state, 'https://wp.example.com');
    expect(saved).toEqual({ file: paths.profileState('wp_admin'), cookies: 2 });
    const raw = readFileSync(saved.file, 'utf8');
    for (const c of state.cookies) expect(raw).not.toContain(c.value);
    expect(profileStatePath('wp_admin')).toBe(saved.file);
    const back = await resolveStorageState(saved.file);
    expect(typeof back).toBe('object');
    expect((back as StorageState).cookies.map((c) => c.name)).toEqual(['own', 'parent']);
    // a rail on a narrower origin gets narrower cookies
    const narrow = await resolveStorageState(saved.file, ['https://shop.example.com']);
    expect((narrow as StorageState).cookies.map((c) => c.name)).toEqual(['parent']);
  });

  it('cannot be read with another key, and detects tampering', () => {
    const env = encryptState(state, randomBytes(32));
    expect(() => decryptState(env, randomBytes(32))).toThrow();
    const k = randomBytes(32);
    const good = encryptState(state, k);
    const data = Buffer.from(good.data, 'base64');
    data[0] = data[0]! ^ 1;
    expect(() => decryptState({ ...good, data: data.toString('base64') }, k)).toThrow();
    expect(decryptState(good, k).cookies.length).toBe(4);
  });

  it('encrypts a plaintext file left by an older version on first use, and removes it', async () => {
    const legacy = paths.profileStateLegacy('wp_admin');
    mkdirSync(join(home, 'profiles'), { recursive: true });
    writeFileSync(legacy, JSON.stringify(state));
    expect(profileStatePath('wp_admin')).toBe(legacy);
    const back = await resolveStorageState(legacy, ['https://wp.example.com']);
    expect((back as StorageState).cookies.map((c) => c.name)).toEqual(['own', 'parent']);
    expect(existsSync(legacy)).toBe(false);
    expect(existsSync(paths.profileState('wp_admin'))).toBe(true);
    expect(profileStatePath('wp_admin')).toBe(paths.profileState('wp_admin'));
  });

  it('passes any other path through (a test login, for example)', async () => {
    expect(await resolveStorageState(join(home, 'x.json'))).toBe(join(home, 'x.json'));
  });

  it('refuses a malformed PAGERAIL_STATE_KEY', async () => {
    process.env.PAGERAIL_STATE_KEY = 'short';
    await expect(saveProfileState('wp_admin', state, 'https://wp.example.com')).rejects.toThrow('PAGERAIL_STATE_KEY');
  });
});
