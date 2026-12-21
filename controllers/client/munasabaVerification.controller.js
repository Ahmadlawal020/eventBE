const mongoose = require("mongoose");
const User = require("../../models/client/user.schema");
const {
  resolveListingModel,
  isListingMunasabaVerified,
} = require("../../services/munasabaVerification.service");

const ACTIVE_PENDING_STATUSES = [
  "REQUESTED",
  "MEETING_SCHEDULED",
  "UNDER_REVIEW",
];

const requestMunasabaVerification = async (req, res) => {
  try {
    const { model, type } = resolveListingModel(req.params.type);
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid listing ID." });
    }

    const rawNotes = req.body?.notes;
    const requestNotes =
      typeof rawNotes === "string" ? rawNotes.trim().slice(0, 1000) : "";

    const listing = await model.findById(id).select("createdBy munasabaVerification occurrence status title venueName");
    if (!listing) {
      return res.status(404).json({ success: false, message: "Listing not found." });
    }
    if (String(listing.createdBy) !== String(req.user.id)) {
      return res.status(403).json({
        success: false,
        message: "Only the listing owner can request Munasaba Verified status.",
      });
    }

    const owner = await User.findById(req.user.id)
      .select("isIdentityVerified vendorAccountCode bankDetails")
      .lean();
    if (!owner?.isIdentityVerified) {
      return res.status(409).json({
        success: false,
        message:
          "Complete identity verification (KYC) before applying for Munasaba Verified.",
      });
    }

    const currentStatus = listing.munasabaVerification?.status || "NONE";
    if (currentStatus === "VERIFIED" && isListingMunasabaVerified(listing, type)) {
      return res.status(409).json({
        success: false,
        message: "This listing is already Munasaba Verified.",
      });
    }
    if (ACTIVE_PENDING_STATUSES.includes(currentStatus)) {
      return res.status(409).json({
        success: false,
        message: "A Munasaba Verified request is already in progress for this listing.",
      });
    }

    const now = new Date();
    const updated = await model.findOneAndUpdate(
      { _id: id, createdBy: req.user.id },
      {
        $set: {
          "munasabaVerification.status": "REQUESTED",
          "munasabaVerification.requestedAt": now,
          "munasabaVerification.requestedBy": req.user.id,
          "munasabaVerification.requestNotes": requestNotes,
          "munasabaVerification.rejectedAt": null,
          "munasabaVerification.rejectionReason": null,
        },
        $push: {
          "munasabaVerification.history": {
            action: "REQUESTED",
            previousStatus: currentStatus,
            nextStatus: "REQUESTED",
            reason: requestNotes || "Organiser requested Munasaba verification",
            actor: req.user.id,
            actorModel: "User",
            createdAt: now,
          },
        },
      },
      { new: true },
    ).select("munasabaVerification");

    const hasSubaccount = Boolean(owner.vendorAccountCode);
    return res.status(200).json({
      success: true,
      message: hasSubaccount
        ? "Munasaba Verified request submitted. Our team will reach out to schedule a meeting."
        : "Munasaba Verified request submitted. Connect a Paystack split payout account before management can approve this listing.",
      data: {
        status: updated?.munasabaVerification?.status || "REQUESTED",
        requestedAt: updated?.munasabaVerification?.requestedAt || now,
        prerequisites: {
          isIdentityVerified: true,
          hasSubaccount,
          hasBankDetails: Boolean(
            owner.bankDetails?.accountNumber && owner.bankDetails?.bankCode,
          ),
        },
      },
    });
  } catch (error) {
    console.error("[REQUEST MUNASABA VERIFICATION]", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode
        ? error.message
        : "Could not submit verification request.",
    });
  }
};

const getMunasabaVerificationStatus = async (req, res) => {
  try {
    const { model, type } = resolveListingModel(req.params.type);
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid listing ID." });
    }

    const listing = await model
      .findById(id)
      .select(
        "createdBy occurrence munasabaVerification +munasabaVerification.meeting",
      )
      .lean();
    if (!listing) {
      return res.status(404).json({ success: false, message: "Listing not found." });
    }
    if (String(listing.createdBy) !== String(req.user.id)) {
      return res.status(403).json({
        success: false,
        message: "Only the listing owner can view verification status.",
      });
    }

    const owner = await User.findById(req.user.id)
      .select("isIdentityVerified vendorAccountCode bankDetails")
      .lean();

    const mv = listing.munasabaVerification || {};
    const meeting = mv.meeting
      ? {
          scheduledAt: mv.meeting.scheduledAt || null,
          completedAt: mv.meeting.completedAt || null,
          mode: mv.meeting.mode || null,
          location: mv.meeting.location || null,
        }
      : null;

    return res.status(200).json({
      success: true,
      data: {
        type,
        listingId: String(id),
        status: mv.status || "NONE",
        isVerified: isListingMunasabaVerified(listing, type),
        requestedAt: mv.requestedAt || null,
        verifiedAt: mv.verifiedAt || null,
        verifiedOccurrence: mv.verifiedOccurrence ?? null,
        rejectedAt: mv.rejectedAt || null,
        rejectionReason: mv.rejectionReason || null,
        revokedAt: mv.revokedAt || null,
        revocationReason: mv.revocationReason || null,
        meeting,
        prerequisites: {
          isIdentityVerified: Boolean(owner?.isIdentityVerified),
          hasSubaccount: Boolean(owner?.vendorAccountCode),
          hasBankDetails: Boolean(
            owner?.bankDetails?.accountNumber && owner?.bankDetails?.bankCode,
          ),
        },
      },
    });
  } catch (error) {
    console.error("[GET MUNASABA VERIFICATION STATUS]", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode
        ? error.message
        : "Could not load verification status.",
    });
  }
};

module.exports = {
  requestMunasabaVerification,
  getMunasabaVerificationStatus,
};
