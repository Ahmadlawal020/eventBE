const crypto = require("crypto");
const cloudinary = require("../../utils/cloudinary");

const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400, statusCode: 400 });
}

function decodeVerificationFileBase64(input) {
  if (typeof input !== "string" || !input.trim()) {
    throw badRequest(
      "Upload a JPEG, PNG, WebP image or PDF document (up to 5 MB).",
    );
  }
  const stripped = input
    .trim()
    .replace(/^data:(image\/[a-zA-Z0-9.+-]+|application\/pdf);base64,/, "");
  if (
    !stripped.length ||
    stripped.length > Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4 + 4 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(stripped)
  ) {
    throw badRequest(
      "Choose a valid JPEG, PNG, WebP image or PDF document under 5 MB.",
    );
  }

  const buffer = Buffer.from(stripped, "base64");
  let format = null;
  let mimeType = null;
  let resourceType = "image";

  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    format = "jpeg";
    mimeType = "image/jpeg";
  } else if (
    buffer.length >= 8 &&
    buffer
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    format = "png";
    mimeType = "image/png";
  } else if (
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP"
  ) {
    format = "webp";
    mimeType = "image/webp";
  } else if (
    buffer.length >= 5 &&
    buffer.subarray(0, 5).toString("ascii") === "%PDF-"
  ) {
    format = "pdf";
    mimeType = "application/pdf";
    resourceType = "raw";
  }

  if (!format || buffer.length > MAX_ATTACHMENT_BYTES) {
    throw badRequest(
      "Choose a valid JPEG, PNG, WebP image or PDF document under 5 MB.",
    );
  }

  return {
    format,
    mimeType,
    resourceType,
    bytes: buffer.length,
    dataUri: `data:${mimeType};base64,${stripped}`,
  };
}

async function uploadVerificationAttachment(
  base64Input,
  folderPrefix = "munasaba-verification",
) {
  const decoded = decodeVerificationFileBase64(base64Input);
  const storage = cloudinary.config();
  if (!storage.cloud_name || !storage.api_key || !storage.api_secret) {
    throw Object.assign(
      new Error("Document storage (Cloudinary) is not configured on the server."),
      {
        status: 503,
        statusCode: 503,
        code: "VERIFICATION_STORAGE_NOT_CONFIGURED",
      },
    );
  }
  const publicId =
    decoded.resourceType === "raw"
      ? `${folderPrefix}/${crypto.randomUUID()}.pdf`
      : `${folderPrefix}/${crypto.randomUUID()}`;
  const uploaded = await cloudinary.uploader.upload(decoded.dataUri, {
    public_id: publicId,
    type: "authenticated",
    resource_type: decoded.resourceType,
    overwrite: false,
    ...(decoded.resourceType === "image"
      ? { allowed_formats: ["jpg", "jpeg", "png", "webp"] }
      : {}),
  });

  return {
    publicId: uploaded.public_id || publicId,
    format: uploaded.format || decoded.format,
    resourceType: decoded.resourceType,
    mimeType: decoded.mimeType,
    bytes: decoded.bytes,
    uploadedAt: new Date(),
  };
}

function getSignedAttachmentUrl(attachment, ttlSeconds = 300) {
  if (attachment?.publicId) {
    const resourceType =
      attachment.resourceType || (attachment.format === "pdf" ? "raw" : "image");
    const format =
      attachment.format || (resourceType === "raw" ? "pdf" : "jpg");
    return cloudinary.utils.private_download_url(attachment.publicId, format, {
      type: "authenticated",
      resource_type: resourceType,
      attachment: false,
      expires_at: Math.floor(Date.now() / 1000) + ttlSeconds,
    });
  }
  return attachment?.url || null;
}

async function destroyVerificationAttachment(attachment) {
  if (!attachment?.publicId) return;
  const resourceType =
    attachment.resourceType || (attachment.format === "pdf" ? "raw" : "image");
  try {
    await cloudinary.uploader.destroy(attachment.publicId, {
      type: "authenticated",
      resource_type: resourceType,
    });
  } catch (err) {
    console.error("[VERIFICATION ATTACHMENT CLEANUP]", err?.message || err);
  }
}

module.exports = {
  MAX_ATTACHMENT_BYTES,
  decodeVerificationFileBase64,
  uploadVerificationAttachment,
  getSignedAttachmentUrl,
  destroyVerificationAttachment,
};
