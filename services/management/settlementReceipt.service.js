const crypto = require("crypto");
const cloudinary = require("../../utils/cloudinary");

const MAX_RECEIPT_BYTES = 5 * 1024 * 1024;

function decodeReceiptBase64(input) {
  if (typeof input !== "string" || !input.trim()) {
    throw Object.assign(new Error("Upload a JPEG, PNG, or WebP payment receipt image (up to 5 MB)."), {
      status: 400,
      statusCode: 400,
    });
  }
  const stripped = input.trim().replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "");
  if (
    !stripped.length ||
    stripped.length > Math.ceil(MAX_RECEIPT_BYTES / 3) * 4 + 4 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(stripped)
  ) {
    throw Object.assign(new Error("Choose a valid JPEG, PNG, or WebP receipt image under 5 MB."), {
      status: 400,
      statusCode: 400,
    });
  }
  const buffer = Buffer.from(stripped, "base64");
  let format = null;
  if (buffer.length >= 3 && buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) {
    format = "jpeg";
  } else if (
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  ) {
    format = "png";
  } else if (
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP"
  ) {
    format = "webp";
  }
  if (!format || buffer.length > MAX_RECEIPT_BYTES) {
    throw Object.assign(new Error("Choose a JPEG, PNG, or WebP receipt image under 5 MB."), {
      status: 400,
      statusCode: 400,
    });
  }
  return {
    format,
    bytes: buffer.length,
    dataUri: `data:image/${format};base64,${stripped}`,
  };
}

async function uploadManagementReceipt(base64Input, folderPrefix = "management-receipts") {
  const decoded = decodeReceiptBase64(base64Input);
  const storage = cloudinary.config();
  if (!storage.cloud_name || !storage.api_key || !storage.api_secret) {
    throw Object.assign(
      new Error("Receipt storage (Cloudinary) is not configured on the server."),
      { status: 503, statusCode: 503, code: "RECEIPT_STORAGE_NOT_CONFIGURED" },
    );
  }
  const publicId = `${folderPrefix}/${crypto.randomUUID()}`;
  const uploaded = await cloudinary.uploader.upload(decoded.dataUri, {
    public_id: publicId,
    type: "authenticated",
    resource_type: "image",
    overwrite: false,
    allowed_formats: ["jpg", "jpeg", "png", "webp"],
  });
  return {
    publicId: uploaded.public_id || publicId,
    format: uploaded.format || decoded.format,
    uploadedAt: new Date(),
  };
}

function getSignedReceiptUrl(receipt, ttlSeconds = 300) {
  if (!receipt?.publicId) return null;
  return cloudinary.utils.private_download_url(
    receipt.publicId,
    receipt.format || "jpg",
    {
      type: "authenticated",
      resource_type: "image",
      attachment: false,
      expires_at: Math.floor(Date.now() / 1000) + ttlSeconds,
    },
  );
}

async function destroyManagementReceipt(publicId) {
  if (!publicId) return;
  try {
    await cloudinary.uploader.destroy(publicId, {
      type: "authenticated",
      resource_type: "image",
    });
  } catch (err) {
    console.error("[MANAGEMENT RECEIPT CLEANUP]", err?.message || err);
  }
}

module.exports = {
  MAX_RECEIPT_BYTES,
  decodeReceiptBase64,
  uploadManagementReceipt,
  getSignedReceiptUrl,
  destroyManagementReceipt,
};
