import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import * as mongoose from 'mongoose';
import { Model, Types } from 'mongoose';
import { OrderService } from 'src/order/order.service';
import { CartService } from '../cart/cart.service';
import { CouponsService } from '../coupons/coupons.service';
import { MailService } from '../mail/mail.service';
import { generateImageUrl } from '../utils/image-url.util';
import { EventsGateway } from '../../common/gateways/events.gateway';
import { NotificationService } from '../notifications/notification.service';
import { AdminNotificationsService } from '../notifications/admin-notifications.service';
import { PreStockOrdersService } from '../pre-stock-orders/pre-stock-orders.service';
import { SettingsService } from '../settings/settings.service';
import {
  ceilToWhole,
  resolveRate,
  shippingBdt as computeShippingBdt,
  taxRatePct,
  unitBdt as computeUnitBdt,
} from '../utils/pricing.util';

const WEIGHT_CHARGES: Record<string, number> = { USA: 500, UK: 400, UAE: 300 };
const OUTSIDE_TO_IMPORT: Record<string, string> = {
  DRAFT: 'Pending',
  SUBMITTED: 'Pending',
  PROCESSING: 'Pending',
  ORDERED: 'Purchased',
  SHIPPED: 'Shipped',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
};

function toNumber(v: any): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function toFixed2(n: number): number {
  return Number(n.toFixed(2));
}

@Injectable()
export class StorefrontOrdersService {
  private readonly logger = new Logger(StorefrontOrdersService.name);

  constructor(
    @InjectModel('Orders') private readonly orderModel: Model<any>,
    // Storefront users ARE customers ('Login' is the admin staff collection).
    @InjectModel('Customer') private readonly customerModel: Model<any>,
    @InjectModel('Product') private readonly productModel: Model<any>,
    @InjectModel('Payments') private readonly paymentModel: Model<any>,
    @InjectModel('PreStockOrder')
    private readonly preStockOrderModel: Model<any>,
    private readonly ordersService: OrderService,
    private readonly cartService: CartService,
    private readonly mailService: MailService,
    private readonly eventsGateway: EventsGateway,
    private readonly notificationService: NotificationService,
    private readonly adminNotifications: AdminNotificationsService,
    private readonly preStockOrdersService: PreStockOrdersService,
    private readonly settingsService: SettingsService,
    private readonly couponsService: CouponsService,
  ) {}

  // Exchange rate for a country, preferring the admin-managed Settings value
  // (same keys the storefront settingsStore uses) and falling back to 1.
  private async getExchangeRate(source: string): Promise<number> {
    return resolveRate(source, (key) => this.settingsService.getByKey(key));
  }

