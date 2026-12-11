import { Global, Module } from '@nestjs/common';
import { PrismaModule } from '../database/prisma.module';
import { ReferralRewardsService } from './referral-rewards.service';
import {
  AdminReferralRewardsController,
  ReferralRewardsController,
} from './referral-rewards.controller';

@Global()
@Module({
  imports: [PrismaModule],
  controllers: [ReferralRewardsController, AdminReferralRewardsController],
  providers: [ReferralRewardsService],
  exports: [ReferralRewardsService],
})
export class ReferralRewardsModule {}
