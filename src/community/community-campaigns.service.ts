import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { randomUUID } from 'crypto';

const num = (v: unknown) => Number(v ?? 0);

const PROHIBITED_PATTERNS = [
  /\b(password|passcode|otp|one[-\s]?time\s+code|auth\s+code|seed\s+phrase|private\s+key)\b/i,
  /\b(fake\s+review|fake\s+testimonial|fake\s+follower|fake\s+like|buy\s+followers)\b/i,
  /\b(unsolicited\s+spam|mass\s+spam)\b/i,
];

function checkPolicyCompliance(fields: Array<string | undefined | null>) {
  for (const field of fields) {
    if (!field) continue;
    for (const pattern of PROHIBITED_PATTERNS) {
      if (pattern.test(field)) {
        throw new BadRequestException(
          'Campaign content violates FARM prohibited task policy (no fake reviews/engagement, spam, or third-party credentials/OTPs).',
        );
      }
    }
  }
}

function validateOptionalHttpsUrl(raw?: string | null): string | null {
  if (!raw || !raw.trim()) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new BadRequestException('URL must be a valid HTTPS URL.');
  }
  if (parsed.protocol !== 'https:') {
    throw new BadRequestException('URL must use HTTPS.');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    host.startsWith('169.254.')
  ) {
    throw new BadRequestException('URL host is not allowed.');
  }
  return parsed.toString();
}

export interface VerifiedBusinessContext {
  businessId: string;
  businessName: string;
  role: string;
}

