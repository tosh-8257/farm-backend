import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtGuard } from '../common/guards/jwt.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { UserRole } from '../common/enums';
import { CommunityChatService } from './community-chat.service';
import { CommunityCampaignsService } from './community-campaigns.service';
import { FamConversionService } from './fam-conversion.service';

type AuthedUser = { id: string; role?: string };

@ApiTags('Community Chat & Announcements')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard)
@Controller({ path: 'community', version: '1' })
export class CommunityChatController {
  constructor(
    private readonly chat: CommunityChatService,
    private readonly campaigns: CommunityCampaignsService,
    private readonly fam: FamConversionService,
  ) {}

  // --- Group Chat ---
  @Get('chat/info')
  chatInfo(@CurrentUser() u: AuthedUser) {
    return this.chat.getChatInfo(u.id);
  }

  @Get('chat/messages')
  listMessages(
    @CurrentUser() u: AuthedUser,
    @Query('limit') limit?: string,
    @Query('beforeId') beforeId?: string,
    @Query('afterTimestamp') afterTimestamp?: string,
  ) {
    return this.chat.listMessages(u.id, {
      limit: limit ? Number(limit) : undefined,
      beforeId,
      afterTimestamp,
    });
  }

  @Post('chat/messages')
  sendMessage(
    @CurrentUser() u: AuthedUser,
    @Body() b: Record<string, unknown>,
  ) {
    return this.chat.sendMessage(u.id, {
      body: typeof b.body === 'string' ? b.body : '',
      reply_to_id:
        typeof b.reply_to_id === 'string' ? b.reply_to_id : undefined,
      idempotency_key:
        typeof b.idempotency_key === 'string' ? b.idempotency_key : undefined,
      attachments: Array.isArray(b.attachments)
        ? (b.attachments as Array<{
            url: string;
            mime_type: string;
            size_bytes: number;
            filename?: string;
          }>)
        : undefined,
    });
  }

  @Patch('chat/messages/:id')
  editMessage(
    @CurrentUser() u: AuthedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: Record<string, unknown>,
  ) {
    return this.chat.editMessage(
      u.id,
      id,
      typeof b.body === 'string' ? b.body : '',
    );
  }

  @Delete('chat/messages/:id')
  retractMessage(
    @CurrentUser() u: AuthedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.chat.retractMessage(u.id, id);
  }

  @Post('chat/messages/:id/reactions')
  toggleReaction(
    @CurrentUser() u: AuthedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: Record<string, unknown>,
  ) {
    return this.chat.toggleReaction(
      u.id,
      id,
      typeof b.emoji === 'string' ? b.emoji : '',
    );
  }

  @Post('chat/messages/:id/reports')
  reportMessage(
    @CurrentUser() u: AuthedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: Record<string, unknown>,
  ) {
    return this.chat.reportMessageOrMember(u.id, {
      message_id: id,
      category: typeof b.category === 'string' ? b.category : 'other',
      reason: typeof b.reason === 'string' ? b.reason : '',
    });
  }

  @Get('chat/members')
  chatMembers(@Query('page') page?: string) {
    return this.chat.listChatMembers(Number(page) || 1);
  }

  @Get('announcements')
  announcements() {
    return this.chat.listAnnouncements();
  }

  @Post('moderation/appeals')
  submitAppeal(
    @CurrentUser() u: AuthedUser,
    @Body() b: Record<string, unknown>,
  ) {
    return this.chat.submitAppeal(
      u.id,
      typeof b.moderation_action_id === 'string' ? b.moderation_action_id : '',
      typeof b.reason === 'string' ? b.reason : '',
    );
  }

  @Patch('preferences')
  updatePreferences(
    @CurrentUser() u: AuthedUser,
    @Body() b: Record<string, unknown>,
  ) {
    return this.chat.updatePreferences(u.id, {
      mute_group_chat:
        typeof b.mute_group_chat === 'boolean' ? b.mute_group_chat : undefined,
      mute_announcements:
        typeof b.mute_announcements === 'boolean'
          ? b.mute_announcements
          : undefined,
      notify_replies_mentions:
        typeof b.notify_replies_mentions === 'boolean'
          ? b.notify_replies_mentions
          : undefined,
      notify_campaign_launches:
        typeof b.notify_campaign_launches === 'boolean'
          ? b.notify_campaign_launches
          : undefined,
      notify_campaign_deadlines:
        typeof b.notify_campaign_deadlines === 'boolean'
          ? b.notify_campaign_deadlines
          : undefined,
    });
  }

  // --- Campaign Marketplace (Member) ---
  @Get('marketplace/categories')
  categories() {
    return this.campaigns.listCategories();
  }

