const mongoose = require("mongoose");

const referralEarningSchema = new mongoose.Schema(
  {
    referrer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    referredUser: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    sourceType: {
      type: String,
      enum: ["EVENT_TICKET", "EVENT_CENTER_BOOKING"],
      required: true,
    },
    eventId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Event",
      default: null,
    },
    eventCenterId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "EventCenter",
      default: null,
    },
    bookingId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      index: true,
    },
    bookingReference: {
      type: String,
      required: true,
      index: true,
    },
    totalAmount: {
      type: Number,
      required: true, // gross source amount, in Naira
    },
    totalAmountMinor: {
      type: Number,
      default: null,
    },
    platformFeeAmount: {
      type: Number,
      required: true,
      min: 0, // affiliate reward base, in Naira
    },
    platformFeeAmountMinor: {
      type: Number,
      default: null,
    },
    commissionPercentage: {
      type: Number,
      required: true, // e.g. 5
    },
    commissionAmount: {
      type: Number,
      required: true, // in Naira
    },
    commissionAmountMinor: {
      type: Number,
      default: null,
    },
    status: {
      type: String,
      enum: ["COMPLETED", "PENDING", "REFUNDED"],
      default: "COMPLETED",
    },
    currency: {
      type: String,
      default: "NGN",
    },
    qualifiedAt: { type: Date, default: null, index: true },
    vestsAt: { type: Date, default: null, index: true },
    vestedAt: { type: Date, default: null },
    policyVersions: [{ key: String, version: Number, _id: false }],
    adjustments: [{
      requestId: { type: mongoose.Schema.Types.ObjectId, ref: "ReferralAdjustment" },
      previousRate: Number, previousAmount: Number,
      newRate: Number, newAmount: Number,
      changedAt: Date, changedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Staff" },
      _id: false,
    }],
    notes: {
      type: String,
      default: "",
    },
  },
  { timestamps: true }
);

referralEarningSchema.pre("validate", function () {
  if (this.referrer && this.referredUser && String(this.referrer) === String(this.referredUser)) {
    this.invalidate("referrer", "Referrer and referredUser cannot be the same account");
  }
});

// Physically forbid two earnings for the same booking regardless of referrer
referralEarningSchema.index(
  { bookingId: 1, sourceType: 1 },
  { unique: true }
);

// Prevent duplicate commission crediting for the same booking + referrer + sourceType
referralEarningSchema.index(
  { bookingReference: 1, referrer: 1, sourceType: 1 },
  { unique: true }
);

// Compound index for fast queries by referrer
referralEarningSchema.index({ referrer: 1, createdAt: -1 });
referralEarningSchema.index({ status: 1, vestsAt: 1 });

module.exports = mongoose.model("ReferralEarning", referralEarningSchema);
