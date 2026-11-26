import { HttpException } from '@nestjs/common';
import { StorefrontAuthService } from './storefront-auth.service';
import { StorefrontUsersService } from '../users/storefront-users.service';

/** A mongoose query: chainable, resolved by exec(). */
const query = (value: any) => {
  const q: any = {};
  q.sort = jest.fn(() => q);
  q.session = jest.fn(() => q);
  q.select = jest.fn(() => q);
  q.lean = jest.fn(() => q);
  q.exec = jest.fn().mockResolvedValue(value);
  return q;
};

function customer(overrides: any = {}) {
  return {
    _id: 'c1',
    contactNumber: '01711522993',
    emailAddress: 'a@b.com',
    otp: '123456',
    otpExpiry: new Date(Date.now() + 60_000),
    otpAttempts: 0,
    save: jest.fn().mockResolvedValue(undefined),
    toObject() {
      return { ...this };
    },
    ...overrides,
  };
}

describe('StorefrontAuthService OTP protection', () => {
  let model: any;
  let service: StorefrontAuthService;
  const sms = { sendSms: jest.fn().mockResolvedValue(undefined) };
  const mail = { sendOtpEmail: jest.fn().mockResolvedValue(undefined) };
  const jwt = { sign: jest.fn().mockReturnValue('token') };

  beforeEach(() => {
    model = {
      findOne: jest.fn(),
      findOneAndUpdate: jest.fn(),
      updateOne: jest.fn().mockReturnValue(query({})),
    };
    service = new StorefrontAuthService(model, jwt as any, mail as any, sms as any);
  });

  it('counts a wrong code and reports the attempts left', async () => {
    model.findOne.mockReturnValue(query(customer()));
    model.findOneAndUpdate.mockReturnValue(query({ otpAttempts: 1 }));

    await expect(
      service.verifyOtp({ identifier: '01711522993', otp: '000000' }),
    ).rejects.toThrow('Invalid OTP. 4 attempt(s) left');
    expect(model.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: 'c1', otp: '123456' },
      { $inc: { otpAttempts: 1 } },
      { new: true },
    );
  });

  it('burns the code on the fifth wrong attempt', async () => {
    model.findOne.mockReturnValue(query(customer({ otpAttempts: 4 })));
    model.findOneAndUpdate.mockReturnValue(query({ otpAttempts: 5 }));

    await expect(
      service.verifyOtp({ identifier: '01711522993', otp: '000000' }),
    ).rejects.toThrow('Too many incorrect attempts');
    expect(model.updateOne).toHaveBeenCalledWith(
      { _id: 'c1' },
      { $unset: { otp: '', otpExpiry: '' }, $set: { otpAttempts: 0 } },
    );
  });

  it('signs in with the right code and resets the counter', async () => {
    const user = customer({ otpAttempts: 2 });
    model.findOne.mockReturnValue(query(user));

    const result = await service.verifyOtp({
      identifier: '01711522993',
      otp: '123456',
    });
    expect(result.accessToken).toBe('token');
    expect(user.otp).toBeUndefined();
    expect(user.otpAttempts).toBe(0);
  });

  it('refuses a new OTP within the 60s cooldown', async () => {
    model.findOne.mockReturnValue(
      query(customer({ otpRequestedAt: new Date(Date.now() - 10_000) })),
    );
    await expect(
      service.requestOtp({ identifier: '01711522993' }),
    ).rejects.toBeInstanceOf(HttpException);
    expect(sms.sendSms).not.toHaveBeenCalled();
  });

  it('issues a fresh 6-digit code after the cooldown', async () => {
    const user = customer({ otpRequestedAt: new Date(Date.now() - 61_000) });
    model.findOne.mockReturnValue(query(user));

    await service.requestOtp({ identifier: '01711522993' });
    expect(user.otp).toMatch(/^\d{6}$/);
    expect(user.otpAttempts).toBe(0);
    expect(user.save).toHaveBeenCalled();
  });
});

describe('StorefrontUsersService.updateProfile', () => {
  it('never lets a customer change their own role', async () => {
    const model: any = {
      findOne: jest.fn().mockReturnValue(query(null)),
      findByIdAndUpdate: jest
        .fn()
        .mockReturnValue(query({ _id: 'c1', toObject: () => ({ _id: 'c1' }) })),
    };
    const users = new StorefrontUsersService(model);

    await users.updateProfile('c1', {
      name: 'Nabi',
      role: 'admin',
      isVerified: true,
      status: 'active',
    });

    const [, update] = model.findByIdAndUpdate.mock.calls[0];
    expect(update).toEqual({ customerName: 'Nabi' });
  });
});
