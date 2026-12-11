import { Module } from '@nestjs/common';
import { PrismaModule } from '../database/prisma.module';
import { ChainWalletModule } from '../chain-wallet/chain-wallet.module';
import { FamModule } from '../fam/fam.module';
import { FamBridgeService } from './fam-bridge.service';
import { FamBridgeTransfersService } from './fam-bridge-transfers.service';
import {
  AdminFamBridgeController,
  FamBridgeController,
} from './fam-bridge.controller';

@Module({
  imports: [PrismaModule, ChainWalletModule, FamModule],
  controllers: [FamBridgeController, AdminFamBridgeController],
  providers: [FamBridgeService, FamBridgeTransfersService],
  exports: [FamBridgeService],
})
export class FamBridgeModule {}
