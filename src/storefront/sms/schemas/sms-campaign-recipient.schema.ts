import * as mongoose from 'mongoose';

export const SmsCampaignRecipientSchema = new mongoose.Schema(
  {
    campaignId: { type: mongoose.Schema.Types.ObjectId, ref: 'SmsCampaign', index: true, required: true },
    name: { type: String, default: '' },
    phone: { type: String, required: true },
    status: { type: String, enum: ['PENDING', 'SENT', 'FAILED'], default: 'PENDING', index: true },
    responseCode: { type: String, default: '' },
    error: { type: String, default: '' },
    attempts: { type: Number, default: 0 },
    sentAt: { type: Date, default: null },
  },
  { timestamps: true },
);

SmsCampaignRecipientSchema.index({ campaignId: 1, status: 1 });
export default SmsCampaignRecipientSchema;
