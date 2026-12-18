import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
  VERSION_NEUTRAL,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtGuard } from '../common/guards/jwt.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { UserRole } from '../common/enums';
import { MkulimaAutomationService } from './mkulima-automation.service';
import type {
  AutomationTriggerType,
  CreateAutomationInput,
  UpdateAutomationInput,
} from './mkulima-automation.service';
import { MkulimaAdminDashboardService } from './mkulima-admin-dashboard.service';
import type { UpdatePricingRuleInput } from './mkulima-admin-dashboard.service';

/** Local structural type — NEVER import from 'express' (omitted in Render prod installs). */
interface AuthedRequest {
  user: { sub: string; role?: string };
}

const uid = (req: AuthedRequest) => req.user.sub;

@ApiTags('Mkulima AI — Phase 6 Automations')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard)
@Controller({ path: 'mkulima/automations', version: ['1', VERSION_NEUTRAL] })
export class MkulimaPhase6Controller {
  constructor(private readonly automations: MkulimaAutomationService) {}

  @Get()
  @ApiOperation({ summary: 'List current user automations' })
  list(@Req() req: AuthedRequest) {
    return this.automations.listAutomations(uid(req));
  }

  @Post()
  @ApiOperation({
    summary: 'Create a scheduled, event, webhook, or manual automation',
  })
  create(@Req() req: AuthedRequest, @Body() body: CreateAutomationInput) {
    return this.automations.createAutomation(uid(req), body);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a single automation owned by current user' })
  getOne(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.automations.getAutomation(uid(req), id);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update an automation owned by current user' })
  update(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body: UpdateAutomationInput,
  ) {
    return this.automations.updateAutomation(uid(req), id, body);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete an automation owned by current user' })
  remove(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.automations.deleteAutomation(uid(req), id);
  }

  @Post(':id/pause')
  @ApiOperation({ summary: 'Pause an automation' })
  pause(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.automations.pauseAutomation(uid(req), id);
  }

  @Post(':id/resume')
  @ApiOperation({ summary: 'Resume a paused or low-balance automation' })
  resume(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.automations.resumeAutomation(uid(req), id);
  }

  @Post(':id/run')
  @ApiOperation({
    summary:
      'Run an automation now (enforces mandatory prepaid FARM Wallet gate)',
  })
  runNow(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body()
    body?: {
      trigger_source?: AutomationTriggerType;
      trigger_payload?: Record<string, unknown>;
      idempotency_key?: string;
    },
  ) {
    return this.automations.triggerRun(uid(req), id, body);
  }

  @Get(':id/runs')
  @ApiOperation({
    summary:
      'List automation run history (billing strictly sanitized as Mkulima Usage Fees)',
  })
  listRuns(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Query('limit') limit?: string,
  ) {
    return this.automations.listRuns(uid(req), id, Number(limit) || 30);
  }
}

@ApiTags('Admin')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller({ path: 'mkulima/admin', version: ['1', VERSION_NEUTRAL] })
export class MkulimaPhase6AdminController {
  constructor(private readonly admin: MkulimaAdminDashboardService) {}

  @Get('overview')
  @ApiOperation({
    summary:
      'Admin overview: users, agents, automations, Vultr computers, internal margins & alerts',
  })
  overview(@Query('days') days?: string) {
    return this.admin.getOverview(Number(days) || 30);
  }

  @Get('finance')
  @ApiOperation({
    summary:
      'Admin internal finance: Grok/Vultr provider costs, 20% service fee, margins & refunds',
  })
  finance(@Query('days') days?: string, @Query('limit') limit?: string) {
    return this.admin.getFinance(Number(days) || 30, Number(limit) || 50);
  }

  @Get('pricing')
  @ApiOperation({ summary: 'List configured Mkulima provider pricing rules' })
  listPricing() {
    return this.admin.listPricing();
  }

  @Put('pricing/:modelKey')
  @ApiOperation({
    summary: 'Update or create a provider pricing rule (admin only)',
  })
  updatePricing(
    @Req() req: AuthedRequest,
    @Param('modelKey') modelKey: string,
    @Body() body: UpdatePricingRuleInput,
  ) {
    return this.admin.updatePricing(modelKey, body, uid(req));
  }

  @Get('monitoring')
  @ApiOperation({
    summary:
      'Live system health: PostgreSQL, Grok AI, Vultr, OAuth providers, failure rate & alerts',
  })
  monitoring() {
    return this.admin.getMonitoring();
  }

  @Get('alerts')
  @ApiOperation({ summary: 'List operational & billing system alerts' })
  alerts(
    @Query('include_resolved') includeResolved?: string,
    @Query('limit') limit?: string,
  ) {
    return this.admin.listAlerts(
      includeResolved === 'true',
      Number(limit) || 50,
    );
  }

  @Post('alerts/:id/acknowledge')
  @ApiOperation({ summary: 'Acknowledge a system alert' })
  acknowledgeAlert(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.admin.acknowledgeAlert(id, uid(req));
  }

  @Post('alerts/:id/resolve')
  @ApiOperation({ summary: 'Resolve a system alert' })
  resolveAlert(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.admin.resolveAlert(id, uid(req));
  }
}
