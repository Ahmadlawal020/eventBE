const asyncHandler = require("express-async-handler");
const IdentityVerification = require("../../models/client/identityVerification.schema");
const SelfieChallenge = require("../../models/client/selfieChallenge.schema");
const EventMedia = require("../../models/client/eventMedia.schema");
const User = require("../../models/client/user.schema");
const cloudinary = require("../../utils/cloudinary");

const KYC_UPLOAD_MAX_AGE_MS = 60 * 60 * 1000;
const PUBLIC_ID_PATTERN = /^[A-Za-z0-9_\-/]{1,255}$/;

async function validateKycImage(userId, image, label) {
  if (!image || typeof image !== "object") {
    return { ok: false, message: `${label} is required.` };
  }
  const { url, publicId } = image;
  if (typeof publicId !== "string" || !PUBLIC_ID_PATTERN.test(publicId) || publicId.includes("..")) {
    return { ok: false, message: `Invalid ${label} reference.` };
  }
  const cloudName = cloudinary.config().cloud_name;
  const expectedPrefix = `https://res.cloudinary.com/${cloudName}/image/upload/`;
  if (typeof url !== "string" || !url.startsWith(expectedPrefix) || !url.includes(`/${publicId}.`)) {
    return { ok: false, message: `${label} URL does not match the uploaded document.` };
  }
  const reusedByOther = await IdentityVerification.exists({
    userId: { $ne: userId },
    $or: [
      { "idFrontImage.publicId": publicId },
      { "idBackImage.publicId": publicId },
      { "selfieImage.publicId": publicId },
    ],
  });
  if (reusedByOther) {
    return { ok: false, message: `${label} cannot be reused from another account.` };
  }
  const tracked = await EventMedia.findOne({
    publicId,
    owner: userId,
    state: { $in: ["READY", "ATTACHED"] },
  }).lean();
  if (tracked && tracked.url === url) {
    return { ok: true, tracked: true };
  }
  try {
    const resource = await cloudinary.api.resource(publicId, { resource_type: "image" });
    const createdAt = new Date(resource?.created_at).getTime();
    if (!Number.isFinite(createdAt) || Date.now() - createdAt > KYC_UPLOAD_MAX_AGE_MS) {
      return { ok: false, message: `Please upload a fresh ${label}.` };
    }
  } catch {
    return { ok: false, message: `${label} could not be verified. Please capture and upload it again.` };
  }
  return { ok: true, tracked: false };
}

/**
 * Helper: destroy a Cloudinary image safely (fire-and-forget style)
 */
const destroyCloudinaryImage = async (publicId) => {
  if (!publicId) return;
  try {
    await cloudinary.uploader.destroy(publicId);
  } catch (err) {
    console.error("[KYC CLOUDINARY DELETE ERROR]", publicId, err);
  }
};