  // -------------------------------------------------------------------------
  // Pre-stock checkout: cart -> unified order line items (orderType:'prestock')
  // -------------------------------------------------------------------------
  async createPreStockOrder(body: {
    userId?: string;
    guestEmail?: string;
    guestContact?: string;
    isGuest?: boolean;
    cartId: string;
    shipping?: any;
    billing?: any;
    paymentMethod?: string;
    advancePaymentData?: {
      trxID?: string;
      amount?: number;
      paymentID?: string;
    };
  }) {
    const cart = await this.cartService.getRawCart(body.cartId);
    // Cancelled lines are never attached to an order - the customer can still
    // check out the remaining live items.
    const rawItems = ((cart.items as any[]) || []).filter(
      (item: any) => item.adminStatus !== 'CANCELLED',
    );

    const shipping = body.shipping || cart.shippingAddress || {};
    const shippingName = shipping.name;
    const shippingPhone =
      shipping.phone || body.guestContact || cart.guestContact;
    // Quote guests leave their email on the price request; keep it as the
    // last fallback so order notifications always have a reachable address.
    const shippingEmail =
      shipping.email || body.guestEmail || cart.guestEmail;
    const shippingAddressText = shipping.shippingAddress || shipping.address;
    const shippingDistrict = shipping.district || shipping.districtName;

    // A shopper who is not signed in can still be linked to an existing
    // account when both the email and the phone match. That is what makes a
    // guest checkout appear in the customer's order history.
    const hasUserId =
      !!body.userId && mongoose.Types.ObjectId.isValid(String(body.userId));
    const linkedAccount = hasUserId
      ? null
      : await this.ordersService.findAccountByEmailAndPhone(
          shippingEmail,
          shippingPhone,
        );
    const resolvedUserId = hasUserId
      ? String(body.userId)
      : linkedAccount
        ? String(linkedAccount._id)
        : undefined;

    if (linkedAccount) {
      // Keep the canonical customer record fresh with what was typed here.
      if (shippingName) linkedAccount.customerName = shippingName;
      if (shippingEmail) linkedAccount.emailAddress = shippingEmail;
      if (shippingAddressText) {
        linkedAccount.shippingAddress = shippingAddressText;
      }
      if (shippingDistrict) linkedAccount.districtName = shippingDistrict;
      await linkedAccount.save();
    }

    // Pass the resolved account id down both order paths (ready-stock and
    // import) so the order is attributed to that customer.
    const orderBody =
      resolvedUserId && resolvedUserId !== body.userId
        ? { ...body, userId: resolvedUserId, isGuest: false }
        : body;

    // Cart and quote are separate documents, so `kind` is the authority here.
    // The item check stays as a guard for rows written before `kind` existed.
    // quote -> old Orders collection (orderType 'import')
    // cart  -> new prestockorders collection
    const hasOutsideProducts =
      cart.kind === 'quote' ||
      rawItems.some((item: any) => item.type === 'outside_order');
    if (!hasOutsideProducts && rawItems.length > 0) {
      // Ready-stocked products -> prestockorders collection
      return this.preStockOrdersService.createOrder(orderBody);
    }
    // Every line was cancelled (or the cart was already empty): there is
    // nothing left to order.
    if (rawItems.length === 0) {
      throw new BadRequestException('Cart is empty');
    }

    // Outside products → old Orders collection
    const orderNumber = this.ordersService.generateStorefrontOrderNumber();

    const customer =
      linkedAccount ||
      (await this.ordersService.findOrCreateCustomerByContact(
        shippingPhone || `GUEST-${Date.now()}`,
        {
          name: shippingName,
          email: shippingEmail,
          shippingAddress: shippingAddressText,
          districtName: shippingDistrict,
          sourceOfOrder: 'prestock-storefront',
        },
      ));

    const userId = resolvedUserId
      ? new mongoose.Types.ObjectId(resolvedUserId)
      : undefined;

    const lineItems = [];
    const ratesCache: Record<string, number> = {};
    let orderGrandTotal = 0;
    for (let i = 0; i < rawItems.length; i++) {
      const item = rawItems[i];
      const type = item.type || 'product';
      const qty = toNumber(item.quantity) || 1;
      const uni = toNumber(item.price);
      const source = item.productSourcedFrom || '';

      if (!(source in ratesCache)) {
        ratesCache[source] = await this.getExchangeRate(source);
      }
      const rate = ratesCache[source];

      // Per-line BDT math mirroring the checkout page:
      //   per-unit = finalPrice (manual override, tax already baked in)
      //              or ceil((price + USA tax) * rate)  [USA only]
      //              or ceil(price * rate)              [UK / other]
      //   shipping = ceil(shippingCost * rate)          [never taxed]
      // Pre-stock items are already BDT and are passed through untouched.
      const unitBdt = computeUnitBdt(item, rate);
      const shippingBdtValue = computeShippingBdt(item, rate);
      // Shipping is a flat per-line charge, so it is added once and never
      // multiplied by quantity.
      const lineTotal = toFixed2(unitBdt * qty + shippingBdtValue);
      orderGrandTotal += lineTotal;

      let productId;
      let prodDesc = item.name;
      let productSourcedFrom;
      const color = item.color;
      const size = item.size;
      if (type === 'product' && item.productId) {
        try {
          productId = new mongoose.Types.ObjectId(String(item.productId));
          const product: any = await this.productModel
            .findById(item.productId)
            .lean()
            .exec();
          if (product) prodDesc = product.name;
        } catch {
          productId = undefined;
        }
      } else {
        productSourcedFrom = item.productSourcedFrom;
        prodDesc =
          item.name ||
          `${item.productSourcedFrom || 'Imported'} sourced product`;
      }

      const orderType = type === 'outside_order' ? 'import' : 'prestock';

      lineItems.push({
        orderId: orderNumber,
        orderNumber,
        orderType,
        orderSource: 'website',
        customerId: customer._id,
        customerName: customer.customerName || shippingName,
        contactNo: shippingPhone,
        orderDate: new Date(),
        createdBy: 'pfu2-storefront',
        orderItemIndex: i + 1,
        productId,
        productUrl: item.productUrl,
        prodDesc,
        productSourcedFrom,
        quantity: qty,
        color,
        size,
        uniPrice: uni,
        totalPrice: lineTotal,
        advancePayment: 0,
        remainingAmount: lineTotal,
        orderNotes: item.notes,
        origin: productSourcedFrom || 'Bangladesh',
        couponCode: cart.couponCode || item.promoCode,
        ssImageUrl: item.ssImageUrl,
        status: 'PROCESSING',
        userId,
        isGuest: body.isGuest === true || !userId,
        guestEmail: body.guestEmail || shippingEmail,
        guestContact: body.guestContact || shippingPhone,
        isPurchased: false,
        itemPrice: toFixed2(unitBdt),
        // Tax is already folded into itemPrice (tax is a rate on the source
        // price, not a separate money line), so no separate tax line applies.
        tax: 0,
        shippingCostBdt: toFixed2(shippingBdtValue),
        pfu2Charge: 0,
        discount: 0,
        grandTotal: 0,
        shippingAddress: shipping,
        billingAddress: body.billing || cart.billingAddress || {},
        paymentMethod: body.paymentMethod || 'BKASH',
      });
    }

    orderGrandTotal = toFixed2(orderGrandTotal);
    for (const item of lineItems) item.grandTotal = orderGrandTotal;

    if (lineItems.length === 0) {
      throw new BadRequestException('Cart is empty');
    }

    // The coupon was validated and stored on the basket when it was applied.
    // Deduct it from the order total and work out what is actually collectable.
    const discount = toFixed2(
      Math.min(toNumber(cart.discount), orderGrandTotal),
    );
    const payableTotal = toFixed2(Math.max(0, orderGrandTotal - discount));
    // A coupon that covers the whole amount means there is nothing to charge,
    // so the order is recorded as paid without ever touching the gateway.
    const isFreeOrder = payableTotal <= 0;

    // Spread the discount and the payment across the line items in proportion
    // to their price, so per-line remaining amounts always add up to the order
    // total. The last line absorbs the rounding remainder.
    let discountAllocated = 0;
    lineItems.forEach((item, idx) => {
      const share =
        idx === lineItems.length - 1
          ? toFixed2(discount - discountAllocated)
          : toFixed2(discount * (item.totalPrice / orderGrandTotal));
      discountAllocated = toFixed2(discountAllocated + share);
      item.discount = share;
      item.payableTotal = toFixed2(item.totalPrice - share);
    });

    // Take the use BEFORE any write happens. The increment and the maxUse guard
    // are one atomic update, so two customers racing for the last use cannot
    // both win. If any write below fails the use is handed back, so a failed
    // checkout never burns a use and never leaves half an order behind.
    if (cart.couponCode) {
      await this.couponsService.consume(cart.couponCode);
    }

    try {
      await this.orderModel.insertMany(lineItems);

      const paymentMethod = isFreeOrder
        ? 'COUPON'
        : (body.paymentMethod || 'BKASH').toUpperCase();
      const advanceAmount = isFreeOrder
        ? 0
        : toFixed2(
            Math.min(
              toNumber(body.advancePaymentData?.amount) || 0,
              payableTotal,
            ),
          );

      // paid when nothing is owed or the advance covers the whole payable amount;
      // partial when money is still outstanding.
      const paymentStatus = isFreeOrder
        ? 'paid'
        : advanceAmount >= payableTotal && payableTotal > 0
        ? 'paid'
        : advanceAmount > 0
        ? 'partial'
        : 'pending';

      // Split the advance payment across line items in proportion to their share
      // of the amount actually payable. The last line absorbs the rounding
      // remainder - it must subtract everything already allocated, not the
      // line's own (still zero) advance, otherwise the last line repeats the
      // whole payment and the order's total advance overshoots what was paid.
      let advanceAllocated = 0;
      const paymentBulk = lineItems.map((item, idx) => {
        const paid = isFreeOrder
          ? 0
          : idx === lineItems.length - 1
          ? toFixed2(advanceAmount - advanceAllocated)
          : toFixed2(advanceAmount * (item.payableTotal / payableTotal));
        advanceAllocated = toFixed2(advanceAllocated + paid);
        const remaining = toFixed2(item.payableTotal - paid);
        item.advancePayment = paid;
        item.remainingAmount = remaining;
        return {
          updateOne: {
            filter: {
              orderId: item.orderId,
              orderItemIndex: item.orderItemIndex,
            },
            update: {
              $set: {
                advancePayment: paid,
                remainingAmount: remaining,
              },
            },
          },
        };
      });
      await this.orderModel.bulkWrite(paymentBulk);

      // Persist customer-level totals matching the admin created-order structure
      // so admin order/lookup views can fall back to order.customer.grandTotal.
      customer.grandTotal = orderGrandTotal;
      customer.totalAdvance = advanceAmount;
      await customer.save();

      // Build MFS payment data if advance payment was made via bKash
      const mfsPayment = body.advancePaymentData?.trxID
        ? {
            selectedMFS: paymentMethod.toLowerCase(),
            mfsTrxId: body.advancePaymentData.trxID,
            mfsAmount: advanceAmount,
          }
        : undefined;

      await this.paymentModel.create({
        orderId: orderNumber,
        method: paymentMethod.toLowerCase(),
        phoneNumber: shippingPhone || '',
        transactionStatus: isFreeOrder
          ? 'Completed'
          : body.advancePaymentData?.trxID
          ? 'Completed'
          : 'pending',
        statusMessage: isFreeOrder
          ? 'Paid in full by coupon - no payment required'
          : body.advancePaymentData?.trxID
          ? 'Paid via online payment'
          : 'Awaiting payment confirmation',
        amount: String(payableTotal),
        paymentStatus,
        paymentSource: 'import',
        customerId: customer._id,
        cashPayment: 0,
        mfsPayment,
        bankPayment: null,
      });
    } catch (err) {
      // Nothing was completed, so give the coupon use back and drop the
      // partially written order lines to avoid a phantom order.
      if (cart.couponCode) {
        await this.couponsService.release(cart.couponCode);
      }
      await this.orderModel.deleteMany({ orderNumber }).catch(() => undefined);
      throw err;
    }

    await this.cartService.deleteById(body.cartId);

    const order = await this.findByOrderNumber(orderNumber);

    await this.adminNotifications
      .create({
        type: 'order',
        title: 'New order',
        message: `${shippingName || 'Customer'} placed order ${orderNumber}`,
        referenceId: orderNumber,
        link: '/dashboard/orders',
      })
      .catch(() => undefined);

    // Emit real-time notification to admin
    this.eventsGateway.notifyNewOrder({
      orderNumber,
      customerName: shippingName,
    });

    // Confirmation email + SMS: order is confirmed and now processing.
    this.notificationService
      .notify('ORDER_CREATED', {
        customerName: shippingName,
        customerEmail: shippingEmail,
        customerPhone: shippingPhone,
        orderNumber,
        totalPrice: payableTotal,
        status: 'PROCESSING',
      })
      .catch(() => undefined);

    return { id: orderNumber, orderNumber, ...order };
  }

