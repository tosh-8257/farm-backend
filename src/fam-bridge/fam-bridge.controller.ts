import { Body, Controller, Get, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtGuard } from '../common/guards/jwt.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { UserRole } from '../common/enums';
import { FamBridgeService } from './fam-bridge.service';
import { FamBridgePrepareDto, FamBridgeTrackDto } from './fam-bridge.dto';

@ApiTags('FAM multichain')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard)
@Controller({ path: 'fam-bridge', version: '1' })
export class FamBridgeController {
  constructor(private readonly svc: FamBridgeService) {}

  @Get('status')
  status() {
    return this.svc.status(false);
  }

  @Post('prepare')
  prepare(@Body() dto: FamBridgePrepareDto) {
    return this.svc.prepare(dto);
  }

  @Get('track')
  track(@Query() dto: FamBridgeTrackDto) {
    return this.svc.track(dto);
  }
}

@ApiTags('Admin - FAM multichain')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller({ path: 'admin/fam-bridge', version: '1' })
export class AdminFamBridgeController {
  constructor(private readonly svc: FamBridgeService) {}

  @Get('status')
  status() {
    return this.svc.status(true);
  }
}
