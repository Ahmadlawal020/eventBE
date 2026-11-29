const mongoose = require("mongoose");
const EventCenterRefund = require("../../models/client/eventCenterRefund.schema");
const Venue = require("../../models/client/eventCenter.schema");
const { hasVenuePermission } = require("../../services/venueAccess.service");
const cloudinary = require("../../utils/cloudinary");
const MAX_BYTES = 5 * 1024 * 1024;

function settlementFilter(req) {
  const id = req.headers?.["x-refund-settlement-id"] || req.body?.settlementId;
  if (typeof id !== "string" || !id)
    throw Object.assign(Error("Prepare refund settlement before uploading payment proof."), { status: 409 });
  return {
    "settlement.id": id,
    $expr: { $eq: ["$settlement.bankDetailsVersion", "$bankDetailsVersion"] },
  };
}

async function canManageRefundReceipt(userId, refund, session = null) {
  if (!refund) return false;
  if (String(refund.organiser) === String(userId)) return true;
  if (!refund.eventCenterId) return false;
  const query = Venue.findById(refund.eventCenterId).select("_id createdBy");
  if (session) query.session(session);
  const venue = await query.lean();
  return Boolean(venue && (await hasVenuePermission(userId, venue, ["VIEW_FINANCES", "MANAGE_BOOKINGS"])));
}

function decodeReceipt(value) {
  if (
    typeof value !== "string" ||
    !value.length ||
    value.length > Math.ceil(MAX_BYTES / 3) * 4 ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value)
  ) {
    throw Object.assign(new Error("Choose a JPEG, PNG or WebP receipt under 5 MB."), { status: 400 });
  }
  const buffer = Buffer.from(value, "base64");
  let format;
  if (buffer.length >= 3 && buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) format = "jpeg";
  else if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) format = "png";
  else if (buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") format = "webp";
  if (!format || buffer.length > MAX_BYTES)
    throw Object.assign(new Error("Choose a JPEG, PNG or WebP receipt under 5 MB."), { status: 400 });
  return { format, data: `data:image/${format};base64,${value}` };
}

async function uploadReceipt(req, res) {
  let uploaded;
  let persisted = false;
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.refundId))
      return res.status(400).json({ success: false, message: "Invalid refund ID." });
    const filter = {
      ...settlementFilter(req),
      _id: req.params.refundId,
      ticketId: { $exists: true },
      status: { $in: ["DUE_FROM_ORGANISER", "OVERDUE", "MARKED_PAID"] },
      "bankDetails.accountName": { $exists: true, $ne: "" },
    };
    const refund = await EventCenterRefund.findOne(filter).select("+receipt.publicId");
    if (!refund) return res.status(404).json({ success: false, message: "Refund is not available for receipt upload." });
    if (!(await canManageRefundReceipt(req.user.id, refund))) {
      return res.status(403).json({ success: false, message: "You do not have permission to upload receipts for this refund." });
    }
    if (refund.markedPaidAt && refund.receipt?.uploadedAt)
      return res.status(409).json({ success: false, message: "Payment proof cannot be replaced after the refund is marked paid." });
    const image = decodeReceipt(req.body);
    const storage = cloudinary.config();
    if (!storage.cloud_name || !storage.api_key || !storage.api_secret) {
      return res.status(503).json({
        success: false,
        code: "RECEIPT_STORAGE_NOT_CONFIGURED",
        message: "Receipt uploads are unavailable because image storage is not configured on the server. Contact support.",
      });
    }
    uploaded = await cloudinary.uploader.upload(image.data, {
      folder: "event-center-refund-receipts",
      type: "authenticated",
      resource_type: "image",
      allowed_formats: ["jpg", "jpeg", "png", "webp"],
    });
    const receipt = { publicId: uploaded.public_id, format: uploaded.format, uploadedAt: new Date(), settlementId: filter["settlement.id"] };
    const updated = await EventCenterRefund.findOneAndUpdate(
      { ...filter, updatedAt: refund.updatedAt },
      { $set: { receipt } },
      { new: true, runValidators: true }
    );
    if (!updated) throw Object.assign(new Error("Refund changed while uploading. Refresh and try again."), { status: 409 });
    persisted = true;
    if (refund.receipt?.publicId) {
      await cloudinary.uploader
        .destroy(refund.receipt.publicId, { type: "authenticated", resource_type: "image" })
        .catch((error) => console.error("[REFUND RECEIPT CLEANUP]", error.message));
    }
    return res.json({ success: true, data: { uploadedAt: receipt.uploadedAt } });
  } catch (error) {
    if (uploaded && !persisted)
      await cloudinary.uploader.destroy(uploaded.public_id, { type: "authenticated", resource_type: "image" }).catch(() => { });
    console.error("[REFUND RECEIPT UPLOAD]", error.message);
    if ([401, 403].includes(error.http_code))
      return res.status(502).json({
        success: false,
        code: "RECEIPT_STORAGE_AUTH_FAILED",
        message: "The image storage service rejected the server credentials. Contact support.",
      });
    if (error.http_code === 400)
      return res.status(422).json({
        success: false,
        message: "Image storage could not read this receipt. Try a JPEG or PNG screenshot of the receipt.",
      });
    return res.status(error.status || 502).json({
      success: false,
      message: error.status ? error.message : "The image storage service could not upload the receipt. Please try again.",
    });
  }
}

