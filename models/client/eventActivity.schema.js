const mongoose = require("mongoose");
const immutableRecordPlugin = require("../plugins/immutableRecord");

const EVENT_ACTIVITY_ACTIONS = [
  "EVENT_CREATED",
  "EVENT_UPDATED",
  "EVENT_PUBLISHED",
  "EVENT_STATUS_CHANGED",
  "MANUAL_TICKET_ISSUED",
  "COMP_TICKET_ISSUED",
  "TICKET_CREATED",
  "TICKET_DELETED",
  "TICKET_CHECKED_IN",
  "TICKET_UNCHECKED_IN",
  "SCAN_REJECTED",
  "TICKET_TRANSFERRED",
  "TICKET_VOIDED",
  "TICKET_PRICE_UPDATED",
  "TICKET_CAPACITY_UPDATED",
  "EVENT_RESCHEDULED",
  "EVENT_CANCELLED",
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

const eventActivitySchema = new mongoose.Schema(
  {
    event: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Event",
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
      enum: EVENT_ACTIVITY_ACTIONS,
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
    ticketNumber: {
      type: String,
      trim: true,
      default: "",
    },
    tierName: {
      type: String,
      trim: true,
      default: "",
    },
    guestName: {
      type: String,
      trim: true,
      default: "",
    },
    quantity: {
      type: Number,
      default: null,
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

eventActivitySchema.plugin(immutableRecordPlugin, { label: "Event activity" });

eventActivitySchema.index({ event: 1, createdAt: -1 });
eventActivitySchema.index({ organiser: 1, createdAt: -1 });
eventActivitySchema.index({ performedBy: 1, createdAt: -1 });

module.exports = mongoose.model("EventActivity", eventActivitySchema);
module.exports.EVENT_ACTIVITY_ACTIONS = EVENT_ACTIVITY_ACTIONS;
module.exports.ACTOR_ROLES = ACTOR_ROLES;
