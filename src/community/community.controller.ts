import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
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
import { CommunityService } from './community.service';

type U = { id: string };

@ApiTags('Community')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard)
@Controller({ path: 'community', version: '1' })
export class CommunityController {
  constructor(private readonly svc: CommunityService) {}

  @Get('me')
  me(@CurrentUser() u: U) {
    return this.svc.me(u.id);
  }

  @Post('join')
  join(@CurrentUser() u: U, @Body() b: Record<string, unknown>) {
    return this.svc.join(u.id, {
      display_name:
        typeof b.display_name === 'string' ? b.display_name : undefined,
      bio: typeof b.bio === 'string' ? b.bio : undefined,
    });
  }

  @Get('members')
  members(@Query('q') q?: string, @Query('page') page?: string) {
    return this.svc.members(q, Number(page) || 1);
  }

  @Get('members/:username')
  profile(@Param('username') username: string) {
    return this.svc.profile(username);
  }

  @Get('leaderboard')
  leaderboard(@Query('period') period?: string) {
    return this.svc.leaderboard(period);
  }

  @Get('activities')
  activities() {
    return this.svc.activities();
  }

  @Get('campaigns')
  campaigns() {
    return this.svc.campaigns();
  }

  @Get('allocation')
  async allocation() {
    return { data: await this.svc.allocation() };
  }

  @Get('me/rewards')
  myRewards(@CurrentUser() u: U) {
    return this.svc.myRewards(u.id);
  }

  @Post('rewards/:id/dispute')
  dispute(
    @CurrentUser() u: U,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: Record<string, unknown>,
  ) {
    return this.svc.dispute(
      u.id,
      id,
      typeof b?.reason === 'string' ? b.reason : undefined,
    );
  }

  @Post('activities/:code/claim')
  claim(
    @CurrentUser() u: U,
    @Param('code') code: string,
    @Body() b: Record<string, unknown>,
  ) {
    return this.svc.claim(
      u.id,
      code,
      typeof b?.campaign_id === 'string' ? b.campaign_id : undefined,
    );
  }
}

@ApiTags('Admin - Community')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller({ path: 'admin/community', version: '1' })
export class AdminCommunityController {
  constructor(private readonly svc: CommunityService) {}

  @Get('stats')
  stats() {
    return this.svc.stats();
  }

  @Get('activities')
  activities() {
    return this.svc.activities(true);
  }

  @Post('activities')
  upsertActivity(@CurrentUser() u: U, @Body() b: Record<string, unknown>) {
    return this.svc.upsertActivity(u.id, b);
  }

  @Get('campaigns')
  campaigns() {
    return this.svc.campaigns(true);
  }

  @Post('campaigns')
  createCampaign(@CurrentUser() u: U, @Body() b: Record<string, unknown>) {
    return this.svc.createCampaign(u.id, b);
  }

  @Post('campaigns/:id/status')
  campaignStatus(
    @CurrentUser() u: U,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: Record<string, unknown>,
  ) {
    return this.svc.setCampaignStatus(
      id,
      typeof b.status === 'string' ? b.status : '',
      u.id,
    );
  }

  @Post('campaigns/:id')
  updateCampaign(
    @CurrentUser() u: U,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: Record<string, unknown>,
  ) {
    return this.svc.updateCampaign(u.id, id, b);
  }

  @Post('members/:userId/:action')
  member(
    @CurrentUser() u: U,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Param('action') action: string,
  ) {
    if (action !== 'hide' && action !== 'restore')
      throw new BadRequestException('Action must be hide or restore.');
    return this.svc.setMemberHidden(u.id, userId, action === 'hide');
  }

  @Get('audit')
  audit(@Query('page') page?: string) {
    return this.svc.auditLog(Number(page) || 1);
  }

  @Get('rewards')
  rewards(@Query('status') status?: string, @Query('page') page?: string) {
    return this.svc.rewards(status, Number(page) || 1);
  }

  @Post('rewards')
  grant(@CurrentUser() u: U, @Body() b: Record<string, unknown>) {
    return this.svc.grant(u.id, b);
  }

  @Post('rewards/:id/:decision')
  review(
    @CurrentUser() u: U,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('decision') decision: string,
  ) {
    return this.svc.review(u.id, id, decision);
  }
}
