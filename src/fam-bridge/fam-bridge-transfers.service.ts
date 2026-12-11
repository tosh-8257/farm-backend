import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import algosdk from 'algosdk';
import { PrismaService } from '../database/prisma.service';
import {
  AlgorandWalletClient,
  isDefinitiveRejection,
} from '../chain-wallet/algorand-wallet.client';
import { walletSigner } from '../chain-wallet/key-vault';
import { FamWalletService } from '../fam/fam-wallet.service';
import {
  ALGORAND_WORMHOLE_CHAIN_ID,
  FamPeerChain,
  evmToUniversal,
  famBridgeDailyMax,
  famBridgeConfig,
  famToBaseUnits,
  wormholeScanUrl,
} from './fam-bridge.config';
import { AlgorandNtt } from './algorand-ntt';
import { EvmNtt, evmRelayerConfigured } from './evm-ntt';
import {
  fetchSignedVaa,
  fromHex,
  nttMessageDigest,
  parseTransceiverMessage,
  parseVaa,
  toHex,
} from './wormhole';

type Row = Awaited<
  ReturnType<PrismaService['fam_bridge_transfers']['findFirstOrThrow']>
>;

/**
 * In-app FAM bridging + automatic Wormhole relayer.
 *  out: user's FΛЯM custodial Algorand wallet → any live EVM chain (lock).
 *  in : EVM wallet → Algorand, registered by tx hash and redeemed by the relayer.
 * Rows are saved before broadcast; the relayer (every 60s) fetches signed VAAs
 * from WormholeScan and redeems on the destination chain.
 */
@Injectable()
export class FamBridgeTransfersService {
  private readonly log = new Logger(FamBridgeTransfersService.name);
  private busy = false;
  algo = new AlgorandNtt();
  evm = new EvmNtt();

  constructor(
    private readonly prisma: PrismaService,
    private readonly chain: AlgorandWalletClient,
    private readonly famWallet: FamWalletService,
  ) {}

  private cfg() {
    const c = famBridgeConfig(process.env);
    if (!c.enabled)
      throw new ServiceUnavailableException('FAM bridge is not available yet.');
    return c;
  }
  private peer(key: string): FamPeerChain {
    const p = this.cfg().peers.find((x) => x.key === key);
    if (!p) throw new BadRequestException('Unsupported chain.');
    return p;
  }

  // ── OUT: custodial Algorand → EVM ───────────────────────────────────────
  async send(
    userId: string,
    dto: { to: string; amount: number; recipient: string },
    idem?: string,
  ) {
    const c = this.cfg();
    const p = this.peer(dto.to);
    const recipient = dto.recipient.trim();
    let recipient32: string;
    try {
      recipient32 = evmToUniversal(recipient);
    } catch {
      throw new BadRequestException('Enter a valid 0x address.');
    }
    if (/^0x0{40}$/i.test(recipient))
      throw new BadRequestException('Enter a valid 0x address.');
    if (dto.amount < c.limits.minFam || dto.amount > c.limits.maxFamPerTransfer)
      throw new BadRequestException(
        `Amount must be between ${c.limits.minFam} and ${c.limits.maxFamPerTransfer} FAM.`,
      );
    let amount: bigint;
    try {
      amount = famToBaseUnits(dto.amount);
    } catch {
      throw new BadRequestException('Amount can have at most 6 decimals.');
    }
    const key = idem?.trim().slice(0, 64) || null;
    if (key) {
      const prev = await this.prisma.fam_bridge_transfers.findFirst({
        where: { user_id: userId, idempotency_key: key },
      });
      if (prev) return { data: this.view(prev) };
    }
    const w = await this.prisma.user_chain_wallets.findUnique({
      where: { user_id: userId },
    });
    if (!w || w.status !== 'ready')
      throw new BadRequestException('Your FΛЯM wallet is not ready yet.');
    const since = new Date(Date.now() - 24 * 3600_000);
    const used = await this.prisma.fam_bridge_transfers.aggregate({
      where: {
        user_id: userId,
        direction: 'out',
        created_at: { gte: since },
        status: { not: 'failed' },
      },
      _sum: { amount_base_units: true },
    });
    const dayMax = famToBaseUnits(famBridgeDailyMax());
    if ((used._sum.amount_base_units ?? 0n) + amount > dayMax)
      throw new BadRequestException(
        `Daily bridge limit is ${famBridgeDailyMax()} FAM.`,
      );
    const bal = await this.chain
      .assetBalance(w.address, c.asaId)
      .catch(() => 0n);
    if (bal < amount)
      throw new BadRequestException('Not enough FAM in your FΛЯM wallet.');

    let row = await this.prisma.fam_bridge_transfers.create({
      data: {
        user_id: userId,
        direction: 'out',
        source_chain: 'ALGORAND',
        dest_chain: p.key,
        amount_base_units: amount,
        sender: w.address,
        recipient,
        status: 'pending',
        idempotency_key: key,
      },
    });
    const user = walletSigner(w);
    const funder = this.chain.funder();
    let prep: Awaited<ReturnType<AlgorandNtt['prepareTransferOut']>>;
    try {
      prep = await this.algo.prepareTransferOut({
        user,
        funder,
        amount,
        toChain: p.wormholeChainId,
        recipient32: fromHex(recipient32),
      });
    } catch (e) {
      await this.fail(row.id, e);
      this.log.warn(`FAM bridge out prepare failed: ${this.msg(e)}`);
      throw new ServiceUnavailableException(
        'Could not start the bridge right now.',
      );
    } finally {
      user.wipe();
      funder.wipe();
    }
    row = await this.prisma.fam_bridge_transfers.update({
      where: { id: row.id },
      data: { source_tx_id: prep.txId },
    });
    try {
      await prep.send();
    } catch (e) {
      if (isDefinitiveRejection(e)) {
        await this.fail(row.id, 'rejected_by_network');
        throw new ServiceUnavailableException(
          'The network rejected the bridge transfer.',
        );
      }
    }
    const seq = await this.algo.confirmedSequence(prep.txId);
    if (seq !== null)
      row = await this.prisma.fam_bridge_transfers.update({
        where: { id: row.id },
        data: { wormhole_sequence: seq, status: 'awaiting_vaa' },
      });
    return { data: this.view(row) };
  }

