import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { FamBridgeTransfersService } from './fam-bridge-transfers.service';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtGuard } from '../common/guards/jwt.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { UserRole } from '../common/enums';
import { FamBridgeService } from './fam-bridge.service';
import {
  FamBridgePrepareDto,
  FamBridgeRegisterDto,
  FamBridgeSendDto,
  FamBridgeTrackDto,
  FamBridgeWalletCallsDto,
} from './fam-bridge.dto';

@ApiTags('FAM multichain')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard)
@Controller({ path: 'fam-bridge', version: '1' })
export class FamBridgeController {
  constructor(
    private readonly svc: FamBridgeService,
    private readonly transfers: FamBridgeTransfersService,
  ) {}

  /** Bridge FAM from the user's FΛЯM Algorand wallet to an EVM chain. */
  @Post('send')
  send(
    @CurrentUser() u: { id: string },
    @Body() b: FamBridgeSendDto,
    @Headers('idempotency-key') idem?: string,
  ) {
    return this.transfers.send(u.id, b, idem ?? b.idempotency_key);
  }

  /** Register an EVM source tx so the relayer redeems it automatically. */
  @Post('register')
  register(@CurrentUser() u: { id: string }, @Body() b: FamBridgeRegisterDto) {
    return this.transfers.register(u.id, b);
  }

  /** approve + transfer calldata for the user's own EVM wallet. */
  @Post('wallet-calls')
  walletCalls(@Body() b: FamBridgeWalletCallsDto) {
    return this.transfers.walletCalls(b);
  }

  @Get('transfers')
  list(@CurrentUser() u: { id: string }) {
    return this.transfers.list(u.id);
  }

  /** receiveMessage(vaa) calldata so the user can claim with any EVM wallet. */
  @Get('transfers/:id/claim')
  claim(
    @CurrentUser() u: { id: string },
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.transfers.claim(u.id, id);
  }

  @Get('status')
  status() {
    return this.svc.status(false);
  }

  @Post('prepare')
  prepare(@Body() dto: FamBridgePrepareDto) {
    return this.svc.prepare(dto);
  }

  @Get('track')
  track(@Query() dto: FamBridgeTrackDto) {
    return this.svc.track(dto);
  }
}

@ApiTags('Admin - FAM multichain')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller({ path: 'admin/fam-bridge', version: '1' })
export class AdminFamBridgeController {
  constructor(private readonly svc: FamBridgeService) {}

  @Get('status')
  status() {
    return this.svc.status(true);
  }
}