  @Get('marketplace/campaigns')
  marketplaceCampaigns(
    @Query('q') q?: string,
    @Query('category') category?: string,
    @Query('sort') sort?: string,
    @Query('availableOnly') availableOnly?: string,
  ) {
    return this.campaigns.listMarketplaceCampaigns({
      q,
      category,
      sort,
      availableOnly: availableOnly !== 'false',
    });
  }

  @Get('marketplace/campaigns/:id')
  campaignDetail(
    @CurrentUser() u: AuthedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.campaigns.getCampaignDetail(id, u.id);
  }

  @Post('campaigns/:id/participate')
  participate(
    @CurrentUser() u: AuthedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.campaigns.participate(u.id, id);
  }

  @Post('campaigns/:id/submissions')
  submitProof(
    @CurrentUser() u: AuthedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: Record<string, unknown>,
  ) {
    return this.campaigns.submitProof(u.id, id, {
      notes: typeof b.notes === 'string' ? b.notes : undefined,
      proof_summary:
        typeof b.proof_summary === 'string' ? b.proof_summary : undefined,
      idempotency_key:
        typeof b.idempotency_key === 'string' ? b.idempotency_key : undefined,
      evidence: Array.isArray(b.evidence)
        ? (b.evidence as Array<{
            evidence_type: string;
            url?: string;
            mime_type?: string;
            size_bytes?: number;
            caption?: string;
          }>)
        : undefined,
    });
  }

  @Get('my-campaigns')
  myCampaigns(@CurrentUser() u: AuthedUser) {
    return this.campaigns.myCampaigns(u.id);
  }

  @Get('my-rewards')
  myRewardsExtended(@CurrentUser() u: AuthedUser) {
    return this.fam.getMemberRewardsSummary(u.id);
  }

  @Post('submissions/:id/dispute')
  disputeSubmission(
    @CurrentUser() u: AuthedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: Record<string, unknown>,
  ) {
    return this.campaigns.disputeSubmission(
      u.id,
      id,
      typeof b.reason === 'string' ? b.reason : '',
    );
  }

  // --- FAM Rewards & FAM -> FARM Coin Conversion ---
  @Get('fam/rewards')
  famRewards(@CurrentUser() u: AuthedUser) {
    return this.fam.getMemberRewardsSummary(u.id);
  }

  @Get('fam/conversion-quote')
  famQuote(
    @CurrentUser() u: AuthedUser,
    @Query('fam_amount') famAmount?: string,
  ) {
    return this.fam.createQuote(u.id, Number(famAmount));
  }

  @Post('fam/conversions')
  executeConversion(
    @CurrentUser() u: AuthedUser,
    @Body() b: Record<string, unknown>,
  ) {
    return this.fam.executeConversion(u.id, {
      quote_id: typeof b.quote_id === 'string' ? b.quote_id : '',
      idempotency_key:
        typeof b.idempotency_key === 'string' ? b.idempotency_key : '',
      confirmed: b.confirmed === true,
    });
  }

  @Get('fam/conversions')
  listConversions(@CurrentUser() u: AuthedUser) {
    return this.fam.listUserConversions(u.id);
  }
}

@ApiTags('Business Campaign Manager')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard)
@Controller({ path: 'business/campaigns', version: '1' })
export class BusinessCampaignsController {
  constructor(private readonly campaigns: CommunityCampaignsService) {}

  @Get()
  dashboard(@CurrentUser() u: AuthedUser) {
    return this.campaigns.businessDashboard(u.id);
  }

  @Post()
  create(@CurrentUser() u: AuthedUser, @Body() b: Record<string, unknown>) {
    return this.campaigns.createBusinessCampaign(u.id, {
      category_code: typeof b.category_code === 'string' ? b.category_code : '',
      title: typeof b.title === 'string' ? b.title : '',
      summary: typeof b.summary === 'string' ? b.summary : '',
      description: typeof b.description === 'string' ? b.description : '',
      objective: typeof b.objective === 'string' ? b.objective : '',
      instructions: Array.isArray(b.instructions)
        ? b.instructions.map(String)
        : undefined,
      eligibility_text:
        typeof b.eligibility_text === 'string' ? b.eligibility_text : undefined,
      evidence_required:
        typeof b.evidence_required === 'string' ? b.evidence_required : '',
      banner_url: typeof b.banner_url === 'string' ? b.banner_url : undefined,
      support_contact:
        typeof b.support_contact === 'string' ? b.support_contact : undefined,
      terms_text: typeof b.terms_text === 'string' ? b.terms_text : '',
      privacy_notice:
        typeof b.privacy_notice === 'string' ? b.privacy_notice : undefined,
      reward_per_participant_fam: Number(b.reward_per_participant_fam),
      max_participants: Number(b.max_participants),
      starts_at: typeof b.starts_at === 'string' ? b.starts_at : '',
      ends_at: typeof b.ends_at === 'string' ? b.ends_at : '',
      submission_deadline:
        typeof b.submission_deadline === 'string'
          ? b.submission_deadline
          : undefined,
      allow_repeat_participation: b.allow_repeat_participation === true,
      status: typeof b.status === 'string' ? b.status : undefined,
    });
  }

