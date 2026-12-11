import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import {
  AdminCommunityController,
  CommunityController,
} from './community.controller';
import { CommunityService } from './community.service';

@Module({
  imports: [AuthModule],
  controllers: [CommunityController, AdminCommunityController],
  providers: [CommunityService],
})
export class CommunityModule {}
