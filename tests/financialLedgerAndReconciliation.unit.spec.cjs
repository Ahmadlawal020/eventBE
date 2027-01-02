process.env.NODE_ENV = "test";

const { test, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const FinancialLedgerEntry = require("../models/management/financialLedgerEntry.schema");
const PaystackReconciliationRun = require("../models/management/paystackReconciliationRun.schema");
const OperationalAlert = require("../models/client/operationalAlert.schema");
const ledger = require("../services/management/financialLedger.service");
const {
  runPaystackVarianceReconciliation,
} = require("../services/management/paystackReconciliation.service");
const workerSchedule = require("../config/workerSchedule");

afterEach(() => mock.restoreAll());

function assertLinesBalanced(lines) {
  const debits = lines
    .filter((l) => l.direction === "DEBIT")
    .reduce((s, l) => s + l.amountMinor, 0);
  const credits = lines
    .filter((l) => l.direction === "CREDIT")
    .reduce((s, l) => s + l.amountMinor, 0);
  assert.ok(debits > 0, "expected positive debits");
  assert.equal(debits, credits, `expected debits (${debits}) === credits (${credits})`);
}

test("FinancialLedgerEntry enforces double-entry balance and rejects unbalanced/non-integer/short entries", async () => {
  const valid = new FinancialLedgerEntry({
    idempotencyKey: "test:balanced:1",
    eventType: "CLIENT_CAPTURE",
    currency: "NGN",
    lines: [
      { account: "PAYSTACK_CLEARING", direction: "DEBIT", amountMinor: 11700 },
      { account: "ORGANISER_ESCROW_PAYABLE", direction: "CREDIT", amountMinor: 10000 },
      { account: "PLATFORM_FEE_REVENUE", direction: "CREDIT", amountMinor: 1500 },
      { account: "GATEWAY_FEE_PASS_THROUGH_REVENUE", direction: "CREDIT", amountMinor: 200 },
    ],
  });
  await valid.validate();

  const unbalanced = new FinancialLedgerEntry({
    idempotencyKey: "test:unbalanced:1",
    eventType: "CLIENT_CAPTURE",
    currency: "NGN",
    lines: [
      { account: "PAYSTACK_CLEARING", direction: "DEBIT", amountMinor: 10000 },
      { account: "ORGANISER_ESCROW_PAYABLE", direction: "CREDIT", amountMinor: 9999 },
    ],
  });
  await assert.rejects(() => unbalanced.validate(), /Unbalanced double-entry/);

  assert.throws(() => ledger.validateBalancedLines([]), /at least 2 lines/);
  assert.throws(
    () =>
      ledger.validateBalancedLines([
        { account: "PAYSTACK_CLEARING", direction: "DEBIT", amountMinor: 100.5 },
        { account: "PLATFORM_FEE_REVENUE", direction: "CREDIT", amountMinor: 100.5 },
      ]),
    /Invalid ledger amountMinor/,
  );
  assert.throws(
    () =>
      ledger.validateBalancedLines([
        { account: "FAKE_ACCOUNT", direction: "DEBIT", amountMinor: 100 },
        { account: "PLATFORM_FEE_REVENUE", direction: "CREDIT", amountMinor: 100 },
      ]),
    /Invalid ledger account/,
  );
});

test("FinancialLedgerEntry is append-only and blocks updateOne/deleteOne mutations", async () => {
  await assert.rejects(
    async () =>
      FinancialLedgerEntry.updateOne(
        { _id: new mongoose.Types.ObjectId() },
        { $set: { description: "tamper" } },
      ).exec(),
    /append-only and immutable/i,
  );
  await assert.rejects(
    async () => FinancialLedgerEntry.deleteOne({ _id: new mongoose.Types.ObjectId() }),
    /append-only and immutable/i,
  );
});

test("postLedgerEntry handles duplicate idempotencyKey (11000) idempotently", async () => {
  mock.method(FinancialLedgerEntry, "create", async () => {
    const err = new Error("duplicate key");
    err.code = 11000;
    throw err;
  });

  const res = await ledger.postLedgerEntry({
    idempotencyKey: "dup:key:1",
    eventType: "ORGANISER_PAYOUT",
    lines: [
      { account: "ORGANISER_ESCROW_PAYABLE", direction: "DEBIT", amountMinor: 50000 },
      { account: "PAYSTACK_CLEARING", direction: "CREDIT", amountMinor: 50000 },
    ],
  });
  assert.deepEqual(res, { duplicate: true, idempotencyKey: "dup:key:1" });
});

test("capture, reschedule, payout, referral, and refund ledger builders conserve every kobo", async () => {
  const posted = [];
  mock.method(FinancialLedgerEntry, "create", async (doc) => {
    assertLinesBalanced(doc.lines);
    posted.push(doc);
    return { _id: new mongoose.Types.ObjectId(), ...doc };
  });

  const orgId = new mongoose.Types.ObjectId();
  const buyerId = new mongoose.Types.ObjectId();

  // 1. ESCROW event ticket (kobo fields)
  await ledger.recordClientCaptureLedger({
    type: "EVENT_TICKET",
    gatewayFeeMinor: 176,
    booking: {
      _id: new mongoose.Types.ObjectId(),
      buyer: buyerId,
      organiser: orgId,
      paymentReference: "PSK_EV_ESC",
      currency: "NGN",
      settlementModel: "ESCROW",
      totalAmount: 11700,
      organiserPayoutAmount: 10000,
      platformFeeAmount: 1500,
      buyerGatewayFeeAmount: 200,
    },
  });
  const evEsc = posted.at(-1);
  assert.equal(evEsc.lines.find((l) => l.account === "ORGANISER_ESCROW_PAYABLE").amountMinor, 10000);
  assert.equal(evEsc.lines.find((l) => l.account === "PLATFORM_FEE_REVENUE").amountMinor, 1500);
  assert.equal(evEsc.lines.find((l) => l.account === "GATEWAY_FEE_PASS_THROUGH_REVENUE").amountMinor, 200);
  assert.equal(evEsc.lines.find((l) => l.account === "GATEWAY_PROCESSING_EXPENSE").amountMinor, 176);

  // 2. ESCROW venue booking (Naira fields converted to kobo; gatewayFeeMinor already kobo)
  await ledger.recordClientCaptureLedger({
    type: "EVENT_CENTER",
    gatewayFeeMinor: 1650,
    booking: {
      _id: new mongoose.Types.ObjectId(),
      buyer: buyerId,
      organiser: orgId,
      paymentReference: "PSK_VEN_ESC",
      settlementModel: "ESCROW",
      totalPrice: { amount: 1170, currency: "NGN" },
      organiserPayoutAmount: 1000,
      platformFeeAmount: 150,
      buyerGatewayFeeAmount: 20,
    },
  });
  const venEsc = posted.at(-1);
  assert.equal(venEsc.lines.find((l) => l.account === "ORGANISER_ESCROW_PAYABLE").amountMinor, 100000);
  assert.equal(venEsc.lines.find((l) => l.account === "PLATFORM_FEE_REVENUE").amountMinor, 15000);
  assert.equal(venEsc.lines.find((l) => l.account === "GATEWAY_PROCESSING_EXPENSE").amountMinor, 1650);

  // 3. SPLIT event ticket (records ORGANISER_DIRECT_SPLIT memo + PAYSTACK_CLEARING platform share)
  await ledger.recordClientCaptureLedger({
    type: "EVENT_TICKET",
    booking: {
      _id: new mongoose.Types.ObjectId(),
      buyer: buyerId,
      organiser: orgId,
      paymentReference: "PSK_EV_SPLIT",
      currency: "NGN",
      settlementModel: "SPLIT",
      totalAmount: 11700,
      organiserPayoutAmount: 10000,
      platformFeeAmount: 1500,
      buyerGatewayFeeAmount: 200,
    },
  });
  const splitCap = posted.at(-1);
  assert.equal(splitCap.lines.find((l) => l.account === "ORGANISER_DIRECT_SPLIT").amountMinor, 10000);
  assert.equal(splitCap.lines.find((l) => l.account === "SPLIT_SUBACCOUNT_PASS_THROUGH").amountMinor, 10000);
  assert.equal(splitCap.lines.find((l) => l.account === "PAYSTACK_CLEARING").amountMinor, 1700);

  // 4. Reschedule top-up (ESCROW)
  await ledger.recordRescheduleCaptureLedger({
    attempt: {
      _id: new mongoose.Types.ObjectId(),
      buyer: buyerId,
      organiser: orgId,
      paymentReference: "MNS-RS-1",
      settlementModel: "ESCROW",
      totalPrice: { amount: 575, currency: "NGN" },
      platformFeeAmount: 75,
      review: { additionalFeeMinor: 7500 },
      gatewayFeeMinor: 900,
    },
    booking: { _id: new mongoose.Types.ObjectId(), organiser: orgId },
  });
  assert.equal(posted.at(-1).eventType, "RESCHEDULE_CAPTURE");

  // 5. Organiser payouts (Paystack vs Manual)
  await ledger.recordOrganiserPayoutLedger({
    payout: { _id: new mongoose.Types.ObjectId(), organiser: orgId, amountMinor: 100000, currency: "NGN", reference: "venue-1" },
    kind: "venue",
    settlementMethod: "PAYSTACK_TRANSFER",
  });
  assert.equal(posted.at(-1).lines.find((l) => l.direction === "CREDIT").account, "PAYSTACK_CLEARING");

  await ledger.recordOrganiserPayoutLedger({
    payout: { _id: new mongoose.Types.ObjectId(), organiser: orgId, amountMinor: 100000, currency: "NGN", settlementReference: "NIP-1" },
    kind: "event",
    settlementMethod: "MANUAL",
  });
  assert.equal(posted.at(-1).lines.find((l) => l.direction === "CREDIT").account, "PLATFORM_BANK_SETTLED");

  // 6. Referral vest, reversal, and payout
  const earningId = new mongoose.Types.ObjectId();
  await ledger.recordReferralVestLedger({
    earning: { _id: earningId, referrer: orgId, commissionAmountMinor: 15000, currency: "NGN", bookingReference: "PSK_1" },
  });
  assert.equal(posted.at(-1).eventType, "REFERRAL_VEST");

  await ledger.recordReferralReversalLedger({
    earning: { _id: earningId, referrer: orgId, commissionAmountMinor: 15000, currency: "NGN", bookingReference: "PSK_1" },
  });
  assert.equal(posted.at(-1).eventType, "REFERRAL_REVERSAL");

  await ledger.recordReferralPayoutLedger({
    payout: { _id: new mongoose.Types.ObjectId(), referrer: orgId, amountMinor: 15000, currency: "NGN", settlementReference: "refpay_1" },
    settlementMethod: "PAYSTACK_TRANSFER",
  });
  assert.equal(posted.at(-1).eventType, "REFERRAL_PAYOUT");

  // 7. Client refund
  await ledger.recordClientRefundLedger({
    sourceType: "EventCenterBooking",
    sourceId: new mongoose.Types.ObjectId(),
    reference: "PSK_VEN_ESC",
    amountMinor: 11700,
    organiserMinor: 10000,
    platformFeeMinor: 1700,
    currency: "NGN",
  });
  assert.equal(posted.at(-1).eventType, "CLIENT_REFUND");
  assert.equal(posted.length, 10);
});

test("computeLedgerTrialBalance aggregates debits/credits per account and reports balanced status", async () => {
  mock.method(FinancialLedgerEntry, "countDocuments", async () => 2);
  mock.method(FinancialLedgerEntry, "aggregate", async () => [
    { _id: { account: "PAYSTACK_CLEARING", direction: "DEBIT" }, totalMinor: 117000 },
    { _id: { account: "ORGANISER_ESCROW_PAYABLE", direction: "CREDIT" }, totalMinor: 100000 },
    { _id: { account: "PLATFORM_FEE_REVENUE", direction: "CREDIT" }, totalMinor: 17000 },
    { _id: { account: "ORGANISER_ESCROW_PAYABLE", direction: "DEBIT" }, totalMinor: 40000 },
    { _id: { account: "PAYSTACK_CLEARING", direction: "CREDIT" }, totalMinor: 40000 },
  ]);

  const tb = await ledger.computeLedgerTrialBalance({ currency: "NGN" });
  assert.equal(tb.entryCount, 2);
  assert.equal(tb.isBalanced, true);
  assert.equal(tb.varianceMinor, 0);
  assert.equal(tb.accounts.PAYSTACK_CLEARING.netDebitMinor, 77000);
  assert.equal(tb.accounts.ORGANISER_ESCROW_PAYABLE.netCreditMinor, 60000);
  assert.equal(tb.accounts.PLATFORM_FEE_REVENUE.netCreditMinor, 17000);
});

test("runPaystackVarianceReconciliation marks BALANCED when covered, and raises OperationalAlert on shortfall or unbalanced ledger", async () => {
  const savedRuns = [];
  const createdAlerts = [];
  mock.method(PaystackReconciliationRun, "create", async (doc) => {
    const row = { _id: new mongoose.Types.ObjectId(), ...doc };
    savedRuns.push(row);
    return row;
  });
  mock.method(OperationalAlert, "create", async (doc) => {
    const row = { _id: new mongoose.Types.ObjectId(), ...doc };
    createdAlerts.push(row);
    return row;
  });

  // 1. Balanced scenario (Paystack 1,000,000 vs obligations 700,000)
  const okRun = await runPaystackVarianceReconciliation({
    currency: "NGN",
    settlementSummary: {
      currencies: [
        {
          currency: "NGN",
          availableTransferBalance: 6000,
          processingSettlementTotal: 2500,
          unsettledMerchantNet: 2000,
          pendingRefundDeductions: 500,
        },
      ],
    },
    accountingSummary: {
      currencies: [
        {
          currency: "NGN",
          venuePayoutsUnpaidLiability: 3000,
          eventPayoutsUnpaidLiability: 2000,
          eventEscrowUnsyncedAmount: 500,
          escrowPendingReviewAmount: 500,
          referralUnpaidLiability: 500,
          platformManualRefundsPending: 500,
          missingGatewayFeeCount: 1,
        },
      ],
    },
    trialBalance: {
      isBalanced: true,
      entryCount: 10,
      varianceMinor: 0,
      accounts: { PAYSTACK_CLEARING: { netDebitMinor: 1000000 } },
    },
  });
  assert.equal(okRun.status, "BALANCED");
  assert.equal(okRun.paystackTotalFundsMinor, 1000000);
  assert.equal(okRun.dbTotalObligationsMinor, 700000);
  assert.equal(okRun.coverageSurplusMinor, 300000);
  assert.equal(okRun.warnings.length, 1);
  assert.equal(createdAlerts.length, 0);

  // 2. Shortfall scenario (Paystack 500,000 vs obligations 700,000)
  const shortfallRun = await runPaystackVarianceReconciliation({
    currency: "NGN",
    settlementSummary: {
      currencies: [
        {
          currency: "NGN",
          availableTransferBalance: 5000,
          processingSettlementTotal: 0,
          unsettledMerchantNet: 0,
          pendingRefundDeductions: 0,
        },
      ],
    },
    accountingSummary: {
      currencies: [
        {
          currency: "NGN",
          venuePayoutsUnpaidLiability: 5000,
          eventPayoutsUnpaidLiability: 2000,
          eventEscrowUnsyncedAmount: 0,
          escrowPendingReviewAmount: 0,
          referralUnpaidLiability: 0,
          platformManualRefundsPending: 0,
          missingGatewayFeeCount: 0,
        },
      ],
    },
    trialBalance: {
      isBalanced: true,
      entryCount: 10,
      varianceMinor: 0,
      accounts: { PAYSTACK_CLEARING: { netDebitMinor: 500000 } },
    },
  });
  assert.equal(shortfallRun.status, "VARIANCE_DETECTED");
  assert.equal(shortfallRun.coverageSurplusMinor, -200000);
  assert.equal(createdAlerts.length, 1);
  assert.match(createdAlerts[0].alerts[0], /fall short/i);

  // 3. Unbalanced ledger scenario
  const unbalancedRun = await runPaystackVarianceReconciliation({
    currency: "NGN",
    settlementSummary: {
      currencies: [
        {
          currency: "NGN",
          availableTransferBalance: 5000,
          processingSettlementTotal: 0,
          unsettledMerchantNet: 0,
          pendingRefundDeductions: 0,
        },
      ],
    },
    accountingSummary: {
      currencies: [{ currency: "NGN", venuePayoutsUnpaidLiability: 1000 }],
    },
    trialBalance: {
      isBalanced: false,
      entryCount: 5,
      totalDebitsMinor: 10000,
      totalCreditsMinor: 9900,
      varianceMinor: 100,
      accounts: { PAYSTACK_CLEARING: { netDebitMinor: 500000 } },
    },
  });
  assert.equal(unbalancedRun.status, "VARIANCE_DETECTED");
  assert.equal(createdAlerts.length, 2);
  assert.match(createdAlerts[1].alerts[0], /out of balance/i);
  assert.equal(savedRuns.length, 3);
});

test("paystack-reconciliation job imports without scheduling timers and is registered daily at 03:00 UTC", () => {
  const cron = mock.method(require("cron").CronJob.prototype, "start", () => {
    assert.fail("job import must not schedule work");
  });
  try {
    const job = require("../jobs/paystackReconciliation.job");
    assert.equal(typeof job.run, "function");
  } finally {
    cron.mock.restore();
  }
  const entry = workerSchedule.find((item) => item.name === "paystack-reconciliation");
  assert.ok(entry, "paystack-reconciliation must be registered in workerSchedule");
  assert.equal(entry.cron, "0 3 * * *");
  assert.equal(entry.intervalMs, 86400000);
});
