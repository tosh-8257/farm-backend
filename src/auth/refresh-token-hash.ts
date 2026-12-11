import { createHash, timingSafeEqual } from 'crypto';
import * as bcrypt from 'bcrypt';

/**
 * Refresh tokens are long, random, signed JWTs, so a fast SHA-256 digest is
 * as safe to store as a bcrypt hash (bcrypt protects low-entropy passwords).
 * Each bcrypt round-12 call cost ~190 ms on an 8-core box and several times
 * that on the Render free instance. Refresh did one compare plus one hash.
 * Old sessions keep their bcrypt hash and still verify.
 */
const PREFIX = 'sha256$';

export function hashRefreshToken(raw: string): string {
  return PREFIX + createHash('sha256').update(raw, 'utf8').digest('hex');
}

export async function verifyRefreshToken(
  raw: string,
  stored: string | null | undefined,
): Promise<boolean> {
  if (!stored || !raw) return false;
  if (stored.startsWith(PREFIX)) {
    const a = Buffer.from(hashRefreshToken(raw));
    const b = Buffer.from(stored);
    return a.length === b.length && timingSafeEqual(a, b);
  }
  return bcrypt.compare(raw, stored);
}
