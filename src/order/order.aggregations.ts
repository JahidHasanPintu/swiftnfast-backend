import { PipelineStage } from 'mongoose';

/**
 * Stages that turn raw order line-items into one document per unique orderId.
 * - Sorts by createdAt BEFORE $group so $first picks the true latest item.
 * - Computes a `calculatedStatus` across all items of an order.
 * - Attaches the linked customer and flattens with $replaceRoot.
 * Shared by getAllOrders and searchOrders.
 */
export function buildOrderGroupingStages(): PipelineStage.FacetPipelineStage[] {
  return [
    { $sort: { createdAt: -1 } },
    {
      $group: {
        _id: '$orderId',
        orders: { $push: '$$ROOT' },
        latestOrder: { $first: '$$ROOT' },
        totalOrderPrice: { $sum: '$totalPrice' },
        totalOrderAdvance: { $sum: { $ifNull: ['$advancePayment', 0] } },
      },
    },
    {
      $addFields: {
        statuses: {
          $map: {
            input: '$orders.status',
            as: 's',
            in: { $toLower: { $ifNull: [{ $toString: '$$s' }, ''] } },
          },
        },
      },
    },
    {
      $addFields: {
        calculatedStatus: {
          $cond: {
            if: { $in: ['pending', '$statuses'] },
            then: 'Pending',
            else: {
              $cond: {
                // New storefront orders are created as PROCESSING; they stay
                // Processing until an admin actually purchases the lines.
                if: { $in: ['processing', '$statuses'] },
                then: 'Processing',
                else: {
                  $cond: {
                    if: {
                      $and: [
                        { $in: ['cancelled', '$statuses'] },
                        { $not: { $in: ['pending', '$statuses'] } },
                      ],
                    },
                    then: 'Cancelled',
                    else: 'Purchased',
                  },
                },
              },
            },
          },
        },
      },
    },
    {
      $lookup: {
        from: 'customers',
        let: { customerId: '$latestOrder.customerId', orderId: '$_id' },
        pipeline: [
          {
            $match: {
              $expr: {
                $or: [
                  { $eq: ['$_id', '$$customerId'] },
                  // Legacy per-order customer rows - but never one that was
                  // merged into another customer, which would duplicate the
                  // order in the list alongside the surviving customer.
                  {
                    $and: [
                      { $eq: ['$orderId', '$$orderId'] },
                      { $eq: [{ $ifNull: ['$mergedInto', null] }, null] },
                    ],
                  },
                ],
              },
            },
          },
          // Prefer the order's own customer over a legacy orderId match.
          {
            $addFields: {
              _rank: { $cond: [{ $eq: ['$_id', '$$customerId'] }, 0, 1] },
            },
          },
          { $sort: { _rank: 1 } },
          { $limit: 1 },
          {
            $project: {
              customerId: 1,
              customerName: 1,
              contactNumber: 1,
              emailAddress: 1,
              shippingAddress: 1,
              districtName: 1,
              totalAdvance: 1,
              grandTotal: 1,
              sourceOfOrder: 1,
            },
          },
        ],
        as: 'customer',
      },
    },
    {
      $unwind: {
        path: '$customer',
        preserveNullAndEmptyArrays: true,
      },
    },
    // Attach the Payments record (keyed by order number) so the admin order
    // list can show gateway/payment details without a second round-trip.
    {
      $lookup: {
        from: 'payments',
        localField: '_id',
        foreignField: 'orderId',
        as: 'paymentRecord',
      },
    },
    {
      $addFields: {
        paymentRecord: { $arrayElemAt: ['$paymentRecord', 0] },
      },
    },
    {
      $replaceRoot: {
        newRoot: {
          orderId: '$_id',
          _id: '$latestOrder._id',
          customerId: '$latestOrder.customerId',
          customerName: '$latestOrder.customerName',
          orderDate: '$latestOrder.orderDate',
          isPurchased: '$latestOrder.isPurchased',
          orderItemIndex: '$latestOrder.orderItemIndex',
          productUrl: '$latestOrder.productUrl',
          quantity: '$latestOrder.quantity',
          couponCode: '$latestOrder.couponCode',
          prodDesc: '$latestOrder.prodDesc',
          color: '$latestOrder.color',
          size: '$latestOrder.size',
          origin: '$latestOrder.origin',
          uniPrice: '$latestOrder.uniPrice',
          totalPrice: '$latestOrder.totalPrice',
          grandTotal: '$totalOrderPrice',
          advancePayment: '$totalOrderAdvance',
          remainingAmount: {
            $subtract: ['$totalOrderPrice', '$totalOrderAdvance'],
          },
          totalAdvance: '$totalOrderAdvance',
          orderNotes: '$latestOrder.orderNotes',
          websiteUrl: '$latestOrder.websiteUrl',
          status: '$calculatedStatus',
          createdBy: '$latestOrder.createdBy',
          orderSource: '$latestOrder.orderSource',
          createdAt: '$latestOrder.createdAt',
          updatedAt: '$latestOrder.updatedAt',
          customer: { $ifNull: ['$customer', null] },
          paymentDetails: {
            $cond: {
              if: '$paymentRecord',
              then: {
                method: '$paymentRecord.method',
                phoneNumber: '$paymentRecord.phoneNumber',
                transactionId: '$paymentRecord.transactionId',
                transactionStatus: '$paymentRecord.transactionStatus',
                statusMessage: '$paymentRecord.statusMessage',
                amount: '$paymentRecord.amount',
                paymentStatus: '$paymentRecord.paymentStatus',
                paymentSource: '$paymentRecord.paymentSource',
                cashPayment: '$paymentRecord.cashPayment',
                mfsPayment: '$paymentRecord.mfsPayment',
                bankPayment: '$paymentRecord.bankPayment',
                paidAt: '$paymentRecord.createdAt',
              },
              else: null,
            },
          },
        },
      },
    },
  ];
}

/** Counts distinct orderIds (used for truthful pagination meta). */
export function buildDistinctOrderCountStages(): PipelineStage.FacetPipelineStage[] {
  return [{ $group: { _id: '$orderId' } }, { $count: 'count' }];
}