@Injectable()
export class CommunityCampaignsService {
  private readonly logger = new Logger(CommunityCampaignsService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Strictly verifies that the caller acts for an APPROVED registered Business
   * account. Personal accounts and Merchant Portal accounts without an approved
   * Business account are explicitly rejected with 403 Forbidden.
   */
  async resolveVerifiedBusiness(
    userId: string,
  ): Promise<VerifiedBusinessContext> {
    const owned = await this.prisma.businesses.findUnique({
      where: { owner_user_id: userId },
      select: {
        id: true,
        status: true,
        legal_name: true,
        trading_name: true,
      },
    });
    if (owned && owned.status === 'approved') {
      return {
        businessId: owned.id,
        businessName:
          owned.trading_name || owned.legal_name || 'Verified Business',
        role: 'owner',
      };
    }

    const membership = await this.prisma.business_members.findFirst({
      where: {
        user_id: userId,
        is_active: true,
        business: { status: 'approved' },
      },
      include: {
        business: {
          select: {
            id: true,
            status: true,
            legal_name: true,
            trading_name: true,
          },
        },
      },
      orderBy: { created_at: 'asc' },
    });
    if (membership?.business) {
      return {
        businessId: membership.business.id,
        businessName:
          membership.business.trading_name ||
          membership.business.legal_name ||
          'Verified Business',
        role: membership.role,
      };
    }

    throw new ForbiddenException(
      'Only eligible verified registered Business accounts can manage campaigns. Personal and Merchant Portal accounts do not automatically have Business campaign privileges.',
    );
  }

  private async audit(
    actorUserId: string,
    campaignId: string | null,
    entityType: string,
    entityId: string | null,
    action: string,
    before: unknown,
    after: unknown,
  ) {
    const j = (v: unknown) =>
      v == null
        ? Prisma.JsonNull
        : (JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue);
    await this.prisma.campaign_audit_logs.create({
      data: {
        actor_user_id: actorUserId,
        campaign_id: campaignId,
        entity_type: entityType,
        entity_id: entityId,
        action,
        before_json: j(before),
        after_json: j(after),
      },
    });
  }

  private async notify(
    userId: string,
    title: string,
    message: string,
    metadata?: Record<string, unknown>,
  ) {
    try {
      await this.prisma.notifications.create({
        data: {
          user_id: userId,
          type: 'system',
          title: title.slice(0, 200),
          body: message.slice(0, 1000),
          metadata: (metadata ?? {}) as Prisma.InputJsonValue,
        },
      });
    } catch (e) {
      this.logger.warn(`Campaign notification skipped: ${String(e)}`);
    }
  }

  async listCategories() {
    const rows = await this.prisma.campaign_categories.findMany({
      where: { active: true },
      orderBy: [{ sort_order: 'asc' }, { name: 'asc' }],
    });
    return { data: rows };
  }

  private async enrichBusinessNames(businessIds: string[]) {
    const unique = Array.from(new Set(businessIds));
    if (unique.length === 0) return new Map<string, string>();
    const rows = await this.prisma.businesses.findMany({
      where: { id: { in: unique } },
      select: { id: true, trading_name: true, legal_name: true },
    });
    return new Map(
      rows.map((b) => [
        b.id,
        b.trading_name || b.legal_name || 'Verified Business',
      ]),
    );
  }

  async listMarketplaceCampaigns(query: {
    q?: string;
    category?: string;
    sort?: string;
    availableOnly?: boolean;
  }) {
    const now = new Date();
    const where: Prisma.business_campaignsWhereInput = {
      status: 'active',
      starts_at: { lte: now },
      ends_at: { gt: now },
    };
    if (query.category?.trim()) {
      where.category_code = query.category.trim();
    }
    if (query.q?.trim()) {
      const term = query.q.trim().slice(0, 80);
      where.OR = [
        { title: { contains: term, mode: 'insensitive' } },
        { summary: { contains: term, mode: 'insensitive' } },
        { description: { contains: term, mode: 'insensitive' } },
      ];
    }

    let orderBy: Prisma.business_campaignsOrderByWithRelationInput = {
      created_at: 'desc',
    };
    if (query.sort === 'reward_desc') {
      orderBy = { reward_per_participant_fam: 'desc' };
    } else if (query.sort === 'ending_soon') {
      orderBy = { ends_at: 'asc' };
    }

    const rows = await this.prisma.business_campaigns.findMany({
      where,
      orderBy,
      take: 100,
    });

    const filtered = rows.filter((c) => {
      const availableSlots = Math.max(
        0,
        c.max_participants - c.approved_participants_count,
      );
      if (query.availableOnly !== false && availableSlots <= 0) return false;
      return true;
    });

    const bizNames = await this.enrichBusinessNames(
      filtered.map((c) => c.business_id),
    );

    return {
      data: filtered.map((c) => ({
        id: c.id,
        business_id: c.business_id,
        business_name: bizNames.get(c.business_id) ?? 'Verified Business',
        verified_business: true,
        category_code: c.category_code,
        title: c.title,
        summary: c.summary,
        banner_url: c.banner_url,
        reward_per_participant_fam: num(c.reward_per_participant_fam),
        max_participants: c.max_participants,
        approved_participants_count: c.approved_participants_count,
        available_slots: Math.max(
          0,
          c.max_participants - c.approved_participants_count,
        ),
        is_sponsored: c.is_sponsored,
        starts_at: c.starts_at,
        ends_at: c.ends_at,
        submission_deadline: c.submission_deadline,
        status: c.status,
      })),
    };
  }

  async getCampaignDetail(campaignId: string, userId?: string) {
    const c = await this.prisma.business_campaigns.findUnique({
      where: { id: campaignId },
    });
    if (!c) throw new NotFoundException('Campaign not found.');

    const bizNames = await this.enrichBusinessNames([c.business_id]);
    let myParticipation: Awaited<
      ReturnType<typeof this.prisma.campaign_participants.findUnique>
    > = null;
    let mySubmission: Awaited<
      ReturnType<typeof this.prisma.campaign_submissions.findFirst>
    > = null;
    if (userId) {
      myParticipation = await this.prisma.campaign_participants.findUnique({
        where: { campaign_id_user_id: { campaign_id: c.id, user_id: userId } },
      });
      if (myParticipation) {
        mySubmission = await this.prisma.campaign_submissions.findFirst({
          where: { campaign_id: c.id, user_id: userId },
          orderBy: { created_at: 'desc' },
        });
      }
    }

    const now = new Date();
    const availableSlots = Math.max(
      0,
      c.max_participants - c.approved_participants_count,
    );
    const joinable =
      c.status === 'active' &&
      c.starts_at <= now &&
      c.ends_at > now &&
      availableSlots > 0;

    return {
      data: {
        ...c,
        business_name: bizNames.get(c.business_id) ?? 'Verified Business',
        verified_business: true,
        reward_per_participant_fam: num(c.reward_per_participant_fam),
        total_budget_fam: num(c.total_budget_fam),
        platform_fee_fam: num(c.platform_fee_fam),
        reserved_fam: num(c.reserved_fam),
        paid_fam: num(c.paid_fam),
        released_fam: num(c.released_fam),
        remaining_budget_fam: Math.max(
          0,
          num(c.reserved_fam) - num(c.paid_fam) - num(c.released_fam),
        ),
        available_slots: availableSlots,
        joinable,
        my_participation: myParticipation,
        my_submission: mySubmission,
      },
    };
  }

  async participate(userId: string, campaignId: string) {
    const c = await this.prisma.business_campaigns.findUnique({
      where: { id: campaignId },
    });
    if (!c) throw new NotFoundException('Campaign not found.');

    const now = new Date();
    if (c.status !== 'active' || c.starts_at > now || c.ends_at <= now) {
      throw new BadRequestException(
        'This campaign is not currently open for participation.',
      );
    }
    if (c.approved_participants_count >= c.max_participants) {
      throw new BadRequestException(
        'This campaign has reached its participant cap.',
      );
    }

    const existing = await this.prisma.campaign_participants.findUnique({
      where: {
        campaign_id_user_id: { campaign_id: campaignId, user_id: userId },
      },
    });
    if (existing && !c.allow_repeat_participation) {
      throw new BadRequestException('You have already joined this campaign.');
    }
    if (existing) {
      return { data: existing };
    }

    // Suspicious participation check: >5 campaign joins in the last 10 minutes
    const recentJoins = await this.prisma.campaign_participants.count({
      where: {
        user_id: userId,
        joined_at: { gte: new Date(Date.now() - 10 * 60_000) },
      },
    });
    const flagged = recentJoins >= 5;

    const participant = await this.prisma.campaign_participants.create({
      data: {
        campaign_id: campaignId,
        user_id: userId,
        status: 'in_progress',
        flagged_suspicious: flagged,
        flag_reason: flagged
          ? 'High-frequency campaign participation burst detected'
          : null,
      },
    });

    await this.notify(
      userId,
      'Campaign joined',
      `You joined "${c.title}". Complete the instructions and submit proof before the deadline.`,
      { campaign_id: c.id },
    );

    return { data: participant };
  }

  async submitProof(
    userId: string,
    campaignId: string,
    input: {
      notes?: string;
      proof_summary?: string;
      idempotency_key?: string;
      evidence?: Array<{
        evidence_type: string;
        url?: string;
        mime_type?: string;
        size_bytes?: number;
        caption?: string;
      }>;
    },
  ) {
    const c = await this.prisma.business_campaigns.findUnique({
      where: { id: campaignId },
    });
    if (!c) throw new NotFoundException('Campaign not found.');

    const now = new Date();
    const deadline = c.submission_deadline ?? c.ends_at;
    if (c.status !== 'active' || deadline <= now) {
      throw new BadRequestException(
        'Submissions are closed for this campaign.',
      );
    }

    const idemKey = input.idempotency_key?.trim().slice(0, 128) || undefined;
    if (idemKey) {
      const existing = await this.prisma.campaign_submissions.findUnique({
        where: { idempotency_key: idemKey },
      });
      if (existing) return { data: existing };
    }

    const participant = await this.prisma.campaign_participants.findUnique({
      where: {
        campaign_id_user_id: { campaign_id: campaignId, user_id: userId },
      },
    });
    if (!participant) {
      throw new BadRequestException(
        'Join the campaign before submitting proof.',
      );
    }

    const prior = await this.prisma.campaign_submissions.findFirst({
      where: { campaign_id: campaignId, user_id: userId },
      orderBy: { created_at: 'desc' },
    });
    if (
      prior &&
      prior.status !== 'changes_requested' &&
      !c.allow_repeat_participation
    ) {
      throw new BadRequestException(
        `You already have a submission in status: ${prior.status}.`,
      );
    }

    const evidenceItems = Array.isArray(input.evidence)
      ? input.evidence.slice(0, 6).map((e) => ({
          evidence_type: [
            'image',
            'video',
            'link',
            'document',
            'text',
          ].includes(e.evidence_type)
            ? e.evidence_type
            : 'link',
          url: validateOptionalHttpsUrl(e.url),
          mime_type: e.mime_type?.slice(0, 100) ?? null,
          size_bytes:
            typeof e.size_bytes === 'number' && e.size_bytes > 0
              ? Math.floor(e.size_bytes)
              : null,
          caption: e.caption?.trim().slice(0, 500) ?? null,
        }))
      : [];

    const created = await this.prisma.$transaction(async (tx) => {
      const sub = await tx.campaign_submissions.create({
        data: {
          campaign_id: campaignId,
          participant_id: participant.id,
          user_id: userId,
          status: 'submitted',
          notes: input.notes?.trim().slice(0, 3000) ?? null,
          proof_summary: input.proof_summary?.trim().slice(0, 1500) ?? null,
          idempotency_key: idemKey ?? null,
          flagged_suspicious: participant.flagged_suspicious,
          flag_reason: participant.flag_reason,
        },
      });
      if (evidenceItems.length > 0) {
        await tx.campaign_submission_evidence.createMany({
          data: evidenceItems.map((ev) => ({
            submission_id: sub.id,
            ...ev,
          })),
        });
      }
      await tx.campaign_participants.update({
        where: { id: participant.id },
        data: { status: 'submitted' },
      });
      return sub;
    });

    await this.notify(
      userId,
      'Submission received',
      `Your proof for "${c.title}" was submitted and is awaiting review.`,
      { campaign_id: c.id, submission_id: created.id },
    );

    return { data: created };
  }

  async myCampaigns(userId: string) {
    const parts = await this.prisma.campaign_participants.findMany({
      where: { user_id: userId },
      orderBy: { joined_at: 'desc' },
      take: 100,
    });
    const campIds = parts.map((p) => p.campaign_id);
    const [campaigns, submissions] = await Promise.all([
      campIds.length
        ? this.prisma.business_campaigns.findMany({
            where: { id: { in: campIds } },
          })
        : Promise.resolve([]),
      campIds.length
        ? this.prisma.campaign_submissions.findMany({
            where: { user_id: userId, campaign_id: { in: campIds } },
            orderBy: { created_at: 'desc' },
          })
        : Promise.resolve([]),
    ]);
    const campMap = new Map<string, (typeof campaigns)[number]>();
    for (const c of campaigns) campMap.set(c.id, c);
    const subMap = new Map<string, (typeof submissions)[number]>();
    for (const s of submissions) {
      if (!subMap.has(s.campaign_id)) subMap.set(s.campaign_id, s);
    }

    return {
      data: parts.map((p) => {
        const c = campMap.get(p.campaign_id);
        const s = subMap.get(p.campaign_id);
        return {
          participant_id: p.id,
          campaign_id: p.campaign_id,
          title: c?.title ?? 'Campaign',
          status: s?.status ?? p.status,
          campaign_status: c?.status ?? 'unknown',
          reward_per_participant_fam: num(c?.reward_per_participant_fam),
          joined_at: p.joined_at,
          submission_id: s?.id ?? null,
          review_note: s?.review_note ?? null,
        };
      }),
    };
  }

  async disputeSubmission(
    userId: string,
    submissionId: string,
    reasonRaw: string,
  ) {
    const reason = reasonRaw?.trim().slice(0, 1500);
    if (!reason) throw new BadRequestException('Dispute reason is required.');
    const sub = await this.prisma.campaign_submissions.findUnique({
      where: { id: submissionId },
    });
    if (!sub || sub.user_id !== userId) {
      throw new NotFoundException('Submission not found.');
    }
    if (sub.status !== 'rejected') {
      throw new BadRequestException(
        'Only rejected submissions can be disputed.',
      );
    }
    const dispute = await this.prisma.$transaction(async (tx) => {
      await tx.campaign_submissions.update({
        where: { id: submissionId },
        data: { status: 'disputed' },
      });
      await tx.campaign_participants.update({
        where: { id: sub.participant_id },
        data: { status: 'disputed' },
      });
      return tx.campaign_disputes.create({
        data: {
          campaign_id: sub.campaign_id,
          submission_id: submissionId,
          user_id: userId,
          reason,
        },
      });
    });
    return { data: dispute };
  }

  // ==========================================================================
  // Business Campaign Manager (Verified Registered Business Accounts ONLY)
  // ==========================================================================

  async businessDashboard(userId: string) {
    const biz = await this.resolveVerifiedBusiness(userId);
    const campaigns = await this.prisma.business_campaigns.findMany({
      where: { business_id: biz.businessId },
      orderBy: { created_at: 'desc' },
      take: 100,
    });
    const campIds = campaigns.map((c) => c.id);
    const [pendingSubmissions, totalParticipants] = await Promise.all([
      campIds.length
        ? this.prisma.campaign_submissions.count({
            where: {
              campaign_id: { in: campIds },
              status: { in: ['submitted', 'under_review'] },
            },
          })
        : Promise.resolve(0),
      campIds.length
        ? this.prisma.campaign_participants.count({
            where: { campaign_id: { in: campIds } },
          })
        : Promise.resolve(0),
    ]);

    const totals = campaigns.reduce(
      (acc, c) => {
        acc.total_budget_fam += num(c.total_budget_fam);
        acc.reserved_fam += num(c.reserved_fam);
        acc.paid_fam += num(c.paid_fam);
        acc.released_fam += num(c.released_fam);
        return acc;
      },
      { total_budget_fam: 0, reserved_fam: 0, paid_fam: 0, released_fam: 0 },
    );

    return {
      data: {
        business: biz,
        summary: {
          ...totals,
          remaining_budget_fam: Math.max(
            0,
            totals.reserved_fam - totals.paid_fam - totals.released_fam,
          ),
          total_participants: totalParticipants,
          submissions_awaiting_review: pendingSubmissions,
        },
        campaigns: campaigns.map((c) => ({
          ...c,
          reward_per_participant_fam: num(c.reward_per_participant_fam),
          total_budget_fam: num(c.total_budget_fam),
          platform_fee_fam: num(c.platform_fee_fam),
          reserved_fam: num(c.reserved_fam),
          paid_fam: num(c.paid_fam),
          released_fam: num(c.released_fam),
        })),
      },
    };
  }

  async createBusinessCampaign(
    userId: string,
    input: {
      category_code: string;
      title: string;
      summary: string;
      description: string;
      objective: string;
      instructions?: string[];
      eligibility_text?: string;
      evidence_required: string;
      banner_url?: string;
      support_contact?: string;
      terms_text: string;
      privacy_notice?: string;
      reward_per_participant_fam: number;
      max_participants: number;
      starts_at: string;
      ends_at: string;
      submission_deadline?: string;
      allow_repeat_participation?: boolean;
      status?: string;
    },
  ) {
    const biz = await this.resolveVerifiedBusiness(userId);
    if (input.status && input.status !== 'draft') {
      throw new ForbiddenException(
        'Campaigns cannot be activated or given a non-draft status from the client.',
      );
    }

    const cat = await this.prisma.campaign_categories.findUnique({
      where: { code: input.category_code },
    });
    if (!cat || !cat.active) {
      throw new BadRequestException('Invalid or inactive campaign category.');
    }

    const title = input.title?.trim().slice(0, 160);
    const summary = input.summary?.trim().slice(0, 400);
    const description = input.description?.trim().slice(0, 5000);
    const objective = input.objective?.trim().slice(0, 1000);
    const evidenceRequired = input.evidence_required?.trim().slice(0, 1500);
    const termsText = input.terms_text?.trim().slice(0, 4000);
    if (
      !title ||
      !summary ||
      !description ||
      !objective ||
      !evidenceRequired ||
      !termsText
    ) {
      throw new BadRequestException(
        'Title, summary, description, objective, evidence required, and terms are required.',
      );
    }

    checkPolicyCompliance([
      title,
      summary,
      description,
      objective,
      evidenceRequired,
      termsText,
      ...(Array.isArray(input.instructions) ? input.instructions : []),
    ]);

    const reward = Number(input.reward_per_participant_fam);
    const maxParticipants = Math.floor(Number(input.max_participants));
    if (!Number.isFinite(reward) || reward <= 0) {
      throw new BadRequestException(
        'Reward per participant must be greater than 0 FAM.',
      );
    }
    if (
      !Number.isFinite(maxParticipants) ||
      maxParticipants < 1 ||
      maxParticipants > 1_000_000
    ) {
      throw new BadRequestException('Maximum participants must be at least 1.');
    }

    const startsAt = new Date(input.starts_at);
    const endsAt = new Date(input.ends_at);
    if (
      Number.isNaN(startsAt.getTime()) ||
      Number.isNaN(endsAt.getTime()) ||
      endsAt <= startsAt
    ) {
      throw new BadRequestException('ends_at must be after starts_at.');
    }

    const totalBudget = Number((reward * maxParticipants).toFixed(6));
    const platformFee = 0;

    const created = await this.prisma.business_campaigns.create({
      data: {
        business_id: biz.businessId,
        created_by_user_id: userId,
        category_code: cat.code,
        title,
        summary,
        description,
        objective,
        instructions_json: Array.isArray(input.instructions)
          ? input.instructions.map((s) => String(s).trim()).filter(Boolean)
          : [],
        eligibility_text: input.eligibility_text?.trim().slice(0, 1500) ?? null,
        evidence_required: evidenceRequired,
        banner_url: validateOptionalHttpsUrl(input.banner_url),
        support_contact: input.support_contact?.trim().slice(0, 255) ?? null,
        terms_text: termsText,
        privacy_notice: input.privacy_notice?.trim().slice(0, 2000) ?? null,
        reward_per_participant_fam: reward,
        max_participants: maxParticipants,
        total_budget_fam: totalBudget,
        platform_fee_fam: platformFee,
        allow_repeat_participation: Boolean(input.allow_repeat_participation),
        starts_at: startsAt,
        ends_at: endsAt,
        submission_deadline: input.submission_deadline
          ? new Date(input.submission_deadline)
          : endsAt,
        status: 'draft',
      },
    });

    await this.audit(
      userId,
      created.id,
      'business_campaign',
      created.id,
      'created',
      null,
      {
        status: created.status,
        total_budget_fam: totalBudget,
      },
    );

    return {
      data: {
        ...created,
        reward_per_participant_fam: num(created.reward_per_participant_fam),
        total_budget_fam: num(created.total_budget_fam),
        platform_fee_fam: num(created.platform_fee_fam),
      },
    };
  }

  async updateBusinessCampaign(
    userId: string,
    campaignId: string,
    input: Record<string, unknown>,
  ) {
    const biz = await this.resolveVerifiedBusiness(userId);
    const existing = await this.prisma.business_campaigns.findUnique({
      where: { id: campaignId },
    });
    if (!existing || existing.business_id !== biz.businessId) {
      throw new NotFoundException('Campaign not found.');
    }
    if (input.status !== undefined) {
      throw new ForbiddenException(
        'Campaign status transitions must use dedicated lifecycle endpoints.',
      );
    }
    if (!['draft', 'rejected', 'pending_funding'].includes(existing.status)) {
      throw new BadRequestException(
        'Only draft, rejected, or pending_funding campaigns can be edited.',
      );
    }

    const reward =
      input.reward_per_participant_fam !== undefined
        ? Number(input.reward_per_participant_fam)
        : num(existing.reward_per_participant_fam);
    const maxParticipants =
      input.max_participants !== undefined
        ? Math.floor(Number(input.max_participants))
        : existing.max_participants;
    if (!Number.isFinite(reward) || reward <= 0 || maxParticipants < 1) {
      throw new BadRequestException('Invalid reward or max_participants.');
    }
    const totalBudget = Number((reward * maxParticipants).toFixed(6));

    const updated = await this.prisma.business_campaigns.update({
      where: { id: campaignId },
      data: {
        title:
          typeof input.title === 'string'
            ? input.title.trim().slice(0, 160)
            : undefined,
        summary:
          typeof input.summary === 'string'
            ? input.summary.trim().slice(0, 400)
            : undefined,
        description:
          typeof input.description === 'string'
            ? input.description.trim().slice(0, 5000)
            : undefined,
        objective:
          typeof input.objective === 'string'
            ? input.objective.trim().slice(0, 1000)
            : undefined,
        terms_text:
          typeof input.terms_text === 'string'
            ? input.terms_text.trim().slice(0, 4000)
            : undefined,
        reward_per_participant_fam: reward,
        max_participants: maxParticipants,
        total_budget_fam: totalBudget,
      },
    });

    await this.audit(
      userId,
      campaignId,
      'business_campaign',
      campaignId,
      'updated',
      existing,
      updated,
    );
    return { data: updated };
  }

  async submitForReview(userId: string, campaignId: string) {
    const biz = await this.resolveVerifiedBusiness(userId);
    const c = await this.prisma.business_campaigns.findUnique({
      where: { id: campaignId },
    });
    if (!c || c.business_id !== biz.businessId) {
      throw new NotFoundException('Campaign not found.');
    }
    if (!['draft', 'rejected'].includes(c.status)) {
      throw new BadRequestException(
        `Cannot submit campaign from status ${c.status}.`,
      );
    }
    const nextStatus =
      num(c.reserved_fam) >= num(c.total_budget_fam)
        ? 'pending_admin_approval'
        : 'pending_funding';
    const updated = await this.prisma.business_campaigns.update({
      where: { id: campaignId },
      data: { status: nextStatus },
    });
    await this.audit(
      userId,
      campaignId,
      'business_campaign',
      campaignId,
      'submitted_for_review',
      { status: c.status },
      { status: nextStatus },
    );
    return { data: updated };
  }

  async fundCampaign(
    userId: string,
    campaignId: string,
    idempotencyKeyRaw?: string,
  ) {
    const biz = await this.resolveVerifiedBusiness(userId);
    const c = await this.prisma.business_campaigns.findUnique({
      where: { id: campaignId },
    });
    if (!c || c.business_id !== biz.businessId) {
      throw new NotFoundException('Campaign not found.');
    }
    if (
      !['draft', 'pending_funding', 'submitted_for_review'].includes(c.status)
    ) {
      throw new BadRequestException(
        `Campaign cannot be funded in status ${c.status}.`,
      );
    }

    const idemKey =
      idempotencyKeyRaw?.trim().slice(0, 128) || `fund:${campaignId}`;

    const existingRes =
      await this.prisma.campaign_budget_reservations.findUnique({
        where: { idempotency_key: idemKey },
      });
    if (existingRes) {
      return { data: { reservation: existingRes, deduplicated: true } };
    }

    const requiredFam = num(c.total_budget_fam);
    if (requiredFam <= 0) {
      throw new BadRequestException(
        'Campaign budget must be greater than 0 FAM.',
      );
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const existingActive = await tx.campaign_budget_reservations.findFirst({
        where: { campaign_id: campaignId, status: 'active' },
      });
      if (existingActive) {
        throw new BadRequestException('Campaign budget is already reserved.');
      }

      const alloc = await tx.community_fam_allocations.findUnique({
        where: { code: 'default' },
      });
      if (alloc) {
        const remaining =
          num(alloc.total_fam) -
          num(alloc.reserved_fam) -
          num(alloc.distributed_fam);
        if (requiredFam > remaining) {
          throw new BadRequestException(
            'Insufficient remaining FAM allocation to reserve this campaign budget.',
          );
        }
        await tx.community_fam_allocations.update({
          where: { code: 'default' },
          data: { reserved_fam: num(alloc.reserved_fam) + requiredFam },
        });
      }

      const reservation = await tx.campaign_budget_reservations.create({
        data: {
          campaign_id: campaignId,
          business_id: biz.businessId,
          amount_fam: requiredFam,
          status: 'active',
          idempotency_key: idemKey,
          created_by_user_id: userId,
        },
      });

      const updatedCampaign = await tx.business_campaigns.update({
        where: { id: campaignId },
        data: {
          reserved_fam: requiredFam,
          status: 'pending_admin_approval',
        },
      });

      return { reservation, campaign: updatedCampaign };
    });

    await this.audit(
      userId,
      campaignId,
      'campaign_budget_reservation',
      result.reservation.id,
      'funded_and_reserved',
      null,
      {
        amount_fam: requiredFam,
        status: result.campaign.status,
      },
    );

    return { data: result };
  }

