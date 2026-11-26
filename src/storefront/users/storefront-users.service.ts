import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import * as bcrypt from 'bcrypt';
import { CustomerDocument } from '../../order/interfaces/customer.interface';
import {
  emailKeyOf,
  findLiveCustomerByEmail,
  findLiveCustomerByPhone,
} from '../../order/customer/customer-identity';

/** Profile fields a customer may change on their own account. */
const SELF_EDITABLE_FIELDS = [
  'name',
  'customerName',
  'email',
  'emailAddress',
  'phone',
  'contactNumber',
  'address',
  'shippingAddress',
  'districtName',
  'dateOfBirth',
  'customerDateOfBirth',
  'password',
] as const;

function sanitizeUser(user: any) {
  const doc = user.toObject ? user.toObject() : user;
  delete doc.password;
  delete doc.otp;
  delete doc.otpExpiry;
  delete doc.resetToken;
  delete doc.resetTokenExpiry;
  // Map customer fields to frontend-friendly names
  return {
    ...doc,
    id: doc._id,
    name: doc.customerName,
    email: doc.emailAddress,
    phone: doc.contactNumber || doc.phone,
  };
}

@Injectable()
export class StorefrontUsersService {
  constructor(
    @InjectModel('Customer')
    private readonly customerModel: Model<CustomerDocument>,
  ) {}

  async getProfile(userId: string) {
    const user = await this.customerModel.findById(userId).exec();
    if (!user) {
      throw new NotFoundException('User not found');
    }
    return sanitizeUser(user);
  }

  /**
   * Public lookup used by checkout to prefill the form. It only answers when
   * BOTH the email and the phone match the same customer, and returns only the
   * fields the form needs (never credentials).
   */
  async lookupByEmailAndPhone(email?: string, phone?: string) {
    const normalizedEmail = emailKeyOf(email);
    if (!normalizedEmail) return null;
    // One live customer per phone; answer only when the email is theirs too.
    const user = await findLiveCustomerByPhone(this.customerModel, phone);
    if (!user || emailKeyOf(user.emailAddress) !== normalizedEmail) return null;

    return {
      name: user.customerName || '',
      email: user.emailAddress || '',
      phone: user.contactNumber || user.phone || '',
      shippingAddress: user.shippingAddress || user.address || '',
      district: user.districtName || '',
    };
  }

  async updateProfile(userId: string, rawBody: any) {
    // A shopper edits their own profile only. Privileged and account-state
    // fields are never taken from this request - in particular `role`, which
    // would otherwise let a customer make themselves an admin.
    const body: any = {};
    for (const field of SELF_EDITABLE_FIELDS) {
      if (rawBody?.[field] !== undefined) body[field] = rawBody[field];
    }
    const newPhone = body.contactNumber || body.phone;
    if (newPhone) {
      const owner = await findLiveCustomerByPhone(this.customerModel, newPhone);
      if (owner && String(owner._id) !== String(userId)) {
        throw new BadRequestException(
          'This phone number already belongs to another customer',
        );
      }
    }
    const update = await this.buildUpdate(body);
    const user = await this.customerModel
      .findByIdAndUpdate(userId, update, { new: true })
      .exec();
    if (!user) {
      throw new NotFoundException('User not found');
    }
    return sanitizeUser(user);
  }

  async list(query: Record<string, any>) {
    const page = Number(query.page) || 1;
    const limit = Number(query.limit) || 10;
    const skip = (page - 1) * limit;

    const filter: Record<string, any> = { isDeleted: { $ne: true } };
    if (query.email)
      filter.emailAddress = { $regex: String(query.email), $options: 'i' };
    if (query.phone)
      filter.contactNumber = { $regex: String(query.phone), $options: 'i' };
    if (query.role) filter.role = query.role;
    if (query.status) filter.status = query.status;

    const sortField = query.sortBy || 'createdAt';
    const sortDir = query.sortOrder === 'asc' ? 1 : -1;

    const [rows, total] = await Promise.all([
      this.customerModel
        .find(filter)
        .sort({ [sortField]: sortDir })
        .skip(skip)
        .limit(limit)
        .exec(),
      this.customerModel.countDocuments(filter).exec(),
    ]);

    const totalPage = Math.ceil(total / limit);
    return {
      users: rows.map(sanitizeUser),
      meta: {
        total,
        page,
        limit,
        totalPage,
        hasNextPage: page < totalPage,
        hasPreviousPage: page > 1,
      },
    };
  }