  @Get(':id')
  detail(@CurrentUser() u: AuthedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.campaigns.getCampaignDetail(id, u.id);
  }

  @Patch(':id')
  update(
    @CurrentUser() u: AuthedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: Record<string, unknown>,
  ) {
    return this.campaigns.updateBusinessCampaign(u.id, id, b);
  }

  @Post(':id/submit-review')
  submitReview(
    @CurrentUser() u: AuthedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.campaigns.submitForReview(u.id, id);
  }

  @Post(':id/fund')
  fund(
    @CurrentUser() u: AuthedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: Record<string, unknown>,
  ) {
    return this.campaigns.fundCampaign(
      u.id,
      id,
      typeof b.idempotency_key === 'string' ? b.idempotency_key : undefined,
    );
  }

  @Post(':id/pause')
  pause(@CurrentUser() u: AuthedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.campaigns.pauseOrCancelByBusiness(u.id, id, 'pause');
  }

  @Post(':id/cancel')
  cancel(@CurrentUser() u: AuthedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.campaigns.pauseOrCancelByBusiness(u.id, id, 'cancel');
  }

  @Get(':id/submissions')
  submissions(
    @CurrentUser() u: AuthedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.campaigns.listBusinessCampaignSubmissions(u.id, id);
  }

  @Post(':id/submissions/:submissionId/review')
  reviewSubmission(
    @CurrentUser() u: AuthedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('submissionId', ParseUUIDPipe) submissionId: string,
    @Body() b: Record<string, unknown>,
  ) {
    return this.campaigns.reviewSubmission(u.id, id, submissionId, {
      decision: (typeof b.decision === 'string' ? b.decision : '') as
        | 'approved'
        | 'rejected'
        | 'changes_requested',
      reason: typeof b.reason === 'string' ? b.reason : undefined,
    });
  }
}

@ApiTags('Admin - Community Extended')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller({ path: 'admin/community', version: '1' })
export class AdminCommunityExtendedController {
  constructor(
    private readonly chat: CommunityChatService,
    private readonly campaigns: CommunityCampaignsService,
    private readonly fam: FamConversionService,
  ) {}

  // --- Official Announcements ---
  @Post('announcements')
  createAnnouncement(
    @CurrentUser() u: AuthedUser,
    @Body() b: Record<string, unknown>,
  ) {
    return this.chat.createAnnouncement(u.id, {
      title: typeof b.title === 'string' ? b.title : '',
      body: typeof b.body === 'string' ? b.body : '',
      pinned: b.pinned === true,
      important: b.important === true,
    });
  }

  @Patch('announcements/:id')
  updateAnnouncement(
    @CurrentUser() u: AuthedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: Record<string, unknown>,
  ) {
    return this.chat.updateAnnouncement(u.id, id, {
      title: typeof b.title === 'string' ? b.title : undefined,
      body: typeof b.body === 'string' ? b.body : undefined,
      pinned: typeof b.pinned === 'boolean' ? b.pinned : undefined,
      important: typeof b.important === 'boolean' ? b.important : undefined,
    });
  }

  @Delete('announcements/:id')
  retractAnnouncement(
    @CurrentUser() u: AuthedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.chat.retractAnnouncement(u.id, id);
  }

  // --- Moderation ---
  @Get('reports')
  listReports(@Query('status') status?: string) {
    return this.chat.listReports(status);
  }

  @Post('moderation')
  moderate(@CurrentUser() u: AuthedUser, @Body() b: Record<string, unknown>) {
    return this.chat.moderate(u.id, {
      target_user_id:
        typeof b.target_user_id === 'string' ? b.target_user_id : '',
      action: typeof b.action === 'string' ? b.action : '',
      reason: typeof b.reason === 'string' ? b.reason : '',
      message_id: typeof b.message_id === 'string' ? b.message_id : undefined,
      report_id: typeof b.report_id === 'string' ? b.report_id : undefined,
      duration_minutes:
        typeof b.duration_minutes === 'number' ? b.duration_minutes : undefined,
    });
  }

  @Get('moderation/history')
  moderationHistory(@Query('target_user_id') targetUserId?: string) {
    return this.chat.listModerationHistory(targetUserId);
  }

