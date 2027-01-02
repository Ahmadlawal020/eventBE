const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const cloudinary = require("../utils/cloudinary");
const {
  decodeReceiptBase64,
  uploadManagementReceipt,
  getSignedReceiptUrl,
} = require("../services/management/settlementReceipt.service");

const EventBooking = require("../models/client/eventBooking.schema");
const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
const VenueRescheduleCheckout = require("../models/client/venueRescheduleCheckout.schema");
const VenuePayout = require("../models/client/venuePayout.schema");
const EventPayout = require("../models/client/eventPayout.schema");
const UserEventTicket = require("../models/client/userEventTicket.schema");
const ReferralEarning = require("../models/client/referralEarning.schema");
const ReferralPayout = require("../models/client/referralPayout.schema");
const ReferralPolicy = require("../models/management/referralPolicy.schema");
const EventRefund = require("../models/client/eventRefund.schema");
const EventCenterRefund = require("../models/client/eventCenterRefund.schema");
const User = require("../models/client/user.schema");

const {
  computeManagementAccountingSummary,
  formatAccountingSummaryCsv,
} = require("../services/management/accountingSummary.service");
const {
  computePaystackSettlementSummary,
} = require("../services/management/paystackSettlementSummary.service");
const {
  requestReferralPayout,
  getUserReferralPayoutReceipt,
} = require("../services/referral.service");

// Valid 1x1 PNG bytes
const VALID_PNG_BASE64 =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("decodeReceiptBase64 accepts valid PNG/JPEG/WebP magic bytes and rejects non-images", () => {
  const parsed = decodeReceiptBase64(VALID_PNG_BASE64);
  assert.equal(parsed.format, "png");
  assert.ok(parsed.bytes > 8);
  assert.ok(parsed.dataUri.startsWith("data:image/png;base64,"));

  const fakeText = Buffer.from("not-an-image-payload").toString("base64");
  assert.throws(
    () => decodeReceiptBase64(fakeText),
    (err) => err && err.status === 400,
  );
  assert.throws(
    () => decodeReceiptBase64(""),
    (err) => err && err.status === 400,
  );
});

test("uploadManagementReceipt uploads as authenticated Cloudinary asset and signs private download URL", async (t) => {
  const origConfig = cloudinary.config;
  const origUpload = cloudinary.uploader.upload;
  const origPrivateUrl = cloudinary.utils.private_download_url;

  let uploadedOptions = null;
  cloudinary.config = () => ({
    cloud_name: "demo-cloud",
    api_key: "key-123",
    api_secret: "secret-456",
  });
  cloudinary.uploader.upload = async (_uri, opts) => {
    uploadedOptions = opts;
    return { public_id: opts.public_id, format: "png" };
  };
  cloudinary.utils.private_download_url = (publicId, format, opts) =>
    `https://res.cloudinary.com/demo-cloud/image/authenticated/${publicId}.${format}?exp=${opts.expires_at}`;

  t.after(() => {
    cloudinary.config = origConfig;
    cloudinary.uploader.upload = origUpload;
    cloudinary.utils.private_download_url = origPrivateUrl;
  });

  const receipt = await uploadManagementReceipt(VALID_PNG_BASE64, "management-receipts/test");
  assert.equal(uploadedOptions.type, "authenticated");
  assert.equal(uploadedOptions.resource_type, "image");
  assert.ok(receipt.publicId.startsWith("management-receipts/test/"));
  assert.equal(receipt.format, "png");
  assert.ok(receipt.uploadedAt instanceof Date);

  const signed = getSignedReceiptUrl(receipt, 300);
  assert.ok(signed.includes("/image/authenticated/"));
  assert.ok(signed.includes(receipt.publicId));
});

test("requestReferralPayout enforces linked bank account & available balance, and getUserReferralPayoutReceipt signs receipt", async (t) => {
  const userId = new mongoose.Types.ObjectId();
  const payoutId = new mongoose.Types.ObjectId();

  const origFindById = User.findById;
  const origEarnAgg = ReferralEarning.aggregate;
  const origPayoutAgg = ReferralPayout.aggregate;
  const origPayoutExists = ReferralPayout.exists;
  const origPayoutCreate = ReferralPayout.create;
  const origPayoutFindOne = ReferralPayout.findOne;
  const origPolicyFindOne = ReferralPolicy.findOne;
  const origPolicyFind = ReferralPolicy.find;
  const origPrivateUrl = cloudinary.utils.private_download_url;

  const globalPolicy = {
    key: "GLOBAL",
    scope: "GLOBAL",
    version: 1,
    revisions: [
      {
        version: 1,
        effectiveAt: new Date(0),
        commissionPercentage: 5,
        duration: { value: 90, unit: "DAYS" },
        entryWindow: { value: 14, unit: "DAYS" },
        minPayoutMinor: 500000,
        status: "ACTIVE",
        userIds: [],
        priority: 0,
      },
    ],
  };

  t.after(() => {
    User.findById = origFindById;
    ReferralEarning.aggregate = origEarnAgg;
    ReferralPayout.aggregate = origPayoutAgg;
    ReferralPayout.exists = origPayoutExists;
    ReferralPayout.create = origPayoutCreate;
    ReferralPayout.findOne = origPayoutFindOne;
    ReferralPolicy.findOne = origPolicyFindOne;
    ReferralPolicy.find = origPolicyFind;
    cloudinary.utils.private_download_url = origPrivateUrl;
  });

  ReferralPolicy.findOne = () => ({ lean: async () => globalPolicy });
  ReferralPolicy.find = () => ({ lean: async () => [globalPolicy] });

  // 1. Rejects when no bank account connected
  User.findById = () => ({
    select: () => ({
      lean: async () => ({ _id: userId, isActive: true, referralBankDetails: null }),
    }),
  });
  await assert.rejects(
    () => requestReferralPayout(String(userId), { amount: 2000 }),
    (err) => err && err.statusCode === 400,
  );

  // 2. Creates REQUESTED payout within unreserved balance (15,000 earned - 5,000 paid = 10,000 available)
  User.findById = () => ({
    select: () => ({
      lean: async () => ({
        _id: userId,
        isActive: true,
        referralBankDetails: {
          bankName: "GTBank",
          bankCode: "058",
          accountName: "Ada Lovelace",
          accountNumber: "0123456789",
        },
      }),
    }),
  });
  ReferralEarning.aggregate = async () => [{ totalEarned: 15000 }];
  ReferralPayout.aggregate = async () => [{ reserved: 5000 }];
  ReferralPayout.exists = async () => null;

  let createdPayload = null;
  ReferralPayout.create = async (doc) => {
    createdPayload = doc;
    return { _id: payoutId, ...doc };
  };

  // Exceeding available balance fails closed (409)
  await assert.rejects(
    () => requestReferralPayout(String(userId), { amount: 12000 }),
    (err) => err && err.statusCode === 409,
  );

  const created = await requestReferralPayout(String(userId), {
    amount: 7500,
    notes: "Monthly affiliate withdrawal",
  });
  assert.equal(created.amount, 7500);
  assert.equal(createdPayload.status, "REQUESTED");
  assert.equal(createdPayload.bankDetails.accountNumber, "0123456789");

  // 3. Referrer can fetch signed receipt URL once settled
  cloudinary.utils.private_download_url = (publicId, format) =>
    `https://signed.example/${publicId}.${format}`;
  ReferralPayout.findOne = () => ({
    select: () => ({
      lean: async () => ({
        _id: payoutId,
        referrer: userId,
        amount: 7500,
        currency: "NGN",
        settlementReference: "NIP-REF-9981",
        receipt: {
          publicId: "management-receipts/referral-payouts/abc",
          format: "png",
          uploadedAt: new Date("2026-11-27T00:00:00Z"),
        },
      }),
    }),
  });

  const receiptView = await getUserReferralPayoutReceipt(String(userId), String(payoutId));
  assert.equal(receiptView.settlementReference, "NIP-REF-9981");
  assert.equal(
    receiptView.url,
    "https://signed.example/management-receipts/referral-payouts/abc.png",
  );
});

