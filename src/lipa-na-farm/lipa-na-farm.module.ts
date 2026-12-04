import { forwardRef, Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { SecurityModule } from '../security/security.module';
import { PaystackModule } from '../paystack/paystack.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { KycGuard } from '../common/guards/kyc.guard';
import { LipaNaFarmController } from './lipa-na-farm.controller';
import { LipaNaFarmService } from './lipa-na-farm.service';

@Module({
  imports: [
    AuthModule,
    SecurityModule,
    forwardRef(() => PaystackModule),
    NotificationsModule,
  ],
  controllers: [LipaNaFarmController],
  providers: [LipaNaFarmService, KycGuard],
  exports: [LipaNaFarmService],
})
export class LipaNaFarmModule {}
