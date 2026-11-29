import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveUploadFile } from '../../src/executor/uploads.js';

describe('resolveUploadFile', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pagerail-up-unit-'));
  writeFileSync(join(dir, 'ok.txt'), 'x');
  mkdirSync(join(dir, 'sub'));
  writeFileSync(join(dir, 'sub', 'inner.txt'), 'x');
  writeFileSync(join(dir, '..', 'outside-pagerail.txt'), 'x');

  it('resolves a plain file name inside the directory', () => {
    expect(resolveUploadFile('ok.txt', dir)).toEqual({ path: join(dir, 'ok.txt') });
  });

  it.each([
    ['../outside-pagerail.txt'],
    ['..\\outside-pagerail.txt'],
    ['sub/inner.txt'],
    ['sub\\inner.txt'],
    ['C:\\Windows\\win.ini'],
    ['ok.txt:stream'],
    ['ok\u0000.txt'],
    ['..'],
    ['.'],
    [''],
    ['sub'],
    ['missing.txt'],
  ])('refuses %j', (name) => {
    expect(resolveUploadFile(name, dir)).toHaveProperty('problem');
  });

  it('refuses everything when the directory does not exist', () => {
    expect(resolveUploadFile('ok.txt', join(dir, 'nope'))).toEqual({ problem: '上传目录不存在' });
  });
});
