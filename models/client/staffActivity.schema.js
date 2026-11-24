const mongoose = require("mongoose");
const immutableRecordPlugin = require("../plugins/immutableRecord");

const staffActivitySchema = new mongoose.Schema(
  {
    staff: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    organiser: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    listingId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
      index: true,
    },
    listingType: {
      type: String,
      enum: ["Event", "EventCenter", null],
      default: null,
    },
    actorRole: {
      type: String,
      enum: ["STAFF", "ORGANISER", "CO_ORGANISER", "SYSTEM"],
      default: "STAFF",
    },
    actorSnapshot: {
      name: { type: String, trim: true, default: "" },
      email: { type: String, trim: true, default: "" },
      role: { type: String, trim: true, default: "" },
    },
    action: {
      type: String,
      required: true,
      enum: [
        "SCAN",
        "SCAN_REJECTED",
        "CHECK_IN",
        "UNCHECK_IN",
        "SALE",
        "LOGIN",
        "PERMISSION_CHANGE",
        "INVITATION_SENT",
        "INVITATION_REVOKED",
        "TASK_COMPLETE",
        "DATA_EXPORTED",
      ],
    },
    title: {
      type: String,
      required: true,
    },
    description: {
      type: String,
    },
    metadata: {
      type: Object, // Stores IDs like ticketId, eventId, etc.
    },
    ipAddress: String,
    userAgent: String,
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

staffActivitySchema.plugin(immutableRecordPlugin, { label: "Staff activity" });

// Indexes for fast dashboard lookups
staffActivitySchema.index({ staff: 1, createdAt: -1 });
staffActivitySchema.index({ organiser: 1, createdAt: -1 });

module.exports = mongoose.model("StaffActivity", staffActivitySchema);
