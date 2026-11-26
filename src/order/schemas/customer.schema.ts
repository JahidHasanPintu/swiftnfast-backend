import * as mongoose from 'mongoose';
import { phoneKeyOf } from '../customer/customer-identity';

export const CustomerSchema = new mongoose.Schema(
  {
    // Order-related fields (used by admin order system)
    customerId: { type: String }, // Unique customer identifier (e.g., 'PFU2-2334')
    contactNumber: { type: String, required: true },
    emailAddress: { type: String },
    shippingAddress: { type: String },
    districtName: { type: String },
    totalAdvance: { type: Number },
    grandTotal: { type: Number },
    sourceOfOrder: { type: String },
    customerDateOfBirth: { type: Date },
    customerJoiningDate: { type: Date },
    orderDate: { type: Date },
    createdBy: { type: String },

    // Profile fields (used by storefront)
    customerName: { type: String, required: true },
    phone: { type: String },
    address: { type: String },
    dateOfBirth: { type: Date },

    // Auth fields (used by storefront auth)
    password: { type: String },
    role: {
      type: String,
      enum: ['superAdmin', 'admin', 'user'],
      default: 'user',
    },
    isVerified: { type: Boolean, default: false },
    isDeleted: { type: Boolean, default: false },
    needsPasswordChange: { type: Boolean, default: true },
    passwordChangedAt: { type: Date },
    otp: { type: String },
    otpExpiry: { type: Date },
    otpVerified: { type: Boolean, default: false },
    otpAttempts: { type: Number, default: 0 },
    otpRequestedAt: { type: Date },
    resetToken: { type: String },
    resetTokenExpiry: { type: Date },
    status: {
      type: String,
      enum: ['active', 'inactive', 'blocked'],
      default: 'active',
    },

    // Identity (see customer-identity.ts). phoneKey is the canonical 11-digit
    // phone and is unique across live customers; emailKey is set only on
    // sign-in accounts and is unique too. A row folded into another customer
    // by the merge migration keeps mergedInto and loses both keys.
    phoneKey: { type: String },
    emailKey: { type: String },
    mergedInto: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer' },
    mergedAt: { type: Date },
  },
  { timestamps: true },
);

// Keep phoneKey in step with the phone fields on every write path, so the
// admin panel, dropship, sign-up and checkout all resolve the same person.
CustomerSchema.pre('save', function (next) {
  const doc: any = this;
  if (doc.mergedInto) {
    doc.phoneKey = undefined;
    doc.emailKey = undefined;
  } else if (
    doc.isNew ||
    doc.isModified('contactNumber') ||
    doc.isModified('phone') ||
    !doc.phoneKey
  ) {
    doc.phoneKey = phoneKeyOf(doc.contactNumber, doc.phone) || undefined;
  }
  next();
});

function syncPhoneKeyOnUpdate(this: any, next: () => void) {
  const update = this.getUpdate() || {};
  const set = update.$set || update;
  if (set && ('contactNumber' in set || 'phone' in set)) {
    const key = phoneKeyOf(set.contactNumber, set.phone);
    if (key) {
      if (update.$set) update.$set.phoneKey = key;
      else update.phoneKey = key;
      this.setUpdate(update);
    }
  }
  next();
}
CustomerSchema.pre('findOneAndUpdate', syncPhoneKeyOnUpdate);
CustomerSchema.pre('updateOne', syncPhoneKeyOnUpdate);

// Indexes
// One live customer per phone / sign-in email. Partial on the key existing, so
// rows without a real phone (synthetic GUEST-/OUT- contacts) and merged rows
// are not constrained. The old unique emailAddress index was never built on
// the live cluster (1300+ rows store ''), so it is replaced by emailKey.
CustomerSchema.index(
  { phoneKey: 1 },
  { unique: true, partialFilterExpression: { phoneKey: { $type: 'string' } } },
);
CustomerSchema.index(
  { emailKey: 1 },
  { unique: true, partialFilterExpression: { emailKey: { $type: 'string' } } },
);
CustomerSchema.index({ emailAddress: 1 });
CustomerSchema.index({ mergedInto: 1 });
CustomerSchema.index({ contactNumber: 1 });
CustomerSchema.index({ customerId: 1 });
CustomerSchema.index({ orderId: 1 });

export default CustomerSchema;
