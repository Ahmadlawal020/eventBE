const mongoose = require("mongoose");

const referralPayoutSchema = new mongoose.Schema(
  {
    referrer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    amount: {
      type: Number,
      required: true, // in Naira (major units, matching ReferralEarning.commissionAmount)
      min: 0.01,
    },
    currency: {
      type: String,
      default: "NGN",
    },
    status: {
      type: String,
      enum: ["REQUESTED", "PAID", "REJECTED"],
      default: "REQUESTED",
      index: true,
    },
    requestedByRole: {
      type: String,
      enum: ["USER", "ADMIN"],
      default: "USER",
    },
    bankDetails: {
      bankName: { type: String, default: "" },
      bankCode: { type: String, default: "" },
      accountName: { type: String, default: "" },
      accountNumber: { type: String, default: "" },
    },
    settlementReference: {
      type: String,
      default: "",
      trim: true,
    },
    notes: {
      type: String,
      default: "",
      maxlength: 2000,
    },
    receipt: {
      publicId: { type: String, select: false },
      format: { type: String },
      uploadedAt: { type: Date },
    },
    processedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Staff",
      default: null,
    },
    paidAt: {
      type: Date,
      default: null,
    },
    rejectedAt: {
      type: Date,
      default: null,
    },
    supportFlag: {
      isOpen: { type: Boolean, default: false },
      message: { type: String, default: "", maxlength: 1000 },
      flaggedAt: { type: Date, default: null },
      resolvedAt: { type: Date, default: null },
      resolvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Staff", default: null },
      resolution: { type: String, default: "", maxlength: 1000 },
    },
  },
  { timestamps: true },
);

referralPayoutSchema.index({ referrer: 1, status: 1, createdAt: -1 });
referralPayoutSchema.index(
  { referrer: 1 },
  { unique: true, partialFilterExpression: { status: "REQUESTED" } },
);
referralPayoutSchema.plugin(require("../plugins/legalHoldGuard"), { label: "Referral payout" });

module.exports = mongoose.model("ReferralPayout", referralPayoutSchema);
