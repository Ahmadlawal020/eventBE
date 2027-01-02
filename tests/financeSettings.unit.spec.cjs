const assert = require("node:assert/strict");
const { test, afterEach } = require("node:test");

process.env.QR_SIGNING_SECRET =
  process.env.QR_SIGNING_SECRET || "test-qr-signing-secret-for-unit-spec-0123456789";

const EventSettings = require("../models/management/eventSettings.schema");
const EventCenterSettings = require("../models/management/eventCenterSettings.schema");
const FinanceSettings = require("../models/management/financeSettings.schema");
const adminAudit = require("../services/management/adminAudit.service");
const origRecord = adminAudit.recordAdminAction;
const auditCalls = [];
adminAudit.recordAdminAction = async (entry) => auditCalls.push(entry);

const eventPayoutService = require("../services/eventPayout.service");
const venuePayoutService = require("../services/venuePayout.service");
const {
  invalidateFinanceSettingsCache,
  isAutoProviderSettlementEnabled,
  shouldAutoApproveEscrowRefund,
} = require("../services/financeSettings.service");
const {
  minProviderRefundMinor,
  evaluatePaystackRefundEligibility,
} = require("../services/payment/refundLimits");
const {
  getAdminPayoutSettings,
  updateAdminPayoutSettings,
} = require("../controllers/management/payoutSettings.controller");
const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
const EventCenterRefund = require("../models/client/eventCenterRefund.schema");
const {
  initializeVenueEscrowRefund,
} = require("../controllers/management/escrowRefundBatches.controller");
const {
  getAdminRefundSettings,
  updateAdminRefundSettings,
} = require("../controllers/management/refundSettings.controller");
const {
  getAdminPaystackSettings,
  updateAdminPaystackSettings,
  testAdminPaystackConnection,
  maskKeyPrefix,
} = require("../controllers/management/paystackSettings.controller");
const {
  getSupportedPaystackCurrencies,
  primeFinanceSettingsCache,
} = require("../services/financeSettings.service");
const { currencyForCheckout } = require("../services/checkoutSafety.service");
const {
  calculateTicketPricing,
  calculateBuyerGatewayFeeMinor,
} = require("../services/ticketFees.service");
const PaystackAdapter = require("../services/payment/adapters/paystack.adapter");
const paymentModule = require("../services/payment");
const origGetPaymentGateway = paymentModule.getPaymentGateway;

function makeDoc(initial) {
  const data = JSON.parse(JSON.stringify(initial));
  const doc = {
    _id: data._id || "000000000000000000000001",
    saved: false,
    set(key, val) {
      data[key] = JSON.parse(JSON.stringify(val));
      this[key] = data[key];
    },
    toObject() {
      return JSON.parse(JSON.stringify(data));
    },
    async save() {
      this.saved = true;
      return this;
    },
  };
  Object.assign(doc, JSON.parse(JSON.stringify(data)));
  return doc;
}

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

const origEventGet = EventSettings.getSingleton;
const origVenueGet = EventCenterSettings.getSingleton;
const origFinanceGet = FinanceSettings.getSingleton;
const origBookingFindById = EventCenterBooking.findById;
const origVenueRefundExists = EventCenterRefund.exists;
const origSyncEvent = eventPayoutService.syncHoldingEventPayouts;
const origSyncVenue = venuePayoutService.syncHoldingVenuePayouts;
const origEnvAuto = process.env.ENABLE_AUTO_PROVIDER_SETTLEMENTS;

afterEach(() => {
  EventSettings.getSingleton = origEventGet;
  EventCenterSettings.getSingleton = origVenueGet;
  FinanceSettings.getSingleton = origFinanceGet;
  EventCenterBooking.findById = origBookingFindById;
  EventCenterRefund.exists = origVenueRefundExists;
  auditCalls.length = 0;
  eventPayoutService.syncHoldingEventPayouts = origSyncEvent;
  venuePayoutService.syncHoldingVenuePayouts = origSyncVenue;
  if (origEnvAuto === undefined) delete process.env.ENABLE_AUTO_PROVIDER_SETTLEMENTS;
  else process.env.ENABLE_AUTO_PROVIDER_SETTLEMENTS = origEnvAuto;
  invalidateFinanceSettingsCache();
});

