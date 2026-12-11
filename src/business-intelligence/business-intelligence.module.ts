import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { BusinessOpsModule } from '../business-ops/business-ops.module';
import { BusinessIntelligenceController } from './business-intelligence.controller';
import { BusinessIntelligenceService } from './business-intelligence.service';
import { BiLedgerController } from './bi-ledger.controller';
import { BiLedgerService } from './bi-ledger.service';

@Module({
  imports: [AuthModule, BusinessOpsModule],
  controllers: [BusinessIntelligenceController, BiLedgerController],
  providers: [BusinessIntelligenceService, BiLedgerService],
})
export class BusinessIntelligenceModule {}
