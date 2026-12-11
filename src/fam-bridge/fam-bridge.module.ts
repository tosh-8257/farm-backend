import { Module } from '@nestjs/common';
import { FamBridgeService } from './fam-bridge.service';
import {
  AdminFamBridgeController,
  FamBridgeController,
} from './fam-bridge.controller';

@Module({
  controllers: [FamBridgeController, AdminFamBridgeController],
  providers: [FamBridgeService],
  exports: [FamBridgeService],
})
export class FamBridgeModule {}
