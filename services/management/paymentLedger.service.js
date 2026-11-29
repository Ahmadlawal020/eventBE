const EventBooking = require("../../models/client/eventBooking.schema");
const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
const VenueRescheduleCheckout = require("../../models/client/venueRescheduleCheckout.schema");
const { formatCsvRow, formatDateForCsv } = require("../csvExport.service");

const countStatus = (status) => ({
  $sum: { $cond: [{ $eq: ["$paymentStatus", status] }, 1, 0] },
});
const sumStatus = (status) => ({
  $sum: { $cond: [{ $eq: ["$paymentStatus", status] }, "$ledgerAmount", 0] },
});

const paymentProjection = (type, isRescheduleCheckout = false) => {
  const isEvent = type === "event";
  const ledgerAmountExpr = isEvent
    ? { $divide: [{ $ifNull: ["$totalAmount", 0] }, 100] }
    : { $ifNull: ["$totalPrice.amount", 0] };

  const platformFeeMajorExpr = isEvent
    ? {
        $divide: [
          {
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
          100,
        ],
      }
    : { $ifNull: ["$platformFeeAmount", 0] };

  const organiserShareMajorExpr = isEvent
    ? {
        $divide: [
          {
            $ifNull: [
              "$organiserPayoutAmount",
              {
                $max: [
                  0,
                  {
                    $subtract: [
                      { $ifNull: ["$subtotalAmount", "$totalAmount"] },
                      { $ifNull: ["$organiserFeeAmount", 0] },
                    ],
                  },
                ],
              },
            ],
          },
          100,
        ],
      }
    : {
        $ifNull: [
          "$organiserPayoutAmount",
          {
            $max: [
              0,
              {
                $subtract: [
                  { $ifNull: ["$totalPrice.amount", 0] },
                  { $ifNull: ["$platformFeeAmount", 0] },
                ],
              },
            ],
          },
        ],
      };

  const isEarnedCompletedExpr = isEvent
    ? {
        $and: [
          { $eq: ["$paymentStatus", "COMPLETED"] },
          { $ne: ["$status", "CANCELLED"] },
          { $ne: ["$paymentResolutionRequired", true] },
          { $ne: ["$saleChannel", "COMP"] },
        ],
      }
    : isRescheduleCheckout
      ? {
          $and: [
            { $eq: ["$paymentStatus", "COMPLETED"] },
            { $eq: ["$status", "COMPLETED"] },
            { $ne: ["$paymentResolutionRequired", true] },
          ],
        }
      : {
          $and: [
            { $eq: ["$paymentStatus", "COMPLETED"] },
            { $not: [{ $in: ["$status", ["CANCELLED", "PENDING_REVIEW"]] }] },
            { $ne: ["$paymentResolutionRequired", true] },
          ],
        };

  const isEscrowPendingExpr =
    !isEvent && !isRescheduleCheckout
      ? {
          $and: [
            { $eq: ["$paymentStatus", "COMPLETED"] },
            { $eq: ["$status", "PENDING_REVIEW"] },
            { $ne: ["$paymentResolutionRequired", true] },
          ],
        }
      : { $literal: false };

  return {
    buyer: 1,
    organiser: 1,
    eventId: 1,
    eventCenter: 1,
    totalAmount: 1,
    subtotalAmount: 1,
    totalPrice: 1,
    subtotalPrice: 1,
    currency: 1,
    status: 1,
    saleChannel: 1,
    bookingMode: 1,
    paymentStatus: 1,
    refund: 1,
    paymentResolutionRequired: 1,
    paymentMethod: 1,
    paymentReference: 1,
    createdAt: 1,
    updatedAt: 1,
    paymentType: { $literal: type },
    isRescheduleCheckout: { $literal: isRescheduleCheckout },
    ledgerAmount: ledgerAmountExpr,
    platformFeeMajor: platformFeeMajorExpr,
    organiserShareMajor: organiserShareMajorExpr,
    isEarnedCompleted: isEarnedCompletedExpr,
    isEscrowPending: isEscrowPendingExpr,
    hasSettlementReceipt: {
      $gt: ["$paymentResolution.receipt.uploadedAt", null],
    },
    ledgerCurrency: {
      $ifNull: [
        isEvent ? "$currency" : "$totalPrice.currency",
        "NGN",
      ],
    },
  };
};

function summarizeMetrics(groups) {
  const metrics = {
    total: 0,
    completed: 0,
    earnedCompleted: 0,
    pending: 0,
    failed: 0,
    refunded: 0,
    failedRefunds: 0,
    currencies: [],
  };
  for (const group of groups) {
    for (const key of [
      "total",
      "completed",
      "earnedCompleted",
      "pending",
      "failed",
      "refunded",
      "failedRefunds",
    ])
      metrics[key] += group[key] || 0;
    metrics.currencies.push({
      currency: group._id,
      grossProcessed: Number((group.grossProcessed || 0).toFixed(2)),
      platformFeesEarned: Number((group.platformFeesEarned || 0).toFixed(2)),
      organiserNetEarned: Number((group.organiserNetEarned || 0).toFixed(2)),
      escrowPendingVolume: Number((group.escrowPendingVolume || 0).toFixed(2)),
      refundedVolume: Number((group.refundedVolume || 0).toFixed(2)),
    });
  }
  // Legacy scalar fields have a value only when addition is meaningful.
  metrics.grossProcessed =
    groups.length > 1 ? null : Number((groups[0]?.grossProcessed || 0).toFixed(2));
  metrics.platformFeesEarned =
    groups.length > 1 ? null : Number((groups[0]?.platformFeesEarned || 0).toFixed(2));
  metrics.organiserNetEarned =
    groups.length > 1 ? null : Number((groups[0]?.organiserNetEarned || 0).toFixed(2));
  metrics.escrowPendingVolume =
    groups.length > 1 ? null : Number((groups[0]?.escrowPendingVolume || 0).toFixed(2));
  metrics.refundedVolume =
    groups.length > 1 ? null : Number((groups[0]?.refundedVolume || 0).toFixed(2));
  return metrics;
}

async function paymentLedger({ query, type, page, limit }) {
  const pipeline = [
    { $match: type === "event-center" ? { _id: { $exists: false } } : query },
    { $project: paymentProjection("event", false) },
  ];
  if (type !== "event")
    pipeline.push(
      {
        $unionWith: {
          coll: EventCenterBooking.collection.name,
          pipeline: [
            { $match: query },
            { $project: paymentProjection("event-center", false) },
          ],
        },
      },
      {
        $unionWith: {
          coll: VenueRescheduleCheckout.collection.name,
          pipeline: [
            { $match: query },
            { $project: paymentProjection("event-center", true) },
          ],
        },
      },
    );
  pipeline.push({
    $facet: {
      payments: [
        { $sort: { createdAt: -1, _id: -1, paymentType: 1 } },
        { $skip: (page - 1) * limit },
        { $limit: limit },
        { $unset: ["isEarnedCompleted", "isEscrowPending"] },
      ],
      metrics: [
        {
          $group: {
            _id: "$ledgerCurrency",
            total: { $sum: 1 },
            completed: countStatus("COMPLETED"),
            earnedCompleted: {
              $sum: { $cond: ["$isEarnedCompleted", 1, 0] },
            },
            pending: countStatus("PENDING"),
            failed: countStatus("FAILED"),
            refunded: countStatus("REFUNDED"),
            failedRefunds: countStatus("FAILED_REFUND"),
            grossProcessed: {
              $sum: { $cond: ["$isEarnedCompleted", "$ledgerAmount", 0] },
            },
            platformFeesEarned: {
              $sum: { $cond: ["$isEarnedCompleted", "$platformFeeMajor", 0] },
            },
            organiserNetEarned: {
              $sum: { $cond: ["$isEarnedCompleted", "$organiserShareMajor", 0] },
            },
            escrowPendingVolume: {
              $sum: { $cond: ["$isEscrowPending", "$ledgerAmount", 0] },
            },
            refundedVolume: sumStatus("REFUNDED"),
          },
        },
        { $sort: { _id: 1 } },
      ],
    },
  });
  const [result = { payments: [], metrics: [] }] =
    await EventBooking.aggregate(pipeline);

  const eventRows = result.payments.filter((item) => item.paymentType === "event");
  const venueBookingRows = result.payments.filter(
    (item) => item.paymentType === "event-center" && !item.isRescheduleCheckout,
  );
  const rescheduleRows = result.payments.filter(
    (item) => item.paymentType === "event-center" && item.isRescheduleCheckout,
  );

  await Promise.all([
    EventBooking.populate(eventRows, [
      { path: "buyer", select: "firstName surname email" },
      {
        path: "eventId",
        select: "title createdBy",
        populate: { path: "createdBy", select: "firstName surname email" },
      },
    ]),
    EventCenterBooking.populate(venueBookingRows, [
      { path: "buyer", select: "firstName surname email" },
      { path: "organiser", select: "firstName surname email" },
      {
        path: "eventCenter",
        select: "venueName createdBy",
        populate: { path: "createdBy", select: "firstName surname email" },
      },
    ]),
    VenueRescheduleCheckout.populate(rescheduleRows, [
      { path: "buyer", select: "firstName surname email" },
      {
        path: "eventCenter",
        select: "venueName createdBy",
        populate: { path: "createdBy", select: "firstName surname email" },
      },
    ]),
  ]);
  for (const r of rescheduleRows) {
    if (!r.organiser && r.eventCenter?.createdBy) {
      r.organiser = r.eventCenter.createdBy;
    }
  }

  const metrics = summarizeMetrics(result.metrics);
  return {
    payments: result.payments,
    metrics,
    pagination: {
      total: metrics.total,
      page,
      pages: Math.ceil(metrics.total / limit),
    },
  };
}

function formatPaymentLedgerCsv(payments = []) {
  const headers = [
    "Date",
    "Type",
    "Listing",
    "Organiser",
    "Customer",
    "Customer Email",
    "Reference",
    "Payment Status",
    "Booking Status",
    "Gross Amount",
    "Platform Fee",
    "Organiser Net Share",
    "Currency",
  ];
  const lines = ["\uFEFF" + formatCsvRow(headers)];
  for (const p of payments) {
    const listingTitle =
      p.eventId?.title || p.eventCenter?.venueName || "Listing";
    const owner =
      p.organiser || p.eventId?.createdBy || p.eventCenter?.createdBy;
    const ownerName = owner
      ? [owner.firstName, owner.surname].filter(Boolean).join(" ") || owner.email || ""
      : "";
    const buyerName = p.buyer
      ? [p.buyer.firstName, p.buyer.surname].filter(Boolean).join(" ") || p.buyer.email || ""
      : "";
    lines.push(
      formatCsvRow([
        formatDateForCsv(p.createdAt),
        p.isRescheduleCheckout
          ? "VENUE_RESCHEDULE"
          : p.paymentType === "event"
            ? "EVENT_TICKET"
            : "VENUE_BOOKING",
        listingTitle,
        ownerName,
        buyerName,
        p.buyer?.email || "",
        p.paymentReference || String(p._id),
        p.paymentStatus || "",
        p.paymentResolutionRequired ? "UNDER_REVIEW" : p.status || "",
        Number(p.ledgerAmount || 0).toFixed(2),
        Number(p.platformFeeMajor || 0).toFixed(2),
        Number(p.organiserShareMajor || 0).toFixed(2),
        p.ledgerCurrency || p.currency || p.totalPrice?.currency || "NGN",
      ]),
    );
  }
  return lines.join("\r\n") + "\r\n";
}

module.exports = { paymentLedger, summarizeMetrics, formatPaymentLedgerCsv };
