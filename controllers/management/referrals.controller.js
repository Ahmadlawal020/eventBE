const asyncHandler = require("express-async-handler");
const crypto = require("crypto");
const mongoose = require("mongoose");
const ReferralEarning = require("../../models/client/referralEarning.schema");
const ReferralPayout = require("../../models/client/referralPayout.schema");
const User = require("../../models/client/user.schema");
const { recordAdminAction } = require("../../services/management/adminAudit.service");
const {
  uploadManagementReceipt,
  getSignedReceiptUrl,
  destroyManagementReceipt,
} = require("../../services/management/settlementReceipt.service");
const { dispatchNotification } = require("../../services/notification");
const { NOTIFICATION_TYPES } = require("../../constants/notificationTypes");
const paymentService = require("../../services/payment");

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const boundedInteger = (value, fallback, maximum) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, maximum) : fallback;
};
const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const toMinor = (n) => Math.round(Number(n || 0) * 100);
const fromMinor = (m) => Math.round(Number(m || 0)) / 100;
const REFERRAL_TRANSFER_LEASE_MS = 120000;
const IN_FLIGHT_TRANSFER_STATUSES = ["submitting", "pending", "otp"];

function serializeReferralPayout(p) {
  return {
    ...p,
    settlementMethod: p.settlementMethod || (p.receipt?.uploadedAt ? "MANUAL" : "PAYSTACK_TRANSFER"),
    hasReceipt: Boolean(p.receipt?.uploadedAt),
    receipt: p.receipt?.uploadedAt
      ? { format: p.receipt.format, uploadedAt: p.receipt.uploadedAt }
      : undefined,
  };
}

async function notifyReferralPayoutPaid(payout, refStr) {
  dispatchNotification({
    recipient: payout.referrer,
    type: NOTIFICATION_TYPES.REFERRAL_REWARD,
    title: "Referral payout sent",
    message: `Munasaba transferred NGN ${Number(payout.amount || 0).toLocaleString()} to your referral bank account (Ref: ${refStr}).`,
    referenceId: payout._id,
    referenceType: "ReferralPayout",
    data: {
      screen: "Wallet",
      mode: "user_referral",
      payoutId: String(payout._id),
    },
  }).catch((err) => console.error("[REFERRAL PAYOUT NOTIFY]", err?.message || err));
}

async function executeReferralPaystackTransfer(
  payout,
  { referrer = null, staffActor = null, notes, gateway = paymentService.getPaymentGateway() } = {},
) {
  const bank =
    payout.bankDetails?.accountNumber && payout.bankDetails?.bankCode
      ? payout.bankDetails
      : referrer?.referralBankDetails;

  if (!bank?.accountNumber || !bank?.bankCode) {
    throw Object.assign(
      new Error("This referrer has not added a referral payout bank account yet."),
      { statusCode: 409 },
    );
  }

  const bankSnapshot = {
    bankName: bank.bankName || "",
    bankCode: bank.bankCode || "",
    accountName: bank.accountName || "",
    accountNumber: bank.accountNumber || "",
  };

  const now = new Date();
  const leaseToken = crypto.randomBytes(16).toString("hex");
  const leaseUntil = new Date(now.getTime() + REFERRAL_TRANSFER_LEASE_MS);
  const nextSeq = Number(payout.paystackTransfer?.attemptSequence || 0) + 1;
  const reference = `refpay_${String(payout._id).slice(-12).toLowerCase()}_a${nextSeq}`;

  const setPatch = {
    bankDetails: bankSnapshot,
    settlementMethod: "PAYSTACK_TRANSFER",
    "paystackTransfer.status": "submitting",
    "paystackTransfer.reference": reference,
    "paystackTransfer.leaseToken": leaseToken,
    "paystackTransfer.leaseUntil": leaseUntil,
    "paystackTransfer.attemptSequence": nextSeq,
    "paystackTransfer.initiatedAt": now,
    "paystackTransfer.initiatedBy": staffActor,
    "paystackTransfer.lastError": "",
  };
  if (typeof notes === "string" && notes.trim()) {
    setPatch.notes = notes.trim().slice(0, 2000);
  }

  const claimed = await ReferralPayout.findOneAndUpdate(
    {
      _id: payout._id,
      status: "REQUESTED",
      "paystackTransfer.status": { $nin: ["submitting", "pending", "otp", "success"] },
      $or: [
        { "paystackTransfer.leaseUntil": { $exists: false } },
        { "paystackTransfer.leaseUntil": null },
        { "paystackTransfer.leaseUntil": { $lte: now } },
      ],
    },
    {
      $set: setPatch,
      $inc: { "paystackTransfer.attempts": 1 },
    },
    { new: true },
  );

  if (!claimed) {
    throw Object.assign(
      new Error("A Paystack transfer is already being submitted or awaiting confirmation for this payout."),
      { statusCode: 409 },
    );
  }

  if (!claimed.paystackTransfer) {
    claimed.paystackTransfer = {};
  }

  let transferInvoked = false;
  try {
    const canReuseUserRecipient =
      referrer?.referralRecipientCode &&
      referrer?.referralBankDetails?.accountNumber === bankSnapshot.accountNumber &&
      referrer?.referralBankDetails?.bankCode === bankSnapshot.bankCode;

    let recipientCode =
      claimed.paystackTransfer.recipientCode ||
      (canReuseUserRecipient ? referrer.referralRecipientCode : null);

    if (!recipientCode) {
      const fallbackName =
        `${referrer?.firstName || ""} ${referrer?.surname || ""}`.trim() || "Munasaba Affiliate";
      const recipient = await gateway.createTransferRecipient({
        accountName: bankSnapshot.accountName || fallbackName,
        accountNumber: bankSnapshot.accountNumber,
        bankCode: bankSnapshot.bankCode,
        currency: "NGN",
      });
      recipientCode = recipient?.recipient_code;
      if (!recipientCode) {
        throw new Error("Paystack did not return a transfer recipient code.");
      }
      claimed.paystackTransfer.recipientCode = recipientCode;
      await User.findByIdAndUpdate(claimed.referrer, {
        $set: { referralRecipientCode: recipientCode },
      });
    }

    const amountMinor =
      Number.isInteger(claimed.amountMinor) && claimed.amountMinor > 0
        ? claimed.amountMinor
        : toMinor(claimed.amount);
    transferInvoked = true;
    const transfer = await gateway.transferToOrganiser({
      amount: amountMinor,
      currency: "NGN",
      recipient: recipientCode,
      reference,
      reason: "Munasaba referral commission payout",
    });

    const providerStatus = String(transfer?.status || "").toLowerCase();
    claimed.settlementMethod = "PAYSTACK_TRANSFER";
    claimed.paystackTransfer.transferCode =
      transfer?.transfer_code || claimed.paystackTransfer.transferCode || null;
    claimed.paystackTransfer.reference = reference;
    claimed.paystackTransfer.leaseToken = null;
    claimed.paystackTransfer.leaseUntil = null;
    claimed.paystackTransfer.lastError = "";

    if (providerStatus === "success") {
      claimed.paystackTransfer.status = "success";
      claimed.status = "PAID";
      claimed.paidAt = new Date();
      claimed.processedBy = staffActor;
      claimed.settlementReference = reference;
      await claimed.save();
      await require("../../services/management/financialLedger.service")
        .recordReferralPayoutLedger({ payout: claimed, settlementMethod: "PAYSTACK_TRANSFER", actorId: staffActor })
        .catch((err) => console.warn("[LEDGER REFERRAL PAYOUT]", err?.message || err));
      await notifyReferralPayoutPaid(claimed, reference);
      return { payout: claimed, requiresOtp: false, transferCode: claimed.paystackTransfer.transferCode, providerStatus };
    }

    if (providerStatus === "otp") {
      claimed.paystackTransfer.status = "otp";
      await claimed.save();
      return {
        payout: claimed,
        requiresOtp: true,
        transferCode: claimed.paystackTransfer.transferCode,
        providerStatus,
      };
    }

    if (["failed", "reversed"].includes(providerStatus)) {
      const failMsg = transfer?.reason || `Paystack returned status "${providerStatus}".`;
      claimed.paystackTransfer.status = providerStatus;
      claimed.paystackTransfer.lastError = failMsg;
      await claimed.save();
      throw Object.assign(new Error(failMsg), { statusCode: 502 });
    }

    claimed.paystackTransfer.status = "pending";
    await claimed.save();
    return {
      payout: claimed,
      requiresOtp: false,
      transferCode: claimed.paystackTransfer.transferCode,
      providerStatus: providerStatus || "pending",
    };
  } catch (error) {
    const message = error.response?.data?.message || error.message || "Paystack transfer failed.";
    const providerHttpStatus = error.response?.status;
    claimed.paystackTransfer.leaseToken = null;
    claimed.paystackTransfer.leaseUntil = null;
    if (!claimed.paystackTransfer.lastError) {
      claimed.paystackTransfer.lastError = String(message).slice(0, 1000);
    }
    const isDefinitiveFailure =
      !transferInvoked ||
      (providerHttpStatus && providerHttpStatus >= 400 && providerHttpStatus < 500) ||
      ["failed", "reversed"].includes(claimed.paystackTransfer.status);
    if (!["failed", "reversed"].includes(claimed.paystackTransfer.status)) {
      claimed.paystackTransfer.status = isDefinitiveFailure ? "failed" : "pending";
    }
    await claimed.save().catch(() => {});
    if (error.statusCode) throw error;
    throw Object.assign(new Error(message), {
      statusCode: providerHttpStatus && providerHttpStatus >= 400 && providerHttpStatus < 500 ? 400 : 502,
    });
  }
}

