import { createHash, createHmac, randomBytes } from 'node:crypto';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** Sortable call id: time + randomness, e.g. "c_lz3k9q8m_a1b2c3". */
export function newCallId(): string {
  return `c_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
}

/** 8-character Crockford Base32 approval id (easy to type). */
export function newApprovalId(): string {
  const bytes = randomBytes(8);
  let out = '';
  for (const b of bytes) out += CROCKFORD[b % 32];
  return out;
}

/** Crockford normalization: case-insensitive, I/L → 1, O → 0. Returns null if not a valid id. */
export function normalizeApprovalId(raw: string): string | null {
  const s = raw.trim().toUpperCase().replace(/[IL]/g, '1').replace(/O/g, '0');
  return /^[0-9A-HJKMNP-TV-Z]{8}$/.test(s) ? s : null;
}

/** Canonical JSON: sorted object keys, NFC-composed strings. */
export function canonicalJson(v: unknown): string {
  const norm = (x: unknown): unknown => {
    if (typeof x === 'string') return x.normalize('NFC');
    if (Array.isArray(x)) return x.map(norm);
    if (x && typeof x === 'object') {
      return Object.fromEntries(
        Object.keys(x as object)
          .sort()
          .map((k) => [k, norm((x as Record<string, unknown>)[k])]),
      );
    }
    return x;
  };
  return JSON.stringify(norm(v));
}

/** Marks a keyed hash; older versions stored the bare SHA-256 (store.ts upgrades those). */
export const KEYED = 'h1:';

/**
 * Keyed hash of parameters. A bare hash of a phone number or a PIN can be found by trying every value; this
 * one only with the key of this machine (local/local-key.ts). It is an HMAC of the SHA-256, so the bare
 * hashes in an older state.db can be converted without knowing the parameters.
 */
export const keyedHash = (key: Buffer, s: string) => rekey(key, sha256(s));
export const rekey = (key: Buffer, bare: string) => KEYED + createHmac('sha256', key).update(bare).digest('hex');

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
