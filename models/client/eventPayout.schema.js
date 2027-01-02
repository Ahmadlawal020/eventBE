const { Schema, model } = require("mongoose");

const eventPayoutSchema = new Schema(
  {
    event: {
      type: Schema.Types.ObjectId,
      ref: "Event",
      required: true,
      index: true,
    },
    occurrence: { type: Number, required: true, default: 0, min: 0 },
    organiser: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    reference: { type: String, required: true, unique: true },
    amountMinor: { type: Number, required: true, min: 0 },
    grossMinor: { type: Number, default: 0, min: 0 },
    platformFeeMinor: { type: Number, default: 0, min: 0 },
    bookingCount: { type: Number, default: 0, min: 0 },
    bookingIds: [{ type: Schema.Types.ObjectId, ref: "EventBooking" }],
    currency: { type: String, required: true, default: "NGN" },
    destination: { type: Schema.Types.Mixed, required: true, select: false },
    recipientCode: String,
    providerTransferCode: String,
    status: {
      type: String,
      enum: [
        "HOLDING",
        "FROZEN",
        "CANCELLED",
        "PREPARING",
        "READY",
        "SUBMITTING",
        "PENDING",
        "SUCCESS",
        "FAILED",
        "NEEDS_ATTENTION",
      ],
      default: "HOLDING",
      index: true,
    },
    releaseEligibleAt: { type: Date, index: true },
    releaseDelayHoursOverride: { type: Number, default: null, min: 0, max: 336 },
    frozenAt: Date,
    frozenBy: { type: Schema.Types.ObjectId, ref: "Staff" },
    freezeReason: String,
    leaseToken: String,
    leaseUntil: Date,
    providerStatus: String,
    lastError: String,
    settlementReference: String,
    notes: String,
    settledAt: Date,
    settledBy: { type: Schema.Types.ObjectId, ref: "Staff" },
    receipt: {
      publicId: { type: String, select: false },
      format: String,
      uploadedAt: Date,
    },
    attemptHistory: [
      {
        _id: false,
        reference: String,
        status: String,
        providerStatus: String,
        lastError: String,
        recordedAt: Date,
        actor: { type: Schema.Types.ObjectId, ref: "Staff" },
      },
    ],
  },
  { timestamps: true },
);

eventPayoutSchema.index(
  { event: 1, occurrence: 1, currency: 1 },
  { unique: true },
);

module.exports = model("EventPayout", eventPayoutSchema);