  // ── IN: register an EVM → Algorand transfer for auto-redeem ─────────────
  async register(userId: string, dto: { chain: string; tx_hash: string }) {
    const p = this.peer(dto.chain);
    const hash = dto.tx_hash.trim().toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(hash))
      throw new BadRequestException('Enter a valid transaction hash.');
    const prev = await this.prisma.fam_bridge_transfers.findUnique({
      where: { source_tx_id: hash },
    });
    if (prev) return { data: this.view(prev) };
    let src: Awaited<ReturnType<EvmNtt['readSourceTransfer']>>;
    try {
      src = await this.evm.readSourceTransfer(p, hash);
    } catch (e) {
      throw new BadRequestException(this.msg(e));
    }
    if (!src)
      throw new BadRequestException(
        'Transaction not found yet. Try again in a minute.',
      );
    const t = src.transfer;
    const c = this.cfg();
    if (t.toChain === ALGORAND_WORMHOLE_CHAIN_ID) {
      if (BigInt('0x' + toHex(t.destManager)) !== c.algorand.nttManagerAppId)
        throw new BadRequestException(
          'That transfer is not for FAM on Algorand.',
        );
    }
    const destPeer = c.peers.find((x) => x.wormholeChainId === t.toChain);
    if (t.toChain !== ALGORAND_WORMHOLE_CHAIN_ID && !destPeer)
      throw new BadRequestException('Unsupported destination chain.');
    const recipient =
      t.toChain === ALGORAND_WORMHOLE_CHAIN_ID
        ? algosdk.encodeAddress(t.recipient)
        : '0x' + toHex(t.recipient.slice(12));
    const amount = t.amount * 10n ** BigInt(Math.max(0, 6 - t.decimals));
    const row = await this.prisma.fam_bridge_transfers.create({
      data: {
        user_id: userId,
        direction: t.toChain === ALGORAND_WORMHOLE_CHAIN_ID ? 'in' : 'evm',
        source_chain: p.key,
        dest_chain: destPeer?.key ?? 'ALGORAND',
        amount_base_units: amount,
        sender: src.from,
        recipient,
        source_tx_id: hash,
        wormhole_sequence: src.sequence,
        status: 'awaiting_vaa',
      },
    });
    return { data: this.view(row) };
  }

  /** Calldata for the user's own EVM wallet (approve + transfer). */
  async walletCalls(dto: {
    from: string;
    to: string;
    amount: number;
    recipient: string;
  }) {
    const c = this.cfg();
    const src = this.peer(dto.from);
    let toChain: number;
    let recipient32: string;
    if (dto.to === 'ALGORAND') {
      if (!AlgorandWalletClient.isValidAddress(dto.recipient))
        throw new BadRequestException('Enter a valid Algorand address.');
      toChain = ALGORAND_WORMHOLE_CHAIN_ID;
      recipient32 =
        '0x' + toHex(algosdk.decodeAddress(dto.recipient).publicKey);
    } else {
      const d = this.peer(dto.to);
      if (d.key === src.key)
        throw new BadRequestException('Pick two different chains.');
      toChain = d.wormholeChainId;
      recipient32 = evmToUniversal(dto.recipient);
    }
    if (dto.amount < c.limits.minFam || dto.amount > c.limits.maxFamPerTransfer)
      throw new BadRequestException(
        `Amount must be between ${c.limits.minFam} and ${c.limits.maxFamPerTransfer} FAM.`,
      );
    const amount = famToBaseUnits(dto.amount) * 10n ** 12n; // EVM FAM has 18 decimals
    return {
      data: await this.evm.walletCalls(src, amount, toChain, recipient32),
    };
  }

  async list(userId: string) {
    const rows = await this.prisma.fam_bridge_transfers.findMany({
      where: { user_id: userId },
      orderBy: { created_at: 'desc' },
      take: 50,
    });
    return { data: rows.map((r) => this.view(r)) };
  }

  async claim(userId: string, id: string) {
    const r = await this.prisma.fam_bridge_transfers.findFirst({
      where: { id, user_id: userId },
    });
    if (!r) throw new NotFoundException('Transfer not found.');
    if (!r.vaa_hex || r.dest_chain === 'ALGORAND' || r.status === 'completed')
      throw new BadRequestException('Nothing to claim yet.');
    return {
      data: this.evm.claimCall(this.peer(r.dest_chain), fromHex(r.vaa_hex)),
    };
  }

  // ── Relayer ───────────────────────────────────────────────────────────────
  @Interval('fam-bridge-relayer', 60_000)
  async tick(): Promise<number> {
    if (this.busy || !famBridgeConfig(process.env).enabled) return 0;
    this.busy = true;
    let n = 0;
    try {
      const rows = await this.prisma.fam_bridge_transfers.findMany({
        where: {
          status: { in: ['pending', 'awaiting_vaa', 'redeeming'] },
          attempts: { lt: 30 },
        },
        orderBy: { updated_at: 'asc' },
        take: 20,
      });
      for (const r of rows) {
        try {
          if (await this.step(r)) n++;
        } catch (e) {
          await this.prisma.fam_bridge_transfers.update({
            where: { id: r.id },
            data: {
              attempts: { increment: 1 },
              error: this.msg(e).slice(0, 300),
            },
          });
          this.log.warn(
            `FAM bridge relayer step failed (${r.id}): ${this.msg(e)}`,
          );
        }
      }
    } finally {
      this.busy = false;
    }
    return n;
  }

  private async step(r: Row): Promise<boolean> {
    const c = famBridgeConfig(process.env);
    if (r.status === 'pending') {
      if (r.direction !== 'out' || !r.source_tx_id) {
        if (Date.now() - r.created_at.getTime() > 15 * 60_000)
          await this.fail(r.id, 'never_sent');
        return false;
      }
      const seq = await this.algo
        .indexedSequence(r.source_tx_id)
        .catch(() => null);
      if (seq !== null) {
        await this.prisma.fam_bridge_transfers.update({
          where: { id: r.id },
          data: { wormhole_sequence: seq, status: 'awaiting_vaa' },
        });
        return true;
      }
      if (Date.now() - r.created_at.getTime() > 15 * 60_000)
        await this.fail(r.id, 'expired_unconfirmed');
      return false;
    }
    if (r.status === 'awaiting_vaa') {
      if (r.wormhole_sequence === null) return false;
      const srcChain =
        r.source_chain === 'ALGORAND'
          ? ALGORAND_WORMHOLE_CHAIN_ID
          : this.peer(r.source_chain).wormholeChainId;
      const emitter =
        r.source_chain === 'ALGORAND'
          ? this.algo.emitterHex()
          : this.peer(r.source_chain).transceiverAddress;
      const vaa = await fetchSignedVaa(srcChain, emitter, r.wormhole_sequence);
      if (!vaa) return false;
      await this.prisma.fam_bridge_transfers.update({
        where: { id: r.id },
        data: { vaa_hex: toHex(vaa), status: 'redeeming', error: null },
      });
      r = { ...r, vaa_hex: toHex(vaa), status: 'redeeming' };
    }
    if (r.status !== 'redeeming' || !r.vaa_hex) return false;
    const vaa = fromHex(r.vaa_hex);
    const v = parseVaa(vaa);
    const t = parseTransceiverMessage(v.payload);
    if (r.dest_chain === 'ALGORAND') {
      await this.ensureRecipientOptIn(r.recipient, c.asaId);
      const funder = this.chain.funder();
      try {
        const out = await this.algo.redeem({
          vaa,
          funder,
          received: !!r.receive_tx_id,
        });
        await this.prisma.fam_bridge_transfers.update({
          where: { id: r.id },
          data: {
            receive_tx_id: out.receiveTxId ?? r.receive_tx_id,
            dest_tx_id: out.executeTxId,
            status: 'completed',
            error: null,
          },
        });
      } finally {
        funder.wipe();
      }
      return true;
    }
    const dest = this.peer(r.dest_chain);
    if (
      await this.evm.isExecuted(
        dest,
        nttMessageDigest(v.emitterChain, t.managerMessage),
      )
    ) {
      await this.prisma.fam_bridge_transfers.update({
        where: { id: r.id },
        data: { status: 'completed', error: null },
      });
      return true;
    }
    if (!evmRelayerConfigured()) return false; // user can claim from the app
    const hash = await this.evm.relay(dest, vaa);
    await this.prisma.fam_bridge_transfers.update({
      where: { id: r.id },
      data: { dest_tx_id: hash, status: 'completed', error: null },
    });
    return true;
  }

  /** Auto opt-in when the Algorand recipient is a FΛЯM custodial wallet. */
  private async ensureRecipientOptIn(address: string, asa: bigint) {
    const s = await this.chain.optInStatus(address, asa);
    if (s === 'opted_in') return;
    const w = await this.prisma.user_chain_wallets.findFirst({
      where: { address },
      select: { user_id: true },
    });
    if (!w) throw new Error('recipient has not opted in to FAM');
    await this.famWallet.optIn(w.user_id);
  }

  private async fail(id: string, e: unknown) {
    await this.prisma.fam_bridge_transfers.updateMany({
      where: { id, status: { in: ['pending', 'awaiting_vaa', 'redeeming'] } },
      data: { status: 'failed', error: this.msg(e).slice(0, 300) },
    });
  }
  private msg(e: unknown) {
    return typeof e === 'string'
      ? e
      : e instanceof Error
        ? e.message
        : 'failed';
  }

  view(r: Row) {
    const net = famBridgeConfig(process.env).network;
    const peers = famBridgeConfig(process.env).peers;
    const explorer = (chain: string, tx: string | null) => {
      if (!tx) return null;
      if (chain === 'ALGORAND') return `https://allo.info/tx/${tx}`;
      const p = peers.find((x) => x.key === chain);
      return p ? p.explorerTx + tx : null;
    };
    const steps = ['sent', 'finality', 'redeeming', 'completed'];
    const stepIdx =
      { pending: 0, awaiting_vaa: 1, redeeming: 2, completed: 3, failed: -1 }[
        r.status
      ] ?? 0;
    const claimable =
      r.status === 'redeeming' &&
      r.dest_chain !== 'ALGORAND' &&
      !!r.vaa_hex &&
      !evmRelayerConfigured();
    return {
      id: r.id,
      direction: r.direction,
      from: r.source_chain,
      to: r.dest_chain,
      amount: Number(r.amount_base_units) / 1e6,
      sender: r.sender,
      recipient: r.recipient,
      status: r.status,
      step: stepIdx,
      steps,
      error: r.status === 'failed' ? r.error : null,
      source_tx_id: r.source_tx_id,
      dest_tx_id: r.dest_tx_id,
      source_explorer: explorer(r.source_chain, r.source_tx_id),
      dest_explorer: explorer(r.dest_chain, r.dest_tx_id),
      wormholescan: r.source_tx_id
        ? wormholeScanUrl(r.source_tx_id, net)
        : null,
      claimable,
      created_at: r.created_at,
      updated_at: r.updated_at,
    };
  }
}
