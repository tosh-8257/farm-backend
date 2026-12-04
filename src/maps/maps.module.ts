import { Global, Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { MapboxService } from './mapbox.service';
import { MapsController } from './maps.controller';

@Global()
@Module({
  imports: [AuthModule],
  controllers: [MapsController],
  providers: [MapboxService],
  exports: [MapboxService],
})
export class MapsModule {}
