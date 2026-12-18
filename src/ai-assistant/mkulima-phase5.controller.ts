import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Req,
  UseGuards,
  VERSION_NEUTRAL,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtGuard } from '../common/guards/jwt.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { UserRole } from '../common/enums';
import { MkulimaComputerService } from './mkulima-computer.service';

/** Local structural type — NEVER import from 'express' (omitted in Render prod installs). */
interface AuthedRequest {
  user: { id?: string; sub?: string; userId?: string };
}

const uid = (req: AuthedRequest): string =>
  req.user?.id || req.user?.sub || req.user?.userId || '';

@ApiTags('Mkulima AI — Phase 5 Persistent Virtual Computer (Vultr)')
@ApiBearerAuth()
@UseGuards(JwtGuard)
@Controller({ path: 'mkulima/computers', version: ['1', VERSION_NEUTRAL] })
export class MkulimaPhase5Controller {
  constructor(private readonly computers: MkulimaComputerService) {}

  @Get()
  @ApiOperation({ summary: 'List authenticated user virtual computers' })
  listComputers(@Req() req: AuthedRequest) {
    return this.computers.listComputers(uid(req));
  }

  @Post('provision')
  @ApiOperation({
    summary:
      'Provision an isolated Vultr Linux virtual computer with persistent block storage (prepaid)',
  })
  provisionComputer(
    @Req() req: AuthedRequest,
    @Body()
    body: {
      name?: string;
      region?: string;
      plan?: string;
      storage_limit_gb?: number;
      idempotency_key?: string;
    },
  ) {
    return this.computers.provisionComputer(uid(req), body || {});
  }

  @Get(':id/status')
  @ApiOperation({
    summary: 'Get live status, resource limits, and active session',
  })
  getStatus(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.computers.getStatus(uid(req), id);
  }

  @Post(':id/start')
  @ApiOperation({
    summary: 'Start virtual computer (mandatory prepaid FARM Wallet gate)',
  })
  startComputer(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body?: { idempotency_key?: string },
  ) {
    return this.computers.startComputer(uid(req), id, body || {});
  }

  @Post(':id/stop')
  @ApiOperation({
    summary: 'Stop virtual computer safely while preserving persistent storage',
  })
  stopComputer(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.computers.stopComputer(uid(req), id);
  }

  @Post(':id/restart')
  @ApiOperation({ summary: 'Restart virtual computer' })
  restartComputer(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.computers.restartComputer(uid(req), id);
  }

  @Post(':id/emergency-stop')
  @ApiOperation({
    summary:
      'Emergency stop: immediately halt AI control & compute, settle runtime, preserve files',
  })
  emergencyStop(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.computers.emergencyStop(uid(req), id);
  }

  @Post(':id/session')
  @ApiOperation({
    summary: 'Create authenticated remote desktop viewer session (prepaid)',
  })
  createSession(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body()
    body?: {
      control_mode?: 'manual' | 'ai_control';
      idempotency_key?: string;
    },
  ) {
    return this.computers.createSession(uid(req), id, body || {});
  }

  @Post(':id/session/:sessionId/heartbeat')
  @ApiOperation({
    summary:
      'Continuous prepaid runtime billing heartbeat (suspends safely on low balance)',
  })
  heartbeat(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Param('sessionId') sessionId: string,
    @Body() body: { duration_seconds: number },
  ) {
    return this.computers.heartbeat(uid(req), id, sessionId, body);
  }

  @Post(':id/session/:sessionId/end')
  @ApiOperation({
    summary:
      'End desktop session and settle actual runtime as Mkulima Usage Fees',
  })
  endSession(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Param('sessionId') sessionId: string,
    @Body() body?: { duration_seconds?: number },
  ) {
    return this.computers.endSession(uid(req), id, sessionId, body || {});
  }

  @Post(':id/control-mode')
  @ApiOperation({
    summary: 'Switch between AI control and manual user takeover',
  })
  setControlMode(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body: { control_mode: string },
  ) {
    return this.computers.setControlMode(uid(req), id, body?.control_mode);
  }

  @Get(':id/files')
  @ApiOperation({
    summary:
      'List persistent virtual computer files (preserved across suspend/logout)',
  })
  listFiles(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.computers.listFiles(uid(req), id);
  }

  @Post(':id/files')
  @ApiOperation({ summary: 'Upload or save a file to persistent storage' })
  upsertFile(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body()
    body: {
      file_path: string;
      content_text?: string;
      mime_type?: string;
      size_bytes?: number;
    },
  ) {
    return this.computers.upsertFile(uid(req), id, body);
  }

  @Delete(':id/files/:fileId')
  @ApiOperation({ summary: 'Delete a file from persistent storage' })
  deleteFile(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Param('fileId') fileId: string,
  ) {
    return this.computers.deleteFile(uid(req), id, fileId);
  }

  @Get(':id/audit')
  @ApiOperation({
    summary: 'View security & control audit log for your computer',
  })
  listAuditLogs(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.computers.listAuditLogs(uid(req), id);
  }
}

@ApiTags('Admin')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller({ path: 'mkulima/admin', version: ['1', VERSION_NEUTRAL] })
export class MkulimaPhase5AdminController {
  constructor(private readonly computers: MkulimaComputerService) {}

  @Get('computers')
  @ApiOperation({
    summary:
      'Admin virtual computer management: CPU, RAM, storage, active sessions & internal costs',
  })
  adminOverview() {
    return this.computers.adminOverview();
  }
}
