import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../database/prisma.service';
import {
  AlgorandWalletClient,
  isDefinitiveRejection,
} from '../chain-wallet/algorand-wallet.client';
import { FeeTopupService } from '../chain-wallet/fee-topup.service';
import { walletSigner } from '../chain-wallet/key-vault';
import { OPT_IN_NEED } from '../tokenization/on-invest';
import { payoutConfig } from './referral-rules';
import {
  decidePayout,
  famPayoutEnabled,
  famPayoutLimits,
  famToBaseUnits,
} from './referral-fam-payout';
import { ReferralRewardsService } from './referral-rewards.service';

export interface FamPayoutRun {
  ran: boolean;
  reason?: string;
  reconciled: number;
  paid: number;
  skipped: Record<string, number>;
}

/**
 * Pays accrued referral rewards in FAM from the configured treasury (the FAM
 * creator/reserve account, `REFERRAL_PAYOUT_SOURCE=farm_reserve`). FAM is
 * moved, never minted. Each reward row is claimed (accrued -> paying) before
 * signing and its txId is stored before broadcast, so a reward is paid at
 * most once even across restarts; a reconcile step settles in-flight rows.
 */
@Injectable()
export class ReferralFamPayoutService {
  private readonly log = new Logger(ReferralFamPayoutService.name);
  private busy = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly chain: AlgorandWalletClient,
    private readonly rewards: ReferralRewardsService,
    @Optional() private readonly topup?: FeeTopupService,
  ) {}

  @Cron('*/10 * * * *')
  async scheduled(): Promise<void> {
    if (!famPayoutEnabled(process.env)) return;
    try {
      await this.rewards.sweep(200);
      const r = await this.run();
      if (r.paid || r.reconciled || Object.keys(r.skipped).length) {
        this.log.log(
          `FAM referral payout: paid=${r.paid} reconciled=${r.reconciled} skipped=${JSON.stringify(r.skipped)}`,
        );
      }
    } catch (e: unknown) {
      this.log.warn(
        `FAM referral payout run failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  private famAssetId(): bigint | null {
    const raw = process.env.FAM_ASA_ID?.trim();
    return raw && /^\d+$/.test(raw) ? BigInt(raw) : null;
  }

  private startOfUtcDay(): Date {
    const d = new Date();
    d.setUTCHours(0, 0, 0, 0);
    return d;
  }

  async run(): Promise<FamPayoutRun> {
    const out: FamPayoutRun = {
      ran: false,
      reconciled: 0,
      paid: 0,
      skipped: {},
    };
    if (!famPayoutEnabled(process.env)) return { ...out, reason: 'disabled' };
    const cfg = payoutConfig(process.env);
    const famId = this.famAssetId();
    if (!cfg.ready || !famId)
      return { ...out, reason: cfg.reason ?? 'fam_not_created' };
    if (cfg.source !== 'farm_reserve' || cfg.asset !== 'FAM')
      return { ...out, reason: 'unsupported_payout_source' };
    if (this.busy) return { ...out, reason: 'busy' };
    this.busy = true;
    const skip = (k: string) => (out.skipped[k] = (out.skipped[k] ?? 0) + 1);
    try {
      out.ran = true;
      out.reconciled = await this.reconcile();
      const limits = famPayoutLimits(process.env);
      const today = this.startOfUtcDay();
      const [paidAgg, optInsToday, rows] = await Promise.all([
        this.prisma.referral_rewards.aggregate({
          where: {
            asset: 'FAM',
            status: { in: ['paid', 'paying'] },
            updated_at: { gte: today },
          },
          _sum: { amount: true },
        }),
        this.prisma.audit_logs.count({
          where: { action: 'REFERRAL_FAM_OPTIN', created_at: { gte: today } },
        }),
        this.prisma.referral_rewards.findMany({
          where: { status: 'accrued', asset: 'FAM' },
          orderBy: { created_at: 'asc' },
          take: limits.perRun,
        }),
      ]);
      let paidToday = Number(paidAgg._sum.amount ?? 0);
      let optIns = optInsToday;
      for (const row of rows) {
        const amount = Number(row.amount);
        const d = decidePayout({ amount, paidToday, limits });
        if (!d.pay) {
          skip(d.reason);
          await this.note(row.id, d.reason);
          continue;
        }
        const w = await this.prisma.user_chain_wallets.findUnique({
          where: { user_id: row.referrer_user_id },
        });
        if (!w || w.status !== 'ready') {
          skip('no_wallet');
          await this.note(row.id, 'no_wallet');
          continue;
        }
        const status = await this.chain.optInStatus(w.address, famId);
        if (status === 'unknown') {
          skip('node_unreachable');
          continue;
        }
        if (status === 'not_opted_in') {
          if (optIns >= limits.dailyOptIns) {
            skip('optin_cap');
            await this.note(row.id, 'optin_cap');
            continue;
          }
          const ok = await this.optIn(w, famId, row.referrer_user_id);
          if (!ok) {
            skip('optin_failed');
            await this.note(row.id, 'optin_failed');
            continue;
          }
          optIns++;
        }
        const paid = await this.payOne(
          row.id,
          w.address,
          famId,
          amount,
          row.milestone,
        );
        if (paid === 'paid' || paid === 'in_flight') {
          paidToday += amount;
          if (paid === 'paid') out.paid++;
          else skip('in_flight');
        } else skip(paid);
      }
      return out;
    } finally {
      this.busy = false;
    }
  }

  private async note(id: string, reason: string) {
    await this.prisma.referral_rewards.update({
      where: { id },
      data: { payout_error: reason.slice(0, 200) },
    });
  }

  private async optIn(
    w: {
      address: string;
      enc_secret: string;
      enc_iv: string;
      enc_tag: string;
      key_scheme: string | null;
    },
    famId: bigint,
    userId: string,
  ): Promise<boolean> {
    try {
      const t = this.topup
        ? await this.topup.ensure(w.address, 'fam_optin', OPT_IN_NEED)
        : 'disabled';
      if (t !== 'enough' && t !== 'sent') {
        this.log.warn(`FAM opt-in top-up not possible (${t})`);
        return false;
      }
      const sk = walletSigner(w);
      try {
        await this.chain.optIn(w.address, sk, famId);
      } finally {
        sk.wipe();
      }
      await this.prisma.audit_logs.create({
        data: {
          user_id: userId,
          action: 'REFERRAL_FAM_OPTIN',
          entity_type: 'user_chain_wallets',
          new_values: { asset_id: famId.toString() },
        },
      });
      return true;
    } catch (e: unknown) {
      this.log.warn(
        `FAM opt-in failed: ${e instanceof Error ? e.message : String(e)}`,
      );
      return false;
    }
  }

  /** Claim -> sign -> persist txId -> broadcast -> confirm. */
  private async payOne(
    id: string,
    to: string,
    famId: bigint,
    amount: number,
    milestone: string,
  ): Promise<'paid' | 'in_flight' | 'claim_lost' | 'rejected' | 'sign_failed'> {
    const claim = await this.prisma.referral_rewards.updateMany({
      where: { id, status: 'accrued' },
      data: {
        status: 'paying',
        payout_attempts: { increment: 1 },
        payout_error: null,
      },
    });
    if (!claim.count) return 'claim_lost';
    let prep: Awaited<ReturnType<AlgorandWalletClient['prepareReservePayout']>>;
    try {
      prep = await this.chain.prepareReservePayout({
        to,
        assetId: famId,
        amount: famToBaseUnits(amount),
        note: `FARM referral reward: ${milestone}`,
      });
    } catch (e: unknown) {
      await this.prisma.referral_rewards.update({
        where: { id },
        data: {
          status: 'accrued',
          payout_error:
            `sign: ${e instanceof Error ? e.message : String(e)}`.slice(0, 200),
        },
      });
      return 'sign_failed';
    }
    await this.prisma.referral_rewards.update({
      where: { id },
      data: {
        payout_reference: prep.txId,
        payout_last_valid: prep.lastValid,
        payout_source: 'farm_reserve',
      },
    });
    try {
      await prep.broadcast();
    } catch (e: unknown) {
      if (isDefinitiveRejection(e)) {
        await this.prisma.referral_rewards.update({
          where: { id },
          data: {
            status: 'accrued',
            payout_reference: null,
            payout_last_valid: null,
            payout_error: 'rejected_by_network',
          },
        });
        return 'rejected';
      }
      return 'in_flight'; // reconcile settles it
    }
    const round = await this.chain.waitConfirmed(prep.txId);
    if (!round) return 'in_flight';
    await this.prisma.referral_rewards.update({
      where: { id },
      data: { status: 'paid', paid_at: new Date() },
    });
    return 'paid';
  }

  /** Settles rows left in 'paying' (restart, timeout). */
  async reconcile(): Promise<number> {
    const rows = await this.prisma.referral_rewards.findMany({
      where: { status: 'paying' },
      take: 50,
    });
    if (!rows.length) return 0;
    let n = 0;
    let round: bigint | null = null;
    for (const r of rows) {
      if (!r.payout_reference) {
        // Claimed but never signed (crash between claim and sign).
        if (Date.now() - r.updated_at.getTime() > 10 * 60_000) {
          await this.prisma.referral_rewards.update({
            where: { id: r.id },
            data: { status: 'accrued' },
          });
          n++;
        }
        continue;
      }
      const s = await this.chain.txStatus(r.payout_reference);
      if (s === 'confirmed') {
        await this.prisma.referral_rewards.update({
          where: { id: r.id },
          data: { status: 'paid', paid_at: r.paid_at ?? new Date() },
        });
        n++;
        continue;
      }
      if (s === 'unknown' && r.payout_last_valid != null) {
        round ??= await this.chain.currentRound();
        if (round > r.payout_last_valid) {
          // Expired without confirming: it can never land, safe to retry.
          await this.prisma.referral_rewards.update({
            where: { id: r.id },
            data: {
              status: 'accrued',
              payout_reference: null,
              payout_last_valid: null,
              payout_error: 'expired_unconfirmed',
            },
          });
          n++;
        }
      }
    }
    return n;
  }
}
