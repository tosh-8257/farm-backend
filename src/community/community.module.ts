import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { RedisModule } from '../common/redis/redis.module';
import { WebsocketModule } from '../websocket/websocket.module';
import {
  AdminCommunityController,
  CommunityController,
} from './community.controller';
import { CommunityService } from './community.service';
import { CommunityChatService } from './community-chat.service';
import { CommunityCampaignsService } from './community-campaigns.service';
import { FamConversionService } from './fam-conversion.service';
import {
  AdminCommunityExtendedController,
  BusinessCampaignsController,
  CommunityChatController,
} from './community-extended.controller';

@Module({
  imports: [DatabaseModule, RedisModule, WebsocketModule],
  controllers: [
    CommunityController,
    AdminCommunityController,
    CommunityChatController,
    BusinessCampaignsController,
    AdminCommunityExtendedController,
  ],
  providers: [
    CommunityService,
    CommunityChatService,
    CommunityCampaignsService,
    FamConversionService,
  ],
  exports: [
    CommunityService,
    CommunityChatService,
    CommunityCampaignsService,
    FamConversionService,
  ],
})
export class CommunityModule {}
