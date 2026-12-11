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
import { JwtGuard } from '../common/guards/jwt.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { UserRole } from '../common/enums';
import { CommerceExtrasService } from './commerce-extras.service';

type U = { id: string };

@ApiTags('Dropship - margin preview')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard)
@Controller({ path: 'merchant/dropship', version: '1' })
export class DropshipPreviewController {
  constructor(private readonly svc: CommerceExtrasService) {}

  /** Margin preview before importing a listing. No write. */
  @Get('listings/preview')
  preview(
    @Query('variant_id', ParseUUIDPipe) variantId: string,
    @Query('retail_price') retail: string,
  ) {
    return this.svc.marginPreview(variantId, Number(retail));
  }
}

@ApiTags('Admin - Commerce & Cargo ops')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller({ path: 'admin/commerce-ops', version: '1' })
export class AdminCommerceOpsController {
  constructor(private readonly svc: CommerceExtrasService) {}

  @Get('listings/pending')
  pending(@Query('page') p?: string) {
    return this.svc.pendingListings(p);
  }

  @Post('listings/:id/:decision')
  review(
    @CurrentUser() u: U,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('decision') decision: string,
    @Body() b: Record<string, unknown>,
  ) {
    return this.svc.reviewListing(
      u.id,
      id,
      decision,
      typeof b?.note === 'string' ? b.note : undefined,
    );
  }

  @Get('delivery-jobs')
  jobs(@Query('status') status?: string, @Query('page') p?: string) {
    return this.svc.deliveryJobs(status, p);
  }

  @Get('fleet-documents')
  docs(@Query('state') state?: string, @Query('page') p?: string) {
    return this.svc.fleetDocuments(state, p);
  }

  @Get('sync-jobs')
  sync(
    @Query('status') status?: string,
    @Query('connection_id') c?: string,
    @Query('page') p?: string,
  ) {
    return this.svc.syncJobs(status, c, p);
  }

  @Get('settlements/reconciliation')
  recon(@Query('from') from?: string, @Query('to') to?: string) {
    return this.svc.reconciliation(from, to);
  }
}
