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
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { type Envelope, decryptJson, encryptJson, stateKey, writeOwnerOnly } from './local-key.js';
import { paths } from './paths.js';
import type { AuthProfile } from './profiles.js';
import { snakeFileName } from '../spec/template.js';

export interface StorageState {
  cookies: Array<{ name: string; value: string; domain: string; path: string; expires: number; httpOnly: boolean; secure: boolean; sameSite: 'Strict' | 'Lax' | 'None' }>;
  origins: Array<{ origin: string; localStorage: Array<{ name: string; value: string }> }>;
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

export const encryptState = (state: StorageState, k: Buffer): Envelope => encryptJson(state, k);
export const decryptState = (env: Envelope, k: Buffer): StorageState => decryptJson(env, k) as StorageState;

/** Encrypt and save the login state of a profile, keeping only what `origin` uses. Returns the file. */
export async function saveProfileState(name: string, state: StorageState, origin: string): Promise<{ file: string; cookies: number }> {
  const kept = filterState(state, [origin]);
  const file = paths.profileState(name);
  writeOwnerOnly(file, JSON.stringify(encryptState(kept, stateKey())));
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
    writeOwnerOnly(paths.profileState(m[1]), JSON.stringify(encryptState(state, stateKey())));
    rmSync(path, { force: true });
    return origins ? filterState(state, origins) : state;
  }
  if (!path.endsWith('.enc')) return path;
  const state = decryptState(JSON.parse(readFileSync(path, 'utf8')) as Envelope, stateKey());
  return origins ? filterState(state, origins) : state;
}
