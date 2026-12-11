import { Global, Module } from '@nestjs/common';
import { FeesController } from './fees.controller';
import { FeesService } from './fees.service';
import { FeeAdminController } from './fee-admin.controller';
import { FeeAdminService } from './fee-admin.service';

@Global()
@Module({
  controllers: [FeesController, FeeAdminController],
  providers: [FeesService, FeeAdminService],
  exports: [FeesService],
})
export class FeesModule {}