// @desc    Get overall admin referral statistics (including settled payouts & unpaid liability)
// @route   GET /api/admin/referrals/stats
// @access  Private (Admin)
const getAdminReferralStats = asyncHandler(async (_req, res) => {
  const [totalReferralsCount, totalOrganisersReferred, earningsAgg, payoutsAgg] = await Promise.all([
    User.countDocuments({ referredBy: { $ne: null } }),
    User.countDocuments({ referredBy: { $ne: null }, roles: "organiser" }),
    ReferralEarning.aggregate([
      { $match: { status: "COMPLETED" } },
      {
        $group: {
          _id: null,
          totalCommissionsEarned: { $sum: "$commissionAmount" },
          totalSalesVolume: { $sum: "$totalAmount" },
          totalPlatformFeeVolume: { $sum: { $ifNull: ["$platformFeeAmount", 0] } },
          totalTransactions: { $sum: 1 },
        },
      },
    ]),
    ReferralPayout.aggregate([
      {
        $group: {
          _id: null,
          totalPaidOut: { $sum: { $cond: [{ $eq: ["$status", "PAID"] }, "$amount", 0] } },
          paidPayoutsCount: { $sum: { $cond: [{ $eq: ["$status", "PAID"] }, 1, 0] } },
          pendingRequestsAmount: { $sum: { $cond: [{ $eq: ["$status", "REQUESTED"] }, "$amount", 0] } },
          pendingRequestsCount: { $sum: { $cond: [{ $eq: ["$status", "REQUESTED"] }, 1, 0] } },
          flaggedCount: { $sum: { $cond: [{ $eq: ["$supportFlag.isOpen", true] }, 1, 0] } },
        },
      },
    ]),
  ]);

  const totalCommissionsAccrued = round2(earningsAgg[0]?.totalCommissionsEarned || 0);
  const totalSalesVolume = round2(earningsAgg[0]?.totalSalesVolume || 0);
  const totalPlatformFeeVolume = round2(earningsAgg[0]?.totalPlatformFeeVolume || 0);
  const totalTransactions = earningsAgg[0]?.totalTransactions || 0;
  const totalDisbursed = round2(payoutsAgg[0]?.totalPaidOut || 0);
  const unpaidLiability = Math.max(0, round2(totalCommissionsAccrued - totalDisbursed));

  const topReferrers = await ReferralEarning.aggregate([
    { $match: { status: "COMPLETED" } },
    {
      $group: {
        _id: "$referrer",
        totalEarned: { $sum: "$commissionAmount" },
        commissionsCount: { $sum: 1 },
      },
    },
    { $sort: { totalEarned: -1 } },
    { $limit: 10 },
    {
      $lookup: {
        from: "users",
        localField: "_id",
        foreignField: "_id",
        as: "referrerDetails",
      },
    },
    { $unwind: "$referrerDetails" },
    {
      $project: {
        _id: 1,
        totalEarned: 1,
        commissionsCount: 1,
        name: { $concat: ["$referrerDetails.firstName", " ", "$referrerDetails.surname"] },
        email: "$referrerDetails.email",
        referralCode: "$referrerDetails.referralCode",
      },
    },
  ]);

  return res.status(200).json({
    success: true,
    data: {
      totalReferralsCount,
      totalOrganisersReferred,
      // Kept `totalCommissionsPaid` alias for existing UI cards while exposing exact accounting breakdown
      totalCommissionsPaid: totalCommissionsAccrued,
      totalCommissionsAccrued,
      totalDisbursed,
      paidPayoutsCount: payoutsAgg[0]?.paidPayoutsCount || 0,
      unpaidLiability,
      pendingRequestsAmount: round2(payoutsAgg[0]?.pendingRequestsAmount || 0),
      pendingRequestsCount: payoutsAgg[0]?.pendingRequestsCount || 0,
      flaggedCount: payoutsAgg[0]?.flaggedCount || 0,
      totalSalesVolume,
      totalPlatformFeeVolume,
      totalTransactions,
      topReferrers,
    },
  });
});

// @desc    Get paginated referral commission transactions for admin
// @route   GET /api/admin/referrals/earnings
// @access  Private (Admin)
const getAdminReferralEarnings = asyncHandler(async (req, res) => {
  const page = boundedInteger(req.query.page, 1, 100000);
  const limit = boundedInteger(req.query.limit, 20, 100);
  const status = String(req.query.status || "ALL");
  if (!["ALL", "PENDING", "COMPLETED", "REFUNDED"].includes(status)) {
    return res.status(400).json({ success: false, message: "Invalid earnings status" });
  }
  const filter = status === "ALL" ? {} : { status };
  const skip = (page - 1) * limit;

  const [total, earnings] = await Promise.all([
    ReferralEarning.countDocuments(filter),
    ReferralEarning.find(filter)
      .populate("referrer", "firstName surname email referralCode")
      .populate("referredUser", "firstName surname email roles")
      .populate("eventId", "title")
      .populate("eventCenterId", "venueName")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
  ]);

  return res.status(200).json({
    success: true,
    data: {
      earnings,
      pagination: {
        total,
        page,
        pages: Math.ceil(total / limit),
        limit,
      },
    },
  });
});

