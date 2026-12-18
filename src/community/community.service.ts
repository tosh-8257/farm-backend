import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import {
  COMMITTED,
  allocationView,
  campaignOk,
  claimKey,
  communityAllocation,
  communityEnabled,
  dayKey,
  fitsAllocation,
  periodStart,
  validActivityCode,
} from './community-rules';

const num = (v: unknown) => Number(v ?? 0);

/**
 * FΛЯM Community: membership, profiles, activity, campaigns, leaderboards,
 * configurable earning activities and off-wallet reward records with a
 * 4.2M FAM allocation cap. Records only: no minting, no token transfers,
 * never touches the spendable wallet balance.
 */
@Injectable()
export class CommunityService {
  constructor(private readonly prisma: PrismaService) {}

  /** Admin audit trail (who, what, when, before/after). */
  private async audit(
    actor: string,
    action: string,
    entity: string,
    entityId: string | null,
    before: unknown,
    after: unknown,
  ) {
    const j = (v: unknown) =>
      v == null
        ? Prisma.JsonNull
        : (JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue);
    const uuid = /^[0-9a-f-]{36}$/i;
    await this.prisma.audit_logs.create({
      data: {
        user_id: actor,
        action: `community.${action}`,
        entity_type: entity,
        entity_id: entityId && uuid.test(entityId) ? entityId : null,
        old_values: j(before),
        new_values: j(after),
      },
    });
  }

  private on() {
    if (!communityEnabled())
      throw new ForbiddenException('Community is switched off.');
  }

  async allocation() {
    const authAlloc = await this.prisma.community_fam_allocations.findUnique({
      where: { code: 'default' },
    });
    const g = await this.prisma.community_rewards.groupBy({
      by: ['status'],
      _sum: { amount_fam: true },
    });
    const by: Record<string, number> = {};
    for (const r of g) by[r.status] = num(r._sum.amount_fam);
    if (authAlloc) {
      const total = num(authAlloc.total_fam);
      const reserved = num(authAlloc.reserved_fam);
      const distributed = num(authAlloc.distributed_fam);
      const committed = reserved + distributed;
      return {
        total,
        reserved,
        distributed,
        committed,
        remaining: Math.max(0, Number((total - committed).toFixed(6))),
        pending: by.pending ?? 0,
        approved: by.approved ?? 0,
        paid: by.paid ?? 0,
        rejected: by.rejected ?? 0,
        configured: true,
      };
    }
    return allocationView(communityAllocation(), by);
  }

  async me(userId: string) {
    this.on();
    const [m, rewards, referrals] = await Promise.all([
      this.prisma.community_members.findUnique({ where: { user_id: userId } }),
      this.prisma.community_rewards.groupBy({
        by: ['status'],
        where: { user_id: userId },
        _sum: { amount_fam: true },
      }),
      this.prisma.users.count({ where: { referred_by: userId } }),
    ]);
    const totals: Record<string, number> = {
      pending: 0,
      approved: 0,
      paid: 0,
      rejected: 0,
    };
    for (const r of rewards) totals[r.status] = num(r._sum.amount_fam);
    return {
      data: {
        member: !!m,
        joined_at: m?.joined_at ?? null,
        display_name: m?.display_name ?? null,
        bio: m?.bio ?? null,
        rewards: totals,
        referrals,
        note: 'Community rewards are records kept apart from your spendable balance.',
      },
    };
  }

  async join(userId: string, body: { display_name?: string; bio?: string }) {
    this.on();
    const display_name = body.display_name?.trim().slice(0, 60) || null;
    const bio = body.bio?.trim().slice(0, 280) || null;
    await this.prisma.community_members.upsert({
      where: { user_id: userId },
      create: { user_id: userId, display_name, bio },
      update: { display_name, bio, hidden: false },
    });
    return this.me(userId);
  }