  // --- Business Campaigns Admin ---
  @Get('business-campaigns')
  listBusinessCampaigns(@Query('status') status?: string) {
    return this.campaigns.adminListCampaigns(status);
  }

  @Post('business-campaigns/:id/review')
  reviewBusinessCampaign(
    @CurrentUser() u: AuthedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: Record<string, unknown>,
  ) {
    return this.campaigns.adminReviewCampaign(
      u.id,
      id,
      (typeof b.decision === 'string' ? b.decision : '') as
        | 'approve'
        | 'reject'
        | 'suspend',
      typeof b.note === 'string' ? b.note : undefined,
    );
  }

  @Get('disputes')
  listDisputes(@Query('status') status?: string) {
    return this.campaigns.adminListDisputes(status);
  }

  @Post('disputes/:id/resolve')
  resolveDispute(
    @CurrentUser() u: AuthedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: Record<string, unknown>,
  ) {
    return this.campaigns.adminResolveDispute(
      u.id,
      id,
      (typeof b.outcome === 'string' ? b.outcome : 'dismissed') as
        | 'resolved_for_member'
        | 'resolved_for_business'
        | 'dismissed',
      typeof b.note === 'string' ? b.note : '',
    );
  }

  // --- Finance & FAM Conversion Admin ---
  @Get('finance/reconciliation')
  reconciliation() {
    return this.fam.adminReconciliationSummary();
  }

  @Post('finance/allocation')
  updateAllocation(
    @CurrentUser() u: AuthedUser,
    @Body() b: Record<string, unknown>,
  ) {
    return this.fam.adminUpdateAllocation(u.id, {
      total_fam: Number(b.total_fam),
      note: typeof b.note === 'string' ? b.note : undefined,
    });
  }

  @Post('finance/rate-versions')
  createRateVersion(
    @CurrentUser() u: AuthedUser,
    @Body() b: Record<string, unknown>,
  ) {
    return this.fam.adminCreateRateVersion(u.id, {
      fam_to_farm_rate: Number(b.fam_to_farm_rate),
      fee_bps: typeof b.fee_bps === 'number' ? b.fee_bps : 0,
      activate: b.activate === true,
      approved_by:
        typeof b.approved_by === 'string' ? b.approved_by : undefined,
      note: typeof b.note === 'string' ? b.note : undefined,
    });
  }

  @Post('finance/liquidity')
  recordLiquidity(
    @CurrentUser() u: AuthedUser,
    @Body() b: Record<string, unknown>,
  ) {
    return this.fam.adminRecordLiquidity(u.id, {
      entry_type: (typeof b.entry_type === 'string'
        ? b.entry_type
        : 'deposit') as 'deposit' | 'withdrawal' | 'adjustment',
      amount_farm: Number(b.amount_farm),
      reference: typeof b.reference === 'string' ? b.reference : undefined,
      note: typeof b.note === 'string' ? b.note : undefined,
      second_approver_id:
        typeof b.second_approver_id === 'string'
          ? b.second_approver_id
          : undefined,
    });
  }

  @Patch('finance/conversion-config')
  updateConversionConfig(
    @CurrentUser() u: AuthedUser,
    @Body() b: Record<string, unknown>,
  ) {
    return this.fam.adminUpdateConversionConfig(u.id, {
      conversion_enabled:
        typeof b.conversion_enabled === 'boolean'
          ? b.conversion_enabled
          : undefined,
      min_fam: typeof b.min_fam === 'number' ? b.min_fam : undefined,
      max_fam: typeof b.max_fam === 'number' ? b.max_fam : undefined,
      daily_user_cap_fam:
        typeof b.daily_user_cap_fam === 'number'
          ? b.daily_user_cap_fam
          : undefined,
      fee_bps: typeof b.fee_bps === 'number' ? b.fee_bps : undefined,
      quote_ttl_seconds:
        typeof b.quote_ttl_seconds === 'number'
          ? b.quote_ttl_seconds
          : undefined,
      settlement_mode:
        typeof b.settlement_mode === 'string' ? b.settlement_mode : undefined,
      paused_reason:
        typeof b.paused_reason === 'string' || b.paused_reason === null
          ? b.paused_reason
          : undefined,
      second_approver_id:
        typeof b.second_approver_id === 'string'
          ? b.second_approver_id
          : undefined,
    });
  }

  @Post('finance/conversions/:id/reverse')
  reverseConversion(
    @CurrentUser() u: AuthedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: Record<string, unknown>,
  ) {
    return this.fam.adminReverseConversion(
      u.id,
      id,
      typeof b.reason === 'string' ? b.reason : 'Admin reversal',
    );
  }
}
