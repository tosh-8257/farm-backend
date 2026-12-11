import algosdk from 'algosdk';
import { findCoreSequence } from './algorand-ntt';
import { famBridgeDailyMax } from './fam-bridge.config';
import {
  nttMessageDigest,
  parseTransceiverMessage,
  parseVaa,
} from './wormhole';

// Real mainnet VAA of the verified 1 FAM Base -> Algorand test (2026-12-11).
const VAA_B64 =
  'AQAAAAcNAPlcb44n1JZFZ64xEk4BzUHXFeY9H0UT+mIU5GTQa7e5Yb+sTTwSDxG8oOt8apNX4LWW5ynLorkjq2R1nBtuLAsBAblsHMQS4qAuMotZpa2RA6RxARf3/5fren+5G7xY7AJyL95SrBlTObd0lSuuFtekXKfwcx2hQulcUKBfm3amiJwAAgVdMKJ788DbmJnT9j2f5eVavbioieR98JFNrv4Tt8XAPDWwK7TZj8pe+SftTv0d1JBQUzVQUfjxKqfgjaziNj4BA0WfbJO1+f9WyTP8AXgigZIoU9GGnO1J8vb2YAfJOLOcDmyHXbP0yAIZX6RHzp0sneKwCaM5LwRW6QYmFoWnqpcABCMOXv3Kv1dUUQ7crcr06WXIsBacIVT0if2TOeOjYkoMKWSH7CtSB2lP8wU64dko0kAtYy5HPiBomqRoau0Z98QBBV6eJKhFmlJUx1cHHykcMCpCMP2ARcnSbqJMNjj8NxYkArxSQqeWI8Z/7FyeUzOA2vvRNyCBhX7aPVCSRdbxsAYBBkEMb4QUpAWEUEZ+l4QY1SEOm/uoYR5+GZvPoU3L1K0AMpfqzRD+LFNSxQ3KErk5GdjL5jfpYVTs6MSbcB7uJCAABw2E8s7Y68bcvSYTjHUJLL2ua9DGlFNR+Dh0/GSzOxeKbxlOpxN00fVfR7p0zHBh6TGTor8XcJ1+3jwA7mGNlYgACLrZ7iKs/QFNDvKPyacLM8FQ8zwAQxwLvTuLOQr/5NSNQ6T7Z6o3ucmoBO4+OgwSV/AkDyPk1MbSBkejq6nJEkgACtlb7oDLCaKbWUHAT3v7S0idDvUawkt8C7lSLIVC06HfIcnlV/mda3PL9cS0nQStmu67sdNokB8ydvVIsv/KFXcBDGKC5xzHr5x012qeURExdDd1YrMdACXouCi+4lQMj2svVQQib36992DLb5ccog2K9osWK1eiWT0TRe3RORP23QABDRA2Eam86+FUolKuBDDH41nzmjKxMoUtERU3nK+NuBR3K/t44KX5jNM5CqQO8IpKyfoVNnNQThimpYCFuGhqr0gAD0TPFKN5kqkT7XaoAHs/Nbfv6jQhNoFubmaV9HPxu2SVK/sCplFdUmATv5Yug6Tvtus+dKOG2SOtnsUBIBQBvWcAaxuf2AAAAAAAHgAAAAAAAAAAAAAAABbPEnZYACJd5zFLCaTz6pfpWF/9AAAAAAAAAAfKmUX/EAAAAAAAAAAAAAAAABuVE8Brtf0BvtEhUrqG4BEf0TVjAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAOMHZGgAkQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADVRK7aJOgJV2nwKo1DNu9ZxyPKwAT5lOVFQGAAAAAAAPQkAAAAAAAAAAAAAAAADjLC7VTjmOd9r2c6EgxVyLlbH73ilxAeqPLu/Eh3Ja4cz1B/feQD9ArtxO1RkrGqLQmBcAAAgAAA==';

describe('FAM bridge relayer helpers', () => {
  it('parses the Base -> Algorand 1 FAM VAA', () => {
    const v = parseVaa(Uint8Array.from(Buffer.from(VAA_B64, 'base64')));
    expect(v.emitterChain).toBe(30);
    expect(v.sequence).toBe(7n);
    const t = parseTransceiverMessage(v.payload);
    expect(t.toChain).toBe(8);
    expect(t.amount * 10n ** BigInt(6 - t.decimals)).toBe(1_000_000n);
    expect(algosdk.encodeAddress(t.recipient)).toBe(
      'FFYQD2UPF3X4JB3SLLQ4Z5IH67PEAP2AV3OE5VIZFMNKFUEYC4AMDRXR4I',
    );
    expect(nttMessageDigest(30, t.managerMessage)).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it('reads the Wormhole sequence from core app logs in inner txns', () => {
    const seq = Buffer.from([0, 0, 0, 0, 0, 0, 0, 9]).toString('base64');
    const txn = {
      'application-transaction': { 'application-id': 3808912488 },
      'inner-txns': [
        {
          'application-transaction': { 'application-id': 3808912571 },
          'inner-txns': [
            {
              'application-transaction': { 'application-id': 842125965 },
              logs: [seq],
            },
          ],
        },
      ],
    };
    expect(findCoreSequence(txn)).toBe(9n);
    expect(findCoreSequence({})).toBeNull();
  });

  it('has a per-user daily cap with a safe default', () => {
    expect(famBridgeDailyMax({})).toBe(10_000);
    expect(famBridgeDailyMax({ FAM_BRIDGE_USER_DAILY_MAX: '500' })).toBe(500);
  });
});
