import {
  Body,
  Controller,
  Get,
  Headers,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { IsNumber, IsOptional, IsString, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtGuard } from '../common/guards/jwt.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { FamWalletService } from './fam-wallet.service';
import { FamTradeService } from './fam-trade.service';

class FamAmountDto {
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 6 })
  @Min(0.000001)
  @Max(1_000_000)
  amount!: number;
}

class FamSendDto extends FamAmountDto {
  @IsOptional()
  @IsString()
  to_address?: string;

  @IsOptional()
  @IsString()
  to_username?: string;
}

@ApiTags('FAM')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard)
@Controller({ path: 'fam', version: '1' })
export class FamController {
  constructor(
    private readonly svc: FamWalletService,
    private readonly trade: FamTradeService,
  ) {}

  /** Price is fixed: 1 FARM = 1 FAM, no fee. */
  @Get('quote')
  quote(@Query('side') side = 'buy', @Query('amount') amount = '0') {
    return this.trade.quote(side, Number(amount));
  }

  @Get('orders')
  orders(@CurrentUser() u: { id: string }) {
    return this.trade.history(u.id);
  }

  @Post('buy')
  buy(
    @CurrentUser() u: { id: string },
    @Body() b: FamAmountDto,
    @Headers('idempotency-key') idem?: string,
  ) {
    return this.trade.buy(u.id, b.amount, idem);
  }

  @Post('sell')
  sell(
    @CurrentUser() u: { id: string },
    @Body() b: FamAmountDto,
    @Headers('idempotency-key') idem?: string,
  ) {
    return this.trade.sell(u.id, b.amount, idem);
  }

  @Post('send')
  send(
    @CurrentUser() u: { id: string },
    @Body() b: FamSendDto,
    @Headers('idempotency-key') idem?: string,
  ) {
    return this.trade.send(
      u.id,
      b.amount,
      { address: b.to_address, username: b.to_username },
      idem,
    );
  }

  @Get()
  mine(@CurrentUser() u: { id: string }) {
    return this.svc.mine(u.id);
  }

  @Post('opt-in')
  optIn(@CurrentUser() u: { id: string }) {
    return this.svc.optIn(u.id);
  }
}
