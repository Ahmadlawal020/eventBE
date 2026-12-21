const mongoose = require("mongoose");

const bookingHistorySchema = new mongoose.Schema(
  {
    eventCenter: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "EventCenter",
      required: true,
      index: true,
    },
    ticket: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "EventCenterBooking",
      default: null,
    },
    bookingId: {
      type: String,
      required: true,
      index: true,
    },
    bookingType: {
      type: String,
      enum: ["PLATFORM", "MANUAL"],
      required: true,
    },
    bookingUnit: {
      type: String,
      enum: ["day", "hour"],
      default: "day",
    },
    action: {
      type: String,
      enum: ["CREATED", "RESCHEDULED", "CANCELLED", "PARTIALLY_CANCELLED", "EXPIRED", "WITHDRAWN", "CHECKED_IN", "PAYMENT_UPDATED", "ACCEPTED", "DECLINED", "UPDATED", "COMPLETED"],
      required: true,
    },
    performedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    actorRole: {
      type: String,
      enum: ["ORGANISER", "CO_ORGANISER", "STAFF", "GUEST", "ADMIN", "SYSTEM"],
      default: null,
    },
    actorSnapshot: {
      name: { type: String, trim: true, default: "" },
      email: { type: String, trim: true, default: "" },
      role: { type: String, trim: true, default: "" },
    },
    dates: [
      {
        date: { type: Date, required: true },
        startTime: { type: String },
        endTime: { type: String },
      },
    ],
    previousDates: [
      {
        date: { type: Date, required: true },
        startTime: { type: String },
        endTime: { type: String },
      },
    ],
    cancelledDates: [
      {
        date: { type: Date, required: true },
        startTime: { type: String },
        endTime: { type: String },
      },
    ],
    guestName: { type: String },
    guestDetails: { fullName: String, email: String, phoneNumber: String },
    reason: { type: String },
    scheduleWarnings: [{ _id: false, code: String, date: String, message: String }],
    previousPrice: { amount: Number, currency: String },
    priceDifferenceMinor: Number,
    balanceMinor: Number,
    refundMinor: Number,
    totalPrice: {
      amount: { type: Number },
      currency: { type: String, default: "NGN" },
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
  }
);

const immutableRecordPlugin = require("../plugins/immutableRecord");

// Prevent updates/deletes — entries are immutable
bookingHistorySchema.plugin(immutableRecordPlugin, { label: "Booking history" });

// Compound index for venue-scoped queries with sort
bookingHistorySchema.index({ eventCenter: 1, createdAt: -1 });

module.exports = mongoose.model("BookingHistory", bookingHistorySchema);
