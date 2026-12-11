import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { paths } from '../../src/local/paths.js';
import { createProfile, loadProfile } from '../../src/local/profiles.js';

describe('createProfile', () => {
  const prev = process.env.PAGERAIL_HOME;
  beforeEach(() => {
    process.env.PAGERAIL_HOME = mkdtempSync(join(tmpdir(), 'pagerail-profiles-'));
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.PAGERAIL_HOME;
    else process.env.PAGERAIL_HOME = prev;
  });

  it('writes the origin only and reads back the same profile', () => {
    const p = createProfile('wp_admin', 'http://localhost:8080/wp-admin/', '/wp-login\.php');
    expect(p).toEqual({ name: 'wp_admin', origin: 'http://localhost:8080', locale: 'en-US', loginUrlPattern: '/wp-login\.php' });
    expect(loadProfile('wp_admin')).toEqual(p);
  });

  it('rejects a bad name or pattern without writing a file', () => {
    expect(() => createProfile('../x', 'http://localhost:8080')).toThrow('snake_case');
    expect(() => createProfile('bad', 'http://localhost:8080', '(')).toThrow();
    expect(existsSync(paths.profileConfig('bad'))).toBe(false);
  });
});
