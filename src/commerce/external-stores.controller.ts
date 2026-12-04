import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  NotFoundException,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiExcludeEndpoint, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import {
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import type { Request, Response } from 'express';
import { JwtGuard } from '../common/guards/jwt.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { BusinessAccessService } from '../business-ops/business-access.service';
import { ExternalStoresService } from './external-stores.service';

class ConnectStoreDto {
  @IsIn(['shopify', 'woocommerce']) platform!: 'shopify' | 'woocommerce';
  /** Shopify: mystore.myshopify.com. WooCommerce: https://shop.example.com */
  @IsString() @MinLength(3) @MaxLength(255) shopDomain!: string;
  @IsOptional() @IsString() @MaxLength(200) consumerKey?: string;
  @IsOptional() @IsString() @MaxLength(200) consumerSecret?: string;
}

class FulfilDto {
  @IsString() @MinLength(2) @MaxLength(120) tracking!: string;
  @IsOptional() @IsString() @MaxLength(80) company?: string;
  @IsOptional() @IsString() @MaxLength(500) url?: string;
}

type RawRequest = Request & { rawBody?: string };

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Raw query with only string or string[] values. */
function queryOf(req: Request) {
  const out: Record<string, string | string[] | undefined> = {};
  for (const [k, v] of Object.entries(req.query ?? {})) {
    if (typeof v === 'string') out[k] = v;
    else if (Array.isArray(v) && v.every((x) => typeof x === 'string'))
      out[k] = v;
  }
  return out;
}

@ApiTags('Business stores')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard)
@Controller({ path: 'business/stores', version: '1' })
export class ExternalStoresController {
  constructor(
    private readonly access: BusinessAccessService,
    private readonly stores: ExternalStoresService,
  ) {}

  @Get()
  async list(@CurrentUser() u: any) {
    const actor = await this.access.resolve(u.id, 'developers:read');
    return this.stores.list(actor.business.id);
  }

  /** Shopify returns an install link. WooCommerce connects with the keys. */
  @Post()
  async connect(@CurrentUser() u: any, @Body() dto: ConnectStoreDto) {
    const actor = await this.access.resolve(u.id, 'developers:manage');
    return this.stores.connect(actor.business.id, u.id, dto.platform, {
      shopDomain: dto.shopDomain,
      consumerKey: dto.consumerKey,
      consumerSecret: dto.consumerSecret,
    });
  }

  @Post(':id/sync')
  async sync(@CurrentUser() u: any, @Param('id', ParseUUIDPipe) id: string) {
    const actor = await this.access.resolve(u.id, 'developers:manage');
    return this.stores.sync(actor.business.id, id);
  }

  @Get(':id/orders')
  async orders(@CurrentUser() u: any, @Param('id', ParseUUIDPipe) id: string) {
    const actor = await this.access.resolve(u.id, 'developers:read');
    return this.stores.listOrders(actor.business.id, id);
  }

  @Post(':id/orders/:orderId/fulfil')
  async fulfil(
    @CurrentUser() u: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('orderId', ParseUUIDPipe) orderId: string,
    @Body() dto: FulfilDto,
  ) {
    const actor = await this.access.resolve(u.id, 'developers:manage');
    return this.stores.fulfil(actor.business.id, id, orderId, {
      number: dto.tracking,
      company: dto.company,
      url: dto.url,
    });
  }

  @Delete(':id')
  async disconnect(
    @CurrentUser() u: any,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    const actor = await this.access.resolve(u.id, 'developers:manage');
    return this.stores.disconnect(actor.business.id, id);
  }
}

/**
 * Public endpoints Shopify and WooCommerce call. Every one checks a signature.
 * They read `req` directly so the global input pipes never touch provider
 * payloads (order notes and titles can hold any text).
 */
@ApiTags('Store integrations')
@Controller({ path: 'integrations', version: '1' })
export class StoreIntegrationsController {
  constructor(private readonly stores: ExternalStoresService) {}

  @Get('shopify/callback')
  @ApiExcludeEndpoint()
  async shopifyCallback(@Req() req: RawRequest, @Res() res: Response) {
    const result = await this.stores.completeShopifyInstall(queryOf(req));
    return res.redirect(302, result.redirect);
  }

  @Get('shopify/launch')
  @ApiExcludeEndpoint()
  shopifyLaunch(@Req() req: RawRequest, @Res() res: Response) {
    return res.redirect(302, this.stores.launchRedirect(queryOf(req)));
  }

  @Post('shopify/webhooks')
  @SkipThrottle()
  @HttpCode(200)
  @ApiExcludeEndpoint()
  shopifyWebhook(@Req() req: RawRequest) {
    return this.stores.handleShopifyWebhook(req.headers, req.rawBody, req.body);
  }

  @Post('woocommerce/webhooks/:id')
  @SkipThrottle()
  @HttpCode(200)
  @ApiExcludeEndpoint()
  wooWebhook(@Req() req: RawRequest) {
    const id = String(req.params?.id ?? '');
    if (!UUID_RE.test(id)) throw new NotFoundException();
    return this.stores.handleWooWebhook(id, req.headers, req.rawBody, req.body);
  }
}
