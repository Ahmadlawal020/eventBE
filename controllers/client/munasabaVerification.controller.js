const crypto = require("crypto");
const mongoose = require("mongoose");
const User = require("../../models/client/user.schema");
const {
  MUNASABA_VERIFICATION_PUBLIC_FIELDS,
  resolveListingModel,
  isListingMunasabaVerified,
} = require("../../services/munasabaVerification.service");
const {
  uploadVerificationAttachment,
  getSignedAttachmentUrl,
  destroyVerificationAttachment,
} = require("../../services/management/verificationAttachment.service");

const ACTIVE_PENDING_STATUSES = [
  "REQUESTED",
  "MEETING_SCHEDULED",
  "UNDER_REVIEW",
];

const MAX_ATTACHMENTS_PER_LISTING = 10;

function serializeClientAttachment(att) {
  return {
    attachmentId: att.attachmentId,
    label: att.label || "Supporting document",
    format: att.format,
    resourceType: att.resourceType || (att.format === "pdf" ? "raw" : "image"),
    mimeType: att.mimeType,
    bytes: att.bytes,
    uploadedAt: att.uploadedAt,
    uploadedByModel: att.uploadedByModel || "Staff",
  };
}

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
        `createdBy occurrence ${MUNASABA_VERIFICATION_PUBLIC_FIELDS} +munasabaVerification.meeting +munasabaVerification.dossier`,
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
        attachments: (mv.dossier?.attachments || []).map(serializeClientAttachment),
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

const uploadOrganiserVerificationAttachment = async (req, res) => {
  let uploaded = null;
  try {
    const { model } = resolveListingModel(req.params.type);
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid listing ID." });
    }

    const { fileBase64, label, fileName } = req.body || {};
    const rawLabel =
      typeof label === "string" && label.trim()
        ? label.trim()
        : typeof fileName === "string" && fileName.trim()
          ? fileName.trim()
          : "";
    const cleanLabel = rawLabel.slice(0, 120);
    if (!cleanLabel) {
      return res.status(400).json({
        success: false,
        message: "Provide a document label (e.g., CAC Certificate or Event Permit).",
      });
    }

    const listing = await model
      .findById(id)
      .select("createdBy munasabaVerification.status +munasabaVerification.dossier");
    if (!listing) {
      return res.status(404).json({ success: false, message: "Listing not found." });
    }
    if (String(listing.createdBy) !== String(req.user.id)) {
      return res.status(403).json({
        success: false,
        message: "Only the listing owner can upload supporting documents.",
      });
    }

    const owner = await User.findById(req.user.id).select("isIdentityVerified").lean();
    if (!owner?.isIdentityVerified) {
      return res.status(409).json({
        success: false,
        message: "Complete identity verification (KYC) before uploading verification documents.",
      });
    }

    const currentAttachments = listing.munasabaVerification?.dossier?.attachments || [];
    if (currentAttachments.length >= MAX_ATTACHMENTS_PER_LISTING) {
      return res.status(400).json({
        success: false,
        message: `You can upload up to ${MAX_ATTACHMENTS_PER_LISTING} documents per listing.`,
      });
    }

    uploaded = await uploadVerificationAttachment(fileBase64, "munasaba-verification");

    const status = listing.munasabaVerification?.status || "NONE";
    const attachment = {
      attachmentId: crypto.randomUUID(),
      label: cleanLabel,
      publicId: uploaded.publicId,
      format: uploaded.format,
      resourceType: uploaded.resourceType,
      mimeType: uploaded.mimeType,
      bytes: uploaded.bytes,
      uploadedAt: uploaded.uploadedAt,
      uploadedBy: req.user.id,
      uploadedByModel: "User",
    };

    await model.findByIdAndUpdate(
      id,
      {
        $push: {
          "munasabaVerification.dossier.attachments": attachment,
          "munasabaVerification.history": {
            action: "ORGANISER_ATTACHMENT_UPLOADED",
            previousStatus: status,
            nextStatus: status,
            reason: `Organiser uploaded supporting document: ${cleanLabel}`,
            actor: req.user.id,
            actorModel: "User",
            createdAt: attachment.uploadedAt,
          },
        },
      },
      { new: true, runValidators: true },
    );

    uploaded = null;

    return res.status(201).json({
      success: true,
      message: "Supporting document uploaded.",
      data: { attachment: serializeClientAttachment(attachment) },
    });
  } catch (error) {
    if (uploaded?.publicId) {
      await destroyVerificationAttachment(uploaded);
    }
    console.error("[ORGANISER UPLOAD VERIFICATION ATTACHMENT]", error);
    return res.status(error.statusCode || error.status || 500).json({
      success: false,
      message:
        error.statusCode || error.status
          ? error.message
          : "Could not upload supporting document.",
    });
  }
};

