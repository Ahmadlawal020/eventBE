const mongoose = require("mongoose");
const immutableRecordPlugin = require("../plugins/immutableRecord");

const VENUE_ACTIVITY_ACTIONS = [
  "VENUE_CREATED",
  "VENUE_UPDATED",
  "VENUE_PUBLISHED",
  "VENUE_STATUS_CHANGED",
  "VENUE_ARCHIVED",
  "VENUE_PRICE_UPDATED",
  "VENUE_POLICY_UPDATED",
  "CALENDAR_DATES_BLOCKED",
  "CALENDAR_DATES_UNBLOCKED",
  "CALENDAR_CUSTOM_PRICE_SET",
  "OPERATIONAL_HOURS_UPDATED",
  "MANUAL_BOOKING_CREATED",
  "MANUAL_BOOKING_UPDATED",
  "MANUAL_BOOKING_CANCELLED",
  "BOOKING_ACCEPTED",
  "BOOKING_DECLINED",
  "BOOKING_CANCELLED",
  "BOOKING_RESCHEDULED",
  "RESCHEDULE_DECLINED",
  "BOOKING_CHECKED_IN",
  "BOOKING_ATTENDANCE_UPDATED",
  "SCAN_REJECTED",
  "MANUAL_PAYMENT_RECORDED",
  "SECURITY_DEPOSIT_RECORDED",
  "SECURITY_DEPOSIT_RETURNED",
  "SECURITY_DEPOSIT_FORFEITED",
  "MANUAL_REFUND_RECORDED",
  "HANDOVER_RECORDED",
  "BOOKING_DETAILS_UPDATED",
  "CLAIM_CODE_GENERATED",
  "BOOKING_TRANSFERRED",
  "REFUND_PAID",
  "EXPENSE_LOGGED",
  "EXPENSE_UPDATED",
  "EXPENSE_DELETED",
  "TEAM_UPDATED",
  "DATA_EXPORTED",
];

const ACTOR_ROLES = [
  "ORGANISER",
  "CO_ORGANISER",
  "STAFF",
  "GUEST",
  "ADMIN",
  "SYSTEM",
];

const venueActivitySchema = new mongoose.Schema(
  {
    eventCenter: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "EventCenter",
      required: true,
      index: true,
    },
    organiser: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },
    action: {
      type: String,
      enum: VENUE_ACTIVITY_ACTIONS,
      required: true,
      index: true,
    },
    performedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },
    actorRole: {
      type: String,
      enum: ACTOR_ROLES,
      default: "ORGANISER",
    },
    actorSnapshot: {
      name: { type: String, trim: true, default: "" },
      email: { type: String, trim: true, default: "" },
      role: { type: String, trim: true, default: "" },
    },
    summary: {
      type: String,
      required: true,
      trim: true,
      maxlength: 300,
    },
    bookingId: {
      type: String,
      trim: true,
      default: "",
    },
    guestName: {
      type: String,
      trim: true,
      default: "",
    },
    amountMinor: {
      type: Number,
      default: null,
    },
    currency: {
      type: String,
      default: "NGN",
    },
    reason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },
    previousValue: {
      type: mongoose.Schema.Types.Mixed,
      default: undefined,
    },
    newValue: {
      type: mongoose.Schema.Types.Mixed,
      default: undefined,
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: undefined,
    },
    ipAddress: {
      type: String,
      trim: true,
      default: "",
    },
    userAgent: {
      type: String,
      trim: true,
      default: "",
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
  },
);

venueActivitySchema.plugin(immutableRecordPlugin, { label: "Venue activity" });

venueActivitySchema.index({ eventCenter: 1, createdAt: -1 });
venueActivitySchema.index({ organiser: 1, createdAt: -1 });
venueActivitySchema.index({ performedBy: 1, createdAt: -1 });

module.exports = mongoose.model("VenueActivity", venueActivitySchema);
module.exports.VENUE_ACTIVITY_ACTIONS = VENUE_ACTIVITY_ACTIONS;
module.exports.ACTOR_ROLES = ACTOR_ROLES;