// @desc    List referrers with account-level referral, earnings, and payout summaries
// @route   GET /api/admin/referrals/referrers
// @access  Private (Admin)
const getAdminReferrers = asyncHandler(async (req, res) => {
  const page = boundedInteger(req.query.page, 1, 100000);
  const limit = boundedInteger(req.query.limit, 12, 50);
  const search = String(req.query.q || "").trim().slice(0, 100);
  const searchExpression = search ? new RegExp(escapeRegex(search), "i") : null;

  const pipeline = [
    { $match: { referredBy: { $ne: null } } },
    {
      $group: {
        _id: "$referredBy",
        referralCount: { $sum: 1 },
        organiserCount: {
          $sum: { $cond: [{ $in: ["organiser", "$roles"] }, 1, 0] },
        },
        lastReferralAt: { $max: { $ifNull: ["$referredAt", "$createdAt"] } },
      },
    },
    {
      $lookup: {
        from: User.collection.name,
        localField: "_id",
        foreignField: "_id",
        as: "user",
      },
    },
    { $unwind: "$user" },
  ];
  const status = String(req.query.status || "ALL");
  if (!["ALL", "ACTIVE", "SUSPENDED"].includes(status)) {
    return res.status(400).json({ success: false, message: "Invalid affiliate status" });
  }
  if (status !== "ALL") {
    pipeline.push({ $match: { "user.isActive": status === "ACTIVE" ? true : { $ne: true } } });
  }
  if (searchExpression) {
    pipeline.push({
      $match: {
        $or: [
          { "user.firstName": searchExpression },
          { "user.surname": searchExpression },
          { "user.email": searchExpression },
          { "user.referralCode": searchExpression },
        ],
      },
    });
  }
  pipeline.push(
    {
      $lookup: {
        from: ReferralEarning.collection.name,
        let: { referrerId: "$_id" },
        pipeline: [
          { $match: { $expr: { $eq: ["$referrer", "$$referrerId"] } } },
          {
            $group: {
              _id: null,
              completedEarnings: {
                $sum: { $cond: [{ $eq: ["$status", "COMPLETED"] }, "$commissionAmount", 0] },
              },
              pendingEarnings: {
                $sum: { $cond: [{ $eq: ["$status", "PENDING"] }, "$commissionAmount", 0] },
              },
              refundedEarnings: {
                $sum: { $cond: [{ $eq: ["$status", "REFUNDED"] }, "$commissionAmount", 0] },
              },
              rewardTransactions: { $sum: 1 },
            },
          },
        ],
        as: "earningSummary",
      },
    },
    {
      $lookup: {
        from: ReferralPayout.collection.name,
        let: { referrerId: "$_id" },
        pipeline: [
          { $match: { $expr: { $eq: ["$referrer", "$$referrerId"] } } },
          {
            $group: {
              _id: null,
              paidOut: { $sum: { $cond: [{ $eq: ["$status", "PAID"] }, "$amount", 0] } },
              requestedPayouts: { $sum: { $cond: [{ $eq: ["$status", "REQUESTED"] }, "$amount", 0] } },
              pendingRequestsCount: { $sum: { $cond: [{ $eq: ["$status", "REQUESTED"] }, 1, 0] } },
            },
          },
        ],
        as: "payoutSummary",
      },
    },
    {
      $set: {
        earningSummary: { $first: "$earningSummary" },
        payoutSummary: { $first: "$payoutSummary" },
      },
    },
    {
      $project: {
        _id: 1,
        firstName: "$user.firstName",
        surname: "$user.surname",
        email: "$user.email",
        referralCode: "$user.referralCode",
        profilePicture: "$user.profilePicture",
        isActive: "$user.isActive",
        roles: "$user.roles",
        hasBankAccount: {
          $gt: [{ $strLenCP: { $ifNull: ["$user.referralBankDetails.accountNumber", ""] } }, 0],
        },
        referralCount: 1,
        organiserCount: 1,
        lastReferralAt: 1,
        completedEarnings: { $ifNull: ["$earningSummary.completedEarnings", 0] },
        pendingEarnings: { $ifNull: ["$earningSummary.pendingEarnings", 0] },
        refundedEarnings: { $ifNull: ["$earningSummary.refundedEarnings", 0] },
        rewardTransactions: { $ifNull: ["$earningSummary.rewardTransactions", 0] },
        paidOut: { $ifNull: ["$payoutSummary.paidOut", 0] },
        requestedPayouts: { $ifNull: ["$payoutSummary.requestedPayouts", 0] },
        pendingRequestsCount: { $ifNull: ["$payoutSummary.pendingRequestsCount", 0] },
        unpaidBalance: {
          $max: [
            0,
            {
              $subtract: [
                { $ifNull: ["$earningSummary.completedEarnings", 0] },
                { $ifNull: ["$payoutSummary.paidOut", 0] },
              ],
            },
          ],
        },
      },
    },
    { $sort: { pendingRequestsCount: -1, unpaidBalance: -1, referralCount: -1, _id: 1 } },
    {
      $facet: {
        referrers: [{ $skip: (page - 1) * limit }, { $limit: limit }],
        total: [{ $count: "value" }],
      },
    },
  );

  const [result = { referrers: [], total: [] }] = await User.aggregate(pipeline);
  const total = result.total[0]?.value || 0;
  res.json({
    success: true,
    data: {
      referrers: result.referrers,
      pagination: { total, page, pages: Math.ceil(total / limit), limit },
    },
  });
});