  // -------------------------------------------------------------------------
  // Outside (URL import) orders -> unified order line items (orderType:'import')
  // -------------------------------------------------------------------------
  async createOutsideOrder(body: {
    userId?: string;
    productUrl: string;
    productSourcedFrom: string;
    productName: string;
    price: number;
    color?: string;
    size?: string;
    quantity?: number;
    promoCode?: string;
    notes?: string;
  }) {
    if (!body.productUrl || !body.productSourcedFrom || body.price == null) {
      throw new BadRequestException(
        'productUrl, productSourcedFrom and price are required',
      );
    }
    const estimation = await this.calculatePrice({
      price: body.price,
      productSourcedFrom: body.productSourcedFrom,
      quantity: body.quantity || 1,
      promoCode: body.promoCode,
    });

    const qty = toNumber(body.quantity) || 1;
    const uni = toNumber(body.price);
    const orderNumber = this.ordersService.generateStorefrontOrderNumber();

    let userId;
    let customer;
    const syntheticContact = `OUT-${Date.now()}`;
    const isValidObjectId =
      body.userId && mongoose.Types.ObjectId.isValid(String(body.userId));
    if (isValidObjectId) {
      userId = new mongoose.Types.ObjectId(body.userId);
      // The signed-in shopper is the customer row itself - order against it
      // directly rather than finding or creating another one by phone.
      customer = await this.customerModel.findById(body.userId).exec();
    }
    if (!customer) {
      customer = await this.ordersService.findOrCreateCustomerByContact(
        syntheticContact,
        {
          name: body.productName,
          sourceOfOrder: 'import-storefront',
        },
      );
    }

    const doc = {
      orderId: orderNumber,
      orderNumber,
      orderType: 'import',
      orderSource: 'website',
      customerId: customer._id,
      customerName: customer.customerName,
      contactNo: customer.contactNumber,
      orderDate: new Date(),
      createdBy: 'pfu2-storefront',
      orderItemIndex: 1,
      productUrl: body.productUrl,
      productSourcedFrom: body.productSourcedFrom,
      prodDesc: body.productName,
      quantity: qty,
      color: body.color,
      size: body.size,
      uniPrice: uni,
      totalPrice: estimation.totalEstimatedPrice,
      grandTotal: estimation.totalEstimatedPrice,
      advancePayment: 0,
      remainingAmount: estimation.totalEstimatedPrice,
      orderNotes: body.notes,
      origin: body.productSourcedFrom,
      status: 'PROCESSING',
      couponCode: body.promoCode,
      userId,
      approximatePrice: estimation.approximatePrice,
      totalEstimatedPrice: estimation.totalEstimatedPrice,
      isPurchased: false,
    };

    const created = await this.orderModel.create(doc);

    // Persist customer-level totals (no online advance for this path)
    customer.grandTotal = estimation.totalEstimatedPrice;
    customer.totalAdvance = 0;
    await customer.save();

    // Emit real-time notification to admin
    this.eventsGateway.notifyNewOrder({
      orderNumber,
      customerName: customer.customerName,
    });

    // Confirmation email + SMS: order is confirmed and now processing.
    this.notificationService
      .notify('ORDER_CREATED', {
        customerName: customer.customerName,
        customerEmail: customer.emailAddress,
        customerPhone: customer.contactNumber,
        orderNumber,
        totalPrice: estimation.totalEstimatedPrice,
        status: 'PROCESSING',
      })
      .catch(() => undefined);

    return { id: created._id, orderNumber, ...created.toObject() };
  }