async function getReceipt(req, res) {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.refundId))
      return res.status(400).json({ success: false, message: "Invalid refund ID." });
    const refund = await EventCenterRefund.findById(req.params.refundId)
      .select("+receipt.publicId +installments.receipt.publicId")
      .lean();
    if (!refund) return res.status(404).json({ success: false, message: "Receipt not found." });
    const isBuyer = String(refund.buyer) === String(req.user.id) && Boolean(refund.ticketId);
    const isManager = !isBuyer && (await canManageRefundReceipt(req.user.id, refund));
    if (!isBuyer && !isManager) {
      return res.status(404).json({ success: false, message: "Receipt not found." });
    }
    const receipt = req.query?.settlementId
      ? refund?.installments?.find((p) => p.id === req.query.settlementId)?.receipt
      : refund?.receipt;
    if (!receipt?.publicId) return res.status(404).json({ success: false, message: "Receipt not found." });
    const url = cloudinary.utils.private_download_url(receipt.publicId, receipt.format, {
      type: "authenticated",
      resource_type: "image",
      attachment: false,
      expires_at: Math.floor(Date.now() / 1000) + 300,
    });
    res.set("Cache-Control", "no-store");
    return res.json({ success: true, data: { url } });
  } catch (error) {
    console.error("[REFUND RECEIPT READ]", error.message);
    return res.status(500).json({ success: false, message: "Could not load receipt." });
  }
}

const editableReceipt = (req) => ({
  ...settlementFilter(req),
  _id: req.params.refundId,
  ticketId: { $exists: true },
  status: { $in: ["DUE_FROM_ORGANISER", "OVERDUE", "MARKED_PAID"] },
  "bankDetails.accountName": { $exists: true, $ne: "" },
  $or: [{ markedPaidAt: { $exists: false } }, { "receipt.uploadedAt": { $exists: false } }],
});

async function prepareReceiptUpload(req, res) {
  try {
    const storage = cloudinary.config();
    if (!storage.cloud_name || !storage.api_key || !storage.api_secret)
      return res.status(503).json({
        success: false,
        code: "RECEIPT_STORAGE_NOT_CONFIGURED",
        message: "Private receipt uploads require Cloudinary credentials on the server. Contact support.",
      });
    const publicId = `event-center-refund-receipts/${req.params.refundId}/${require("crypto").randomUUID()}`;
    const Attempts = require("../../models/client/eventCenterRefundUploadAttempt.schema");
    const refund = await mongoose.connection.transaction(async (session) => {
      const candidate = await EventCenterRefund.findOne(editableReceipt(req)).session(session);
      if (!candidate) return null;
      if (!(await canManageRefundReceipt(req.user.id, candidate, session))) {
        throw Object.assign(new Error("You do not have permission to upload receipts for this refund."), { status: 403 });
      }
      const record = await EventCenterRefund.findOneAndUpdate(
        { ...editableReceipt(req), updatedAt: candidate.updatedAt },
        { $set: { pendingReceiptPublicId: publicId } },
        { new: true, session }
      );
      if (record)
        await Attempts.create(
          [
            {
              publicId,
              refundId: record._id,
              organiser: req.user.id,
              settlementId: record.settlement.id,
              expiresAt: new Date(Date.now() + 3600000),
              cleanupAfter: new Date(Date.now() + 86400000),
            },
          ],
          { session }
        );
      return record;
    });
    if (!refund)
      return res.status(409).json({ success: false, message: "This refund cannot accept a receipt. Refresh its payment status." });
    const parameters = {
      timestamp: Math.floor(Date.now() / 1000),
      public_id: publicId,
      type: "authenticated",
      overwrite: false,
      allowed_formats: "jpg,jpeg,png,webp",
    };
    const signature = cloudinary.utils.api_sign_request(parameters, storage.api_secret);
    return res.json({ success: true, data: { cloudName: storage.cloud_name, apiKey: storage.api_key, parameters, signature } });
  } catch (error) {
    console.error("[PREPARE REFUND RECEIPT]", error.message);
    return res.status(error.status || 500).json({ success: false, message: error.status ? error.message : "Could not prepare receipt upload." });
  }
}