  async members(q?: string, page = 1) {
    this.on();
    const take = 30;
    const skip = (Math.max(1, page) - 1) * take;
    const search = q?.trim().slice(0, 40);
    const rows = await this.prisma.$queryRaw<
      Array<{
        username: string;
        display_name: string | null;
        joined_at: Date;
        earned: Prisma.Decimal | null;
      }>
    >`
      SELECT u.username, m.display_name, m.joined_at,
             (SELECT SUM(r.amount_fam) FROM community_rewards r
               WHERE r.user_id = m.user_id AND r.status IN ('approved','paid')) AS earned
        FROM community_members m JOIN users u ON u.id = m.user_id
       WHERE m.hidden = false
         AND (${search ?? null}::text IS NULL OR u.username ILIKE '%' || ${search ?? ''} || '%'
              OR m.display_name ILIKE '%' || ${search ?? ''} || '%')
       ORDER BY m.joined_at DESC
       LIMIT ${take} OFFSET ${skip}`;
    return { data: rows.map((r) => ({ ...r, earned: num(r.earned) })) };
  }

  async profile(username: string) {
    this.on();
    const u = await this.prisma.users.findUnique({
      where: { username },
      select: { id: true, username: true },
    });
    const m = u
      ? await this.prisma.community_members.findUnique({
          where: { user_id: u.id },
        })
      : null;
    if (!u || !m || m.hidden) throw new NotFoundException('Member not found.');
    const [activity, referrals] = await Promise.all([
      this.prisma.community_rewards.findMany({
        where: { user_id: u.id, status: { in: ['approved', 'paid'] } },
        orderBy: { created_at: 'desc' },
        take: 20,
        select: {
          activity_code: true,
          amount_fam: true,
          created_at: true,
          campaign_id: true,
        },
      }),
      this.prisma.users.count({ where: { referred_by: u.id } }),
    ]);
    return {
      data: {
        username: u.username,
        display_name: m.display_name,
        bio: m.bio,
        joined_at: m.joined_at,
        referrals,
        earned: activity.reduce((s, a) => s + num(a.amount_fam), 0),
        activity: activity.map((a) => ({
          ...a,
          amount_fam: num(a.amount_fam),
        })),
      },
    };
  }

  async leaderboard(period?: string) {
    this.on();
    const since = periodStart(period);
    const rows = await this.prisma.$queryRaw<
      Array<{
        username: string;
        display_name: string | null;
        earned: Prisma.Decimal;
        actions: bigint;
      }>
    >`
      SELECT u.username, m.display_name, SUM(r.amount_fam) AS earned, COUNT(*) AS actions
        FROM community_rewards r
        JOIN community_members m ON m.user_id = r.user_id AND m.hidden = false
        JOIN users u ON u.id = r.user_id
       WHERE r.status IN ('approved','paid')
         AND (${since}::timestamptz IS NULL OR r.created_at >= ${since})
       GROUP BY u.username, m.display_name
       ORDER BY earned DESC
       LIMIT 50`;
    return {
      data: rows.map((r, i) => ({
        rank: i + 1,
        username: r.username,
        display_name: r.display_name,
        earned: num(r.earned),
        actions: Number(r.actions),
      })),
    };
  }

  async activities(all = false) {
    return {
      data: (
        await this.prisma.community_activities.findMany({
          where: all ? {} : { active: true },
          orderBy: { code: 'asc' },
        })
      ).map((a) => ({ ...a, reward_fam: num(a.reward_fam) })),
    };
  }

  async campaigns(all = false) {
    const now = new Date();
    const rows = await this.prisma.community_campaigns.findMany({
      where: all ? {} : { status: 'active', ends_at: { gte: now } },
      orderBy: { starts_at: 'desc' },
      take: 50,
    });
    return {
      data: rows.map((c) => ({
        ...c,
        reward_pool_fam: num(c.reward_pool_fam),
      })),
    };
  }

