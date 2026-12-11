import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import {
  DEFAULT_AMOUNTS,
  ReferralMilestone,
  ReferredState,
  abuseReason,
  evaluateMilestones,
  payoutConfig,
  referralRewardsEnabled,
  tier2Amount,
  tier2BlockReason,
  tier2Enabled,
  tier2Milestone,
  tier2Pct,
} from './referral-rules';

const ABUSE_REASONS = new Set(['self_referral', 'same_phone', 'shared_device']);

@Injectable()
export class ReferralRewardsService {
  private readonly log = new Logger(ReferralRewardsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async amounts(): Promise<Record<ReferralMilestone, number>> {
    const row = await this.prisma.referral_reward_config.findUnique({
      where: { id: 1 },
    });
    if (!row) return { ...DEFAULT_AMOUNTS };
    return {
      personal: Number(row.personal_amount),
      merchant: Number(row.merchant_amount),
      business: Number(row.business_amount),
    };
  }

  async setAmounts(
    adminId: string,
    input: Partial<Record<ReferralMilestone, number>>,
  ): Promise<Record<ReferralMilestone, number>> {
    const data: Record<string, number> = {};
    for (const k of ['personal', 'merchant', 'business'] as const) {
      const v = input[k];
      if (v === undefined) continue;
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1e6) {
        throw new BadRequestException(`Invalid ${k} amount.`);
      }
      data[`${k}_amount`] = v;
    }
    await this.prisma.referral_reward_config.upsert({
      where: { id: 1 },
      create: { id: 1, ...data, updated_by: adminId },
      update: { ...data, updated_by: adminId },
    });
    return this.amounts();
  }

  private async loadState(
    referredUserId: string,
  ): Promise<ReferredState | null> {
    const user = await this.prisma.users.findUnique({
      where: { id: referredUserId },
      select: { id: true, phone: true, referred_by: true, kyc_status: true },
    });
    if (!user) return null;
    const referrer = user.referred_by
      ? await this.prisma.users.findUnique({
          where: { id: user.referred_by },
          select: { id: true, phone: true },
        })
      : null;
    const [merchant, business, devices] = await Promise.all([
      this.prisma.merchants.findFirst({
        where: { user_id: user.id, status: 'approved' },
        select: { id: true },
      }),
      this.prisma.businesses.findFirst({
        where: { owner_user_id: user.id, status: 'approved' },
        select: { id: true },
      }),
      this.prisma.trusted_devices.findMany({
        where: {
          user_id: { in: [user.id, ...(referrer ? [referrer.id] : [])] },
        },
        select: { user_id: true, device_id: true },
      }),
    ]);
    return {
      referredUserId: user.id,
      referrerUserId: referrer?.id ?? null,
      kycVerified: user.kyc_status === 'verified',
      merchantApproved: !!merchant,
      businessApproved: !!business,
      referredPhone: user.phone,
      referrerPhone: referrer?.phone ?? null,
      referredDeviceIds: devices
        .filter((d) => d.user_id === user.id)
        .map((d) => d.device_id),
      referrerDeviceIds: devices
        .filter((d) => d.user_id !== user.id)
        .map((d) => d.device_id),
    };
  }

  /**
   * Record any milestone the referred user has newly reached. Safe to call
   * any number of times: the unique (referred_user_id, milestone) key means a
   * milestone is recorded once. Does nothing while the flag is off.
   */
  async evaluate(referredUserId: string): Promise<{ recorded: string[] }> {
    if (!referralRewardsEnabled(process.env)) return { recorded: [] };
    const state = await this.loadState(referredUserId);
    if (!state?.referrerUserId) return { recorded: [] };
    const abuse = abuseReason(state);
    const amounts = await this.amounts();
    const cfg = payoutConfig(process.env);
    const rows: Prisma.referral_rewardsCreateManyInput[] = [];
    for (const e of evaluateMilestones(state)) {
      const blocked = !e.eligible && ABUSE_REASONS.has(e.reason);
      if (!e.eligible && !blocked) continue; // not reached yet
      rows.push({
        referrer_user_id: state.referrerUserId,
        referred_user_id: state.referredUserId,
        milestone: e.milestone,
        amount: amounts[e.milestone],
        asset: cfg.asset,
        payout_source: cfg.source,
        status: blocked ? 'blocked' : 'accrued',
        blocked_reason: blocked ? abuse : null,
      });
    }
    if (!rows.length) return { recorded: [] };
    const before = await this.prisma.referral_rewards.findMany({
      where: { referred_user_id: referredUserId },
      select: { milestone: true },
    });
    await this.prisma.referral_rewards.createMany({
      data: rows,
      skipDuplicates: true,
    });
    const had = new Set(before.map((b) => b.milestone));
    const recorded = rows.map((r) => r.milestone).filter((m) => !had.has(m));
    if (recorded.length) {
      this.log.log(`Referral milestones recorded: ${recorded.join(',')}`);
    }
    const t2 = await this.recordTier2(state.referrerUserId, referredUserId);
    return { recorded: [...recorded, ...t2] };
  }

