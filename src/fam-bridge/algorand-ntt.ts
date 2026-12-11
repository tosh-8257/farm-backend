/**
 * Algorand side of FAM NTT: send out (lock) from a FΛЯM custodial wallet and
 * redeem incoming VAAs (receive_message + execute_message). Network fees are
 * paid by the funder through fee pooling, so user wallets need no extra ALGO.
 * Ported from the mainnet scripts used for the verified 1 FAM round trip.
 */
import {
  AlgorandClient,
  microAlgo,
  prepareGroupForSending,
} from '@algorandfoundation/algokit-utils';
import algosdk from 'algosdk';
import { AlgoSigner } from '../chain-wallet/signer';
import { famBridgeConfig } from './fam-bridge.config';
import {
  be,
  cat,
  fromHex,
  parseTransceiverMessage,
  parseVaa,
  toHex,
  u,
  vaaDigest,
} from './wormhole';

export const WORMHOLE_CORE_APP_ID = 842125965n;
export const TRANSCEIVER_MANAGER_APP_ID = 3298383942n;
export const OPUP_APP_ID = 3195970572n;

const M = {
  transfer: algosdk.ABIMethod.fromSignature(
    'transfer(pay,axfer,uint64,uint16,byte[32])byte[32]',
  ),
  execute: algosdk.ABIMethod.fromSignature(
    'execute_message((byte[32],byte[32],uint16,byte[32],byte[32],byte[]))void',
  ),
  receive: algosdk.ABIMethod.fromSignature('receive_message(appl)void'),
  opUp: algosdk.ABIMethod.fromSignature('ensure_budget(uint64)void'),
};

/** Wraps a FΛЯM signer (ed25519 or Falcon-1024) as an algosdk TransactionSigner. */
export function txnSigner(s: AlgoSigner): algosdk.TransactionSigner {
  return (group, idx) => s.sign(idx.map((i) => group[i]));
}

