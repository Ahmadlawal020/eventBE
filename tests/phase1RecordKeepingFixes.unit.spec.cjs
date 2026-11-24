process.env.NODE_ENV = "test";
process.env.QR_SIGNING_SECRET = "isolated-phase1-record-keeping-key";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const BookingHistory = require("../models/client/bookingHistory.schema");
const AdminAuditLog = require("../models/management/adminAuditLog.schema");
const VenuePayout = require("../models/client/venuePayout.schema");
const { cancellationRefunds } = require("../services/ticketRefundAllocation.service");

test("BookingHistory accepts EXPIRED and WITHDRAWN actions without validation failure (C1)", () => {
  const expiredDoc = new BookingHistory({
    eventCenter: new mongoose.Types.ObjectId(),
    bookingId: "bk-expired-1",
    bookingType: "PLATFORM",
    action: "EXPIRED",
    reason: "Review deadline expired",
  });
  assert.equal(expiredDoc.validateSync(), undefined);

  const withdrawnDoc = new BookingHistory({
    eventCenter: new mongoose.Types.ObjectId(),
    bookingId: "bk-withdrawn-1",
    bookingType: "PLATFORM",
    action: "WITHDRAWN",
  });
  assert.equal(withdrawnDoc.validateSync(), undefined);
});

test("AdminAuditLog accepts VenuePayout and governance targetTypes (C10)", () => {
  for (const targetType of [
    "VenuePayout",
    "VenueReview",
    "AdminBroadcast",
    "ReferralPolicy",
    "ReferralAdjustment",
    "IdentityVerification",
    "GeographicLocation",
  ]) {
    const doc = new AdminAuditLog({
      admin: new mongoose.Types.ObjectId(),
      action: `TEST_${targetType.toUpperCase()}`,
      targetType,
    });
    assert.equal(doc.validateSync(), undefined, `Expected ${targetType} to validate`);
  }
});

test("VenuePayout schema supports attemptHistory to preserve prior references on retry (C10)", () => {
  const payout = new VenuePayout({
    booking: new mongoose.Types.ObjectId(),
    organiser: new mongoose.Types.ObjectId(),
    reference: "venue-1-r2",
    amountMinor: 100000,
    currency: "NGN",
    destination: { bankCode: "058" },
    attemptHistory: [
      {
        reference: "venue-1-r1",
        status: "FAILED",
        providerStatus: "failed",
        lastError: "Insufficient balance",
        recordedAt: new Date(),
        actor: new mongoose.Types.ObjectId(),
      },
    ],
  });
  assert.equal(payout.validateSync(), undefined);
  assert.equal(payout.attemptHistory.length, 1);
  assert.equal(payout.attemptHistory[0].reference, "venue-1-r1");
});

test("cancellationRefunds skips self-owed refunds for walk-in MANUAL bookings without a platform buyer (C11)", () => {
  const organiserId = new mongoose.Types.ObjectId();
  const buyerId = new mongoose.Types.ObjectId();
  const eventId = new mongoose.Types.ObjectId();
  const tierId = new mongoose.Types.ObjectId();
  const onlineBookingId = new mongoose.Types.ObjectId();
  const walkInBookingId = new mongoose.Types.ObjectId();

  const event = { _id: eventId, createdBy: organiserId, occurrence: 0 };
  const bookings = [
    {
      _id: onlineBookingId,
      saleChannel: "ONLINE",
      paymentStatus: "COMPLETED",
      totalAmount: 500000,
      subtotalAmount: 500000,
      buyer: buyerId,
      currency: "NGN",
      items: [{ ticketId: tierId, quantity: 1, pricePerUnit: 500000, subtotalAmount: 500000 }],
    },
    {
      _id: walkInBookingId,
      saleChannel: "MANUAL",
      walkInBuyer: true,
      paymentStatus: "COMPLETED",
      totalAmount: 500000,
      subtotalAmount: 500000,
      buyer: organiserId,
      currency: "NGN",
      items: [{ ticketId: tierId, quantity: 1, pricePerUnit: 500000, subtotalAmount: 500000 }],
    },
  ];
  const tickets = [
    {
      _id: new mongoose.Types.ObjectId(),
      bookingId: onlineBookingId,
      ticketTypeId: tierId,
      owner: buyerId,
      status: "UNREDEEMED",
      occurrence: 0,
    },
    {
      _id: new mongoose.Types.ObjectId(),
      bookingId: walkInBookingId,
      ticketTypeId: tierId,
      owner: organiserId,
      status: "UNREDEEMED",
      occurrence: 0,
    },
  ];

  const refunds = cancellationRefunds(bookings, tickets, event, new Date());
  assert.equal(refunds.length, 1);
  assert.equal(String(refunds[0].bookingId), String(onlineBookingId));
  assert.equal(String(refunds[0].buyer), String(buyerId));
});