  /**
   * Preliminary estimate for an outside order, using the same canonical
   * pipeline as the cart so the number the customer sees before saving is the
   * number they are actually charged:
   *   apply USA tax to the entered price, convert, then ceil the BDT result
   *   USA    -> ceil((price + price * taxRate/100) * usd_rate)
   *   UK/oth -> ceil(price * rate)
   * Ceiling is per-unit; quantity then multiplies the finished unit price.
   * The rate comes from the admin-managed Settings collection, not a hardcoded
   * table, so admin rate changes are reflected immediately.
   *
   * MUST stay identical to itemUnitBdt()/calculateItemBdt() in
   * pfu2-admin-ui/src/components/Pages/Pfu2Admin/RequestedCarts.tsx and to
   * unitBdt()/baseUnitBdt() in src/storefront/utils/pricing.util.ts.
   */
  async calculatePrice(body: {
    price: number;
    productSourcedFrom: string;
    quantity?: number;
    promoCode?: string;
  }) {
    const { price, productSourcedFrom } = body;
    if (!price || !productSourcedFrom) {
      throw new BadRequestException(
        'Price and product source are required for calculation',
      );
    }
    const quantity = toNumber(body.quantity) || 1;
    const exchangeRate = await this.getExchangeRate(productSourcedFrom);
    const pct = taxRatePct(productSourcedFrom, undefined);

    // Per-unit, then x quantity - never a re-rounded line total.
    const unitBdt = ceilToWhole(
      toNumber(price) * (1 + pct / 100) * exchangeRate,
    );
    const baseUnitBdt = ceilToWhole(toNumber(price) * exchangeRate);
    const approximatePrice = unitBdt * quantity;

    const totalEstimatedPrice = approximatePrice;
    return {
      unitPriceBdt: unitBdt,
      unitPriceBdtExTax: baseUnitBdt,
      taxBdt: unitBdt - baseUnitBdt,
      approximatePrice: Number(approximatePrice.toFixed(2)),

      totalEstimatedPrice: Number(totalEstimatedPrice.toFixed(2)),
    };
  }

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------
  private async enrichItems(docs: any[]) {
    const productIds = docs
      .filter((d) => d.productId)
      .map((d) => String(d.productId));
    const products = productIds.length
      ? await this.productModel
          .find({ _id: { $in: productIds } })
          .lean()
          .exec()
      : [];
    const productById = new Map(products.map((p: any) => [String(p._id), p]));

    return docs.map((d) => {
      const base: any = {
        id: d._id,
        productId: d.productId,
        productUrl: d.productUrl,
        name: d.prodDesc,
        quantity: d.quantity,
        price: d.uniPrice,
        totalPrice: d.totalPrice,
        finalPrice: d.totalPrice,
        color: d.color,
        size: d.size,
        notes: d.orderNotes,
        ssImageUrl: d.ssImageUrl
          ? generateImageUrl('screenshots', d.ssImageUrl)
          : undefined,
        productImageUrl: d.productImageUrl
          ? generateImageUrl('screenshots', d.productImageUrl)
          : undefined,
        productSourcedFrom: d.productSourcedFrom,
        approximatePrice: d.approximatePrice,
        weightCharge: d.weightCharge,
        totalEstimatedPrice: d.totalEstimatedPrice,
        status: d.status,
      };
      if (d.orderType === 'import' || d.productSourcedFrom) {
        base.type = 'outside_order';
        base.product = {
          id: d.productId,
          name: d.prodDesc,
          price: d.uniPrice,
          shortDescription: `${d.productSourcedFrom || ''} sourced product`,
          discountPrice: '0.00',
          images: [],
          slug: `outside-order-${d.productId || d._id}`,
          productUrl: d.productUrl,
          productSourcedFrom: d.productSourcedFrom,
          color: d.color,
          size: d.size,
          notes: d.orderNotes,
          approximatePrice: d.approximatePrice,
          totalEstimatedPrice: d.totalEstimatedPrice,
          status: d.status,
          isOutsideOrder: true,
        };
      } else {
        base.type = 'product';
        const p = d.productId ? productById.get(String(d.productId)) : null;
        base.product = p
          ? {
              id: p._id,
              name: p.name,
              price: p.price,
              shortDescription: p.shortDescription,
              discountPrice: p.discountPrice,
              images: Array.isArray(p.images)
                ? p.images.map((i: string) => generateImageUrl('products', i))
                : [],
              slug: p.slug,
            }
          : null;
      }
      return base;
    });
  }

