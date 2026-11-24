const { test, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const EventActivity = require("../models/client/eventActivity.schema");
const VenueActivity = require("../models/client/venueActivity.schema");
const BookingHistory = require("../models/client/bookingHistory.schema");
const StaffActivity = require("../models/client/staffActivity.schema");
const AdminAuditLog = require("../models/management/adminAuditLog.schema");
const ManualBookingCheckIn = require("../models/client/manualBookingCheckIn.schema");
const BookingOperations = require("../models/client/bookingOperations.schema");
const BookingAttendance = require("../models/client/bookingAttendance.schema");
const OrganiserExpense = require("../models/client/organiserExpense.schema");
const CoOrganiserInvitation = require("../models/client/coOrganiserInvitation.schema");
const StaffInvitation = require("../models/client/staffInvitation.schema");
const IdentityVerification = require("../models/client/identityVerification.schema");
const EventBooking = require("../models/client/eventBooking.schema");
const EventCenterBooking = require("../models/client/eventCenterBooking.schema");

const {
  paymentSummary,
  applyOperation,
} = require("../services/bookingOperations.service");
const {
  attendanceFor,
  saveAttendance,
} = require("../services/bookingAttendance.service");
const {
  buildUnifiedLedgerEntries,
  summarizeLedgerEntries,
  buildAnnualTaxSummary,
} = require("../services/financeLedger.service");
const { resolveActorContext } = require("../services/recordAudit.service");

const oid = (n) => new mongoose.Types.ObjectId(String(n).padStart(24, "0"));

afterEach(() => {
  mock.restoreAll();
});

test("ISO 15489 Inviolability: audit models reject updates, replacements, non-new saves, and deletions", async () => {
  const auditModels = [
    EventActivity,
    VenueActivity,
    BookingHistory,
    StaffActivity,
    AdminAuditLog,
    ManualBookingCheckIn,
  ];

  for (const Model of auditModels) {
    await assert.rejects(
      () => Model.updateOne({ _id: oid(1) }, { $set: { summary: "tampered" } }),
      /immutable|cannot be modified/i,
      `${Model.modelName}.updateOne must be blocked`,
    );
    await assert.rejects(
      () => Model.findOneAndUpdate({ _id: oid(1) }, { $set: { summary: "tampered" } }),
      /immutable|cannot be modified/i,
      `${Model.modelName}.findOneAndUpdate must be blocked`,
    );
    await assert.rejects(
      () => Model.deleteOne({ _id: oid(1) }),
      /immutable|cannot be deleted/i,
      `${Model.modelName}.deleteOne must be blocked`,
    );
    await assert.rejects(
      () => Model.deleteMany({}),
      /immutable|cannot be deleted/i,
      `${Model.modelName}.deleteMany must be blocked`,
    );

    const doc = new Model({});
    doc.isNew = false;
    await assert.rejects(
      () => doc.save({ validateBeforeSave: false }),
      /immutable|cannot be modified/i,
      `${Model.modelName}.save() on existing document must be blocked`,
    );
  }

  // Operational records allow revisioned state updates, but strictly block hard deletes
  for (const OpModel of [BookingOperations, BookingAttendance, OrganiserExpense]) {
    await assert.rejects(
      () => OpModel.deleteOne({ _id: "test" }),
      /cannot be .*deleted|cannot be deleted|immutable|soft-delete/i,
      `${OpModel.modelName}.deleteOne must be blocked`,
    );
    await assert.rejects(
      () => OpModel.findOneAndDelete({ _id: "test" }),
      /cannot be .*deleted|cannot be deleted|immutable|soft-delete/i,
      `${OpModel.modelName}.findOneAndDelete must be blocked`,
    );
  }
});

test("ISO 15489 Non-destructive lifecycle schemas support REVOKED, REMOVED, LEFT, CANCELLED, superseded, and checkout snapshots", () => {
  for (const s of ["PENDING", "ACCEPTED", "DECLINED", "REVOKED", "REMOVED", "LEFT", "CANCELLED", "EXPIRED"]) {
    assert.ok(
      CoOrganiserInvitation.schema.path("status").enumValues.includes(s),
      `CoOrganiserInvitation status missing ${s}`,
    );
    assert.ok(
      StaffInvitation.schema.path("status").enumValues.includes(s),
      `StaffInvitation status missing ${s}`,
    );
  }
  assert.ok(CoOrganiserInvitation.schema.path("permissionHistory"));
  assert.ok(StaffInvitation.schema.path("permissionHistory"));

  for (const kycStatus of ["pending", "approved", "rejected", "cancelled", "superseded"]) {
    assert.ok(
      IdentityVerification.schema.path("status").enumValues.includes(kycStatus),
      `IdentityVerification missing ${kycStatus}`,
    );
  }

  assert.ok(
    EventBooking.schema.path("ticketGuideSnapshot") || EventBooking.schema.nested["ticketGuideSnapshot"],
    "EventBooking must store ticketGuideSnapshot",
  );
  assert.ok(
    EventCenterBooking.schema.path("venueSnapshot") || EventCenterBooking.schema.nested["venueSnapshot"],
    "EventCenterBooking must store venueSnapshot",
  );
  assert.ok(EventCenterBooking.schema.path("originalBuyer"), "EventCenterBooking must store originalBuyer");
  assert.ok(
    EventCenterBooking.schema.path("originalGuestDetails") || EventCenterBooking.schema.nested["originalGuestDetails"],
    "EventCenterBooking must store originalGuestDetails",
  );
});

test("ISO 15489 Authenticity: resolveActorContext distinguishes ORGANISER, CO_ORGANISER, STAFF, and SYSTEM with actorSnapshot", async () => {
  const ownerId = oid(10);
  const coOrgId = oid(11);
  const staffId = oid(12);
  const listing = {
    _id: oid(99),
    createdBy: ownerId,
    coOrganisers: [coOrgId],
    staff: [staffId],
  };

  const ownerCtx = await resolveActorContext({
    actorId: ownerId,
    listing,
    req: { user: { id: String(ownerId), firstName: "Ada", surname: "Host", email: "ada@host.com" }, ip: "127.0.0.1", headers: { "user-agent": "Expo/58" } },
  });
  assert.equal(ownerCtx.actorRole, "ORGANISER");
  assert.equal(ownerCtx.actorSnapshot.name, "Ada Host");
  assert.equal(ownerCtx.actorSnapshot.email, "ada@host.com");

  const coOrgCtx = await resolveActorContext({ actorId: coOrgId, listing });
  assert.equal(coOrgCtx.actorRole, "CO_ORGANISER");

  const staffCtx = await resolveActorContext({ actorId: staffId, listing });
  assert.equal(staffCtx.actorRole, "STAFF");

  const sysCtx = await resolveActorContext({ actorId: null });
  assert.equal(sysCtx.actorRole, "SYSTEM");
  assert.equal(sysCtx.actorSnapshot.name, "Automated System");
});

test("BookingOperations: SECURITY_FORFEIT deducts from held security deposit with mandatory reason and flows into unified ledger as retained deposit income", () => {
  const venueId = oid(20);
  const actorId = oid(21);
  const booking = {
    _id: "manual-venue-1",
    bookingType: "MANUAL",
    status: "CONFIRMED",
    paymentStatus: "PARTIALLY_PAID",
    depositAmount: 500,
    totalPrice: { amount: 1000, currency: "NGN" },
  };
  const baseRecord = {
    _id: `${venueId}:manual-venue-1`,
    eventCenter: venueId,
    bookingId: "manual-venue-1",
    revision: 0,
    openingPaidMinor: 50000,
    agreedPrice: { amountMinor: 100000, currency: "NGN" },
    payments: [],
    refunds: [],
    handovers: [],
    audit: [],
  };

  // 1. Collect NGN 300 security deposit (payment id must be 8-100 alphanumeric/hyphen chars)
  const afterDeposit = applyOperation(
    booking,
    baseRecord,
    { action: "PAYMENT", kind: "SECURITY_DEPOSIT", id: "sec-dep-0001", amount: 300, method: "BANK_TRANSFER", reference: "DEP-300" },
    actorId,
  );
  assert.equal(paymentSummary(booking, afterDeposit).securityMinor, 30000);

  // 2. Forfeiting without a reason must fail
  assert.throws(
    () =>
      applyOperation(
        booking,
        afterDeposit,
        { action: "PAYMENT", kind: "SECURITY_FORFEIT", id: "forf-bad-001", amount: 100, method: "CASH", reason: "" },
        actorId,
      ),
    /reason is required/i,
  );

  // 3. Forfeiting more than held security deposit must fail
  assert.throws(
    () =>
      applyOperation(
        booking,
        afterDeposit,
        { action: "PAYMENT", kind: "SECURITY_FORFEIT", id: "forf-ovr-001", amount: 400, method: "CASH", reason: "Broken projector" },
        actorId,
      ),
    /exceeds the security deposit held/i,
  );

  // 4. Valid partial forfeiture (NGN 120) reduces held deposit to NGN 180 and records ledger income
  const afterForfeit = applyOperation(
    booking,
    afterDeposit,
    {
      action: "PAYMENT",
      kind: "SECURITY_FORFEIT",
      id: "forf-ok-0001",
      amount: 120,
      method: "BANK_TRANSFER",
      reason: "Damaged microphone",
      receipt: { url: "https://cdn.example.com/inv1.jpg", publicId: "inv1" },
    },
    actorId,
  );
  const summary = paymentSummary(booking, afterForfeit);
  assert.equal(summary.securityMinor, 18000);
  assert.equal(afterForfeit.payments[1].receipt.publicId, "inv1");

  const ledger = buildUnifiedLedgerEntries({
    manualBookings: [{ ...booking, eventCenter: venueId, createdAt: new Date("2026-05-01T10:00:00Z") }],
    operations: [afterForfeit],
    venueNameById: new Map([[String(venueId), "Grand Atrium"]]),
  });
  const forfeitEntry = ledger.find((e) => e.title.includes("Retained Security Deposit"));
  assert.ok(forfeitEntry, "Expected Retained Security Deposit entry in ledger");
  assert.equal(forfeitEntry.type, "in");
  assert.equal(forfeitEntry.amount, 120);
  assert.equal(forfeitEntry.notes, "Damaged microphone");
});

test("Finance Ledger & Annual Tax Summary: multi-installment venue refunds, unapproved PENDING_REVIEW exclusion, cancelled refund non-double-count, and PASS_TO_BUYER fee reconciliation", () => {
  const eventId = oid(30);
  const venueId = oid(31);

  const entries = buildUnifiedLedgerEntries({
    eventBookings: [
      // PASS_TO_BUYER: subtotal 10,000, buyer paid 10,500, organiserFeeAmount = 0 -> organiser net = 10,000, fee deducted from organiser = 0
      {
        _id: oid(32),
        eventId,
        saleChannel: "ONLINE",
        subtotalAmount: 1000000,
        totalAmount: 1050000,
        platformFeeAmount: 50000,
        organiserFeeAmount: 0,
        organiserPayoutAmount: 1000000,
        paymentStatus: "COMPLETED",
        currency: "NGN",
        createdAt: new Date("2026-03-10T12:00:00Z"),
        items: [{ quantity: 2 }],
      },
      // Cancelled event booking where refund was paid -> must NOT double-deduct if status is REFUNDED/CANCELLED!
      {
        _id: oid(33),
        eventId,
        saleChannel: "ONLINE",
        subtotalAmount: 500000,
        totalAmount: 500000,
        organiserFeeAmount: 0,
        organiserPayoutAmount: 500000,
        paymentStatus: "COMPLETED",
        currency: "NGN",
        createdAt: new Date("2026-03-11T12:00:00Z"),
        items: [{ quantity: 1 }],
      },
    ],
    eventRefunds: [
      {
        _id: oid(34),
        eventId,
        amountMinor: 500000,
        currency: "NGN",
        status: "CONFIRMED_BY_BUYER",
        markedPaidAt: new Date("2026-03-15T12:00:00Z"),
      },
    ],
    venueBookings: [
      // Unapproved PENDING_REVIEW booking -> must NOT count as completed revenue!
      {
        _id: oid(35),
        eventCenter: venueId,
        bookingMode: "REVIEW",
        status: "PENDING_REVIEW",
        paymentStatus: "COMPLETED",
        totalPrice: { amount: 200000, currency: "NGN" },
        subtotalPrice: { amount: 200000, currency: "NGN" },
        organiserPayoutAmount: 200000,
        createdAt: new Date("2026-04-01T09:00:00Z"),
      },
      // Provider-refunded declined REVIEW booking (status CANCELLED, refundMode != DIRECT) -> must NOT count as completed revenue!
      {
        _id: oid(36),
        eventCenter: venueId,
        bookingMode: "REVIEW",
        status: "CANCELLED",
        paymentStatus: "REFUNDED",
        cancellation: { refundMode: "PAYSTACK" },
        totalPrice: { amount: 150000, currency: "NGN" },
        subtotalPrice: { amount: 150000, currency: "NGN" },
        organiserPayoutAmount: 150000,
        createdAt: new Date("2026-04-02T09:00:00Z"),
      },
      // Confirmed venue booking that was later cancelled with DIRECT organiser refund of 80,000 paid in 2 installments across April & May
      {
        _id: oid(37),
        eventCenter: venueId,
        bookingMode: "INSTANT",
        status: "CANCELLED",
        paymentStatus: "COMPLETED",
        cancellation: { refundMode: "DIRECT" },
        totalPrice: { amount: 80000, currency: "NGN" },
        subtotalPrice: { amount: 80000, currency: "NGN" },
        organiserPayoutAmount: 80000,
        createdAt: new Date("2026-04-05T09:00:00Z"),
      },
    ],
    venueRefunds: [
      // Multi-installment partial refund where top-level markedPaidAt was cleared after 1st installment
      {
        _id: oid(38),
        eventCenterId: venueId,
        amountMinor: 8000000,
        sentMinor: 8000000,
        currency: "NGN",
        status: "PARTIALLY_PAID",
        markedPaidAt: null,
        installments: [
          { settlementId: "s1", amountMinor: 3000000, markedPaidAt: new Date("2026-12-10T10:00:00Z"), confirmedAt: new Date("2026-12-11T10:00:00Z") },
          { settlementId: "s2", amountMinor: 5000000, markedPaidAt: new Date("2027-01-05T10:00:00Z") },
        ],
      },
    ],
    eventMap: new Map([[String(eventId), "Tech Summit"]]),
    venueNameById: new Map([[String(venueId), "Civic Hall"]]),
  });

  // Both refund installments must be emitted with their respective dates
  const venueRefundRows = entries.filter((e) => e.category === "VENUE_REFUND");
  assert.equal(venueRefundRows.length, 2);
  assert.equal(venueRefundRows[0].amount + venueRefundRows[1].amount, 80000);

  const summary = summarizeLedgerEntries(entries);
  // Completed gross inflows: 10,000 + 5,000 (events) + 80,000 (direct-cancelled venue) = 95,000 (PENDING_REVIEW 200k and PAYSTACK-declined 150k excluded!)
  assert.equal(summary.totalIn, 95000);
  // Refunds: 5,000 (event) + 30,000 + 50,000 (venue installments) = 85,000
  assert.equal(summary.totalRefunds, 85000);
  // Net = 95,000 - 85,000 = 10,000!
  assert.equal(summary.net, 10000);

  const statements = buildAnnualTaxSummary({ entries, currentYear: 2027 });
  const stmt2026 = statements.find((s) => s.year === 2026);
  const stmt2027 = statements.find((s) => s.year === 2027);
  assert.ok(stmt2026 && stmt2027);
  assert.equal(stmt2026.platformFeesDeducted, 0); // PASS_TO_BUYER had 0 organiserFeeAmount
  // 2026 had 5,000 event refund + 30,000 1st venue installment = 35,000; 2027 had 50,000 2nd installment!
  assert.equal(stmt2026.refundsSent, 35000);
  assert.equal(stmt2027.refundsSent, 50000);
  assert.equal(stmt2026.netTaxableIncome + stmt2027.netTaxableIncome, 10000);
});

test("BookingAttendance: allows mid-session UNCHECKED_IN reversal only with a mandatory reason and preserves audit trail", async () => {
  const venueId = oid(40);
  const bookingId = oid(41);
  const actorId = oid(42);
  const now = new Date("2026-06-15T12:00:00+01:00");
  const booking = {
    _id: bookingId,
    eventCenter: venueId,
    status: "CONFIRMED",
    bookingUnit: "hour",
    selectedDates: [{ date: "2026-06-15", startTime: "10:00", endTime: "16:00" }],
  };

  const sessionInfo = attendanceFor(booking, [], now).sessions[0];
  assert.equal(sessionInfo.phase, "ONGOING");

  const existingRecord = {
    _id: `${venueId}:${bookingId}:${sessionInfo.sessionId}`,
    eventCenter: venueId,
    bookingId: String(bookingId),
    sessionId: sessionInfo.sessionId,
    status: "ATTENDED",
    revision: 1,
    audit: [{ status: "ATTENDED", previousStatus: "PENDING", actor: actorId, at: now }],
  };

  const afterCheckIn = attendanceFor(booking, [existingRecord], now).sessions[0];
  assert.equal(afterCheckIn.canUndoCheckIn, true);

  mock.method(BookingAttendance, "find", () => ({ lean: async () => [existingRecord] }));
  let pushedUpdate = null;
  mock.method(BookingAttendance, "findOneAndUpdate", async (_filter, update) => {
    pushedUpdate = update;
    return { ...existingRecord, status: update.$set.status, revision: 2 };
  });

  // Missing reason must be rejected
  await assert.rejects(
    () =>
      saveAttendance({
        eventCenterId: venueId,
        bookingId: String(bookingId),
        sessionId: sessionInfo.sessionId,
        status: "UNCHECKED_IN",
        expectedRevision: 1,
        reason: "   ",
        actor: actorId,
        booking,
        now,
      }),
    /reason is required/i,
  );

  // Valid reason succeeds and appends audit entry with previousStatus: "ATTENDED"
  const result = await saveAttendance({
    eventCenterId: venueId,
    bookingId: String(bookingId),
    sessionId: sessionInfo.sessionId,
    status: "UNCHECKED_IN",
    expectedRevision: 1,
    reason: "Checked in wrong guest with similar surname",
    actor: actorId,
    booking,
    now,
  });
  assert.equal(result.status, "UNCHECKED_IN");
  assert.equal(result.revision, 2);
  assert.equal(pushedUpdate.$push.audit.previousStatus, "ATTENDED");
  assert.equal(pushedUpdate.$push.audit.status, "UNCHECKED_IN");
  assert.match(pushedUpdate.$push.audit.reason, /wrong guest/i);
});

test("Phase 6 Governance: gap-free sequential invoice numbering, legalHold disposition protection, and request log token/PII redaction", async () => {
  const SequenceCounter = require("../models/client/sequenceCounter.schema");
  const { nextSequentialNumber } = require("../services/invoiceSequence.service");
  const { canDisposeOrAnonymizeRecord } = require("../services/retentionPolicy.service");
  const { redactSensitiveLogText } = require("../middleware/logger");

  // 1. Gap-free atomic sequential numbering
  let seq = 0;
  mock.method(SequenceCounter, "findOneAndUpdate", async (_filter) => {
    seq += 1;
    return { _id: _filter._id, seq };
  });
  const inv1 = await nextSequentialNumber("INV", 2026);
  const inv2 = await nextSequentialNumber("INV", 2026);
  assert.equal(inv1, "INV-2026-000001");
  assert.equal(inv2, "INV-2026-000002");

  // 2. Legal hold & 7-year statutory retention gate
  const heldBooking = new EventCenterBooking({
    buyer: oid(50),
    organiser: oid(51),
    eventCenter: oid(52),
    selectedDates: [{ date: "2018-01-10" }],
    totalPrice: { amount: 50000, currency: "NGN" },
    legalHold: { active: true, reason: "Pending chargeback investigation" },
  });
  await assert.rejects(
    () => heldBooking.deleteOne(),
    /legal hold/i,
    "Deleting a document under legalHold must fail",
  );
  const holdCheck = canDisposeOrAnonymizeRecord(
    { createdAt: new Date("2016-01-01T00:00:00Z"), legalHold: { active: true, reason: "Audit" } },
    "FINANCIAL",
    new Date("2026-11-24T00:00:00Z"),
  );
  assert.equal(holdCheck.allowed, false);
  assert.equal(holdCheck.reason, "LEGAL_HOLD_ACTIVE");

  const activeRetention = canDisposeOrAnonymizeRecord(
    { createdAt: new Date("2023-05-01T00:00:00Z"), legalHold: { active: false } },
    "FINANCIAL",
    new Date("2026-11-24T00:00:00Z"),
  );
  assert.equal(activeRetention.allowed, false);
  assert.equal(activeRetention.reason, "RETENTION_PERIOD_ACTIVE");

  const expiredRetention = canDisposeOrAnonymizeRecord(
    { createdAt: new Date("2017-01-01T00:00:00Z"), legalHold: { active: false } },
    "FINANCIAL",
    new Date("2026-11-24T00:00:00Z"),
  );
  assert.equal(expiredRetention.allowed, true);

  // 3. Request log redaction strips tokens, OTP codes, emails, and Bearer headers
  const dirtyLog =
    "GET\t/api/auth/verify?email=ada@host.com&token=eyJhbGciOiJIUzI1NiJ9&otp=849201\tBearer secret-jwt-123";
  const redacted = redactSensitiveLogText(dirtyLog);
  assert.ok(!redacted.includes("eyJhbGciOiJIUzI1NiJ9"));
  assert.ok(!redacted.includes("849201"));
  assert.ok(!redacted.includes("ada@host.com"));
  assert.ok(!redacted.includes("secret-jwt-123"));
  assert.match(redacted, /\[REDACTED\]/);
});

