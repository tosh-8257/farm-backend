import * as bcrypt from 'bcrypt';
import { hashRefreshToken, verifyRefreshToken } from './refresh-token-hash';

describe('refresh token hashing', () => {
  const raw = 'eyJhbGciOiJIUzI1NiJ9.' + 'a'.repeat(180) + '.sig';

  it('new sessions verify with SHA-256 and reject other tokens', async () => {
    const stored = hashRefreshToken(raw);
    expect(stored.startsWith('sha256$')).toBe(true);
    expect(await verifyRefreshToken(raw, stored)).toBe(true);
    expect(await verifyRefreshToken(raw + 'x', stored)).toBe(false);
    expect(await verifyRefreshToken(raw, null)).toBe(false);
  });

  it('existing bcrypt sessions still verify, so nobody is logged out', async () => {
    const legacy = await bcrypt.hash(raw, 4);
    expect(await verifyRefreshToken(raw, legacy)).toBe(true);
    expect(await verifyRefreshToken('other', legacy)).toBe(false);
  });

  it('is far faster than bcrypt round 12 (the old per-refresh cost)', async () => {
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < 100; i++)
      await verifyRefreshToken(raw, hashRefreshToken(raw));
    const shaMs = Number(process.hrtime.bigint() - t0) / 1e6 / 100;
    expect(shaMs).toBeLessThan(5);
  });
});
