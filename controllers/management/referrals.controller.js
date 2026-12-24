const asyncHandler = require("express-async-handler");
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

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const boundedInteger = (value, fallback, maximum) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, maximum) : fallback;
};
const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;

function serializeReferralPayout(p) {
  return {
    ...p,
    hasReceipt: Boolean(p.receipt?.uploadedAt),
    receipt: p.receipt?.uploadedAt
      ? { format: p.receipt.format, uploadedAt: p.receipt.uploadedAt }
      : undefined,
  };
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
          $gt: [{ $strLenCP: { $ifNull: ["$user.bankDetails.accountNumber", ""] } }, 0],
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
    .select("firstName surname email phoneNumber referralCode profilePicture roles isActive bankDetails createdAt referredAt referredBy")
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

  const paidOut = round2(
    payouts.filter((p) => p.status === "PAID").reduce((s, p) => s + Number(p.amount || 0), 0),
  );
  const requestedPayouts = round2(
    payouts.filter((p) => p.status === "REQUESTED").reduce((s, p) => s + Number(p.amount || 0), 0),
  );
  const unpaidBalance = Math.max(0, round2(totals.completedEarnings - paidOut));
  const availableUnrequestedBalance = Math.max(0, round2(unpaidBalance - requestedPayouts));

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
      .populate("referrer", "firstName surname email phoneNumber referralCode bankDetails")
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

// @desc    Management initiates & settles a direct manual referral payout with receipt upload
// @route   POST /api/admin/referrals/referrers/:id/payouts
// @access  Private (Finance / Admin)
const createDirectReferralPayout = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({ success: false, message: "Invalid referrer ID" });
  }
  const referrerId = new mongoose.Types.ObjectId(req.params.id);
  const { amount, settlementReference, notes, receiptBase64 } = req.body || {};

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

  const referrer = await User.findById(referrerId)
    .select("firstName surname email bankDetails")
    .lean();
  if (!referrer) {
    return res.status(404).json({ success: false, message: "Referrer not found" });
  }
  if (!referrer.bankDetails?.accountNumber) {
    return res.status(409).json({
      success: false,
      message: "This referrer has not added a payout bank account yet.",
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

  const totalEarned = round2(earnAgg[0]?.total || 0);
  const reserved = round2(paidAgg[0]?.reserved || 0);
  const availableToSettleDirectly = Math.max(0, round2(totalEarned - reserved));

  const payoutAmount = round2(amount);
  if (!Number.isFinite(payoutAmount) || payoutAmount <= 0) {
    return res.status(400).json({ success: false, message: "Enter a valid payout amount greater than zero." });
  }
  if (payoutAmount > availableToSettleDirectly) {
    return res.status(409).json({
      success: false,
      message: `Amount (NGN ${payoutAmount.toLocaleString()}) exceeds unrequested unpaid balance (NGN ${availableToSettleDirectly.toLocaleString()}). Settle any open payout request below first.`,
    });
  }

  let uploadedReceipt = null;
  try {
    uploadedReceipt = await uploadManagementReceipt(
      receiptBase64,
      `management-receipts/referral-payouts/${referrerId}`,
    );
    const staffActor = req.managementStaff?._id || req.user.id;
    const now = new Date();
    const created = await ReferralPayout.create({
      referrer: referrerId,
      amount: payoutAmount,
      currency: "NGN",
      status: "PAID",
      requestedByRole: "ADMIN",
      bankDetails: {
        bankName: referrer.bankDetails.bankName || "",
        bankCode: referrer.bankDetails.bankCode || "",
        accountName: referrer.bankDetails.accountName || "",
        accountNumber: referrer.bankDetails.accountNumber || "",
      },
      settlementReference: refStr,
      notes: typeof notes === "string" ? notes.trim().slice(0, 2000) : "",
      receipt: uploadedReceipt,
      processedBy: staffActor,
      paidAt: now,
    });

    await recordAdminAction({
      req,
      action: "REFERRAL_PAYOUT_SETTLED_DIRECT",
      targetType: "ReferralPayout",
      targetId: created._id,
      newValue: {
        referrer: referrerId,
        amount: payoutAmount,
        settlementReference: refStr,
        receiptUploadedAt: uploadedReceipt.uploadedAt,
      },
    });

    dispatchNotification({
      recipient: referrerId,
      type: NOTIFICATION_TYPES.REFERRAL_REWARD,
      title: "Referral payout sent & receipt uploaded",
      message: `Munasaba sent NGN ${payoutAmount.toLocaleString()} to your bank account (Ref: ${refStr}). Open your Referral Wallet to view your payment receipt.`,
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

// @desc    Management settles (with receipt), rejects, or resolves support flag on a ReferralPayout
// @route   POST /api/admin/referrals/payouts/:payoutId/settle
// @access  Private (Finance / Admin)
const settleOrRejectReferralPayout = asyncHandler(async (req, res) => {
  const { payoutId } = req.params;
  if (!mongoose.isValidObjectId(payoutId)) {
    return res.status(400).json({ success: false, message: "Invalid payout ID" });
  }
  const { action = "SETTLE", settlementReference, notes, receiptBase64, resolution } = req.body || {};
  if (!["SETTLE", "REJECT", "RESOLVE_FLAG"].includes(action)) {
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

  // action === "SETTLE"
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
  const liveCompleted = round2(earnAgg[0]?.total || 0);
  const livePaid = round2(paidAgg[0]?.total || 0);
  const liveUnpaid = Math.max(0, round2(liveCompleted - livePaid));
  if (round2(payout.amount) > liveUnpaid) {
    return res.status(409).json({
      success: false,
      message: `Requested amount (NGN ${round2(payout.amount).toLocaleString()}) exceeds the affiliate's current unpaid balance (NGN ${liveUnpaid.toLocaleString()}), likely due to a recent refund. Decline this request so they can withdraw their updated balance.`,
    });
  }

  let uploadedReceipt = null;
  try {
    uploadedReceipt = await uploadManagementReceipt(
      receiptBase64,
      `management-receipts/referral-payouts/${payout.referrer}`,
    );
    payout.status = "PAID";
    payout.settlementReference = refStr;
    if (typeof notes === "string" && notes.trim()) {
      payout.notes = notes.trim().slice(0, 2000);
    }
    payout.receipt = uploadedReceipt;
    payout.processedBy = staffActor;
    payout.paidAt = new Date();
    await payout.save();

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
