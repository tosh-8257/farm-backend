import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import {
  IsBoolean,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { JwtGuard } from '../common/guards/jwt.guard';
import { KycGuard } from '../common/guards/kyc.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { LipaNaFarmService } from './lipa-na-farm.service';

class LipaTargetDto {
  @IsIn(['till', 'paybill', 'mobile']) kind!: 'till' | 'paybill' | 'mobile';
  @IsString() @MaxLength(20) destination!: string;
  @IsOptional() @IsString() @MaxLength(50) accountReference?: string;
  @IsNumber() amount!: number;
}

class LipaPayDto extends LipaTargetDto {
  @IsString() @MinLength(8) @MaxLength(120) idempotencyKey!: string;
  @IsOptional() @IsString() @MinLength(4) pin?: string;
  @IsOptional() @IsBoolean() biometric_auth?: boolean;
  @IsOptional() @IsString() device_fingerprint?: string;
  @IsOptional() @IsBoolean() saveRecipient?: boolean;
  @IsOptional() @IsString() @MaxLength(60) nickname?: string;
}

class SaveRecipientDto {
  @IsBoolean() saved!: boolean;
  @IsOptional() @IsString() @MaxLength(60) nickname?: string;
}

@ApiTags('Lipa na FARM')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard)
@Controller({ path: 'lipa-na-farm', version: '1' })
export class LipaNaFarmController {
  constructor(private readonly lipa: LipaNaFarmService) {}

  @Get('config')
  config() {
    return this.lipa.config();
  }

  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('quote')
  quote(@CurrentUser() u: any, @Body() dto: LipaTargetDto) {
    return this.lipa.quote(u.id, dto);
  }

  @UseGuards(KycGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('pay')
  pay(@CurrentUser() u: any, @Body() dto: LipaPayDto) {
    return this.lipa.pay(u.id, dto);
  }

  @Get('payments')
  list(@CurrentUser() u: any, @Query('limit') limit?: string) {
    return this.lipa.list(u.id, Number(limit) || 20);
  }

  @Get('payments/:id')
  receipt(@CurrentUser() u: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.lipa.getReceipt(u.id, id);
  }

  @Get('recipients')
  recipients(@CurrentUser() u: any) {
    return this.lipa.recipients(u.id);
  }

  @Patch('recipients/:id')
  save(
    @CurrentUser() u: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SaveRecipientDto,
  ) {
    return this.lipa.setSaved(u.id, id, dto.saved, dto.nickname);
  }

  @Delete('recipients/:id')
  remove(@CurrentUser() u: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.lipa.removeRecipient(u.id, id);
  }
}