test("computeManagementAccountingSummary calculates exact Net Management Revenue and manual payables", async (t) => {
  const originals = {
    eb: EventBooking.aggregate,
    ecb: EventCenterBooking.aggregate,
    vrc: VenueRescheduleCheckout.aggregate,
    vp: VenuePayout.aggregate,
    ep: EventPayout.aggregate,
    epFind: EventPayout.find,
    uet: UserEventTicket.aggregate,
    re: ReferralEarning.aggregate,
    rp: ReferralPayout.aggregate,
    er: EventRefund.aggregate,
    ecr: EventCenterRefund.aggregate,
  };
  t.after(() => {
    EventBooking.aggregate = originals.eb;
    EventCenterBooking.aggregate = originals.ecb;
    VenueRescheduleCheckout.aggregate = originals.vrc;
    VenuePayout.aggregate = originals.vp;
    EventPayout.aggregate = originals.ep;
    EventPayout.find = originals.epFind;
    UserEventTicket.aggregate = originals.uet;
    ReferralEarning.aggregate = originals.re;
    ReferralPayout.aggregate = originals.rp;
    EventRefund.aggregate = originals.er;
    EventCenterRefund.aggregate = originals.ecr;
  });

  EventPayout.find = () => ({ select: () => ({ lean: async () => [] }) });

  let ebCall = 0;
  EventBooking.aggregate = async () => {
    ebCall += 1;
    if (ebCall === 1) {
      // Earned event orders: 200,000 NGN GMV (20,000,000 kobo), 20,000 NGN platform fee, 180,000 organiser share
      return [
        {
          _id: "NGN",
          count: 4,
          grossMinor: 20_000_000,
          platformFeeMinor: 2_000_000,
          gatewayFeeMinor: 0,
          organiserShareMinor: 18_000_000,
        },
      ];
    }
    if (ebCall === 2) {
      // Retained non-refundable platform fees on cancelled / refunded event orders
      return [];
    }
    if (ebCall === 3) {
      // Platform-held manual event refunds: 15,000 NGN pending, 5,000 NGN settled
      return [
        {
          _id: "NGN",
          pendingMinor: 1_500_000,
          pendingCount: 1,
          settledMinor: 500_000,
          settledCount: 1,
        },
      ];
    }
    // Unsynced active ESCROW EventBookings
    return [];
  };

  let ecbCall = 0;
  EventCenterBooking.aggregate = async () => {
    ecbCall += 1;
    if (ecbCall === 1) {
      // Earned venue bookings (major units): 500,000 GMV, 50,000 platform fee, 450,000 organiser share
      return [
        {
          _id: "NGN",
          count: 2,
          grossMajor: 500_000,
          platformFeeMajor: 50_000,
          organiserShareMajor: 450_000,
        },
      ];
    }
    if (ecbCall === 2) {
      // Escrow pending review (unearned): 100,000 NGN
      return [{ _id: "NGN", count: 1, escrowMajor: 100_000 }];
    }
    // Platform-held venue refunds: 40,000 pending, 25,000 settled
    return [
      {
        _id: "NGN",
        pendingMajor: 40_000,
        pendingCount: 1,
        settledMajor: 25_000,
        settledCount: 1,
      },
    ];
  };

  let vrcCall = 0;
  VenueRescheduleCheckout.aggregate = async () => {
    vrcCall += 1;
    if (vrcCall === 1) {
      // Reschedule upgrade: 30,000 GMV, 3,000 platform fee
      return [{ _id: "NGN", count: 1, grossMajor: 30_000, platformFeeMajor: 3_000 }];
    }
    return [];
  };

  ReferralEarning.aggregate = async () => [
    { _id: "NGN", accrued: 12_000, pending: 2_500 },
  ];
  ReferralPayout.aggregate = async () => [
    { _id: "NGN", paidAmount: 5_000, paidCount: 1, requestedAmount: 4_000, requestedCount: 1 },
  ];
  VenuePayout.aggregate = async () => [
    {
      _id: "NGN",
      settledMinor: 30_000_000, // 300,000 settled
      settledCount: 1,
      unpaidMinor: 15_000_000, // 150,000 unpaid
      unpaidCount: 1,
    },
  ];
  EventPayout.aggregate = async () => [];
  UserEventTicket.aggregate = async () => [];
  EventRefund.aggregate = async () => [];
  EventCenterRefund.aggregate = async () => [];

  const summary = await computeManagementAccountingSummary();
  assert.equal(summary.settlementMode, "MANUAL_RECEIPT_LEDGER");
  const ngn = summary.currencies.find((c) => c.currency === "NGN");
  assert.ok(ngn);

  // Total GMV = 200,000 + 500,000 + 30,000 = 730,000 (excludes 100,000 escrow)
  assert.equal(ngn.totalGmv, 730_000);
  // Gross Platform Revenue = 20,000 + 50,000 + 3,000 = 73,000
  assert.equal(ngn.grossPlatformRevenue, 73_000);
  // Referral Expense = 12,000 -> Net Management Revenue = 73,000 - 12,000 = 61,000
  assert.equal(ngn.referralCommissionAccrued, 12_000);
  assert.equal(ngn.netManagementRevenue, 61_000);
  // Referral Unpaid Liability = 12,000 - 5,000 = 7,000
  assert.equal(ngn.referralUnpaidLiability, 7_000);
  // Platform Manual Refunds Pending = 15,000 + 40,000 = 55,000
  assert.equal(ngn.platformManualRefundsPending, 55_000);
  // Total Management Payables Outstanding = 150,000 (venue) + 7,000 (referral) + 55,000 (refunds) = 212,000
  assert.equal(ngn.totalManagementPayablesOutstanding, 212_000);
  assert.equal(ngn.escrowPendingReviewAmount, 100_000);

  const csv = formatAccountingSummaryCsv(summary);
  assert.ok(csv.includes("Net Management Platform Revenue"));
  assert.ok(csv.includes("61000.00"));
});

