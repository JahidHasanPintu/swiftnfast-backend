import { BadRequestException, Body, Controller, Delete, Get, Param, Post, Put } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { SmsService } from './sms.service';

type Contact = { name: string; phone: string };

@Controller('api/v1/sms/marketing')
export class SmsMarketingController {
  constructor(
    @InjectModel('SmsContactGroup') private readonly groupModel: Model<any>,
    @InjectModel('SmsCampaign') private readonly campaignModel: Model<any>,
    @InjectModel('SmsCampaignRecipient') private readonly recipientModel: Model<any>,
    private readonly smsService: SmsService,
  ) {}

  private normalizeContacts(contacts: any[]): Contact[] {
    const seen = new Set<string>();
    const out: Contact[] = [];
    for (const c of contacts || []) {
      const phone = this.smsService.normalizePhone(String(c?.phone || ''));
      if (!phone || phone.length < 11 || seen.has(phone)) continue;
      seen.add(phone);
      out.push({ name: String(c?.name || '').trim(), phone });
    }
    return out;
  }

  @Get('groups')
  async listGroups() {
    const groups = await this.groupModel.find().sort({ createdAt: -1 }).lean().exec();
    return { success: true, data: (groups || []).map((g: any) => ({ ...g, contactCount: (g.contacts || []).length })) };
  }

  @Post('groups')
  async createGroup(@Body() body: { name?: string; contacts?: any[] }) {
    const name = String(body.name || '').trim();
    if (!name) throw new BadRequestException('Group name is required');
    const contacts = this.normalizeContacts(body.contacts || []);
    if (contacts.length === 0) throw new BadRequestException('No valid contacts found');
    const group = await this.groupModel.create({ name, contacts });
    return { success: true, data: group, message: 'Group created' };
  }

  @Put('groups/:id')
  async updateGroup(@Param('id') id: string, @Body() body: { name?: string; contacts?: any[] }) {
    const $set: any = {};
    if (body.name !== undefined) {
      const name = String(body.name).trim();
      if (!name) throw new BadRequestException('Group name is required');
      $set.name = name;
    }
    if (body.contacts !== undefined) $set.contacts = this.normalizeContacts(body.contacts);
    const group = await this.groupModel.findByIdAndUpdate(id, { $set }, { new: true }).lean().exec();
    if (!group) throw new BadRequestException('Group not found');
    return { success: true, data: group, message: 'Group updated' };
  }

  @Delete('groups/:id')
  async deleteGroup(@Param('id') id: string) {
    const res = await this.groupModel.findByIdAndDelete(id).exec();
    if (!res) throw new BadRequestException('Group not found');
    return { success: true, message: 'Group deleted' };
  }

  @Post('send')
  async send(@Body() body: { groupId?: string; message?: string }) {
    const message = String(body.message || '').trim();
    if (!message) throw new BadRequestException('Message is required');
    if (!body.groupId) throw new BadRequestException('Group is required');

    const group: any = await this.groupModel.findById(body.groupId).lean().exec();
    if (!group) throw new BadRequestException('Group not found');
    const contacts: Contact[] = ((group as any).contacts || []) as Contact[];
    if (contacts.length === 0) throw new BadRequestException('Selected group has no contacts');

    const campaign = await this.campaignModel.create({
      groupId: (group as any)._id,
      groupName: (group as any).name,
      message,
      status: 'PENDING',
      total: contacts.length,
      pending: contacts.length,
      sent: 0,
      failed: 0,
    });

    await this.recipientModel.insertMany(
      contacts.map((c) => ({ campaignId: campaign._id, name: c.name || '', phone: c.phone, status: 'PENDING', attempts: 0 })),
      { ordered: false },
    );

    return { success: true, message: 'Campaign queued. Sending in background.', data: campaign };
  }

  @Get('campaigns')
  async campaigns() {
    const items = await this.campaignModel.find().sort({ createdAt: -1 }).limit(30).lean().exec();
    return { success: true, data: items };
  }

  @Get('campaigns/:id')
  async campaign(@Param('id') id: string) {
    const campaign = await this.campaignModel.findById(id).lean().exec();
    if (!campaign) throw new BadRequestException('Campaign not found');
    const [sent, failed, pending] = await Promise.all([
      this.recipientModel.countDocuments({ campaignId: id, status: 'SENT' }),
      this.recipientModel.countDocuments({ campaignId: id, status: 'FAILED' }),
      this.recipientModel.countDocuments({ campaignId: id, status: 'PENDING' }),
    ]);
    return { success: true, data: { ...campaign, sent, failed, pending } };
  }

  @Post('campaigns/:id/resend-failed')
  async resendFailed(@Param('id') id: string) {
    const campaign = await this.campaignModel.findById(id).exec();
    if (!campaign) throw new BadRequestException('Campaign not found');
    const failed = await this.recipientModel.countDocuments({ campaignId: id, status: 'FAILED' }).exec();
    if (failed === 0) throw new BadRequestException('No failed recipients to resend');

    await this.recipientModel.updateMany(
      { campaignId: id, status: 'FAILED' },
      { $set: { status: 'PENDING', error: '', responseCode: '' } },
    ).exec();

    const [sentCount, failedCount, pendingCount, total] = await Promise.all([
      this.recipientModel.countDocuments({ campaignId: id, status: 'SENT' }),
      this.recipientModel.countDocuments({ campaignId: id, status: 'FAILED' }),
      this.recipientModel.countDocuments({ campaignId: id, status: 'PENDING' }),
      this.recipientModel.countDocuments({ campaignId: id }),
    ]);

    campaign.status = 'PENDING';
    campaign.sent = sentCount;
    campaign.failed = failedCount;
    campaign.pending = pendingCount;
    campaign.total = total;
    campaign.completedAt = null;
    campaign.lastError = '';
    await campaign.save();

    return { success: true, message: `Re-queued ${pendingCount} failed message(s)`, data: campaign };
  }
}
