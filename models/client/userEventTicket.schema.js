const { Schema, model } = require("mongoose");

const userEventTicketSchema = new Schema(
  {
    occurrence: { type: Number, default: 0, min: 0 },
    bookingId: {
      type: Schema.Types.ObjectId,
      ref: "EventBooking",
      required: true,
    },
    eventId: {
      type: Schema.Types.ObjectId,
      ref: "Event",
      required: true,
      index: true,
    },
    ticketTypeId: {
      type: Schema.Types.ObjectId,
      ref: "EventTicketType",
      required: true,
    },
    owner: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    guestDetails: {
      fullName: { type: String },
      email: { type: String },
      phoneNumber: { type: String },
    },
    saleChannel: {
      type: String,
      enum: ["ONLINE", "MANUAL", "COMP", "MERCHANT"],
      default: "ONLINE",
    },
    walkInBuyer: {
      type: Boolean,
      default: false,
    },
    issuedBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },
    ticketName: { type: String, required: true }, // e.g. "Early Bird"
    ticketNumber: {
      type: String,
      unique: true,
      required: true,
    },
    // Signed QR payload for tamper-proof scanning
    qrPayload: { type: String },
    status: {
      type: String,
      enum: ["UNREDEEMED", "REDEEMED", "CANCELLED", "EXPIRED"],
      default: "UNREDEEMED",
    },
    invalidatedReason: { type: String, enum: ["EVENT_CANCELLED", "EVENT_COMPLETED", "STAFF_CANCELLED", null], default: null },
    invalidatedAt: Date,
    refundHold: { type: Boolean, default: false },
    validSchedule: { from: Date, to: Date },
    occurrenceHistory: [{ occurrence: Number, schedule: { from: Date, to: Date }, carriedAt: Date }],
    redeemedAt: { type: Date },
    redeemedBy: { type: Schema.Types.ObjectId, ref: "User" },
    // CHECK-IN TRACKING
    checkIn: {
      isCheckedIn: { type: Boolean, default: false },
      checkedInAt: Date,
      checkedInBy: { type: Schema.Types.ObjectId, ref: "User" },
      method: {
        type: String,
        enum: ["QR", "MANUAL"],
      },
    },
    // APPEND-ONLY CHECK-IN / UNCHECK-IN AUDIT TRAIL (ISO 15489 Integrity)
    checkInHistory: [
      {
        _id: false,
        action: {
          type: String,
          enum: ["CHECKED_IN", "UNCHECKED_IN", "SCAN_REJECTED"],
          required: true,
        },
        actor: { type: Schema.Types.ObjectId, ref: "User", default: null },
        actorRole: { type: String, default: "" },
        actorSnapshot: { name: String, email: String, role: String },
        method: { type: String, enum: ["QR", "MANUAL", ""], default: "" },
        reason: { type: String, maxlength: 500, default: "" },
        previousCheckedInAt: { type: Date, default: null },
        previousCheckedInBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
        at: { type: Date, default: Date.now },
      },
    ],
    // EVENT SNAPSHOT (prevents future data inconsistency)
    eventSnapshot: {
      title: { type: String, required: true },
      shortDescription: String,
      coverImage: String,
      eventType: String,
      organiser: {
        name: String,
        email: String,
        phoneNumber: String,
      },

      location: {
        addressString: String,
        street: String,
        building: String,
        area: String,
        city: String,
        state: String,
        postcode: String,
        country: String,
        countryCode: String,
        coordinates: {
          latitude: Number,
          longitude: Number,
        },
      },
      performers: [
        {
          _id: false,
          name: String,
          role: String,
        },
      ],
      schedule: {
        startDate: { type: Date, required: true },
        endDate: { type: Date, required: true },
      },
      arrivalGuide: {
        notes: String,
        parking: String,
        checkInInstructions: String,
      },
    },

    // TICKET SNAPSHOT
    ticketSnapshot: {
      name: { type: String, required: true }, // e.g. "VIP"
      description: String,
      additionalInstruction: String,
      ticketType: {
        type: String,
        enum: ["PAID", "FREE", "DONATION"],
        required: true,
      },
      price: {
        amount: Number, // already converted from cents
        currency: String,
        symbol: String,
      },
    },

    // TRANSFER HISTORY — immutable audit trail
    transferHistory: [
      {
        fromUser: { type: Schema.Types.ObjectId, ref: "User", required: true },
        toUser: { type: Schema.Types.ObjectId, ref: "User", required: true },
        transferredAt: { type: Date, default: Date.now },
        previousTicketNumber: { type: String },
        previousQrHash: { type: String },
      },
    ],

    // TRANSFERRED ESCROW CANCELLATION REFUND (only for transferred tickets on unverified ESCROW events)
    escrowRefund: {
      required: { type: Boolean, default: false },
      batchId: { type: Schema.Types.ObjectId, ref: "EventRefundBatch" },
      originalBuyer: { type: Schema.Types.ObjectId, ref: "User" },
      amountMinor: { type: Number, min: 0 },
      currency: { type: String, default: "NGN" },
      status: {
        type: String,
        enum: [
          "AWAITING_HOLDER_BANK_DETAILS",
          "PENDING_MANAGEMENT_TRANSFER",
          "TRANSFER_OTP_REQUIRED",
          "TRANSFER_PENDING",
          "TRANSFER_FAILED",
          "SETTLED",
        ],
      },
      paystackTransfer: {
        recipientCode: { type: String, trim: true },
        transferCode: { type: String, trim: true },
        reference: { type: String, trim: true },
        status: { type: String, trim: true },
        initiatedAt: Date,
        initiatedBy: { type: Schema.Types.ObjectId, ref: "Staff" },
        finalizedAt: Date,
        lastError: { type: String, trim: true, maxlength: 1000 },
        attempts: { type: Number, default: 0 },
      },
      bankDetails: {
        bankName: { type: String, trim: true },
        bankCode: { type: String, trim: true },
        accountName: { type: String, trim: true },
        accountNumber: { type: String, trim: true },
        submittedAt: Date,
      },
      settledAt: Date,
      settledBy: { type: Schema.Types.ObjectId, ref: "Staff" },
      settlementReference: { type: String, trim: true },
      notes: { type: String, trim: true, maxlength: 2000 },
      receipt: {
        publicId: { type: String, select: false },
        format: String,
        uploadedAt: Date,
      },
    },

  },

  { timestamps: true }
);

// ============================================================================
// INDEXES FOR MILLION-SCALE OPERATIONS
// ============================================================================

// Primary scan lookup — used by validateTicket (sub-millisecond at any scale)
// ticketNumber already has a unique index from the schema definition

// Compound index: fast event-scoped queries (check-in stats, analytics)
userEventTicketSchema.index({ eventId: 1, status: 1 });

// Compound index: fast "my tickets for event" lookups
userEventTicketSchema.index({ owner: 1, eventId: 1 });

// Index for booking-scoped queries (find all tickets from a booking)
userEventTicketSchema.index({ bookingId: 1 });
userEventTicketSchema.index({ eventId: 1, ticketTypeId: 1, owner: 1, _id: 1 });
userEventTicketSchema.index({ "transferHistory.previousTicketNumber": 1 }, { sparse: true });
userEventTicketSchema.index({ "escrowRefund.batchId": 1 }, { sparse: true });
userEventTicketSchema.index({ "escrowRefund.paystackTransfer.reference": 1 }, { sparse: true });

module.exports = model("UserEventTicket", userEventTicketSchema);