  async pauseOrCancelByBusiness(
    userId: string,
    campaignId: string,
    action: 'pause' | 'cancel',
  ) {
    const biz = await this.resolveVerifiedBusiness(userId);
    const c = await this.prisma.business_campaigns.findUnique({
      where: { id: campaignId },
    });
    if (!c || c.business_id !== biz.businessId) {
      throw new NotFoundException('Campaign not found.');
    }

    if (action === 'pause') {
      if (c.status !== 'active') {
        throw new BadRequestException('Only active campaigns can be paused.');
      }
      const updated = await this.prisma.business_campaigns.update({
        where: { id: campaignId },
        data: { status: 'paused_by_business' },
      });
      await this.audit(
        userId,
        campaignId,
        'business_campaign',
        campaignId,
        'paused_by_business',
        { status: c.status },
        { status: updated.status },
      );
      return { data: updated };
    }

    return this.reconcileAndCloseCampaign(userId, campaignId, 'cancelled');
  }

  async reconcileAndCloseCampaign(
    actorUserId: string,
    campaignId: string,
    finalStatus: 'cancelled' | 'expired' | 'completed',
  ) {
    const c = await this.prisma.business_campaigns.findUnique({
      where: { id: campaignId },
    });
    if (!c) throw new NotFoundException('Campaign not found.');
    if (['cancelled', 'expired', 'completed'].includes(c.status)) {
      return { data: c };
    }

    const reserved = num(c.reserved_fam);
    const paid = num(c.paid_fam);
    const alreadyReleased = num(c.released_fam);
    const unearnedToRelease = Math.max(
      0,
      Number((reserved - paid - alreadyReleased).toFixed(6)),
    );

    const updated = await this.prisma.$transaction(async (tx) => {
      if (unearnedToRelease > 0) {
        await tx.campaign_budget_reservations.updateMany({
          where: { campaign_id: campaignId, status: 'active' },
          data: {
            released_fam: alreadyReleased + unearnedToRelease,
            status: paid > 0 ? 'partially_released' : 'released',
          },
        });
        const alloc = await tx.community_fam_allocations.findUnique({
          where: { code: 'default' },
        });
        if (alloc) {
          await tx.community_fam_allocations.update({
            where: { code: 'default' },
            data: {
              reserved_fam: Math.max(
                0,
                num(alloc.reserved_fam) - unearnedToRelease,
              ),
            },
          });
        }
      }
      return tx.business_campaigns.update({
        where: { id: campaignId },
        data: {
          status: finalStatus,
          released_fam: alreadyReleased + unearnedToRelease,
        },
      });
    });

    await this.audit(
      actorUserId,
      campaignId,
      'business_campaign',
      campaignId,
      `reconciled_${finalStatus}`,
      {
        status: c.status,
        reserved_fam: reserved,
        paid_fam: paid,
      },
      {
        status: finalStatus,
        released_fam: alreadyReleased + unearnedToRelease,
        paid_fam: paid,
      },
    );

    return {
      data: {
        ...updated,
        released_now_fam: unearnedToRelease,
        paid_fam: paid,
      },
    };
  }

