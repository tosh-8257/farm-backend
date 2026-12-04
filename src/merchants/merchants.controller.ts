import {
  Controller,
  Get,
  HttpException,
  Logger,
  Post,
  Body,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  IsEmail,
  IsNotEmpty,
  IsString,
  IsNumber,
  IsPositive,
} from 'class-validator';
import { MerchantsService } from './merchants.service';
import { JwtGuard } from '../common/guards/jwt.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Permissions } from '../common/decorators/permissions.decorator';
import { Public } from '../common/decorators/public.decorator';
import { QrPaymentsService } from '../qr-payments/qr-payments.service';
import { Throttle } from '@nestjs/throttler';

class ApplyDto {
  @IsNotEmpty() @IsString() business_name!: string;
  @IsNotEmpty() @IsString() business_type!: string;
  @IsNotEmpty() @IsEmail() business_email!: string;
  @IsNotEmpty() @IsString() business_phone!: string;
  @IsNotEmpty() @IsString() country!: string;
  @IsNotEmpty() @IsString() city!: string;
}
class PayoutDto {
  @IsNumber() @IsPositive() amount!: number;
  @IsNotEmpty() @IsString() payout_method!: string;
  @IsNotEmpty() @IsString() account_name!: string;
  @IsNotEmpty() @IsString() account_number!: string;
}

@ApiTags('Merchants')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard, RolesGuard)
@Controller({ path: 'merchant', version: '1' })
export class MerchantsController {
  constructor(private readonly svc: MerchantsService) {}

  @Post('apply') apply(@CurrentUser() u: any, @Body() dto: ApplyDto) {
    return this.svc.apply(u.id, dto);
  }

  @Get() get(@CurrentUser() u: any) {
    return this.svc.getMyMerchant(u.id);
  }

  // This endpoint must be reachable before a merchant record exists so users
  // can see and submit the onboarding form. getDashboard only returns
  // application status until the merchant is approved.
  @Get('dashboard')
  dashboard(@CurrentUser() u: any) {
    return this.svc.getDashboard(u.id);
  }

  @Permissions('merchant:read')
  @Get('qr')
  getQr(@CurrentUser() u: any) {
    return this.svc.getMerchantQr(u.id);
  }

  @Permissions('merchant:read')
  @Get('transactions')
  transactions(@CurrentUser() u: any, @Query() q: any) {
    return this.svc.getTransactions(u.id, q);
  }

  @Permissions('merchant:write')
  @Post('payout')
  @ApiOperation({
    deprecated: true,
    summary: 'Retired. Answers 410. Use Withdraw or POST /business/payouts.',
  })
  payout(@CurrentUser() u: any, @Body() dto: PayoutDto) {
    return this.svc.requestPayout(u.id, dto);
  }

  @Permissions('merchant:read')
  @Get('payouts')
  payouts(@CurrentUser() u: any, @Query() q: any) {
    return this.svc.getPayouts(u.id, q);
  }

  @Permissions('merchant:write')
  @Post('qr/regenerate')
  regenQr(@CurrentUser() u: any) {
    return this.svc.regenerateQr(u.id);
  }
}

@ApiTags('Merchants')
@Controller({ path: 'merchants', version: '1' })
export class PublicMerchantsController {
  private readonly logger = new Logger(PublicMerchantsController.name);

  constructor(private readonly qrPayments: QrPaymentsService) {}

  @Public()
  @Get('public/:id')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: 'Get public merchant details for QR checkout' })
  async getPublicMerchant(@Param('id') merchantId: string) {
    try {
      return await this.qrPayments.getPublicMerchant(merchantId);
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      this.logger.error(
        `Public merchant lookup failed for ${merchantId}`,
        error instanceof Error ? error.stack : String(error),
      );
      throw error;
    }
  }
}