  private async groupDocs(docs: any[]) {
    const byOrder = new Map<string, any[]>();
    for (const d of docs) {
      const key = String(d.orderNumber || d.orderId);
      if (!byOrder.has(key)) byOrder.set(key, []);
      byOrder.get(key).push(d);
    }

    // Attach payment status so the storefront account can surface
    // failed/pending online payments (e.g. "Pay Now" retry).
    const numbers = [...byOrder.keys()];
    const payments = numbers.length
      ? await this.paymentModel
          .find({ orderId: { $in: numbers } })
          .select('orderId paymentStatus amount')
          .lean()
          .exec()
      : [];
    const paymentByNumber = new Map(
      payments.map((p: any) => [String(p.orderId), p]),
    );

    const orders = [];
    for (const [key, lines] of byOrder) {
      const first = lines[0];
      const grandTotal = toFixed2(
        toNumber(first.grandTotal) ||
          lines.reduce((s, l) => s + toNumber(l.totalPrice), 0),
      );
      const advancePayment = toFixed2(
        lines.reduce((s, l) => s + toNumber(l.advancePayment), 0),
      );
      // Discount and coupon code are allocated across the line items, so they
      // have to be summed back up to describe the order as a whole.
      const discount = toFixed2(
        lines.reduce((s, l) => s + toNumber(l.discount), 0),
      );
      const couponCode =
        lines.find((l) => l.couponCode)?.couponCode || undefined;
      const payment = paymentByNumber.get(key);
      // Orders keyed in by the team in the admin panel (phone/Facebook/
      // WhatsApp orders) rather than checked out on the website.
      const createdByAdmin =
        first.orderSource !== 'website' &&
        first.createdBy !== 'pfu2-storefront';
      // Admin payment records predate paymentStatus; derive it from the
      // amounts so those orders do not all read as "payment pending".
      const owed = grandTotal - discount;
      const paymentStatus =
        payment?.paymentStatus ||
        (createdByAdmin
          ? advancePayment >= owed && owed > 0
            ? 'paid'
            : advancePayment > 0
              ? 'partial'
              : 'pending'
          : 'pending');
      orders.push({
        _id: first._id,
        id: key,
        orderNumber: key,
        createdByAdmin,
        orderSource: first.orderSource || (createdByAdmin ? 'admin' : 'website'),
        paymentStatus,
        paymentAmount: payment?.amount,
        orderType: first.orderType,
        status: first.status,
        isPurchased: first.isPurchased,
        createdAt: first.createdAt,
        updatedAt: first.updatedAt,
        userId: first.userId,
        isGuest: first.isGuest,
        guestEmail: first.guestEmail,
        guestContact: first.guestContact,
        itemPrice: toNumber(first.itemPrice),
        tax: toNumber(first.tax),
        pfu2Charge: toNumber(first.pfu2Charge),
        discount,
        couponCode,
        totalPrice: grandTotal,
        grandTotal,
        advancePayment,
        totalAdvance: advancePayment,
        remainingAmount: toFixed2(grandTotal - discount - advancePayment),
        customer: {
          customerId: first.customerId,
          name: first.customerName,
          contactNo: first.contactNo,
        },
        shippingAddress: first.shippingAddress,
        billingAddress: first.billingAddress,
        paymentMethod: first.paymentMethod,
        items: await this.enrichItems(lines),
      });
    }
    return orders;
  }

  /**
   * Every order line that belongs to a customer.
   *
   * There is one customer record per person (see customer-identity.ts), and an
   * order is theirs when it was placed while signed in (`userId`) OR it was
   * recorded against their customer record (`customerId` / legacy `customer`)
   * - which is how every order created in the admin panel is stored. So orders
   * taken by the team before the storefront existed show up in the account
   * too.
   *
   * Mongoose does NOT cast aggregate() stages, so the id is cast here.
   */
  private ownedByCustomer(userId: string) {
    const id = Types.ObjectId.isValid(String(userId))
      ? new Types.ObjectId(String(userId))
      : userId;
    return {
      $or: [{ userId: id }, { customerId: id }, { customer: id }],
    };
  }

  /**
   * Paginate over ORDERS, not over the line-item documents.
   *
   * One customer order is stored as one document per product line, so counting
   * or paging the raw documents reports items, not orders: an order of three
   * items used to read as "3 orders". The distinct orderNumber groups are
   * paged first, then their lines are loaded and grouped for the response.
   */
  async getMyOrders(
    userId: string,
    query: { page?: number; limit?: number; status?: string } = {},
  ) {
    const page = Number(query.page) || 1;
    const limit = Number(query.limit) || 10;
    const skip = (page - 1) * limit;
    // Mongoose does NOT cast aggregate() pipeline stages the way it casts
    // find(). The JWT hands us userId as a string while Orders.userId is an
    // ObjectId, so `$match: { userId: "<hex>" }` compared a string against an
    // ObjectId and returned nothing - the account page then listed only the
    // pre-stock orders (whose query goes through find() and does get cast).
    // Cast it here, exactly as getMyAccountOrderByNumber() already does.
    const ownerFilter = this.ownedByCustomer(userId);
    const filter: any = query.status
      ? { $and: [ownerFilter, { status: query.status }] }
      : ownerFilter;

    // Admin-panel orders carry only `orderId`; storefront orders carry both
    // (orderNumber === orderId). Group on whichever exists so an admin order
    // is one order, not lumped together under a null orderNumber.
    const orderKey = { $ifNull: ['$orderNumber', '$orderId'] };

    const [groups, counted] = await Promise.all([
      this.orderModel
        .aggregate([
          { $match: filter },
          { $group: { _id: orderKey, createdAt: { $max: '$createdAt' } } },
          { $match: { _id: { $ne: null } } },
          { $sort: { createdAt: -1 } },
          { $skip: skip },
          { $limit: limit },
        ])
        .exec(),
      this.orderModel
        .aggregate([
          { $match: filter },
          { $group: { _id: orderKey } },
          { $match: { _id: { $ne: null } } },
          { $count: 'total' },
        ])
        .exec(),
    ]);

    const numbers: string[] = groups.map((g: any) => String(g._id));
    const total = counted[0]?.total || 0;

    if (numbers.length === 0) {
      return { orders: [], total, page, limit };
    }

    // Load the lines of those orders that belong to this customer only.
    const docs = await this.orderModel
      .find({
        $and: [
          ownerFilter,
          {
            $or: [
              { orderNumber: { $in: numbers } },
              { orderId: { $in: numbers } },
            ],
          },
        ],
      })
      .exec();
    const grouped = await this.groupDocs(docs);

    // Keep the paged ordering rather than whatever order the lines loaded in.
    const byNumber = new Map(grouped.map((o: any) => [o.orderNumber, o]));
    const orders = numbers
      .map((n) => byNumber.get(n))
      .filter((o: any) => Boolean(o));

    return { orders, total, page, limit };
  }

