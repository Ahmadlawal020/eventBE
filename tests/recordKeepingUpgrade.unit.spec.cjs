process.env.NODE_ENV = "test";
process.env.QR_SIGNING_SECRET = "isolated-record-keeping-upgrade-key";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { venuePeriodMoney, manualMoney } = require("../services/venueMoney.service");
const { venueFinanceSummary } = require("../services/venueFinanceSummary.service");
const { eventMoneyBreakdown, eventPeriodMoney } = require("../services/eventMoney.service");
const {
  buildUnifiedLedgerEntries,
  filterLedgerEntries,
  summarizeLedgerEntries,
  buildAnnualTaxSummary,
  formatLedgerCsv,
  generateTaxStatementPDF,
} = require("../services/financeLedger.service");
const {
  formatVenueBookingsCsv,
  generateVenueInvoicePDF,
} = require("../services/venueExport.service");
const EventActivity = require("../models/client/eventActivity.schema");
const { summarizeExpenses } = require("../controllers/client/expense.controller");

test("cash-basis venuePeriodMoney attributes manual installments and refunds to actual payment dates", () => {
  const janStart = new Date("2026-01-01T00:00:00Z");
  const janEnd = new Date("2026-01-31T23:59:59Z");
  const febStart = new Date("2026-02-01T00:00:00Z");
  const febEnd = new Date("2026-02-28T23:59:59Z");

  const manualBooking = {
    _id: "manual-101",
    bookingId: "manual-101",
    status: "ACTIVE",
    paymentStatus: "PARTIALLY_PAID",
    totalPrice: { amount: 500000, currency: "NGN" },
    depositAmount: 50000,
    createdAt: new Date("2026-01-10T10:00:00Z"),
  };
  const ops = [
    {
      bookingId: "manual-101",
      openingPaidMinor: 5000000, // ₦50,000 in Jan
      payments: [
        { id: "p1", kind: "PAYMENT", amountMinor: 45000000, at: new Date("2026-02-05T12:00:00Z") }, // ₦450,000 in Feb
        { id: "r1", kind: "REFUND", amountMinor: 5000000, at: new Date("2026-02-15T12:00:00Z") }, // -₦50,000 refund in Feb
      ],
    },
  ];

  const [jan] = venuePeriodMoney([], [], [manualBooking], ops, janStart, janEnd);
  const [feb] = venuePeriodMoney([], [], [manualBooking], ops, febStart, febEnd);

  assert.equal(jan.grossCollections, 50000);
  assert.equal(jan.netReceipts, 50000);
  assert.equal(feb.grossCollections, 450000);
  assert.equal(feb.refundsSent, 50000);
  assert.equal(feb.netReceipts, 400000);
});

test("venueFinanceSummary reconciles direct collections and balance using BookingOperations manualFinance", () => {
  const booking = {
    status: "ACTIVE",
    paymentStatus: "PARTIALLY_PAID",
    depositAmount: 50000, // stale deposit field
    totalPrice: { amount: 500000, currency: "NGN" },
    manualFinance: manualMoney(
      { status: "ACTIVE", totalPrice: { amount: 500000, currency: "NGN" } },
      {
        openingPaidMinor: 5000000,
        payments: [
          { kind: "PAYMENT", amountMinor: 25000000 },
          { kind: "REFUND", amountMinor: 5000000 },
        ],
      },
    ),
  };

  const [row] = venueFinanceSummary([], [booking]);
  assert.equal(row.directCollections, 250000);
  assert.equal(row.outstandingDirect, 250000);
});

