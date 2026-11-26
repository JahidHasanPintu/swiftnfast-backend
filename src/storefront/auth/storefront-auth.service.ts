import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { StorefrontJwtService } from './storefront-jwt.service';
import { CustomerDocument } from '../../order/interfaces/customer.interface';
import { Logger } from '@nestjs/common';
import { MailService } from '../mail/mail.service';
import { SmsService } from '../sms/sms.service';
import {
  claimEmailKey,
  emailKeyOf,
  findLiveCustomerByEmail,
  findLiveCustomerByPhone,
  LIVE_CUSTOMER,
  phoneKeyOf,
} from '../../order/customer/customer-identity';

const OTP_LIFETIME_MS = 5 * 60 * 1000;
const RESET_TOKEN_LIFETIME_MS = 15 * 60 * 1000;
/** Wrong guesses allowed per OTP before it is burned. */
const OTP_MAX_ATTEMPTS = 5;
/** Minimum gap between two OTPs for the same account. */
const OTP_RESEND_COOLDOWN_MS = 60 * 1000;

/** Constant-time string comparison, so response timing leaks nothing. */
function sameCode(a: string, b: string): boolean {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function isEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function isPhone(value: string): boolean {
  return /^[0-9+]{7,15}$/.test(value.replace(/\s/g, ''));
}

function sanitizeUser(user: CustomerDocument) {
  const doc = user.toObject();
  delete doc.password;
  delete doc.otp;
  delete doc.otpExpiry;
  delete doc.resetToken;
  delete doc.resetTokenExpiry;
  return {
    ...doc,
    id: doc._id,
    name: doc.customerName,
    email: doc.emailAddress,
    phone: doc.contactNumber || doc.phone,
  };
}

@Injectable()
export class StorefrontAuthService {
  private readonly logger = new Logger('StorefrontAuth');
  constructor(
    @InjectModel('Customer')
    private readonly customerModel: Model<CustomerDocument>,
    private readonly jwtService: StorefrontJwtService,
    private readonly mailService: MailService,
    private readonly smsService: SmsService,
  ) {}

  private async findVerifiedByEmail(email: string) {
    return findLiveCustomerByEmail(this.customerModel, email);
  }

  /**
   * Sign up - but never as a second copy of somebody we already know.
   *
   * Most customers were created by the admin panel long before the storefront
   * existed. When the phone or email belongs to one of them, that record IS
   * this person: no new row is created. Because anyone can type a phone
   * number, the existing record is not handed over on a password alone - the
   * shopper is sent to OTP sign-in, which proves they own the number, and
   * lands in their existing account with all of their orders.
   */
  async register(body: {
    name: string;
    email: string;
    password: string;
    phone?: string;
  }) {
    const email = emailKeyOf(body.email);
    if (!email) throw new BadRequestException('A valid email is required');
    const phoneKey = phoneKeyOf(body.phone);
    if (body.phone && !phoneKey) {
      throw new BadRequestException('Please enter a valid mobile number');
    }

    const [byPhone, byEmail] = await Promise.all([
      phoneKey ? findLiveCustomerByPhone(this.customerModel, phoneKey) : null,
      findLiveCustomerByEmail(this.customerModel, email),
    ]);

    if (byPhone && byEmail && String(byPhone._id) !== String(byEmail._id)) {
      throw new ConflictException({
        code: 'ACCOUNT_CONFLICT',
        message:
          'This email and phone number belong to two different customer profiles. Please contact support so we can link them.',
      });
    }

    const existing = byPhone || byEmail;
    if (existing) {
      if (existing.password) {
        throw new ConflictException({
          code: 'ACCOUNT_EXISTS',
          message:
            'An account already exists for this phone number or email. Please sign in, or reset your password.',
        });
      }
      throw new ConflictException({
        code: 'ACCOUNT_CLAIM_REQUIRED',
        message:
          'We found your existing customer profile from earlier orders. Sign in with the OTP we send you to access it.',
        identifier: byPhone ? phoneKey : email,
        via: byPhone ? 'phone' : 'email',
      });
    }

    const password = await bcrypt.hash(body.password, 10);
    const customer = new this.customerModel({
      customerName: body.name,
      emailAddress: email,
      emailKey: email,
      contactNumber: phoneKey || body.phone || '',
      phone: phoneKey || body.phone || '',
      password,
      role: 'user',
      isVerified: true,
      isDeleted: false,
      needsPasswordChange: false,
      otpVerified: false,
      grandTotal: 0,
      sourceOfOrder: 'storefront',
    });
    await customer.save();
    return { user: customer, created: true };
  }

  async login(body: { email: string; password: string }) {
    const user = await this.findVerifiedByEmail(body.email);
    if (!user) {
      throw new BadRequestException('User does not exist');
    }
    if (!user.isVerified) {
      throw new BadRequestException(
        'Please verify your email before logging in',
      );
    }
    if (!user.password) {
      throw new BadRequestException(
        'This account does not have a password. Please use OTP login.',
      );
    }
    const ok = await bcrypt.compare(body.password, user.password);
    if (!ok) {
      throw new BadRequestException('Password does not match');
    }
    await claimEmailKey(this.customerModel, user);
    const accessToken = this.jwtService.sign({
      email: user.emailAddress,
      userId: String(user._id),
      role: user.role,
    });
    return { ...sanitizeUser(user), accessToken };
  }

  private async findByPhone(phone: string) {
    return findLiveCustomerByPhone(this.customerModel, phone);
  }

  async requestOtp(body: { identifier: string }) {
    const identifier = (body.identifier || '').trim();
    const isPhoneId = isPhone(identifier) && !isEmail(identifier);

    let user: CustomerDocument | null;

    if (isPhoneId) {
      user = await this.findByPhone(identifier);
      if (!user) {
        throw new NotFoundException('User not found with this phone number');
      }
    } else {
      user = await findLiveCustomerByEmail(this.customerModel, identifier);
      if (!user) {
        throw new NotFoundException('User not found with this email');
      }
    }

    // A 6-digit code is only safe with few guesses per code and few codes
    // per minute: with 5 attempts and a 60s cooldown an attacker gets at most
    // 5 guesses a minute against a 1-in-a-million code.
    const last = user.otpRequestedAt ? user.otpRequestedAt.getTime() : 0;
    const waitMs = last + OTP_RESEND_COOLDOWN_MS - Date.now();
    if (waitMs > 0) {
      throw new HttpException(
        `Please wait ${Math.ceil(waitMs / 1000)} seconds before requesting a new OTP`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const otp = String(crypto.randomInt(100000, 1000000));
    user.otp = otp;
    user.otpExpiry = new Date(Date.now() + OTP_LIFETIME_MS);
    user.otpVerified = false;
    user.otpAttempts = 0;
    user.otpRequestedAt = new Date();
    await user.save();

    if (isPhoneId) {
      const phone = user.contactNumber || user.phone || identifier;
      this.smsService
        .sendSms(phone, `Your PFU2 OTP is ${otp}`, 'OTP')
        .catch((err) => {
          this.logger.error(`SMS OTP failed for ${phone}`, err.stack);
        });
    } else {
      const email = identifier.toLowerCase();
      this.mailService.sendOtpEmail(email, otp).catch((err) => {
        this.logger.error(`OTP email failed for ${email}`, err.stack);
      });
    }

    return { identifier, otp };
  }

  async verifyOtp(body: { identifier: string; otp: string }) {
    const identifier = (body.identifier || '').trim();
    const isPhoneId = isPhone(identifier) && !isEmail(identifier);

    let user: CustomerDocument | null;

    if (isPhoneId) {
      user = await this.findByPhone(identifier);
    } else {
      user = await findLiveCustomerByEmail(this.customerModel, identifier);
    }

    if (!user) {
      throw new NotFoundException('User not found');
    }
    if (!user.otp) {
      throw new BadRequestException('No OTP found. Please request a new OTP');
    }
    if (!user.otpExpiry || user.otpExpiry.getTime() < Date.now()) {
      throw new BadRequestException(
        'OTP has expired. Please request a new OTP',
      );
    }
    if (!sameCode(user.otp, String(body.otp ?? ''))) {
      // Count the miss atomically so parallel guesses cannot all slip under
      // the limit, then burn the code once the limit is reached.
      const updated = await this.customerModel
        .findOneAndUpdate(
          { _id: user._id, otp: user.otp },
          { $inc: { otpAttempts: 1 } },
          { new: true },
        )
        .exec();
      const attempts = updated?.otpAttempts ?? OTP_MAX_ATTEMPTS;
      if (attempts >= OTP_MAX_ATTEMPTS) {
        await this.customerModel
          .updateOne(
            { _id: user._id },
            { $unset: { otp: '', otpExpiry: '' }, $set: { otpAttempts: 0 } },
          )
          .exec();
        throw new BadRequestException(
          'Too many incorrect attempts. Please request a new OTP',
        );
      }
      throw new BadRequestException(
        `Invalid OTP. ${OTP_MAX_ATTEMPTS - attempts} attempt(s) left`,
      );
    }
    user.otp = undefined;
    user.otpExpiry = undefined;
    user.otpAttempts = 0;
    user.otpVerified = true;
    user.isVerified = true;
    await user.save();
    const accessToken = this.jwtService.sign({
      email: user.emailAddress,
      userId: String(user._id),
      role: user.role,
    });
    return { ...sanitizeUser(user), accessToken };
  }

  async forgotPassword(body: { email: string }) {
    const email = (body.email || '').trim().toLowerCase();
    const user = await findLiveCustomerByEmail(this.customerModel, email);
    if (!user) {
      return {
        success: true,
        message: 'If the email exists, a reset link has been sent',
      };
    }
    const resetToken = crypto.randomBytes(32).toString('hex');
    user.resetToken = resetToken;
    user.resetTokenExpiry = new Date(Date.now() + RESET_TOKEN_LIFETIME_MS);
    await user.save();
    this.mailService.sendPasswordResetEmail(email, resetToken).catch((err) => {
      this.logger.error(`Password reset email failed for ${email}`, err.stack);
    });
    return {
      success: true,
      message: 'If the email exists, a reset link has been sent',
    };
  }

  async resetPassword(body: { token: string; newPassword: string }) {
    const user = await this.customerModel
      .findOne({
        ...LIVE_CUSTOMER,
        resetToken: body.token,
        resetTokenExpiry: { $gt: new Date() },
      })
      .exec();
    if (!user) {
      throw new BadRequestException('Invalid or expired reset token');
    }
    user.password = await bcrypt.hash(body.newPassword, 10);
    user.resetToken = undefined;
    user.resetTokenExpiry = undefined;
    // Following the emailed link proves the address, so the account becomes
    // a verified sign-in account (admin-created customers claim theirs here).
    user.isVerified = true;
    user.needsPasswordChange = false;
    await user.save();
    await claimEmailKey(this.customerModel, user);
    return { success: true, message: 'Password reset successful' };
  }
}
