import { AuthModule } from '../auth/auth.module';
import { AgentPaymentsModule } from '../agent-payments/agent-payments.module';
import { Module, forwardRef } from '@nestjs/common';
import { WalletsModule } from '../wallets/wallets.module';
import { TravelModule } from '../travel/travel.module';
import { AiAssistantController } from './ai-assistant.controller';
import { AiAssistantService } from './ai-assistant.service';
import { AiProvider } from './ai-provider';
import { AiToolsService } from './ai-tools.service';
import { VoiceService } from './voice.service';
import { CurrencyModule } from '../currency/currency.module';
import { MkulimaBillingService } from './mkulima-billing.service';
import { MkulimaBillingController } from './mkulima-billing.controller';
import { MkulimaChatService } from './mkulima-chat.service';
import { MkulimaPhase1Controller } from './mkulima-phase1.controller';

@Module({
  imports: [
    // RolesGuard needs JwtService (exported by AuthModule).
    forwardRef(() => AuthModule),
    WalletsModule,
    TravelModule,
    AgentPaymentsModule,
    CurrencyModule,
  ],
  controllers: [
    AiAssistantController,
    MkulimaBillingController,
    MkulimaPhase1Controller,
  ],
  providers: [
    AiAssistantService,
    AiProvider,
    AiToolsService,
    VoiceService,
    MkulimaBillingService,
    MkulimaChatService,
  ],
  exports: [MkulimaBillingService, MkulimaChatService],
})
export class AiAssistantModule {}