test("computeManagementAccountingSummary includes unpaid and frozen EventPayout escrow liabilities", async (t) => {
  const originals = {
    eb: EventBooking.aggregate,
    ecb: EventCenterBooking.aggregate,
    vrc: VenueRescheduleCheckout.aggregate,
    vp: VenuePayout.aggregate,
    ep: EventPayout.aggregate,
    epFind: EventPayout.find,
    uet: UserEventTicket.aggregate,
    re: ReferralEarning.aggregate,
    rp: ReferralPayout.aggregate,
    er: EventRefund.aggregate,
    ecr: EventCenterRefund.aggregate,
  };
  t.after(() => {
    EventBooking.aggregate = originals.eb;
    EventCenterBooking.aggregate = originals.ecb;
    VenueRescheduleCheckout.aggregate = originals.vrc;
    VenuePayout.aggregate = originals.vp;
    EventPayout.aggregate = originals.ep;
    EventPayout.find = originals.epFind;
    UserEventTicket.aggregate = originals.uet;
    ReferralEarning.aggregate = originals.re;
    ReferralPayout.aggregate = originals.rp;
    EventRefund.aggregate = originals.er;
    EventCenterRefund.aggregate = originals.ecr;
  });

  EventPayout.find = () => ({ select: () => ({ lean: async () => [] }) });
  EventBooking.aggregate = async () => [];
  EventCenterBooking.aggregate = async () => [];
  VenueRescheduleCheckout.aggregate = async () => [];
  VenuePayout.aggregate = async () => [];
  UserEventTicket.aggregate = async () => [];
  ReferralEarning.aggregate = async () => [];
  ReferralPayout.aggregate = async () => [];
  EventRefund.aggregate = async () => [];
  EventCenterRefund.aggregate = async () => [];
  EventPayout.aggregate = async () => [
    {
      _id: "NGN",
      settledMinor: 500_000, // 5,000
      settledCount: 1,
      unpaidMinor: 300_000, // 3,000 (2,000 ready + 1,000 frozen)
      unpaidCount: 2,
      frozenMinor: 100_000, // 1,000 frozen
      frozenCount: 1,
    },
  ];

  const summary = await computeManagementAccountingSummary();
  const ngn = summary.currencies.find((c) => c.currency === "NGN");
  assert.equal(ngn.eventPayoutsSettled, 5_000);
  assert.equal(ngn.eventPayoutsSettledCount, 1);
  assert.equal(ngn.eventPayoutsUnpaidLiability, 3_000);
  assert.equal(ngn.eventPayoutsUnpaidCount, 2);
  assert.equal(ngn.eventPayoutsFrozenAmount, 1_000);
  assert.equal(ngn.eventPayoutsFrozenCount, 1);
  assert.equal(ngn.totalManagementPayablesOutstanding, 3_000);

  const csv = formatAccountingSummaryCsv(summary);
  assert.ok(csv.includes("Event Payouts Frozen"));
  assert.ok(csv.includes("1000.00"));
});

test("computeManagementAccountingSummary tracks retained fees on partially refunded orders, zero on fully refunded, and gateway fees", async (t) => {
  const originals = {
    eb: EventBooking.aggregate,
    ecb: EventCenterBooking.aggregate,
    vrc: VenueRescheduleCheckout.aggregate,
    vp: VenuePayout.aggregate,
    ep: EventPayout.aggregate,
    epFind: EventPayout.find,
    uet: UserEventTicket.aggregate,
    re: ReferralEarning.aggregate,
    rp: ReferralPayout.aggregate,
    er: EventRefund.aggregate,
    ecr: EventCenterRefund.aggregate,
  };
  t.after(() => {
    EventBooking.aggregate = originals.eb;
    EventCenterBooking.aggregate = originals.ecb;
    VenueRescheduleCheckout.aggregate = originals.vrc;
    VenuePayout.aggregate = originals.vp;
    EventPayout.aggregate = originals.ep;
    EventPayout.find = originals.epFind;
    UserEventTicket.aggregate = originals.uet;
    ReferralEarning.aggregate = originals.re;
    ReferralPayout.aggregate = originals.rp;
    EventRefund.aggregate = originals.er;
    EventCenterRefund.aggregate = originals.ecr;
  });

  EventPayout.find = () => ({ select: () => ({ lean: async () => [] }) });

  // Helper to evaluate the exact retained-fee MongoDB expressions in JS for unit verification
  const evalRetained = (doc) => {
    const platformFeeMinor =
      doc.platformFeeAmount ?? (doc.buyerFeeAmount || 0) + (doc.organiserFeeAmount || 0);
    const refundedMinor =
      doc.paymentStatus === "REFUNDED"
        ? doc.refund?.amountMinor > 0
          ? doc.refund.amountMinor
          : doc.totalAmount
        : doc.refund?.amountMinor || 0;
    return Math.min(platformFeeMinor, Math.max(0, doc.totalAmount - refundedMinor));
  };

  assert.equal(
    evalRetained({
      totalAmount: 115000,
      platformFeeAmount: 15000,
      paymentStatus: "REFUNDED",
      refund: { amountMinor: 100000 },
    }),
    15000,
  );
  assert.equal(
    evalRetained({
      totalAmount: 115000,
      platformFeeAmount: 15000,
      paymentStatus: "REFUNDED",
      refund: { amountMinor: 115000 },
    }),
    0,
  );
  assert.equal(
    evalRetained({
      totalAmount: 115000,
      platformFeeAmount: 15000,
      paymentStatus: "REFUNDED",
      refund: {},
    }),
    0,
  );

  let ebCall = 0;
  EventBooking.aggregate = async (pipeline) => {
    ebCall += 1;
    if (ebCall === 1) return [];
    if (ebCall === 2) {
      // Verify pipeline contains retained fee computation
      assert.ok(Array.isArray(pipeline) && pipeline.length === 4);
      // 1 partially refunded order: ₦150 retained fee, ₦17.25 gateway fee
      return [
        {
          _id: "NGN",
          count: 1,
          retainedFeeMinor: 15000,
          gatewayFeeMinor: 1725,
        },
      ];
    }
    return [];
  };
  EventCenterBooking.aggregate = async () => [];
  VenueRescheduleCheckout.aggregate = async () => [];
  VenuePayout.aggregate = async () => [];
  EventPayout.aggregate = async () => [];
  UserEventTicket.aggregate = async () => [];
  ReferralEarning.aggregate = async () => [];
  ReferralPayout.aggregate = async () => [];
  EventRefund.aggregate = async () => [];
  EventCenterRefund.aggregate = async () => [];

  const summary = await computeManagementAccountingSummary();
  const ngn = summary.currencies.find((c) => c.currency === "NGN");
  assert.equal(ngn.eventRetainedFeesOnCancelled, 150);
  assert.equal(ngn.eventRetainedFeesOnCancelledCount, 1);
  assert.equal(ngn.grossPlatformRevenue, 150);
  assert.equal(ngn.eventGatewayFees, 17.25);
  assert.equal(ngn.totalGatewayFees, 17.25);
  assert.equal(ngn.netManagementRevenueBeforeGatewayFees, 150);
  assert.equal(ngn.netManagementRevenue, 132.75);

  const csv = formatAccountingSummaryCsv(summary);
  assert.ok(csv.includes("Retained Event Platform Fees (Cancelled/Refunded)"));
  assert.ok(csv.includes("Gateway Processing Fees"));
  assert.ok(csv.includes("132.75"));
});

