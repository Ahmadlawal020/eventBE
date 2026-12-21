// Isolated unit tests for Phase 1: Munasaba Verified, KYC publishing gates,
// immutable settlement routing, Paystack adapter upgrades, and webhook handlers.
process.env.QR_SIGNING_SECRET = "phase1-unit-test-only";
process.env.PAYSTACK_SECRET_KEY = "sk_test_phase1_only";
process.env.PAYSTACK_WEBHOOK_SECRET = "whsec_phase1_only";

const { test, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const axios = require("axios");

const Adapter = require("../services/payment/adapters/paystack.adapter");
const {
  isListingMunasabaVerified,
} = require("../services/munasabaVerification.service");
const {
  resolveEventCheckoutSettlement,
  resolveVenueCheckoutSettlement,
  resolveBookingSettlementModel,
} = require("../services/settlementRouting.service");
const {
  organiserMeetsPublishingRequirements,
} = require("../services/eventSettings.service");
const {
  ownerMeetsPublishingRequirements,
  payoutReadinessError,
} = require("../services/eventCenterSettings.service");
const VenuePayout = require("../models/client/venuePayout.schema");
const EventPayout = require("../models/client/eventPayout.schema");
const EventBooking = require("../models/client/eventBooking.schema");
const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
const OperationalAlert = require("../models/client/operationalAlert.schema");
const {
  handlePaymentWebhook,
} = require("../controllers/client/paymentWebhook.controller");

const mockRes = () => ({
  code: 200,
  status(c) {
    this.code = c;
    return this;
  },
  send(b) {
    this.body = b;
    return this;
  },
  json(b) {
    this.body = b;
    return this;
  },
});

const signLegacy = (raw, secret) =>
  crypto.createHmac("sha512", secret).update(raw).digest("hex");

const signV1 = (raw, secret, timestamp, keyId = "whk_abc123") => {
  const sig = crypto
    .createHmac("sha512", secret)
    .update(`${timestamp}.${raw}`)
    .digest("hex");
  return `t=${timestamp},v1=${keyId}:${sig}`;
};

afterEach(() => mock.restoreAll());

// ────────────────────────────────────────────────────────────────
// MUNASABA VERIFIED HELPERS
// ────────────────────────────────────────────────────────────────

test("isListingMunasabaVerified respects status and event occurrence", () => {
  assert.equal(isListingMunasabaVerified({}, "event"), false);
  assert.equal(
    isListingMunasabaVerified({ munasabaVerification: { status: "REQUESTED" } }, "event"),
    false,
  );
  assert.equal(
    isListingMunasabaVerified({ munasabaVerification: { status: "REVOKED" } }, "event-center"),
    false,
  );
  assert.equal(
    isListingMunasabaVerified(
      { occurrence: 0, munasabaVerification: { status: "VERIFIED", verifiedOccurrence: 0 } },
      "event",
    ),
    true,
  );
  assert.equal(
    isListingMunasabaVerified(
      { occurrence: 1, munasabaVerification: { status: "VERIFIED", verifiedOccurrence: 0 } },
      "event",
    ),
    false,
  );
  assert.equal(
    isListingMunasabaVerified(
      { munasabaVerification: { status: "VERIFIED" } },
      "event-center",
    ),
    true,
  );
});

// ────────────────────────────────────────────────────────────────
// DECOUPLED KYC PUBLISHING GATES
// ────────────────────────────────────────────────────────────────

test("standard KYC publishing allows bankDetails without Paystack subaccount", () => {
  const bankOnlyUser = {
    isIdentityVerified: true,
    bankDetails: { accountNumber: "0123456789", bankCode: "057" },
  };
  const unverifiedUser = {
    isIdentityVerified: false,
    bankDetails: { accountNumber: "0123456789", bankCode: "057" },
    vendorAccountCode: "ACCT_123",
  };

  assert.equal(organiserMeetsPublishingRequirements(bankOnlyUser), true);
  assert.equal(organiserMeetsPublishingRequirements(unverifiedUser), false);

  const standardVenue = {
    bookingSettings: "INSTANT",
    basePrice: { currency: "NGN" },
    munasabaVerification: { status: "NONE" },
  };
  assert.equal(payoutReadinessError(bankOnlyUser, standardVenue), null);
  assert.equal(
    ownerMeetsPublishingRequirements(bankOnlyUser, {}, standardVenue),
    true,
  );
  assert.equal(
    ownerMeetsPublishingRequirements(unverifiedUser, {}, standardVenue),
    false,
  );

  const verifiedVenue = {
    bookingSettings: "INSTANT",
    basePrice: { currency: "NGN" },
    munasabaVerification: { status: "VERIFIED" },
  };
  assert.match(payoutReadinessError(bankOnlyUser, verifiedVenue), /subaccount/i);
  assert.equal(
    payoutReadinessError(
      { ...bankOnlyUser, vendorAccountCode: "ACCT_SPLIT" },
      verifiedVenue,
    ),
    null,
  );
});

// ────────────────────────────────────────────────────────────────
// IMMUTABLE SETTLEMENT ROUTING
// ────────────────────────────────────────────────────────────────

test("event settlement routing separates free, standard escrow, and verified split", () => {
  const bankOnly = { bankDetails: { accountNumber: "0123456789", bankCode: "057" } };
  const splitReady = { ...bankOnly, vendorAccountCode: "ACCT_VERIFIED" };
  const standardEvent = { occurrence: 0, munasabaVerification: { status: "NONE" } };
  const verifiedEvent = {
    occurrence: 0,
    munasabaVerification: { status: "VERIFIED", verifiedOccurrence: 0 },
  };

  const freeRoute = resolveEventCheckoutSettlement({
    event: standardEvent,
    organiser: null,
    amountMinor: 0,
    currency: "NGN",
  });
  assert.equal(freeRoute.settlementModel, "NONE");

  const escrowRoute = resolveEventCheckoutSettlement({
    event: standardEvent,
    organiser: splitReady,
    amountMinor: 500000,
    currency: "NGN",
  });
  assert.equal(escrowRoute.settlementModel, "ESCROW");
  assert.equal(escrowRoute.verificationTierSnapshot, "STANDARD_KYC");
  assert.equal(escrowRoute.checkoutSubaccount, undefined);
  assert.deepEqual(escrowRoute.payoutDestination, bankOnly.bankDetails);

  assert.throws(
    () =>
      resolveEventCheckoutSettlement({
        event: standardEvent,
        organiser: bankOnly,
        amountMinor: 500000,
        currency: "USD",
      }),
    /NGN/i,
  );

  const splitRoute = resolveEventCheckoutSettlement({
    event: verifiedEvent,
    organiser: splitReady,
    amountMinor: 500000,
    currency: "NGN",
  });
  assert.equal(splitRoute.settlementModel, "SPLIT");
  assert.equal(splitRoute.verificationTierSnapshot, "MUNASABA_VERIFIED");
  assert.equal(splitRoute.checkoutSubaccount, "ACCT_VERIFIED");
  assert.equal(splitRoute.bearer, "subaccount");

  assert.throws(
    () =>
      resolveEventCheckoutSettlement({
        event: verifiedEvent,
        organiser: bankOnly,
        amountMinor: 500000,
        currency: "NGN",
      }),
    /split payout account/i,
  );
});

test("venue settlement routing keeps REVIEW bookings in escrow even when verified", () => {
  const owner = {
    bankDetails: { accountNumber: "0123456789", bankCode: "057" },
    vendorAccountCode: "ACCT_VENUE",
  };
  const verifiedVenue = { munasabaVerification: { status: "VERIFIED" } };
  const standardVenue = { munasabaVerification: { status: "NONE" } };

  const stdInstant = resolveVenueCheckoutSettlement({
    venue: standardVenue,
    owner,
    bookingMode: "INSTANT",
    currency: "NGN",
  });
  assert.equal(stdInstant.settlementModel, "ESCROW");
  assert.equal(stdInstant.checkoutSubaccount, undefined);

  const verInstant = resolveVenueCheckoutSettlement({
    venue: verifiedVenue,
    owner,
    bookingMode: "INSTANT",
    currency: "NGN",
  });
  assert.equal(verInstant.settlementModel, "SPLIT");
  assert.equal(verInstant.bearer, "subaccount");

  const verReview = resolveVenueCheckoutSettlement({
    venue: verifiedVenue,
    owner,
    bookingMode: "REVIEW",
    currency: "NGN",
  });
  assert.equal(verReview.settlementModel, "ESCROW");
  assert.equal(verReview.verificationTierSnapshot, "MUNASABA_VERIFIED");
  assert.equal(verReview.checkoutSubaccount, undefined);
  assert.deepEqual(verReview.payoutDestination, owner.bankDetails);

  assert.equal(resolveBookingSettlementModel({ checkoutSubaccount: "ACCT_X" }), "SPLIT");
  assert.equal(resolveBookingSettlementModel({}), "ESCROW");
});

// ────────────────────────────────────────────────────────────────
// PAYSTACK ADAPTER UPGRADES
// ────────────────────────────────────────────────────────────────

test("adapter initializePayment defaults split bearer to subaccount and strips split fields for escrow", async () => {
  const adapter = new Adapter();
  adapter.secretKey = "sk_test_only";
  const calls = [];
  mock.method(axios, "post", async (_url, data) => {
    calls.push(data);
    return { data: { status: true, data: { access_code: "ok" } } };
  });

  await adapter.initializePayment({
    email: "a@b.com",
    amount: 100,
    reference: "ref-split",
    subaccount: "ACCT_1",
    transactionCharge: 1000,
  });
  await adapter.initializePayment({
    email: "a@b.com",
    amount: 100,
    reference: "ref-escrow",
  });

  assert.equal(calls[0].subaccount, "ACCT_1");
  assert.equal(calls[0].transaction_charge, 1000);
  assert.equal(calls[0].bearer, "subaccount");

  assert.equal(calls[1].subaccount, undefined);
  assert.equal(calls[1].transaction_charge, undefined);
  assert.equal(calls[1].bearer, undefined);
});

test("adapter refundPayment supports partial refund validation and retry with customer details", async () => {
  const adapter = new Adapter();
  adapter.secretKey = "sk_test_only";
  const calls = [];
  mock.method(axios, "post", async (url, data) => {
    calls.push({ url, data });
    return { data: { status: true, data: { id: 99, status: "pending" } } };
  });

  await adapter.refundPayment("tx-full");
  await adapter.refundPayment("tx-partial", {
    amountMinor: 250000,
    currency: "NGN",
    customerNote: "Event cancelled",
    merchantNote: "Batch #1",
  });
  await adapter.retryRefundWithCustomerDetails("99", {
    currency: "NGN",
    accountNumber: "0123456789",
    bankId: "9",
  });

  assert.deepEqual(calls[0].data, { transaction: "tx-full" });
  assert.deepEqual(calls[1].data, {
    transaction: "tx-partial",
    amount: 250000,
    currency: "NGN",
    customer_note: "Event cancelled",
    merchant_note: "Batch #1",
  });
  assert.match(calls[2].url, /\/refund\/retry_with_customer_details\/99$/);
  assert.deepEqual(calls[2].data, {
    refund_account_details: {
      currency: "NGN",
      account_number: "0123456789",
      bank_id: "9",
    },
  });

  await assert.rejects(
    adapter.refundPayment("tx-bad", { amountMinor: 12.5 }),
    /positive integer/i,
  );
});

test("adapter transferToOrganiser validates Paystack reference format", async () => {
  const adapter = new Adapter();
  adapter.secretKey = "sk_test_only";
  const post = mock.method(axios, "post", async () => ({
    data: { status: true, data: { status: "pending" } },
  }));

  await assert.rejects(
    adapter.transferToOrganiser({
      amount: 100000,
      currency: "NGN",
      recipient: "RCP_123",
      reference: "BAD_UPPER_REF",
    }),
    /reference format/i,
  );
  assert.equal(post.mock.callCount(), 0);

  await adapter.transferToOrganiser({
    amount: 100000,
    currency: "NGN",
    recipient: "RCP_123",
    reference: "munasaba_payout_12345678",
  });
  assert.equal(post.mock.callCount(), 1);
});

test("adapter validateWebhookSignature supports Paystack-Signature v1 with rotation, replay check, and legacy fallback", () => {
  const adapter = new Adapter();
  adapter.secretKey = "sk_test_phase1_only";
  adapter.webhookSecret = "whsec_phase1_only";
  const raw = Buffer.from(JSON.stringify({ event: "charge.success", data: { reference: "ref1" } }));
  const now = Math.floor(Date.now() / 1000);

  const validV1 = signV1(raw.toString("utf8"), adapter.webhookSecret, now, "whk_new");
  assert.equal(
    adapter.validateWebhookSignature(raw, { "Paystack-Signature": validV1 }),
    true,
  );

  // Key rotation: first v1 invalid, second v1 valid
  const rotated = `t=${now},v1=whk_old:deadbeef,v1=whk_new:${validV1.split(":")[1]}`;
  assert.equal(
    adapter.validateWebhookSignature(raw, { "paystack-signature": rotated }),
    true,
  );

  // Expired timestamp (>300s) rejected
  const staleV1 = signV1(raw.toString("utf8"), adapter.webhookSecret, now - 400);
  assert.equal(
    adapter.validateWebhookSignature(raw, { "Paystack-Signature": staleV1 }),
    false,
  );

  // Tampered v1 must NOT fall back to valid legacy header
  const validLegacy = signLegacy(raw, adapter.secretKey);
  assert.equal(
    adapter.validateWebhookSignature(raw, {
      "Paystack-Signature": `t=${now},v1=whk_bad:${"0".repeat(128)}`,
      "x-paystack-signature": validLegacy,
    }),
    false,
  );

  // Legacy-only still works
  assert.equal(
    adapter.validateWebhookSignature(raw, { "x-paystack-signature": validLegacy }),
    true,
  );
});

// ────────────────────────────────────────────────────────────────
// WEBHOOK CONTROLLER: TRANSFER, REFUND, DISPUTE EVENTS
// ────────────────────────────────────────────────────────────────

test("webhook reconciles transfer.success, refund.processed, and records dispute alerts", async () => {
  const now = Math.floor(Date.now() / 1000);
  const transferPayload = {
    event: "transfer.success",
    data: { reference: "venue_payout_12345678", status: "success", amount: 500000 },
  };
  const transferRaw = Buffer.from(JSON.stringify(transferPayload));
  let payoutUpdate;
  mock.method(VenuePayout, "updateOne", async (filter, update) => {
    payoutUpdate = { filter, update };
    return { matchedCount: 1 };
  });
  mock.method(EventPayout, "updateOne", async () => ({ matchedCount: 0 }));
  const res1 = mockRes();
  await handlePaymentWebhook(
    {
      rawBody: transferRaw,
      body: transferPayload,
      headers: { "Paystack-Signature": signV1(transferRaw.toString("utf8"), "whsec_phase1_only", now) },
    },
    res1,
  );
  assert.equal(res1.code, 200);
  assert.equal(payoutUpdate.filter.reference, "venue_payout_12345678");
  assert.equal(payoutUpdate.update.$set.status, "SUCCESS");

  const refundPayload = {
    event: "refund.processed",
    data: { id: 777, transaction_reference: "ref-refund-1", status: "processed" },
  };
  const refundRaw = Buffer.from(JSON.stringify(refundPayload));
  let eventRefundUpdate;
  mock.method(EventCenterBooking, "updateOne", async () => ({ matchedCount: 0 }));
  mock.method(EventBooking, "findOneAndUpdate", (filter, update) => {
    eventRefundUpdate = { filter, update };
    return {
      select() {
        return {
          async lean() {
            return { _id: "eb-1", refund: {} };
          },
        };
      },
    };
  });
  const res2 = mockRes();
  await handlePaymentWebhook(
    {
      rawBody: refundRaw,
      body: refundPayload,
      headers: { "Paystack-Signature": signV1(refundRaw.toString("utf8"), "whsec_phase1_only", now) },
    },
    res2,
  );
  assert.equal(res2.code, 200);
  assert.equal(eventRefundUpdate.update.$set["refund.state"], "PROCESSED");
  assert.equal(eventRefundUpdate.update.$set.paymentStatus, "REFUNDED");

  const disputePayload = {
    event: "charge.dispute.create",
    data: { id: 42, transaction: { reference: "ref-disp-1" }, amount: 900000, currency: "NGN" },
  };
  const disputeRaw = Buffer.from(JSON.stringify(disputePayload));
  let alertCreated;
  mock.method(OperationalAlert, "create", async (doc) => {
    alertCreated = doc;
    return doc;
  });
  mock.method(EventCenterBooking, "findOne", () => ({ select: () => ({ lean: async () => null }) }));
  mock.method(EventBooking, "findOne", () => ({ select: () => ({ lean: async () => null }) }));
  const res3 = mockRes();
  await handlePaymentWebhook(
    {
      rawBody: disputeRaw,
      body: disputePayload,
      headers: { "Paystack-Signature": signV1(disputeRaw.toString("utf8"), "whsec_phase1_only", now) },
    },
    res3,
  );
  assert.equal(res3.code, 200);
  assert.ok(alertCreated.destinationHash);
  assert.match(alertCreated.alerts[0], /ref-disp-1/);
});
