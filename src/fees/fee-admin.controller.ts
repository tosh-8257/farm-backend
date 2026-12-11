import {
  Body,
  Controller,
  Get,
  Header,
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
import { FeeAdminService } from './fee-admin.service';
import type { RevenueFilter } from './fee-admin.service';

type U = { id: string };

@ApiTags('Admin - Fees v2 & Revenue')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller({ path: 'admin', version: '1' })
export class FeeAdminController {
  constructor(private readonly svc: FeeAdminService) {}

  @Get('fees/versions')
  versions() {
    return this.svc.listVersions();
  }

  /** Creates a DRAFT. Drafts never change live rates. */
  @Post('fees/versions')
  create(@CurrentUser() u: U, @Body() body: Record<string, unknown>) {
    return this.svc.createVersion(u.id, body);
  }

  /** Approve, cancel or retire. Super admin only: approving can change live rates on its dates. */
  @Post('fees/versions/:id/:action')
  @Roles(UserRole.SUPER_ADMIN)
  act(
    @CurrentUser() u: U,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('action') action: string,
  ) {
    const to = { approve: 'approved', cancel: 'cancelled', retire: 'retired' }[
      action
    ];
    return this.svc.transition(u.id, id, to ?? 'invalid');
  }

  @Get('fees/audit')
  audit(@Query('version_id') id?: string) {
    return this.svc.auditLog(id);
  }

  @Get('revenue/summary')
  summary(@Query() q: RevenueFilter) {
    return this.svc.summary(q);
  }

  @Get('revenue/ledger')
  ledger(@Query() q: RevenueFilter & { limit?: string }) {
    return this.svc.ledger(q, Number(q.limit));
  }

  @Get('revenue/export.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="farm-revenue.csv"')
  csv(@Query() q: RevenueFilter) {
    return this.svc.csv(q);
  }
}