test("isAutoProviderSettlementEnabled isolates event vs eventCenter and respects env override", () => {
  delete process.env.ENABLE_AUTO_PROVIDER_SETTLEMENTS;
  const settings = {
    eventPayouts: { autoProviderSettlementsEnabled: true },
    eventCenterPayouts: { autoProviderSettlementsEnabled: false },
  };
  assert.equal(isAutoProviderSettlementEnabled(settings, "event"), true);
  assert.equal(isAutoProviderSettlementEnabled(settings, "eventCenter"), false);

  process.env.ENABLE_AUTO_PROVIDER_SETTLEMENTS = "true";
  assert.equal(isAutoProviderSettlementEnabled(settings, "eventCenter"), true);

  process.env.ENABLE_AUTO_PROVIDER_SETTLEMENTS = "false";
  assert.equal(isAutoProviderSettlementEnabled(settings, "event"), false);
});

test("payoutSettings keeps event and eventCenter mutations completely isolated", async () => {
  const evtDoc = makeDoc({
    escrow: { releaseDelayHours: 24 },
    publishing: { requirePayoutAccount: true },
  });
  const venDoc = makeDoc({
    escrow: { releaseAfterCheckInHours: 12, noShowFallbackHours: 24 },
    publishing: { requirePayoutAccount: true },
  });
  const finDoc = makeDoc({
    eventPayouts: {
      refundDebtPolicy: "REQUIRE_OVERRIDE",
      requireManualSettlementReceipt: true,
      autoProviderSettlementsEnabled: false,
    },
    eventCenterPayouts: {
      refundDebtPolicy: "REQUIRE_OVERRIDE",
      requireManualSettlementReceipt: true,
      autoProviderSettlementsEnabled: false,
    },
  });

  EventSettings.getSingleton = async () => evtDoc;
  EventCenterSettings.getSingleton = async () => venDoc;
  FinanceSettings.getSingleton = async () => finDoc;

  let eventSyncCount = 0;
  let venueSyncCount = 0;
  eventPayoutService.syncHoldingEventPayouts = async () => {
    eventSyncCount += 1;
    return { synced: 2, promoted: 1 };
  };
  venuePayoutService.syncHoldingVenuePayouts = async () => {
    venueSyncCount += 1;
    return { synced: 3, promoted: 0 };
  };

  // GET returns separated domains
  const getRes = makeRes();
  await getAdminPayoutSettings({}, getRes);
  assert.equal(getRes.statusCode, 200);
  assert.equal(getRes.body.data.event.escrow.releaseDelayHours, 24);
  assert.equal(getRes.body.data.eventCenter.escrow.releaseAfterCheckInHours, 12);
  assert.equal(getRes.body.data.event.treasury.refundDebtPolicy, "REQUIRE_OVERRIDE");
  assert.equal(getRes.body.data.eventCenter.treasury.refundDebtPolicy, "REQUIRE_OVERRIDE");

  // Validation rejects out-of-range values
  const badRes = makeRes();
  await updateAdminPayoutSettings(
    { body: { event: { escrow: { releaseDelayHours: 999 } } } },
    badRes,
  );
  assert.equal(badRes.statusCode, 400);

  // Updating event leaves eventCenter completely untouched and only syncs event escrow
  const putEventRes = makeRes();
  await updateAdminPayoutSettings(
    {
      body: {
        event: {
          escrow: { releaseDelayHours: 6 },
          onboarding: { requirePayoutAccount: false },
          treasury: {
            refundDebtPolicy: "BLOCK",
            requireManualSettlementReceipt: false,
            autoProviderSettlementsEnabled: true,
          },
        },
      },
    },
    putEventRes,
  );
  assert.equal(putEventRes.statusCode, 200);
  assert.deepEqual(putEventRes.body.domainsUpdated, ["event"]);
  assert.equal(putEventRes.body.data.event.escrow.releaseDelayHours, 6);
  assert.equal(putEventRes.body.data.event.onboarding.requirePayoutAccount, false);
  assert.equal(putEventRes.body.data.event.treasury.refundDebtPolicy, "BLOCK");
  assert.equal(putEventRes.body.data.eventCenter.escrow.releaseAfterCheckInHours, 12);
  assert.equal(putEventRes.body.data.eventCenter.onboarding.requirePayoutAccount, true);
  assert.equal(putEventRes.body.data.eventCenter.treasury.refundDebtPolicy, "REQUIRE_OVERRIDE");
  assert.equal(evtDoc.saved, true);
  assert.equal(venDoc.saved, false);
  assert.equal(eventSyncCount, 1);
  assert.equal(venueSyncCount, 0);
  assert.equal(auditCalls.length, 1);
  assert.equal(auditCalls[0].action, "PAYOUT_SETTINGS_UPDATED");

  // Updating eventCenter leaves event unchanged and only syncs venue escrow
  evtDoc.saved = false;
  const putVenueRes = makeRes();
  await updateAdminPayoutSettings(
    {
      body: {
        eventCenter: {
          escrow: { releaseAfterCheckInHours: 4, noShowFallbackHours: 48 },
          treasury: { refundDebtPolicy: "ALLOW" },
        },
      },
    },
    putVenueRes,
  );
  assert.equal(putVenueRes.statusCode, 200);
  assert.deepEqual(putVenueRes.body.domainsUpdated, ["eventCenter"]);
  assert.equal(putVenueRes.body.data.eventCenter.escrow.releaseAfterCheckInHours, 4);
  assert.equal(putVenueRes.body.data.eventCenter.treasury.refundDebtPolicy, "ALLOW");
  assert.equal(putVenueRes.body.data.event.treasury.refundDebtPolicy, "BLOCK");
  assert.equal(evtDoc.saved, false);
  assert.equal(venDoc.saved, true);
  assert.equal(eventSyncCount, 1);
  assert.equal(venueSyncCount, 1);
});

