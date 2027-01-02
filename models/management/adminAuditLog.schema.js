const mongoose = require("mongoose");

const adminAuditLogSchema = new mongoose.Schema(
  {
    admin: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Staff",
      default: null,
      index: true,
    },
    actorSnapshot: {
      name: { type: String, trim: true, default: "" },
      email: { type: String, trim: true, default: "" },
      roles: [{ type: String }],
    },
    action: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    targetType: {
      type: String,
      required: true,
      // "Admin" is retained for compatibility with existing audit records.
      enum: [
        "Staff",
        "Admin",
        "User",
        "Event",
        "EventCenter",
        "EventBooking",
        "EventCenterBooking",
        "VenueRescheduleCheckout",
        "EventCenterTicket",
        "Ticket",
        "TicketVoidReview",
        "UserEventTicket",
        "TicketTransferRequest",
        "EventRefund",
        "EventRefundBatch",
        "EventCenterRefund",
        "EventPayout",
        "VenuePayout",
        "VenueReview",
        "ListingReport",
        "AdminBroadcast",
        "ReferralPolicy",
        "ReferralAdjustment",
        "ReferralPayout",
        "StaffInvitation",
        "CoOrganiserInvitation",
        "Conversation",
        "OperationalAlert",
        "IdentityVerification",
        "GeographicLocation",
        "System",
      ],
      index: true,
    },
    targetId: {
      type: mongoose.Schema.Types.ObjectId,
      index: true,
    },
    previousValue: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    newValue: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    ipAddress: {
      type: String,
      trim: true,
    },
    userAgent: {
      type: String,
      trim: true,
      default: "",
    },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

const immutableRecordPlugin = require("../plugins/immutableRecord");
adminAuditLogSchema.plugin(immutableRecordPlugin, { label: "Admin audit log" });

adminAuditLogSchema.index({ createdAt: -1 });

module.exports = mongoose.model("AdminAuditLog", adminAuditLogSchema);
