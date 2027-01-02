const mongoose = require("mongoose");

const paystackReconciliationRunSchema = new mongoose.Schema(
  {
    runKey: {
      type: String,
      required: true,
      index: true,
    },
    trigger: {
      type: String,
      enum: ["SCHEDULED", "MANUAL"],
      default: "SCHEDULED",
    },
    triggeredBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Staff",
      default: null,
    },
    currency: {
      type: String,
      default: "NGN",
      uppercase: true,
      trim: true,
      index: true,
    },
    status: {
      type: String,
      enum: ["BALANCED", "VARIANCE_DETECTED", "ERROR"],
      required: true,
      index: true,
    },
    toleranceMinor: {
      type: Number,
      default: 100,
    },
    paystackAvailableBalanceMinor: { type: Number, default: 0 },
    paystackProcessingSettlementMinor: { type: Number, default: 0 },
    paystackUnsettledNetMinor: { type: Number, default: 0 },
    paystackPendingRefundsMinor: { type: Number, default: 0 },
    paystackTotalFundsMinor: { type: Number, default: 0 },
    dbEscrowLiabilityMinor: { type: Number, default: 0 },
    dbReferralLiabilityMinor: { type: Number, default: 0 },
    dbPendingManualRefundsMinor: { type: Number, default: 0 },
    dbTotalObligationsMinor: { type: Number, default: 0 },
    ledgerBalanced: { type: Boolean, default: true },
    ledgerEntryCount: { type: Number, default: 0 },
    ledgerBalanceVarianceMinor: { type: Number, default: 0 },
    ledgerPaystackClearingMinor: { type: Number, default: 0 },
    clearingVarianceMinor: { type: Number, default: 0 },
    coverageSurplusMinor: { type: Number, default: 0 },
    missingGatewayFeeCount: { type: Number, default: 0 },
    variances: { type: [String], default: [] },
    warnings: { type: [String], default: [] },
    alertId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "OperationalAlert",
      default: null,
    },
    errorMessage: {
      type: String,
      default: "",
      maxlength: 2000,
    },
    ranAt: {
      type: Date,
      default: Date.now,
    },
  },
  { timestamps: true },
);

paystackReconciliationRunSchema.index({ currency: 1, ranAt: -1 });
paystackReconciliationRunSchema.index({ status: 1, ranAt: -1 });

module.exports = mongoose.model(
  "PaystackReconciliationRun",
  paystackReconciliationRunSchema,
);
