import { Global, Module } from '@nestjs/common';
import { PrismaModule } from '../database/prisma.module';
import { ChainWalletModule } from '../chain-wallet/chain-wallet.module';
import { ReferralFamPayoutService } from './referral-fam-payout.service';
import { ReferralRewardsService } from './referral-rewards.service';
import {
  AdminReferralRewardsController,
  ReferralRewardsController,
} from './referral-rewards.controller';

@Global()
@Module({
  imports: [PrismaModule, ChainWalletModule],
  controllers: [ReferralRewardsController, AdminReferralRewardsController],
  providers: [ReferralRewardsService, ReferralFamPayoutService],
  exports: [ReferralRewardsService, ReferralFamPayoutService],
})
export class ReferralRewardsModule {}