  async listBusinessCampaignSubmissions(userId: string, campaignId: string) {
    const biz = await this.resolveVerifiedBusiness(userId);
    const c = await this.prisma.business_campaigns.findUnique({
      where: { id: campaignId },
    });
    if (!c || c.business_id !== biz.businessId) {
      throw new NotFoundException('Campaign not found.');
    }
    const submissions = await this.prisma.campaign_submissions.findMany({
      where: { campaign_id: campaignId },
      orderBy: { created_at: 'desc' },
      take: 200,
    });
    const subIds = submissions.map((s) => s.id);
    const evidence = subIds.length
      ? await this.prisma.campaign_submission_evidence.findMany({
          where: { submission_id: { in: subIds } },
        })
      : [];
    const evMap = new Map<string, typeof evidence>();
    for (const e of evidence) {
      const list = evMap.get(e.submission_id) ?? [];
      list.push(e);
      evMap.set(e.submission_id, list);
    }
    return {
      data: submissions.map((s) => ({
        ...s,
        evidence: evMap.get(s.id) ?? [],
      })),
    };
  }

  async reviewSubmission(
    reviewerUserId: string,
    campaignId: string,
    submissionId: string,
    input: {
      decision: 'approved' | 'rejected' | 'changes_requested';
      reason?: string;
    },
    isAdminOverride = false,
  ) {
    if (!isAdminOverride) {
      const biz = await this.resolveVerifiedBusiness(reviewerUserId);
      const ownedCamp = await this.prisma.business_campaigns.findUnique({
        where: { id: campaignId },
      });
      if (!ownedCamp || ownedCamp.business_id !== biz.businessId) {
        throw new NotFoundException('Campaign not found.');
      }
    }

    const decision = input.decision;
    if (!['approved', 'rejected', 'changes_requested'].includes(decision)) {
      throw new BadRequestException('Invalid review decision.');
    }
    if (
      (decision === 'rejected' || decision === 'changes_requested') &&
      !input.reason?.trim()
    ) {
      throw new BadRequestException(
        'A reason is required when rejecting or requesting changes.',
      );
    }

    const sub = await this.prisma.campaign_submissions.findUnique({
      where: { id: submissionId },
    });
    if (!sub || sub.campaign_id !== campaignId) {
      throw new NotFoundException('Submission not found.');
    }

    // Idempotent guard: if already credited on approval, return existing ledger without double-crediting
    if (decision === 'approved' && sub.status === 'reward_credited') {
      const existingLedger =
        await this.prisma.campaign_reward_ledger.findUnique({
          where: { submission_id: submissionId },
        });
      return {
        data: { submission: sub, reward: existingLedger, deduplicated: true },
      };
    }

    if (['reward_credited', 'approved'].includes(sub.status)) {
      throw new BadRequestException(
        'This submission has already been approved.',
      );
    }

    const reason = input.reason?.trim().slice(0, 1000) ?? null;

    if (decision !== 'approved') {
      const updated = await this.prisma.$transaction(async (tx) => {
        await tx.campaign_reviews.create({
          data: {
            submission_id: submissionId,
            reviewer_user_id: reviewerUserId,
            decision,
            reason,
          },
        });
        await tx.campaign_participants.update({
          where: { id: sub.participant_id },
          data: { status: decision },
        });
        return tx.campaign_submissions.update({
          where: { id: submissionId },
          data: {
            status: decision,
            reviewed_by_user_id: reviewerUserId,
            reviewed_at: new Date(),
            review_note: reason,
          },
        });
      });

      await this.notify(
        sub.user_id,
        decision === 'rejected'
          ? 'Campaign submission rejected'
          : 'Clarification requested',
        reason || 'Please check your campaign submission status.',
        { campaign_id: campaignId, submission_id: submissionId },
      );

      return { data: { submission: updated } };
    }

    // Atomic approval + exactly-once FAM reward credit
    const rewardIdemKey = `camp-reward:${submissionId}`;
    const creditRef = `FAM-CAMP-${randomUUID().slice(0, 12).toUpperCase()}`;

    const result = await this.prisma.$transaction(async (tx) => {
      const camp = await tx.business_campaigns.findUnique({
        where: { id: campaignId },
      });
      if (!camp) throw new NotFoundException('Campaign not found.');

      const existingLedger = await tx.campaign_reward_ledger.findUnique({
        where: { submission_id: submissionId },
      });
      if (existingLedger) {
        return { submission: sub, reward: existingLedger, deduplicated: true };
      }

      const rewardFam = num(camp.reward_per_participant_fam);
      if (camp.approved_participants_count >= camp.max_participants) {
        throw new BadRequestException(
          'Campaign participant cap has been reached.',
        );
      }
      if (num(camp.paid_fam) + rewardFam > num(camp.reserved_fam)) {
        throw new BadRequestException(
          'Campaign reserved FAM budget has been exhausted.',
        );
      }

      await tx.campaign_reviews.create({
        data: {
          submission_id: submissionId,
          reviewer_user_id: reviewerUserId,
          decision: 'approved',
          reason,
        },
      });

      // Mirror into existing community_rewards ledger so user's FAM balance is unified (no duplicate ledger!)
      const communityReward = await tx.community_rewards.create({
        data: {
          user_id: sub.user_id,
          activity_code: 'business_campaign',
          campaign_id: campaignId,
          amount_fam: rewardFam,
          status: 'approved',
          idempotency_key: rewardIdemKey,
          note: `Campaign reward: ${camp.title.slice(0, 200)}`,
          reviewed_by: reviewerUserId,
          reviewed_at: new Date(),
        },
      });

      const ledger = await tx.campaign_reward_ledger.create({
        data: {
          campaign_id: campaignId,
          business_id: camp.business_id,
          user_id: sub.user_id,
          submission_id: submissionId,
          amount_fam: rewardFam,
          approver_user_id: reviewerUserId,
          credit_reference: creditRef,
          idempotency_key: rewardIdemKey,
          community_reward_id: communityReward.id,
          status: 'credited',
          note: reason,
        },
      });

      const newApprovedCount = camp.approved_participants_count + 1;
      const newPaidFam = Number((num(camp.paid_fam) + rewardFam).toFixed(6));
      await tx.business_campaigns.update({
        where: { id: campaignId },
        data: {
          approved_participants_count: newApprovedCount,
          paid_fam: newPaidFam,
          status:
            newApprovedCount >= camp.max_participants
              ? 'completed'
              : camp.status,
        },
      });

      const alloc = await tx.community_fam_allocations.findUnique({
        where: { code: 'default' },
      });
      if (alloc) {
        await tx.community_fam_allocations.update({
          where: { code: 'default' },
          data: {
            reserved_fam: Math.max(0, num(alloc.reserved_fam) - rewardFam),
            distributed_fam: num(alloc.distributed_fam) + rewardFam,
          },
        });
      }

      await tx.campaign_participants.update({
        where: { id: sub.participant_id },
        data: { status: 'reward_credited' },
      });

      const updatedSub = await tx.campaign_submissions.update({
        where: { id: submissionId },
        data: {
          status: 'reward_credited',
          reviewed_by_user_id: reviewerUserId,
          reviewed_at: new Date(),
          review_note: reason,
          reward_ledger_id: ledger.id,
        },
      });

      return { submission: updatedSub, reward: ledger, deduplicated: false };
    });

    if (!result.deduplicated) {
      await this.audit(
        reviewerUserId,
        campaignId,
        'campaign_reward_ledger',
        result.reward.id,
        'reward_credited',
        null,
        {
          user_id: sub.user_id,
          amount_fam: num(result.reward.amount_fam),
          credit_reference: result.reward.credit_reference,
        },
      );
      await this.notify(
        sub.user_id,
        'FAM Reward Credited',
        `Your campaign submission was approved! ${num(result.reward.amount_fam)} FAM has been credited.`,
        {
          campaign_id: campaignId,
          credit_reference: result.reward.credit_reference,
        },
      );
    }

    return { data: result };
  }