test("refundSettings keeps eventRefunds and eventCenterRefunds completely isolated", async () => {
  const evtDoc = makeDoc({ guidance: { defaultRefundPolicy: "" } });
  const finDoc = makeDoc({
    eventRefunds: {
      escrow: { autoApproveCancelledBatches: false },
      deadlines: { defaultCancellationRefundDays: 7, buyerConfirmationWindowDays: 7 },
      gatewayMinimumMinorByCurrency: { NGN: 10000, GHS: 100, KES: 100, ZAR: 100, USD: 100, XOF: 10000 },
      operations: { noticeStaleAlertMinutes: 15, overdueBacklogAlertThreshold: 500 },
    },
    eventCenterRefunds: {
      escrow: { autoApproveEscrowRefunds: false, allowFeeWaiverToMeetGatewayMinimum: true },
      deadlines: { defaultCancellationRefundDays: 7, buyerConfirmationWindowDays: 7 },
      gatewayMinimumMinorByCurrency: { NGN: 10000, GHS: 100, KES: 100, ZAR: 100, USD: 100, XOF: 10000 },
      operations: { noticeStaleAlertMinutes: 15, overdueBacklogAlertThreshold: 500 },
      guidance: { defaultRefundInstructions: "" },
    },
  });

  EventSettings.getSingleton = async () => evtDoc;
  FinanceSettings.getSingleton = async () => finDoc;

  const getRes = makeRes();
  await getAdminRefundSettings({}, getRes);
  assert.equal(getRes.statusCode, 200);
  assert.equal(getRes.body.data.gatewayPosture.officialNgnRefundMinMinor, 10000);
  assert.equal(getRes.body.data.gatewayPosture.paystackRefundsEnabled, true);
  assert.equal(getRes.body.data.gatewayPosture.buyerConfirmationWindowDays, 7);
  assert.equal(getRes.body.data.event.deadlines, undefined);
  assert.equal(getRes.body.data.event.guidance, undefined);
  assert.equal(getRes.body.data.eventCenter.deadlines, undefined);
  assert.equal(getRes.body.data.eventCenter.guidance, undefined);
  assert.equal(minProviderRefundMinor("NGN", "event"), 10000);
  assert.equal(minProviderRefundMinor("NGN", "eventCenter"), 10000);

  // Locked gateway minimums, worker alerts, and organiser-owned direct refund deadlines/guidance must be rejected (400)
  for (const lockedPayload of [
    { event: { gatewayMinimumMinorByCurrency: { NGN: 25000 } } },
    { eventCenter: { gatewayMinimumMinorByCurrency: { NGN: 25000 } } },
    { event: { operations: { noticeStaleAlertMinutes: 30 } } },
    { eventCenter: { operations: { overdueBacklogAlertThreshold: 200 } } },
    { event: { deadlines: { defaultCancellationRefundDays: 5 } } },
    { event: { guidance: { defaultRefundPolicy: "Platform override" } } },
    { eventCenter: { deadlines: { defaultCancellationRefundDays: 45 } } },
    { eventCenter: { guidance: { defaultRefundInstructions: "Platform override" } } },
  ]) {
    const lockedRes = makeRes();
    await updateAdminRefundSettings({ body: lockedPayload }, lockedRes);
    assert.equal(lockedRes.statusCode, 400);
  }

  // Venue escrow saves independently with safety cap
  const putVenueRes = makeRes();
  await updateAdminRefundSettings(
    {
      body: {
        eventCenter: {
          escrow: {
            autoApproveEscrowRefunds: true,
            maxAutoApproveRefundMinor: 5000000,
            allowFeeWaiverToMeetGatewayMinimum: false,
          },
        },
      },
    },
    putVenueRes,
  );
  assert.equal(putVenueRes.statusCode, 200);
  assert.deepEqual(putVenueRes.body.domainsUpdated, ["eventCenter"]);
  assert.equal(putVenueRes.body.data.eventCenter.escrow.maxAutoApproveRefundMinor, 5000000);
  assert.equal(putVenueRes.body.data.event.escrow.maxAutoApproveRefundMinor, 0);
  assert.equal(evtDoc.saved, false);

  // Official Paystack NGN refund floor remains locked at 10000
  assert.equal(minProviderRefundMinor("NGN", "eventCenter"), 10000);
  assert.equal(minProviderRefundMinor("NGN", "event"), 10000);

  const venueEligibility = evaluatePaystackRefundEligibility({
    amountMinor: 5000,
    currency: "NGN",
    subtotalMinor: 30000,
    totalPaidMinor: 35000,
    settlementModel: "ESCROW",
    refundState: "PENDING_APPROVAL",
    domain: "eventCenter",
  });
  assert.equal(venueEligibility.minAmountMinor, 10000);
  assert.equal(venueEligibility.belowMinimum, true);
  assert.equal(venueEligibility.canWaiveFeeToMinimum, false);

  // Updating event only updates eventRefunds.escrow without touching eventCenter or EventSettings
  const putEventRes = makeRes();
  await updateAdminRefundSettings(
    {
      body: {
        event: {
          escrow: {
            autoApproveCancelledBatches: true,
            maxAutoApproveRefundMinor: 2500000,
          },
        },
      },
    },
    putEventRes,
  );
  assert.equal(putEventRes.statusCode, 200);
  assert.deepEqual(putEventRes.body.domainsUpdated, ["event"]);
  assert.equal(evtDoc.saved, false);
  assert.equal(putEventRes.body.data.event.escrow.maxAutoApproveRefundMinor, 2500000);
  assert.equal(putEventRes.body.data.eventCenter.escrow.maxAutoApproveRefundMinor, 5000000);
  assert.equal(auditCalls.length, 2);
  assert.equal(auditCalls[0].action, "REFUND_SETTINGS_UPDATED");

  // shouldAutoApproveEscrowRefund enforces toggle, safety cap, and Paystack circuit breaker
  const capSettings = {
    paystack: { transfersAndWebhooks: { paystackRefundsEnabled: true } },
    eventRefunds: { escrow: { autoApproveCancelledBatches: true, maxAutoApproveRefundMinor: 2500000 } },
    eventCenterRefunds: { escrow: { autoApproveEscrowRefunds: true, maxAutoApproveRefundMinor: 5000000 } },
  };
  assert.equal(shouldAutoApproveEscrowRefund(capSettings, "event", 2500000), true);
  assert.equal(shouldAutoApproveEscrowRefund(capSettings, "event", 2500001), false);
  assert.equal(shouldAutoApproveEscrowRefund(capSettings, "eventCenter", 5000000), true);
  assert.equal(shouldAutoApproveEscrowRefund(capSettings, "eventCenter", 5000001), false);
  assert.equal(
    shouldAutoApproveEscrowRefund(
      { ...capSettings, paystack: { transfersAndWebhooks: { paystackRefundsEnabled: false } } },
      "eventCenter",
      10000,
    ),
    false,
  );
});

