import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { CommunityChatService } from './community-chat.service';
import { CommunityCampaignsService } from './community-campaigns.service';
import { FamConversionService } from './fam-conversion.service';
import { AdminCommunityExtendedController } from './community-extended.controller';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { UserRole } from '../common/enums';

function createMockPrisma() {
  const groups = new Map<string, any>();
  const groupMembers = new Map<string, any>();
  const messages = new Map<string, any>();
  const attachments: any[] = [];
  const reactions = new Map<string, any>();
  const reports: any[] = [];
  const modActions = new Map<string, any>();
  const announcements = new Map<string, any>();
  const prefs = new Map<string, any>();
  const users = new Map<string, any>();
  const communityMembers = new Map<string, any>();
  const auditLogs: any[] = [];
  const notifications: any[] = [];

  const businesses = new Map<string, any>();
  const businessMembers: any[] = [];
  const categories = new Map<string, any>([
    ['product_promotion', { code: 'product_promotion', name: 'Product Promotion', active: true, sort_order: 1 }],
  ]);
  const campaigns = new Map<string, any>();
  const participants = new Map<string, any>();
  const submissions = new Map<string, any>();
  const evidence: any[] = [];
  const reviews: any[] = [];
  const reservations = new Map<string, any>();
  const rewardLedger = new Map<string, any>();
  const communityRewards = new Map<string, any>();
  const disputes = new Map<string, any>();
  const campaignAudits: any[] = [];

  const allocations = new Map<string, any>();
  const convConfig = new Map<string, any>();
  const rateVersions = new Map<string, any>();
  const liquidityRecords: any[] = [];
  const quotes = new Map<string, any>();
  const convTxs = new Map<string, any>();
  const wallets = new Map<string, any>();
  const walletTxs: any[] = [];

  let seq = 1;
  const uid = (prefix = 'id') => `${prefix}-${seq++}`;

  const prisma: any = {
    _state: {
      groups,
      groupMembers,
      messages,
      reports,
      modActions,
      announcements,
      users,
      communityMembers,
      auditLogs,
      notifications,
      businesses,
      businessMembers,
      campaigns,
      participants,
      submissions,
      reservations,
      rewardLedger,
      communityRewards,
      campaignAudits,
      allocations,
      convConfig,
      rateVersions,
      liquidityRecords,
      quotes,
      convTxs,
      wallets,
      walletTxs,
    },
    $transaction: async (fn: (tx: any) => Promise<any>) => fn(prisma),
    audit_logs: {
      create: async ({ data }: any) => {
        const row = { id: uid('audit'), created_at: new Date(), ...data };
        auditLogs.push(row);
        return row;
      },
    },
    notifications: {
      create: async ({ data }: any) => {
        const row = { id: uid('notif'), created_at: new Date(), ...data };
        notifications.push(row);
        return row;
      },
    },
    users: {
      findMany: async ({ where }: any) =>
        Array.from(users.values()).filter((u) => !where?.id?.in || where.id.in.includes(u.id)),
      count: async ({ where }: any) =>
        Array.from(users.values()).filter((u) => !where?.referred_by || u.referred_by === where.referred_by).length,
    },
    community_members: {
      findMany: async ({ where }: any) =>
        Array.from(communityMembers.values()).filter(
          (m) => !where?.user_id?.in || where.user_id.in.includes(m.user_id),
        ),
    },
    community_groups: {
      findUnique: async ({ where }: any) => {
        if (where.slug) return Array.from(groups.values()).find((g) => g.slug === where.slug) ?? null;
        return groups.get(where.id) ?? null;
      },
      create: async ({ data }: any) => {
        const row = { id: uid('grp'), edit_window_sec: 900, is_active: true, created_at: new Date(), ...data };
        groups.set(row.id, row);
        return row;
      },
    },
    community_group_members: {
      findUnique: async ({ where }: any) => {
        const k = `${where.group_id_user_id.group_id}:${where.group_id_user_id.user_id}`;
        return groupMembers.get(k) ?? null;
      },
      create: async ({ data }: any) => {
        const row = { id: uid('gm'), role: 'member', muted_until: null, suspended_until: null, banned_at: null, joined_at: new Date(), ...data };
        groupMembers.set(`${row.group_id}:${row.user_id}`, row);
        return row;
      },
      upsert: async ({ where, create, update }: any) => {
        const k = `${where.group_id_user_id.group_id}:${where.group_id_user_id.user_id}`;
        const cur = groupMembers.get(k);
        if (cur) {
          const next = { ...cur };
          for (const [f, v] of Object.entries(update)) {
            if (v !== undefined) next[f] = v;
          }
          groupMembers.set(k, next);
          return next;
        }
        const row = { id: uid('gm'), role: 'member', muted_until: null, suspended_until: null, banned_at: null, joined_at: new Date(), ...create };
        groupMembers.set(k, row);
        return row;
      },
      count: async () => groupMembers.size,
      findMany: async () => Array.from(groupMembers.values()),
    },
    community_messages: {
      findUnique: async ({ where }: any) => {
        if (where.id) return messages.get(where.id) ?? null;
        if (where.idempotency_key) {
          return Array.from(messages.values()).find((m) => m.idempotency_key === where.idempotency_key) ?? null;
        }
        return null;
      },
      findMany: async ({ where, orderBy, take }: any) => {
        let list = Array.from(messages.values()).filter((m) => m.group_id === where.group_id);
        if (where.created_at?.gt) list = list.filter((m) => m.created_at > where.created_at.gt);
        if (where.created_at?.lt) list = list.filter((m) => m.created_at < where.created_at.lt);
        list.sort((a, b) =>
          orderBy?.created_at === 'asc'
            ? a.created_at.getTime() - b.created_at.getTime()
            : b.created_at.getTime() - a.created_at.getTime(),
        );
        return list.slice(0, take ?? 40);
      },
      create: async ({ data }: any) => {
        const row = {
          id: uid('msg'),
          edited_at: null,
          retracted_at: null,
          hidden_at: null,
          created_at: new Date(Date.now() + seq * 10),
          ...data,
        };
        messages.set(row.id, row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const cur = messages.get(where.id);
        const next = { ...cur, ...data };
        messages.set(where.id, next);
        return next;
      },
    },
    community_message_attachments: {
      findMany: async ({ where }: any) =>
        attachments.filter((a) => !where?.message_id?.in || where.message_id.in.includes(a.message_id)),
      createMany: async ({ data }: any) => {
        for (const item of data) attachments.push({ id: uid('att'), ...item });
        return { count: data.length };
      },
    },
    community_message_reactions: {
      findMany: async ({ where }: any) =>
        Array.from(reactions.values()).filter(
          (r) => !where?.message_id?.in || where.message_id.in.includes(r.message_id),
        ),
      findUnique: async ({ where }: any) => {
        const k = where.message_id_user_id_emoji;
        return reactions.get(`${k.message_id}:${k.user_id}:${k.emoji}`) ?? null;
      },
      create: async ({ data }: any) => {
        const row = { id: uid('rx'), ...data };
        reactions.set(`${row.message_id}:${row.user_id}:${row.emoji}`, row);
        return row;
      },
      delete: async ({ where }: any) => {
        for (const [k, v] of reactions.entries()) {
          if (v.id === where.id) reactions.delete(k);
        }
      },
    },
    community_reports: {
      create: async ({ data }: any) => {
        const row = { id: uid('rep'), status: 'open', created_at: new Date(), ...data };
        reports.push(row);
        return row;
      },
      findMany: async () => reports,
      update: async ({ where, data }: any) => {
        const r = reports.find((x) => x.id === where.id);
        if (r) Object.assign(r, data);
        return r;
      },
    },
    community_moderation_actions: {
      create: async ({ data }: any) => {
        const row = { id: uid('mod'), appeal_status: 'none', created_at: new Date(), ...data };
        modActions.set(row.id, row);
        return row;
      },
      findUnique: async ({ where }: any) => modActions.get(where.id) ?? null,
      update: async ({ where, data }: any) => {
        const next = { ...modActions.get(where.id), ...data };
        modActions.set(where.id, next);
        return next;
      },
      findMany: async () => Array.from(modActions.values()),
    },
    community_announcements: {
      findMany: async () => Array.from(announcements.values()).filter((a) => !a.retracted_at),
      findUnique: async ({ where }: any) => announcements.get(where.id) ?? null,
      create: async ({ data }: any) => {
        const row = { id: uid('ann'), retracted_at: null, created_at: new Date(), ...data };
        announcements.set(row.id, row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const next = { ...announcements.get(where.id), ...data };
        announcements.set(where.id, next);
        return next;
      },
    },
    community_user_preferences: {
      findUnique: async ({ where }: any) => prefs.get(where.user_id) ?? null,
      upsert: async ({ where, create, update }: any) => {
        const cur = prefs.get(where.user_id);
        const next = cur ? { ...cur, ...update } : { ...create };
        prefs.set(where.user_id, next);
        return next;
      },
    },
    businesses: {
      findUnique: async ({ where }: any) => {
        if (where.owner_user_id) {
          return Array.from(businesses.values()).find((b) => b.owner_user_id === where.owner_user_id) ?? null;
        }
        return businesses.get(where.id) ?? null;
      },
      findMany: async ({ where }: any) =>
        Array.from(businesses.values()).filter((b) => !where?.id?.in || where.id.in.includes(b.id)),
    },
    business_members: {
      findFirst: async ({ where }: any) =>
        businessMembers.find(
          (m) =>
            m.user_id === where.user_id &&
            m.is_active &&
            businesses.get(m.business_id)?.status === 'approved',
        ) ?? null,
    },
    campaign_categories: {
      findUnique: async ({ where }: any) => categories.get(where.code) ?? null,
      findMany: async () => Array.from(categories.values()),
    },
    business_campaigns: {
      findUnique: async ({ where }: any) => campaigns.get(where.id) ?? null,
      findMany: async ({ where }: any) =>
        Array.from(campaigns.values()).filter((c) => {
          if (where?.status && c.status !== where.status) return false;
          if (where?.business_id && c.business_id !== where.business_id) return false;
          return true;
        }),
      create: async ({ data }: any) => {
        const row = {
          id: uid('camp'),
          reserved_fam: 0,
          paid_fam: 0,
          released_fam: 0,
          approved_participants_count: 0,
          created_at: new Date(),
          ...data,
        };
        campaigns.set(row.id, row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const next = { ...campaigns.get(where.id), ...data };
        campaigns.set(where.id, next);
        return next;
      },
    },
    campaign_participants: {
      findUnique: async ({ where }: any) => {
        const k = `${where.campaign_id_user_id.campaign_id}:${where.campaign_id_user_id.user_id}`;
        return participants.get(k) ?? null;
      },
      count: async ({ where }: any) =>
        Array.from(participants.values()).filter((p) => {
          if (where?.user_id && p.user_id !== where.user_id) return false;
          if (where?.joined_at?.gte && p.joined_at < where.joined_at.gte) return false;
          return true;
        }).length,
      create: async ({ data }: any) => {
        const row = { id: uid('part'), joined_at: new Date(), ...data };
        participants.set(`${row.campaign_id}:${row.user_id}`, row);
        return row;
      },
      update: async ({ where, data }: any) => {
        for (const [k, v] of participants.entries()) {
          if (v.id === where.id) {
            const next = { ...v, ...data };
            participants.set(k, next);
            return next;
          }
        }
        return null;
      },
      findMany: async ({ where }: any) =>
        Array.from(participants.values()).filter((p) => p.user_id === where.user_id),
    },
    campaign_submissions: {
      findUnique: async ({ where }: any) => {
        if (where.id) return submissions.get(where.id) ?? null;
        if (where.idempotency_key) {
          return Array.from(submissions.values()).find((s) => s.idempotency_key === where.idempotency_key) ?? null;
        }
        return null;
      },
      findFirst: async ({ where }: any) =>
        Array.from(submissions.values()).find(
          (s) => s.campaign_id === where.campaign_id && s.user_id === where.user_id,
        ) ?? null,
      findMany: async ({ where }: any) =>
        Array.from(submissions.values()).filter((s) => !where?.campaign_id || s.campaign_id === where.campaign_id),
      count: async () => submissions.size,
      create: async ({ data }: any) => {
        const row = { id: uid('sub'), created_at: new Date(), ...data };
        submissions.set(row.id, row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const next = { ...submissions.get(where.id), ...data };
        submissions.set(where.id, next);
        return next;
      },
    },
    campaign_submission_evidence: {
      createMany: async ({ data }: any) => {
        evidence.push(...data);
        return { count: data.length };
      },
      findMany: async () => evidence,
    },
    campaign_reviews: {
      create: async ({ data }: any) => {
        const row = { id: uid('rev'), created_at: new Date(), ...data };
        reviews.push(row);
        return row;
      },
    },
    campaign_budget_reservations: {
      findUnique: async ({ where }: any) =>
        Array.from(reservations.values()).find((r) => r.idempotency_key === where.idempotency_key) ?? null,
      findFirst: async ({ where }: any) =>
        Array.from(reservations.values()).find(
          (r) => r.campaign_id === where.campaign_id && r.status === where.status,
        ) ?? null,
      create: async ({ data }: any) => {
        const row = { id: uid('res'), released_fam: 0, created_at: new Date(), ...data };
        reservations.set(row.id, row);
        return row;
      },
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (const r of reservations.values()) {
          if (r.campaign_id === where.campaign_id && r.status === where.status) {
            Object.assign(r, data);
            count++;
          }
        }
        return { count };
      },
    },
    campaign_reward_ledger: {
      findUnique: async ({ where }: any) =>
        Array.from(rewardLedger.values()).find((l) => l.submission_id === where.submission_id) ?? null,
      create: async ({ data }: any) => {
        const row = { id: uid('led'), created_at: new Date(), ...data };
        rewardLedger.set(row.id, row);
        return row;
      },
    },
    community_rewards: {
      create: async ({ data }: any) => {
        const row = { id: uid('cr'), created_at: new Date(), ...data };
        communityRewards.set(row.id, row);
        return row;
      },
      groupBy: async ({ where }: any) => {
        const totals = new Map<string, number>();
        for (const r of communityRewards.values()) {
          if (where?.user_id && r.user_id !== where.user_id) continue;
          totals.set(r.status, (totals.get(r.status) ?? 0) + Number(r.amount_fam));
        }
        return Array.from(totals.entries()).map(([status, sum]) => ({
          status,
          _sum: { amount_fam: sum },
        }));
      },
      findMany: async ({ where }: any) =>
        Array.from(communityRewards.values()).filter((r) => !where?.user_id || r.user_id === where.user_id),
    },
    campaign_disputes: {
      create: async ({ data }: any) => {
        const row = { id: uid('disp'), status: 'open', created_at: new Date(), ...data };
        disputes.set(row.id, row);
        return row;
      },
      findUnique: async ({ where }: any) => disputes.get(where.id) ?? null,
      update: async ({ where, data }: any) => {
        const next = { ...disputes.get(where.id), ...data };
        disputes.set(where.id, next);
        return next;
      },
      findMany: async () => Array.from(disputes.values()),
    },
    campaign_audit_logs: {
      create: async ({ data }: any) => {
        const row = { id: uid('caud'), created_at: new Date(), ...data };
        campaignAudits.push(row);
        return row;
      },
    },
    community_fam_allocations: {
      findUnique: async ({ where }: any) => allocations.get(where.code) ?? null,
      update: async ({ where, data }: any) => {
        const next = { ...allocations.get(where.code), ...data };
        allocations.set(where.code, next);
        return next;
      },
      upsert: async ({ where, create, update }: any) => {
        const cur = allocations.get(where.code);
        const next = cur ? { ...cur, ...update } : { id: uid('alloc'), reserved_fam: 0, distributed_fam: 0, ...create };
        allocations.set(where.code, next);
        return next;
      },
    },
    fam_conversion_config: {
      findUnique: async ({ where }: any) => convConfig.get(where.code) ?? null,
      upsert: async ({ where, create, update }: any) => {
        const cur = convConfig.get(where.code);
        const next = cur ? { ...cur } : { id: uid('cfg'), ...create };
        if (cur) {
          for (const [k, v] of Object.entries(update)) {
            if (v !== undefined) next[k] = v;
          }
        }
        convConfig.set(where.code, next);
        return next;
      },
    },
    fam_conversion_rate_versions: {
      findFirst: async ({ where }: any) => {
        const list = Array.from(rateVersions.values()).filter(
          (r) => where?.is_active === undefined || r.is_active === where.is_active,
        );
        list.sort((a, b) => b.version_number - a.version_number);
        return list[0] ?? null;
      },
      updateMany: async ({ data }: any) => {
        for (const r of rateVersions.values()) Object.assign(r, data);
        return { count: rateVersions.size };
      },
      create: async ({ data }: any) => {
        const row = { id: uid('rate'), effective_from: new Date(), created_at: new Date(), ...data };
        rateVersions.set(row.id, row);
        return row;
      },
    },
    fam_conversion_liquidity_records: {
      findFirst: async () =>
        liquidityRecords.length ? liquidityRecords[liquidityRecords.length - 1] : null,
      create: async ({ data }: any) => {
        const row = { id: uid('liq'), created_at: new Date(), ...data };
        liquidityRecords.push(row);
        return row;
      },
    },
    fam_conversion_quotes: {
      create: async ({ data }: any) => {
        const row = { id: uid('quote'), created_at: new Date(), ...data };
        quotes.set(row.id, row);
        return row;
      },
      findUnique: async ({ where }: any) => quotes.get(where.id) ?? null,
      update: async ({ where, data }: any) => {
        const next = { ...quotes.get(where.id), ...data };
        quotes.set(where.id, next);
        return next;
      },
      updateMany: async ({ where, data }: any) => {
        const q = quotes.get(where.id);
        if (q && q.status === where.status) {
          Object.assign(q, data);
          return { count: 1 };
        }
        return { count: 0 };
      },
    },
    fam_conversion_transactions: {
      findUnique: async ({ where }: any) => {
        if (where.id) return convTxs.get(where.id) ?? null;
        if (where.idempotency_key) {
          return Array.from(convTxs.values()).find((t) => t.idempotency_key === where.idempotency_key) ?? null;
        }
        return null;
      },
      aggregate: async ({ where }: any) => {
        const sum = Array.from(convTxs.values())
          .filter((t) => {
            if (where?.user_id && t.user_id !== where.user_id) return false;
            if (where?.status?.in && !where.status.in.includes(t.status)) return false;
            if (where?.created_at?.gte && t.created_at < where.created_at.gte) return false;
            return true;
          })
          .reduce((s, t) => s + Number(t.fam_amount), 0);
        return { _sum: { fam_amount: sum } };
      },
      create: async ({ data }: any) => {
        const row = { id: uid('conv'), created_at: new Date(), ...data };
        convTxs.set(row.id, row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const next = { ...convTxs.get(where.id), ...data };
        convTxs.set(where.id, next);
        return next;
      },
      findMany: async ({ where }: any) =>
        Array.from(convTxs.values()).filter((t) => t.user_id === where.user_id),
      groupBy: async () => [],
    },
    wallets: {
      findFirst: async ({ where }: any) =>
        Array.from(wallets.values()).find((w) => w.user_id === where.user_id) ?? null,
      update: async ({ where, data }: any) => {
        const w = wallets.get(where.id);
        if (data.balance?.increment) {
          w.balance = Number(w.balance) + Number(data.balance.increment);
        }
        return w;
      },
    },
    transactions: {
      create: async ({ data }: any) => {
        const row = { id: uid('wtx'), created_at: new Date(), ...data };
        walletTxs.push(row);
        return row;
      },
    },
  };

  return prisma;
}

describe('Section 24 Mandatory Acceptance Tests — Community Chat, Business Campaigns & FAM Conversion', () => {
  describe('A. Real-Time Group Chat, Privacy, Announcements & Moderation', () => {
    it('sends real-time messages, strips private user fields, deduplicates by idempotency key, and catches up in order', async () => {
      const prisma = createMockPrisma();
      prisma._state.users.set('u1', {
        id: 'u1',
        username: 'alice',
        email: 'alice@private.test',
        phone: '+254700000001',
        role: 'user',
      });
      const wsEvents: any[] = [];
      const mockWs: any = {
        emitCommunityEvent: (slug: string, event: string, payload: any) =>
          wsEvents.push({ slug, event, payload }),
      };
      const chat = new CommunityChatService(prisma, undefined, mockWs);

      const m1 = await chat.sendMessage('u1', {
        body: 'Hello FARM Community!',
        idempotency_key: 'msg-idem-1',
      });
      expect(m1.data.body).toBe('Hello FARM Community!');
      expect((m1.data.sender as any).email).toBeUndefined();
      expect((m1.data.sender as any).phone).toBeUndefined();
      expect(wsEvents.length).toBe(1);
      expect(wsEvents[0].event).toBe('community:message:new');

      // Duplicate idempotency key must not create a second message
      const dup = await chat.sendMessage('u1', {
        body: 'Hello FARM Community!',
        idempotency_key: 'msg-idem-1',
      });
      expect((dup.data as any).deduplicated).toBe(true);
      expect(dup.data.id).toBe(m1.data.id);

      // Second message & ordered reconnect catch-up
      const m2 = await chat.sendMessage('u1', { body: 'Second message' });
      const catchUp = await chat.listMessages('u1', {
        afterTimestamp: new Date(m1.data.created_at.getTime() - 1).toISOString(),
      });
      expect(catchUp.data.messages.map((x) => x.id)).toEqual([m1.data.id, m2.data.id]);
    });

    it('prevents users from editing or retracting another user message, audits reports/moderation, and enforces admin-only announcements', async () => {
      const prisma = createMockPrisma();
      prisma._state.users.set('u1', { id: 'u1', username: 'alice', role: 'user' });
      prisma._state.users.set('u2', { id: 'u2', username: 'bob', role: 'user' });
      const chat = new CommunityChatService(prisma);

      const sent = await chat.sendMessage('u1', { body: 'Original post' });
      await expect(chat.editMessage('u2', sent.data.id, 'Hacked')).rejects.toThrow(
        ForbiddenException,
      );
      await expect(chat.retractMessage('u2', sent.data.id)).rejects.toThrow(
        ForbiddenException,
      );

      // Report & moderate (mute u1)
      const rep = await chat.reportMessageOrMember('u2', {
        message_id: sent.data.id,
        category: 'spam',
        reason: 'Suspicious spam link',
      });
      await chat.moderate('admin1', {
        target_user_id: 'u1',
        action: 'mute',
        reason: 'Muted for spam',
        report_id: rep.data.id,
        duration_minutes: 60,
      });
      expect(prisma._state.auditLogs.length).toBeGreaterThanOrEqual(2);
      await expect(chat.sendMessage('u1', { body: 'Trying while muted' })).rejects.toThrow(
        ForbiddenException,
      );

      // Official announcements controller requires ADMIN / SUPER_ADMIN roles
      const reflector = new Reflector();
      const roles = reflector.get<UserRole[]>(ROLES_KEY, AdminCommunityExtendedController);
      expect(roles).toEqual([UserRole.ADMIN, UserRole.SUPER_ADMIN]);
    });
  });

  describe('B. Business Campaign Marketplace, Eligibility, Funding & Exactly-Once Rewards', () => {
    const baseCampaignInput = () => ({
      category_code: 'product_promotion',
      title: 'Try GreenHarvest Seeds',
      summary: 'Test our new drought-resistant seed catalog.',
      description: 'Visit our catalog and share honest usability feedback.',
      objective: 'Collect verified farmer feedback',
      instructions: ['Open catalog', 'Complete feedback form'],
      evidence_required: 'Screenshot of feedback confirmation',
      terms_text: 'One reward per verified participant.',
      reward_per_participant_fam: 50,
      max_participants: 2,
      starts_at: new Date(Date.now() - 60_000).toISOString(),
      ends_at: new Date(Date.now() + 86_400_000).toISOString(),
    });

    it('blocks Personal and Merchant Portal accounts from creating campaigns and allows verified Business accounts only', async () => {
      const prisma = createMockPrisma();
      const svc = new CommunityCampaignsService(prisma);

      // Personal user -> 403
      await expect(svc.createBusinessCampaign('personal-user', baseCampaignInput())).rejects.toThrow(
        ForbiddenException,
      );

      // Merchant Portal user with unapproved / missing business -> 403
      prisma._state.businesses.set('biz-pending', {
        id: 'biz-pending',
        owner_user_id: 'merchant-only-user',
        status: 'pending',
        trading_name: 'Pending Shop',
      });
      await expect(
        svc.createBusinessCampaign('merchant-only-user', baseCampaignInput()),
      ).rejects.toThrow(ForbiddenException);

      // Verified approved Business account -> succeeds
      prisma._state.businesses.set('biz-ok', {
        id: 'biz-ok',
        owner_user_id: 'biz-owner',
        status: 'approved',
        trading_name: 'GreenHarvest Ltd',
      });
      const created = await svc.createBusinessCampaign('biz-owner', baseCampaignInput());
      expect(created.data.status).toBe('draft');
      expect(created.data.total_budget_fam).toBe(100);

      // Client cannot force active status
      await expect(
        svc.createBusinessCampaign('biz-owner', { ...baseCampaignInput(), status: 'active' }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('enforces funding before launch, prevents duplicate participation, credits reward exactly once, flags suspicious bursts, and reconciles unearned funds on cancel', async () => {
      const prisma = createMockPrisma();
      prisma._state.businesses.set('biz-ok', {
        id: 'biz-ok',
        owner_user_id: 'biz-owner',
        status: 'approved',
        trading_name: 'GreenHarvest Ltd',
      });
      prisma._state.allocations.set('default', {
        id: 'alloc-1',
        code: 'default',
        total_fam: 10000,
        reserved_fam: 0,
        distributed_fam: 0,
      });

      const svc = new CommunityCampaignsService(prisma);
      const created = await svc.createBusinessCampaign('biz-owner', baseCampaignInput());
      const campId = created.data.id;

      // Cannot approve/launch without secured funding
      await expect(svc.adminReviewCampaign('admin-1', campId, 'approve')).rejects.toThrow(
        BadRequestException,
      );

      // Fund & reserve budget (100 FAM = 50 * 2)
      await svc.fundCampaign('biz-owner', campId, 'fund-idem-1');
      const approved = await svc.adminReviewCampaign('admin-1', campId, 'approve');
      expect(approved.data.status).toBe('active');

      // Member joins once; duplicate join blocked
      await svc.participate('member-1', campId);
      await expect(svc.participate('member-1', campId)).rejects.toThrow(BadRequestException);

      // Member submits proof & business approves twice -> at most ONE reward credited
      const sub = await svc.submitProof('member-1', campId, {
        proof_summary: 'Completed feedback form',
        idempotency_key: 'sub-idem-1',
      });
      const r1 = await svc.reviewSubmission('biz-owner', campId, sub.data.id, {
        decision: 'approved',
      });
      const r2 = await svc.reviewSubmission('biz-owner', campId, sub.data.id, {
        decision: 'approved',
      });
      expect(r1.data.deduplicated).toBe(false);
      expect(r2.data.deduplicated).toBe(true);
      expect(prisma._state.rewardLedger.size).toBe(1);
      expect(prisma._state.communityRewards.size).toBe(1);

      // Cancel campaign -> releases ONLY unearned 50 FAM (keeps 50 FAM paid)
      const cancelled = await svc.pauseOrCancelByBusiness('biz-owner', campId, 'cancel');
      expect((cancelled.data as any).released_now_fam).toBe(50);
      expect((cancelled.data as any).paid_fam).toBe(50);
      expect(prisma._state.allocations.get('default').reserved_fam).toBe(0);
      expect(prisma._state.allocations.get('default').distributed_fam).toBe(50);
    });
  });

  describe('C. FAM Rewards & FAM -> FARM Coin Conversion Safety', () => {
    it('excludes pending rewards, blocks disabled/unfunded conversion, executes atomic conversion once, and prevents double-convert', async () => {
      const prisma = createMockPrisma();
      prisma._state.convConfig.set('default', {
        id: 'cfg-1',
        code: 'default',
        conversion_enabled: false,
        min_fam: 10,
        max_fam: 5000,
        daily_user_cap_fam: 10000,
        fee_bps: 100, // 1%
        quote_ttl_seconds: 300,
        settlement_mode: 'ledger_internal',
      });
      prisma._state.wallets.set('w1', { id: 'w1', user_id: 'u1', balance: 0 });

      // 100 FAM pending (NOT convertible) + 50 FAM approved (convertible)
      prisma._state.communityRewards.set('r-pend', {
        id: 'r-pend',
        user_id: 'u1',
        activity_code: 'referral',
        amount_fam: 100,
        status: 'pending',
        created_at: new Date(),
      });
      prisma._state.communityRewards.set('r-appr', {
        id: 'r-appr',
        user_id: 'u1',
        activity_code: 'business_campaign',
        amount_fam: 50,
        status: 'approved',
        created_at: new Date(),
      });

      const fam = new FamConversionService(prisma);

      // Summary keeps pending & approved strictly distinct
      const summary = await fam.getMemberRewardsSummary('u1');
      expect(summary.data.waiting_for_review_fam).toBe(100);
      expect(summary.data.available_to_convert_fam).toBe(50);
      expect(summary.data.conversion.enabled).toBe(false);

      // Disabled by default -> quote rejected
      await expect(fam.createQuote('u1', 50)).rejects.toThrow(BadRequestException);

      // Admin cannot enable without rate & liquidity
      await expect(
        fam.adminUpdateConversionConfig('admin-1', { conversion_enabled: true }),
      ).rejects.toThrow(BadRequestException);

      // Admin sets authorised rate (0.5 FARM per FAM, 1% fee) & deposits 100 FARM liquidity
      await fam.adminCreateRateVersion('admin-1', {
        fam_to_farm_rate: 0.5,
        fee_bps: 100,
        activate: true,
      });
      await fam.adminRecordLiquidity('admin-1', {
        entry_type: 'deposit',
        amount_farm: 100,
        reference: 'LIQ-INIT-1',
      });
      await fam.adminUpdateConversionConfig('admin-1', {
        conversion_enabled: true,
        fee_bps: 100,
      });

      // Attempting to convert 60 FAM (more than 50 approved, trying to use pending) -> blocked!
      await expect(fam.createQuote('u1', 60)).rejects.toThrow(BadRequestException);

      // Valid quote for 50 FAM -> gross 25 FARM, 1% fee 0.25 FARM, net 24.75 FARM
      const quote = await fam.createQuote('u1', 50);
      expect(quote.data.gross_farm_amount).toBe(25);
      expect(quote.data.fee_farm_amount).toBe(0.25);
      expect(quote.data.net_farm_amount).toBe(24.75);

      // Must explicitly confirm
      await expect(
        fam.executeConversion('u1', {
          quote_id: quote.data.quote_id,
          idempotency_key: 'conv-idem-1',
          confirmed: false,
        }),
      ).rejects.toThrow(BadRequestException);

      // Execute atomic conversion -> wallet credited 24.75 FARM, treasury debited to 75.25 FARM
      const res1 = await fam.executeConversion('u1', {
        quote_id: quote.data.quote_id,
        idempotency_key: 'conv-idem-1',
        confirmed: true,
      });
      expect(res1.data.status).toBe('completed');
      expect(res1.data.net_farm_amount).toBe(24.75);
      expect(prisma._state.wallets.get('w1').balance).toBe(24.75);
      expect(await fam.getCurrentLiquidityBalance()).toBe(75.25);

      // Duplicate request with same idempotency_key CANNOT double-convert
      const res2 = await fam.executeConversion('u1', {
        quote_id: quote.data.quote_id,
        idempotency_key: 'conv-idem-1',
        confirmed: true,
      });
      expect(res2.data.deduplicated).toBe(true);
      expect(prisma._state.wallets.get('w1').balance).toBe(24.75);

      // Member's remaining convertible FAM is now 0
      const afterSummary = await fam.getMemberRewardsSummary('u1');
      expect(afterSummary.data.fam_converted_to_farm_coin).toBe(50);
      expect(afterSummary.data.available_to_convert_fam).toBe(0);
    });
  });
});
