/**
 * Saved login state (Playwright storageState): encrypted at rest, owner-only, and only the site's cookies.
 *
 * A storageState file is plain JSON holding every cookie as is; anything that can read the file can use the
 * session outside PageRail. So it is stored as `<profile>.state.enc`:
 *  - AES-256-GCM, with a random key kept in the operating system's credential store (Windows Credential
 *    Manager, macOS Keychain, Secret Service on Linux) under service "pagerail";
 *  - written owner-only (0600; on Windows an ACL granting only the current user);
 *  - holding only the cookies and localStorage of the profile's site.
 * It is decrypted into memory and handed to the browser as an object: no plaintext copy is written.
 *
 * Limits: a program running as the same user can ask the credential store for the key, as PageRail does.
 * Encryption keeps the cookies out of a plain `cat`, backups and synced folders; an agent with a shell must
 * additionally be denied access to ~/.pagerail and to running PageRail's login state by hand
 * (docs/threat-model.md).
 *
 * Without a credential store (e.g. a headless Linux server), PAGERAIL_STATE_KEY can hold the key instead:
 * 32 bytes, base64.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { paths } from './paths.js';
import type { AuthProfile } from './profiles.js';
import { snakeFileName } from '../spec/template.js';

export interface StorageState {
  cookies: Array<{ name: string; value: string; domain: string; path: string; expires: number; httpOnly: boolean; secure: boolean; sameSite: 'Strict' | 'Lax' | 'None' }>;
  origins: Array<{ origin: string; localStorage: Array<{ name: string; value: string }> }>;
}

const SERVICE = 'pagerail';
const ACCOUNT = 'storage-state-key';

interface Envelope {
  v: 1;
  alg: 'aes-256-gcm';
  iv: string;
  tag: string;
  data: string;
}

/** Whether a cookie set for `domain` is sent to `host` (RFC 6265 domain match). */
export function domainMatches(host: string, domain: string): boolean {
  const d = domain.replace(/^\./, '').toLowerCase();
  const h = host.toLowerCase();
  return h === d || h.endsWith(`.${d}`);
}

/** Keep only what the given origins use: cookies sent to their hosts, and their own localStorage. */
export function filterState(state: StorageState, origins: readonly string[]): StorageState {
  const hosts = origins.map((o) => new URL(o).hostname);
  const keep = new Set(origins.map((o) => new URL(o).origin));
  return {
    cookies: state.cookies.filter((c) => hosts.some((h) => domainMatches(h, c.domain))),
    origins: state.origins.filter((o) => keep.has(o.origin)),
  };
}

async function key(): Promise<Buffer> {
  const fromEnv = process.env.PAGERAIL_STATE_KEY;
  if (fromEnv) {
    const k = Buffer.from(fromEnv, 'base64');
    if (k.length !== 32) throw new Error('PAGERAIL_STATE_KEY 须为 32 字节的 base64');
    return k;
  }
  let entry: { getPassword(): string | null; setPassword(p: string): void };
  try {
    const { Entry } = await import('@napi-rs/keyring');
    entry = new Entry(SERVICE, ACCOUNT);
    const existing = entry.getPassword();
    if (existing) return Buffer.from(existing, 'base64');
  } catch (e) {
    throw new Error(`无法使用系统凭据存储保存登录态的加密密钥（${(e as Error).message}）；没有凭据存储的环境可以设置 PAGERAIL_STATE_KEY（32 字节 base64）`);
  }
  const k = randomBytes(32);
  entry.setPassword(k.toString('base64'));
  return k;
}

export function encryptState(state: StorageState, k: Buffer): Envelope {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', k, iv);
  const data = Buffer.concat([c.update(JSON.stringify(state), 'utf8'), c.final()]);
  return { v: 1, alg: 'aes-256-gcm', iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') };
}

export function decryptState(env: Envelope, k: Buffer): StorageState {
  if (env.v !== 1 || env.alg !== 'aes-256-gcm') throw new Error('不认识的登录态文件格式');
  const d = createDecipheriv('aes-256-gcm', k, Buffer.from(env.iv, 'base64'));
  d.setAuthTag(Buffer.from(env.tag, 'base64'));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(env.data, 'base64')), d.final()]).toString('utf8')) as StorageState;
}

/** Owner-only access: 0600, and on Windows an ACL for the current user alone (best effort). */
export function restrictToOwner(file: string): void {
  try {
    chmodSync(file, 0o600);
  } catch {
    /* not supported on every platform */
  }
  if (process.platform === 'win32' && process.env.USERNAME) {
    try {
      execFileSync('icacls', [file, '/inheritance:r', '/grant:r', `${process.env.USERNAME}:F`], { stdio: 'ignore', windowsHide: true });
    } catch {
      /* keep the default ACL */
    }
  }
}

function writeOwnerOnly(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  restrictToOwner(tmp);
  renameSync(tmp, file);
}

/** Encrypt and save the login state of a profile, keeping only what `origin` uses. Returns the file. */
export async function saveProfileState(name: string, state: StorageState, origin: string): Promise<{ file: string; cookies: number }> {
  const kept = filterState(state, [origin]);
  const file = paths.profileState(name);
  writeOwnerOnly(file, JSON.stringify(encryptState(kept, await key())));
  const legacy = paths.profileStateLegacy(name);
  if (existsSync(legacy)) rmSync(legacy, { force: true });
  return { file, cookies: kept.cookies.length };
}

/**
 * The login state file of a profile: the encrypted one, or a plaintext one left by an older version (it is
 * encrypted and removed on first use, see resolveStorageState). Check existsSync for "not logged in".
 */
export function profileStatePath(name: string): string {
  const file = paths.profileState(name);
  const legacy = paths.profileStateLegacy(name);
  return !existsSync(file) && existsSync(legacy) ? legacy : file;
}

/** A profile together with its login state file: what a run needs to act as the logged-in user. */
export interface ProfileAuth {
  profile: AuthProfile;
  statePath: string;
}

export const authOf = (profile: AuthProfile): ProfileAuth => ({ profile, statePath: profileStatePath(profile.name) });

/**
 * What to give `browser.newContext({ storageState })`: an encrypted file is decrypted into memory (limited
 * to `origins` when given); a profile's old plaintext file is encrypted first, then removed; any other path
 * (e.g. a test's scripted login) is passed through.
 */
export async function resolveStorageState(path: string, origins?: readonly string[]): Promise<string | StorageState> {
  const m = snakeFileName('.state.json').exec(path.split(/[\\/]/).at(-1) ?? '');
  if (m?.[1] && path === paths.profileStateLegacy(m[1])) {
    const state = JSON.parse(readFileSync(path, 'utf8')) as StorageState;
    // keep the whole state: the profile's origin is not known here, the per-call filter below still applies
    mkdirSync(dirname(paths.profileState(m[1])), { recursive: true });
    writeOwnerOnly(paths.profileState(m[1]), JSON.stringify(encryptState(state, await key())));
    rmSync(path, { force: true });
    return origins ? filterState(state, origins) : state;
  }
  if (!path.endsWith('.enc')) return path;
  const state = decryptState(JSON.parse(readFileSync(path, 'utf8')) as Envelope, await key());
  return origins ? filterState(state, origins) : state;
}