test("computePaystackSettlementSummary calculates unsettled collections, fees, refund deductions, and next T+1 settlement", async () => {
  const mockGateway = {
    getBalance: async () => [{ currency: "NGN", balance: 0 }],
    listSettlements: async () => [
      {
        id: 6864430,
        status: "success",
        settlement_date: "2025-01-27T00:00:00.000Z",
        total_processed: 30000,
        total_fees: 450,
        total_amount: 29550,
        effective_amount: 29550,
        deductions: 0,
        currency: "NGN",
      },
    ],
    listTransactions: async () => [
      {
        id: 1,
        reference: "MNB_ORD_1",
        status: "success",
        channel: "bank_transfer",
        amount: 115000,
        fees: 1725,
        currency: "NGN",
        paid_at: "2026-12-27T08:41:48.000Z",
        fees_split: null,
      },
      {
        id: 2,
        reference: "MNB_ORD_2",
        status: "reversed",
        channel: "bank_transfer",
        amount: 115000,
        fees: 1725,
        currency: "NGN",
        paid_at: "2026-12-27T09:16:41.000Z",
        fees_split: null,
      },
      {
        id: 3,
        reference: "OLD_SETTLED_TX",
        status: "success",
        channel: "card",
        amount: 10000,
        fees: 150,
        currency: "NGN",
        paid_at: "2025-01-26T10:00:00.000Z",
        fees_split: null,
      },
    ],
    listAllRefunds: async () => [
      {
        id: 19799467,
        status: "processed",
        amount: 100000,
        deducted_amount: 0,
        currency: "NGN",
        refunded_at: "2026-12-27T10:17:10.000Z",
        createdAt: "2026-12-27T09:50:01.000Z",
      },
    ],
  };

  const summary = await computePaystackSettlementSummary({ gateway: mockGateway });
  assert.equal(summary.provider, "paystack");
  const ngn = summary.currencies.find((c) => c.currency === "NGN");
  assert.ok(ngn);
  assert.equal(ngn.availableTransferBalance, 0);
  assert.equal(ngn.unsettledTransactionCount, 2);
  assert.equal(ngn.unsettledGrossCollected, 2300);
  assert.equal(ngn.unsettledPaystackFees, 34.5);
  assert.equal(ngn.unsettledMerchantNet, 2265.5);
  assert.equal(ngn.pendingRefundsCount, 1);
  assert.equal(ngn.pendingRefundDeductions, 1000);
  assert.equal(ngn.estimatedNextSettlement, 1265.5);
  assert.equal(ngn.lastSettlement.effectiveAmount, 295.5);
});

test("computeManagementAccountingSummary offsets buyerPaidGatewayFees against totalGatewayFees in netManagementRevenue", async (t) => {
  const originals = {
    eb: EventBooking.aggregate,
    ecb: EventCenterBooking.aggregate,
    vrc: VenueRescheduleCheckout.aggregate,
    vp: VenuePayout.aggregate,
    ep: EventPayout.aggregate,
    epFind: EventPayout.find,
    uet: UserEventTicket.aggregate,
    re: ReferralEarning.aggregate,
    rp: ReferralPayout.aggregate,
    er: EventRefund.aggregate,
    ecr: EventCenterRefund.aggregate,
  };
  t.after(() => {
    EventBooking.aggregate = originals.eb;
    EventCenterBooking.aggregate = originals.ecb;
    VenueRescheduleCheckout.aggregate = originals.vrc;
    VenuePayout.aggregate = originals.vp;
    EventPayout.aggregate = originals.ep;
    EventPayout.find = originals.epFind;
    UserEventTicket.aggregate = originals.uet;
    ReferralEarning.aggregate = originals.re;
    ReferralPayout.aggregate = originals.rp;
    EventRefund.aggregate = originals.er;
    EventCenterRefund.aggregate = originals.ecr;
  });

  EventPayout.find = () => ({ select: () => ({ lean: async () => [] }) });

  let ebCall = 0;
  EventBooking.aggregate = async () => {
    ebCall += 1;
    if (ebCall === 1) {
      return [
        {
          _id: "NGN",
          count: 1,
          grossMinor: 116_752, // ₦1,167.52 charged
          platformFeeMinor: 15_000, // ₦150.00 platform fee
          gatewayFeeMinor: 1_752, // ₦17.52 Paystack fee charged
          buyerGatewayFeeMinor: 1_752, // ₦17.52 absorbed by buyer
          organiserShareMinor: 100_000, // ₦1,000.00 organiser share
        },
      ];
    }
    return [];
  };
  let ecbCall = 0;
  EventCenterBooking.aggregate = async () => {
    ecbCall += 1;
    if (ecbCall === 1) {
      return [
        {
          _id: "NGN",
          count: 1,
          grossMajor: 11_776.65,
          platformFeeMajor: 1_500,
          gatewayFeeMinor: 27_665, // ₦276.65 Paystack fee charged
          buyerGatewayFeeMajor: 200, // ₦200.00 paid by buyer -> ₦76.65 platform absorbed
          organiserShareMajor: 10_000,
        },
      ];
    }
    return [];
  };
  VenueRescheduleCheckout.aggregate = async () => [];
  VenuePayout.aggregate = async () => [];
  EventPayout.aggregate = async () => [];
  UserEventTicket.aggregate = async () => [];
  ReferralEarning.aggregate = async () => [{ _id: "NGN", accrued: 7.5, pending: 0 }];
  ReferralPayout.aggregate = async () => [];
  EventRefund.aggregate = async () => [];
  EventCenterRefund.aggregate = async () => [];

  const summary = await computeManagementAccountingSummary();
  const ngn = summary.currencies.find((c) => c.currency === "NGN");
  assert.ok(ngn);
  assert.equal(ngn.grossPlatformRevenue, 1650);
  assert.equal(ngn.totalGatewayFees, 294.17);
  assert.equal(ngn.buyerPaidGatewayFees, 217.52);
  assert.equal(ngn.platformAbsorbedGatewayFees, 76.65);
  assert.equal(ngn.netManagementRevenue, 1565.85); // 1650 - 7.50 - 76.65

  const csv = formatAccountingSummaryCsv(summary);
  assert.ok(csv.includes("Buyer-Paid Gateway Fees"));
  assert.ok(csv.includes("Platform-Absorbed Gateway Fees"));
  assert.ok(csv.includes("217.52"));
  assert.ok(csv.includes("76.65"));
});