// @desc    Show one referrer, bank details, everyone they referred, earnings, and manual payouts
// @route   GET /api/admin/referrals/referrers/:id
// @access  Private (Admin)
const getAdminReferrerDetails = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({ success: false, message: "Invalid referrer ID" });
  }
  const referrerId = new mongoose.Types.ObjectId(req.params.id);
  const page = boundedInteger(req.query.page, 1, 100000);
  const limit = boundedInteger(req.query.limit, 20, 50);
  const referrer = await User.findById(referrerId)
    .select("firstName surname email phoneNumber referralCode profilePicture roles isActive referralBankDetails createdAt referredAt referredBy")
    .populate("referredBy", "firstName surname email referralCode")
    .lean();
  if (!referrer) return res.status(404).json({ success: false, message: "Referrer not found" });

  const filter = { referredBy: referrerId };
  const [total, referredUsers, earningSummary, recentEarnings, affiliationSummary, affiliationEarnings, payouts] =
    await Promise.all([
      User.countDocuments(filter),
      User.find(filter)
        .select("firstName surname email profilePicture roles isActive referredAt createdAt")
        .sort({ referredAt: -1, createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      ReferralEarning.aggregate([
        { $match: { referrer: referrerId } },
        {
          $group: {
            _id: "$referredUser",
            completedEarnings: { $sum: { $cond: [{ $eq: ["$status", "COMPLETED"] }, "$commissionAmount", 0] } },
            pendingEarnings: { $sum: { $cond: [{ $eq: ["$status", "PENDING"] }, "$commissionAmount", 0] } },
            refundedEarnings: { $sum: { $cond: [{ $eq: ["$status", "REFUNDED"] }, "$commissionAmount", 0] } },
            salesVolume: { $sum: { $cond: [{ $eq: ["$status", "COMPLETED"] }, "$totalAmount", 0] } },
            platformFeeVolume: {
              $sum: { $cond: [{ $eq: ["$status", "COMPLETED"] }, { $ifNull: ["$platformFeeAmount", 0] }, 0] },
            },
            transactions: { $sum: 1 },
          },
        },
      ]),
      ReferralEarning.find({ referrer: referrerId })
        .populate("referredUser", "firstName surname email")
        .populate("eventId", "title")
        .populate("eventCenterId", "venueName")
        .sort({ qualifiedAt: -1, createdAt: -1 })
        .limit(100)
        .lean(),
      ReferralEarning.aggregate([
        { $match: { referredUser: referrerId } },
        {
          $group: {
            _id: null,
            completedEarnings: { $sum: { $cond: [{ $eq: ["$status", "COMPLETED"] }, "$commissionAmount", 0] } },
            pendingEarnings: { $sum: { $cond: [{ $eq: ["$status", "PENDING"] }, "$commissionAmount", 0] } },
            refundedEarnings: { $sum: { $cond: [{ $eq: ["$status", "REFUNDED"] }, "$commissionAmount", 0] } },
            salesVolume: { $sum: { $cond: [{ $eq: ["$status", "COMPLETED"] }, "$totalAmount", 0] } },
            platformFeeVolume: {
              $sum: { $cond: [{ $eq: ["$status", "COMPLETED"] }, { $ifNull: ["$platformFeeAmount", 0] }, 0] },
            },
            transactions: { $sum: 1 },
            firstRewardAt: { $min: { $ifNull: ["$qualifiedAt", "$createdAt"] } },
            latestRewardAt: { $max: { $ifNull: ["$qualifiedAt", "$createdAt"] } },
          },
        },
      ]),
      ReferralEarning.find({ referredUser: referrerId })
        .populate("referrer", "firstName surname email referralCode")
        .populate("eventId", "title")
        .populate("eventCenterId", "venueName")
        .sort({ qualifiedAt: -1, createdAt: -1 })
        .limit(20)
        .lean(),
      ReferralPayout.find({ referrer: referrerId })
        .populate("processedBy", "firstName surname email")
        .sort({ createdAt: -1 })
        .limit(100)
        .lean(),
    ]);

  const earningsByUser = new Map(earningSummary.map((entry) => [String(entry._id), entry]));
  const referrals = referredUsers.map((user) => ({
    ...user,
    earnings: earningsByUser.get(String(user._id)) || {
      completedEarnings: 0,
      pendingEarnings: 0,
      refundedEarnings: 0,
      salesVolume: 0,
      platformFeeVolume: 0,
      transactions: 0,
    },
  }));
  const totals = earningSummary.reduce(
    (sum, entry) => ({
      completedEarnings: round2(sum.completedEarnings + entry.completedEarnings),
      pendingEarnings: round2(sum.pendingEarnings + entry.pendingEarnings),
      refundedEarnings: round2(sum.refundedEarnings + entry.refundedEarnings),
      salesVolume: round2(sum.salesVolume + entry.salesVolume),
      platformFeeVolume: round2(sum.platformFeeVolume + entry.platformFeeVolume),
      transactions: sum.transactions + entry.transactions,
    }),
    { completedEarnings: 0, pendingEarnings: 0, refundedEarnings: 0, salesVolume: 0, platformFeeVolume: 0, transactions: 0 },
  );

  const paidOutMinor = payouts
    .filter((p) => p.status === "PAID")
    .reduce((s, p) => s + toMinor(p.amount), 0);
  const requestedMinor = payouts
    .filter((p) => p.status === "REQUESTED")
    .reduce((s, p) => s + toMinor(p.amount), 0);
  const completedMinor = toMinor(totals.completedEarnings);
  const paidOut = fromMinor(paidOutMinor);
  const requestedPayouts = fromMinor(requestedMinor);
  const unpaidBalance = fromMinor(Math.max(0, completedMinor - paidOutMinor));
  const availableUnrequestedBalance = fromMinor(Math.max(0, completedMinor - paidOutMinor - requestedMinor));
  const clawbackDebt = fromMinor(Math.max(0, paidOutMinor - completedMinor));

  res.json({
    success: true,
    data: {
      referrer,
      affiliation: {
        referredBy: referrer.referredBy || null,
        referredAt: referrer.referredAt || null,
        totals: affiliationSummary[0] || {
          completedEarnings: 0,
          pendingEarnings: 0,
          refundedEarnings: 0,
          salesVolume: 0,
          platformFeeVolume: 0,
          transactions: 0,
          firstRewardAt: null,
          latestRewardAt: null,
        },
        earnings: affiliationEarnings,
      },
      totals: {
        ...totals,
        referralCount: total,
        paidOut,
        requestedPayouts,
        unpaidBalance,
        availableUnrequestedBalance,
        clawbackDebt,
      },
      referrals,
      recentEarnings,
      payouts: payouts.map(serializeReferralPayout),
      pagination: { total, page, pages: Math.ceil(total / limit), limit },
    },
  });
});