const getOrganiserVerificationAttachmentUrl = async (req, res) => {
  try {
    const { model } = resolveListingModel(req.params.type);
    const { id, attachmentId } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid listing ID." });
    }

    const listing = await model
      .findById(id)
      .select("createdBy munasabaVerification.status +munasabaVerification.dossier")
      .lean();
    if (!listing) {
      return res.status(404).json({ success: false, message: "Listing not found." });
    }
    if (String(listing.createdBy) !== String(req.user.id)) {
      return res.status(403).json({
        success: false,
        message: "Only the listing owner can view supporting documents.",
      });
    }

    const attachments = listing.munasabaVerification?.dossier?.attachments || [];
    const attachment = attachments.find((att) => att.attachmentId === attachmentId);
    if (!attachment) {
      return res.status(404).json({ success: false, message: "Supporting document not found." });
    }
    if (attachment.uploadedByModel !== "User") {
      return res.status(403).json({
        success: false,
        message: "Management-uploaded internal documents cannot be opened here.",
      });
    }

    const url = getSignedAttachmentUrl(attachment, 300);
    if (!url) {
      return res.status(404).json({
        success: false,
        message: "No downloadable file is linked to this attachment.",
      });
    }

    return res.status(200).json({
      success: true,
      data: {
        url,
        label: attachment.label,
        format: attachment.format,
        mimeType: attachment.mimeType,
        uploadedAt: attachment.uploadedAt,
      },
    });
  } catch (error) {
    console.error("[ORGANISER GET VERIFICATION ATTACHMENT]", error);
    return res.status(error.statusCode || error.status || 500).json({
      success: false,
      message:
        error.statusCode || error.status
          ? error.message
          : "Could not open supporting document.",
    });
  }
};

const deleteOrganiserVerificationAttachment = async (req, res) => {
  try {
    const { model } = resolveListingModel(req.params.type);
    const { id, attachmentId } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid listing ID." });
    }

    const listing = await model
      .findById(id)
      .select("createdBy munasabaVerification.status +munasabaVerification.dossier")
      .lean();
    if (!listing) {
      return res.status(404).json({ success: false, message: "Listing not found." });
    }
    if (String(listing.createdBy) !== String(req.user.id)) {
      return res.status(403).json({
        success: false,
        message: "Only the listing owner can remove supporting documents.",
      });
    }
    if (listing.munasabaVerification?.status === "VERIFIED") {
      return res.status(409).json({
        success: false,
        message: "Documents cannot be removed after a listing is Munasaba Verified.",
      });
    }

    const attachments = listing.munasabaVerification?.dossier?.attachments || [];
    const attachment = attachments.find((att) => att.attachmentId === attachmentId);
    if (!attachment) {
      return res.status(404).json({ success: false, message: "Supporting document not found." });
    }
    if (attachment.uploadedByModel !== "User") {
      return res.status(403).json({
        success: false,
        message: "Only documents you uploaded can be removed.",
      });
    }

    const status = listing.munasabaVerification?.status || "NONE";
    await model.findByIdAndUpdate(id, {
      $pull: { "munasabaVerification.dossier.attachments": { attachmentId } },
      $push: {
        "munasabaVerification.history": {
          action: "ORGANISER_ATTACHMENT_REMOVED",
          previousStatus: status,
          nextStatus: status,
          reason: `Organiser removed supporting document: ${attachment.label || attachmentId}`,
          actor: req.user.id,
          actorModel: "User",
          createdAt: new Date(),
        },
      },
    });

    await destroyVerificationAttachment(attachment);

    return res.status(200).json({
      success: true,
      message: "Supporting document removed.",
    });
  } catch (error) {
    console.error("[ORGANISER DELETE VERIFICATION ATTACHMENT]", error);
    return res.status(error.statusCode || error.status || 500).json({
      success: false,
      message:
        error.statusCode || error.status
          ? error.message
          : "Could not remove supporting document.",
    });
  }
};

module.exports = {
  requestMunasabaVerification,
  getMunasabaVerificationStatus,
  uploadOrganiserVerificationAttachment,
  getOrganiserVerificationAttachmentUrl,
  deleteOrganiserVerificationAttachment,
};
