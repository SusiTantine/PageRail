import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { paths } from '../../src/local/paths.js';
import { createRuntime, withStore } from '../../src/runtime.js';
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

describe('createRuntime and auth profiles (R23)', () => {
  const prev = process.env.PAGERAIL_HOME;
  let railsDir: string;
  beforeEach(() => {
    process.env.PAGERAIL_HOME = mkdtempSync(join(tmpdir(), 'pagerail-rt-'));
    railsDir = mkdtempSync(join(tmpdir(), 'pagerail-rails-'));
    writeFileSync(join(railsDir, 'sites.yaml'), 'demo:\n  title: 演示站\n  url: http://localhost:1/\n');
    // destructive: a call that gets past the login check stops at the approval, before any browser
    writeFileSync(join(railsDir, 'demo_trash.rail.yaml'), [
      'name: demo_trash',
      'description: trash a thing',
      'risk: destructive',
      'site: demo',
      'allowed_origins: ["http://localhost:1"]',
      'auth_profile: demo_admin',
      'params: { type: object, required: [title], properties: { title: { type: string, maxLength: 50 } } }',
      'steps:',
      '  - goto: /x?t={{title}}',
      '  - click: { role: button, name: Trash }',
      '    commit: true',
      '    expect: { response: { url_matches: /trash } }',
      '',
    ].join('\n'));
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.PAGERAIL_HOME;
    else process.env.PAGERAIL_HOME = prev;
  });

  it('refuses the rail by default (pagerail run), serves it with missingProfile: warning', async () => {
    const strict = createRuntime({ railsDir, headless: true });
    expect(strict.rails).toHaveLength(0);
    expect(strict.failures[0]?.diagnostics.map((d) => d.rule)).toEqual(['R23']);
    await strict.close();
    const serving = createRuntime({ railsDir, headless: true, missingProfile: 'warning' });
    expect(serving.failures).toHaveLength(0);
    expect(serving.rails.map((r) => r.doc.name)).toEqual(['demo_trash']);
    expect(serving.rails[0]?.warnings.map((w) => w.rule)).toEqual(['R23']);
    await serving.close();
  });

  it('a profile created while running is used by the next call, without a restart or a rails change', async () => {
    const rt = createRuntime({ railsDir, headless: true, missingProfile: 'warning' });
    try {
      const before = await rt.gateway.call({ rail: 'demo_trash', params: { title: 'a' }, origin: 'mcp' });
      expect(before.error?.code).toBe('AUTH_EXPIRED');
      // what `pagerail login demo_admin --origin http://localhost:1` leaves behind
      mkdirSync(paths.profilesDir(), { recursive: true });
      writeFileSync(paths.profileConfig('demo_admin'), 'origin: http://localhost:1\n');
      writeFileSync(paths.profileState('demo_admin'), '{}');
      const after = await rt.gateway.call({ rail: 'demo_trash', params: { title: 'a' }, origin: 'mcp' });
      expect(after.status).toBe('PENDING_APPROVAL');
      expect(after.error?.code).toBe('APPROVAL_REQUIRED');
    } finally {
      await rt.close();
    }
  });
});
