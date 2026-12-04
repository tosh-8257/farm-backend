import { Body, Controller, Get, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsNumber, Max, Min, ValidateNested } from 'class-validator';
import { JwtGuard } from '../common/guards/jwt.guard';
import { MapboxService } from './mapbox.service';

class PointDto {
  @IsNumber() @Min(-90) @Max(90) lat!: number;
  @IsNumber() @Min(-180) @Max(180) lng!: number;
}

class RouteDto {
  @ValidateNested() @Type(() => PointDto) from!: PointDto;
  @ValidateNested() @Type(() => PointDto) to!: PointDto;
}

const num = (v?: string) => (v == null || v === '' ? NaN : Number(v));

@ApiTags('Maps')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard)
@Controller({ path: 'maps', version: '1' })
export class MapsController {
  constructor(private readonly maps: MapboxService) {}

  @Get('config')
  config() {
    return { data: this.maps.publicConfig() };
  }

  @Get('geocode')
  async geocode(
    @Query('q') q = '',
    @Query('lat') lat?: string,
    @Query('lng') lng?: string,
  ) {
    const near = { lat: num(lat), lng: num(lng) };
    return { data: await this.maps.geocode(q, near) };
  }

  @Get('reverse')
  async reverse(@Query('lat') lat?: string, @Query('lng') lng?: string) {
    return { data: await this.maps.reverse({ lat: num(lat), lng: num(lng) }) };
  }

  @Post('route')
  async route(@Body() dto: RouteDto) {
    return { data: await this.maps.route(dto.from, dto.to) };
  }
}
