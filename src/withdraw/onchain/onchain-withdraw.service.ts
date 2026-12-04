import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { createHash, randomUUID } from 'crypto';
import { PrismaService } from '../../database/prisma.service';
import { WithdrawService } from '../withdraw.service';
import {
  AlgorandWalletClient,
  isDefinitiveRejection,
  OptInStatus,
} from '../../chain-wallet/algorand-wallet.client';
import { RateService } from '../../chain-wallet/rate.service';
import { chainConfig } from '../../chain-wallet/chain-config';
import { AuthService } from '../../auth/auth.service';
import { SecurityService } from '../../security/security.service';
import { authorizeSpend, SpendAuth } from '../../security/authorize-spend';
import { FeesService } from '../../fees/fees.service';
import { feeFor } from '../../fees/fee-defaults';
import { CurrencyConversionService } from '../../currency/currency-conversion.service';
import { CacheService } from '../../common/cache/cache.service';
import { WebsocketGateway } from '../../websocket/websocket.gateway';
import {
  businessWalletEnabled,
  internalMove,
} from '../../business-ops/business-wallet';
import {
  ALGO_ACCOUNT_MIN_MICRO,
  assetUnitsFor,
  explorerTxUrl,
  hasAtMostDecimals,
  OnchainAsset,
  OnchainAssetInfo,
  onchainWithdrawConfig,
  unitsToAmount,
} from './onchain-withdraw.config';

export const ONCHAIN_IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_\-:.]{8,160}$/;
const IN_FLIGHT = ['queued', 'sending', 'submitted'];
const STALE_SENDING_MS = 5 * 60_000;
const backoff = (attempts: number) =>
  new Date(Date.now() + Math.min(30_000 * 2 ** attempts, 15 * 60_000));
const errMsg = (e: unknown) =>
  (e instanceof Error ? e.message : String(e)).slice(0, 300);

export type SourceRole = 'reserve' | 'hot' | 'funder';

export interface OnchainWithdrawInput extends SpendAuth {
  asset: string;
  amount: number;
  address: string;
  idempotency_key?: string;
}

export interface OnchainCallerContext {
  /** Trusted server code that authorised the request another way (business API key / member PIN already checked). */
  preAuthorized?: string;
  businessId?: string;
  businessWalletId?: string;
  actorUserId?: string;
}

export interface OnchainQuote {
  asset: OnchainAsset;
  asset_id: string;
  decimals: number;
  network: string;
  amount_farm: number;
  fee_farm: number;
  fee_percent_note: string;
  settlement_farm: number;
  settlement_kes: number;
  rate_kes: number;
  rate_source: string;
  asset_units: string;
  asset_amount: string;
  address: string | null;
  address_valid: boolean | null;
  opt_in: OptInStatus | 'not_required' | null;
  warnings: string[];
  network_fee: string;
}

/**
 * On-chain withdrawals: ALGO, FARM or USDC on Algorand to an external
 * address. Replaces NOWPayments crypto payouts.
 *
 * Money rules (same as app withdrawals):
 *  - PIN or trusted-device biometric (or a trusted server pre-authorisation).
 *  - The FARM amount is HELD (locked_balance) on create, in one DB transaction
 *    with the idempotency claim and the limit checks.
 *  - txId + lastValid are stored BEFORE broadcast. A retry asks the chain
 *    first and never signs a second payout while the first could still land.
 *  - Success (chain-confirmed) debits the hold and credits the fee; a payout
 *    that was never broadcast, was rejected by the node, or expired
 *    unconfirmed releases the hold (refund). Nothing else can settle or
 *    refund an ONCHAIN withdrawal (WithdrawService guards).
 * Sources: FARM from the FARM reserve (network fee pooled by the funder);
 * ALGO/USDC from ONCHAIN_WITHDRAW_HOT_* when set, else from the funder above a
 * protected ALGO floor. Gated by ONCHAIN_WITHDRAWALS_ENABLED (default off).
 */
