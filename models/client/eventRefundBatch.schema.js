const { Schema, model } = require("mongoose");

const eventRefundBatchSchema = new Schema(
  {
    eventId: {
      type: Schema.Types.ObjectId,
      ref: "Event",
      required: true,
      index: true,
    },
    occurrence: { type: Number, default: 0, min: 0 },
    organiser: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    status: {
      type: String,
      enum: [
        "PENDING_APPROVAL",
        "PROCESSING",
        "COMPLETED",
        "COMPLETED_WITH_ISSUES",
      ],
      default: "PENDING_APPROVAL",
      index: true,
    },
    currency: { type: String, default: "NGN" },
    totalBookings: { type: Number, default: 0, min: 0 },
    totalTickets: { type: Number, default: 0, min: 0 },
    totalRefundMinor: { type: Number, default: 0, min: 0 },
    transferredTicketsCount: { type: Number, default: 0, min: 0 },
    transferredRefundMinor: { type: Number, default: 0, min: 0 },
    transferredSettledCount: { type: Number, default: 0, min: 0 },
    processedCount: { type: Number, default: 0, min: 0 },
    needsAttentionCount: { type: Number, default: 0, min: 0 },
    triggeredAt: Date,
    triggeredBy: { type: Schema.Types.ObjectId, ref: "Staff" },
    completedAt: Date,
    notes: { type: String, trim: true, maxlength: 2000 },
  },
  { timestamps: true },
);

eventRefundBatchSchema.index(
  { eventId: 1, occurrence: 1, currency: 1 },
  { unique: true },
);

module.exports = model("EventRefundBatch", eventRefundBatchSchema);
