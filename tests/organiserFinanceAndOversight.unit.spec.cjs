const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const {
  buildUnifiedLedgerEntries,
  summarizeLedgerEntries,
  buildAnnualTaxSummary,
} = require("../services/financeLedger.service");
const {
  venueMoney,
  venueMoneyBreakdown,
  venuePeriodMoney,
} = require("../services/venueMoney.service");
const { venueFinanceSummary } = require("../services/venueFinanceSummary.service");
const { summarizeMetrics } = require("../services/management/paymentLedger.service");

const VenuePayout = require("../models/client/venuePayout.schema");
const EventRefund = require("../models/client/eventRefund.schema");
const EventCenterRefund = require("../models/client/eventCenterRefund.schema");
const venuePayoutsController = require("../controllers/management/venuePayouts.controller");

test("cancelled event with direct refund produces zero net earnings and zero taxable P&L (no phantom loss)", () => {
  const eventMap = new Map([["ev-cancel", "Cancelled Gala"]]);
  const eventBookings = [
    {
      _id: "eb-cancelled-1",
      eventId: "ev-cancel",
      saleChannel: "ONLINE",
      paymentStatus: "COMPLETED",
      status: "CANCELLED",
      currency: "NGN",
      subtotalAmount: 1000000, // ₦10,000
      platformFeeAmount: 50000, // ₦500
      organiserPayoutAmount: 950000, // ₦9,500 settled to organiser before cancellation
      createdAt: new Date("2026-06-01T10:00:00Z"),
    },
    {
      _id: "eb-comp-1",
      eventId: "ev-cancel",
      saleChannel: "COMP",
      paymentStatus: "COMPLETED",
      status: "ACTIVE",
      currency: "NGN",
      subtotalAmount: 500000, // Even if tier price was attached, COMP must be 0 cash
      totalAmount: 0,
      createdAt: new Date("2026-06-01T12:00:00Z"),
    },
  ];
  const eventRefunds = [
    {
      _id: "er-1",
      eventId: { _id: "ev-cancel", title: "Cancelled Gala" },
      bookingId: "eb-cancelled-1",
      amountMinor: 950000, // ₦9,500 refunded by organiser
      currency: "NGN",
      status: "CONFIRMED_BY_BUYER",
      markedPaidAt: new Date("2026-06-05T10:00:00Z"),
      confirmedAt: new Date("2026-06-06T10:00:00Z"),
    },
  ];

  const entries = buildUnifiedLedgerEntries({
    eventBookings,
    eventRefunds,
    eventMap,
  });

  const summary = summarizeLedgerEntries(entries);
  assert.equal(summary.totalIn, 9500);
  assert.equal(summary.totalRefunds, 9500);
  assert.equal(summary.net, 0);

  const [tax2026] = buildAnnualTaxSummary({
    entries,
    payouts: [],
    currentYear: 2026,
  });
  assert.equal(tax2026.ticketNetRevenue, 9500);
  assert.equal(tax2026.refundsSent, 9500);
  assert.equal(tax2026.netTaxableIncome, 0);
  // COMP ticket excluded from taxable cash count (only 1 sale + 1 refund = 2)
  assert.equal(tax2026.transactionCount, 2);
});