@Injectable()
export class OnchainWithdrawService {
  private readonly log = new Logger(OnchainWithdrawService.name);
  private busy = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly withdraw: WithdrawService,
    private readonly chain: AlgorandWalletClient,
    private readonly rates: RateService,
    private readonly currency: CurrencyConversionService,
    private readonly auth: AuthService,
    private readonly cache: CacheService,
    private readonly websocket: WebsocketGateway,
    @Optional() private readonly security?: SecurityService,
    @Optional() private readonly fees?: FeesService,
  ) {}

  // ------------------------------------------------------------------ options

  options() {
    const c = onchainWithdrawConfig();
    return {
      data: {
        enabled: c.enabled,
        network: c.network,
        assets: c.assets.map((a) => ({
          asset: a.asset,
          asset_id: a.assetId.toString(),
          decimals: a.decimals,
          needs_opt_in: a.assetId !== 0n,
        })),
        limits: {
          min_farm: c.limits.minFarm,
          max_farm: c.limits.maxFarm,
          daily_max_farm: c.limits.userDailyMaxFarm,
        },
        fee_key: 'withdrawal',
        explorer_tx_base: explorerTxUrl(c.network, ''),
        message: c.enabled
          ? null
          : 'On-chain withdrawals are not switched on yet.',
      },
    };
  }

  // -------------------------------------------------------------- validation

  private assetInfo(asset: string): OnchainAssetInfo {
    const code = String(asset ?? '')
      .trim()
      .toUpperCase();
    const info = onchainWithdrawConfig().assets.find((a) => a.asset === code);
    if (!info)
      throw new BadRequestException(
        'Choose ALGO, FARM or USDC (Algorand) to withdraw',
      );
    return info;
  }

  static normalizeAddress(address: string): string {
    return String(address ?? '')
      .trim()
      .toUpperCase();
  }

  /** Checksum-valid Algorand address or a clear 400. */
  static assertAddress(address: string): string {
    const a = OnchainWithdrawService.normalizeAddress(address);
    if (!AlgorandWalletClient.isValidAddress(a))
      throw new BadRequestException(
        'That is not a valid Algorand address. Check it and try again.',
      );
    return a;
  }

  private assertAmount(amount: number) {
    const { limits } = onchainWithdrawConfig();
    const n = Number(amount);
    if (!Number.isFinite(n) || n <= 0)
      throw new BadRequestException('Enter a valid amount');
    if (!hasAtMostDecimals(n, 2))
      throw new BadRequestException('Use at most 2 decimal places');
    if (limits.minFarm > 0 && n < limits.minFarm)
      throw new BadRequestException(
        `Minimum on-chain withdrawal is ${limits.minFarm.toLocaleString()} FARM`,
      );
    if (limits.maxFarm > 0 && n > limits.maxFarm)
      throw new BadRequestException(
        `Maximum on-chain withdrawal is ${limits.maxFarm.toLocaleString()} FARM`,
      );
    return n;
  }

  /** FARM custodial, reserve, funder and hot-wallet addresses are refused. */
  private async assertExternal(address: string) {
    const internal = new Set(
      [
        process.env.FARM_RESERVE_ADDRESS,
        process.env.ONCHAIN_WITHDRAW_HOT_ADDRESS,
      ].filter(Boolean) as string[],
    );
    try {
      internal.add(this.chain.funderAddress());
    } catch {
      /* funder not configured: chain config already disables the feature */
    }
    const db = this.prisma as any;
    const hit =
      internal.has(address) ||
      !!(await db.user_chain_wallets?.findUnique({ where: { address } })) ||
      !!(await db.business_chain_wallets?.findUnique({ where: { address } })) ||
      !!(await db.project_escrows?.findFirst?.({ where: { address } }));
    if (hit)
      throw new BadRequestException(
        'That address belongs to a FARM account. Use Send to move FARM between FARM users.',
      );
  }

  /** KSh per 1 asset for a payout (platform sells: mid + spread). */
  private async payoutRate(
    asset: OnchainAsset,
  ): Promise<{ rate: number; source: string }> {
    if (asset === 'FARM') return { rate: 1, source: 'farm:1' };
    const r =
      asset === 'ALGO'
        ? await this.rates.algoKes()
        : await this.rates.usdcKes();
    if (!r)
      throw new ServiceUnavailableException(
        `A live ${asset} rate is not available right now. Try again shortly.`,
      );
    const spread = Math.max(0, Number(r.spread_bps ?? 0)) / 10_000;
    const mid = Number(r.mid ?? 0);
    const rate = mid > 0 ? Math.ceil(mid * (1 + spread) * 1e6) / 1e6 : r.rate;
    return { rate, source: r.source };
  }

  private async farmKesRate(): Promise<number> {
    const r = await this.currency.getCurrentRate();
    const v = Number(r?.farm_kes_rate ?? 1);
    if (!Number.isFinite(v) || v <= 0)
      throw new ServiceUnavailableException('FARM/KSh rate unavailable');
    return v;
  }

  // ------------------------------------------------------------ hot wallets

  /** Which platform wallet pays out this asset. */
  sourceFor(asset: OnchainAsset): { role: SourceRole; address: string } {
    if (asset === 'FARM') {
      const address = process.env.FARM_RESERVE_ADDRESS ?? '';
      if (!address)
        throw new ServiceUnavailableException('FARM reserve not configured');
      return { role: 'reserve', address };
    }
    const hot = process.env.ONCHAIN_WITHDRAW_HOT_ADDRESS?.trim();
    if (process.env.ONCHAIN_WITHDRAW_HOT_MNEMONIC?.trim() && hot)
      return { role: 'hot', address: hot };
    return { role: 'funder', address: this.chain.funderAddress() };
  }

  /** Units of `asset` the source can still pay, after in-flight payouts. */
  async sourceSpendable(
    info: OnchainAssetInfo,
    src: { role: SourceRole; address: string },
    excludeReference?: string,
  ): Promise<bigint> {
    const c = onchainWithdrawConfig();
    const committedAgg = await this.prisma.onchain_withdrawals.aggregate({
      where: {
        status: { in: IN_FLIGHT },
        asset: info.asset,
        from_address: src.address,
        ...(excludeReference ? { reference: { not: excludeReference } } : {}),
      },
      _sum: { asset_units: true },
    });
    const committed = BigInt(committedAgg?._sum?.asset_units ?? 0);
    const feeMargin = 10_000n; // up to 10 Falcon-priced txns of headroom
    if (info.assetId === 0n) {
      const a = await this.chain.algoInfo(src.address);
      const floor = src.role === 'funder' ? c.funderFloorMicro : 0n;
      const free = a.amount - a.minBalance - feeMargin - floor - committed;
      return free > 0n ? free : 0n;
    }
    if (src.role !== 'reserve') {
      const a = await this.chain.algoInfo(src.address);
      const floor = src.role === 'funder' ? c.funderFloorMicro : 0n;
      if (a.amount - a.minBalance - floor < feeMargin) return 0n;
    }
    const bal = await this.chain.assetBalance(src.address, info.assetId);
    const free = bal - committed;
    return free > 0n ? free : 0n;
  }

  // ------------------------------------------------------------------- quote

  async quote(input: {
    asset: string;
    amount: number;
    address?: string;
  }): Promise<{ data: OnchainQuote }> {
    const c = onchainWithdrawConfig();
    if (!c.enabled)
      throw new ServiceUnavailableException(
        'On-chain withdrawals are not switched on yet.',
      );
    const info = this.assetInfo(input.asset);
    const amount = this.assertAmount(input.amount);
    const q = await this.buildQuote(info, amount);
    const warnings: string[] = [];
    let address: string | null = null;
    let valid: boolean | null = null;
    let optIn: OnchainQuote['opt_in'] = null;
    if (input.address) {
      address = OnchainWithdrawService.normalizeAddress(input.address);
      valid = AlgorandWalletClient.isValidAddress(address);
      if (!valid) warnings.push('That is not a valid Algorand address.');
      else if (info.assetId === 0n) {
        optIn = 'not_required';
        const r = await this.chain.algoInfo(address).catch(() => null);
        if (r && r.amount === 0n && q.units < ALGO_ACCOUNT_MIN_MICRO)
          warnings.push(
            'This address is empty. Send at least 0.1 ALGO to activate it.',
          );
      } else {
        optIn = await this.chain.optInStatus(address, info.assetId);
        if (optIn === 'not_opted_in') warnings.push(this.optInMessage(info));
        if (optIn === 'unknown')
          warnings.push('Could not check the opt-in right now.');
      }
    }
    if (info.assetId !== 0n && !input.address)
      warnings.push(
        `The receiving wallet must have opted in to ${info.asset} (ASA ${info.assetId.toString()}).`,
      );
    return {
      data: {
        asset: info.asset,
        asset_id: info.assetId.toString(),
        decimals: info.decimals,
        network: c.network,
        amount_farm: amount,
        fee_farm: q.fee,
        fee_percent_note: 'Withdrawal fee from the fee schedule',
        settlement_farm: q.settlement,
        settlement_kes: q.settlementKes,
        rate_kes: q.rate.rate,
        rate_source: q.rate.source,
        asset_units: q.units.toString(),
        asset_amount: unitsToAmount(q.units, info.decimals),
        address,
        address_valid: valid,
        opt_in: optIn,
        warnings,
        network_fee: 'Paid by FARM',
      },
    };
  }

  private optInMessage(info: OnchainAssetInfo) {
    return `This address has not opted in to ${info.asset} (ASA ${info.assetId.toString()}). Add ${info.asset} in your Algorand wallet first, then try again.`;
  }

  private async buildQuote(info: OnchainAssetInfo, amount: number) {
    const fee = await feeFor(this.fees, 'withdrawal', amount, 2);
    const settlement = Number((amount - fee).toFixed(2));
    if (!(settlement > 0))
      throw new BadRequestException('Amount is too small after the fee');
    const farmKes = await this.farmKesRate();
    const settlementKes = Number((settlement * farmKes).toFixed(8));
    const rate = await this.payoutRate(info.asset);
    const units =
      info.asset === 'FARM'
        ? BigInt(Math.floor(settlement * 10 ** info.decimals + 1e-9))
        : assetUnitsFor(settlementKes, rate.rate, info.decimals);
    if (units <= 0n)
      throw new BadRequestException('Amount is too small to send on chain');
    return { fee, settlement, settlementKes, rate, units };
  }

  // ------------------------------------------------------------------ create

  static requestHash(p: Record<string, unknown>) {
    const keys = Object.keys(p).sort();
    return createHash('sha256')
      .update(JSON.stringify(keys.map((k) => [k, p[k]])))
      .digest('hex');
  }

  async create(
    userId: string,
    dto: OnchainWithdrawInput,
    ctx: OnchainCallerContext = {},
  ) {
    const c = onchainWithdrawConfig();
    if (!c.enabled)
      throw new ServiceUnavailableException(
        'On-chain withdrawals are not switched on yet.',
      );
    const key = dto.idempotency_key?.trim();
    if (!key || !ONCHAIN_IDEMPOTENCY_KEY_RE.test(key))
      throw new BadRequestException(
        'An idempotency key (8-160 letters, digits, - _ : .) is required',
      );

    // 1. Who is asking: PIN or trusted-device biometric, unless pre-authorised.
    if (ctx.preAuthorized) {
      this.log.log(
        `On-chain withdrawal pre-authorised by ${ctx.preAuthorized}`,
      );
    } else {
      await authorizeSpend(this.auth, this.security, userId, dto);
    }

    // 2. What: asset, amount, address.
    const info = this.assetInfo(dto.asset);
    const amount = this.assertAmount(dto.amount);
    const to = OnchainWithdrawService.assertAddress(dto.address);
    const requestHash = OnchainWithdrawService.requestHash({
      asset: info.asset,
      amount,
      to,
      business: ctx.businessId ?? null,
    });

    // 3. Idempotent replay before any chain or balance work.
    const prior = await this.prisma.onchain_withdrawals.findUnique({
      where: {
        user_id_idempotency_key: { user_id: userId, idempotency_key: key },
      },
    });
    if (prior) return this.replay(prior, requestHash);

    await this.assertExternal(to);
    if (info.assetId !== 0n) {
      const st = await this.chain.optInStatus(to, info.assetId);
      if (st === 'not_opted_in')
        throw new BadRequestException(this.optInMessage(info));
      if (st === 'unknown')
        throw new ServiceUnavailableException(
          'Could not check the address opt-in right now. Try again shortly.',
        );
    }
    const q = await this.buildQuote(info, amount);
    if (info.assetId === 0n) {
      const r = await this.chain.algoInfo(to).catch(() => null);
      if (r && r.amount === 0n && q.units < ALGO_ACCOUNT_MIN_MICRO)
        throw new BadRequestException(
          'This address is empty. Send at least 0.1 ALGO to activate it.',
        );
    }

    // 4. Platform liquidity: refuse before holding if the hot wallet is short.
    const src = this.sourceFor(info.asset);
    const spendable = await this.sourceSpendable(info, src);
    if (spendable < q.units) {
      this.log.warn(
        `On-chain ${info.asset} withdrawals paused: ${src.role} wallet low on liquidity`,
      );
      throw new ServiceUnavailableException(
        `${info.asset} withdrawals are temporarily unavailable. Try another asset or try later.`,
      );
    }

    const wallet = await this.prisma.wallets.findFirst({
      where: { user_id: userId, is_active: true, wallet_type: 'user' },
    });
    if (!wallet) throw new BadRequestException('Active wallet not found');

    // 5. Hold + idempotency claim + limits + rows, all in one DB transaction.
    const reference = randomUUID();
    const meta = {
      provider: 'algorand_onchain',
      method: 'ONCHAIN',
      user_id: userId,
      reference,
      asset: info.asset,
      asset_id: info.assetId.toString(),
      to_address: to,
      asset_units: q.units.toString(),
      asset_amount: unitsToAmount(q.units, info.decimals),
      rate_kes: q.rate.rate,
      rate_source: q.rate.source,
      source_role: src.role,
      onchain_status: 'queued',
      ...(ctx.businessId
        ? { business_id: ctx.businessId, business_payout: true }
        : {}),
    };
    let created: any;
    try {
      created = await this.prisma.$transaction(async (tx: any) => {
        // Serialises the platform-wide daily cap across users.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('onchain_withdrawals'))`;
        await this.withdraw.lockFundsInTx(tx, wallet.id, userId, amount, {
          onchain: true,
        });
        const since = new Date(Date.now() - 86_400_000);
        if (c.limits.userDailyMaxFarm > 0) {
          const mine = await tx.onchain_withdrawals.aggregate({
            where: {
              user_id: userId,
              created_at: { gte: since },
              status: { not: 'failed' },
            },
            _sum: { amount_farm: true },
          });
          if (
            Number(mine?._sum?.amount_farm ?? 0) + amount >
            c.limits.userDailyMaxFarm
          )
            throw new BadRequestException(
              `Daily on-chain withdrawal limit is ${c.limits.userDailyMaxFarm.toLocaleString()} FARM per 24 hours`,
            );
        }
        if (c.limits.platformDailyMaxFarm > 0) {
          const all = await tx.onchain_withdrawals.aggregate({
            where: { created_at: { gte: since }, status: { not: 'failed' } },
            _sum: { amount_farm: true },
          });
          if (
            Number(all?._sum?.amount_farm ?? 0) + amount >
            c.limits.platformDailyMaxFarm
          )
            throw new ServiceUnavailableException(
              "On-chain withdrawals have reached today's limit. Try again tomorrow.",
            );
        }
        const row = await tx.onchain_withdrawals.create({
          data: {
            reference,
            user_id: userId,
            business_id: ctx.businessId ?? null,
            business_wallet_id: ctx.businessWalletId ?? null,
            actor_user_id: ctx.actorUserId ?? null,
            idempotency_key: key,
            request_hash: requestHash,
            network: c.network,
            asset: info.asset,
            asset_id: info.assetId,
            decimals: info.decimals,
            to_address: to,
            amount_farm: amount,
            fee_farm: q.fee,
            settlement_farm: q.settlement,
            rate_kes: q.rate.rate,
            rate_source: q.rate.source,
            asset_units: q.units,
            source_role: src.role,
            from_address: src.address,
            status: 'queued',
          },
        });
        await tx.withdrawal.create({
          data: {
            userId,
            amount,
            fee: q.fee,
            settlement: q.settlement,
            total: amount,
            currency: 'FARM',
            method: 'ONCHAIN',
            cryptoAddress: to,
            cryptoAsset: info.asset,
            network: 'algorand',
            reference,
            status: 'PENDING',
          },
        });
        await tx.transactions.create({
          data: {
            transaction_reference: reference,
            sender_wallet_id: wallet.id,
            transaction_type: 'withdrawal',
            status: 'pending',
            amount,
            fee: q.fee,
            net_amount: q.settlement,
            currency: 'FARM',
            description: `Withdrawal of ${meta.asset_amount} ${info.asset} on Algorand`,
            metadata: meta,
          },
        });
        return row;
      });
    } catch (e: any) {
      if (e?.code === 'P2002') {
        const again = await this.prisma.onchain_withdrawals.findUnique({
          where: {
            user_id_idempotency_key: { user_id: userId, idempotency_key: key },
          },
        });
        if (again) return this.replay(again, requestHash);
      }
      throw e;
    }

    await this.audit(
      ctx.actorUserId ?? userId,
      'withdrawal.onchain_requested',
      reference,
      {
        asset: info.asset,
        amount_farm: amount,
        fee_farm: q.fee,
        asset_units: q.units.toString(),
        to_address: to,
        source_role: src.role,
        business_id: ctx.businessId ?? null,
        pre_authorized: ctx.preAuthorized ?? null,
      },
    );
    await this.invalidate(userId);
    this.websocket.emitBalanceUpdate(
      userId,
      Number(wallet.balance ?? 0) - Number(wallet.locked_balance ?? 0) - amount,
    );
    setImmediate(() => {
      void this.processOne(reference).catch((e) =>
        this.log.warn(`On-chain withdrawal ${reference}: ${errMsg(e)}`),
      );
    });
    return { success: true, ...this.view(created), idempotent_replay: false };
  }

  private replay(row: any, requestHash: string) {
    if (row.request_hash !== requestHash)
      throw new ConflictException(
        'This idempotency key was used with a different withdrawal',
      );
    return { success: true, ...this.view(row), idempotent_replay: true };
  }

  view(row: any) {
    const units = BigInt(row.asset_units ?? 0);
    return {
      reference: row.reference,
      status: String(row.status),
      asset: row.asset,
      asset_id: String(row.asset_id),
      to_address: row.to_address,
      amount_farm: Number(row.amount_farm),
      fee_farm: Number(row.fee_farm),
      settlement_farm: Number(row.settlement_farm),
      asset_amount: unitsToAmount(units, Number(row.decimals)),
      rate_kes: Number(row.rate_kes),
      tx_id: row.tx_id ?? null,
      explorer_url: row.tx_id ? explorerTxUrl(row.network, row.tx_id) : null,
      confirmed_round: row.confirmed_round ? String(row.confirmed_round) : null,
      error: row.status === 'failed' ? (row.last_error ?? null) : null,
      business_id: row.business_id ?? null,
      created_at: row.created_at,
      confirmed_at: row.confirmed_at ?? null,
    };
  }

  async status(userId: string, reference: string) {
    const row = await this.prisma.onchain_withdrawals.findUnique({
      where: { reference },
    });
    if (!row || row.user_id !== userId)
      throw new NotFoundException('Withdrawal not found');
    return { data: this.view(row) };
  }

  async mine(userId: string) {
    const rows = await this.prisma.onchain_withdrawals.findMany({
      where: { user_id: userId },
      orderBy: { created_at: 'desc' },
      take: 50,
    });
    return { data: rows.map((r) => this.view(r)) };
  }

  // ---------------------------------------------------------------- process

  /**
   * Sends one queued payout. Exactly-once: the claim moves queued -> sending;
   * txId/lastValid are saved with status 'submitted' BEFORE broadcast.
   */
  async processOne(reference: string): Promise<string> {
    if (!onchainWithdrawConfig().enabled) return 'disabled';
    const row = await this.prisma.onchain_withdrawals.findUnique({
      where: { reference },
    });
    if (!row || row.status !== 'queued') return 'skipped';
    const claim = await this.prisma.onchain_withdrawals.updateMany({
      where: { reference, status: 'queued', tx_id: null },
      data: { status: 'sending', attempts: { increment: 1 } },
    });
    if (claim.count !== 1) return 'skipped';
    await this.prisma.withdrawal.updateMany({
      where: { reference, status: 'PENDING' },
      data: { status: 'PROCESSING' },
    });

    const info: OnchainAssetInfo = {
      asset: row.asset as OnchainAsset,
      assetId: BigInt(row.asset_id),
      decimals: Number(row.decimals),
    };
    const units = BigInt(row.asset_units);
    try {
      // Re-check the receiver right before sending.
      if (info.assetId !== 0n) {
        const st = await this.chain.optInStatus(row.to_address, info.assetId);
        if (st === 'not_opted_in')
          return this.failAndRefund(row, this.optInMessage(info));
        if (st === 'unknown')
          return this.requeue(row, 'opt-in check unavailable');
      }
      const src = this.sourceFor(info.asset);
      const spendable = await this.sourceSpendable(info, src, reference);
      if (spendable < units) {
        const age = Date.now() - new Date(row.created_at).getTime();
        if (age > onchainWithdrawConfig().liquidityWaitMs)
          return this.failAndRefund(
            row,
            `${info.asset} payout wallet did not have enough liquidity`,
          );
        this.log.warn(
          `On-chain ${info.asset} payout ${reference} waiting: ${src.role} wallet low on liquidity`,
        );
        return this.requeue(row, `${src.role} wallet low on liquidity`);
      }

      const note = `farm:wd:${reference}`;
      let prep;
      if (src.role === 'reserve') {
        prep = await this.chain.prepareReservePayout({
          to: row.to_address,
          assetId: info.assetId,
          amount: units,
          note,
        });
      } else {
        const signer =
          src.role === 'hot' ? this.chain.hotSigner() : this.chain.funder();
        if (!signer) throw new Error('Hot wallet not configured');
        try {
          prep = await this.chain.preparePayout({
            signer,
            to: row.to_address,
            assetId: info.assetId,
            amount: units,
            note,
          });
        } finally {
          signer.wipe();
        }
      }
      // Persist the txId BEFORE broadcast (outbox rule).
      const saved = await this.prisma.onchain_withdrawals.updateMany({
        where: { reference, status: 'sending', tx_id: null },
        data: {
          status: 'submitted',
          tx_id: prep.txId,
          last_valid: prep.lastValid,
          from_address: src.address,
          source_role: src.role,
          submitted_at: new Date(),
          last_error: null,
        },
      });
      if (saved.count !== 1) return 'skipped';
      await this.patchTxMeta(reference, {
        onchain_status: 'submitted',
        onchain_tx_id: prep.txId,
        explorer_url: explorerTxUrl(row.network, prep.txId),
      });
      try {
        await prep.broadcast();
      } catch (e) {
        if (isDefinitiveRejection(e)) {
          // The node refused it; it never entered the pool.
          return this.failAndRefund(
            { ...row, tx_id: null },
            `Network rejected the payout: ${errMsg(e)}`,
            { rejected: true },
          );
        }
        this.log.warn(
          `On-chain payout ${reference} broadcast unclear: ${errMsg(e)}`,
        );
        return 'submitted';
      }
      const round = await this.chain.waitConfirmed(prep.txId, 10);
      if (round) return this.settle(reference, round);
      return 'submitted';
    } catch (e) {
      // Nothing was broadcast (no txId saved for this attempt): retry later.
      const cur = await this.prisma.onchain_withdrawals.findUnique({
        where: { reference },
      });
      if (cur?.status === 'sending' && !cur.tx_id)
        return this.requeue(cur, errMsg(e));
      throw e;
    }
  }

  private async requeue(row: any, why: string) {
    await this.prisma.onchain_withdrawals.updateMany({
      where: { reference: row.reference, status: 'sending', tx_id: null },
      data: {
        status: 'queued',
        last_error: why.slice(0, 300),
        next_attempt_at: backoff(Number(row.attempts ?? 0)),
      },
    });
    return 'queued';
  }

  /** Chain-confirmed: debit the hold, credit the fee, notify. */
  async settle(reference: string, round: bigint | null): Promise<string> {
    const claim = await this.prisma.onchain_withdrawals.updateMany({
      where: { reference, status: 'submitted' },
      data: {
        status: 'confirmed',
        confirmed_round: round ?? undefined,
        confirmed_at: new Date(),
        last_error: null,
      },
    });
    const row = await this.prisma.onchain_withdrawals.findUnique({
      where: { reference },
    });
    if (!row || row.status !== 'confirmed') return 'skipped';
    await this.patchTxMeta(reference, {
      onchain_status: 'confirmed',
      onchain_tx_id: row.tx_id,
      confirmed_round: row.confirmed_round?.toString() ?? null,
    });
    const ok = await this.withdraw.markAsSuccess(reference, {
      onchainConfirmed: true,
    });
    if (claim.count === 1) {
      const tx = await this.prisma.transactions.findUnique({
        where: { transaction_reference: reference },
        select: { id: true },
      });
      if (tx)
        await (this.prisma as any).blockchain_transactions
          ?.create({
            data: {
              transaction_id: tx.id,
              blockchain_name: 'algorand',
              tx_hash: row.tx_id,
              sender_address: row.from_address,
              receiver_address: row.to_address,
              asset_id: String(row.asset_id),
              amount: Number(
                unitsToAmount(BigInt(row.asset_units), Number(row.decimals)),
              ),
              status: 'confirmed',
              raw_response: {
                network: row.network,
                confirmed_round: row.confirmed_round?.toString() ?? null,
                kind: 'onchain_withdrawal',
              },
            },
          })
          .catch((e: unknown) =>
            this.log.warn(
              `blockchain_transactions record failed: ${errMsg(e)}`,
            ),
          );
      await this.audit(
        row.actor_user_id ?? row.user_id,
        'withdrawal.onchain_confirmed',
        reference,
        {
          tx_id: row.tx_id,
          asset: row.asset,
          asset_units: String(row.asset_units),
        },
      );
    }
    return ok ? 'confirmed' : 'confirmed_pending_ledger';
  }

  /**
   * Releases the hold (refund) - only when the payout provably did not and
   * cannot land: never broadcast, node-rejected, or expired unconfirmed.
   */
  async failAndRefund(
    row: any,
    reason: string,
    opts: { rejected?: boolean; adminId?: string } = {},
  ): Promise<string> {
    const cur = await this.prisma.onchain_withdrawals.findUnique({
      where: { reference: row.reference },
    });
    if (!cur) return 'skipped';
    if (!IN_FLIGHT.includes(cur.status)) return cur.status;
    if (cur.tx_id && !opts.rejected) {
      const st = await this.chain.txStatus(cur.tx_id);
      if (st === 'confirmed') {
        if (cur.status !== 'submitted')
          await this.prisma.onchain_withdrawals.updateMany({
            where: { reference: cur.reference, status: cur.status },
            data: { status: 'submitted' },
          });
        return this.settle(cur.reference, null);
      }
      if (
        st === 'pending' ||
        (await this.chain.currentRound()) <= BigInt(cur.last_valid ?? 0)
      )
        return 'waiting';
    }
    const claim = await this.prisma.onchain_withdrawals.updateMany({
      where: { reference: cur.reference, status: cur.status },
      data: { status: 'failed', last_error: reason.slice(0, 300) },
    });
    if (claim.count !== 1) return 'skipped';
    const released = await this.withdraw.rejectWithdrawal(
      cur.reference,
      reason,
      {
        onchainSafe: true,
      },
    );
    if (released && cur.business_wallet_id && businessWalletEnabled()) {
      // Business payout: the funding moved business -> owner; move it back.
      const personal = await this.prisma.wallets.findFirst({
        where: { user_id: cur.user_id, is_active: true, wallet_type: 'user' },
      });
      if (personal)
        await internalMove(this.prisma, {
          fromId: personal.id,
          toId: cur.business_wallet_id,
          amount: Number(cur.amount_farm),
          kind: 'business_payout_funding_reversal',
          description: 'Business on-chain payout not sent; returned',
          metadata: {
            business_id: cur.business_id,
            withdrawal_reference: cur.reference,
          },
        }).catch((e: unknown) =>
          this.log.error(
            `Business payout reversal for ${cur.reference} failed: ${errMsg(e)}`,
          ),
        );
    }
    await this.prisma.onchain_withdrawals.update({
      where: { reference: cur.reference },
      data: { refunded_at: released ? new Date() : null },
    });
    await this.audit(
      opts.adminId ?? cur.user_id,
      'withdrawal.onchain_refunded',
      cur.reference,
      {
        reason,
        tx_id: cur.tx_id ?? null,
        by_admin: opts.adminId ?? null,
      },
    );
    await this.invalidate(cur.user_id);
    return 'failed';
  }

  // -------------------------------------------------------------- reconcile

  @Interval('onchain-withdrawals', 20_000)
  async tick() {
    if (this.busy || !chainConfig().wallets.enabled) return;
    this.busy = true;
    try {
      await this.reconcile();
    } catch (e) {
      this.log.warn(`On-chain withdrawal tick failed: ${errMsg(e)}`);
    } finally {
      this.busy = false;
    }
  }

  /** Always runs while chain wallets are configured, even with the flag off, so in-flight payouts settle or refund. */
  async reconcile(limit = 25) {
    const out = { requeued: 0, confirmed: 0, refunded: 0, sent: 0 };
    const stale = await this.prisma.onchain_withdrawals.updateMany({
      where: {
        status: 'sending',
        tx_id: null,
        updated_at: { lt: new Date(Date.now() - STALE_SENDING_MS) },
      },
      data: { status: 'queued', next_attempt_at: new Date() },
    });
    out.requeued = stale.count;

    const submitted = await this.prisma.onchain_withdrawals.findMany({
      where: { status: 'submitted' },
      orderBy: { submitted_at: 'asc' },
      take: limit,
    });
    for (const r of submitted) {
      try {
        const st = await this.chain.txStatus(r.tx_id!);
        if (st === 'confirmed') {
          if ((await this.settle(r.reference, null)).startsWith('confirmed'))
            out.confirmed++;
        } else if (
          st === 'unknown' &&
          (await this.chain.currentRound()) > BigInt(r.last_valid ?? 0)
        ) {
          if (
            (await this.failAndRefund(
              r,
              'Payout expired on the network without confirming',
            )) === 'failed'
          )
            out.refunded++;
        }
      } catch (e) {
        this.log.warn(`Reconcile ${r.reference}: ${errMsg(e)}`);
      }
    }

    // Confirmed on chain but the ledger step did not finish: finish it.
    const confirmed = await this.prisma.onchain_withdrawals.findMany({
      where: { status: 'confirmed' },
      orderBy: { confirmed_at: 'asc' },
      take: limit,
      select: { reference: true },
    });
    for (const r of confirmed) {
      const w = await this.prisma.withdrawal.findUnique({
        where: { reference: r.reference },
        select: { status: true },
      });
      if (w && w.status !== 'COMPLETED')
        await this.withdraw
          .markAsSuccess(r.reference, { onchainConfirmed: true })
          .catch((e) =>
            this.log.error(`Ledger finish ${r.reference}: ${errMsg(e)}`),
          );
    }

    if (onchainWithdrawConfig().enabled) {
      const due = await this.prisma.onchain_withdrawals.findMany({
        where: { status: 'queued', next_attempt_at: { lte: new Date() } },
        orderBy: { created_at: 'asc' },
        take: limit,
        select: { reference: true },
      });
      for (const r of due) {
        const res = await this.processOne(r.reference).catch((e) => {
          this.log.warn(`Send ${r.reference}: ${errMsg(e)}`);
          return 'error';
        });
        if (res === 'confirmed' || res === 'submitted') out.sent++;
      }
    }
    return out;
  }

  // ------------------------------------------------------------------ admin

  async adminList(q: { status?: string; limit?: number | string }) {
    const status = q.status?.trim();
    const take = Math.min(Math.max(Number(q.limit ?? 100) || 100, 1), 500);
    const rows = await this.prisma.onchain_withdrawals.findMany({
      where: status ? { status } : {},
      orderBy: { created_at: 'desc' },
      take,
    });
    return {
      data: rows.map((r) => ({
        ...this.view(r),
        user_id: r.user_id,
        source_role: r.source_role,
        from_address: r.from_address,
        attempts: r.attempts,
        last_error: r.last_error,
        next_attempt_at: r.next_attempt_at,
        refunded_at: r.refunded_at,
      })),
    };
  }

  async adminSummary() {
    const c = onchainWithdrawConfig();
    const groups = await this.prisma.onchain_withdrawals.groupBy({
      by: ['status'],
      _count: { _all: true },
    });
    const sources: Record<string, unknown>[] = [];
    if (chainConfig().wallets.enabled) {
      for (const info of c.assets) {
        try {
          const src = this.sourceFor(info.asset);
          const free = await this.sourceSpendable(info, src);
          sources.push({
            asset: info.asset,
            role: src.role,
            address: src.address,
            spendable: unitsToAmount(free, info.decimals),
          });
        } catch (e) {
          sources.push({ asset: info.asset, error: errMsg(e) });
        }
      }
    }
    return {
      data: {
        enabled: c.enabled,
        flag: c.flag,
        network: c.network,
        problems: c.problems,
        limits: c.limits,
        queue: Object.fromEntries(groups.map((g) => [g.status, g._count._all])),
        sources,
      },
    };
  }

  async adminRetry(reference: string, adminId: string) {
    const r = await this.prisma.onchain_withdrawals.updateMany({
      where: { reference, status: 'queued' },
      data: { next_attempt_at: new Date() },
    });
    if (!r.count)
      throw new BadRequestException('Only queued withdrawals can be retried');
    await this.audit(adminId, 'withdrawal.onchain_retry', reference, {});
    return { data: { rescheduled: true } };
  }

  async adminCancel(reference: string, adminId: string, reason?: string) {
    const row = await this.prisma.onchain_withdrawals.findUnique({
      where: { reference },
    });
    if (!row) throw new NotFoundException('Withdrawal not found');
    if (row.status === 'sending')
      throw new ConflictException(
        'It is being sent right now. Try again in a minute.',
      );
    const res = await this.failAndRefund(
      row,
      reason?.trim() || 'Cancelled by support',
      { adminId },
    );
    if (res === 'waiting')
      throw new ConflictException(
        'The payout may still confirm on chain. It is refunded automatically if it expires.',
      );
    if (res.startsWith('confirmed'))
      throw new ForbiddenException('The payout already confirmed on chain');
    return { data: { status: res } };
  }

  // ---------------------------------------------------------------- helpers

  private async patchTxMeta(reference: string, patch: Record<string, unknown>) {
    const t = await this.prisma.transactions.findUnique({
      where: { transaction_reference: reference },
    });
    if (!t) return;
    await this.prisma.transactions.update({
      where: { id: t.id },
      data: {
        metadata: {
          ...((t.metadata as Record<string, unknown> | null) ?? {}),
          ...patch,
        } as any,
      },
    });
  }

  private async audit(
    userId: string,
    action: string,
    reference: string,
    values: Record<string, unknown>,
  ) {
    await (this.prisma as any).audit_logs
      ?.create({
        data: {
          user_id: userId,
          action,
          entity_type: 'withdrawal',
          entity_id: reference,
          new_values: values,
        },
      })
      .catch(() => undefined);
  }

  private async invalidate(userId: string) {
    await Promise.all([
      this.cache.cacheInvalidatePattern(`wallet:${userId}:balance`),
      this.cache.cacheInvalidatePattern(`dashboard:${userId}`),
      this.cache.cacheInvalidatePattern(`transactions:${userId}:*`),
    ]).catch(() => undefined);
  }
}
