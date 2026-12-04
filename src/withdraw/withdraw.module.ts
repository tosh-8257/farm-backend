import { forwardRef, Module } from '@nestjs/common';
import { WithdrawController } from './withdraw.controller';
import { WithdrawService } from './withdraw.service';
import { DatabaseModule } from '../database/database.module';
import { AuthModule } from '../auth/auth.module';
import { PaystackModule } from '../paystack/paystack.module';
import { IvorypayModule } from '../ivorypay/ivorypay.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { SecurityModule } from '../security/security.module';
import { CurrencyModule } from '../currency/currency.module';
import { KycGuard } from '../common/guards/kyc.guard';
import { WebsocketModule } from '../websocket/websocket.module';
import { NowpaymentsModule } from '../nowpayments/nowpayments.module';
import { ChainWalletModule } from '../chain-wallet/chain-wallet.module';
import { OnchainWithdrawService } from './onchain/onchain-withdraw.service';
import {
  AdminOnchainWithdrawController,
  OnchainWithdrawController,
} from './onchain/onchain-withdraw.controller';

@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    forwardRef(() => PaystackModule),
    NotificationsModule,
    IvorypayModule,
    SecurityModule,
    CurrencyModule,
    WebsocketModule,
    NowpaymentsModule,
    ChainWalletModule,
  ],
  controllers: [
    WithdrawController,
    OnchainWithdrawController,
    AdminOnchainWithdrawController,
  ],
  providers: [WithdrawService, OnchainWithdrawService, KycGuard],
  exports: [WithdrawService, OnchainWithdrawService],
})
export class WithdrawModule {}