// @desc    List referral payouts across all referrers (queue for Finance Management)
// @route   GET /api/admin/referrals/payouts
// @access  Private (Admin / Finance)
const getAdminReferralPayouts = asyncHandler(async (req, res) => {
  const page = boundedInteger(req.query.page, 1, 100000);
  const limit = boundedInteger(req.query.limit, 20, 100);
  const status = String(req.query.status || "ALL");
  if (!["ALL", "REQUESTED", "PAID", "REJECTED", "FLAGGED"].includes(status)) {
    return res.status(400).json({ success: false, message: "Invalid payout status filter" });
  }
  const filter =
    status === "ALL"
      ? {}
      : status === "FLAGGED"
        ? { "supportFlag.isOpen": true }
        : { status };
  const skip = (page - 1) * limit;

  const [total, items] = await Promise.all([
    ReferralPayout.countDocuments(filter),
    ReferralPayout.find(filter)
      .populate("referrer", "firstName surname email phoneNumber referralCode referralBankDetails")
      .populate("processedBy", "firstName surname email")
      .sort({ status: -1, createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
  ]);

  res.json({
    success: true,
    data: {
      payouts: items.map(serializeReferralPayout),
      pagination: { total, page, pages: Math.ceil(total / limit), limit },
    },
  });
});

// @desc    Management initiates a direct referral payout (Paystack transfer by default, or manual receipt)
// @route   POST /api/admin/referrals/referrers/:id/payouts
// @access  Private (Finance / Admin)
const createDirectReferralPayout = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({ success: false, message: "Invalid referrer ID" });
  }
  const referrerId = new mongoose.Types.ObjectId(req.params.id);
  const { amount, settlementReference, notes, receiptBase64, method } = req.body || {};
  const isManual = method === "MANUAL" || Boolean(receiptBase64);

  if (isManual) {
    const refStr = typeof settlementReference === "string" ? settlementReference.trim() : "";
    if (refStr.length < 4 || refStr.length > 200) {
      return res.status(400).json({
        success: false,
        message: "Enter a valid bank transfer reference (4 to 200 characters).",
      });
    }
    if (!receiptBase64) {
      return res.status(400).json({
        success: false,
        message: "Upload the bank transfer receipt image so the referrer has permanent proof of payment.",
      });
    }
  }

  const referrer = await User.findById(referrerId)
    .select("firstName surname email referralBankDetails referralRecipientCode")
    .lean();
  if (!referrer) {
    return res.status(404).json({ success: false, message: "Referrer not found" });
  }
  if (!referrer.referralBankDetails?.accountNumber || !referrer.referralBankDetails?.bankCode) {
    return res.status(409).json({
      success: false,
      message: "This referrer has not added a referral payout bank account yet.",
    });
  }

  const [earnAgg, paidAgg] = await Promise.all([
    ReferralEarning.aggregate([
      { $match: { referrer: referrerId, status: "COMPLETED" } },
      { $group: { _id: null, total: { $sum: "$commissionAmount" } } },
    ]),
    ReferralPayout.aggregate([
      { $match: { referrer: referrerId, status: { $in: ["PAID", "REQUESTED"] } } },
      { $group: { _id: null, reserved: { $sum: "$amount" } } },
    ]),
  ]);

  const totalEarnedMinor = toMinor(earnAgg[0]?.total || 0);
  const reservedMinor = toMinor(paidAgg[0]?.reserved || 0);
  const availableMinor = Math.max(0, totalEarnedMinor - reservedMinor);
  const availableToSettleDirectly = fromMinor(availableMinor);

  const payoutAmountMinor = toMinor(amount);
  const payoutAmount = fromMinor(payoutAmountMinor);
  if (!Number.isFinite(payoutAmountMinor) || payoutAmountMinor <= 0) {
    return res.status(400).json({ success: false, message: "Enter a valid payout amount greater than zero." });
  }
  if (!isManual && payoutAmountMinor < 10000) {
    return res.status(400).json({
      success: false,
      message: "Paystack transfers require a minimum of NGN 100.",
    });
  }
  if (payoutAmountMinor > availableMinor) {
    return res.status(409).json({
      success: false,
      message: `Amount (NGN ${payoutAmount.toLocaleString()}) exceeds unrequested unpaid balance (NGN ${availableToSettleDirectly.toLocaleString()}). Settle any open payout request below first.`,
    });
  }

  const staffActor = req.managementStaff?._id || req.user.id;

  if (!isManual) {
    const existingRequest = await ReferralPayout.exists({
      referrer: referrerId,
      status: "REQUESTED",
    });
    if (existingRequest) {
      return res.status(409).json({
        success: false,
        message: "Settle or decline the affiliate's open payout request below first.",
      });
    }

    let created = null;
    try {
      created = await ReferralPayout.create({
        referrer: referrerId,
        amount: payoutAmount,
        amountMinor: payoutAmountMinor,
        currency: "NGN",
        status: "REQUESTED",
        requestedByRole: "ADMIN",
        settlementMethod: "PAYSTACK_TRANSFER",
        bankDetails: {
          bankName: referrer.referralBankDetails.bankName || "",
          bankCode: referrer.referralBankDetails.bankCode || "",
          accountName: referrer.referralBankDetails.accountName || "",
          accountNumber: referrer.referralBankDetails.accountNumber || "",
        },
        notes: typeof notes === "string" ? notes.trim().slice(0, 2000) : "",
      });
    } catch (err) {
      if (err?.code === 11000) {
        return res.status(409).json({
          success: false,
          message: "Settle or decline the affiliate's open payout request below first.",
        });
      }
      throw err;
    }

    try {
      const result = await executeReferralPaystackTransfer(created, {
        referrer,
        staffActor,
        notes,
      });

      await recordAdminAction({
        req,
        action:
          result.payout.status === "PAID"
            ? "REFERRAL_PAYOUT_SETTLED_DIRECT"
            : "REFERRAL_PAYOUT_PAYSTACK_TRANSFER_INITIATED",
        targetType: "ReferralPayout",
        targetId: result.payout._id,
        newValue: {
          referrer: referrerId,
          amount: payoutAmount,
          settlementMethod: "PAYSTACK_TRANSFER",
          reference: result.payout.paystackTransfer?.reference,
          providerStatus: result.providerStatus,
        },
      });

      const plain = result.payout.toObject ? result.payout.toObject() : result.payout;
      delete plain.receipt?.publicId;
      return res.status(201).json({
        success: true,
        message: result.requiresOtp
          ? "Paystack transfer initiated. Enter the OTP sent by Paystack to complete."
          : result.payout.status === "PAID"
            ? "Referral payout sent via Paystack transfer."
            : "Paystack transfer initiated and pending confirmation.",
        requiresOtp: result.requiresOtp,
        transferCode: result.transferCode,
        data: serializeReferralPayout(plain),
      });
    } catch (err) {
      return res.status(err.statusCode || 502).json({
        success: false,
        message: err.message || "Could not initiate Paystack transfer.",
        data: serializeReferralPayout(created.toObject ? created.toObject() : created),
      });
    }
  }

  const refStr = typeof settlementReference === "string" ? settlementReference.trim() : "";
  let uploadedReceipt = null;
  try {
    uploadedReceipt = await uploadManagementReceipt(
      receiptBase64,
      `management-receipts/referral-payouts/${referrerId}`,
    );
    const now = new Date();
    const created = await ReferralPayout.create({
      referrer: referrerId,
      amount: payoutAmount,
      amountMinor: payoutAmountMinor,
      currency: "NGN",
      status: "PAID",
      requestedByRole: "ADMIN",
      settlementMethod: "MANUAL",
      bankDetails: {
        bankName: referrer.referralBankDetails.bankName || "",
        bankCode: referrer.referralBankDetails.bankCode || "",
        accountName: referrer.referralBankDetails.accountName || "",
        accountNumber: referrer.referralBankDetails.accountNumber || "",
      },
      settlementReference: refStr,
      notes: typeof notes === "string" ? notes.trim().slice(0, 2000) : "",
      receipt: uploadedReceipt,
      processedBy: staffActor,
      paidAt: now,
    });

    await require("../../services/management/financialLedger.service")
      .recordReferralPayoutLedger({ payout: created, settlementMethod: "MANUAL", actorId: staffActor })
      .catch((err) => console.warn("[LEDGER REFERRAL MANUAL PAYOUT]", err?.message || err));

    await recordAdminAction({
      req,
      action: "REFERRAL_PAYOUT_SETTLED_DIRECT",
      targetType: "ReferralPayout",
      targetId: created._id,
      newValue: {
        referrer: referrerId,
        amount: payoutAmount,
        settlementMethod: "MANUAL",
        settlementReference: refStr,
        receiptUploadedAt: uploadedReceipt.uploadedAt,
      },
    });

    dispatchNotification({
      recipient: referrerId,
      type: NOTIFICATION_TYPES.REFERRAL_REWARD,
      title: "Referral payout sent & receipt uploaded",
      message: `Munasaba sent NGN ${payoutAmount.toLocaleString()} to your referral bank account (Ref: ${refStr}). Open your Referral Wallet to view your payment receipt.`,
      referenceId: created._id,
      referenceType: "ReferralPayout",
      data: {
        screen: "Wallet",
        mode: "user_referral",
        payoutId: String(created._id),
      },
    }).catch((err) => console.error("[REFERRAL PAYOUT NOTIFY]", err?.message || err));

    const plain = created.toObject();
    delete plain.receipt?.publicId;
    return res.status(201).json({
      success: true,
      message: "Referral payout settled and receipt uploaded.",
      data: serializeReferralPayout({ ...plain, receipt: { format: uploadedReceipt.format, uploadedAt: uploadedReceipt.uploadedAt } }),
    });
  } catch (err) {
    if (uploadedReceipt?.publicId) await destroyManagementReceipt(uploadedReceipt.publicId);
    return res.status(err.statusCode || err.status || 500).json({
      success: false,
      message: err.message || "Could not record referral payout.",
    });
  }
});