test("initializeVenueEscrowRefund enforces eventCenterRefunds.escrow.allowFeeWaiverToMeetGatewayMinimum", async () => {
  const bookingId = "507f1f77bcf86cd799439011";
  let financeReads = 0;
  const mockGetSingleton = async () => {
    financeReads += 1;
    return makeDoc({
      eventCenterRefunds: {
        escrow: { allowFeeWaiverToMeetGatewayMinimum: false },
        gatewayMinimumMinorByCurrency: { NGN: 10000 },
      },
      eventRefunds: {
        gatewayMinimumMinorByCurrency: { NGN: 500 },
      },
    });
  };
  mockGetSingleton.mock = true;
  FinanceSettings.getSingleton = mockGetSingleton;

  EventCenterBooking.findById = () => ({
    select: async () => ({
      _id: bookingId,
      status: "CANCELLED",
      paymentStatus: "COMPLETED",
      settlementModel: "ESCROW",
      paymentReference: "MNB_VEN_TEST_001",
      subtotalPrice: { amount: 200 },
      totalPrice: { amount: 230, currency: "NGN" },
      refund: { state: "PENDING_APPROVAL", amountMinor: 5000 },
    }),
  });
  EventCenterRefund.exists = async () => false;

  const res = makeRes();
  await initializeVenueEscrowRefund(
    {
      params: { bookingId },
      body: { waiveFeeToMinimum: true },
      user: { id: "507f1f77bcf86cd799439012" },
    },
    res,
  );
  assert.equal(financeReads, 1);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.message, /disabled in Venue Refund Settings/i);
});

