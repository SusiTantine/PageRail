import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_UPLOAD_MAX_MB, formatLimit, resolveUploadFile, uploadLimit } from '../../src/executor/uploads.js';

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

describe('upload size limit (PAGERAIL_UPLOAD_MAX_MB)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pagerail-up-limit-'));
  writeFileSync(join(dir, 'two-mb.bin'), Buffer.alloc(2 * 1024 * 1024 + 1));
  const withLimit = <T>(v: string | undefined, fn: () => T): T => {
    const prev = process.env.PAGERAIL_UPLOAD_MAX_MB;
    if (v === undefined) delete process.env.PAGERAIL_UPLOAD_MAX_MB;
    else process.env.PAGERAIL_UPLOAD_MAX_MB = v;
    try {
      return fn();
    } finally {
      if (prev === undefined) delete process.env.PAGERAIL_UPLOAD_MAX_MB;
      else process.env.PAGERAIL_UPLOAD_MAX_MB = prev;
    }
  };

  it('defaults to 2 GB', () => {
    expect(DEFAULT_UPLOAD_MAX_MB).toBe(2048);
    expect(withLimit(undefined, uploadLimit)).toEqual({ bytes: 2 * 1024 ** 3 });
    expect(withLimit('', uploadLimit)).toEqual({ bytes: 2 * 1024 ** 3 });
    expect(formatLimit(2 * 1024 ** 3)).toBe('2 GB');
    expect(formatLimit(500 * 1024 ** 2)).toBe('500 MB');
    expect(withLimit(undefined, () => resolveUploadFile('two-mb.bin', dir))).toEqual({ path: join(dir, 'two-mb.bin') });
  });

  it('follows the environment variable', () => {
    expect(withLimit('2', () => resolveUploadFile('two-mb.bin', dir))).toEqual({ problem: '文件超过 2 MB（上限可用环境变量 PAGERAIL_UPLOAD_MAX_MB 调整）' });
    expect(withLimit('3', () => resolveUploadFile('two-mb.bin', dir))).toEqual({ path: join(dir, 'two-mb.bin') });
    expect(withLimit(' 4096 ', uploadLimit)).toEqual({ bytes: 4 * 1024 ** 3 });
  });

  it.each(['0', '-5', '1.5', '2GB', 'abc', '99999999999999'])('refuses every upload when it is set to %j', (v) => {
    expect(withLimit(v, uploadLimit)).toHaveProperty('problem');
    expect(withLimit(v, () => resolveUploadFile('two-mb.bin', dir))).toHaveProperty('problem');
  });
});