  /** Member claims a self-reportable activity: creates a PENDING record for admin review. */
  async claim(userId: string, code: string, campaignId?: string) {
    this.on();
    const m = await this.prisma.community_members.findUnique({
      where: { user_id: userId },
    });
    if (!m) throw new BadRequestException('Join the Community first.');
    const a = await this.prisma.community_activities.findUnique({
      where: { code },
    });
    if (!a || !a.active || !a.claimable)
      throw new BadRequestException('This activity cannot be claimed.');
    const amount = num(a.reward_fam);
    if (amount <= 0)
      throw new BadRequestException('This activity has no reward.');
    const now = new Date();
    const start = new Date(`${dayKey(now)}T00:00:00Z`);
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('community_alloc'))`;
      const today = await tx.community_rewards.count({
        where: {
          user_id: userId,
          activity_code: code,
          created_at: { gte: start },
        },
      });
      if (today >= a.daily_cap)
        throw new BadRequestException('Daily limit reached for this activity.');
      const committed = await tx.community_rewards.aggregate({
        where: { status: { in: [...COMMITTED] } },
        _sum: { amount_fam: true },
      });
      if (
        !fitsAllocation(
          num(committed._sum.amount_fam),
          amount,
          communityAllocation(),
        )
      )
        throw new BadRequestException('Community allocation is used up.');
      const r = await tx.community_rewards.create({
        data: {
          user_id: userId,
          activity_code: code,
          campaign_id: campaignId ?? null,
          amount_fam: amount,
          status: 'pending',
          idempotency_key: claimKey(userId, code, now, today + 1),
        },
      });
      return { data: { ...r, amount_fam: num(r.amount_fam) } };
    });
  }

  // ---------- admin ----------

  async stats() {
    const [members, rewards, campaigns, alloc] = await Promise.all([
      this.prisma.community_members.count(),
      this.prisma.community_rewards.groupBy({
        by: ['status'],
        _count: { _all: true },
      }),
      this.prisma.community_campaigns.groupBy({
        by: ['status'],
        _count: { _all: true },
      }),
      this.allocation(),
    ]);
    const since = new Date(Date.now() - 7 * 86400000);
    const since30 = new Date(Date.now() - 30 * 86400000);
    const [
      newMembers,
      byType,
      active,
      referred,
      converted,
      famHolders,
      approvedSum,
    ] = await Promise.all([
      this.prisma.community_members.count({
        where: { joined_at: { gte: since } },
      }),
      this.prisma.$queryRaw<Array<{ type: string; n: bigint }>>`
          SELECT CASE WHEN EXISTS (SELECT 1 FROM businesses b WHERE b.owner_user_id = m.user_id) THEN 'business'
                      WHEN EXISTS (SELECT 1 FROM merchants x WHERE x.user_id = m.user_id) THEN 'merchant'
                      ELSE 'personal' END AS type, COUNT(*) AS n
            FROM community_members m GROUP BY 1`,
      this.prisma.community_rewards
        .findMany({
          where: { created_at: { gte: since30 } },
          distinct: ['user_id'],
          select: { user_id: true },
        })
        .then((r) => r.length),
      this.prisma.users.count({ where: { referred_by: { not: null } } }),
      this.prisma.referral_rewards
        .findMany({
          where: { status: { in: ['accrued', 'paying', 'paid'] } },
          distinct: ['referred_user_id'],
          select: { referred_user_id: true },
        })
        .then((r) => r.length),
      this.prisma.fam_orders
        .findMany({
          where: { status: 'completed' },
          distinct: ['user_id'],
          select: { user_id: true },
        })
        .then((r) => r.length),
      this.prisma.community_rewards.aggregate({
        where: { status: { in: ['approved', 'paid'] } },
        _sum: { amount_fam: true },
      }),
    ]);
    return {
      data: {
        members,
        new_members_7d: newMembers,
        active_members_30d: active,
        members_by_account_type: Object.fromEntries(
          byType.map((r) => [r.type, Number(r.n)]),
        ),
        referrals: {
          referred_users: referred,
          qualified: converted,
          conversion_pct:
            referred > 0 ? Math.round((converted / referred) * 10000) / 100 : 0,
        },
        fam_trading_users: famHolders,
        approved_rewards_fam: num(approvedSum._sum.amount_fam),
        rewards_by_status: Object.fromEntries(
          rewards.map((r) => [r.status, r._count._all]),
        ),
        campaigns_by_status: Object.fromEntries(
          campaigns.map((c) => [c.status, c._count._all]),
        ),
        allocation: alloc,
        note: 'Accounting only: approving a reward does not send FAM. Distribution stays manual and approved.',
      },
    };
  }

  async upsertActivity(actor: string, b: Record<string, unknown>) {
    const code = typeof b.code === 'string' ? b.code.trim() : '';
    if (!validActivityCode(code))
      throw new BadRequestException(
        'Code: lowercase letters, numbers, _ (2–40).',
      );
    const name = typeof b.name === 'string' ? b.name.trim().slice(0, 80) : '';
    if (!name) throw new BadRequestException('Enter a name.');
    const reward = Number(b.reward_fam ?? 0);
    if (!Number.isFinite(reward) || reward < 0 || reward > 10000)
      throw new BadRequestException('Reward must be 0 to 10,000 FAM.');
    const cap = Math.trunc(Number(b.daily_cap ?? 1));
    if (!Number.isFinite(cap) || cap < 1 || cap > 100)
      throw new BadRequestException('Daily cap 1–100.');
    const data = {
      name,
      description:
        typeof b.description === 'string' ? b.description.slice(0, 280) : null,
      reward_fam: reward,
      daily_cap: cap,
      claimable: b.claimable === true,
      active: b.active !== false,
      updated_by: actor,
      updated_at: new Date(),
    };
    const before = await this.prisma.community_activities.findUnique({
      where: { code },
    });
    const a = await this.prisma.community_activities.upsert({
      where: { code },
      create: { code, ...data },
      update: data,
    });
    await this.audit(
      actor,
      before ? 'activity.update' : 'activity.create',
      'community_activity',
      null,
      before,
      a,
    );
    return { data: { ...a, reward_fam: num(a.reward_fam) } };
  }

  async createCampaign(actor: string, b: Record<string, unknown>) {
    const c = {
      title: typeof b.title === 'string' ? b.title : '',
      starts_at: typeof b.starts_at === 'string' ? b.starts_at : '',
      ends_at: typeof b.ends_at === 'string' ? b.ends_at : '',
      reward_pool_fam: Number(b.reward_pool_fam ?? 0),
    };
    const err = campaignOk(c);
    if (err) throw new BadRequestException(err);
    const codes = Array.isArray(b.activity_codes)
      ? b.activity_codes
          .filter(
            (x): x is string => typeof x === 'string' && validActivityCode(x),
          )
          .slice(0, 20)
      : [];
    const row = await this.prisma.community_campaigns.create({
      data: {
        title: c.title.trim().slice(0, 120),
        description:
          typeof b.description === 'string'
            ? b.description.slice(0, 1000)
            : null,
        starts_at: new Date(c.starts_at),
        ends_at: new Date(c.ends_at),
        reward_pool_fam: c.reward_pool_fam,
        activity_codes: codes,
        status: 'draft',
        created_by: actor,
      },
    });
    await this.audit(
      actor,
      'campaign.create',
      'community_campaign',
      row.id,
      null,
      row,
    );
    return { data: { ...row, reward_pool_fam: num(row.reward_pool_fam) } };
  }

  /** Edit a draft campaign's terms (transparent terms before it starts). */
  async updateCampaign(actor: string, id: string, b: Record<string, unknown>) {
    const c = await this.prisma.community_campaigns.findUnique({
      where: { id },
    });
    if (!c) throw new NotFoundException('Campaign not found.');
    if (c.status !== 'draft')
      throw new BadRequestException('Only draft campaigns can be edited.');
    const next = {
      title: typeof b.title === 'string' ? b.title : c.title,
      starts_at:
        typeof b.starts_at === 'string'
          ? b.starts_at
          : c.starts_at.toISOString(),
      ends_at:
        typeof b.ends_at === 'string' ? b.ends_at : c.ends_at.toISOString(),
      reward_pool_fam:
        b.reward_pool_fam != null
          ? Number(b.reward_pool_fam)
          : num(c.reward_pool_fam),
    };
    const err = campaignOk(next);
    if (err) throw new BadRequestException(err);
    const row = await this.prisma.community_campaigns.update({
      where: { id },
      data: {
        title: next.title.trim().slice(0, 120),
        description:
          typeof b.description === 'string'
            ? b.description.slice(0, 1000)
            : c.description,
        starts_at: new Date(next.starts_at),
        ends_at: new Date(next.ends_at),
        reward_pool_fam: next.reward_pool_fam,
      },
    });
    await this.audit(
      actor,
      'campaign.update',
      'community_campaign',
      id,
      c,
      row,
    );
    return { data: { ...row, reward_pool_fam: num(row.reward_pool_fam) } };
  }

  /** Hide or restore a member (membership management / abuse). */
  async setMemberHidden(actor: string, userId: string, hidden: boolean) {
    const res = await this.prisma.community_members.updateMany({
      where: { user_id: userId },
      data: { hidden },
    });
    if (res.count !== 1) throw new NotFoundException('Member not found.');
    await this.audit(
      actor,
      hidden ? 'member.hide' : 'member.restore',
      'community_member',
      userId,
      null,
      { hidden },
    );
    return { data: { user_id: userId, hidden } };
  }

  /** Member disputes a rejected reward; it goes back to admin review. */
  async dispute(userId: string, id: string, reason?: string) {
    this.on();
    const res = await this.prisma.community_rewards.updateMany({
      where: { id, user_id: userId, status: 'rejected' },
      data: {
        status: 'disputed',
        note: reason?.slice(0, 280) ?? 'Disputed by member',
      },
    });
    if (res.count !== 1)
      throw new BadRequestException(
        'Only your rejected rewards can be disputed.',
      );
    return { data: { id, status: 'disputed' } };
  }

  async myRewards(userId: string) {
    this.on();
    const rows = await this.prisma.community_rewards.findMany({
      where: { user_id: userId },
      orderBy: { created_at: 'desc' },
      take: 100,
    });
    return { data: rows.map((r) => ({ ...r, amount_fam: num(r.amount_fam) })) };
  }

  async setCampaignStatus(id: string, status: string, actor?: string) {
    const ok: Record<string, string[]> = {
      draft: ['active', 'ended'],
      active: ['ended'],
      ended: [],
    };
    const c = await this.prisma.community_campaigns.findUnique({
      where: { id },
    });
    if (!c) throw new NotFoundException('Campaign not found.');
    if (!(ok[c.status] ?? []).includes(status))
      throw new BadRequestException(`Cannot move ${c.status} to ${status}.`);
    const res = await this.prisma.community_campaigns.updateMany({
      where: { id, status: c.status },
      data: { status },
    });
    if (res.count !== 1)
      throw new BadRequestException('Campaign changed meanwhile. Reload.');
    if (actor)
      await this.audit(
        actor,
        'campaign.status',
        'community_campaign',
        id,
        { status: c.status },
        { status },
      );
    return { data: { id, status } };
  }

  async auditLog(page = 1) {
    const take = 100;
    const rows = await this.prisma.audit_logs.findMany({
      where: { action: { startsWith: 'community.' } },
      orderBy: { created_at: 'desc' },
      take,
      skip: (Math.max(1, page) - 1) * take,
      select: {
        id: true,
        user_id: true,
        action: true,
        entity_type: true,
        entity_id: true,
        old_values: true,
        new_values: true,
        created_at: true,
      },
    });
    return { data: rows };
  }

  async rewards(status?: string, page = 1) {
    const take = 50;
    const rows = await this.prisma.community_rewards.findMany({
      where: status ? { status } : {},
      orderBy: { created_at: 'desc' },
      take,
      skip: (Math.max(1, page) - 1) * take,
    });
    return { data: rows.map((r) => ({ ...r, amount_fam: num(r.amount_fam) })) };
  }

  /** Admin grants a reward record (e.g. event attendance). Idempotent by key. */
  async grant(actor: string, b: Record<string, unknown>) {
    const username = typeof b.username === 'string' ? b.username.trim() : '';
    const code = typeof b.activity_code === 'string' ? b.activity_code : '';
    const key =
      typeof b.idempotency_key === 'string'
        ? b.idempotency_key.trim().slice(0, 100)
        : '';
    if (!key) throw new BadRequestException('idempotency_key is required.');
    const u = await this.prisma.users.findUnique({
      where: { username },
      select: { id: true },
    });
    if (!u) throw new BadRequestException('User not found.');
    const a = await this.prisma.community_activities.findUnique({
      where: { code },
    });
    if (!a) throw new BadRequestException('Unknown activity.');
    const amount =
      b.amount_fam != null ? Number(b.amount_fam) : num(a.reward_fam);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 10000)
      throw new BadRequestException(
        'Amount must be above 0 and at most 10,000 FAM.',
      );
    const idem = `grant:${key}`;
    const prior = await this.prisma.community_rewards.findUnique({
      where: { idempotency_key: idem },
    });
    if (prior)
      return {
        data: { ...prior, amount_fam: num(prior.amount_fam) },
        replay: true,
      };
    return this.prisma
      .$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('community_alloc'))`;
        const committed = await tx.community_rewards.aggregate({
          where: { status: { in: [...COMMITTED] } },
          _sum: { amount_fam: true },
        });
        if (
          !fitsAllocation(
            num(committed._sum.amount_fam),
            amount,
            communityAllocation(),
          )
        )
          throw new BadRequestException('Community allocation is used up.');
        const r = await tx.community_rewards.create({
          data: {
            user_id: u.id,
            activity_code: code,
            campaign_id:
              typeof b.campaign_id === 'string' ? b.campaign_id : null,
            amount_fam: amount,
            status: 'approved',
            idempotency_key: idem,
            note: typeof b.note === 'string' ? b.note.slice(0, 280) : null,
            reviewed_by: actor,
            reviewed_at: new Date(),
          },
        });
        return { data: { ...r, amount_fam: num(r.amount_fam) }, replay: false };
      })
      .then(async (out) => {
        await this.audit(
          actor,
          'reward.grant',
          'community_reward',
          out.data.id,
          null,
          out.data,
        );
        return out;
      });
  }

  /** pending → approved | rejected. Approving records the earning only (no transfer). */
  async review(actor: string, id: string, decision: string) {
    const to = { approve: 'approved', reject: 'rejected' }[decision];
    if (!to)
      throw new BadRequestException('Decision must be approve or reject.');
    const before = await this.prisma.community_rewards.findUnique({
      where: { id },
      select: { status: true },
    });
    const res = await this.prisma.community_rewards.updateMany({
      where: { id, status: { in: ['pending', 'disputed'] } },
      data: { status: to, reviewed_by: actor, reviewed_at: new Date() },
    });
    if (res.count !== 1)
      throw new BadRequestException('Reward is not waiting for review.');
    await this.audit(
      actor,
      `reward.${decision}`,
      'community_reward',
      id,
      before,
      { status: to },
    );
    return { data: { id, status: to } };
  }
}