  async findAll(query: Record<string, any> = {}) {
    const page = Number(query.page) || 1;
    const limit = Number(query.limit) || 10;
    const skip = (page - 1) * limit;

    const filter: any = {};
    if (query.status) filter.status = query.status;
    if (query.userId) filter.userId = query.userId;
    if (query.paymentMethod) filter.paymentMethod = query.paymentMethod;
    if (query.orderType) {
      filter.orderType = query.orderType;
    } else {
      // Exclude prestock orders by default (they have their own page).
      // Also include orders where orderType is not set (old admin orders).
      filter.$or = [
        { orderType: { $ne: 'prestock' } },
        { orderType: { $exists: false } },
        { orderType: null },
      ];
    }
    if (query.orderNumber) {
      const rx = new RegExp(
        String(query.orderNumber).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
        'i',
      );
      filter.$or = [{ orderNumber: rx }, { orderId: rx }];
    }
    if (query.paymentStatus) {
      // pre-stock payments live in the shared `payments` collection keyed by
      // orderNumber; filter orders that have a payment with this status
      const paying = await this.paymentModel
        .find({ paymentStatus: query.paymentStatus })
        .select('orderId')
        .lean()
        .exec();
      const numbers = paying.map((p: any) => String(p.orderId));
      filter.orderNumber = { $in: numbers };
    }
    if (query.startDate || query.endDate) {
      filter.createdAt = {};
      if (query.startDate) filter.createdAt.$gte = new Date(query.startDate);
      if (query.endDate) filter.createdAt.$lte = new Date(query.endDate);
    }

    const sort: any = { createdAt: -1 };
    if (query.sort) {
      const [field, direction] = String(query.sort).split(':');
      if (field)
        sort[field] = (direction || 'DESC').toUpperCase() === 'ASC' ? 1 : -1;
    }

    const [docs, total] = await Promise.all([
      this.orderModel.find(filter).sort(sort).skip(skip).limit(limit).exec(),
      this.orderModel.countDocuments(filter).exec(),
    ]);

    return {
      orders: await this.groupDocs(docs),
      total,
      page,
      limit,
    };
  }

  async findOne(id: string) {
    const doc = await this.orderModel.findById(id).exec();
    if (!doc) throw new NotFoundException('Order not found');
    const docs = await this.orderModel
      .find({ orderNumber: doc.orderNumber || doc.orderId })
      .exec();
    const grouped = await this.groupDocs(docs);
    return grouped[0] || { ...doc.toObject(), items: [] };
  }

  async findByOrderNumber(orderNumber: string) {
    const docs = await this.orderModel.find({ orderNumber }).exec();
    if (!docs.length)
      throw new NotFoundException(`Order with number ${orderNumber} not found`);
    const grouped = await this.groupDocs(docs);
    return grouped[0];
  }

  // -------------------------------------------------------------------------
  // Customer account: both order types in one place
  // -------------------------------------------------------------------------
  //
  // A customer can end up with two kinds of order:
  //   pre-order / import - the `Orders` collection, one document per line
  //   pre-stock          - the `prestockorders` collection, one document per order
  // They are separate collections with different shapes, so they are normalised
  // here into one list. Without this the account page can only ever show one of
  // the two.

  /** Normalise a prestockorders document into the import-order shape. */
  private normalisePreStockOrder(order: any): any {
    const items = (order.items || []).map((item: any) => ({
      productId: item.productId,
      product: item.productImageUrl
        ? { images: [item.productImageUrl], name: item.prodDesc }
        : null,
      name: item.prodDesc,
      // Prestock lines store the entered unit price; `finalPrice` is what the
      // import-order shape exposes to the storefront.
      price: item.uniPrice,
      finalPrice: item.totalPrice,
      quantity: item.quantity,
      color: item.color,
      size: item.size,
      notes: item.orderNotes,
      productSourcedFrom: item.productSourcedFrom,
      couponCode: item.couponCode,
      status: item.status,
      totalPrice: item.totalPrice,
    }));

    const grandTotal = toFixed2(order.grandTotal);
    const discount = toFixed2(order.discount);
    const advancePayment = toFixed2(order.advancePayment);

    return {
      _id: order._id,
      id: order.orderNumber,
      orderNumber: order.orderNumber,
      // `prestock` is what the storefront uses to tell the two apart.
      orderType: 'prestock',
      source: 'prestock',
      status: order.status,
      paymentStatus: order.paymentStatus || 'pending',
      paymentMethod: order.paymentMethod,
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
      userId: order.userId,
      isGuest: order.isGuest,
      guestEmail: order.guestEmail,
      guestContact: order.guestContact,
      itemPrice: toNumber(order.itemPrice),
      tax: toNumber(order.tax),
      pfu2Charge: toNumber(order.pfu2Charge),
      discount,
      couponCode: order.couponCode || undefined,
      grandTotal,
      totalPrice: grandTotal,
      advancePayment,
      totalAdvance: advancePayment,
      remainingAmount: toFixed2(grandTotal - discount - advancePayment),
      customer: {
        customerId: order.userId,
        name: order.customerName,
        contactNo: order.contactNumber,
      },
      shippingAddress: order.shippingAddress,
      billingAddress: order.billingAddress,
      items,
    };
  }

