const mongoose = require("mongoose");

const imageSchema = new mongoose.Schema(
  {
    url: { type: String, default: null },
    publicId: { type: String, default: null },
  },
  { _id: false }
);

const submittedIdentitySchema = new mongoose.Schema(
  {
    firstName: { type: String, trim: true, default: null },
    surname: { type: String, trim: true, default: null },
    dob: { type: Date, default: null },
  },
  { _id: false }
);

const identityVerificationSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    submittedIdentity: {
      type: submittedIdentitySchema,
      default: null,
    },
    idType: {
      type: String,
      enum: ["DL", "PP", "ID"],
      required: true,
    },
    idFrontImage: {
      type: imageSchema,
      required: true,
    },
    idBackImage: {
      type: imageSchema,
      default: null,
    },
    selfieImage: {
      type: imageSchema,
      required: true,
    },
    status: {
      type: String,
      enum: ["pending", "approved", "rejected", "cancelled", "superseded"],
      default: "pending",
    },
    supersededAt: {
      type: Date,
      default: null,
    },
    selfieChallenge: {
      type: new mongoose.Schema({
        sessionId: String, steps: [String], reportedAt: Date,
        assessment: { type: String, enum: ["app_reported_unverified"] },
      }, { _id: false }),
      default: null,
    },
    rejectionReason: {
      type: String,
      default: null,
    },
    reviewedAt: {
      type: Date,
      default: null,
    },
    reviewedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Staff",
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

// Ensure one active verification per user (latest takes precedence)
identityVerificationSchema.index({ userId: 1, createdAt: -1 });

module.exports = mongoose.model(
  "IdentityVerification",
  identityVerificationSchema
);