// @desc    Submit identity verification (KYC)
// @route   POST /api/kyc/submit
// @access  Private
const submitKyc = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const { idType, idFrontImage, idBackImage, selfieImage, selfieChallengeSessionId } = req.body;

  // ── Validation ──
  if (!idType || !idFrontImage?.url || !idFrontImage?.publicId || !selfieImage?.url || !selfieImage?.publicId) {
    return res.status(400).json({
      message:
        "idType, idFrontImage (url + publicId), and selfieImage (url + publicId) are required.",
    });
  }

  // For non-passport types, back image is required
  if (idType !== "PP" && (!idBackImage?.url || !idBackImage?.publicId)) {
    return res.status(400).json({
      message: "Back of ID image is required for this document type.",
    });
  }

  const submittedPublicIds = [
    idFrontImage.publicId,
    ...(idType !== "PP" || idBackImage?.publicId ? [idBackImage.publicId] : []),
    selfieImage.publicId,
  ];
  if (new Set(submittedPublicIds).size !== submittedPublicIds.length) {
    return res.status(400).json({
      message: "Each identity verification photo must be a separate uploaded image.",
    });
  }

  const frontCheck = await validateKycImage(userId, idFrontImage, "front ID image");
  if (!frontCheck.ok) return res.status(400).json({ message: frontCheck.message });
  if (idType !== "PP" || idBackImage) {
    const backCheck = await validateKycImage(userId, idBackImage, "back ID image");
    if (!backCheck.ok) return res.status(400).json({ message: backCheck.message });
  }
  const selfieCheck = await validateKycImage(userId, selfieImage, "selfie image");
  if (!selfieCheck.ok) return res.status(400).json({ message: selfieCheck.message });

  // Check if the user exists and has legal name populated before accepting KYC
  const user = await User.findById(userId)
    .select("firstName surname dob isIdentityVerified")
    .lean();

  if (!user) {
    return res.status(404).json({
      message: "User not found.",
    });
  }

  if (!user.firstName?.trim() || !user.surname?.trim()) {
    return res.status(400).json({
      message:
        "Please enter your legal first name and surname in Personal Info before submitting identity verification.",
    });
  }

  // Check if there is an active (pending or approved) verification request
  const existing = await IdentityVerification.findOne({ userId }).sort({
    createdAt: -1,
  });

  if (
    user.isIdentityVerified ||
    (existing && (existing.status === "pending" || existing.status === "approved"))
  ) {
    return res.status(400).json({
      message: "You already have an active identity verification request.",
    });
  }

  if (!["DL", "PP", "ID"].includes(idType) ||
      typeof selfieChallengeSessionId !== "string" || selfieChallengeSessionId.length !== 36) {
    return res.status(400).json({ message: "Complete a new guided selfie challenge before submitting." });
  }
  // Atomic single-use claim. This authenticates the session, NOT the footage.
  const challenge = await SelfieChallenge.findOneAndUpdate({
    userId, sessionId: selfieChallengeSessionId, usedAt: null,
    expiresAt: { $gt: new Date() },
  }, { $set: { usedAt: new Date() } }, { new: true });
  if (!challenge) {
    return res.status(409).json({ message: "Your selfie session expired or was already used. Please repeat the challenge." });
  }

  // Preserve rejected KYC submission as immutable historical record instead of hard-deleting
  if (existing) {
    await IdentityVerification.updateOne(
      { _id: existing._id },
      { $set: { status: "superseded", supersededAt: new Date() } }
    );
  }

  // ── Create new verification record with immutable identity snapshot ──
  const verification = await IdentityVerification.create({
    userId,
    submittedIdentity: {
      firstName: user.firstName.trim(),
      surname: user.surname.trim(),
      dob: user.dob || null,
    },
    idType,
    idFrontImage: {
      url: idFrontImage.url,
      publicId: idFrontImage.publicId,
    },
    idBackImage: idBackImage
      ? {
          url: idBackImage.url,
          publicId: idBackImage.publicId,
        }
      : null,
    selfieImage: {
      url: selfieImage.url,
      publicId: selfieImage.publicId,
    },
    selfieChallenge: {
      sessionId: challenge.sessionId, steps: challenge.steps,
      reportedAt: challenge.usedAt, assessment: "app_reported_unverified",
    },
    status: "pending",
  });

  // ── Update user: mark identity as NOT yet verified (pending review) ──
  await Promise.all([
    User.findByIdAndUpdate(userId, { isIdentityVerified: false }),
    EventMedia.updateMany(
      { owner: userId, publicId: { $in: submittedPublicIds } },
      { $set: { state: "ATTACHED" } }
    ),
  ]);

  res.status(201).json({
    message: "Identity verification submitted successfully.",
    verification: {
      id: verification._id,
      status: verification.status,
      idType: verification.idType,
      createdAt: verification.createdAt,
    },
  });
});

// @desc    Get KYC verification status
// @route   GET /api/kyc/status
// @access  Private
const getKycStatus = asyncHandler(async (req, res) => {
  const userId = req.user.id;

  const verification = await IdentityVerification.findOne({ userId })
    .sort({ createdAt: -1 })
    .lean();

  if (!verification || verification.status === "cancelled" || verification.status === "superseded") {
    return res.json({
      hasSubmitted: false,
      status: null,
      verification: null,
    });
  }

  res.json({
    hasSubmitted: true,
    status: verification.status,
    verification: {
      id: verification._id,
      idType: verification.idType,
      status: verification.status,
      submittedIdentity: verification.submittedIdentity || null,
      rejectionReason: verification.rejectionReason,
      idFrontImage: verification.idFrontImage ? { url: verification.idFrontImage.url } : null,
      idBackImage: verification.idBackImage ? { url: verification.idBackImage.url } : null,
      selfieImage: verification.selfieImage ? { url: verification.selfieImage.url } : null,
      createdAt: verification.createdAt,
      reviewedAt: verification.reviewedAt,
    },
  });
});

// @desc    Cancel active KYC request
// @route   DELETE /api/kyc/cancel
// @access  Private
const cancelKyc = asyncHandler(async (req, res) => {
  const userId = req.user.id;

  const verification = await IdentityVerification.findOne({ userId }).sort({
    createdAt: -1,
  });

  if (!verification) {
    return res.status(404).json({
      message: "No active identity verification request found.",
    });
  }

  if (verification.status !== "pending") {
    return res.status(400).json({
      message: `Cannot cancel a verification request that is already ${verification.status}.`,
    });
  }

  // Mark verification cancelled rather than hard-deleting audit evidence
  verification.status = "cancelled";
  verification.supersededAt = new Date();
  await verification.save();

  // Update user verified flag to false
  await User.findByIdAndUpdate(userId, { isIdentityVerified: false });

  res.json({
    message: "Identity verification request cancelled successfully.",
  });
});

module.exports = {
  submitKyc,
  getKycStatus,
  cancelKyc,
};
