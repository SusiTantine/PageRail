/** Auth profiles: ~/.pagerail/profiles/<name>.yaml (rail-spec.md 9). */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { paths } from './paths.js';
import { snakeFileName } from './spec/template.js';

export interface AuthProfile {
  name: string;
  origin: string;
  locale?: string;
  loginUrlPattern?: string;
}

export function parseProfile(name: string, src: string): AuthProfile {
  const raw = parse(src, { schema: 'core', maxAliasCount: 0 }) as Record<string, unknown> | null;
  if (!raw || typeof raw !== 'object') throw new Error(`profile ${name}: 内容为空或不是对象`);
  const origin = raw.origin;
  if (typeof origin !== 'string') throw new Error(`profile ${name}: 缺少 origin`);
  const u = new URL(origin);
  if (u.origin !== origin) throw new Error(`profile ${name}: origin 必须是纯 origin，应为 "${u.origin}"`);
  const profile: AuthProfile = { name, origin };
  if (typeof raw.locale === 'string') profile.locale = raw.locale;
  if (typeof raw.login_url_pattern === 'string') {
    new RegExp(raw.login_url_pattern, 'u'); // fail early on an invalid pattern
    profile.loginUrlPattern = raw.login_url_pattern;
  }
  return profile;
}

export function loadProfile(name: string): AuthProfile {
  return parseProfile(name, readFileSync(paths.profileConfig(name), 'utf8'));
}

export function loadAllProfiles(dir = paths.profilesDir()): Map<string, AuthProfile> {
  const out = new Map<string, AuthProfile>();
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir)) {
    const m = snakeFileName('.yaml').exec(f);
    if (m?.[1]) out.set(m[1], parseProfile(m[1], readFileSync(join(dir, f), 'utf8')));
  }
  return out;
}