test("maskKeyPrefix never leaks raw key material", () => {
  assert.equal(maskKeyPrefix("sk_live_super_secret_123456"), "sk_live_••••");
  assert.equal(maskKeyPrefix("sk_test_super_secret_abcdef"), "sk_test_••••");
  assert.equal(maskKeyPrefix("pk_live_public_value"), "pk_live_••••");
  assert.equal(maskKeyPrefix("pk_test_public_value"), "pk_test_••••");
  assert.equal(maskKeyPrefix("custom_non_standard_key"), "Configured");
  assert.equal(maskKeyPrefix(""), null);
  assert.equal(maskKeyPrefix(null), null);
});

test("getAdminPaystackSettings and updateAdminPaystackSettings validate, persist, audit, and mask secrets", async () => {
  const prevSecret = process.env.PAYMENT_SECRET_KEY;
  const prevPublic = process.env.PAYMENT_PUBLIC_KEY;
  const prevWebhook = process.env.PAYSTACK_WEBHOOK_SECRET;
  process.env.PAYMENT_SECRET_KEY = "sk_test_should_never_leak_999";
  process.env.PAYMENT_PUBLIC_KEY = "pk_test_should_never_leak_888";
  process.env.PAYSTACK_WEBHOOK_SECRET = "whsec_should_never_leak_777";

  const finDoc = makeDoc({
    eventPayouts: {
      refundDebtPolicy: "BLOCK",
      requireManualSettlementReceipt: true,
      autoProviderSettlementsEnabled: false,
    },
  });
  FinanceSettings.getSingleton = async () => finDoc;

  try {
    const getRes = makeRes();
    await getAdminPaystackSettings({}, getRes);
    assert.equal(getRes.statusCode, 200);
    assert.equal(getRes.body.data.connection.environmentMode, "TEST");
    assert.equal(getRes.body.data.connection.secretKeyPrefix, "sk_test_••••");
    assert.equal(getRes.body.data.connection.publicKeyPrefix, "pk_test_••••");
    assert.equal(
      getRes.body.data.connection.webhookSigningMode,
      "V1_PAYSTACK_SIGNATURE",
    );
    assert.equal(JSON.stringify(getRes.body).includes("should_never_leak"), false);

    // Reject restricting channels with an empty list
    const badRes = makeRes();
    await updateAdminPaystackSettings(
      {
        body: {
          checkout: { restrictChannels: true, enabledChannels: [] },
        },
      },
      badRes,
    );
    assert.equal(badRes.statusCode, 400);

    // Reject editing official Paystack NGN tariff
    const badTariffRes = makeRes();
    await updateAdminPaystackSettings(
      {
        body: {
          processingFees: { ngnPercent: 3.9 },
        },
      },
      badTariffRes,
    );
    assert.equal(badTariffRes.statusCode, 400);

    // Reject multi-split-only bearer values
    for (const invalidBearer of ["all-proportional", "all"]) {
      const badBearerRes = makeRes();
      await updateAdminPaystackSettings(
        {
          body: {
            transfersAndWebhooks: { splitFeeBearer: invalidBearer },
          },
        },
        badBearerRes,
      );
      assert.equal(badBearerRes.statusCode, 400);
    }

    // Reject non-NGN currency
    const badCurrencyRes = makeRes();
    await updateAdminPaystackSettings(
      {
        body: {
          checkout: { supportedCurrencies: ["NGN", "GHS"] },
        },
      },
      badCurrencyRes,
    );
    assert.equal(badCurrencyRes.statusCode, 400);

    // Reject non-NGN channel
    const badChannelRes = makeRes();
    await updateAdminPaystackSettings(
      {
        body: {
          checkout: { enabledChannels: ["card", "mobile_money"] },
        },
      },
      badChannelRes,
    );
    assert.equal(badChannelRes.statusCode, 400);

    // Reject editing fixed server posture (apiTimeoutSeconds / webhookReplayWindowSeconds)
    const badPostureRes = makeRes();
    await updateAdminPaystackSettings(
      {
        body: {
          transfersAndWebhooks: { apiTimeoutSeconds: 10 },
        },
      },
      badPostureRes,
    );
    assert.equal(badPostureRes.statusCode, 400);

    // Valid update persists clean Paystack settings and leaves payout policy untouched
    const putRes = makeRes();
    await updateAdminPaystackSettings(
      {
        body: {
          checkout: {
            onlineCheckoutEnabled: false,
            restrictChannels: true,
            enabledChannels: ["card", "bank_transfer", "qr"],
          },
          processingFees: {
            passGatewayFeeToBuyer: false,
          },
          transfersAndWebhooks: {
            splitFeeBearer: "account",
            paystackTransfersEnabled: false,
            paystackRefundsEnabled: false,
            maxSingleTransferMinor: 250000000,
          },
        },
      },
      putRes,
    );
    assert.equal(putRes.statusCode, 200);
    assert.equal(finDoc.saved, true);
    assert.equal(finDoc.eventPayouts.refundDebtPolicy, "BLOCK");
    assert.equal(putRes.body.data.checkout.onlineCheckoutEnabled, false);
    assert.deepEqual(putRes.body.data.checkout.supportedCurrencies, ["NGN"]);
    assert.deepEqual(getSupportedPaystackCurrencies(), ["NGN"]);
    assert.equal(putRes.body.data.transfersAndWebhooks.splitFeeBearer, "account");
    assert.equal(putRes.body.data.transfersAndWebhooks.paystackTransfersEnabled, false);
    assert.equal(putRes.body.data.transfersAndWebhooks.paystackRefundsEnabled, false);
    assert.equal(putRes.body.data.transfersAndWebhooks.maxSingleTransferMinor, 250000000);
    assert.equal(putRes.body.data.officialNgnTariff.ngnPercent, 1.5);
    assert.equal(putRes.body.data.officialTransferFees.length, 3);
    assert.throws(() => currencyForCheckout("GHS"), /GHS is not enabled/);
    assert.equal(currencyForCheckout("NGN"), "NGN");
    assert.equal(auditCalls.at(-1).action, "PAYSTACK_SETTINGS_UPDATED");
    assert.equal(JSON.stringify(putRes.body).includes("should_never_leak"), false);
  } finally {
    if (prevSecret === undefined) delete process.env.PAYMENT_SECRET_KEY;
    else process.env.PAYMENT_SECRET_KEY = prevSecret;
    if (prevPublic === undefined) delete process.env.PAYMENT_PUBLIC_KEY;
    else process.env.PAYMENT_PUBLIC_KEY = prevPublic;
    if (prevWebhook === undefined) delete process.env.PAYSTACK_WEBHOOK_SECRET;
    else process.env.PAYSTACK_WEBHOOK_SECRET = prevWebhook;
  }
});

