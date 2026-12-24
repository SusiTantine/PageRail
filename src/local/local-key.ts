/**
 * Keys of this machine. The master key is random and kept in the operating system's credential store (service
 * "pagerail"), or given in PAGERAIL_STATE_KEY (32 bytes, base64) where there is none. It encrypts the saved
 * login state (auth-state.ts); what else needs a key gets its own, derived from it.
 */
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { paths } from './paths.js';

const SERVICE = 'pagerail';
const ACCOUNT = 'storage-state-key';

/** The master key; created on first use. Throws when there is neither a credential store nor the variable. */
export function stateKey(): Buffer {
  const fromEnv = process.env.PAGERAIL_STATE_KEY;
  if (fromEnv) {
    const k = Buffer.from(fromEnv, 'base64');
    if (k.length !== 32) throw new Error('PAGERAIL_STATE_KEY 须为 32 字节的 base64');
    return k;
  }
  let entry: { getPassword(): string | null; setPassword(p: string): void };
  try {
    const { Entry } = createRequire(import.meta.url)('@napi-rs/keyring') as typeof import('@napi-rs/keyring');
    entry = new Entry(SERVICE, ACCOUNT);
    const existing = entry.getPassword();
    if (existing) return Buffer.from(existing, 'base64');
  } catch (e) {
    throw new Error(`无法使用系统凭据存储保存加密密钥（${(e as Error).message}）；没有凭据存储的环境可以设置 PAGERAIL_STATE_KEY（32 字节 base64）`);
  }
  entry.setPassword(randomBytes(32).toString('base64'));
  // read back: another process may have created one at the same time, and the stored one counts
  return Buffer.from(entry.getPassword() ?? '', 'base64');
}

export const deriveKey = (master: Buffer, purpose: string) => Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), `pagerail:${purpose}`, 32));

/** Tells keys apart without giving anything away about them. */
export const keyId = (k: Buffer) => createHmac('sha256', k).update('key-id').digest('hex').slice(0, 16);

/**
 * The key of the parameter hashes (gateway/ids.ts). `known` is the id of the key state.db was written with:
 * only that key will do, and null means it is not available. A new state.db takes the key derived from the
 * master key; without a master key, a random one in ~/.pagerail/local.key (owner-only), so that PageRail also
 * works without a credential store.
 */
export function hashKey(known: string | null, master: () => Buffer = stateKey): Buffer | null {
  const candidates: Buffer[] = [];
  try {
    candidates.push(deriveKey(master(), 'params-hash'));
  } catch (e) {
    if (process.env.PAGERAIL_STATE_KEY) throw e; // set, but not valid: say so
  }
  const file = paths.localKey();
  if (existsSync(file)) candidates.push(Buffer.from(readFileSync(file, 'utf8'), 'base64'));
  if (known) return candidates.find((k) => keyId(k) === known) ?? null;
  if (candidates[0]) return candidates[0];
  writeOwnerOnly(file, randomBytes(32).toString('base64'));
  return Buffer.from(readFileSync(file, 'utf8'), 'base64');
}

export interface Envelope {
  v: 1;
  alg: 'aes-256-gcm';
  iv: string;
  tag: string;
  data: string;
}

/** AES-256-GCM. `boundTo` is authenticated but not stored: the envelope opens only with the same text. */
export function encryptJson(value: unknown, k: Buffer, boundTo = ''): Envelope {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', k, iv).setAAD(Buffer.from(boundTo));
  const data = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final()]);
  return { v: 1, alg: 'aes-256-gcm', iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') };
}

export function decryptJson(env: Envelope, k: Buffer, boundTo = ''): unknown {
  if (env.v !== 1 || env.alg !== 'aes-256-gcm') throw new Error('不认识的登录态文件格式');
  const d = createDecipheriv('aes-256-gcm', k, Buffer.from(env.iv, 'base64'), { authTagLength: 16 }).setAAD(Buffer.from(boundTo));
  d.setAuthTag(Buffer.from(env.tag, 'base64'));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(env.data, 'base64')), d.final()]).toString('utf8'));
}

/**
 * Sensitive parameters of a pending approval, encrypted for state.db so that the person can look at them in
 * the approval window. Null without a master key: then they are not stored, and cannot be checked there.
 */
export function sealValues(values: Record<string, unknown>, approvalId: string, master: () => Buffer = stateKey): string | null {
  try {
    return JSON.stringify(encryptJson(values, deriveKey(master(), 'approval-values'), approvalId));
  } catch {
    return null;
  }
}

export function openValues(sealed: string | null, approvalId: string, master: () => Buffer = stateKey): Record<string, unknown> | null {
  if (!sealed) return null;
  try {
    return decryptJson(JSON.parse(sealed) as Envelope, deriveKey(master(), 'approval-values'), approvalId) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Owner-only access: 0600, and on Windows an ACL for the current user alone (best effort). */
function restrictToOwner(file: string): void {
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

export function writeOwnerOnly(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  restrictToOwner(tmp);
  renameSync(tmp, file);
}