  // ==========================================================================
  // Admin Campaign Review & Disputes
  // ==========================================================================

  async adminListCampaigns(status?: string) {
    const rows = await this.prisma.business_campaigns.findMany({
      where: status ? { status } : {},
      orderBy: { created_at: 'desc' },
      take: 100,
    });
    return { data: rows };
  }

  async adminReviewCampaign(
    adminUserId: string,
    campaignId: string,
    decision: 'approve' | 'reject' | 'suspend',
    note?: string,
  ) {
    const c = await this.prisma.business_campaigns.findUnique({
      where: { id: campaignId },
    });
    if (!c) throw new NotFoundException('Campaign not found.');

    if (decision === 'approve') {
      if (num(c.reserved_fam) < num(c.total_budget_fam)) {
        throw new BadRequestException(
          'Campaign cannot be launched without secured FAM funding reservation.',
        );
      }
      const now = new Date();
      const nextStatus = c.starts_at > now ? 'scheduled' : 'active';
      const updated = await this.prisma.business_campaigns.update({
        where: { id: campaignId },
        data: {
          status: nextStatus,
          reviewed_by_user_id: adminUserId,
          reviewed_at: now,
          review_note: note?.trim().slice(0, 1000) ?? null,
        },
      });
      await this.audit(
        adminUserId,
        campaignId,
        'business_campaign',
        campaignId,
        'admin_approved',
        { status: c.status },
        { status: nextStatus },
      );
      return { data: updated };
    }

    const nextStatus = decision === 'reject' ? 'rejected' : 'paused_by_admin';
    const updated = await this.prisma.business_campaigns.update({
      where: { id: campaignId },
      data: {
        status: nextStatus,
        reviewed_by_user_id: adminUserId,
        reviewed_at: new Date(),
        review_note: note?.trim().slice(0, 1000) ?? null,
      },
    });
    await this.audit(
      adminUserId,
      campaignId,
      'business_campaign',
      campaignId,
      `admin_${decision}`,
      { status: c.status },
      { status: nextStatus },
    );
    return { data: updated };
  }

  async adminListDisputes(status?: string) {
    const rows = await this.prisma.campaign_disputes.findMany({
      where: status ? { status } : {},
      orderBy: { created_at: 'desc' },
      take: 100,
    });
    return { data: rows };
  }

  async adminResolveDispute(
    adminUserId: string,
    disputeId: string,
    outcome: 'resolved_for_member' | 'resolved_for_business' | 'dismissed',
    note: string,
  ) {
    const d = await this.prisma.campaign_disputes.findUnique({
      where: { id: disputeId },
    });
    if (!d) throw new NotFoundException('Dispute not found.');
    const updated = await this.prisma.campaign_disputes.update({
      where: { id: disputeId },
      data: {
        status: outcome,
        resolved_by_user_id: adminUserId,
        resolution_note: note.trim().slice(0, 1000),
        resolved_at: new Date(),
      },
    });
    if (outcome === 'resolved_for_member') {
      await this.reviewSubmission(
        adminUserId,
        d.campaign_id,
        d.submission_id,
        {
          decision: 'approved',
          reason: `Dispute resolved for member: ${note}`,
        },
        true,
      );
    }
    return { data: updated };
  }
}
