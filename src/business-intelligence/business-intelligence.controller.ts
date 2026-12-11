import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtGuard } from '../common/guards/jwt.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { BusinessIntelligenceService } from './business-intelligence.service';

@ApiTags('Business Intelligence')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard)
@Controller({ path: 'business-intelligence', version: '1' })
export class BusinessIntelligenceController {
  constructor(private readonly bi: BusinessIntelligenceService) {}

  /** Merchant Portal: the signed-in seller's own sales. No business needed. */
  @Get('merchant')
  merchant(@CurrentUser() u: { id: string }, @Query('range') range?: string) {
    return this.bi.merchant(u.id, range);
  }

  /** Business Account: needs the analytics:read team permission. */
  @Get('business')
  business(@CurrentUser() u: { id: string }, @Query('range') range?: string) {
    return this.bi.business(u.id, range);
  }
}
