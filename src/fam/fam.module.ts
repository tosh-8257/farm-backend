import { Module } from '@nestjs/common';
import { PrismaModule } from '../database/prisma.module';
import { ChainWalletModule } from '../chain-wallet/chain-wallet.module';
import { FamController } from './fam.controller';
import { FamWalletService } from './fam-wallet.service';
import { FamTradeService } from './fam-trade.service';

@Module({
  imports: [PrismaModule, ChainWalletModule],
  controllers: [FamController],
  providers: [FamWalletService, FamTradeService],
  exports: [FamWalletService],
})
export class FamModule {}
