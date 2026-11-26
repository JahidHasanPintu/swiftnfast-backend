import { Test, TestingModule } from '@nestjs/testing';
import { getModelToken } from '@nestjs/mongoose';
import { StorefrontOrdersService } from './storefront-orders.service';
import { OrderService } from '../../order/order.service';
import { CartService } from '../cart/cart.service';
import { MailService } from '../mail/mail.service';
import { EventsGateway } from '../../common/gateways/events.gateway';
import { NotificationService } from '../notifications/notification.service';
import { PreStockOrdersService } from '../pre-stock-orders/pre-stock-orders.service';
import { SettingsService } from '../settings/settings.service';
import { CouponsService } from '../coupons/coupons.service';
import { AdminNotificationsService } from '../notifications/admin-notifications.service';
import { Types } from 'mongoose';

describe('StorefrontOrdersService', () => {
  let service: StorefrontOrdersService;

  const mockExec = jest.fn().mockResolvedValue([]);
  const mockAggregateExec = jest.fn().mockResolvedValue([]);
  const mockAggregate = jest.fn().mockReturnValue({ exec: mockAggregateExec });
  const mockOrderModel = {
    find: jest.fn().mockReturnThis(),
    findOne: jest.fn().mockReturnThis(),
    countDocuments: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue(0) }),
    sort: jest.fn().mockReturnThis(),
    skip: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnValue({ exec: mockExec }),
    lean: jest.fn().mockReturnThis(),
    exec: jest.fn().mockResolvedValue([]),
    aggregate: mockAggregate,
  };

  const mockProductModel = {
    find: jest.fn().mockResolvedValue([]),
    findOne: jest.fn().mockReturnThis(),
    exec: jest.fn().mockResolvedValue(null),
  };

  const mockUserModel = {
    findOne: jest.fn().mockReturnThis(),
    exec: jest.fn().mockResolvedValue(null),
  };

  const mockPaymentModel = {
    find: jest.fn().mockReturnThis(),
    exec: jest.fn().mockResolvedValue([]),
  };

  const mockOrderService = {
    findOrCreateCustomerByContact: jest.fn().mockResolvedValue({
      _id: 'cust123',
      customerName: 'Test User',
      contactNumber: '01700000000',
    }),
    generateStorefrontOrderNumber: jest.fn().mockReturnValue('SF-20260101-001'),
  };

  const mockCartService = {
    getRawCart: jest.fn().mockResolvedValue({
      _id: 'cart123',
      items: [],
      guestContact: '01700000000',
    }),
    deleteById: jest.fn().mockResolvedValue(true),
  };

  const mockNotificationService = {
    notify: jest.fn().mockResolvedValue({ email: 'skipped', sms: 'skipped' }),
    notifyStatusChange: jest
      .fn()
      .mockResolvedValue({ email: 'skipped', sms: 'skipped' }),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    mockOrderModel.limit.mockReturnValue({ exec: mockExec.mockResolvedValue([]) });
    mockOrderModel.exec.mockResolvedValue([]);
    mockAggregate.mockReturnValue({ exec: mockAggregateExec });
    mockAggregateExec.mockResolvedValue([]);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        StorefrontOrdersService,
        { provide: getModelToken('Orders'), useValue: mockOrderModel },
        { provide: getModelToken('Customer'), useValue: mockUserModel },
        { provide: getModelToken('Product'), useValue: mockProductModel },
        { provide: getModelToken('Payments'), useValue: mockPaymentModel },
        { provide: getModelToken('PreStockOrder'), useValue: mockOrderModel },
        { provide: OrderService, useValue: mockOrderService },
        { provide: CartService, useValue: mockCartService },
        { provide: MailService, useValue: { sendPriceRequestEmail: jest.fn() } },
        { provide: EventsGateway, useValue: { notifyNewPriceRequest: jest.fn() } },
        { provide: NotificationService, useValue: mockNotificationService },
        { provide: PreStockOrdersService, useValue: {} },
        { provide: SettingsService, useValue: { getByKey: jest.fn().mockResolvedValue(null) } },
        { provide: CouponsService, useValue: {} },
        { provide: AdminNotificationsService, useValue: { create: jest.fn() } },
      ],
    }).compile();

    service = module.get<StorefrontOrdersService>(StorefrontOrdersService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('createPreStockOrder', () => {
    it('should throw BadRequestException for missing cartId', async () => {
      await expect(
        service.createPreStockOrder({ cartId: '' }),
      ).rejects.toThrow();
    });
  });

  describe('getMyOrders', () => {
    it('should return orders for a user', async () => {
      const result = await service.getMyOrders('user123', { page: 1, limit: 10 });
      expect(result).toHaveProperty('orders');
      expect(result).toHaveProperty('total');
      expect(result).toHaveProperty('page');
      expect(result).toHaveProperty('limit');
    });

    it('includes orders recorded against the customer in the admin panel', async () => {
      const userId = new Types.ObjectId().toHexString();
      await service.getMyOrders(userId, { page: 1, limit: 10 });

      const [pipeline] = mockAggregate.mock.calls[0];
      const owner = pipeline[0].$match.$or;
      // userId = placed while signed in; customerId/customer = admin orders.
      expect(owner.map((c: any) => Object.keys(c)[0])).toEqual([
        'userId',
        'customerId',
        'customer',
      ]);
      expect(owner[1].customerId).toBeInstanceOf(Types.ObjectId);
      expect(String(owner[1].customerId)).toBe(userId);
      // Admin orders have no orderNumber - grouped by orderId instead.
      expect(pipeline[1].$group._id).toEqual({
        $ifNull: ['$orderNumber', '$orderId'],
      });
    });
  });
});
