const mongoose = require("mongoose");
const EventBooking = require("../../models/client/eventBooking.schema");
const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
const VenueRescheduleCheckout = require("../../models/client/venueRescheduleCheckout.schema");
const VenuePayout = require("../../models/client/venuePayout.schema");
const EventPayout = require("../../models/client/eventPayout.schema");
const UserEventTicket = require("../../models/client/userEventTicket.schema");
const ReferralEarning = require("../../models/client/referralEarning.schema");
const ReferralPayout = require("../../models/client/referralPayout.schema");
const EventRefund = require("../../models/client/eventRefund.schema");
const EventCenterRefund = require("../../models/client/eventCenterRefund.schema");
const { getPaymentGateway } = require("../payment");

const round2 = (value) => Math.round(Number(value || 0) * 100) / 100;

function ensureCurrencyRow(map, rawCode) {
  const currency = String(rawCode || "NGN").trim().toUpperCase() || "NGN";
  if (!map.has(currency)) {
    map.set(currency, {
      currency,
      // 1. Gross Merchandise Volume (Earned, non-cancelled, non-conflicted)
      eventGmv: 0,
      eventOrdersCount: 0,
      venueGmv: 0,
      venueBookingsCount: 0,
      rescheduleUpgradeGmv: 0,
      rescheduleUpgradesCount: 0,
      totalGmv: 0,

      // 2. Organiser Share
      eventOrganiserShare: 0,
      venueOrganiserShare: 0,
      totalOrganiserShare: 0,

      // 3. Management Gross Commission (Platform Fees Earned)
      eventPlatformFeeEarned: 0,
      eventRetainedFeesOnCancelled: 0,
      eventRetainedFeesOnCancelledCount: 0,
      venuePlatformFeeEarned: 0,
      reschedulePlatformFeeEarned: 0,
      grossPlatformRevenue: 0,

      // 3b. Payment Gateway Processing Fees (non-refundable, platform-collected orders)
      eventGatewayFees: 0,
      venueGatewayFees: 0,
      totalGatewayFees: 0,
      buyerPaidGatewayFees: 0,
      platformAbsorbedGatewayFees: 0,
      missingGatewayFeeCount: 0,

      // 4. Referral / Affiliate Commission Expense (deducted from Platform Fee)
      referralCommissionAccrued: 0,
      referralCommissionPending: 0,
      referralPayoutsSettled: 0,
      referralPayoutsCount: 0,
      referralPendingRequestsAmount: 0,
      referralPendingRequestsCount: 0,
      referralUnpaidLiability: 0,

      // 5. Net Management Platform Earnings
      netManagementRevenueBeforeGatewayFees: 0,
      netManagementRevenue: 0,

      // 6. Escrow & Manual Settlement Liabilities / Payables
      escrowPendingReviewAmount: 0,
      escrowPendingReviewCount: 0,
      venuePayoutsSettled: 0,
      venuePayoutsSettledCount: 0,
      venuePayoutsUnpaidLiability: 0,
      venuePayoutsUnpaidCount: 0,
      eventPayoutsSettled: 0,
      eventPayoutsSettledCount: 0,
      eventPayoutsUnpaidLiability: 0,
      eventPayoutsUnpaidCount: 0,
      eventEscrowUnsyncedAmount: 0,
      eventEscrowUnsyncedCount: 0,
      eventPayoutsFrozenAmount: 0,
      eventPayoutsFrozenCount: 0,
      platformManualRefundsPending: 0,
      platformManualRefundsPendingCount: 0,
      platformManualRefundsSettled: 0,
      platformManualRefundsSettledCount: 0,

      // 7. Direct Organiser Refund Oversight (Pass-Through)
      directOrganiserRefundsOpen: 0,
      directOrganiserRefundsOpenCount: 0,
      directOrganiserRefundsConfirmed: 0,
      directOrganiserRefundsConfirmedCount: 0,

      // Total Management Cash Obligations Outstanding
      totalManagementPayablesOutstanding: 0,
    });
  }
  return map.get(currency);
}

