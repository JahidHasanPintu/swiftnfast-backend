import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { sign, verify } from 'jsonwebtoken';
import { Model } from 'mongoose';
import { CustomerDocument } from '../../order/interfaces/customer.interface';
import { resolveCanonicalCustomerId } from '../../order/customer/customer-identity';

export interface StorefrontJwtPayload {
  email: string;
  userId: string;
  role?: string;
}

@Injectable()
export class StorefrontJwtService {
  /** merged customer id -> surviving id. Merges never change, so cache them. */
  private readonly mergedIds = new Map<string, string>();

  constructor(
    private readonly configService: ConfigService,
    @InjectModel('Customer')
    private readonly customerModel: Model<CustomerDocument>,
  ) {}

  /**
   * A token issued for a customer that was later merged into another one must
   * act as the surviving customer - otherwise a shopper who was signed in when
   * the duplicates were merged would see an empty account until re-login.
   */
  async canonicalUserId(userId: string): Promise<string> {
    if (!userId) return userId;
    const cached = this.mergedIds.get(userId);
    if (cached) return cached;
    const canonical = await resolveCanonicalCustomerId(
      this.customerModel,
      userId,
    );
    if (canonical !== userId) this.mergedIds.set(userId, canonical);
    return canonical;
  }

  /** Storefront tokens are signed with JWT_ACCESS_SECRET (pfu2) or JWT_SECRET fallback. */
  private get secret(): string {
    return (
      this.configService.get<string>('JWT_ACCESS_SECRET') ||
      this.configService.get<string>('JWT_SECRET') ||
      'storefront-secret'
    );
  }

  sign(payload: StorefrontJwtPayload): string {
    return sign(payload, this.secret, { expiresIn: '30d' });
  }

  verify(token: string): StorefrontJwtPayload {
    try {
      return verify(token, this.secret) as StorefrontJwtPayload;
    } catch {
      throw new UnauthorizedException('Invalid token');
    }
  }

  /** Returns the payload or null (no throw) — used by the optional guard. */
  tryVerify(token?: string): StorefrontJwtPayload | null {
    if (!token) return null;
    try {
      return verify(token, this.secret) as StorefrontJwtPayload;
    } catch {
      return null;
    }
  }
}