test("eventMoneyBreakdown and eventPeriodMoney reconcile online, door, comp tickets and direct refunds", () => {
  const bookings = [
    {
      _id: "eb1",
      saleChannel: "ONLINE",
      paymentStatus: "COMPLETED",
      status: "ACTIVE",
      currency: "NGN",
      subtotalAmount: 1000000, // ₦10,000
      platformFeeAmount: 100000, // ₦1,000
      organiserPayoutAmount: 900000, // ₦9,000
      items: [{ quantity: 2 }],
      referralPaymentAt: new Date("2026-03-01T10:00:00Z"),
      _hasRefundRecord: true,
    },
    {
      _id: "eb2",
      saleChannel: "MANUAL",
      paymentStatus: "COMPLETED",
      status: "ACTIVE",
      currency: "NGN",
      subtotalAmount: 500000, // ₦5,000
      platformFeeAmount: 0,
      organiserPayoutAmount: 500000,
      items: [{ quantity: 1 }],
      referralPaymentAt: new Date("2026-03-02T10:00:00Z"),
    },
    {
      _id: "eb3",
      saleChannel: "COMP",
      paymentStatus: "COMPLETED",
      status: "ACTIVE",
      currency: "NGN",
      subtotalAmount: 0,
      organiserPayoutAmount: 0,
      items: [{ quantity: 3 }],
      referralPaymentAt: new Date("2026-03-02T11:00:00Z"),
    },
  ];

  const refunds = [
    {
      _id: "rf1",
      bookingId: "eb1",
      amountMinor: 450000, // ₦4,500 sent & confirmed in April
      currency: "NGN",
      status: "CONFIRMED_BY_BUYER",
      markedPaidAt: new Date("2026-04-03T10:00:00Z"),
      confirmedAt: new Date("2026-04-04T10:00:00Z"),
    },
    {
      _id: "rf2",
      bookingId: "eb1",
      amountMinor: 450000, // ₦4,500 still owed (overdue)
      currency: "NGN",
      status: "OVERDUE",
      markedPaidAt: null,
    },
  ];

  const [summary] = eventMoneyBreakdown(bookings, refunds);
  assert.equal(summary.onlineNetReceived, 9000);
  assert.equal(summary.manualDoorSales, 5000);
  assert.equal(summary.compTicketsCount, 3);
  assert.equal(summary.refundsSent, 4500);
  assert.equal(summary.refundsConfirmed, 4500);
  assert.equal(summary.refundsOwed, 4500);
  assert.equal(summary.refundsOverdue, 4500);
  assert.equal(summary.netEventEarnings, 9500);

  const [march] = eventPeriodMoney(bookings, refunds, new Date("2026-03-01T00:00:00Z"), new Date("2026-03-31T23:59:59Z"));
  const [april] = eventPeriodMoney(bookings, refunds, new Date("2026-04-01T00:00:00Z"), new Date("2026-04-30T23:59:59Z"));
  assert.equal(march.netReceipts, 14000);
  assert.equal(april.refundsSent, 4500);
  assert.equal(april.netReceipts, -4500);
});

