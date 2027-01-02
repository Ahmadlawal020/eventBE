const mongoose = require("mongoose");
// Older bookings keep their saved terms, including no rescheduling limit.
// Checkout explicitly snapshots the current listing default for new bookings.
const bookingCancellationPolicy = require("./venueCancellationPolicy.schema").clone();
bookingCancellationPolicy.path("maxReschedules").default(undefined);

const eventCenterTicketSchema = new mongoose.Schema(
  {
    rescheduleCheckoutId: { type: mongoose.Schema.Types.ObjectId, ref: "VenueRescheduleCheckout", default: null },
    rescheduledPrice: { amount: Number, currency: String },
    buyer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    guestDetails: {
      fullName: { type: String },
      phoneNumber: { type: String },
      email: { type: String }
    },
    originalBuyer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    originalGuestDetails: {
      fullName: { type: String },
      phoneNumber: { type: String },
      email: { type: String },
    },
    venueSnapshot: {
      venueName: { type: String },
      venueType: { type: String },
      hallType: { type: String },
      venueSetting: { type: String },
      capacity: {
        max: { type: Number },
      },
      coverImage: { type: String },
      images: [
        {
          _id: false,
          url: { type: String },
          position: { type: Number },
        },
      ],
      location: {
        addressString: { type: String },
        street: { type: String },
        building: { type: String },
        flat: { type: String },
        area: { type: String },
        locality: { type: String },
        district: { type: String },
        city: { type: String },
        state: { type: String },
        postcode: { type: String },
        country: { type: String },
        countryCode: { type: String },
        coordinates: {
          latitude: { type: Number },
          longitude: { type: Number },
        },
      },
      amenities: [{ type: String }],
      venueRules: [{ type: String }],
      customVenueRules: [
        {
          _id: false,
          title: { type: String },
          description: { type: String },
        },
      ],
      safety: [{ type: String }],
      checkIn: {
        isFlexible: { type: Boolean },
        start: { type: String },
        end: { type: String },
      },
      checkOut: {
        time: { type: String },
      },
      handoverDetails: { type: String },
      loadingDockDetails: { type: String },
      guestAccess: { type: String },
      transit: { type: String },
      timeZone: { type: String, trim: true, maxlength: 80 },
      snapshotAt: { type: Date },
    },
    bookingTimeZone: { type: String, trim: true, maxlength: 80 },
    organiser: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true, // Speed up organiser-scoped ticket queries
    },
    eventCenter: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "EventCenter",
      required: true,
      index: true,
    },
    rescheduleRequest: {
      id: String, status: { type: String, enum: ["PENDING", "ACCEPTED", "DECLINED", "WITHDRAWN", "CANCELLED"] },
      dates: [{ _id: false, date: String, startTime: String, endTime: String }], reason: String, requestedAt: Date,
      resolvedAt: Date, resolvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
      resolutionReason: String,
      resolutionCode: { type: String, enum: ["UNAVAILABLE", "ORGANISER_DECLINED", "SUPERSEDED", "BOOKING_CANCELLED"] },
      resolutionAvailability: [{
        _id: false, date: String, startTime: String, endTime: String,
        available: Boolean, partial: Boolean, reason: String,
        hours: [{ _id: false, startTime: String, endTime: String, available: Boolean, reason: String }],
      }],
    },
    selectedDates: [
      {
        date: { type: Date, required: true },
        startTime: { type: String }, // For hourly bookings
        endTime: { type: String },   // For hourly bookings
      },
    ],
    bookingUnit: {
      type: String,
      enum: ["hour", "day"],
      required: true,
    },
    duration: {
      type: Number,
      required: true,
    },
    totalPrice: {
      amount: { type: Number, required: true },
      currency: { type: String, default: "NGN" },
    },
    subtotalPrice: {
      amount: { type: Number, min: 0 },
      currency: { type: String, default: "NGN" },
    },
    platformFeeAmount: { type: Number, min: 0 },
    gatewayFeeMinor: { type: Number, min: 0, default: 0 },
    buyerGatewayFeeAmount: { type: Number, min: 0, default: 0 },
    paymentChannel: {
      type: String,
      trim: true,
      lowercase: true,
      default: null,
    },
    buyerFeeAmount: { type: Number, min: 0 },
    organiserFeeAmount: { type: Number, min: 0 },
    organiserPayoutAmount: { type: Number, min: 0 },
    feePercentage: { type: Number, min: 0, max: 100 },
    feeMode: {
      type: String,
      enum: ["PASS_TO_BUYER", "ABSORB_BY_ORGANISER"],
    },
    referralQualifiedAt: { type: Date, default: null },
    referralPaymentAt: { type: Date, default: null },
    paymentStatus: {
      type: String,
      enum: ["PENDING", "COMPLETED", "FAILED", "REFUNDED", "FAILED_REFUND"],
      default: "PENDING",
    },
    saleChannel: {
      type: String,
      enum: ["ONLINE", "MANUAL", "COMP", "MERCHANT"],
      default: "ONLINE",
    },
    issuedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    recipientUser: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },
    payerEmail: {
      type: String,
      trim: true,
      lowercase: true,
      default: null,
    },
    customerPaymentMethod: {
      type: String,
      enum: ["CASH", "POS", "TRANSFER", "OTHER", null],
      default: null,
    },
    settlementSource: {
      type: String,
      enum: ["GATEWAY", "WALLET", "FREE"],
      default: "GATEWAY",
    },
    cancellation: { at: Date, actor: { type: mongoose.Schema.Types.ObjectId, ref: "User" }, mode: { type: String, enum: ["cancel", "decline", "expire", "withdraw"] }, reason: String, refundMode: { type: String, enum: ["DIRECT"] } },
    refund: {
      state: { type: String, enum: ["PENDING_APPROVAL", "QUEUED", "SUBMITTING", "PENDING", "PROCESSED", "NEEDS_ATTENTION"] },
      requestedAt: Date, amountMinor: Number, providerId: String, leaseUntil: Date,
      leaseToken: String, lastError: String, attempts: { type: Number, default: 0 },
      approvedAt: Date,
      approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Staff" },
      approvalNotes: String,
    },
    payoutDestination: { type: mongoose.Schema.Types.Mixed, select: false },
    checkoutSubaccount: { type: String, select: false },
    settlementModel: {
      type: String,
      enum: ["ESCROW", "SPLIT", "NONE"],
      default: undefined,
      index: true,
    },
    verificationTierSnapshot: {
      type: String,
      enum: ["STANDARD_KYC", "MUNASABA_VERIFIED"],
      default: undefined,
    },
    checkoutSnapshotVersion: Number,
    checkoutAttemptedAt: Date,
    checkoutToken: { type: String, select: false },
    checkoutLockedUntil: Date,
    checkoutAccessCode: { type: String, select: false },
    checkoutUrl: { type: String, select: false },
    paymentResolutionRequired: { type: Boolean, default: false },
    paymentResolution: {
      owner: { type: mongoose.Schema.Types.ObjectId, ref: "Staff" },
      claimedAt: Date,
      resolvedAt: Date,
      resolvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Staff" },
      settlementReference: String,
      notes: String,
      refundBankDetails: {
        bankName: String,
        bankCode: String,
        accountName: String,
        accountNumber: String,
        submittedAt: Date,
      },
      receipt: {
        publicId: { type: String, select: false },
        format: String,
        uploadedAt: Date,
      },
    },
    reconciliation: { attempts: { type: Number, default: 0 }, nextAttemptAt: Date, lastError: String },
    reservationExpiresAt: { type: Date, index: true },
    inventoryReserved: { type: Boolean, default: false },
    paymentReference: {
      type: String,
      unique: true,
      sparse: true,
    },
    // Legacy alias — kept during migration period
    paystackReference: {
      type: String,
      sparse: true,
    },
    status: {
      type: String,
      enum: ["ACTIVE", "CANCELLED", "COMPLETED", "PENDING_REVIEW", "CONFIRMED"],
      default: "ACTIVE",
    },

    // ============================================================
    // REVIEW BOOKING FLOW
    // ============================================================
    cancellationPolicy: { type: bookingCancellationPolicy, default: undefined },
    rescheduleCount: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
    bookingMode: {
      type: String,
      enum: ["INSTANT", "REVIEW"],
      default: "INSTANT",
    },
    reviewDeadline: { type: Date, index: true },
    reviewedAt: { type: Date },

    // ============================================================
    // QR CODE & ENTRY CONTROL (same pattern as event tickets)
    // ============================================================
    ticketNumber: {
      type: String,
      unique: true,
      sparse: true, // Allow null for legacy tickets before this feature
    },
    invoiceNumber: {
      type: String,
      unique: true,
      sparse: true,
    },
    qrPayload: { type: String }, // HMAC-signed JSON for tamper-proof scanning

    // CHECK-IN TRACKING
    checkIn: {
      isCheckedIn: { type: Boolean, default: false },
      proofVerified: { type: Boolean, default: false },
      checkedInAt: Date,
      checkedInBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
      method: {
        type: String,
        enum: ["QR", "MANUAL"],
      },
    },

    // TRANSFER HISTORY — immutable audit trail
    transferHistory: [
      {
        fromUser: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
        toUser: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
        transferredAt: { type: Date, default: Date.now },
        previousTicketNumber: { type: String },
        previousQrHash: { type: String },
      },
    ],
  },
  { timestamps: true }
);

