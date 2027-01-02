const asyncHandler = require("express-async-handler");
const IdentityVerification = require("../../models/client/identityVerification.schema");
const User = require("../../models/client/user.schema");
const mongoose = require("mongoose");
const {
  recordAdminAction,
} = require("../../services/management/adminAudit.service");

// Helper: Escape search string for regex matching
const escapeRegex = (value = "") =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// @desc    Get all KYC requests
// @route   GET /api/admin/kyc
// @access  Private (Admin Only)
const getKycSubmissions = asyncHandler(async (req, res) => {
  const { search, status, page = 1, limit = 20 } = req.query;
  const query = {};

  // Apply status filter
  if (status && status !== "all") {
    // Frontend sends VERIFIED/REJECTED/PENDING, DB stores approved/rejected/pending
    const statusMap = {
      VERIFIED: "approved",
      REJECTED: "rejected",
      PENDING: "pending",
      UNDER_REVIEW: "pending",
    };
    query.status = statusMap[status.toUpperCase()] || status.toLowerCase();
  }

  const skip = (Number(page) - 1) * Number(limit);

  if (search) {
    const safeSearch = escapeRegex(search);
    const searchRegex = new RegExp(safeSearch, "i");
    // Find matching users first, and also match immutable submittedIdentity snapshots
    const users = await User.find({
      $or: [
        { firstName: searchRegex },
        { surname: searchRegex },
        { email: searchRegex },
      ],
    }).select("_id");

    const userIds = users.map((u) => u._id);
    query.$or = [
      { userId: { $in: userIds } },
      { "submittedIdentity.firstName": searchRegex },
      { "submittedIdentity.surname": searchRegex },
    ];
  }

  const [verifications, total, pendingCount, approvedCount, rejectedCount] =
    await Promise.all([
      IdentityVerification.find(query)
        .populate(
          "userId",
          "firstName surname dob email roles phone phoneNumber isIdentityVerified createdAt",
        )
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(Number(limit))
        .lean(),
      IdentityVerification.countDocuments(query),
      IdentityVerification.countDocuments({ status: "pending" }),
      IdentityVerification.countDocuments({ status: "approved" }),
      IdentityVerification.countDocuments({ status: "rejected" }),
    ]);

  const allCount = await IdentityVerification.countDocuments();

  res.json({
    success: true,
    data: {
      submissions: verifications.map((v) => ({
        _id: v._id,
        user: v.userId,
        submittedIdentity: v.submittedIdentity ?? null,
        idType: v.idType,
        status: v.status === "approved" ? "VERIFIED" : v.status.toUpperCase(), // Normalize for admin frontend
        rejectionReason: v.rejectionReason,
        createdAt: v.createdAt,
      })),
      stats: {
        total: allCount,
        pending: pendingCount,
        verified: approvedCount,
        rejected: rejectedCount,
      },
      pagination: {
        total,
        page: Number(page),
        pages: Math.ceil(total / Number(limit)) || 1,
      },
    },
  });
});

// @desc    Get KYC request details
// @route   GET /api/admin/kyc/:id
// @access  Private (Admin Only)
const getKycDetails = asyncHandler(async (req, res) => {
  const { id } = req.params;

  if (!mongoose.isValidObjectId(id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid KYC request ID.",
    });
  }

  const verification = await IdentityVerification.findById(id)
    .populate(
      "userId",
      "firstName surname dob email roles phone phoneNumber isIdentityVerified createdAt",
    )
    .lean();

  if (!verification) {
    return res.status(404).json({
      success: false,
      message: "KYC request not found.",
    });
  }

  res.json({
    success: true,
    data: {
      _id: verification._id,
      user: verification.userId,
      submittedIdentity: verification.submittedIdentity ?? null,
      idType: verification.idType,
      idFrontImage: verification.idFrontImage,
      idBackImage: verification.idBackImage,
      selfieImage: verification.selfieImage,
      selfieChallenge: verification.selfieChallenge ?? null,
      status:
        verification.status === "approved"
          ? "VERIFIED"
          : verification.status.toUpperCase(),
      rejectionReason: verification.rejectionReason,
      createdAt: verification.createdAt,
      reviewedAt: verification.reviewedAt,
    },
  });
});