test("venueMoney and venueMoneyBreakdown exclude conflicted and PENDING_REVIEW escrow bookings from earned revenue", () => {
  const bookings = [
    // 1. Approved & earned instant booking: ₦200,000 gross, ₦20,000 fee -> ₦180,000 net
    {
      _id: "vb-earned",
      bookingMode: "INSTANT",
      status: "CONFIRMED",
      paymentStatus: "COMPLETED",
      totalPrice: { amount: 200000, currency: "NGN" },
      platformFeeAmount: 20000,
      organiserPayoutAmount: 180000,
      createdAt: new Date("2026-07-10T10:00:00Z"),
    },
    // 2. Unapproved review booking sitting in platform escrow: must NOT inflate earned revenue
    {
      _id: "vb-escrow",
      bookingMode: "REVIEW",
      status: "PENDING_REVIEW",
      paymentStatus: "COMPLETED",
      totalPrice: { amount: 300000, currency: "NGN" },
      platformFeeAmount: 30000,
      organiserPayoutAmount: 270000,
      createdAt: new Date("2026-07-11T10:00:00Z"),
    },
    // 3. Conflicted late payment awaiting manual management refund: must NOT inflate earned revenue
    {
      _id: "vb-conflict",
      bookingMode: "INSTANT",
      status: "CANCELLED",
      paymentStatus: "COMPLETED",
      paymentResolutionRequired: true,
      totalPrice: { amount: 150000, currency: "NGN" },
      platformFeeAmount: 15000,
      organiserPayoutAmount: 135000,
      createdAt: new Date("2026-07-12T10:00:00Z"),
    },
  ];

  const [moneyRow] = venueMoney(bookings);
  assert.equal(moneyRow.grossCollections, 200000);
  assert.equal(moneyRow.fees, 20000);
  assert.equal(moneyRow.netReceipts, 180000);

  const [breakdownRow] = venueMoneyBreakdown(bookings);
  assert.equal(breakdownRow.instantBookingsReceived, 180000);
  assert.equal(breakdownRow.reviewBookingsReceived, 0);
  assert.equal(breakdownRow.pendingReviewEscrow, 270000);
  assert.equal(breakdownRow.netOrganiserEarnings, 180000);

  const [july] = venuePeriodMoney(
    bookings,
    [],
    [],
    [],
    new Date("2026-07-01T00:00:00Z"),
    new Date("2026-07-31T23:59:59Z"),
  );
  assert.equal(july.netReceipts, 180000);
});

test("venuePeriodMoney ignores provider-refunded escrow bookings while keeping direct refunds", () => {
  const friday = new Date("2026-11-20T12:00:00Z");
  const monday = new Date("2026-11-23T12:00:00Z");
  const tuesday = new Date("2026-11-24T12:00:00Z");

  const bookings = [
    // Review escrow booking paid Friday and auto-refunded by Paystack on Monday -> never paid to host
    {
      _id: "vb-escrow-refunded",
      bookingMode: "REVIEW",
      status: "CANCELLED",
      paymentStatus: "REFUNDED",
      totalPrice: { amount: 17000, currency: "NGN" },
      platformFeeAmount: 1700,
      organiserPayoutAmount: 15300,
      refund: { state: "PROCESSED", amountMinor: 1700000 },
      cancellation: { at: monday },
      createdAt: friday,
    },
    // Review escrow booking with queued Paystack refund -> also excluded from period totals
    {
      _id: "vb-escrow-queued",
      bookingMode: "REVIEW",
      status: "CANCELLED",
      paymentStatus: "COMPLETED",
      totalPrice: { amount: 16000, currency: "NGN" },
      platformFeeAmount: 1600,
      organiserPayoutAmount: 14400,
      refund: { state: "QUEUED", amountMinor: 1600000 },
      cancellation: { at: tuesday },
      createdAt: friday,
    },
  ];

  const directRefunds = [
    {
      amountMinor: 1600000, // ₦16,000 direct refund marked paid by host on Tuesday
      currency: "NGN",
      status: "MARKED_PAID",
      markedPaidAt: tuesday,
    },
  ];

  const friPeriod = venuePeriodMoney(
    bookings,
    directRefunds,
    [],
    [],
    new Date("2026-11-20T00:00:00Z"),
    new Date("2026-11-20T23:59:59Z"),
  );
  assert.equal(friPeriod[0]?.grossCollections ?? 0, 0);
  assert.equal(friPeriod[0]?.refundsSent ?? 0, 0);
  assert.equal(friPeriod[0]?.netReceipts ?? 0, 0);

  const monPeriod = venuePeriodMoney(
    bookings,
    directRefunds,
    [],
    [],
    new Date("2026-11-23T00:00:00Z"),
    new Date("2026-11-23T23:59:59Z"),
  );
  assert.equal(monPeriod[0]?.grossCollections ?? 0, 0);
  assert.equal(monPeriod[0]?.refundsSent ?? 0, 0);
  assert.equal(monPeriod[0]?.netReceipts ?? 0, 0);

  const [tuePeriod] = venuePeriodMoney(
    bookings,
    directRefunds,
    [],
    [],
    new Date("2026-11-24T00:00:00Z"),
    new Date("2026-11-24T23:59:59Z"),
  );
  assert.equal(tuePeriod.refundsSent, 16000);
  assert.equal(tuePeriod.netReceipts, -16000);
});

