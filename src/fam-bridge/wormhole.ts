/**
 * Wormhole / NTT wire helpers (pure, no network). Formats follow NTT 1.2.0:
 *  transceiver msg: 9945FF10 | srcMgr32 | dstMgr32 | len2 | managerMsg | len2 | tPayload
 *  manager msg:     id32 | sender32 | len2 | nttPayload
 *  ntt payload:     994E5454 | decimals1 | amount8 | srcToken32 | to32 | toChain2
 */
import { keccak_256 } from '@noble/hashes/sha3';

export const u = (a: Uint8Array): bigint =>
  a.reduce((x, y) => (x << 8n) + BigInt(y), 0n);
export const be = (n: bigint | number, len: number): Uint8Array => {
  const b = new Uint8Array(len);
  let v = BigInt(n);
  for (let i = len - 1; i >= 0; i--) {
    b[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return b;
};
export const cat = (...a: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(a.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of a) {
    out.set(x, o);
    o += x.length;
  }
  return out;
};
export const toHex = (a: Uint8Array) => Buffer.from(a).toString('hex');
export const fromHex = (h: string) =>
  Uint8Array.from(Buffer.from(h.replace(/^0x/, ''), 'hex'));

export interface NttTransfer {
  sourceManager: Uint8Array;
  destManager: Uint8Array;
  managerMessage: Uint8Array;
  messageId: Uint8Array;
  messageSender: Uint8Array;
  nttPayload: Uint8Array;
  decimals: number;
  amount: bigint;
  recipient: Uint8Array;
  toChain: number;
}

/** Parses an NTT transceiver message (VAA payload or LogMessagePublished payload). */
export function parseTransceiverMessage(payload: Uint8Array): NttTransfer {
  if (toHex(payload.slice(0, 4)) !== '9945ff10')
    throw new Error('not an NTT transceiver message');
  const sourceManager = payload.slice(4, 36);
  const destManager = payload.slice(36, 68);
  const mlen = Number(u(payload.slice(68, 70)));
  const managerMessage = payload.slice(70, 70 + mlen);
  const messageId = managerMessage.slice(0, 32);
  const messageSender = managerMessage.slice(32, 64);
  const plen = Number(u(managerMessage.slice(64, 66)));
  const nttPayload = managerMessage.slice(66, 66 + plen);
  if (toHex(nttPayload.slice(0, 4)) !== '994e5454')
    throw new Error('not an NTT token transfer');
  const n = nttPayload.length;
  return {
    sourceManager,
    destManager,
    managerMessage,
    messageId,
    messageSender,
    nttPayload,
    decimals: nttPayload[4],
    amount: u(nttPayload.slice(5, 13)),
    recipient: nttPayload.slice(n - 34, n - 2),
    toChain: Number(u(nttPayload.slice(n - 2))),
  };
}

export interface ParsedVaa {
  guardianSetIndex: number;
  signatures: Uint8Array[];
  body: Uint8Array;
  emitterChain: number;
  emitter: Uint8Array;
  sequence: bigint;
  payload: Uint8Array;
}

export function parseVaa(vaa: Uint8Array): ParsedVaa {
  if (vaa[0] !== 1) throw new Error('unsupported VAA version');
  const n = vaa[5];
  const SIG = 66;
  const signatures = Array.from({ length: n }, (_, i) =>
    vaa.slice(6 + i * SIG, 6 + (i + 1) * SIG),
  );
  const body = vaa.slice(6 + n * SIG);
  return {
    guardianSetIndex: Number(u(vaa.slice(1, 5))),
    signatures,
    body,
    emitterChain: Number(u(body.slice(8, 10))),
    emitter: body.slice(10, 42),
    sequence: u(body.slice(42, 50)),
    payload: body.slice(51),
  };
}

/** keccak256(keccak256(body)): what guardians sign. */
export const vaaDigest = (body: Uint8Array) => keccak_256(keccak_256(body));

/** NTT manager message digest used by EVM isMessageExecuted(). */
export const nttMessageDigest = (
  sourceChain: number,
  managerMessage: Uint8Array,
) => '0x' + toHex(keccak_256(cat(be(sourceChain, 2), managerMessage)));

/** Wormhole core LogMessagePublished(address,uint64,uint32,bytes,uint8). */
export const LOG_MESSAGE_PUBLISHED =
  '0x6eb224fb001ed210e379b335e35efe88672a8ce935d981a6896b27ffdf52a3b2';

export const WORMHOLESCAN_API = 'https://api.wormholescan.io/api/v1';

/** Signed VAA bytes, or null while guardians have not signed it yet. */
export async function fetchSignedVaa(
  chain: number,
  emitterHex: string,
  sequence: bigint,
  fetcher: typeof fetch = fetch,
): Promise<Uint8Array | null> {
  const url = `${WORMHOLESCAN_API}/vaas/${chain}/${emitterHex.replace(/^0x/, '').toLowerCase().padStart(64, '0')}/${sequence}`;
  const r = await fetcher(url, { signal: AbortSignal.timeout(15_000) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`wormholescan ${r.status}`);
  const j = (await r.json()) as { data?: { vaa?: string } };
  const b64 = j.data?.vaa;
  return b64 ? Uint8Array.from(Buffer.from(b64, 'base64')) : null;
}
