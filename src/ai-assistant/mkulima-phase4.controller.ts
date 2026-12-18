import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Put,
  Req,
  UseGuards,
  VERSION_NEUTRAL,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtGuard } from '../common/guards/jwt.guard';
import {
  MkulimaAppBuilderService,
  ProjectFileInput,
} from './mkulima-app-builder.service';
import { MkulimaIntegrationService } from './mkulima-integration.service';

/** Local structural type — NEVER import from 'express' (omitted in Render prod installs). */
interface AuthedRequest {
  user: { id?: string; sub?: string; userId?: string };
}

const uid = (req: AuthedRequest): string =>
  req.user?.id || req.user?.sub || req.user?.userId || '';

@ApiTags('Mkulima AI — Phase 4 App Builder & Connect Apps')
@ApiBearerAuth()
@UseGuards(JwtGuard)
@Controller({ path: 'mkulima', version: ['1', VERSION_NEUTRAL] })
export class MkulimaPhase4Controller {
  constructor(
    private readonly appBuilder: MkulimaAppBuilderService,
    private readonly integrations: MkulimaIntegrationService,
  ) {}

  // ── 1. App Builder Projects ────────────────────────────────────────────────

  @Post('projects')
  @ApiOperation({
    summary:
      'Create an App Builder project (with optional prepaid AI scaffold)',
  })
  createProject(
    @Req() req: AuthedRequest,
    @Body()
    body: {
      name: string;
      project_type?: string;
      description?: string;
      prompt?: string;
      idempotency_key?: string;
    },
  ) {
    return this.appBuilder.createProject(uid(req), body);
  }

  @Get('projects')
  @ApiOperation({ summary: 'List user App Builder projects' })
  listProjects(@Req() req: AuthedRequest) {
    return this.appBuilder.listProjects(uid(req));
  }

  @Get('projects/:id')
  @ApiOperation({ summary: 'Get project metadata and source files' })
  getProject(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.appBuilder.getProject(uid(req), id);
  }

  @Delete('projects/:id')
  @ApiOperation({ summary: 'Delete an App Builder project' })
  deleteProject(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.appBuilder.deleteProject(uid(req), id);
  }

  @Put('projects/:id/files')
  @ApiOperation({ summary: 'Create or update project source files' })
  upsertFiles(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body: { files: ProjectFileInput[]; summary?: string },
  ) {
    return this.appBuilder.upsertFiles(uid(req), id, body);
  }

  @Post('projects/:id/iterate')
  @ApiOperation({
    summary: 'Apply AI iterative edits to a project via Grok (prepaid)',
  })
  iterateProject(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body: { prompt: string; idempotency_key?: string },
  ) {
    return this.appBuilder.iterateProject(uid(req), id, body);
  }

  @Get('projects/:id/preview')
  @ApiOperation({
    summary:
      'Get sandboxed HTML/CSS/JS web preview bundle (explicitly not a native mobile app)',
  })
  getPreview(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.appBuilder.getPreview(uid(req), id);
  }

  @Post('projects/:id/test')
  @ApiOperation({
    summary: 'Run safe structural validation checks on project files',
  })
  testProject(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.appBuilder.testProject(uid(req), id);
  }

  @Post('projects/:id/deploy')
  @ApiOperation({
    summary:
      'Deploy a web project (requires explicit confirmed: true from user)',
  })
  deployProject(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body: { confirmed?: boolean; target?: string },
  ) {
    return this.appBuilder.deployProject(uid(req), id, body);
  }

  @Get('projects/:id/history')
  @ApiOperation({ summary: 'Get project revision history' })
  getHistory(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.appBuilder.getHistory(uid(req), id);
  }

  @Post('projects/:id/rollback/:version')
  @ApiOperation({ summary: 'Roll back a project to a prior revision version' })
  rollbackProject(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Param('version', ParseIntPipe) version: number,
  ) {
    return this.appBuilder.rollbackProject(uid(req), id, version);
  }

  // ── 2. Connect Apps & External Integrations ────────────────────────────────

  @Get('integrations')
  @ApiOperation({
    summary: 'List supported Connect Apps integrations and OAuth availability',
  })
  listIntegrations() {
    return this.integrations.listIntegrations();
  }

  @Post('integrations/:id/connect')
  @ApiOperation({
    summary:
      'Connect an external integration via OAuth 2.0, API key, Custom API, or MCP',
  })
  connectIntegration(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body()
    body: {
      display_name?: string;
      base_url?: string;
      api_key?: string;
      access_token?: string;
      refresh_token?: string;
      redirect_uri?: string;
      metadata?: Record<string, unknown>;
    },
  ) {
    return this.integrations.connectIntegration(uid(req), id, body);
  }

  @Post('integrations/:id/oauth/callback')
  @ApiOperation({
    summary:
      'Complete OAuth 2.0 authorization code exchange and encrypt tokens',
  })
  oauthCallback(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body: { code: string; state: string; redirect_uri?: string },
  ) {
    return this.integrations.handleOAuthCallback(uid(req), id, body);
  }

  @Get('connections')
  @ApiOperation({
    summary: 'List user connected external apps (credentials never returned)',
  })
  listConnections(@Req() req: AuthedRequest) {
    return this.integrations.listConnections(uid(req));
  }

  @Patch('connections/:id/permissions')
  @ApiOperation({
    summary: 'Update granular permissions for a connected integration',
  })
  updatePermissions(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body()
    body: {
      permissions: Array<{
        action_key: string;
        allowed: boolean;
        requires_confirmation?: boolean;
      }>;
    },
  ) {
    return this.integrations.updatePermissions(uid(req), id, body);
  }

  @Delete('connections/:id')
  @ApiOperation({
    summary:
      'Disconnect an external integration and wipe encrypted credentials',
  })
  disconnectConnection(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.integrations.disconnectConnection(uid(req), id);
  }

  @Post('connections/:id/invoke')
  @ApiOperation({
    summary:
      'Invoke an allowed external tool/API action (sensitive actions require confirmed: true)',
  })
  invokeConnection(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body()
    body: {
      action_key: string;
      method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
      path?: string;
      tool_name?: string;
      payload?: Record<string, unknown>;
      confirmed?: boolean;
    },
  ) {
    return this.integrations.invokeConnection(uid(req), id, body);
  }

  @Get('connections/:id/logs')
  @ApiOperation({ summary: 'View audit logs for a connected integration' })
  listConnectionLogs(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.integrations.listToolLogs(uid(req), id);
  }
}