async function computeManagementAccountingSummary({ fromDate, toDate } = {}) {
  const dateFilter = {};
  if (fromDate && !Number.isNaN(Date.parse(fromDate))) {
    dateFilter.$gte = new Date(fromDate);
  }
  if (toDate && !Number.isNaN(Date.parse(toDate))) {
    dateFilter.$lte = new Date(toDate);
  }
  const hasDateFilter = Object.keys(dateFilter).length > 0;
  const createdMatch = hasDateFilter ? { createdAt: dateFilter } : {};

  const trackedPayoutDocs = await EventPayout.find({ status: { $ne: "CANCELLED" } })
    .select("bookingIds")
    .lean();
  const trackedBookingIds = [];
  const seenTrackedIds = new Set();
  for (const doc of trackedPayoutDocs || []) {
    for (const id of doc?.bookingIds || []) {
      const str = String(id);
      if (seenTrackedIds.has(str)) continue;
      seenTrackedIds.add(str);
      trackedBookingIds.push(
        mongoose.isValidObjectId(str) ? new mongoose.Types.ObjectId(str) : id,
      );
    }
  }

  const [
    eventEarnedAgg,
    eventRetainedFeeAgg,
    venueEarnedAgg,
    rescheduleEarnedAgg,
    venueEscrowAgg,
    referralEarningAgg,
    referralPayoutAgg,
    venuePayoutAgg,
    eventPayoutAgg,
    eventRefundLiabAgg,
    eventEscrowUnsyncedAgg,
    transferredEscrowTicketRefundAgg,
    venueRefundLiabAgg,
    rescheduleRefundLiabAgg,
    directEventRefundAgg,
    directVenueRefundAgg,
  ] = await Promise.all([
    // 1. Earned Event Ticket Bookings (minor units -> divide by 100)
    EventBooking.aggregate([
      {
        $match: {
          ...createdMatch,
          paymentStatus: "COMPLETED",
          status: { $ne: "CANCELLED" },
          paymentResolutionRequired: { $ne: true },
          totalAmount: { $gt: 0 },
        },
      },
      {
        $group: {
          _id: { $ifNull: ["$currency", "NGN"] },
          count: { $sum: 1 },
          grossMinor: { $sum: "$totalAmount" },
          platformFeeMinor: {
            $sum: {
              $ifNull: [
                "$platformFeeAmount",
                {
                  $add: [
                    { $ifNull: ["$buyerFeeAmount", 0] },
                    { $ifNull: ["$organiserFeeAmount", 0] },
                  ],
                },
              ],
            },
          },
          gatewayFeeMinor: {
            $sum: {
              $cond: [
                { $ne: ["$settlementModel", "SPLIT"] },
                { $ifNull: ["$gatewayFeeMinor", 0] },
                0,
              ],
            },
          },
          buyerGatewayFeeMinor: {
            $sum: {
              $cond: [
                { $ne: ["$settlementModel", "SPLIT"] },
                { $ifNull: ["$buyerGatewayFeeAmount", 0] },
                0,
              ],
            },
          },
          missingGatewayFeeCount: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $ne: ["$settlementModel", "SPLIT"] },
                    { $ne: ["$paymentMethod", "FREE"] },
                    { $not: [{ $in: ["$saleChannel", ["MANUAL", "COMP"]] }] },
                    { $eq: [{ $ifNull: ["$gatewayFeeMinor", null] }, null] },
                  ],
                },
                1,
                0,
              ],
            },
          },
          organiserShareMinor: {
            $sum: {
              $ifNull: [
                "$organiserPayoutAmount",
                {
                  $subtract: [
                    { $ifNull: ["$subtotalAmount", "$totalAmount"] },
                    { $ifNull: ["$organiserFeeAmount", 0] },
                  ],
                },
              ],
            },
          },
        },
      },
    ]),

    // 1b. Retained non-refundable platform fees on cancelled / refunded event orders (minor units)
    EventBooking.aggregate([
      {
        $match: {
          ...createdMatch,
          totalAmount: { $gt: 0 },
          paymentMethod: { $ne: "FREE" },
          $or: [
            { paymentStatus: "REFUNDED" },
            { status: "CANCELLED", paymentStatus: "COMPLETED", paymentResolutionRequired: { $ne: true } },
          ],
        },
      },
      {
        $addFields: {
          _platformFeeMinor: {
            $ifNull: [
              "$platformFeeAmount",
              {
                $add: [
                  { $ifNull: ["$buyerFeeAmount", 0] },
                  { $ifNull: ["$organiserFeeAmount", 0] },
                ],
              },
            ],
          },
          _refundedMinor: {
            $cond: [
              { $eq: ["$paymentStatus", "REFUNDED"] },
              {
                $cond: [
                  { $gt: [{ $ifNull: ["$refund.amountMinor", 0] }, 0] },
                  "$refund.amountMinor",
                  "$totalAmount",
                ],
              },
              { $ifNull: ["$refund.amountMinor", 0] },
            ],
          },
        },
      },
      {
        $addFields: {
          _retainedFeeMinor: {
            $min: [
              "$_platformFeeMinor",
              { $max: [0, { $subtract: ["$totalAmount", "$_refundedMinor"] }] },
            ],
          },
        },
      },
      {
        $group: {
          _id: { $ifNull: ["$currency", "NGN"] },
          count: { $sum: { $cond: [{ $gt: ["$_retainedFeeMinor", 0] }, 1, 0] } },
          retainedFeeMinor: { $sum: "$_retainedFeeMinor" },
          gatewayFeeMinor: {
            $sum: {
              $cond: [
                { $ne: ["$settlementModel", "SPLIT"] },
                { $ifNull: ["$gatewayFeeMinor", 0] },
                0,
              ],
            },
          },
          buyerGatewayFeeMinor: {
            $sum: {
              $cond: [
                { $ne: ["$settlementModel", "SPLIT"] },
                { $ifNull: ["$buyerGatewayFeeAmount", 0] },
                0,
              ],
            },
          },
          missingGatewayFeeCount: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $ne: ["$settlementModel", "SPLIT"] },
                    { $ne: ["$paymentMethod", "FREE"] },
                    { $not: [{ $in: ["$saleChannel", ["MANUAL", "COMP"]] }] },
                    { $eq: [{ $ifNull: ["$gatewayFeeMinor", null] }, null] },
                  ],
                },
                1,
                0,
              ],
            },
          },
        },
      },
    ]),

    // 2. Earned Venue Bookings (CONFIRMED or COMPLETED — major units)
    EventCenterBooking.aggregate([
      {
        $match: {
          ...createdMatch,
          paymentStatus: "COMPLETED",
          status: { $in: ["ACTIVE", "CONFIRMED", "COMPLETED"] },
          paymentResolutionRequired: { $ne: true },
        },
      },
      {
        $group: {
          _id: { $ifNull: ["$totalPrice.currency", "NGN"] },
          count: { $sum: 1 },
          grossMajor: { $sum: { $ifNull: ["$totalPrice.amount", 0] } },
          platformFeeMajor: { $sum: { $ifNull: ["$platformFeeAmount", 0] } },
          gatewayFeeMinor: {
            $sum: {
              $cond: [
                { $ne: ["$settlementModel", "SPLIT"] },
                { $ifNull: ["$gatewayFeeMinor", 0] },
                0,
              ],
            },
          },
          buyerGatewayFeeMajor: {
            $sum: {
              $cond: [
                { $ne: ["$settlementModel", "SPLIT"] },
                { $ifNull: ["$buyerGatewayFeeAmount", 0] },
                0,
              ],
            },
          },
          missingGatewayFeeCount: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $ne: ["$settlementModel", "SPLIT"] },
                    { $eq: [{ $ifNull: ["$gatewayFeeMinor", null] }, null] },
                  ],
                },
                1,
                0,
              ],
            },
          },
          organiserShareMajor: {
            $sum: {
              $ifNull: [
                "$organiserPayoutAmount",
                {
                  $max: [
                    0,
                    {
                      $subtract: [
                        { $ifNull: ["$totalPrice.amount", 0] },
                        {
                          $add: [
                            { $ifNull: ["$platformFeeAmount", 0] },
                            { $ifNull: ["$buyerGatewayFeeAmount", 0] },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        },
      },
    ]),

    // 3. Earned Venue Reschedule Upgrades (major units)
    VenueRescheduleCheckout.aggregate([
      {
        $match: {
          ...createdMatch,
          paymentStatus: "COMPLETED",
          status: "COMPLETED",
          paymentResolutionRequired: { $ne: true },
        },
      },
      {
        $group: {
          _id: { $ifNull: ["$totalPrice.currency", "NGN"] },
          count: { $sum: 1 },
          grossMajor: { $sum: { $ifNull: ["$totalPrice.amount", 0] } },
          platformFeeMajor: { $sum: { $ifNull: ["$platformFeeAmount", 0] } },
        },
      },
    ]),

    // 4. Venue Escrow Held (PENDING_REVIEW paid bookings not yet approved/declined)
    EventCenterBooking.aggregate([
      {
        $match: {
          paymentStatus: "COMPLETED",
          status: "PENDING_REVIEW",
          paymentResolutionRequired: { $ne: true },
        },
      },
      {
        $group: {
          _id: { $ifNull: ["$totalPrice.currency", "NGN"] },
          count: { $sum: 1 },
          escrowMajor: { $sum: { $ifNull: ["$totalPrice.amount", 0] } },
        },
      },
    ]),

    // 5. Referral Earnings (major units)
    ReferralEarning.aggregate([
      ...(hasDateFilter ? [{ $match: createdMatch }] : []),
      {
        $group: {
          _id: { $ifNull: ["$currency", "NGN"] },
          accrued: { $sum: { $cond: [{ $eq: ["$status", "COMPLETED"] }, "$commissionAmount", 0] } },
          pending: { $sum: { $cond: [{ $eq: ["$status", "PENDING"] }, "$commissionAmount", 0] } },
        },
      },
    ]),

    // 6. Referral Payouts (major units)
    ReferralPayout.aggregate([
      ...(hasDateFilter ? [{ $match: createdMatch }] : []),
      {
        $group: {
          _id: { $ifNull: ["$currency", "NGN"] },
          paidAmount: { $sum: { $cond: [{ $eq: ["$status", "PAID"] }, "$amount", 0] } },
          paidCount: { $sum: { $cond: [{ $eq: ["$status", "PAID"] }, 1, 0] } },
          requestedAmount: { $sum: { $cond: [{ $eq: ["$status", "REQUESTED"] }, "$amount", 0] } },
          requestedCount: { $sum: { $cond: [{ $eq: ["$status", "REQUESTED"] }, 1, 0] } },
        },
      },
    ]),

    // 7. Organiser Venue Payouts (minor units)
    VenuePayout.aggregate([
      ...(hasDateFilter ? [{ $match: createdMatch }] : []),
      {
        $group: {
          _id: { $ifNull: ["$currency", "NGN"] },
          settledMinor: { $sum: { $cond: [{ $eq: ["$status", "SUCCESS"] }, "$amountMinor", 0] } },
          settledCount: { $sum: { $cond: [{ $eq: ["$status", "SUCCESS"] }, 1, 0] } },
          unpaidMinor: {
            $sum: {
              $cond: [
                { $not: [{ $in: ["$status", ["SUCCESS", "CANCELLED"]] }] },
                "$amountMinor",
                0,
              ],
            },
          },
          unpaidCount: {
            $sum: {
              $cond: [{ $not: [{ $in: ["$status", ["SUCCESS", "CANCELLED"]] }] }, 1, 0],
            },
          },
        },
      },
    ]),

    // 7b. Organiser Event Escrow Payouts (minor units)
    EventPayout.aggregate([
      ...(hasDateFilter ? [{ $match: createdMatch }] : []),
      {
        $group: {
          _id: { $ifNull: ["$currency", "NGN"] },
          settledMinor: { $sum: { $cond: [{ $eq: ["$status", "SUCCESS"] }, "$amountMinor", 0] } },
          settledCount: { $sum: { $cond: [{ $eq: ["$status", "SUCCESS"] }, 1, 0] } },
          unpaidMinor: {
            $sum: {
              $cond: [
                { $not: [{ $in: ["$status", ["SUCCESS", "CANCELLED"]] }] },
                "$amountMinor",
                0,
              ],
            },
          },
          unpaidCount: {
            $sum: {
              $cond: [{ $not: [{ $in: ["$status", ["SUCCESS", "CANCELLED"]] }] }, 1, 0],
            },
          },
          frozenMinor: { $sum: { $cond: [{ $eq: ["$status", "FROZEN"] }, "$amountMinor", 0] } },
          frozenCount: { $sum: { $cond: [{ $eq: ["$status", "FROZEN"] }, 1, 0] } },
        },
      },
    ]),

    // 8. Platform-Held Event Refund Liability & Settled (minor units)
    EventBooking.aggregate([
      ...(hasDateFilter ? [{ $match: createdMatch }] : []),
      {
        $match: {
          $or: [{ paymentResolutionRequired: true }, { paymentStatus: "REFUNDED" }],
        },
      },
      {
        $group: {
          _id: { $ifNull: ["$currency", "NGN"] },
          pendingMinor: {
            $sum: {
              $cond: [
                { $eq: ["$paymentResolutionRequired", true] },
                {
                  $cond: [
                    { $gt: [{ $ifNull: ["$refund.amountMinor", 0] }, 0] },
                    "$refund.amountMinor",
                    "$totalAmount",
                  ],
                },
                0,
              ],
            },
          },
          pendingCount: { $sum: { $cond: [{ $eq: ["$paymentResolutionRequired", true] }, 1, 0] } },
          settledMinor: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$paymentStatus", "REFUNDED"] },
                    { $ne: ["$paymentResolutionRequired", true] },
                  ],
                },
                {
                  $cond: [
                    { $gt: [{ $ifNull: ["$refund.amountMinor", 0] }, 0] },
                    "$refund.amountMinor",
                    "$totalAmount",
                  ],
                },
                0,
              ],
            },
          },
          settledCount: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$paymentStatus", "REFUNDED"] },
                    { $ne: ["$paymentResolutionRequired", true] },
                  ],
                },
                1,
                0,
              ],
            },
          },
        },
      },
    ]),

    // 8a. Active ESCROW EventBookings not yet rolled into an EventPayout doc (minor units)
    EventBooking.aggregate([
      {
        $match: {
          ...createdMatch,
          settlementModel: "ESCROW",
          paymentStatus: "COMPLETED",
          status: "ACTIVE",
          paymentResolutionRequired: { $ne: true },
          $or: [
            { "refund.state": null },
            { "refund.state": "" },
            { "refund.state": { $exists: false } },
          ],
          ...(trackedBookingIds.length ? { _id: { $nin: trackedBookingIds } } : {}),
        },
      },
      {
        $group: {
          _id: { $ifNull: ["$currency", "NGN"] },
          count: { $sum: 1 },
          amountMinor: {
            $sum: {
              $ifNull: [
                "$organiserPayoutAmount",
                {
                  $cond: [
                    { $ne: [{ $ifNull: ["$subtotalAmount", null] }, null] },
                    {
                      $max: [
                        0,
                        {
                          $subtract: [
                            "$subtotalAmount",
                            { $ifNull: ["$organiserFeeAmount", 0] },
                          ],
                        },
                      ],
                    },
                    {
                      $max: [
                        0,
                        {
                          $subtract: [
                            { $ifNull: ["$totalAmount", 0] },
                            {
                              $add: [
                                { $ifNull: ["$platformFeeAmount", 0] },
                                { $ifNull: ["$buyerGatewayFeeAmount", 0] },
                              ],
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        },
      },
    ]),

    // 8b. Transferred Escrow Ticket Refunds (holder bank details, minor units)
    UserEventTicket.aggregate([
      ...(hasDateFilter ? [{ $match: createdMatch }] : []),
      { $match: { "escrowRefund.required": true } },
      {
        $group: {
          _id: { $ifNull: ["$escrowRefund.currency", "NGN"] },
          pendingMinor: {
            $sum: {
              $cond: [
                { $ne: ["$escrowRefund.status", "SETTLED"] },
                { $ifNull: ["$escrowRefund.amountMinor", 0] },
                0,
              ],
            },
          },
          pendingCount: {
            $sum: { $cond: [{ $ne: ["$escrowRefund.status", "SETTLED"] }, 1, 0] },
          },
          settledMinor: {
            $sum: {
              $cond: [
                { $eq: ["$escrowRefund.status", "SETTLED"] },
                { $ifNull: ["$escrowRefund.amountMinor", 0] },
                0,
              ],
            },
          },
          settledCount: {
            $sum: { $cond: [{ $eq: ["$escrowRefund.status", "SETTLED"] }, 1, 0] },
          },
        },
      },
    ]),

    // 9. Platform-Held Venue Refund Liability & Settled
    EventCenterBooking.aggregate([
      ...(hasDateFilter ? [{ $match: createdMatch }] : []),
      {
        $match: {
          $or: [
            { paymentResolutionRequired: true },
            { paymentStatus: { $in: ["REFUNDED", "FAILED_REFUND"] } },
            { "refund.state": { $in: ["QUEUED", "PENDING", "NEEDS_ATTENTION", "PROCESSED"] } },
          ],
        },
      },
      {
        $group: {
          _id: { $ifNull: ["$totalPrice.currency", "NGN"] },
          pendingMajor: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $ne: ["$paymentStatus", "REFUNDED"] },
                    { $ne: ["$refund.state", "PROCESSED"] },
                  ],
                },
                {
                  $cond: [
                    { $gt: [{ $ifNull: ["$refund.amountMinor", 0] }, 0] },
                    { $divide: ["$refund.amountMinor", 100] },
                    { $ifNull: ["$totalPrice.amount", 0] },
                  ],
                },
                0,
              ],
            },
          },
          pendingCount: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $ne: ["$paymentStatus", "REFUNDED"] },
                    { $ne: ["$refund.state", "PROCESSED"] },
                  ],
                },
                1,
                0,
              ],
            },
          },
          settledMajor: {
            $sum: {
              $cond: [
                {
                  $or: [
                    { $eq: ["$paymentStatus", "REFUNDED"] },
                    { $eq: ["$refund.state", "PROCESSED"] },
                  ],
                },
                {
                  $cond: [
                    { $gt: [{ $ifNull: ["$refund.amountMinor", 0] }, 0] },
                    { $divide: ["$refund.amountMinor", 100] },
                    { $ifNull: ["$totalPrice.amount", 0] },
                  ],
                },
                0,
              ],
            },
          },
          settledCount: {
            $sum: {
              $cond: [
                {
                  $or: [
                    { $eq: ["$paymentStatus", "REFUNDED"] },
                    { $eq: ["$refund.state", "PROCESSED"] },
                  ],
                },
                1,
                0,
              ],
            },
          },
        },
      },
    ]),

    // 10. Reschedule Checkout Refund Liability & Settled
    VenueRescheduleCheckout.aggregate([
      ...(hasDateFilter ? [{ $match: createdMatch }] : []),
      {
        $match: {
          $or: [
            { paymentResolutionRequired: true },
            { paymentStatus: { $in: ["REFUNDED", "FAILED_REFUND"] } },
            { "refund.state": { $in: ["QUEUED", "PENDING", "NEEDS_ATTENTION", "PROCESSED"] } },
          ],
        },
      },
      {
        $group: {
          _id: { $ifNull: ["$totalPrice.currency", "NGN"] },
          pendingMajor: {
            $sum: {
              $cond: [
                { $ne: ["$paymentStatus", "REFUNDED"] },
                { $ifNull: ["$totalPrice.amount", 0] },
                0,
              ],
            },
          },
          pendingCount: { $sum: { $cond: [{ $ne: ["$paymentStatus", "REFUNDED"] }, 1, 0] } },
          settledMajor: {
            $sum: {
              $cond: [
                { $eq: ["$paymentStatus", "REFUNDED"] },
                { $ifNull: ["$totalPrice.amount", 0] },
                0,
              ],
            },
          },
          settledCount: { $sum: { $cond: [{ $eq: ["$paymentStatus", "REFUNDED"] }, 1, 0] } },
        },
      },
    ]),

    // 11. Direct Organiser Event Refunds (minor units)
    EventRefund.aggregate([
      ...(hasDateFilter ? [{ $match: createdMatch }] : []),
      {
        $group: {
          _id: { $ifNull: ["$currency", "NGN"] },
          confirmedMinor: {
            $sum: { $cond: [{ $eq: ["$status", "CONFIRMED_BY_BUYER"] }, "$amountMinor", 0] },
          },
          confirmedCount: { $sum: { $cond: [{ $eq: ["$status", "CONFIRMED_BY_BUYER"] }, 1, 0] } },
          openMinor: {
            $sum: {
              $cond: [
                { $not: [{ $in: ["$status", ["CONFIRMED_BY_BUYER", "CANCELLED"]] }] },
                "$amountMinor",
                0,
              ],
            },
          },
          openCount: {
            $sum: {
              $cond: [{ $not: [{ $in: ["$status", ["CONFIRMED_BY_BUYER", "CANCELLED"]] }] }, 1, 0],
            },
          },
        },
      },
    ]),

    // 12. Direct Organiser Venue Refunds (minor units)
    EventCenterRefund.aggregate([
      ...(hasDateFilter ? [{ $match: createdMatch }] : []),
      {
        $group: {
          _id: { $ifNull: ["$currency", "NGN"] },
          confirmedMinor: {
            $sum: { $cond: [{ $eq: ["$status", "CONFIRMED_BY_BUYER"] }, "$amountMinor", 0] },
          },
          confirmedCount: { $sum: { $cond: [{ $eq: ["$status", "CONFIRMED_BY_BUYER"] }, 1, 0] } },
          openMinor: {
            $sum: {
              $cond: [
                { $not: [{ $in: ["$status", ["CONFIRMED_BY_BUYER", "CANCELLED"]] }] },
                "$amountMinor",
                0,
              ],
            },
          },
          openCount: {
            $sum: {
              $cond: [{ $not: [{ $in: ["$status", ["CONFIRMED_BY_BUYER", "CANCELLED"]] }] }, 1, 0],
            },
          },
        },
      },
    ]),
  ]);

  const byCurrency = new Map();
  ensureCurrencyRow(byCurrency, "NGN");

  for (const r of eventEarnedAgg) {
    const row = ensureCurrencyRow(byCurrency, r._id);
    row.eventGmv = round2(r.grossMinor / 100);
    row.eventOrdersCount = r.count || 0;
    row.eventPlatformFeeEarned = round2(r.platformFeeMinor / 100);
    row.eventGatewayFees = round2(row.eventGatewayFees + (r.gatewayFeeMinor || 0) / 100);
    row.buyerPaidGatewayFees = round2(row.buyerPaidGatewayFees + (r.buyerGatewayFeeMinor || 0) / 100);
    row.missingGatewayFeeCount += r.missingGatewayFeeCount || 0;
    row.eventOrganiserShare = round2(r.organiserShareMinor / 100);
  }
  for (const r of eventRetainedFeeAgg) {
    const row = ensureCurrencyRow(byCurrency, r._id);
    row.eventRetainedFeesOnCancelled = round2((r.retainedFeeMinor || 0) / 100);
    row.eventRetainedFeesOnCancelledCount = r.count || 0;
    row.eventGatewayFees = round2(row.eventGatewayFees + (r.gatewayFeeMinor || 0) / 100);
    row.buyerPaidGatewayFees = round2(row.buyerPaidGatewayFees + (r.buyerGatewayFeeMinor || 0) / 100);
    row.missingGatewayFeeCount += r.missingGatewayFeeCount || 0;
  }
  for (const r of venueEarnedAgg) {
    const row = ensureCurrencyRow(byCurrency, r._id);
    row.venueGmv = round2(r.grossMajor);
    row.venueBookingsCount = r.count || 0;
    row.venuePlatformFeeEarned = round2(r.platformFeeMajor);
    row.venueGatewayFees = round2((r.gatewayFeeMinor || 0) / 100);
    row.buyerPaidGatewayFees = round2(row.buyerPaidGatewayFees + (r.buyerGatewayFeeMajor || 0));
    row.missingGatewayFeeCount += r.missingGatewayFeeCount || 0;
    row.venueOrganiserShare = round2(r.organiserShareMajor);
  }
  for (const r of rescheduleEarnedAgg) {
    const row = ensureCurrencyRow(byCurrency, r._id);
    row.rescheduleUpgradeGmv = round2(r.grossMajor);
    row.rescheduleUpgradesCount = r.count || 0;
    row.reschedulePlatformFeeEarned = round2(r.platformFeeMajor);
  }
  for (const r of venueEscrowAgg) {
    const row = ensureCurrencyRow(byCurrency, r._id);
    row.escrowPendingReviewAmount = round2(r.escrowMajor);
    row.escrowPendingReviewCount = r.count || 0;
  }
  for (const r of referralEarningAgg) {
    const row = ensureCurrencyRow(byCurrency, r._id);
    row.referralCommissionAccrued = round2(r.accrued);
    row.referralCommissionPending = round2(r.pending);
  }
  for (const r of referralPayoutAgg) {
    const row = ensureCurrencyRow(byCurrency, r._id);
    row.referralPayoutsSettled = round2(r.paidAmount);
    row.referralPayoutsCount = r.paidCount || 0;
    row.referralPendingRequestsAmount = round2(r.requestedAmount);
    row.referralPendingRequestsCount = r.requestedCount || 0;
  }
  for (const r of venuePayoutAgg) {
    const row = ensureCurrencyRow(byCurrency, r._id);
    row.venuePayoutsSettled = round2(r.settledMinor / 100);
    row.venuePayoutsSettledCount = r.settledCount || 0;
    row.venuePayoutsUnpaidLiability = round2(r.unpaidMinor / 100);
    row.venuePayoutsUnpaidCount = r.unpaidCount || 0;
  }
  for (const r of eventPayoutAgg) {
    const row = ensureCurrencyRow(byCurrency, r._id);
    row.eventPayoutsSettled = round2(r.settledMinor / 100);
    row.eventPayoutsSettledCount = r.settledCount || 0;
    row.eventPayoutsUnpaidLiability = round2(r.unpaidMinor / 100);
    row.eventPayoutsUnpaidCount = r.unpaidCount || 0;
    row.eventPayoutsFrozenAmount = round2(r.frozenMinor / 100);
    row.eventPayoutsFrozenCount = r.frozenCount || 0;
  }
  for (const r of eventRefundLiabAgg) {
    const row = ensureCurrencyRow(byCurrency, r._id);
    row.platformManualRefundsPending = round2(row.platformManualRefundsPending + r.pendingMinor / 100);
    row.platformManualRefundsPendingCount += r.pendingCount || 0;
    row.platformManualRefundsSettled = round2(row.platformManualRefundsSettled + r.settledMinor / 100);
    row.platformManualRefundsSettledCount += r.settledCount || 0;
  }
  for (const r of eventEscrowUnsyncedAgg) {
    const row = ensureCurrencyRow(byCurrency, r._id);
    const unsyncedAmount = round2((r.amountMinor || 0) / 100);
    const unsyncedCount = r.count || 0;
    row.eventEscrowUnsyncedAmount = round2(row.eventEscrowUnsyncedAmount + unsyncedAmount);
    row.eventEscrowUnsyncedCount += unsyncedCount;
    row.eventPayoutsUnpaidLiability = round2(row.eventPayoutsUnpaidLiability + unsyncedAmount);
    row.eventPayoutsUnpaidCount += unsyncedCount;
  }
  for (const r of transferredEscrowTicketRefundAgg) {
    const row = ensureCurrencyRow(byCurrency, r._id);
    row.platformManualRefundsPending = round2(row.platformManualRefundsPending + r.pendingMinor / 100);
    row.platformManualRefundsPendingCount += r.pendingCount || 0;
    row.platformManualRefundsSettled = round2(row.platformManualRefundsSettled + r.settledMinor / 100);
    row.platformManualRefundsSettledCount += r.settledCount || 0;
  }
  for (const r of venueRefundLiabAgg) {
    const row = ensureCurrencyRow(byCurrency, r._id);
    row.platformManualRefundsPending = round2(row.platformManualRefundsPending + r.pendingMajor);
    row.platformManualRefundsPendingCount += r.pendingCount || 0;
    row.platformManualRefundsSettled = round2(row.platformManualRefundsSettled + r.settledMajor);
    row.platformManualRefundsSettledCount += r.settledCount || 0;
  }
  for (const r of rescheduleRefundLiabAgg) {
    const row = ensureCurrencyRow(byCurrency, r._id);
    row.platformManualRefundsPending = round2(row.platformManualRefundsPending + r.pendingMajor);
    row.platformManualRefundsPendingCount += r.pendingCount || 0;
    row.platformManualRefundsSettled = round2(row.platformManualRefundsSettled + r.settledMajor);
    row.platformManualRefundsSettledCount += r.settledCount || 0;
  }
  for (const r of directEventRefundAgg) {
    const row = ensureCurrencyRow(byCurrency, r._id);
    row.directOrganiserRefundsConfirmed = round2(row.directOrganiserRefundsConfirmed + r.confirmedMinor / 100);
    row.directOrganiserRefundsConfirmedCount += r.confirmedCount || 0;
    row.directOrganiserRefundsOpen = round2(row.directOrganiserRefundsOpen + r.openMinor / 100);
    row.directOrganiserRefundsOpenCount += r.openCount || 0;
  }
  for (const r of directVenueRefundAgg) {
    const row = ensureCurrencyRow(byCurrency, r._id);
    row.directOrganiserRefundsConfirmed = round2(row.directOrganiserRefundsConfirmed + r.confirmedMinor / 100);
    row.directOrganiserRefundsConfirmedCount += r.confirmedCount || 0;
    row.directOrganiserRefundsOpen = round2(row.directOrganiserRefundsOpen + r.openMinor / 100);
    row.directOrganiserRefundsOpenCount += r.openCount || 0;
  }

  const currencies = [...byCurrency.values()]
    .map((row) => {
      const totalGmv = round2(row.eventGmv + row.venueGmv + row.rescheduleUpgradeGmv);
      const totalOrganiserShare = round2(row.eventOrganiserShare + row.venueOrganiserShare);
      const grossPlatformRevenue = round2(
        row.eventPlatformFeeEarned +
          row.eventRetainedFeesOnCancelled +
          row.venuePlatformFeeEarned +
          row.reschedulePlatformFeeEarned,
      );
      const totalGatewayFees = round2(row.eventGatewayFees + row.venueGatewayFees);
      const buyerPaidGatewayFees = round2(row.buyerPaidGatewayFees || 0);
      const platformAbsorbedGatewayFees = Math.max(
        0,
        round2(totalGatewayFees - buyerPaidGatewayFees),
      );
      const referralUnpaidLiability = Math.max(
        0,
        round2(row.referralCommissionAccrued - row.referralPayoutsSettled),
      );
      const netManagementRevenueBeforeGatewayFees = round2(
        grossPlatformRevenue - row.referralCommissionAccrued,
      );
      const netManagementRevenue = round2(
        grossPlatformRevenue +
          buyerPaidGatewayFees -
          totalGatewayFees -
          row.referralCommissionAccrued,
      );
      const totalManagementPayablesOutstanding = round2(
        row.venuePayoutsUnpaidLiability +
          row.eventPayoutsUnpaidLiability +
          referralUnpaidLiability +
          row.platformManualRefundsPending,
      );
      return {
        ...row,
        totalGmv,
        totalOrganiserShare,
        grossPlatformRevenue,
        totalGatewayFees,
        buyerPaidGatewayFees,
        platformAbsorbedGatewayFees,
        referralUnpaidLiability,
        netManagementRevenueBeforeGatewayFees,
        netManagementRevenue,
        totalManagementPayablesOutstanding,
      };
    })
    .sort((a, b) => a.currency.localeCompare(b.currency));

  return {
    generatedAt: new Date().toISOString(),
    settlementMode:
      process.env.ENABLE_AUTO_PROVIDER_SETTLEMENTS === "true" ? "AUTOMATIC_WITH_MANUAL_FALLBACK" : "MANUAL_RECEIPT_LEDGER",
    currencies,
  };
}

