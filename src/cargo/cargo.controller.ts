import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  IsBoolean,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  Min,
  MinLength,
} from 'class-validator';
import { JwtGuard } from '../common/guards/jwt.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { CargoPoints, CargoService } from './cargo.service';
import { EscrowPayService } from '../commerce/escrow-pay.service';

class QuoteDto {
  @IsString() fromZone!: string;
  @IsString() toZone!: string;
  @IsNumber() @Min(0.01) weightKg!: number;
  @IsOptional() @IsNumber() @Min(-90) @Max(90) pickupLat?: number;
  @IsOptional() @IsNumber() @Min(-180) @Max(180) pickupLng?: number;
  @IsOptional() @IsNumber() @Min(-90) @Max(90) deliveryLat?: number;
  @IsOptional() @IsNumber() @Min(-180) @Max(180) deliveryLng?: number;
}

function pointsOf(dto: QuoteDto): CargoPoints {
  return {
    pickup: { lat: dto.pickupLat, lng: dto.pickupLng },
    delivery: { lat: dto.deliveryLat, lng: dto.deliveryLng },
  };
}
class CancelShipmentDto {
  @IsOptional() @IsString() reason?: string;
}

class BookDto extends QuoteDto {
  @IsString() @MinLength(8) idempotencyKey!: string;
  @IsOptional() @IsString() pickupAddress?: string;
  @IsOptional() @IsString() deliveryAddress?: string;
  @IsOptional() @IsString() orderId?: string;
  @IsOptional() @IsString() @MinLength(4) pin?: string;
  @IsOptional() @IsBoolean() biometric_auth?: boolean;
  @IsOptional() @IsString() device_fingerprint?: string;
}

@ApiTags('Cargo')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard)
@Controller({ path: 'cargo', version: '1' })
export class CargoController {
  constructor(
    private readonly cargo: CargoService,
    private readonly escrow: EscrowPayService,
  ) {}

  @Get('zones')
  zones() {
    return this.cargo.listZones();
  }

  @Post('quotes')
  quote(@Body() dto: QuoteDto) {
    return this.cargo.quote(
      dto.fromZone,
      dto.toZone,
      dto.weightKg,
      pointsOf(dto),
    );
  }

  @Post('shipments')
  async book(@CurrentUser() u: any, @Body() dto: BookDto) {
    const points = pointsOf(dto);
    // One route lookup per booking: the charge and the booking use the same price.
    const route = await this.cargo.routeFor(points);
    const quote = await this.cargo.quote(
      dto.fromZone,
      dto.toZone,
      dto.weightKg,
      points,
      route,
    );
    const charge = await this.escrow.charge(u.id, {
      amount: quote.price_farm,
      idempotencyKey: `cargo-${dto.idempotencyKey}`,
      description: 'Cargo booking',
      pin: dto.pin,
      biometric_auth: dto.biometric_auth,
      device_fingerprint: dto.device_fingerprint,
    });
    return this.cargo.book(u.id, {
      ...dto,
      points,
      route,
      transactionId: charge.transactionId,
    });
  }

  @Get('shipments')
  list(
    @CurrentUser() u: any,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('sort') sort?: string,
    @Query('status') status?: string,
  ) {
    return this.cargo.listMine(u.id, { page, limit, sort, status });
  }

  @Get('shipments/:id')
  one(@CurrentUser() u: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.cargo.getMine(u.id, id);
  }

  @Get('shipments/:id/tracking')
  tracking(@CurrentUser() u: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.cargo.tracking(u.id, id);
  }

  @Get('shipments/:id/receipt')
  receipt(@CurrentUser() u: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.cargo.receipt(u.id, id);
  }

  @Post('shipments/:id/cancel')
  cancel(
    @CurrentUser() u: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelShipmentDto,
  ) {
    return this.cargo.cancel(u.id, id, dto?.reason);
  }
}