  async createUser(body: any) {
    if (!body.emailAddress && !body.email)
      throw new BadRequestException('Email is required');
    const email = (body.email || body.emailAddress || '').toLowerCase();
    const phone = body.contactNumber || body.phone || '';
    // Same person, same row: refuse when the phone or the email already
    // belongs to a live customer (including ones the admin panel created).
    const [byPhone, byEmail] = await Promise.all([
      findLiveCustomerByPhone(this.customerModel, phone),
      findLiveCustomerByEmail(this.customerModel, email),
    ]);
    if (byPhone || byEmail) {
      throw new BadRequestException(
        'A customer with this phone number or email already exists',
      );
    }
    const customerData: any = {
      customerName: body.customerName || body.name || '',
      emailAddress: email,
      ...(body.password && emailKeyOf(email) ? { emailKey: emailKeyOf(email) } : {}),
      contactNumber: body.contactNumber || body.phone || '',
      phone: body.phone || '',
      role: body.role || 'user',
      isVerified: body.isVerified !== undefined ? body.isVerified : true,
      isDeleted: false,
      grandTotal: 0,
      sourceOfOrder: 'storefront',
    };
    if (body.password) {
      customerData.password = await bcrypt.hash(body.password, 10);
      customerData.needsPasswordChange = body.needsPasswordChange || false;
    }
    const user = await this.customerModel.create(customerData);
    return sanitizeUser(user);
  }

  async updateUser(id: string, body: any) {
    const update = await this.buildUpdate(body);
    const user = await this.customerModel
      .findByIdAndUpdate(id, update, { new: true })
      .exec();
    if (!user) throw new NotFoundException('User not found');
    return sanitizeUser(user);
  }

  async deleteUser(id: string) {
    const user = await this.customerModel.findById(id).exec();
    if (!user) throw new NotFoundException('User not found');
    user.isDeleted = true;
    await user.save();
    return sanitizeUser(user);
  }

  async updateAccountStatus(id: string, status: string) {
    const user = await this.customerModel.findById(id).exec();
    if (!user) throw new NotFoundException('User not found');
    user.status = status as 'active' | 'inactive' | 'blocked';
    if (status === 'active') user.isDeleted = false;
    await user.save();
    return sanitizeUser(user);
  }

  private async buildUpdate(body: any) {
    const update: Record<string, any> = {};
    // Profile fields - map from both old and new field names
    if (body.name !== undefined || body.customerName !== undefined)
      update.customerName = body.customerName || body.name;
    if (body.email !== undefined || body.emailAddress !== undefined)
      update.emailAddress = body.emailAddress || body.email;
    if (body.phone !== undefined || body.contactNumber !== undefined) {
      update.contactNumber = body.contactNumber || body.phone;
      update.phone = body.phone || body.contactNumber;
    }
    if (body.address !== undefined) update.address = body.address;
    if (body.shippingAddress !== undefined)
      update.shippingAddress = body.shippingAddress;
    if (body.districtName !== undefined)
      update.districtName = body.districtName;
    if (body.dateOfBirth !== undefined)
      update.dateOfBirth = body.dateOfBirth;
    if (body.customerDateOfBirth !== undefined)
      update.customerDateOfBirth = body.customerDateOfBirth;
    if (body.role !== undefined) update.role = body.role;

    // Password update
    if (body.password) {
      update.needsPasswordChange = true;
      update.password = await bcrypt.hash(body.password, 10);
    }
    return update;
  }
}