test("runtime consumers sanitize legacy Paystack fields and enforce circuit breakers & transfer ceiling", async () => {
  primeFinanceSettingsCache({
    paystack: {
      checkout: {
        supportedCurrencies: ["NGN", "USD"],
        enabledChannels: ["card", "mobile_money"],
      },
      processingFees: {
        passGatewayFeeToBuyer: false,
        ngnPercent: 9.9,
        ngnFlatFeeMinor: 99999,
      },
      transfersAndWebhooks: {
        splitFeeBearer: "all-proportional",
        paystackTransfersEnabled: false,
        paystackRefundsEnabled: false,
        maxSingleTransferMinor: 100000,
        apiTimeoutSeconds: 5,
        webhookReplayWindowSeconds: 900,
      },
    },
  });

  // Legacy unsupported values sanitize cleanly
  assert.deepEqual(getSupportedPaystackCurrencies(), ["NGN"]);
  assert.throws(() => currencyForCheckout("USD"), /USD is not enabled/);
  assert.equal(currencyForCheckout("NGN"), "NGN");
  const priced = calculateTicketPricing({
    items: [{ ticketId: "t1", name: "VIP", quantity: 1, pricePerUnit: 10000, subtotalAmount: 10000, commissionType: "ADD_ON" }],
    fees: { eventCommission: 10, ticketFeesEnabled: true, ticketFeeMode: "ORGANISER_CHOICE", ticketFixedFeeCents: 0, ticketFeeCapCents: null },
    currency: { code: "NGN", symbol: "₦" },
  });
  assert.equal(priced.gatewayFeeAmount, 0);
  // Official Paystack NGN tariff applies (1.5% + ₦100, cap ₦2,000), ignoring tampered cached 9.9%
  assert.ok(calculateBuyerGatewayFeeMinor(100000, "NGN") < 5000);

  const adapter = new PaystackAdapter();
  adapter.secretKey = "sk_test_dummy_key";
  assert.equal(adapter._timeoutMs(), 30000);
  assert.equal(adapter._policy().transfersAndWebhooks.splitFeeBearer, "subaccount");
  assert.equal(adapter._policy().transfersAndWebhooks.webhookReplayWindowSeconds, 300);

  // Circuit breaker: paused Paystack transfers throw 503
  await assert.rejects(
    () =>
      adapter.transferToOrganiser({
        amount: 50000,
        currency: "NGN",
        recipient: "RCP_test",
        reference: "test_transfer_ref_0001",
      }),
    (err) => err.statusCode === 503 && err.code === "PAYSTACK_TRANSFERS_PAUSED",
  );

  // Circuit breaker: paused Paystack refunds throw 503
  await assert.rejects(
    () => adapter.refundPayment("tx_ref_0001", { amountMinor: 50000, currency: "NGN" }),
    (err) => err.statusCode === 503 && err.code === "PAYSTACK_REFUNDS_PAUSED",
  );

  // Single-transfer ceiling throws 409 when transfers are enabled and amount exceeds limit
  primeFinanceSettingsCache({
    paystack: {
      transfersAndWebhooks: {
        paystackTransfersEnabled: true,
        paystackRefundsEnabled: true,
        maxSingleTransferMinor: 100000,
      },
    },
  });
  await assert.rejects(
    () =>
      adapter.transferToOrganiser({
        amount: 150000,
        currency: "NGN",
        recipient: "RCP_test",
        reference: "test_transfer_ref_0002",
      }),
    (err) => err.statusCode === 409 && err.code === "PAYSTACK_TRANSFER_CEILING_EXCEEDED",
  );
});