test("computePaystackSettlementSummary separates processing settlement and uses listSettlementTransactions", async () => {
  const mockGateway = {
    getBalance: async () => [{ currency: "NGN", balance: 0 }],
    listSettlements: async () => [
      {
        id: 13043178,
        status: "processing",
        settlement_date: "2026-12-28T00:00:00.000Z",
        total_processed: 230000,
        total_fees: 3450,
        total_amount: 226550,
        effective_amount: 126550,
        deductions: 100000,
        currency: "NGN",
      },
      {
        id: 6864430,
        status: "success",
        settlement_date: "2025-01-27T00:00:00.000Z",
        total_processed: 30000,
        total_fees: 450,
        total_amount: 29550,
        effective_amount: 29550,
        deductions: 0,
        currency: "NGN",
      },
    ],
    listSettlementTransactions: async (settlementId) => {
      if (settlementId === 13043178) {
        return [
          { id: 6902510241, reference: "MNB_ORD_7a6131" },
          { id: 6902424515, reference: "MNB_ORD_6d69fe" },
        ];
      }
      return [];
    },
    listTransactions: async () => [
      {
        id: 6904995665,
        reference: "MNB_ORD_4d0726",
        status: "success",
        channel: "bank_transfer",
        amount: 11675,
        fees: 176,
        currency: "NGN",
        paid_at: "2026-12-28T06:59:26.000Z",
        fees_split: null,
      },
      {
        id: 6904925142,
        reference: "MNB_ORD_5dc3c6",
        status: "reversed",
        channel: "bank_transfer",
        amount: 11500,
        fees: 173,
        currency: "NGN",
        paid_at: "2026-12-28T06:20:29.000Z",
        fees_split: null,
      },
      {
        id: 6902510241,
        reference: "MNB_ORD_7a6131",
        status: "reversed",
        channel: "bank_transfer",
        amount: 115000,
        fees: 1725,
        currency: "NGN",
        paid_at: "2026-12-27T09:16:41.000Z",
        fees_split: null,
      },
      {
        id: 6902424515,
        reference: "MNB_ORD_6d69fe",
        status: "success",
        channel: "bank_transfer",
        amount: 115000,
        fees: 1725,
        currency: "NGN",
        paid_at: "2026-12-27T08:41:48.000Z",
        fees_split: null,
      },
      {
        // Within 2h timezone window before midnight and NOT in settlement #13043178 -> included
        id: 6909999999,
        reference: "MNB_ORD_BOUNDARY",
        status: "success",
        channel: "bank_transfer",
        amount: 10000,
        fees: 150,
        currency: "NGN",
        paid_at: "2026-12-27T23:30:00.000Z",
        fees_split: null,
      },
    ],
    listAllRefunds: async () => [
      {
        id: 19806902,
        status: "processed",
        amount: 10000,
        deducted_amount: 0,
        fully_deducted: 0,
        currency: "NGN",
      },
      {
        id: 19799467,
        status: "processed",
        amount: 100000,
        deducted_amount: 100000,
        fully_deducted: 1,
        currency: "NGN",
      },
    ],
  };

  const summary = await computePaystackSettlementSummary({ gateway: mockGateway });
  const ngn = summary.currencies.find((c) => c.currency === "NGN");
  assert.ok(ngn);
  assert.equal(ngn.processingSettlements.length, 1);
  assert.equal(ngn.processingSettlementTotal, 1265.5);
  assert.equal(ngn.lastSettlement.id, 6864430);
  // Unsettled = 4d0726 (116.75 - 1.76 = 114.99) + 5dc3c6 (115 - 1.73 = 113.27) + boundary (100 - 1.50 = 98.50) = 326.76
  assert.equal(ngn.unsettledTransactionCount, 3);
  assert.equal(ngn.unsettledMerchantNet, 326.76);
  assert.equal(ngn.pendingRefundsCount, 1);
  assert.equal(ngn.pendingRefundDeductions, 100);
  // Next settlement = 326.76 - 100 = 226.76; total incoming = 1265.50 + 226.76 = 1492.26
  assert.equal(ngn.estimatedNextSettlement, 226.76);
  assert.equal(ngn.totalIncomingFromPaystack, 1492.26);
});

test("computeManagementAccountingSummary rolls unsynced active ESCROW bookings and missingGatewayFeeCount, ignoring SPLIT gateway fees", async (t) => {
  const originals = {
    eb: EventBooking.aggregate,
    ecb: EventCenterBooking.aggregate,
    vrc: VenueRescheduleCheckout.aggregate,
    vp: VenuePayout.aggregate,
    ep: EventPayout.aggregate,
    epFind: EventPayout.find,
    uet: UserEventTicket.aggregate,
    re: ReferralEarning.aggregate,
    rp: ReferralPayout.aggregate,
    er: EventRefund.aggregate,
    ecr: EventCenterRefund.aggregate,
  };
  t.after(() => {
    EventBooking.aggregate = originals.eb;
    EventCenterBooking.aggregate = originals.ecb;
    VenueRescheduleCheckout.aggregate = originals.vrc;
    VenuePayout.aggregate = originals.vp;
    EventPayout.aggregate = originals.ep;
    EventPayout.find = originals.epFind;
    UserEventTicket.aggregate = originals.uet;
    ReferralEarning.aggregate = originals.re;
    ReferralPayout.aggregate = originals.rp;
    EventRefund.aggregate = originals.er;
    EventCenterRefund.aggregate = originals.ecr;
  });

  const trackedId = new mongoose.Types.ObjectId();
  EventPayout.find = () => ({
    select: () => ({
      lean: async () => [{ bookingIds: [trackedId] }],
    }),
  });

  let ebCall = 0;
  EventBooking.aggregate = async (pipeline) => {
    ebCall += 1;
    if (ebCall === 1) {
      // Confirm pipeline guards gatewayFeeMinor & buyerGatewayFeeMinor against SPLIT
      const groupStage = pipeline.find((s) => s.$group)?.$group;
      assert.ok(groupStage.gatewayFeeMinor.$sum.$cond);
      assert.ok(groupStage.buyerGatewayFeeMinor.$sum.$cond);
      assert.ok(groupStage.missingGatewayFeeCount);
      return [
        {
          _id: "NGN",
          count: 1,
          grossMinor: 115_000,
          platformFeeMinor: 15_000,
          gatewayFeeMinor: 0,
          buyerGatewayFeeMinor: 0,
          missingGatewayFeeCount: 1,
          organiserShareMinor: 100_000,
        },
      ];
    }
    if (ebCall === 2) {
      return [
        {
          _id: "NGN",
          count: 1,
          retainedFeeMinor: 15_000,
          gatewayFeeMinor: 176,
          buyerGatewayFeeMinor: 175,
          missingGatewayFeeCount: 1,
        },
      ];
    }
    if (ebCall === 3) {
      return [];
    }
    // Call 4: unsynced active ESCROW bookings
    const matchStage = pipeline.find((s) => s.$match)?.$match;
    assert.equal(matchStage.settlementModel, "ESCROW");
    assert.equal(matchStage._id.$nin.length, 1);
    return [{ _id: "NGN", count: 1, amountMinor: 100_000 }];
  };
  EventCenterBooking.aggregate = async () => [];
  VenueRescheduleCheckout.aggregate = async () => [];
  VenuePayout.aggregate = async () => [];
  EventPayout.aggregate = async () => [];
  UserEventTicket.aggregate = async () => [];
  ReferralEarning.aggregate = async () => [];
  ReferralPayout.aggregate = async () => [];
  EventRefund.aggregate = async () => [];
  EventCenterRefund.aggregate = async () => [];

  const summary = await computeManagementAccountingSummary();
  const ngn = summary.currencies.find((c) => c.currency === "NGN");
  assert.equal(ngn.missingGatewayFeeCount, 2);
  assert.equal(ngn.eventEscrowUnsyncedAmount, 1000);
  assert.equal(ngn.eventEscrowUnsyncedCount, 1);
  assert.equal(ngn.eventPayoutsUnpaidLiability, 1000);
  assert.equal(ngn.eventPayoutsUnpaidCount, 1);
  assert.equal(ngn.totalManagementPayablesOutstanding, 1000);
  assert.equal(ngn.netManagementRevenue, 299.99); // 300 + 1.75 - 1.76
});