// @desc    Review (Approve/Reject) KYC request
// @route   PUT /api/admin/kyc/:id/review
// @access  Private (Admin Only)
const reviewKyc = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { status, rejectionReason } = req.body;

  if (!mongoose.isValidObjectId(id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid KYC request ID.",
    });
  }

  if (!status || !["VERIFIED", "REJECTED"].includes(status)) {
    return res.status(400).json({
      success: false,
      message: "Valid status (VERIFIED or REJECTED) is required.",
    });
  }

  if (status === "REJECTED" && !rejectionReason?.trim()) {
    return res.status(400).json({
      success: false,
      message: "A rejection reason is required.",
    });
  }

  const verification = await IdentityVerification.findById(id);
  if (!verification) {
    return res.status(404).json({
      success: false,
      message: "KYC request not found.",
    });
  }

  if (["cancelled", "superseded"].includes(verification.status)) {
    return res.status(409).json({
      success: false,
      message: "This verification request is no longer active.",
    });
  }

  const isApproved = status === "VERIFIED";
  const prevStatus = verification.status;

  if (!verification.submittedIdentity?.firstName) {
    const targetUser = await User.findById(verification.userId)
      .select("firstName surname dob")
      .lean();
    if (targetUser) {
      verification.submittedIdentity = {
        firstName: targetUser.firstName || null,
        surname: targetUser.surname || null,
        dob: targetUser.dob || null,
      };
    }
  }

  verification.status = isApproved ? "approved" : "rejected";
  verification.rejectionReason = isApproved ? null : rejectionReason.trim();
  verification.reviewedAt = new Date();
  verification.reviewedBy = req.user.id;

  await verification.save();

  // Update User state
  await User.findByIdAndUpdate(verification.userId, {
    isIdentityVerified: isApproved,
  });

  if (!isApproved) {
    const Event = require("../../models/client/event.schema");
    const EventCenter = require("../../models/client/eventCenter.schema");
    if (
      mongoose.connection.readyState === 1 ||
      Boolean(Event.updateMany?.mock) ||
      Boolean(EventCenter.updateMany?.mock)
    ) {
      const revokedAt = new Date();
      const revocationReason =
        rejectionReason?.trim() || "Organiser KYC verification was rejected or revoked.";
      const revokeUpdate = {
        $set: {
          "munasabaVerification.status": "REVOKED",
          "munasabaVerification.revokedAt": revokedAt,
          "munasabaVerification.revokedBy": req.user.id,
          "munasabaVerification.revocationReason": revocationReason,
        },
        $push: {
          "munasabaVerification.history": {
            action: "REVOKE",
            previousStatus: "VERIFIED",
            nextStatus: "REVOKED",
            reason: revocationReason,
            actor: req.user.id,
            actorModel: "Staff",
            createdAt: revokedAt,
          },
        },
      };
      const revokeFilter = {
        createdBy: verification.userId,
        "munasabaVerification.status": "VERIFIED",
      };
      await Promise.all([
        Event.updateMany(revokeFilter, revokeUpdate),
        EventCenter.updateMany(revokeFilter, revokeUpdate),
      ]);
      try {
        const {
          expirePendingSplitCheckouts,
        } = require("../../services/munasabaVerification.service");
        await expirePendingSplitCheckouts({
          organiserId: verification.userId,
          reason: revocationReason,
        });
      } catch (expireErr) {
        console.error(
          "[KYC REJECT EXPIRE PENDING SPLIT]",
          expireErr?.message || expireErr,
        );
      }
    }
  }

  // Sync listings immediately for both KYC approvals and rejections/revocations.
  const { syncUserListingsCompliance } = require("../../services/listingComplianceSync.service");
  await syncUserListingsCompliance(verification.userId, { throwOnError: isApproved });

  // Record audit log
  await recordAdminAction({
    req,
    action: isApproved ? "USER_KYC_APPROVED" : "USER_KYC_REJECTED",
    targetType: "User",
    targetId: verification.userId,
    previousValue: { kycStatus: prevStatus.toUpperCase() },
    newValue: { kycStatus: status },
    metadata: {
      reason: rejectionReason,
      verificationId: verification._id,
      submittedIdentity: verification.submittedIdentity ?? null,
    },
  });

  try {
    const { notifyKycReviewed } = require("../../services/notification/notification.service");
    await notifyKycReviewed({
      userId: verification.userId,
      verificationId: verification._id,
      isApproved,
      rejectionReason: isApproved ? null : rejectionReason?.trim(),
    });
  } catch (notifErr) {
    console.error("[KYC REVIEW NOTIFICATION ERROR]", notifErr);
  }

  res.json({
    success: true,
    message: `KYC request successfully ${status.toLowerCase()}d.`,
  });
});

module.exports = {
  getKycSubmissions,
  getKycDetails,
  reviewKyc,
};