async function completeReceiptUpload(req, res) {
  try {
    const publicId = req.body?.publicId;
    if (typeof publicId !== "string" || !publicId.startsWith(`event-center-refund-receipts/${req.params.refundId}/`))
      return res.status(400).json({ success: false, message: "Invalid receipt upload." });
    const existing = await EventCenterRefund.findOne({ _id: req.params.refundId, ...settlementFilter(req) }).select("+receipt.publicId");
    if (existing && !(await canManageRefundReceipt(req.user.id, existing))) {
      return res.status(403).json({ success: false, message: "You do not have permission to upload receipts for this refund." });
    }
    if (existing?.receipt?.publicId === publicId && existing.receipt.settlementId === existing.settlement?.id)
      return res.json({ success: true, data: { uploadedAt: existing.receipt.uploadedAt } });
    const filter = { ...editableReceipt(req), pendingReceiptPublicId: publicId };
    const refund = await EventCenterRefund.findOne(filter).select("+receipt.publicId");
    if (!refund)
      return res.status(409).json({ success: false, message: "Receipt upload expired or refund changed. Refresh and select the image again." });
    if (!(await canManageRefundReceipt(req.user.id, refund))) {
      return res.status(403).json({ success: false, message: "You do not have permission to upload receipts for this refund." });
    }
    const asset = await cloudinary.api.resource(publicId, { resource_type: "image", type: "authenticated" });
    if (
      asset.type !== "authenticated" ||
      asset.resource_type !== "image" ||
      !["jpg", "jpeg", "png", "webp"].includes(asset.format) ||
      !Number.isFinite(asset.bytes) ||
      asset.bytes <= 0 ||
      asset.bytes > MAX_BYTES
    ) {
      await cloudinary.uploader.destroy(publicId, { type: "authenticated", resource_type: "image" });
      return res.status(422).json({ success: false, message: "Choose a JPEG, PNG or WebP receipt under 5 MB." });
    }
    const receipt = { publicId, format: asset.format, uploadedAt: new Date(), settlementId: filter["settlement.id"] };
    const Attempts = require("../../models/client/eventCenterRefundUploadAttempt.schema");
    await mongoose.connection.transaction(async (session) => {
      const attempt = await Attempts.findOneAndUpdate(
        { publicId, organiser: req.user.id, settlementId: filter["settlement.id"], state: "PENDING", expiresAt: { $gt: new Date() } },
        { $set: { state: "ATTACHED" } },
        { new: true, session }
      );
      if (!attempt) throw Object.assign(new Error("Upload expired. Select the image again."), { status: 409 });
      const record = await EventCenterRefund.findOneAndUpdate(
        { ...filter, updatedAt: refund.updatedAt },
        { $set: { receipt }, $unset: { pendingReceiptPublicId: 1 } },
        { new: true, runValidators: true, session }
      );
      if (!record) throw Object.assign(new Error("Refund changed while uploading. Refresh before trying again."), { status: 409 });
      if (refund.receipt?.publicId && refund.receipt.publicId !== publicId) {
        await Attempts.updateOne(
          { publicId: refund.receipt.publicId },
          {
            $set: { state: "SUPERSEDED", cleanupAfter: new Date() },
            $setOnInsert: {
              refundId: refund._id,
              organiser: req.user.id,
              settlementId: refund.receipt.settlementId || filter["settlement.id"],
              expiresAt: new Date(),
            },
          },
          { upsert: true, session }
        );
      }
      return record;
    });
    return res.json({ success: true, data: { uploadedAt: receipt.uploadedAt } });
  } catch (error) {
    console.error("[COMPLETE REFUND RECEIPT]", error.message);
    return res.status(error.status || 502).json({
      success: false,
      message: error.status ? error.message : "Could not verify receipt upload. Please retry.",
    });
  }
}

module.exports = { uploadReceipt, getReceipt, decodeReceipt, prepareReceiptUpload, completeReceiptUpload };
