/** Auth profiles: ~/.pagerail/profiles/<name>.yaml (rail-spec.md 9). */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parse, stringify } from 'yaml';
import { paths } from './paths.js';
import { SNAKE_CASE, snakeFileName } from '../spec/template.js';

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

/** Write a new profile config (`pagerail login --origin`). The origin is reduced to scheme://host:port. */
export function createProfile(name: string, origin: string, loginUrlPattern?: string): AuthProfile {
  if (!SNAKE_CASE.test(name)) throw new Error('profile 名须为 snake_case');
  const configPath = paths.profileConfig(name);
  const cfg: Record<string, string> = { origin: new URL(origin).origin, locale: 'en-US' };
  if (loginUrlPattern) cfg.login_url_pattern = loginUrlPattern;
  const profile = parseProfile(name, stringify(cfg)); // validate before writing
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, stringify(cfg));
  return profile;
}
