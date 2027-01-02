const { Schema, model } = require("mongoose");

const venuePayoutSchema = new Schema(
  {
    booking: { type: Schema.Types.ObjectId, ref: "EventCenterBooking", required: true, index: true },
    payoutSequence: { type: Number, default: 0, min: 0 },
    isSupplemental: { type: Boolean, default: false },
    rescheduleAttempt: { type: Schema.Types.ObjectId, ref: "VenueRescheduleCheckout", default: null },
    organiser: { type: Schema.Types.ObjectId, ref: "User", required: true },
    reference: { type: String, required: true, unique: true },
    amountMinor: { type: Number, required: true, min: 0 },
    currency: { type: String, required: true },
    destination: { type: Schema.Types.Mixed, required: true, select: false },
    recipientCode: String,
    status: {
      type: String,
      enum: ["HOLDING", "FROZEN", "CANCELLED", "PREPARING", "READY", "SUBMITTING", "PENDING", "SUCCESS", "FAILED", "NEEDS_ATTENTION"],
      default: "READY",
      index: true,
    },
    holdReason: {
      type: String,
      enum: ["AWAITING_CHECKIN", "POST_CHECKIN_BUFFER", null],
      default: null,
    },
    checkedInAt: { type: Date, default: null },
    releaseEligibleAt: { type: Date, default: null, index: true },
    fallbackReleaseAt: { type: Date, default: null, index: true },
    frozenAt: Date,
    frozenBy: { type: Schema.Types.ObjectId, ref: "Staff" },
    freezeReason: String,
    leaseToken: String,
    leaseUntil: Date,
    providerStatus: String,
    providerTransferCode: String,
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

venuePayoutSchema.index({ booking: 1, payoutSequence: 1 }, { unique: true });
venuePayoutSchema.index(
  { rescheduleAttempt: 1 },
  {
    unique: true,
    partialFilterExpression: { rescheduleAttempt: { $type: "objectId" } },
  },
);

module.exports = model("VenuePayout", venuePayoutSchema);