  /**
   * Everything a signed-in customer has ordered, newest first, across both
   * collections, plus the aggregate figures the account dashboard shows.
   */
  async getMyAccountOrders(
    userId: string,
    query: { type?: string; page?: number; limit?: number } = {},
  ) {
    const page = Number(query.page) || 1;
    const limit = Number(query.limit) || 20;
    const skip = (page - 1) * limit;

    // Both lists are fetched in full (a customer's own order history is
    // small) so the analytics below cover the whole history, not one page.
    const wantPreStock = !query.type || query.type === 'prestock';
    const wantImport = !query.type || query.type === 'import';

    const [importResult, preStockDocs] = await Promise.all([
      wantImport ? this.getMyOrders(userId, { page: 1, limit: 10000 }) : null,
      wantPreStock
        ? this.preStockOrderModel
            .find({ userId })
            .sort({ createdAt: -1 })
            .lean()
            .exec()
        : [],
    ]);

    const importOrders: any[] = (importResult?.orders || []).map((o: any) => ({
      ...o,
      source: 'import',
    }));
    const preStockOrders: any[] = (preStockDocs || []).map((o: any) =>
      this.normalisePreStockOrder(o),
    );

    const all = [...importOrders, ...preStockOrders].sort(
      (a, b) =>
        new Date(b.createdAt || 0).getTime() -
        new Date(a.createdAt || 0).getTime(),
    );

    const paged = all.slice(skip, skip + limit);

    return {
      orders: paged,
      total: all.length,
      page,
      limit,
      analytics: this.buildOrderAnalytics(all),
    };
  }

  /**
   * Aggregate figures for the account dashboard.
   *
   * Every count here is a count of ORDERS, never of line items. `itemCount` is
   * reported separately so the two can never be confused for one another.
   */
  buildOrderAnalytics(orders: any[]) {
    const pendingStatuses = [
      'pending',
      'confirmed',
      'processing',
      'uswarehouse',
      'cargo',
      'dhakaairport',
      'bdoffice',
      'partial_delivered',
    ];
    const deliveredStatuses = ['shipped', 'fully_delivered', 'delivered'];
    const cancelledStatuses = ['cancelled', 'canceled'];

    let activeOrders = 0;
    let deliveredOrders = 0;
    let cancelledOrders = 0;
    let awaitingPaymentOrders = 0;
    let totalSpent = 0;
    let totalDiscount = 0;
    let itemCount = 0;
    let preStockCount = 0;
    let preOrderCount = 0;

    for (const order of orders) {
      const status = String(order.status || '').toLowerCase();
      const paid = toNumber(order.advancePayment);
      const discount = toNumber(order.discount);

      // An order is "active" while it is progressing: not delivered, not
      // cancelled. This is what the dashboard's ACTIVE ORDERS tile shows.
      if (cancelledStatuses.includes(status)) {
        cancelledOrders += 1;
      } else if (deliveredStatuses.includes(status)) {
        deliveredOrders += 1;
      } else {
        // Everything else - pending, confirmed, processing, in warehouse - is
        // still on its way to the customer.
        activeOrders += 1;
      }

      if (String(order.paymentStatus || '').toLowerCase() !== 'paid') {
        awaitingPaymentOrders += 1;
      }

      totalSpent += paid;
      totalDiscount += discount;
      itemCount += (order.items || []).length;

      if (order.orderType === 'prestock' || order.source === 'prestock') {
        preStockCount += 1;
      } else {
        preOrderCount += 1;
      }
    }

    return {
      totalOrders: orders.length,
      activeOrders,
      deliveredOrders,
      cancelledOrders,
      awaitingPaymentOrders,
      preStockOrders: preStockCount,
      preOrders: preOrderCount,
      // Deliberately separate from totalOrders so the UI never renders an item
      // count where an order count is meant.
      itemCount,
      totalSpent: toFixed2(totalSpent),
      totalDiscount: toFixed2(totalDiscount),
    };
  }

  /**
   * One order by number, from either collection, for the tracking page.
   * Pre-stock order numbers are prefixed `PS-`, but the collection is probed
   * anyway so an older or hand-created number still resolves.
   */
  async getMyAccountOrderByNumber(orderNumber: string, userId?: string) {
    // A signed-in customer may only ever see their own order. The guard is
    // optional at the route level so guests can still track by number, so the
    // ownership check has to happen here.
    const ownedBy = userId ? { userId: new Types.ObjectId(userId) } : null;
    // Admin-panel orders are keyed by orderId only.
    const byNumber = { $or: [{ orderNumber }, { orderId: orderNumber }] };

    if (ownedBy) {
      const preStock = await this.preStockOrderModel
        .findOne({ orderNumber, ...ownedBy })
        .lean()
        .exec();
      if (preStock) return this.normalisePreStockOrder(preStock);

      const docs = await this.orderModel
        .find({ $and: [byNumber, this.ownedByCustomer(userId)] })
        .exec();
      if (docs.length) {
        const grouped = await this.groupDocs(docs);
        return { ...grouped[0], source: 'import' };
      }

      // Do not confirm the order exists for somebody else.
      throw new NotFoundException(`Order with number ${orderNumber} not found`);
    }

    const preStock = await this.preStockOrderModel
      .findOne({ orderNumber })
      .lean()
      .exec();
    if (preStock) return this.normalisePreStockOrder(preStock);

    const docs = await this.orderModel.find(byNumber).exec();
    if (!docs.length) {
      throw new NotFoundException(`Order with number ${orderNumber} not found`);
    }
    const grouped = await this.groupDocs(docs);
    return { ...grouped[0], source: 'import' };
  }

  // -------------------------------------------------------------------------
  // Mutations (status/update/cancel) - shared with admin parity
  // -------------------------------------------------------------------------
  async update(id: string, data: any) {
    const doc = await this.orderModel
      .findByIdAndUpdate(id, { $set: data }, { new: true })
      .exec();
    if (!doc) throw new NotFoundException('Order not found');
    return doc.toObject();
  }

  async updateStatus(id: string, status: string) {
    if (!status) throw new BadRequestException('status is required');
    const doc = await this.orderModel
      .findByIdAndUpdate(
        id,
        {
          $set: {
            status,
            isPurchased: status === 'Purchased' || status === 'PURCHASED',
          },
        },
        { new: true },
      )
      .exec();
    if (!doc) throw new NotFoundException('Order not found');

    // Send status update email + SMS to customer
    if (doc.guestEmail || doc.contactNo) {
      const orderNumber = doc.orderNumber || doc.orderId;
      this.notificationService
        .notifyStatusChange(status, {
          customerName: doc.customerName,
          customerEmail: doc.guestEmail,
          customerPhone: doc.contactNo,
          orderNumber,
          status,
          totalPrice: doc.totalPrice,
          productName: doc.prodDesc,
        })
        .catch((err: any) =>
          this.logger.error(
            `Failed to send status notification: ${err.message}`,
          ),
        );
    }

    const docs = await this.orderModel
      .find({ orderNumber: doc.orderNumber || doc.orderId })
      .exec();
    const grouped = await this.groupDocs(docs);
    return grouped[0] || { ...doc.toObject(), items: [] };
  }