function formatAccountingSummaryCsv(summary) {
  const headers = [
    "Currency",
    "Total GMV",
    "Event Ticket GMV",
    "Venue Booking GMV",
    "Reschedule Upgrade GMV",
    "Organiser Share Total",
    "Management Gross Platform Fees",
    "Event Platform Fees",
    "Retained Event Platform Fees (Cancelled/Refunded)",
    "Venue Platform Fees",
    "Reschedule Platform Fees",
    "Gateway Processing Fees",
    "Buyer-Paid Gateway Fees",
    "Platform-Absorbed Gateway Fees",
    "Referral Commissions Accrued (Expense)",
    "Net Management Platform Revenue",
    "Referral Payouts Settled",
    "Referral Unpaid Liability",
    "Referral Pending Requests",
    "Venue Payouts Settled",
    "Venue Payouts Unpaid Liability",
    "Event Payouts Settled",
    "Event Payouts Unpaid Liability",
    "Event Payouts Frozen",
    "Platform Manual Refunds Pending",
    "Platform Manual Refunds Settled",
    "Escrow Pending Review (Unearned)",
    "Direct Organiser Refunds Open",
    "Direct Organiser Refunds Confirmed",
    "Total Management Payables Outstanding",
  ];
  const escapeCsv = (val) => {
    const s = String(val ?? "");
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [headers.map(escapeCsv).join(",")];
  for (const r of summary.currencies) {
    lines.push(
      [
        r.currency,
        r.totalGmv.toFixed(2),
        r.eventGmv.toFixed(2),
        r.venueGmv.toFixed(2),
        r.rescheduleUpgradeGmv.toFixed(2),
        r.totalOrganiserShare.toFixed(2),
        r.grossPlatformRevenue.toFixed(2),
        r.eventPlatformFeeEarned.toFixed(2),
        r.eventRetainedFeesOnCancelled.toFixed(2),
        r.venuePlatformFeeEarned.toFixed(2),
        r.reschedulePlatformFeeEarned.toFixed(2),
        r.totalGatewayFees.toFixed(2),
        (r.buyerPaidGatewayFees || 0).toFixed(2),
        (r.platformAbsorbedGatewayFees || 0).toFixed(2),
        r.referralCommissionAccrued.toFixed(2),
        r.netManagementRevenue.toFixed(2),
        r.referralPayoutsSettled.toFixed(2),
        r.referralUnpaidLiability.toFixed(2),
        r.referralPendingRequestsAmount.toFixed(2),
        r.venuePayoutsSettled.toFixed(2),
        r.venuePayoutsUnpaidLiability.toFixed(2),
        r.eventPayoutsSettled.toFixed(2),
        r.eventPayoutsUnpaidLiability.toFixed(2),
        r.eventPayoutsFrozenAmount.toFixed(2),
        r.platformManualRefundsPending.toFixed(2),
        r.platformManualRefundsSettled.toFixed(2),
        r.escrowPendingReviewAmount.toFixed(2),
        r.directOrganiserRefundsOpen.toFixed(2),
        r.directOrganiserRefundsConfirmed.toFixed(2),
        r.totalManagementPayablesOutstanding.toFixed(2),
      ]
        .map(escapeCsv)
        .join(","),
    );
  }
  return lines.join("\n");
}

async function syncMissingGatewayFees({
  limit = 50,
  gateway = getPaymentGateway("paystack"),
} = {}) {
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
  const [eventDocs, venueDocs] = await Promise.all([
    EventBooking.find({
      paymentStatus: { $in: ["COMPLETED", "REFUNDED"] },
      totalAmount: { $gt: 0 },
      paymentMethod: { $ne: "FREE" },
      saleChannel: { $nin: ["MANUAL", "COMP"] },
      paymentReference: { $exists: true, $nin: [null, ""] },
      $or: [
        { gatewayFeeMinor: null },
        { paymentChannel: { $in: [null, ""] } },
      ],
    })
      .select("_id paymentReference gatewayFeeMinor paymentChannel")
      .limit(safeLimit)
      .lean(),
    EventCenterBooking.find({
      paymentStatus: { $in: ["COMPLETED", "REFUNDED"] },
      paymentReference: { $exists: true, $nin: [null, ""] },
      $or: [
        { gatewayFeeMinor: null },
        { paymentChannel: { $in: [null, ""] } },
      ],
    })
      .select("_id paymentReference gatewayFeeMinor paymentChannel")
      .limit(safeLimit)
      .lean(),
  ]);

  let checked = 0;
  let updated = 0;
  let failed = 0;

  const syncBatch = async (docs, Model) => {
    for (const doc of docs) {
      checked += 1;
      try {
        const tx = await gateway.verifyPayment(doc.paymentReference);
        const setFields = {};
        if (doc.gatewayFeeMinor == null && tx?.fees != null && Number.isFinite(Number(tx.fees))) {
          setFields.gatewayFeeMinor = Math.max(0, Math.round(Number(tx.fees)));
        }
        if (!doc.paymentChannel && typeof tx?.channel === "string" && tx.channel.trim()) {
          setFields.paymentChannel = tx.channel.trim().toLowerCase();
        }
        if (Object.keys(setFields).length > 0) {
          await Model.updateOne({ _id: doc._id }, { $set: setFields });
          updated += 1;
        }
      } catch (err) {
        failed += 1;
        console.error("[SYNC GATEWAY FEES]", doc.paymentReference, err?.message || err);
      }
    }
  };

  await syncBatch(eventDocs, EventBooking);
  await syncBatch(venueDocs, EventCenterBooking);

  return { checked, updated, failed };
}

module.exports = {
  computeManagementAccountingSummary,
  formatAccountingSummaryCsv,
  syncMissingGatewayFees,
};