test("initiateVenuePayoutTransfer and finalizeVenuePayoutTransfer settle venue payout via Paystack OTP", async (t) => {
  const {
    initiateVenuePayoutTransfer,
    finalizeVenuePayoutTransfer,
  } = require("../services/venuePayout.service");
  const EventCenterBooking = require("../models/client/eventCenterBooking.schema");

  const payoutId = new mongoose.Types.ObjectId();
  const bookingId = new mongoose.Types.ObjectId();
  const organiserId = new mongoose.Types.ObjectId();
  const actorId = new mongoose.Types.ObjectId();

  const payoutDoc = {
    _id: payoutId,
    booking: bookingId,
    organiser: organiserId,
    reference: `venue-${bookingId}`,
    amountMinor: 2500000,
    currency: "NGN",
    destination: {
      bankName: "GTBank",
      bankCode: "058",
      accountName: "Venue Host",
      accountNumber: "0123456789",
    },
    recipientCode: null,
    status: "READY",
    save: async function () {
      return this;
    },
  };

  const origPayoutFindById = VenuePayout.findById;
  const origBookingFindById = EventCenterBooking.findById;
  t.after(() => {
    VenuePayout.findById = origPayoutFindById;
    EventCenterBooking.findById = origBookingFindById;
  });

  VenuePayout.findById = () => ({
    select: async () => payoutDoc,
  });
  EventCenterBooking.findById = () => ({
    select: () => ({
      lean: async () => ({
        status: "CONFIRMED",
        paymentStatus: "COMPLETED",
        paymentResolutionRequired: false,
        refund: null,
      }),
    }),
  });

  let transferArgs = null;
  let finalizeArgs = null;
  const gateway = {
    createTransferRecipient: async (args) => {
      assert.equal(args.accountNumber, "0123456789");
      assert.equal(args.bankCode, "058");
      return { recipient_code: "RCP_venue_1" };
    },
    transferToOrganiser: async (args) => {
      transferArgs = args;
      return { transfer_code: "TRF_venue_1", status: "otp" };
    },
    finalizeTransfer: async (args) => {
      finalizeArgs = args;
      return { transfer_code: "TRF_venue_1", status: "success" };
    },
  };

  const initRes = await initiateVenuePayoutTransfer(String(payoutId), {
    actorId,
    gateway,
  });
  assert.equal(initRes.requiresOtp, true);
  assert.equal(initRes.transferCode, "TRF_venue_1");
  assert.equal(transferArgs.amount, 2500000);
  assert.equal(transferArgs.recipient, "RCP_venue_1");
  assert.match(transferArgs.reference, /^vnpay_[a-z0-9_]+$/);
  assert.equal(payoutDoc.status, "PENDING");
  assert.equal(payoutDoc.providerStatus, "otp");

  const finalRes = await finalizeVenuePayoutTransfer(String(payoutId), {
    otp: "654321",
    actorId,
    gateway,
  });
  assert.deepEqual(finalizeArgs, { transferCode: "TRF_venue_1", otp: "654321" });
  assert.equal(finalRes.payout.status, "SUCCESS");
  assert.equal(finalRes.payout.settlementReference, transferArgs.reference);
  assert.ok(finalRes.payout.settledAt instanceof Date);
});

