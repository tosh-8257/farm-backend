import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { AuthRequest } from '../../common/types/auth-user';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { JwtGuard } from '../../common/guards/jwt.guard';
import { KycGuard } from '../../common/guards/kyc.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { Permissions } from '../../common/decorators/permissions.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { UserRole } from '../../common/enums';
import { OnchainWithdrawService } from './onchain-withdraw.service';
import {
  OnchainCancelDto,
  OnchainQuoteDto,
  OnchainWithdrawDto,
} from './onchain-withdraw.dto';

@ApiTags('Withdraw - On-chain (Algorand)')
@ApiBearerAuth('JWT')
@Controller({ path: 'withdraw/onchain', version: '1' })
export class OnchainWithdrawController {
  constructor(private readonly svc: OnchainWithdrawService) {}

  @Permissions('withdraw:read')
  @UseGuards(JwtAuthGuard)
  @Get('options')
  @ApiOperation({
    summary: 'Assets, limits and whether on-chain withdrawals are on',
  })
  options() {
    return this.svc.options();
  }

  @Permissions('withdraw:read')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('quote')
  @ApiOperation({ summary: 'Fee, amount and opt-in preview (no hold)' })
  quote(@Body() dto: OnchainQuoteDto) {
    return this.svc.quote(dto);
  }

  @Permissions('withdraw:write')
  @UseGuards(JwtAuthGuard, KycGuard)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post()
  @ApiOperation({
    summary:
      'Withdraw ALGO, FARM or USDC to an Algorand address (PIN/biometric, Idempotency-Key)',
  })
  create(
    @Req() req: AuthRequest,
    @Body() dto: OnchainWithdrawDto,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.svc.create(req.user.id, {
      ...dto,
      idempotency_key: dto.idempotency_key ?? key,
    });
  }

  @Permissions('withdraw:read')
  @UseGuards(JwtAuthGuard)
  @Get()
  mine(@Req() req: AuthRequest) {
    return this.svc.mine(req.user.id);
  }

  @Permissions('withdraw:read')
  @UseGuards(JwtAuthGuard)
  @Get(':reference')
  status(
    @Req() req: AuthRequest,
    @Param('reference', ParseUUIDPipe) reference: string,
  ) {
    return this.svc.status(req.user.id, reference);
  }
}

@ApiTags('Admin - On-chain withdrawals')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller({ path: 'admin/onchain-withdrawals', version: '1' })
export class AdminOnchainWithdrawController {
  constructor(private readonly svc: OnchainWithdrawService) {}

  @Get()
  list(@Query('status') status?: string, @Query('limit') limit?: string) {
    return this.svc.adminList({ status, limit });
  }

  @Get('summary')
  summary() {
    return this.svc.adminSummary();
  }

  @Post(':reference/retry')
  retry(
    @CurrentUser() u: { id: string },
    @Param('reference', ParseUUIDPipe) reference: string,
  ) {
    return this.svc.adminRetry(reference, u.id);
  }

  @Roles(UserRole.SUPER_ADMIN)
  @Post(':reference/cancel')
  cancel(
    @CurrentUser() u: { id: string },
    @Param('reference', ParseUUIDPipe) reference: string,
    @Body() dto: OnchainCancelDto,
  ) {
    return this.svc.adminCancel(reference, u.id, dto.reason);
  }
}
