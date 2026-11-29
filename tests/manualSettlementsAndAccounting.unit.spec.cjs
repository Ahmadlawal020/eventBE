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
const ReferralEarning = require("../models/client/referralEarning.schema");
const ReferralPayout = require("../models/client/referralPayout.schema");
const EventRefund = require("../models/client/eventRefund.schema");
const EventCenterRefund = require("../models/client/eventCenterRefund.schema");
const User = require("../models/client/user.schema");

const {
  computeManagementAccountingSummary,
  formatAccountingSummaryCsv,
} = require("../services/management/accountingSummary.service");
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
  const origPayoutCreate = ReferralPayout.create;
  const origPayoutFindOne = ReferralPayout.findOne;
  const origPrivateUrl = cloudinary.utils.private_download_url;

  t.after(() => {
    User.findById = origFindById;
    ReferralEarning.aggregate = origEarnAgg;
    ReferralPayout.aggregate = origPayoutAgg;
    ReferralPayout.create = origPayoutCreate;
    ReferralPayout.findOne = origPayoutFindOne;
    cloudinary.utils.private_download_url = origPrivateUrl;
  });

  // 1. Rejects when no bank account connected
  User.findById = () => ({
    select: () => ({
      lean: async () => ({ _id: userId, isActive: true, bankDetails: null }),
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
        bankDetails: {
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
    ReferralEarning.aggregate = originals.re;
    ReferralPayout.aggregate = originals.rp;
    EventRefund.aggregate = originals.er;
    EventCenterRefund.aggregate = originals.ecr;
  });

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
          organiserShareMinor: 18_000_000,
        },
      ];
    }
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
