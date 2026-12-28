const mongoose = require("mongoose");
const schema = new mongoose.Schema({
 booking: { type: mongoose.Schema.Types.ObjectId, ref: "EventCenterBooking", required: true },
 buyer: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true }, organiser: mongoose.Schema.Types.ObjectId,
 eventCenter: { type: mongoose.Schema.Types.ObjectId, ref: "EventCenter", required: true },
 paymentReference: { type: String, required: true, unique: true },
 status: { type: String, enum: ["ACTIVE", "COMPLETED", "CANCELLED"], default: "ACTIVE" },
 paymentStatus: { type: String, default: "PENDING" },
 totalPrice: { amount: Number, currency: String }, platformFeeAmount: Number,
 gatewayFeeMinor: { type: Number, min: 0, default: 0 },
 paymentChannel: { type: String, trim: true, lowercase: true, default: null },
 guestDetails: { email: String }, bookingMode: { type: String, default: "INSTANT" },
 checkoutSubaccount: { type: String, select: false }, checkoutSnapshotVersion: { type: Number, default: 1 },
 settlementModel: { type: String, enum: ["ESCROW", "SPLIT", "NONE"], default: undefined },
 verificationTierSnapshot: { type: String, enum: ["STANDARD_KYC", "MUNASABA_VERIFIED"], default: undefined },
 payoutDestination: { type: mongoose.Schema.Types.Mixed, select: false },
 checkoutAccessCode: { type: String, select: false }, checkoutUrl: { type: String, select: false },
 checkoutToken: { type: String, select: false }, checkoutLockedUntil: Date, checkoutAttemptedAt: Date,
 reservationExpiresAt: Date, nextCheckAt: Date, paymentResolutionRequired: { type: Boolean, default: false },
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
 review: mongoose.Schema.Types.Mixed, reason: String, originalCount: Number, ledgerRevision: Number,
 refund: { state: String, amountMinor: Number, providerId: String, leaseUntil: Date, leaseToken: String, lastError: String, attempts: Number },
}, { timestamps: true });
schema.index({ status: 1, nextCheckAt: 1 });
schema.index({ booking: 1 }, { unique: true, partialFilterExpression: { status: "ACTIVE" } });
module.exports = mongoose.model("VenueRescheduleCheckout", schema);
