process.env.QR_SIGNING_SECRET = "cancellation-fee-batch2-test-secret";
const { test, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const mongoose = require("mongoose");

const { validateVenuePayload } = require("../services/eventCenterSettings.service");
const { mergePolicyUpdate } = require("../services/venuePolicyUpdate.service");
const { adjustedRefund, preview } = require("../services/venueCancellation.service");
const { applyOperation, paymentSummary } = require("../services/bookingOperations.service");
const { manualMoney, venueMoney, venueMoneyBreakdown } = require("../services/venueMoney.service");
const BookingOperations = require("../models/client/bookingOperations.schema");
const VenuePayout = require("../models/client/venuePayout.schema");

afterEach(() => mock.restoreAll());

test("validateVenuePayload and mergePolicyUpdate accept 0..100 integer cancellationFeePercentage and reject invalid values", () => {
  const settings = { general: { venueCreationEnabled: true }, contentLimits: {} };
  const basePolicy = {
    allowGuestCancellation: true,
    noticeHours: 24,
    noticeUnit: "hours",
    refundMinDays: 1,
    refundDays: 7,
    refundInstructions: "",
  };
  assert.deepEqual(
    validateVenuePayload(
      { cancellationPolicy: { ...basePolicy, cancellationFeePercentage: 25 } },
      settings,
      { existing: true, changes: { cancellationPolicy: { ...basePolicy, cancellationFeePercentage: 25 } } },
    ),
    [],
  );
  for (const bad of [-1, 101, 12.5, "25"]) {
    const errs = validateVenuePayload(
      { cancellationPolicy: { ...basePolicy, cancellationFeePercentage: bad } },
      settings,
      { existing: true, changes: { cancellationPolicy: { ...basePolicy, cancellationFeePercentage: bad } } },
    );
    assert.ok(errs.some((e) => /percentage/i.test(e)), `Expected error for ${bad}`);
  }
  const merged = mergePolicyUpdate(
    { updatedAt: "2030-01-01T00:00:00Z", cancellationPolicy: { ...basePolicy, cancellationFeePercentage: 10 } },
    { cancellationFeePercentage: 30 },
    "2030-01-01T00:00:00Z",
  );
  assert.equal(merged.cancellationFeePercentage, 30);
});

test("venueCancellation applies frozen booking cancellationFeePercentage only for guest cancellations", async () => {
  mock.method(BookingOperations, "findById", () => ({
    session() { return this; },
    lean: async () => null,
  }));
  mock.method(VenuePayout, "findOne", () => ({
    lean: async () => ({ status: "SUCCESS" }),
  }));

  const booking = {
    _id: "507f1f77bcf86cd799439011",
    eventCenter: "507f1f77bcf86cd799439012",
    status: "CONFIRMED",
    paymentStatus: "COMPLETED",
    bookingMode: "INSTANT",
    bookingUnit: "day",
    selectedDates: [{ date: "2099-05-10" }],
    subtotalPrice: { amount: 1000, currency: "NGN" },
    totalPrice: { amount: 1100, currency: "NGN" },
    cancellationPolicy: {
      allowGuestCancellation: true,
      noticeHours: 24,
      refundDays: 7,
      cancellationFeePercentage: 25,
    },
  };

  assert.equal(await adjustedRefund(booking, null, { applyCancellationFee: true }), 75000);
  assert.equal(await adjustedRefund(booking, null, { applyCancellationFee: false }), 100000);

  const guestPreview = await preview(booking, true);
  assert.equal(guestPreview.grossRefundMinor, 100000);
  assert.equal(guestPreview.cancellationFeePercentage, 25);
  assert.equal(guestPreview.cancellationFeeMinor, 25000);
  assert.equal(guestPreview.refundMinor, 75000);
  assert.match(guestPreview.terms, /25% cancellation fee/);

  const hostPreview = await preview(booking, false);
  assert.equal(hostPreview.cancellationFeeMinor, 0);
  assert.equal(hostPreview.refundMinor, 100000);
});

test("RETAIN_CANCELLATION_FEE reduces cancelled manual refundDueMinor, caps approvals, and clears venueMoney liability", () => {
  const booking = {
    _id: "manual-1",
    status: "CANCELLED",
    bookingType: "MANUAL",
    bookingUnit: "day",
    paymentStatus: "COMPLETED",
    totalPrice: { amount: 1000, currency: "NGN" },
    selectedDates: [{ date: "2030-05-10" }],
  };
  const record = {
    revision: 0,
    openingPaidMinor: 100000,
    bookingSnapshot: { cancellationPolicy: { cancellationFeePercentage: 40 } },
    payments: [],
    refunds: [],
    handovers: [],
    audit: [],
  };

  const retained = applyOperation(
    booking,
    record,
    { action: "RETAIN_CANCELLATION_FEE", amount: 400, reason: "40% non-refundable cancellation fee" },
    "owner-1",
    new Date("2030-01-01T12:00:00Z"),
  );
  assert.equal(retained.cancellationFeeMinor, 40000);
  const summary = paymentSummary(booking, retained);
  assert.equal(summary.retainedFeeMinor, 40000);
  assert.equal(summary.refundDueMinor, 60000);
  assert.equal(summary.policyCancellationFeePercentage, 40);

  // Approving more than the remaining 600 refundable fails
  assert.throws(
    () => applyOperation(booking, retained, { action: "REFUND_APPROVE", id: "ref-too-high", amount: 601, reason: "Cancel" }, "owner-1"),
    (err) => err?.status === 400,
  );

  // Money aggregation excludes retained fee from liability
  const m = manualMoney(booking, retained);
  assert.equal(m.retainedFeeMinor, 40000);
  const [vm] = venueMoney([], [], [{ ...booking, manualFinance: m }]);
  assert.equal(vm.refundLiability, 600);
  const [vmb] = venueMoneyBreakdown([], [], [{ ...booking, manualFinance: m }], [retained]);
  assert.equal(vmb.cancellationRefundsOwed, 600);
});

test("staff.route.js permits staff role on attendance PATCH", () => {
  const routeSource = fs.readFileSync(
    path.join(__dirname, "../routes/client/staff.route.js"),
    "utf8",
  );
  assert.match(routeSource, /router\.patch\("\/bookings\/:bookingId\/attendance",\s*requireRole\("staff",\s*"organiser"\)/);
});