// Wormhole storage lsig (port of sdk-algorand-core StorageLogicSig / TmplSig).
const varint = (n: bigint) => {
  const o: number[] = [];
  let v = n;
  while (v > 0x7fn) {
    o.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  o.push(Number(v));
  return Buffer.from(o).toString('hex');
};
const enc = (d: bigint | Uint8Array) =>
  typeof d === 'bigint'
    ? [varint(d)]
    : [varint(BigInt(d.length)), Buffer.from(d).toString('hex')];
export const storageProgram = (
  appId: bigint,
  idx: bigint,
  address: Uint8Array,
) =>
  fromHex(
    [
      '0620010181',
      ...enc(idx),
      '4880',
      ...enc(address),
      '483110810612443119221244311881',
      ...enc(appId),
      '1244312080',
      ...enc(algosdk.getApplicationAddress(appId).publicKey),
      '124431018100124431093203124431153203124422',
    ].join(''),
  );
// prettier-ignore
const ALGO_VERIFY = Uint8Array.from([6,32,4,1,0,32,20,38,1,0,49,32,50,3,18,68,49,1,35,18,68,49,16,129,6,18,68,54,26,1,54,26,3,54,26,2,136,0,3,68,34,67,53,2,53,1,53,0,40,53,240,40,53,241,52,0,21,53,5,35,53,3,35,53,4,52,3,52,5,12,65,0,68,52,1,52,0,52,3,129,65,8,34,88,23,52,0,52,3,34,8,36,88,52,0,52,3,129,33,8,36,88,7,0,53,241,53,240,52,2,52,4,37,88,52,240,52,241,80,2,87,12,20,18,68,52,3,129,66,8,53,3,52,4,37,8,53,4,66,255,180,34,137]);
const SEQ_SEED = 1_002_000n;
const MAX_BITS = 8n * 127n * 15n;

/** Wormhole sequence logged (itob) by the core app inside a confirmed txn. */
type TxnJson = {
  'application-transaction'?: { 'application-id'?: number | string };
  txn?: { txn?: { apid?: number | string }; apid?: number | string };
  logs?: string[];
  'inner-txns'?: TxnJson[];
};

/** Wormhole sequence logged (itob) by the core app inside a confirmed txn. */
export function findCoreSequence(txn: unknown): bigint | null {
  const walk = (x: TxnJson | null | undefined): bigint | null => {
    if (!x || typeof x !== 'object') return null;
    const appId =
      x['application-transaction']?.['application-id'] ??
      x.txn?.txn?.apid ??
      x.txn?.apid ??
      0;
    const logs = x.logs ?? [];
    if (BigInt(appId) === WORMHOLE_CORE_APP_ID && logs.length) {
      const b = Buffer.from(logs[0], 'base64');
      if (b.length === 8) return u(b);
    }
    for (const i of x['inner-txns'] ?? []) {
      const r = walk(i);
      if (r !== null) return r;
    }
    return null;
  };
  return walk(txn as TxnJson);
}

export class AlgorandNtt {
  readonly algorand: AlgorandClient;
  constructor(
    private readonly env = process.env,
    algorand?: AlgorandClient,
  ) {
    this.algorand =
      algorand ??
      AlgorandClient.fromConfig({
        algodConfig: {
          server: env.ALGORAND_NODE_URL ?? '',
          token: env.ALGORAND_TOKEN ?? '',
        },
      });
    this.algorand.setSuggestedParamsCacheTimeout(0);
  }

  private ids() {
    const c = famBridgeConfig(this.env);
    const a = c.algorand;
    if (!a.nttManagerAppId || !a.nttTokenAppId || !a.transceiverAppId)
      throw new Error('FAM NTT app ids are not configured');
    return {
      asa: c.asaId,
      mgr: a.nttManagerAppId,
      tok: a.nttTokenAppId,
      wt: a.transceiverAppId,
    };
  }

  /** 32-byte Wormhole emitter of the Algorand transceiver (hex). */
  emitterHex(): string {
    return toHex(algosdk.getApplicationAddress(this.ids().wt).publicKey);
  }

  private opUp(funder: string, budget = 6000, staticFee = 0n) {
    return {
      sender: funder,
      appId: OPUP_APP_ID,
      method: M.opUp,
      args: [budget],
      staticFee: microAlgo(
        staticFee || BigInt(Math.ceil(budget / 700) * 1000 + 3000),
      ),
    };
  }

  /**
   * Builds, signs and returns the lock+transfer group. The caller saves txId
   * BEFORE calling send(). Fees: funder pays everything (pooled).
   */
  async prepareTransferOut(p: {
    user: AlgoSigner;
    funder: AlgoSigner;
    amount: bigint;
    toChain: number;
    recipient32: Uint8Array;
  }) {
    const { asa, mgr, tok, wt } = this.ids();
    const a = this.algorand;
    a.setSigner(p.user.address, txnSigner(p.user));
    a.setSigner(p.funder.address, txnSigner(p.funder));
    const fee = await a.createTransaction.payment({
      sender: p.user.address,
      receiver: algosdk.getApplicationAddress(mgr),
      amount: microAlgo(0),
      staticFee: microAlgo(0),
    });
    const axfer = await a.createTransaction.assetTransfer({
      sender: p.user.address,
      receiver: algosdk.getApplicationAddress(tok),
      assetId: asa,
      amount: p.amount,
      staticFee: microAlgo(0),
    });
    const grp = a
      .newGroup()
      .addAppCallMethodCall(this.opUp(p.funder.address, 6000, 60_000n))
      .addAppCallMethodCall({
        sender: p.user.address,
        appId: mgr,
        method: M.transfer,
        args: [fee, axfer, p.amount, p.toChain, p.recipient32],
        staticFee: microAlgo(0),
        appReferences: [
          TRANSCEIVER_MANAGER_APP_ID,
          wt,
          WORMHOLE_CORE_APP_ID,
          tok,
        ],
        assetReferences: [asa],
      });
    const { atc } = await grp.build();
    const ready = await prepareGroupForSending(atc, a.client.algod, {
      populateAppCallResources: true,
    });
    const txns = ready.buildGroup().map((t) => t.txn);
    const signed = await ready.gatherSignatures();
    const last = txns[txns.length - 1];
    return {
      txIds: txns.map((t) => t.txID()),
      txId: last.txID(),
      lastValid: last.lastValid,
      send: async () => {
        await a.client.algod.sendRawTransaction(signed).do();
      },
    };
  }

  /** Raw pending/confirmed txn JSON from algod (includes inner txns + logs). */
  async pendingInfo(txId: string): Promise<Record<string, unknown> | null> {
    const base = (this.env.ALGORAND_NODE_URL ?? '').replace(/\/$/, '');
    const r = await fetch(
      `${base}/v2/transactions/pending/${txId}?format=json`,
      {
        headers: this.env.ALGORAND_TOKEN
          ? { 'X-Algo-API-Token': this.env.ALGORAND_TOKEN }
          : {},
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!r.ok) return null;
    return (await r.json()) as Record<string, unknown>;
  }

  /** Waits for confirmation; returns the Wormhole sequence or null if unconfirmed. */
  async confirmedSequence(txId: string, rounds = 10): Promise<bigint | null> {
    try {
      await algosdk.waitForConfirmation(
        this.algorand.client.algod,
        txId,
        rounds,
      );
    } catch {
      return null;
    }
    return findCoreSequence(await this.pendingInfo(txId));
  }

  /** Sequence of an already-confirmed outbound txn via the indexer (recovery). */
  async indexedSequence(txId: string): Promise<bigint | null> {
    const base = (this.env.ALGORAND_INDEXER_URL ?? '').replace(/\/$/, '');
    const r = await fetch(`${base}/v2/transactions/${txId}`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) return null;
    const j = (await r.json()) as { transaction?: unknown };
    return findCoreSequence(j.transaction);
  }

  /**
   * Redeems an incoming VAA on Algorand. Stage 1 (receive_message) is skipped
   * when `received` is true. Returns the txids of each stage that ran.
   */
  async redeem(p: { vaa: Uint8Array; funder: AlgoSigner; received: boolean }) {
    const { asa, mgr, tok, wt } = this.ids();
    const a = this.algorand;
    const f = p.funder.address;
    a.setSigner(f, txnSigner(p.funder));
    const v = parseVaa(p.vaa);
    const t = parseTransceiverMessage(v.payload);
    if (t.toChain !== 8 || u(t.destManager) !== mgr)
      throw new Error('VAA is not for the FAM Algorand manager');
    const recipient = algosdk.encodeAddress(t.recipient);
    let receiveTxId: string | null = null;
    if (!p.received) {
      const core = WORMHOLE_CORE_APP_ID;
      const gs = a.account.logicsig(
        storageProgram(
          core,
          BigInt(v.guardianSetIndex),
          new TextEncoder().encode('guardian'),
        ),
      );
      const seqLsig = a.account.logicsig(
        storageProgram(
          core,
          v.sequence / MAX_BITS,
          cat(be(v.emitterChain, 2), v.emitter),
        ),
      );
      const gsInfo = await a.client.algod
        .accountApplicationInformation(gs.addr.toString(), core)
        .do()
        .catch(() => undefined);
      if (!gsInfo?.appLocalState)
        throw new Error('guardian set storage missing');
      const kv = new Map<number, Uint8Array>();
      for (const e of gsInfo.appLocalState.keyValue ?? []) {
        const k =
          Buffer.from(e.key).toString('base64') === 'bWV0YQ==' ? -1 : e.key[0];
        if (k >= 0) kv.set(k, e.value.bytes);
      }
      const keys = cat(
        ...[...Array(15).keys()]
          .filter((i) => kv.has(i))
          .map((i) => kv.get(i)!),
      );
      const seqInfo = await a.client.algod
        .accountApplicationInformation(seqLsig.addr.toString(), core)
        .do()
        .catch(() => undefined);
      const needSeq = !seqInfo?.appLocalState;
      const digest = vaaDigest(v.body);
      const lsa = a.account.logicsig(ALGO_VERIFY);
      const accounts = [seqLsig.addr.toString(), gs.addr.toString()];
      const MAXS = 6;
      const nTx = Math.ceil(v.signatures.length / MAXS);
      const g = a.newGroup().addAppCallMethodCall(this.opUp(f));
      if (needSeq) {
        g.addPayment({
          sender: f,
          receiver: seqLsig.addr,
          amount: microAlgo(SEQ_SEED),
          staticFee: microAlgo(4000),
        });
        g.addAppCall({
          sender: seqLsig.addr,
          appId: core,
          onComplete: algosdk.OnApplicationComplete.OptInOC,
          rekeyTo: algosdk.getApplicationAddress(core),
          staticFee: microAlgo(0),
          signer: seqLsig.signer,
        });
      }
      for (let n = 0; n < nTx; n++) {
        const ss = v.signatures.slice(n * MAXS, (n + 1) * MAXS);
        const keySet = cat(
          ...ss.map((s) => keys.slice(s[0] * 20 + 1, (s[0] + 1) * 20 + 1)),
        );
        g.addAppCall({
          sender: lsa.addr,
          appId: core,
          onComplete: algosdk.OnApplicationComplete.NoOpOC,
          args: [
            new TextEncoder().encode('verifySigs'),
            cat(...ss),
            keySet,
            digest,
          ],
          accountReferences: accounts,
          staticFee: microAlgo(0),
          signer: lsa.signer,
        });
      }
      const verify = await a.createTransaction.appCall({
        sender: f,
        appId: core,
        onComplete: algosdk.OnApplicationComplete.NoOpOC,
        args: [new TextEncoder().encode('verifyVAA'), p.vaa],
        accountReferences: accounts,
        staticFee: microAlgo(BigInt(3000 * (2 + nTx))),
      });
      g.addAppCallMethodCall({
        sender: f,
        appId: wt,
        method: M.receive,
        args: [verify],
        staticFee: microAlgo(8000),
        appReferences: [TRANSCEIVER_MANAGER_APP_ID, mgr],
      });
      const r1 = await g.send({
        populateAppCallResources: true,
        maxRoundsToWaitForConfirmation: 8,
      });
      receiveTxId = r1.txIds[r1.txIds.length - 1];
    }
    const msg = [
      t.messageId,
      t.messageSender,
      v.emitterChain,
      t.sourceManager,
      t.destManager,
      t.nttPayload,
    ];
    const r2 = await a
      .newGroup()
      .addAppCallMethodCall(this.opUp(f))
      .addAppCallMethodCall({
        sender: f,
        appId: mgr,
        method: M.execute,
        args: [msg],
        staticFee: microAlgo(8000),
        appReferences: [TRANSCEIVER_MANAGER_APP_ID, tok],
        assetReferences: [asa],
        accountReferences: [recipient],
      })
      .send({
        populateAppCallResources: true,
        maxRoundsToWaitForConfirmation: 8,
      });
    return {
      receiveTxId,
      executeTxId: r2.txIds[r2.txIds.length - 1],
      recipient,
    };
  }
}
