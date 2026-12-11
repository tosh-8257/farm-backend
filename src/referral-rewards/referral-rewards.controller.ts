import { Body, Controller, Get, Post, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtGuard } from '../common/guards/jwt.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { UserRole } from '../common/enums';
import { ReferralRewardsService } from './referral-rewards.service';
import { ReferralFamPayoutService } from './referral-fam-payout.service';

interface AuthUser {
  id: string;
}

@ApiTags('Referral rewards')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard)
@Controller({ path: 'referrals', version: '1' })
export class ReferralRewardsController {
  constructor(private readonly svc: ReferralRewardsService) {}

  @Get('rewards')
  mine(@CurrentUser() u: AuthUser) {
    return this.svc.listForReferrer(u.id);
  }
}

@ApiTags('Admin - Referral rewards')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller({ path: 'admin/referral-rewards', version: '1' })
export class AdminReferralRewardsController {
  constructor(
    private readonly svc: ReferralRewardsService,
    private readonly payout: ReferralFamPayoutService,
  ) {}

  /** Runs one FAM payout pass now (same caps and flags as the schedule). */
  @Post('pay')
  pay() {
    return this.payout.run();
  }

  @Get()
  status() {
    return this.svc.payoutStatus();
  }

  @Get('amounts')
  amounts() {
    return this.svc.amounts();
  }

  @Put('amounts')
  setAmounts(
    @CurrentUser() u: AuthUser,
    @Body() body: { personal?: number; merchant?: number; business?: number },
  ) {
    return this.svc.setAmounts(u.id, body);
  }

  @Post('sweep')
  sweep() {
    return this.svc.sweep();
  }
}
