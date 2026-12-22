import { Module } from '@nestjs/common';
import { SmsService } from './sms.service';
import { SmsAdminController } from './sms-admin.controller';
import { SmsMarketingController } from './sms-marketing.controller';
import { SmsCampaignWorker } from './sms-campaign.worker';
import { DatabaseSchemasModule } from 'src/database/schemas.module';

@Module({
  imports: [DatabaseSchemasModule],
  controllers: [SmsAdminController, SmsMarketingController],
  providers: [SmsService, SmsCampaignWorker],
  exports: [SmsService],
})
export class SmsModule {}