// @desc    Management settles (via Paystack transfer or manual receipt), rejects, or resolves support flag on a ReferralPayout
// @route   POST /api/admin/referrals/payouts/:payoutId/settle
// @access  Private (Finance / Admin)
const settleOrRejectReferralPayout = asyncHandler(async (req, res) => {
  const { payoutId } = req.params;
  if (!mongoose.isValidObjectId(payoutId)) {
    return res.status(400).json({ success: false, message: "Invalid payout ID" });
  }
  const { action = "SETTLE", settlementReference, notes, receiptBase64, resolution, otp } = req.body || {};
  if (
    ![
      "INITIATE_TRANSFER",
      "FINALIZE_TRANSFER",
      "RESEND_OTP",
      "SYNC_TRANSFER",
      "SETTLE",
      "REJECT",
      "RESOLVE_FLAG",
    ].includes(action)
  ) {
    return res.status(400).json({ success: false, message: "Invalid payout action" });
  }

  const payout = await ReferralPayout.findById(payoutId).select("+receipt.publicId");
  if (!payout) {
    return res.status(404).json({ success: false, message: "Referral payout not found" });
  }

  const staffActor = req.managementStaff?._id || req.user.id;

  if (action === "RESOLVE_FLAG") {
    const resText = typeof resolution === "string" ? resolution.trim() : "";
    if (resText.length < 5) {
      return res.status(400).json({ success: false, message: "Provide a resolution note of at least 5 characters." });
    }
    payout.supportFlag = {
      ...(payout.supportFlag?.toObject?.() || payout.supportFlag || {}),
      isOpen: false,
      resolvedAt: new Date(),
      resolvedBy: staffActor,
      resolution: resText,
    };
    await payout.save();
    await recordAdminAction({
      req,
      action: "REFERRAL_PAYOUT_FLAG_RESOLVED",
      targetType: "ReferralPayout",
      targetId: payout._id,
      newValue: { resolution: resText },
    });
    dispatchNotification({
      recipient: payout.referrer,
      type: NOTIFICATION_TYPES.SYSTEM,
      title: "Referral payout issue resolved",
      message: `Finance responded to your referral payout report: ${resText}`,
      referenceId: payout._id,
      referenceType: "ReferralPayout",
      data: {
        screen: "Wallet",
        mode: "user_referral",
        payoutId: String(payout._id),
      },
    }).catch((err) => console.error("[REFERRAL FLAG RESOLVE NOTIFY]", err?.message || err));
    const plain = payout.toObject();
    delete plain.receipt?.publicId;
    return res.json({ success: true, data: serializeReferralPayout(plain) });
  }

  if (payout.status !== "REQUESTED") {
    return res.status(409).json({
      success: false,
      message: `Only REQUESTED payouts can be settled or rejected (current status: ${payout.status}).`,
    });
  }

  if (action === "REJECT") {
    if (IN_FLIGHT_TRANSFER_STATUSES.includes(payout.paystackTransfer?.status)) {
      return res.status(409).json({
        success: false,
        message: "Cannot decline a payout while a Paystack transfer is in progress or awaiting OTP confirmation. Sync or resolve transfer status first.",
      });
    }
    const reasonText = typeof notes === "string" ? notes.trim() : "";
    if (reasonText.length < 5) {
      return res.status(400).json({ success: false, message: "Provide a rejection reason (at least 5 characters)." });
    }
    payout.status = "REJECTED";
    payout.notes = reasonText.slice(0, 2000);
    payout.rejectedAt = new Date();
    payout.processedBy = staffActor;
    await payout.save();

    await recordAdminAction({
      req,
      action: "REFERRAL_PAYOUT_REJECTED",
      targetType: "ReferralPayout",
      targetId: payout._id,
      newValue: { status: "REJECTED", notes: payout.notes },
    });

    dispatchNotification({
      recipient: payout.referrer,
      type: NOTIFICATION_TYPES.SYSTEM,
      title: "Referral payout request declined",
      message: `Your referral payout request of NGN ${payout.amount.toLocaleString()} was returned to your available balance: ${payout.notes}`,
      referenceId: payout._id,
      referenceType: "ReferralPayout",
      data: { screen: "Wallet", mode: "user_referral" },
    }).catch(() => { });

    const plain = payout.toObject();
    delete plain.receipt?.publicId;
    return res.json({ success: true, data: serializeReferralPayout(plain) });
  }

  if (action === "INITIATE_TRANSFER") {
    if (["submitting", "pending"].includes(payout.paystackTransfer?.status)) {
      return res.status(409).json({
        success: false,
        message: "A Paystack transfer is already being submitted or awaiting confirmation. Sync transfer status first.",
      });
    }
    if (payout.paystackTransfer?.status === "otp" && payout.paystackTransfer?.transferCode) {
      const plain = payout.toObject ? payout.toObject() : payout;
      delete plain.receipt?.publicId;
      return res.json({
        success: true,
        message: "Paystack transfer is already waiting for OTP confirmation.",
        requiresOtp: true,
        transferCode: payout.paystackTransfer.transferCode,
        data: serializeReferralPayout(plain),
      });
    }

    const [earnAgg, paidAgg] = await Promise.all([
      ReferralEarning.aggregate([
        { $match: { referrer: payout.referrer, status: "COMPLETED" } },
        { $group: { _id: null, total: { $sum: "$commissionAmount" } } },
      ]),
      ReferralPayout.aggregate([
        { $match: { referrer: payout.referrer, status: "PAID" } },
        { $group: { _id: null, total: { $sum: "$amount" } } },
      ]),
    ]);
    const liveCompletedMinor = toMinor(earnAgg[0]?.total || 0);
    const livePaidMinor = toMinor(paidAgg[0]?.total || 0);
    const liveUnpaidMinor = Math.max(0, liveCompletedMinor - livePaidMinor);
    const payoutMinor =
      Number.isInteger(payout.amountMinor) && payout.amountMinor > 0
        ? payout.amountMinor
        : toMinor(payout.amount);
    if (payoutMinor < 10000) {
      return res.status(400).json({
        success: false,
        message: "Paystack transfers require a minimum of NGN 100.",
      });
    }
    if (payoutMinor > liveUnpaidMinor) {
      const payoutMajor = fromMinor(payoutMinor);
      const liveUnpaid = fromMinor(liveUnpaidMinor);
      return res.status(409).json({
        success: false,
        message: `Requested amount (NGN ${payoutMajor.toLocaleString()}) exceeds the affiliate's current unpaid balance (NGN ${liveUnpaid.toLocaleString()}), likely due to a recent refund. Decline this request so they can withdraw their updated balance.`,
      });
    }

    const referrer = await User.findById(payout.referrer)
      .select("firstName surname email referralBankDetails referralRecipientCode")
      .lean();

    try {
      const result = await executeReferralPaystackTransfer(payout, {
        referrer,
        staffActor,
        notes,
      });

      await recordAdminAction({
        req,
        action:
          result.payout.status === "PAID"
            ? "REFERRAL_PAYOUT_SETTLED"
            : "REFERRAL_PAYOUT_PAYSTACK_TRANSFER_INITIATED",
        targetType: "ReferralPayout",
        targetId: payout._id,
        newValue: {
          status: result.payout.status,
          amount: payout.amount,
          settlementMethod: "PAYSTACK_TRANSFER",
          reference: result.payout.paystackTransfer?.reference,
          providerStatus: result.providerStatus,
        },
      });

      const plain = result.payout.toObject ? result.payout.toObject() : result.payout;
      delete plain.receipt?.publicId;
      return res.json({
        success: true,
        message: result.requiresOtp
          ? "Paystack transfer initiated. Enter the OTP sent by Paystack to complete."
          : result.payout.status === "PAID"
            ? "Referral payout sent via Paystack transfer."
            : "Paystack transfer initiated and pending confirmation.",
        requiresOtp: result.requiresOtp,
        transferCode: result.transferCode,
        data: serializeReferralPayout(plain),
      });
    } catch (err) {
      return res.status(err.statusCode || 502).json({
        success: false,
        message: err.message || "Could not initiate Paystack transfer.",
      });
    }
  }

  if (action === "FINALIZE_TRANSFER") {
    const cleanOtp = typeof otp === "string" ? otp.trim() : "";
    if (!/^\S{4,10}$/.test(cleanOtp)) {
      return res.status(400).json({
        success: false,
        message: "Enter the valid OTP code sent by Paystack.",
      });
    }
    const transferCode = payout.paystackTransfer?.transferCode;
    if (!transferCode || payout.paystackTransfer?.status !== "otp") {
      return res.status(409).json({
        success: false,
        message: "This payout is not awaiting Paystack OTP confirmation.",
      });
    }

    try {
      const gateway = paymentService.getPaymentGateway();
      const transfer = await gateway.finalizeTransfer({ transferCode, otp: cleanOtp });
      const providerStatus = String(transfer?.status || "").toLowerCase();
      payout.paystackTransfer.status = providerStatus || "pending";
      payout.paystackTransfer.finalizedAt = new Date();
      payout.paystackTransfer.lastError = "";

      if (providerStatus === "success") {
        const refStr = payout.paystackTransfer.reference || transfer?.reference || transferCode;
        payout.status = "PAID";
        payout.settlementMethod = "PAYSTACK_TRANSFER";
        payout.settlementReference = refStr;
        payout.paidAt = new Date();
        payout.processedBy = staffActor;
        await payout.save();
        await require("../../services/management/financialLedger.service")
          .recordReferralPayoutLedger({ payout, settlementMethod: "PAYSTACK_TRANSFER", actorId: staffActor })
          .catch((err) => console.warn("[LEDGER REFERRAL PAYOUT]", err?.message || err));
        await notifyReferralPayoutPaid(payout, refStr);
      } else if (["failed", "reversed"].includes(providerStatus)) {
        const failMsg = transfer?.reason || `Paystack returned status "${providerStatus}".`;
        payout.paystackTransfer.lastError = failMsg;
        await payout.save();
        return res.status(502).json({ success: false, message: failMsg });
      } else {
        await payout.save();
      }

      await recordAdminAction({
        req,
        action: "REFERRAL_PAYOUT_PAYSTACK_TRANSFER_FINALIZED",
        targetType: "ReferralPayout",
        targetId: payout._id,
        newValue: {
          status: payout.status,
          reference: payout.paystackTransfer.reference,
          providerStatus,
        },
      });

      const plain = payout.toObject ? payout.toObject() : payout;
      delete plain.receipt?.publicId;
      return res.json({
        success: true,
        message:
          payout.status === "PAID"
            ? "OTP confirmed and referral payout transferred via Paystack."
            : "OTP submitted. Paystack transfer is now pending confirmation.",
        data: serializeReferralPayout(plain),
      });
    } catch (err) {
      const message = err.response?.data?.message || err.message || "Could not finalize Paystack transfer.";
      payout.paystackTransfer.lastError = String(message).slice(0, 1000);
      await payout.save().catch(() => {});
      const providerStatus = err.response?.status;
      return res.status(providerStatus && providerStatus >= 400 && providerStatus < 500 ? 400 : 502).json({
        success: false,
        message,
      });
    }
  }

  if (action === "RESEND_OTP") {
    const transferCode = payout.paystackTransfer?.transferCode;
    if (!transferCode || payout.paystackTransfer?.status !== "otp") {
      return res.status(409).json({
        success: false,
        message: "This payout is not awaiting a Paystack OTP.",
      });
    }
    try {
      const gateway = paymentService.getPaymentGateway();
      await gateway.resendTransferOtp({ transferCode, reason: "transfer" });
      return res.json({ success: true, message: "Paystack OTP resent." });
    } catch (err) {
      const message = err.response?.data?.message || err.message || "Could not resend OTP.";
      const providerStatus = err.response?.status;
      return res.status(providerStatus && providerStatus >= 400 && providerStatus < 500 ? 400 : 502).json({
        success: false,
        message,
      });
    }
  }

  if (action === "SYNC_TRANSFER") {
    const reference = payout.paystackTransfer?.reference;
    if (!reference) {
      return res.status(409).json({
        success: false,
        message: "No Paystack transfer has been initiated for this payout yet.",
      });
    }
    try {
      const gateway = paymentService.getPaymentGateway();
      const verified = await gateway.verifyTransfer(reference);
      const providerStatus = String(verified?.status || "").toLowerCase();
      payout.paystackTransfer.status = providerStatus || payout.paystackTransfer.status;
      if (providerStatus === "success") {
        payout.status = "PAID";
        payout.settlementMethod = "PAYSTACK_TRANSFER";
        payout.settlementReference = reference;
        payout.paidAt = new Date();
        payout.processedBy = staffActor;
        payout.paystackTransfer.lastError = "";
        await payout.save();
        await require("../../services/management/financialLedger.service")
          .recordReferralPayoutLedger({ payout, settlementMethod: "PAYSTACK_TRANSFER", actorId: staffActor })
          .catch((err) => console.warn("[LEDGER REFERRAL PAYOUT]", err?.message || err));
        await notifyReferralPayoutPaid(payout, reference);
        await recordAdminAction({
          req,
          action: "REFERRAL_PAYOUT_SETTLED",
          targetType: "ReferralPayout",
          targetId: payout._id,
          newValue: { status: "PAID", reference, providerStatus, synced: true },
        });
      } else if (["failed", "reversed"].includes(providerStatus)) {
        payout.paystackTransfer.lastError =
          verified?.reason || `Paystack returned status "${providerStatus}".`;
        await payout.save();
      } else {
        await payout.save();
      }

      const plain = payout.toObject ? payout.toObject() : payout;
      delete plain.receipt?.publicId;
      return res.json({
        success: true,
        message:
          payout.status === "PAID"
            ? "Paystack confirmed transfer success. Payout marked settled."
            : `Paystack transfer status: ${providerStatus || "pending"}.`,
        data: serializeReferralPayout(plain),
      });
    } catch (err) {
      const message = err.response?.data?.message || err.message || "Could not verify Paystack transfer.";
      const providerStatus = err.response?.status;
      return res.status(providerStatus && providerStatus >= 400 && providerStatus < 500 ? 400 : 502).json({
        success: false,
        message,
      });
    }
  }

  // action === "SETTLE" (manual receipt fallback)
  if (IN_FLIGHT_TRANSFER_STATUSES.includes(payout.paystackTransfer?.status)) {
    return res.status(409).json({
      success: false,
      message: "Cannot manually settle this payout while a Paystack transfer is in progress or awaiting OTP confirmation.",
    });
  }
  const refStr = typeof settlementReference === "string" ? settlementReference.trim() : "";
  if (refStr.length < 4 || refStr.length > 200) {
    return res.status(400).json({
      success: false,
      message: "Enter a valid bank transfer reference (4 to 200 characters).",
    });
  }
  if (!receiptBase64) {
    return res.status(400).json({
      success: false,
      message: "Upload the bank transfer receipt image before marking this payout settled.",
    });
  }

  const [earnAgg, paidAgg] = await Promise.all([
    ReferralEarning.aggregate([
      { $match: { referrer: payout.referrer, status: "COMPLETED" } },
      { $group: { _id: null, total: { $sum: "$commissionAmount" } } },
    ]),
    ReferralPayout.aggregate([
      { $match: { referrer: payout.referrer, status: "PAID" } },
      { $group: { _id: null, total: { $sum: "$amount" } } },
    ]),
  ]);
  const liveCompletedMinor = toMinor(earnAgg[0]?.total || 0);
  const livePaidMinor = toMinor(paidAgg[0]?.total || 0);
  const liveUnpaidMinor = Math.max(0, liveCompletedMinor - livePaidMinor);
  const payoutMinor =
    Number.isInteger(payout.amountMinor) && payout.amountMinor > 0
      ? payout.amountMinor
      : toMinor(payout.amount);
  if (payoutMinor > liveUnpaidMinor) {
    const payoutMajor = fromMinor(payoutMinor);
    const liveUnpaid = fromMinor(liveUnpaidMinor);
    return res.status(409).json({
      success: false,
      message: `Requested amount (NGN ${payoutMajor.toLocaleString()}) exceeds the affiliate's current unpaid balance (NGN ${liveUnpaid.toLocaleString()}), likely due to a recent refund. Decline this request so they can withdraw their updated balance.`,
    });
  }

  let uploadedReceipt = null;
  try {
    uploadedReceipt = await uploadManagementReceipt(
      receiptBase64,
      `management-receipts/referral-payouts/${payout.referrer}`,
    );
    payout.status = "PAID";
    payout.settlementMethod = "MANUAL";
    payout.settlementReference = refStr;
    if (typeof notes === "string" && notes.trim()) {
      payout.notes = notes.trim().slice(0, 2000);
    }
    payout.receipt = uploadedReceipt;
    payout.processedBy = staffActor;
    payout.paidAt = new Date();
    await payout.save();

    await require("../../services/management/financialLedger.service")
      .recordReferralPayoutLedger({ payout, settlementMethod: "MANUAL", actorId: staffActor })
      .catch((err) => console.warn("[LEDGER REFERRAL MANUAL PAYOUT]", err?.message || err));

    await recordAdminAction({
      req,
      action: "REFERRAL_PAYOUT_SETTLED",
      targetType: "ReferralPayout",
      targetId: payout._id,
      newValue: {
        status: "PAID",
        amount: payout.amount,
        settlementReference: refStr,
        receiptUploadedAt: uploadedReceipt.uploadedAt,
      },
    });

    dispatchNotification({
      recipient: payout.referrer,
      type: NOTIFICATION_TYPES.REFERRAL_REWARD,
      title: "Referral payout sent & receipt uploaded",
      message: `Munasaba sent NGN ${payout.amount.toLocaleString()} to your bank account (Ref: ${refStr}). Open your Referral Wallet to view your payment receipt.`,
      referenceId: payout._id,
      referenceType: "ReferralPayout",
      data: {
        screen: "Wallet",
        mode: "user_referral",
        payoutId: String(payout._id),
      },
    }).catch((err) => console.error("[REFERRAL PAYOUT NOTIFY]", err?.message || err));

    const plain = payout.toObject();
    delete plain.receipt?.publicId;
    return res.json({
      success: true,
      message: "Referral payout settled and receipt uploaded.",
      data: serializeReferralPayout({ ...plain, receipt: { format: uploadedReceipt.format, uploadedAt: uploadedReceipt.uploadedAt } }),
    });
  } catch (err) {
    if (uploadedReceipt?.publicId) await destroyManagementReceipt(uploadedReceipt.publicId);
    return res.status(err.statusCode || err.status || 500).json({
      success: false,
      message: err.message || "Could not settle referral payout.",
    });
  }
});