// ============================================================================
// INDEXES FOR MILLION-SCALE OPERATIONS
// ============================================================================

// Fast ticket lookup by number (for scanning)
// ticketNumber already has a unique index from schema definition

// Compound index: buyer + eventCenter for "my bookings for this venue"
eventCenterTicketSchema.index({ buyer: 1, eventCenter: 1 });
eventCenterTicketSchema.index({ issuedBy: 1, createdAt: -1 });
eventCenterTicketSchema.index({ saleChannel: 1, paymentStatus: 1, createdAt: -1 });

// Compound index: eventCenter + status for venue analytics
eventCenterTicketSchema.index({ eventCenter: 1, status: 1 });

// Compound index: status + reviewDeadline for cron job expiry queries
eventCenterTicketSchema.index({ status: 1, reviewDeadline: 1 });
eventCenterTicketSchema.index({ eventCenter: 1, "rescheduleRequest.status": 1 });
eventCenterTicketSchema.index({ "refund.state": 1, "refund.leaseUntil": 1 });
eventCenterTicketSchema.index({ "transferHistory.previousTicketNumber": 1 }, { sparse: true });


eventCenterTicketSchema.pre("save", function () {
  const accepted = this.bookingMode !== "REVIEW" || ["CONFIRMED", "COMPLETED"].includes(this.status);
  if (!this.referralQualifiedAt && this.paymentStatus === "COMPLETED" && accepted &&
    (this.isNew || this.isModified("paymentStatus") || this.isModified("status"))) this.referralQualifiedAt = this.bookingMode === "REVIEW" ? new Date(Math.max(new Date(this.referralPaymentAt || Date.now()), new Date(this.reviewedAt || Date.now()))) : this.referralPaymentAt || new Date();
});
eventCenterTicketSchema.plugin(require("../plugins/legalHoldGuard"), { label: "Venue booking" });
module.exports = mongoose.model("EventCenterBooking", eventCenterTicketSchema, "eventcentertickets");