test("updateAdminPayoutSettings persists shared.minimumBalanceReserveMinor", async () => {
  const evtDoc = makeDoc({});
  const venDoc = makeDoc({});
  const finDoc = makeDoc({});
  EventSettings.getSingleton = async () => evtDoc;
  EventCenterSettings.getSingleton = async () => venDoc;
  FinanceSettings.getSingleton = async () => finDoc;
  const res = makeRes();
  await updateAdminPayoutSettings(
    {
      body: {
        shared: { minimumBalanceReserveMinor: 5000000 },
      },
    },
    res,
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.shared.minimumBalanceReserveMinor, 5000000);
  assert.ok(res.body.domainsUpdated.includes("shared"));
  assert.equal(finDoc.saved, true);
});

test("testAdminPaystackConnection reports balance reserve state and handles errors gracefully", async () => {
  FinanceSettings.getSingleton = async () =>
    makeDoc({
      paystack: {
        transfersAndWebhooks: { minimumBalanceReserveMinor: 500000 },
      },
    });

  paymentModule.getPaymentGateway = () => ({
    getBalance: async () => [{ currency: "NGN", balance: 400000 }],
  });
  const okRes = makeRes();
  await testAdminPaystackConnection({}, okRes);
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.body.data.connected, true);
  assert.equal(okRes.body.data.belowReserveFloor, true);
  assert.equal(okRes.body.data.reserveMinor, 500000);

  paymentModule.getPaymentGateway = () => ({
    getBalance: async () => {
      throw Object.assign(new Error("Unauthorized"), {
        response: { data: { message: "Invalid key" } },
      });
    },
  });
  const errRes = makeRes();
  await testAdminPaystackConnection({}, errRes);
  assert.equal(errRes.statusCode, 200);
  assert.equal(errRes.body.data.connected, false);
  assert.equal(errRes.body.data.errorMessage, "Invalid key");

  paymentModule.getPaymentGateway = origGetPaymentGateway;
  adminAudit.recordAdminAction = origRecord;
});