  /**
   * Secondary rewards: for each accrued/paid tier-1 reward that B (the direct
   * referrer) earned for C, B's own referrer A gets tier2Pct% (default 10%).
   * One tier-2 per source reward (unique source_reward_id) and per
   * (C, milestone) key, so re-running never duplicates. Cycles, self and
   * shared-phone links are skipped. Paid by the same FAM payout job.
   */
  async recordTier2(bId: string, cId: string): Promise<string[]> {
    if (!tier2Enabled(process.env)) return [];
    const sources = await this.prisma.referral_rewards.findMany({
      where: {
        referred_user_id: cId,
        referrer_user_id: bId,
        tier: 1,
        status: { in: ['accrued', 'paying', 'paid'] },
      },
      select: { id: true, milestone: true, amount: true, asset: true },
    });
    if (!sources.length) return [];
    const users = await this.prisma.users.findMany({
      where: { id: { in: [bId, cId] } },
      select: { id: true, phone: true, referred_by: true },
    });
    const b = users.find((u) => u.id === bId);
    const c = users.find((u) => u.id === cId);
    if (!b || !c || !b.referred_by) return [];
    const a = await this.prisma.users.findUnique({
      where: { id: b.referred_by },
      select: { id: true, phone: true },
    });
    if (tier2BlockReason({ a, b, c })) return [];
    const pct = tier2Pct(process.env);
    const cfg = payoutConfig(process.env);
    const data = sources
      .map((s) => ({
        referrer_user_id: a!.id,
        referred_user_id: cId,
        milestone: tier2Milestone(s.milestone),
        amount: tier2Amount(Number(s.amount), pct),
        asset: s.asset,
        payout_source: cfg.source,
        status: 'accrued',
        tier: 2,
        source_reward_id: s.id,
      }))
      .filter((d) => d.amount > 0);
    if (!data.length) return [];
    const res = await this.prisma.referral_rewards.createMany({
      data,
      skipDuplicates: true,
    });
    if (res.count)
      this.log.log(`Secondary referral rewards recorded: ${res.count}`);
    return res.count ? data.map((d) => d.milestone).slice(0, res.count) : [];
  }

  /** Fire-and-forget hook for approval flows; never throws. */
  evaluateQuietly(referredUserId: string | null | undefined): void {
    if (!referredUserId || !referralRewardsEnabled(process.env)) return;
    this.evaluate(referredUserId).catch((e: unknown) =>
      this.log.warn(
        `Referral evaluate failed: ${e instanceof Error ? e.message : String(e)}`,
      ),
    );
  }

  /** Re-check every referred user (catches approvals made elsewhere). */
  async sweep(limit = 500): Promise<{ checked: number; recorded: number }> {
    if (!referralRewardsEnabled(process.env))
      return { checked: 0, recorded: 0 };
    const users = await this.prisma.users.findMany({
      where: { referred_by: { not: null }, kyc_status: 'verified' },
      select: { id: true },
      take: Math.min(Math.max(limit, 1), 2000),
      orderBy: { created_at: 'desc' },
    });
    let recorded = 0;
    for (const u of users)
      recorded += (await this.evaluate(u.id)).recorded.length;
    return { checked: users.length, recorded };
  }

  /**
   * Payout status. Transfers are NOT implemented in this PR: rewards are paid
   * in FAM, which does not exist yet. When FAM_ASA_ID and
   * REFERRAL_PAYOUT_SOURCE are set, a follow-up PR adds the treasury transfer
   * (from an existing funded treasury, never minted).
   */
  async payoutStatus() {
    const cfg = payoutConfig(process.env);
    const grouped = await this.prisma.referral_rewards.groupBy({
      by: ['status', 'asset', 'tier'],
      _sum: { amount: true },
      _count: { _all: true },
    });
    return {
      enabled: referralRewardsEnabled(process.env),
      tier2: {
        enabled: tier2Enabled(process.env),
        pct: tier2Pct(process.env),
      },
      payout: cfg,
      totals: grouped.map((g) => ({
        status: g.status,
        asset: g.asset,
        tier: g.tier,
        count: g._count._all,
        amount: Number(g._sum.amount ?? 0),
      })),
    };
  }

  async listForReferrer(referrerUserId: string) {
    const rows = await this.prisma.referral_rewards.findMany({
      where: { referrer_user_id: referrerUserId, status: { not: 'blocked' } },
      orderBy: { created_at: 'desc' },
      take: 200,
      select: {
        milestone: true,
        amount: true,
        asset: true,
        status: true,
        tier: true,
        created_at: true,
        paid_at: true,
      },
    });
    const rewards = rows.map((r) => ({ ...r, amount: Number(r.amount) }));
    const sum = (t: number) =>
      rewards.filter((r) => r.tier === t).reduce((a, r) => a + r.amount, 0);
    return {
      enabled: referralRewardsEnabled(process.env),
      amounts: await this.amounts(),
      tier2: {
        enabled: tier2Enabled(process.env),
        pct: tier2Pct(process.env),
      },
      totals: { direct: sum(1), secondary: sum(2) },
      rewards,
    };
  }
}
