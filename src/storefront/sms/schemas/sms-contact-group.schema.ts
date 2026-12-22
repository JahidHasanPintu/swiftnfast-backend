import * as mongoose from 'mongoose';

const SmsContactSchema = new mongoose.Schema(
  {
    name: { type: String, default: '' },
    phone: { type: String, required: true },
  },
  { _id: false },
);

export const SmsContactGroupSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    contacts: { type: [SmsContactSchema], default: [] },
  },
  { timestamps: true },
);

SmsContactGroupSchema.index({ name: 1 });
SmsContactGroupSchema.index({ 'contacts.phone': 1 });

export default SmsContactGroupSchema;