test("full financial ledger handles >30 items, search, date range, tax summary, CSV injection protection, and PDF output", async () => {
  const eventMap = new Map([["ev1", "Lagos Jazz Night"]]);
  const eventBookings = Array.from({ length: 40 }, (_, i) => ({
    _id: `eb-${i}`,
    eventId: "ev1",
    saleChannel: i % 5 === 0 ? "MANUAL" : "ONLINE",
    paymentStatus: "COMPLETED",
    status: "ACTIVE",
    currency: "NGN",
    subtotalAmount: 1000000,
    platformFeeAmount: i % 5 === 0 ? 0 : 100000,
    organiserPayoutAmount: i % 5 === 0 ? 1000000 : 900000,
    paymentReference: `REF-${i}`,
    guestDetails: { fullName: i === 0 ? "=CMD() Attacker" : `Guest ${i}`, email: `g${i}@test.com` },
    items: [{ name: "VIP", quantity: 1 }],
    createdAt: new Date(`2026-05-${String((i % 28) + 1).padStart(2, "0")}T12:00:00Z`),
  }));
  const expenses = [
    {
      _id: "exp1",
      title: "Diesel & Security",
      category: "GENERATOR_FUEL",
      listingType: "Event",
      listingId: "ev1",
      listingTitle: "Lagos Jazz Night",
      amountMinor: 5000000, // ₦50,000
      currency: "NGN",
      paymentMethod: "CASH",
      vendorName: "PowerCo",
      incurredAt: new Date("2026-05-10T10:00:00Z"),
      isDeleted: false,
    },
  ];

  const all = buildUnifiedLedgerEntries({
    eventBookings,
    expenses,
    eventMap,
    includeExpenses: true,
  });
  assert.equal(all.length, 41); // No 30-row cap!

  const onlyExpenses = filterLedgerEntries(all, { category: "EXPENSES" });
  assert.equal(onlyExpenses.length, 1);

  const searchHit = filterLedgerEntries(all, { search: "PowerCo" });
  assert.equal(searchHit.length, 1);

  const summary = summarizeLedgerEntries(all);
  assert.equal(summary.totalExpenses, 50000);
  // 8 manual * 10,000 + 32 online * 9,000 = 80,000 + 288,000 = 368,000
  assert.equal(summary.totalIn, 368000);
  assert.equal(summary.net, 318000);

  const statements = buildAnnualTaxSummary({ entries: all, payouts: [], currentYear: 2026 });
  const stmt2026 = statements.find((s) => s.year === 2026);
  assert.equal(stmt2026.grossRevenue, 400000);
  assert.equal(stmt2026.platformFeesDeducted, 32000);
  assert.equal(stmt2026.totalExpenses, 50000);
  assert.equal(stmt2026.netTaxableIncome, 318000);

  // CSV starts with UTF-8 BOM and neutralizes Excel formula injection
  const csv = formatLedgerCsv(all);
  assert.equal(csv.startsWith("\uFEFF"), true);
  assert.match(csv, /'=CMD\(\) Attacker/);

  // PDF tax statement produces a valid PDF buffer
  const pdf = await generateTaxStatementPDF({
    statement: stmt2026,
    organiserName: "Ahmad Host",
    organiserEmail: "ahmad@example.com",
    entries: all,
  });
  assert.equal(Buffer.isBuffer(pdf), true);
  assert.equal(pdf.subarray(0, 5).toString("ascii"), "%PDF-");
});

test("venue CSV export respects finance redaction and PDF invoice never leaks private notes", async () => {
  const booking = {
    _id: "vb-1",
    bookingId: "vb-1",
    bookingType: "MANUAL",
    status: "ACTIVE",
    paymentStatus: "PARTIALLY_PAID",
    bookingUnit: "day",
    duration: 1,
    guestName: "Chidi Okafor",
    guestEmail: "chidi@example.com",
    guestPhone: "08012345678",
    dates: [{ date: "2026-08-12" }],
    totalPrice: { amount: 400000, currency: "NGN" },
    depositAmount: 150000,
    eventCenter: { venueName: "Emerald Hall" },
    createdAt: "2026-07-01T09:00:00Z",
  };
  const ops = {
    bookingId: "vb-1",
    openingPaidMinor: 15000000,
    payments: [{ id: "p1", kind: "SECURITY_DEPOSIT", amountMinor: 5000000, method: "BANK_TRANSFER", at: new Date("2026-07-02") }],
    handovers: [{ sessionId: "2026-08-12", cleaned: true, overtimeMinutes: 45, damageNotes: "Broken chair leg" }],
    privateNotes: "TOP-SECRET-INTERNAL-HOST-NOTE",
    eventPurpose: "Wedding Reception",
    guestCount: 300,
  };

  const fullCsv = formatVenueBookingsCsv({
    bookings: [booking],
    operationsByBookingId: new Map([["vb-1", ops]]),
    hasFinancePerm: true,
  });
  assert.match(fullCsv, /Emerald Hall/);
  assert.match(fullCsv, /Broken chair leg/);
  assert.match(fullCsv, /250000\.00/); // Balance due
  assert.match(fullCsv, /50000\.00/); // Security deposit held

  const redactedCsv = formatVenueBookingsCsv({
    bookings: [booking],
    operationsByBookingId: new Map([["vb-1", ops]]),
    hasFinancePerm: false,
  });
  assert.doesNotMatch(redactedCsv, /Agreed Price/);
  assert.doesNotMatch(redactedCsv, /250000\.00/);

  const invoicePdf = await generateVenueInvoicePDF({
    booking,
    venueName: "Emerald Hall",
    venueAddress: "12 Admiralty Way, Lekki",
    opsRecord: ops,
  });
  assert.equal(invoicePdf.subarray(0, 5).toString("ascii"), "%PDF-");
  const zlib = require("node:zlib");
  const rawPdf = invoicePdf.toString("latin1");
  const streams = [...rawPdf.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)]
    .map((m) => {
      try {
        return zlib.inflateSync(Buffer.from(m[1], "latin1")).toString("latin1");
      } catch {
        return m[1];
      }
    })
    .join("\n");
  const renderedLines = [...streams.matchAll(/\[([^\]]+)\]\s*TJ/g)].map((m) =>
    [...m[1].matchAll(/<([0-9a-fA-F]+)>/g)]
      .map((h) => Buffer.from(h[1], "hex").toString("latin1"))
      .join(""),
  );
  const renderedText = renderedLines.join("\n");
  assert.equal(renderedText.includes("TOP-SECRET-INTERNAL-HOST-NOTE"), false);
  assert.equal(renderedLines[0], "Emerald Hall");
  assert.ok(renderedText.includes("Facilitated via Munasaba"), "Platform attribution should appear in generated invoice PDF");
});

test("EventActivity audit entries cannot be modified or deleted and summarizeExpenses groups cleanly", async () => {
  await assert.rejects(
    async () => EventActivity.findOneAndUpdate({ _id: "x" }, { summary: "tampered" }),
    /cannot be modified/,
  );
  await assert.rejects(
    async () => EventActivity.deleteOne({ _id: "x" }),
    /cannot be deleted/,
  );

  const summary = summarizeExpenses([
    { amountMinor: 2500000, currency: "NGN", category: "SECURITY" },
    { amountMinor: 1500000, currency: "NGN", category: "GENERATOR_FUEL" },
    { amountMinor: 1000000, currency: "NGN", category: "SECURITY" },
  ]);
  assert.equal(summary.totalCount, 3);
  assert.equal(summary.byCurrency[0].total, 50000);
  assert.equal(summary.byCategory[0].category, "SECURITY");
  assert.equal(summary.byCategory[0].total, 35000);
});