test("computeManagementAccountingSummary exposes complete throughput, ecosystem, organiser pipeline, referral, refund, and ratio metrics with inclusive toDate", async (t) => {
  const originals = {
    eb: EventBooking.aggregate,
    ecb: EventCenterBooking.aggregate,
    vrc: VenueRescheduleCheckout.aggregate,
    vp: VenuePayout.aggregate,
    ep: EventPayout.aggregate,
    epFind: EventPayout.find,
    uet: UserEventTicket.aggregate,
    re: ReferralEarning.aggregate,
    rp: ReferralPayout.aggregate,
    er: EventRefund.aggregate,
    ecr: EventCenterRefund.aggregate,
  };
  t.after(() => {
    EventBooking.aggregate = originals.eb;
    EventCenterBooking.aggregate = originals.ecb;
    VenueRescheduleCheckout.aggregate = originals.vrc;
    VenuePayout.aggregate = originals.vp;
    EventPayout.aggregate = originals.ep;
    EventPayout.find = originals.epFind;
    UserEventTicket.aggregate = originals.uet;
    ReferralEarning.aggregate = originals.re;
    ReferralPayout.aggregate = originals.rp;
    EventRefund.aggregate = originals.er;
    EventCenterRefund.aggregate = originals.ecr;
  });

  EventPayout.find = () => ({ select: () => ({ lean: async () => [] }) });

  let capturedToDate = null;
  let ebCall = 0;
  EventBooking.aggregate = async (pipeline) => {
    ebCall += 1;
    if (ebCall === 1) {
      capturedToDate = pipeline[0]?.$match?.createdAt?.$lte || null;
      return [
        {
          _id: "NGN",
          count: 5,
          grossMinor: 30_000_000, // 300,000
          onlineGrossMinor: 20_000_000, // 200,000
          onlineCount: 3,
          manualGrossMinor: 6_000_000, // 60,000
          manualCount: 1,
          merchantGrossMinor: 4_000_000, // 40,000
          merchantCount: 1,
          ticketsSoldCount: 12,
          platformFeeMinor: 3_000_000, // 30,000
          gatewayFeeMinor: 300_000, // 3,000
          buyerGatewayFeeMinor: 300_000, // 3,000
          organiserShareMinor: 27_000_000, // 270,000
          splitOrganiserShareMinor: 9_000_000, // 90,000
          manualOrganiserShareMinor: 6_000_000, // 60,000
          escrowOrganiserShareMinor: 12_000_000, // 120,000
        },
      ];
    }
    if (ebCall === 2) {
      return [
        {
          _id: "NGN",
          count: 1,
          cancelledCount: 2,
          cancelledGrossMinor: 5_000_000, // 50,000
          cancelledOnlineGrossMinor: 4_000_000, // 40,000
          retainedFeeMinor: 500_000, // 5,000
          gatewayFeeMinor: 0,
          buyerGatewayFeeMinor: 0,
          missingGatewayFeeCount: 0,
        },
      ];
    }
    if (ebCall === 3) {
      return [{ _id: "NGN", pendingMinor: 1_000_000, pendingCount: 1, settledMinor: 2_000_000, settledCount: 1 }];
    }
    return [{ _id: "NGN", count: 1, amountMinor: 2_000_000 }]; // 20,000 unsynced escrow
  };

  let ecbCall = 0;
  EventCenterBooking.aggregate = async () => {
    ecbCall += 1;
    if (ecbCall === 1) {
      return [
        {
          _id: "NGN",
          count: 2,
          grossMajor: 200_000,
          onlineGrossMajor: 150_000,
          onlineCount: 1,
          manualGrossMajor: 50_000,
          manualCount: 1,
          merchantGrossMajor: 0,
          merchantCount: 0,
          platformFeeMajor: 20_000,
          gatewayFeeMinor: 200_000, // 2,000
          buyerGatewayFeeMajor: 2_000,
          organiserShareMajor: 180_000,
          splitOrganiserShareMajor: 80_000,
          manualOrganiserShareMajor: 50_000,
          escrowOrganiserShareMajor: 50_000,
        },
      ];
    }
    if (ecbCall === 2) {
      return [{ _id: "NGN", count: 1, escrowMajor: 75_000 }];
    }
    return [
      {
        _id: "NGN",
        pendingMajor: 10_000,
        pendingCount: 1,
        settledMajor: 15_000,
        settledCount: 1,
        nonEarnedRefundGrossMajor: 25_000,
        nonEarnedRefundCount: 1,
      },
    ];
  };

  VenueRescheduleCheckout.aggregate = async () => [];
  ReferralEarning.aggregate = async () => [
    {
      _id: "NGN",
      accrued: 11_000,
      accruedCount: 3,
      pending: 2_000,
      pendingCount: 1,
      refundedAmount: 500,
      refundedCount: 1,
      eventAccrued: 7_000,
      venueAccrued: 4_000,
    },
  ];
  ReferralPayout.aggregate = async () => [
    {
      _id: "NGN",
      paidAmount: 4_000,
      paidCount: 1,
      requestedAmount: 3_000,
      requestedCount: 1,
      rejectedAmount: 1_000,
      rejectedCount: 1,
    },
  ];
  VenuePayout.aggregate = async () => [
    {
      _id: "NGN",
      settledMinor: 3_000_000, // 30,000
      settledCount: 1,
      unpaidMinor: 5_000_000, // 50,000
      unpaidCount: 3,
      holdingMinor: 2_000_000, // 20,000
      holdingCount: 1,
      readyMinor: 1_500_000, // 15,000
      readyCount: 1,
      processingMinor: 500_000, // 5,000
      processingCount: 1,
      frozenMinor: 500_000, // 5,000
      frozenCount: 1,
      needsAttentionMinor: 500_000, // 5,000
      needsAttentionCount: 1,
    },
  ];
  EventPayout.aggregate = async () => [
    {
      _id: "NGN",
      settledMinor: 4_000_000, // 40,000
      settledCount: 1,
      unpaidMinor: 6_000_000, // 60,000
      unpaidCount: 2,
      holdingMinor: 3_000_000, // 30,000
      holdingCount: 1,
      readyMinor: 1_000_000, // 10,000
      readyCount: 1,
      processingMinor: 0,
      processingCount: 0,
      frozenMinor: 1_000_000, // 10,000
      frozenCount: 1,
      needsAttentionMinor: 1_000_000, // 10,000
      needsAttentionCount: 1,
    },
  ];
  UserEventTicket.aggregate = async () => [];
  EventRefund.aggregate = async () => [
    { _id: "NGN", confirmedMinor: 500_000, confirmedCount: 1, openMinor: 300_000, openCount: 1 },
  ];
  EventCenterRefund.aggregate = async () => [
    { _id: "NGN", confirmedMinor: 200_000, confirmedCount: 1, openMinor: 100_000, openCount: 1 },
  ];

  const summary = await computeManagementAccountingSummary({
    fromDate: "2026-12-01",
    toDate: "2026-12-31",
  });
  assert.ok(capturedToDate instanceof Date);
  assert.equal(capturedToDate.toISOString(), "2026-12-31T23:59:59.999Z");

  const ngn = summary.currencies.find((c) => c.currency === "NGN");
  assert.ok(ngn);
  // Earned GMV = 300,000 + 200,000 = 500,000
  assert.equal(ngn.totalGmv, 500_000);
  // Total processed = 500,000 + 75,000 (escrow pending) + 50,000 (cancelled event) + 25,000 (non-earned venue) = 650,000
  assert.equal(ngn.totalMoneyProcessedThroughPlatform, 650_000);
  assert.equal(ngn.onlinePaystackVolume, 490_000); // 200k + 150k + 75k + 40k + 25k
  assert.equal(ngn.manualRecordedVolume, 110_000); // 60k + 50k
  assert.equal(ngn.merchantOutletVolume, 40_000);
  assert.equal(ngn.eventTicketsSoldCount, 12);

  // Ecosystem income = 270k + 180k + 11k = 461k
  assert.equal(ngn.totalMoneyHelpedPeopleMake, 461_000);
  assert.equal(ngn.organiserDirectSplitPaid, 170_000);
  assert.equal(ngn.organiserManualDirectCollected, 110_000);
  assert.equal(ngn.organiserEscrowPaidOut, 70_000);
  assert.equal(ngn.organiserEscrowCurrentlyOwed, 130_000); // 60k + 20k unsynced + 50k
  assert.equal(ngn.organiserEscrowHolding, 70_000); // 30k + 20k + 20k unsynced
  assert.equal(ngn.organiserEscrowReady, 25_000); // 10k + 15k
  assert.equal(ngn.organiserEscrowProcessing, 5_000);
  assert.equal(ngn.organiserEscrowFrozen, 15_000);
  assert.equal(ngn.organiserEscrowNeedsAttention, 15_000);

  // Referrals
  assert.equal(ngn.referralEventAccrued, 7_000);
  assert.equal(ngn.referralVenueAccrued, 4_000);
  assert.equal(ngn.referralUnpaidLiability, 7_000); // 11k - 4k
  assert.equal(ngn.referralUnrequestedBalance, 4_000); // 7k - 3k requested

  // Gross fees = 30k + 5k + 20k = 55k; net = 55k + 5k buyer - 5k gw - 11k ref = 44k
  assert.equal(ngn.grossPlatformRevenue, 55_000);
  assert.equal(ngn.netManagementRevenue, 44_000);
  assert.equal(ngn.effectiveTakeRatePercent, 11);
  assert.equal(ngn.netMarginPercent, 80);

  // Refunds & custodial obligations
  assert.equal(ngn.totalRefundsReturnedToCustomers, 42_000); // 20k + 15k + 5k + 2k
  assert.equal(ngn.totalRefundsPendingToCustomers, 24_000); // 10k + 10k + 3k + 1k
  assert.equal(ngn.totalCustodialObligations, 232_000); // 130k escrow + 7k ref + 20k manual refund + 75k review

  const csv = formatAccountingSummaryCsv(summary);
  assert.ok(csv.includes("Total Money Processed Through Platform"));
  assert.ok(csv.includes("650000.00"));
  assert.ok(csv.includes("Total Money Helped People Make"));
  assert.ok(csv.includes("461000.00"));
});

