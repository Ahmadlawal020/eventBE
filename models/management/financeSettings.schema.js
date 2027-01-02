const { Schema, model } = require("mongoose");

const payoutPolicySchema = new Schema(
  {
    refundDebtPolicy: {
      type: String,
      enum: ["REQUIRE_OVERRIDE", "BLOCK", "ALLOW"],
      default: "REQUIRE_OVERRIDE",
    },
    requireManualSettlementReceipt: { type: Boolean, default: true },
    autoProviderSettlementsEnabled: { type: Boolean, default: false },
  },
  { _id: false },
);

const gatewayMinimumsSchema = new Schema(
  {
    NGN: { type: Number, default: 10000, min: 0, max: 100000000 },
    GHS: { type: Number, default: 100, min: 0, max: 100000000 },
    KES: { type: Number, default: 100, min: 0, max: 100000000 },
    ZAR: { type: Number, default: 100, min: 0, max: 100000000 },
    USD: { type: Number, default: 100, min: 0, max: 100000000 },
    XOF: { type: Number, default: 10000, min: 0, max: 100000000 },
  },
  { _id: false },
);

const refundOperationsSchema = new Schema(
  {
    noticeStaleAlertMinutes: {
      type: Number,
      default: 15,
      min: 5,
      max: 180,
    },
    overdueBacklogAlertThreshold: {
      type: Number,
      default: 500,
      min: 10,
      max: 10000,
    },
  },
  { _id: false },
);

const paystackSettingsSchema = new Schema(
  {
    checkout: {
      onlineCheckoutEnabled: { type: Boolean, default: true },
      restrictChannels: { type: Boolean, default: false },
      enabledChannels: {
        type: [String],
        default: () => ["card", "bank", "bank_transfer", "ussd"],
      },
      supportedCurrencies: {
        type: [String],
        default: () => ["NGN"],
      },
      reservationExpiryMinutes: {
        type: Number,
        default: 30,
        min: 10,
        max: 120,
      },
    },
    processingFees: {
      passGatewayFeeToBuyer: { type: Boolean, default: true },
      ngnPercent: { type: Number, default: 1.5, min: 0, max: 10 },
      ngnFlatFeeMinor: {
        type: Number,
        default: 10000,
        min: 0,
        max: 1000000,
      },
      ngnFlatThresholdMinor: {
        type: Number,
        default: 250000,
        min: 0,
        max: 10000000,
      },
      ngnCapMinor: {
        type: Number,
        default: 200000,
        min: 0,
        max: 10000000,
      },
    },
    transfersAndWebhooks: {
      splitFeeBearer: {
        type: String,
        enum: ["subaccount", "account"],
        default: "subaccount",
      },
      paystackTransfersEnabled: { type: Boolean, default: true },
      paystackRefundsEnabled: { type: Boolean, default: true },
      maxSingleTransferMinor: {
        type: Number,
        default: 0,
        min: 0,
        max: 10000000000,
      },
      minimumBalanceReserveMinor: {
        type: Number,
        default: 0,
        min: 0,
        max: 1000000000,
      },
      apiTimeoutSeconds: { type: Number, default: 30, min: 5, max: 60 },
      webhookReplayWindowSeconds: {
        type: Number,
        default: 300,
        min: 60,
        max: 900,
      },
    },
  },
  { _id: false },
);

const financeSettingsSchema = new Schema(
  {
    key: { type: String, default: "finance_settings", unique: true },
    paystack: {
      type: paystackSettingsSchema,
      default: () => ({}),
    },
    eventPayouts: {
      type: payoutPolicySchema,
      default: () => ({}),
    },
    eventCenterPayouts: {
      type: payoutPolicySchema,
      default: () => ({}),
    },
    eventRefunds: {
      escrow: {
        autoApproveCancelledBatches: { type: Boolean, default: false },
        maxAutoApproveRefundMinor: {
          type: Number,
          default: 0,
          min: 0,
          max: 10000000000,
        },
      },
      deadlines: {
        defaultCancellationRefundDays: {
          type: Number,
          default: 7,
          min: 1,
          max: 30,
        },
        buyerConfirmationWindowDays: {
          type: Number,
          default: 7,
          min: 1,
          max: 30,
        },
      },
      gatewayMinimumMinorByCurrency: {
        type: gatewayMinimumsSchema,
        default: () => ({}),
      },
      operations: {
        type: refundOperationsSchema,
        default: () => ({}),
      },
    },
    eventCenterRefunds: {
      escrow: {
        autoApproveEscrowRefunds: { type: Boolean, default: false },
        maxAutoApproveRefundMinor: {
          type: Number,
          default: 0,
          min: 0,
          max: 10000000000,
        },
        allowFeeWaiverToMeetGatewayMinimum: { type: Boolean, default: true },
      },
      deadlines: {
        defaultCancellationRefundDays: {
          type: Number,
          default: 7,
          min: 1,
          max: 90,
        },
        buyerConfirmationWindowDays: {
          type: Number,
          default: 7,
          min: 1,
          max: 30,
        },
      },
      gatewayMinimumMinorByCurrency: {
        type: gatewayMinimumsSchema,
        default: () => ({}),
      },
      operations: {
        type: refundOperationsSchema,
        default: () => ({}),
      },
      guidance: {
        defaultRefundInstructions: {
          type: String,
          default: "",
          maxlength: 2000,
        },
      },
    },
  },
  { timestamps: true },
);

financeSettingsSchema.statics.getSingleton = function () {
  return this.findOneAndUpdate(
    { key: "finance_settings" },
    { $setOnInsert: { key: "finance_settings" } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
};

const FinanceSettings = model("FinanceSettings", financeSettingsSchema);

module.exports = FinanceSettings;
