import { Controller, Get, Query } from '@nestjs/common';
import { FeesService } from './fees.service';

/** Public, read-only fee schedule so apps never hardcode rates. */
@Controller('fees')
export class FeesController {
  constructor(private readonly fees: FeesService) {}

  @Get()
  schedule() {
    return this.fees.publicSchedule();
  }

  @Get('deposit-quote')
  depositQuote(
    @Query('method') method: string,
    @Query('amount') amount: string,
  ) {
    return this.fees.depositQuote(method, Number(amount));
  }

  @Get('quote')
  quote(
    @Query('type') type: string,
    @Query('amount') amount: string,
    @Query('provider') provider?: string,
    @Query('country') country?: string,
    @Query('currency') currency?: string,
  ) {
    return this.fees.quote(type, Number(amount), {
      provider,
      country,
      currency,
    });
  }
}
