import { createHash, randomBytes } from 'node:crypto';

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

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