// @desc    Finance Admin views signed private receipt URL for a ReferralPayout
// @route   GET /api/admin/referrals/payouts/:payoutId/receipt
// @access  Private (Admin / Finance)
const getAdminReferralPayoutReceipt = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.payoutId)) {
    return res.status(400).json({ success: false, message: "Invalid payout ID" });
  }
  const payout = await ReferralPayout.findById(req.params.payoutId)
    .select("+receipt.publicId")
    .lean();
  if (!payout) {
    return res.status(404).json({ success: false, message: "Referral payout not found" });
  }
  if (!payout.receipt?.publicId) {
    return res.status(404).json({ success: false, message: "No receipt uploaded for this payout." });
  }
  const url = getSignedReceiptUrl(payout.receipt);
  await recordAdminAction({
    req,
    action: "REFERRAL_PAYOUT_RECEIPT_VIEWED",
    targetType: "ReferralPayout",
    targetId: payout._id,
  });
  res.set("Cache-Control", "no-store");
  return res.json({ success: true, data: { url, uploadedAt: payout.receipt.uploadedAt } });
});

module.exports = {
  getAdminReferralStats,
  getAdminReferralEarnings,
  getAdminReferrers,
  getAdminReferrerDetails,
  getAdminReferralPayouts,
  createDirectReferralPayout,
  settleOrRejectReferralPayout,
  getAdminReferralPayoutReceipt,
};
