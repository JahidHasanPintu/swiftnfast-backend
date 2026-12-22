import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { SmsService } from './sms.service';

@Injectable()
export class SmsCampaignWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('SmsCampaignWorker');
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    @InjectModel('SmsCampaign') private readonly campaignModel: Model<any>,
    @InjectModel('SmsCampaignRecipient') private readonly recipientModel: Model<any>,
    private readonly smsService: SmsService,
  ) {}

  onModuleInit() {
    // resume interrupted campaigns after restart
    this.timer = setInterval(() => this.tick().catch((e) => this.logger.error(e?.message || e)), 3000);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const campaign = await this.campaignModel
        .findOne({ status: { $in: ['PENDING', 'RUNNING'] } })
        .sort({ createdAt: 1 })
        .exec();
      if (!campaign) return;

      if (campaign.status === 'PENDING') {
        campaign.status = 'RUNNING';
        campaign.startedAt = campaign.startedAt || new Date();
        await campaign.save();
      }

      const batch = await this.recipientModel
        .find({ campaignId: campaign._id, status: 'PENDING' })
        .sort({ _id: 1 })
        .limit(10)
        .lean()
        .exec();

      if (!batch.length) {
        await this.finalize(campaign._id);
        return;
      }

      for (const r of batch) {
        try {
          const res = await this.smsService.sendSms(r.phone, campaign.message, 'MARKETING');
          await this.recipientModel.updateOne(
            { _id: r._id, status: 'PENDING' },
            {
              $set: {
                status: res.success ? 'SENT' : 'FAILED',
                responseCode: res.code || '',
                error: res.success ? '' : (res.body || '').slice(0, 500),
                sentAt: new Date(),
              },
              $inc: { attempts: 1 },
            },
          ).exec();
          await this.campaignModel.updateOne(
            { _id: campaign._id },
            { $inc: { [res.success ? 'sent' : 'failed']: 1, pending: -1 } },
          ).exec();
        } catch (err: any) {
          await this.recipientModel.updateOne(
            { _id: r._id, status: 'PENDING' },
            { $set: { status: 'FAILED', error: String(err?.message || err).slice(0, 500), sentAt: new Date() }, $inc: { attempts: 1 } },
          ).exec();
          await this.campaignModel.updateOne({ _id: campaign._id }, { $inc: { failed: 1, pending: -1 }, $set: { lastError: String(err?.message || err) } }).exec();
        }
      }

      await this.finalize(campaign._id);
    } finally {
      this.running = false;
    }
  }

  private async finalize(campaignId: any) {
    const pending = await this.recipientModel.countDocuments({ campaignId, status: 'PENDING' }).exec();
    if (pending > 0) return;
    const [sent, failed, total] = await Promise.all([
      this.recipientModel.countDocuments({ campaignId, status: 'SENT' }).exec(),
      this.recipientModel.countDocuments({ campaignId, status: 'FAILED' }).exec(),
      this.recipientModel.countDocuments({ campaignId }).exec(),
    ]);
    await this.campaignModel.updateOne(
      { _id: campaignId, status: { $in: ['PENDING', 'RUNNING'] } },
      { $set: { status: failed > 0 ? 'COMPLETED_WITH_ERRORS' : 'COMPLETED', sent, failed, pending: 0, total, completedAt: new Date() } },
    ).exec();
  }
}