test("venueFinanceSummary ignores CANCELLED payouts and groups PREPARING into pendingPayouts", () => {
  const [ngn] = venueFinanceSummary(
    [
      { currency: "NGN", status: "SUCCESS", amountMinor: 10000000 }, // 100,000
      { currency: "NGN", status: "PREPARING", amountMinor: 2500000 }, // 25,000
      { currency: "NGN", status: "READY", amountMinor: 5000000 }, // 50,000
      { currency: "NGN", status: "CANCELLED", amountMinor: 9900000 }, // ignored!
      { currency: "NGN", status: "FAILED", amountMinor: 1000000 }, // 10,000 attention
    ],
    [],
  );
  assert.equal(ngn.confirmedPayouts, 100000);
  assert.equal(ngn.pendingPayouts, 75000);
  assert.equal(ngn.payoutAttention, 10000);
});

test("paymentLedger summarizeMetrics exposes platformFeesEarned, organiserNetEarned, and escrowPendingVolume", () => {
  const metrics = summarizeMetrics([
    {
      _id: "NGN",
      total: 5,
      completed: 4,
      earnedCompleted: 3,
      pending: 1,
      failed: 0,
      refunded: 0,
      failedRefunds: 0,
      grossProcessed: 500000,
      platformFeesEarned: 50000,
      organiserNetEarned: 450000,
      escrowPendingVolume: 120000,
      refundedVolume: 0,
    },
  ]);
  assert.equal(metrics.earnedCompleted, 3);
  assert.equal(metrics.grossProcessed, 500000);
  assert.equal(metrics.platformFeesEarned, 50000);
  assert.equal(metrics.organiserNetEarned, 450000);
  assert.equal(metrics.escrowPendingVolume, 120000);
});

test("updateVenuePayout MARK_SETTLED blocks settlement with 409 when organiser owes unpaid refunds unless acknowledged", async (t) => {
  const payoutId = new mongoose.Types.ObjectId();
  const organiserId = new mongoose.Types.ObjectId();

  const origPayoutFindById = VenuePayout.findById;
  const origEvRefundFind = EventRefund.find;
  const origVenueRefundFind = EventCenterRefund.find;

  t.after(() => {
    VenuePayout.findById = origPayoutFindById;
    EventRefund.find = origEvRefundFind;
    EventCenterRefund.find = origVenueRefundFind;
  });

  VenuePayout.findById = () => ({
    select: async () => ({
      _id: payoutId,
      organiser: organiserId,
      status: "READY",
      amountMinor: 5000000,
      currency: "NGN",
      receipt: { publicId: "existing-receipt", format: "png", uploadedAt: new Date() },
    }),
  });
  EventRefund.find = () => ({
    select: () => ({
      populate: () => ({
        limit: () => ({
          lean: async () => [
            {
              _id: new mongoose.Types.ObjectId(),
              eventId: { title: "Cancelled Show" },
              amountMinor: 2000000,
              currency: "NGN",
              status: "OVERDUE",
              markedPaidAt: null,
            },
          ],
        }),
      }),
    }),
  });
  EventCenterRefund.find = () => ({
    select: () => ({
      populate: () => ({
        limit: () => ({
          lean: async () => [],
        }),
      }),
    }),
  });

  let resStatus = 200;
  let resBody = null;
  const res = {
    status(code) {
      resStatus = code;
      return this;
    },
    json(payload) {
      resBody = payload;
      return this;
    },
  };

  await venuePayoutsController.updateVenuePayout(
    {
      params: { id: String(payoutId) },
      body: {
        action: "MARK_SETTLED",
        settlementReference: "NIP-88412",
      },
      managementStaff: { _id: new mongoose.Types.ObjectId(), roles: ["super_admin"] },
      user: { id: String(new mongoose.Types.ObjectId()), roles: ["super_admin"] },
    },
    res,
  );

  assert.equal(resStatus, 409);
  assert.equal(resBody.code, "ORGANISER_HAS_UNPAID_REFUNDS");
  assert.equal(resBody.data.organiserRefundDebt.totalOwedMajor, 20000);
});
