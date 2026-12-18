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
import { MkulimaAgentsService } from './mkulima-agents.service';
import { MkulimaTasksService } from './mkulima-tasks.service';
import { MkulimaPhase2Controller } from './mkulima-phase2.controller';
import { MkulimaSearchService } from './mkulima-search.service';
import { MkulimaMediaService } from './mkulima-media.service';
import { MkulimaDocumentService } from './mkulima-document.service';
import { MkulimaCodingService } from './mkulima-coding.service';
import { MkulimaVoiceService } from './mkulima-voice.service';
import { MkulimaPhase3Controller } from './mkulima-phase3.controller';
import { MkulimaAppBuilderService } from './mkulima-app-builder.service';
import { MkulimaIntegrationService } from './mkulima-integration.service';
import { MkulimaPhase4Controller } from './mkulima-phase4.controller';
import { MkulimaVultrProvider } from './mkulima-vultr.provider';
import { MkulimaComputerService } from './mkulima-computer.service';
import {
  MkulimaPhase5AdminController,
  MkulimaPhase5Controller,
} from './mkulima-phase5.controller';
import { MkulimaAutomationService } from './mkulima-automation.service';
import { MkulimaAdminDashboardService } from './mkulima-admin-dashboard.service';
import {
  MkulimaPhase6AdminController,
  MkulimaPhase6Controller,
} from './mkulima-phase6.controller';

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
    MkulimaPhase2Controller,
    MkulimaPhase3Controller,
    MkulimaPhase4Controller,
    MkulimaPhase5Controller,
    MkulimaPhase5AdminController,
    MkulimaPhase6Controller,
    MkulimaPhase6AdminController,
  ],
  providers: [
    AiAssistantService,
    AiProvider,
    AiToolsService,
    VoiceService,
    MkulimaBillingService,
    MkulimaChatService,
    MkulimaAgentsService,
    MkulimaTasksService,
    MkulimaSearchService,
    MkulimaMediaService,
    MkulimaDocumentService,
    MkulimaCodingService,
    MkulimaVoiceService,
    MkulimaAppBuilderService,
    MkulimaIntegrationService,
    MkulimaVultrProvider,
    MkulimaComputerService,
    MkulimaAutomationService,
    MkulimaAdminDashboardService,
  ],
  exports: [
    MkulimaBillingService,
    MkulimaChatService,
    MkulimaAgentsService,
    MkulimaTasksService,
    MkulimaSearchService,
    MkulimaMediaService,
    MkulimaDocumentService,
    MkulimaCodingService,
    MkulimaVoiceService,
    MkulimaAppBuilderService,
    MkulimaIntegrationService,
    MkulimaVultrProvider,
    MkulimaComputerService,
    MkulimaAutomationService,
    MkulimaAdminDashboardService,
  ],
})
export class AiAssistantModule {}