  /**
   * Resolve the target line docs of a grouped order for admin per-item ops.
   * `id` is the grouped order id (orderNumber). Candidates are filtered by
   * `type` ('product' → prestock lines, 'outside_order' → import lines) and
   * matched on productId or the line's own _id.
   */
  private async resolveLineDocs(
    id: string,
    body: { productId?: string; type?: string },
  ) {
    const doc = await this.orderModel.findById(id).exec();
    let groupNumber = doc?.orderNumber || doc?.orderId || id;
    if (!doc) {
      const byNumber = await this.orderModel
        .findOne({ orderNumber: id })
        .exec();
      if (!byNumber) throw new NotFoundException('Order not found');
      groupNumber = byNumber.orderNumber;
    }
    const all = await this.orderModel.find({ orderNumber: groupNumber }).exec();
    const wantType = body.type === 'outside_order' ? 'import' : 'prestock';
    let candidates = all.filter((d) => (d.orderType || 'import') === wantType);
    if (body.productId) {
      const matched = candidates.filter(
        (d) =>
          String(d._id) === String(body.productId) ||
          (d.productId && String(d.productId) === String(body.productId)),
      );
      if (matched.length > 0) candidates = matched;
    }
    if (candidates.length === 0) {
      throw new NotFoundException('Product not found in order');
    }
    return { groupNumber, candidates };
  }

  async updateLineItemStatus(
    id: string,
    body: { productId?: string; status?: string; type?: string },
  ) {
    if (!body.status) throw new BadRequestException('status is required');
    const { candidates } = await this.resolveLineDocs(id, body);
    const isPurchased =
      String(body.status).toLowerCase() === 'purchased' ? true : undefined;
    const ids = candidates.map((d) => d._id);
    await this.orderModel
      .updateMany(
        { _id: { $in: ids } },
        {
          $set: {
            status: body.status,
            ...(isPurchased !== undefined && { isPurchased }),
          },
        },
      )
      .exec();

    // Send status update email + SMS to customer
    if (candidates[0].guestEmail || candidates[0].contactNo) {
      const orderNumber = candidates[0].orderNumber || candidates[0].orderId;
      this.notificationService
        .notifyStatusChange(body.status, {
          customerName: candidates[0].customerName,
          customerEmail: candidates[0].guestEmail,
          customerPhone: candidates[0].contactNo,
          orderNumber,
          status: body.status,
          totalPrice: candidates[0].totalPrice,
          productName: candidates[0].prodDesc,
        })
        .catch((err: any) =>
          this.logger.error(
            `Failed to send line item status notification: ${err.message}`,
          ),
        );
    }

    const docs = await this.orderModel
      .find({ orderNumber: candidates[0].orderNumber })
      .exec();
    const grouped = await this.groupDocs(docs);
    return grouped[0] || null;
  }

  async uploadProductImage(
    id: string,
    body: { productId?: string; type?: string },
    productImageUrl?: string,
  ) {
    if (!productImageUrl) throw new BadRequestException('No image uploaded');
    const { candidates } = await this.resolveLineDocs(id, body);
    await this.orderModel
      .updateMany(
        { _id: { $in: candidates.map((d) => d._id) } },
        { $set: { productImageUrl } },
      )
      .exec();
    const docs = await this.orderModel
      .find({ orderNumber: candidates[0].orderNumber })
      .exec();
    const grouped = await this.groupDocs(docs);
    return grouped[0] || null;
  }

  async cancelOrder(id: string) {
    const doc = await this.orderModel.findById(id).exec();
    if (!doc) throw new NotFoundException('Order not found');
    const orderNumber = doc.orderNumber || doc.orderId;
    await this.orderModel
      .updateMany(
        { orderNumber },
        { $set: { status: 'Cancelled', isPurchased: false } },
      )
      .exec();

    const docs = await this.orderModel.find({ orderNumber }).exec();
    const productNames = docs
      .map((d: any) => String(d.prodDesc || '').trim())
      .filter(Boolean);
    const productName = productNames.length
      ? productNames.join(', ')
      : undefined;

    // Send cancellation notification
    this.notificationService
      .notifyStatusChange('Cancelled', {
        customerName: doc.customerName,
        customerEmail: doc.guestEmail,
        customerPhone: doc.contactNo,
        orderNumber,
        status: 'Cancelled',
        totalPrice: doc.totalPrice,
        productName,
      })
      .catch(() => {});

    const grouped = await this.groupDocs(docs);
    return grouped[0];
  }

  async remove(id: string) {
    const doc = await this.orderModel.findByIdAndDelete(id).exec();
    if (!doc) throw new NotFoundException('Order not found');
    return { success: true, message: 'Order deleted successfully' };
  }

  // -------------------------------------------------------------------------
  // Pending counts for admin sidebar badges
  // -------------------------------------------------------------------------
  async getPendingWebsiteOrderCount(): Promise<number> {
    // One customer order is stored as one document per line item, so counting
    // raw documents overstates orders (e.g. 44 lines for 21 actual orders).
    // Count distinct order numbers instead, matching the grouped admin list.
    const result = await this.orderModel
      .aggregate([
        {
          $match: {
            $or: [
              { orderType: { $ne: 'prestock' } },
              { orderType: { $exists: false } },
              { orderType: null },
            ],
            status: { $in: ['PENDING', 'Pending'] },
          },
        },
        {
          $group: {
            _id: { $ifNull: ['$orderNumber', '$orderId'] },
          },
        },
        { $count: 'total' },
      ])
      .exec();
    return result[0]?.total || 0;
  }

  async getPendingPreStockOrderCount(): Promise<number> {
    // Count pending prestock orders
    return this.orderModel
      .countDocuments({
        orderType: 'prestock',
        status: { $in: ['PENDING', 'Pending'] },
      })
      .exec();
  }
}