test("computeManagementAccountingSummary reconciles retained venue fees, gateway pass-through on refunds, mutually exclusive channels, and blended take/refund rates", async (t) => {
  const originals = {
    eb: EventBooking.aggregate,
    ecb: EventCenterBooking.aggregate,
    vrc: VenueRescheduleCheckout.aggregate,
    vp: VenuePayout.aggregate,
    ep: EventPayout.aggregate,
    epFind: EventPayout.find,
    uet: UserEventTicket.aggregate,
    re: ReferralEarning.aggregate,
    rp: ReferralPayout.aggregate,
    er: EventRefund.aggregate,
    ecr: EventCenterRefund.aggregate,
  };
  t.after(() => {
    EventBooking.aggregate = originals.eb;
    EventCenterBooking.aggregate = originals.ecb;
    VenueRescheduleCheckout.aggregate = originals.vrc;
    VenuePayout.aggregate = originals.vp;
    EventPayout.aggregate = originals.ep;
    EventPayout.find = originals.epFind;
    UserEventTicket.aggregate = originals.uet;
    ReferralEarning.aggregate = originals.re;
    ReferralPayout.aggregate = originals.rp;
    EventRefund.aggregate = originals.er;
    EventCenterRefund.aggregate = originals.ecr;
  });

  // 1. Direct formula check for retained platform fee & retained buyer gateway fee on refunds
  const evalRetainedWithGateway = ({ total, refunded, platformFee, buyerGateway }) => {
    const unrefunded = Math.max(0, total - refunded);
    const retainedBg = Math.min(buyerGateway, unrefunded);
    const retainedFee = Math.min(platformFee, Math.max(0, unrefunded - retainedBg));
    return { retainedFee, retainedBg };
  };
  assert.deepEqual(
    evalRetainedWithGateway({ total: 11676, refunded: 10000, platformFee: 1500, buyerGateway: 176 }),
    { retainedFee: 1500, retainedBg: 176 },
  );
  assert.deepEqual(
    evalRetainedWithGateway({ total: 11676, refunded: 11500, platformFee: 1500, buyerGateway: 176 }),
    { retainedFee: 0, retainedBg: 176 },
  );
  assert.deepEqual(
    evalRetainedWithGateway({ total: 11676, refunded: 11676, platformFee: 1500, buyerGateway: 176 }),
    { retainedFee: 0, retainedBg: 0 },
  );

  EventPayout.find = () => ({ select: () => ({ lean: async () => [] }) });

  // 2. Live-DB-equivalent Event + Event Center reconciliation with retained venue fees (₦48 + ₦15 = ₦63)
  let ebCall = 0;
  EventBooking.aggregate = async (pipeline) => {
    ebCall += 1;
    if (ebCall === 1) {
      // Confirm direct online channel excludes MERCHANT
      const group = pipeline.find((s) => s.$group)?.$group;
      assert.deepEqual(group.onlineGrossMinor.$sum.$cond[0].$not[0].$in[1], [
        "MANUAL",
        "COMP",
        "MERCHANT",
      ]);
      return [
        {
          _id: "NGN",
          count: 3,
          grossMinor: 105_078, // ₦1,050.78
          onlineGrossMinor: 105_078,
          onlineCount: 3,
          manualGrossMinor: 0,
          manualCount: 0,
          merchantGrossMinor: 0,
          merchantCount: 0,
          ticketsSoldCount: 5,
          platformFeeMinor: 13_500, // ₦135.00
          gatewayFeeMinor: 1_578, // ₦15.78
          buyerGatewayFeeMinor: 1_578, // ₦15.78
          organiserShareMinor: 90_000, // ₦900.00
        },
      ];
    }
    if (ebCall === 2) {
      assert.equal(pipeline.length, 4);
    }
    return [];
  };

  let ecbCall = 0;
  EventCenterBooking.aggregate = async (pipeline) => {
    ecbCall += 1;
    if (ecbCall === 1) {
      const group = pipeline.find((s) => s.$group)?.$group;
      assert.deepEqual(group.onlineGrossMajor.$sum.$cond[0].$not[0].$in[1], [
        "MANUAL",
        "COMP",
        "MERCHANT",
      ]);
      return [
        {
          _id: "NGN",
          count: 1,
          grossMajor: 116.76,
          onlineGrossMajor: 116.76,
          onlineCount: 1,
          manualGrossMajor: 0,
          manualCount: 0,
          merchantGrossMajor: 0,
          merchantCount: 0,
          platformFeeMajor: 15,
          gatewayFeeMinor: 176, // ₦1.76
          buyerGatewayFeeMajor: 1.76,
          organiserShareMajor: 100,
        },
      ];
    }
    if (ecbCall === 2) {
      // Confirm date filter is propagated to venueEscrowAgg
      const matchStage = pipeline.find((s) => s.$match)?.$match;
      assert.ok(matchStage.createdAt);
      return [];
    }
    return [
      {
        _id: "NGN",
        pendingMajor: 0,
        pendingCount: 0,
        settledMajor: 420,
        settledCount: 2,
        retainedFeeMajor: 63,
        retainedFeeCount: 2,
        gatewayFeeMinor: 737, // ₦7.37
        buyerGatewayFeeMajor: 7.37,
        missingGatewayFeeCount: 0,
        nonEarnedRefundGrossMajor: 490.37,
        nonEarnedRefundOnlineGrossMajor: 490.37,
        nonEarnedRefundManualGrossMajor: 0,
        nonEarnedRefundMerchantGrossMajor: 0,
        nonEarnedRefundCount: 2,
      },
    ];
  };

  VenueRescheduleCheckout.aggregate = async () => [];
  VenuePayout.aggregate = async () => [];
  EventPayout.aggregate = async () => [];
  UserEventTicket.aggregate = async () => [];
  ReferralEarning.aggregate = async () => [
    { _id: "NGN", accrued: 5.25, accruedCount: 2, pending: 0, eventAccrued: 5.25, venueAccrued: 0 },
  ];
  ReferralPayout.aggregate = async () => [];
  EventRefund.aggregate = async () => [];
  EventCenterRefund.aggregate = async () => [];

  const summary = await computeManagementAccountingSummary({ fromDate: "2026-12-01" });
  const ngn = summary.currencies.find((c) => c.currency === "NGN");
  assert.ok(ngn);
  assert.equal(ngn.totalMoneyProcessedThroughPlatform, 1657.91);
  assert.equal(ngn.onlinePaystackVolume, 1657.91);
  assert.equal(ngn.merchantOutletVolume, 0);
  assert.equal(ngn.manualRecordedVolume, 0);
  assert.equal(ngn.paystackGatewayVolume, 1657.91);
  assert.equal(ngn.venueRetainedFeesOnCancelled, 63);
  assert.equal(ngn.venueRetainedFeesOnCancelledCount, 2);
  assert.equal(ngn.totalRetainedFeesOnCancelled, 63);
  assert.equal(ngn.totalRetainedFeesOnCancelledCount, 2);
  assert.equal(ngn.grossPlatformRevenue, 213);
  assert.equal(ngn.totalGatewayFees, 24.91);
  assert.equal(ngn.buyerPaidGatewayFees, 24.91);
  assert.equal(ngn.platformAbsorbedGatewayFees, 0);
  assert.equal(ngn.netManagementRevenue, 207.75);
  assert.equal(ngn.blendedTakeRatePercent, 12.85);
  assert.equal(ngn.refundRatePercent, 25.33);

  // Exact kobo reconciliation across full GPV
  const sum =
    Math.round(
      (ngn.totalOrganiserShare +
        ngn.totalRefundsReturnedToCustomers +
        ngn.netManagementRevenue +
        ngn.totalGatewayFees +
        ngn.referralCommissionAccrued) *
        100,
    ) / 100;
  assert.equal(sum, ngn.totalMoneyProcessedThroughPlatform);

  const csv = formatAccountingSummaryCsv(summary);
  assert.ok(csv.includes("Retained Venue Platform Fees (Cancelled/Refunded)"));
  assert.ok(csv.includes("Paystack Gateway Volume"));
  assert.ok(csv.includes("Blended Take Rate (%)"));
  assert.ok(csv.includes("Refund Rate (%)"));
});
