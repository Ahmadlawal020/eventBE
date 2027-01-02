const mongoose = require("mongoose");

const LEDGER_ACCOUNTS = Object.freeze([
  "PAYSTACK_CLEARING",
  "PLATFORM_BANK_SETTLED",
  "ORGANISER_DIRECT_SPLIT",
  "SPLIT_SUBACCOUNT_PASS_THROUGH",
  "ORGANISER_ESCROW_PAYABLE",
  "REFERRAL_PAYABLE",
  "CLIENT_REFUND_PAYABLE",
  "PLATFORM_FEE_REVENUE",
  "GATEWAY_FEE_PASS_THROUGH_REVENUE",
  "GATEWAY_PROCESSING_EXPENSE",
  "REFERRAL_COMMISSION_EXPENSE",
]);

const LEDGER_EVENT_TYPES = Object.freeze([
  "CLIENT_CAPTURE",
  "RESCHEDULE_CAPTURE",
  "ORGANISER_PAYOUT",
  "REFERRAL_VEST",
  "REFERRAL_REVERSAL",
  "REFERRAL_PAYOUT",
  "CLIENT_REFUND",
  "MANUAL_ADJUSTMENT",
]);

const ledgerLineSchema = new mongoose.Schema(
  {
    account: {
      type: String,
      enum: LEDGER_ACCOUNTS,
      required: true,
    },
    direction: {
      type: String,
      enum: ["DEBIT", "CREDIT"],
      required: true,
    },
    amountMinor: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isSafeInteger,
        message: "Ledger line amountMinor must be a positive safe integer.",
      },
    },
    entityType: {
      type: String,
      default: null,
    },
    entityId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },
  },
  { _id: false },
);

const financialLedgerEntrySchema = new mongoose.Schema(
  {
    idempotencyKey: {
      type: String,
      required: true,
      unique: true,
      index: true,
      trim: true,
    },
    eventType: {
      type: String,
      enum: LEDGER_EVENT_TYPES,
      required: true,
      index: true,
    },
    currency: {
      type: String,
      default: "NGN",
      uppercase: true,
      trim: true,
      index: true,
    },
    reference: {
      type: String,
      default: "",
      trim: true,
      index: true,
    },
    sourceType: {
      type: String,
      default: "",
      trim: true,
    },
    sourceId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
      index: true,
    },
    settlementModel: {
      type: String,
      enum: ["ESCROW", "SPLIT", "MANUAL", "NONE", null],
      default: null,
    },
    actorId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },
    occurredAt: {
      type: Date,
      default: Date.now,
      index: true,
    },
    description: {
      type: String,
      default: "",
      maxlength: 500,
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    lines: {
      type: [ledgerLineSchema],
      required: true,
    },
  },
  { timestamps: true },
);

financialLedgerEntrySchema.pre("validate", function () {
  if (!Array.isArray(this.lines) || this.lines.length < 2) {
    throw new Error("A double-entry ledger record must contain at least 2 lines.");
  }
  let totalDebitsMinor = 0;
  let totalCreditsMinor = 0;
  for (const line of this.lines) {
    if (!Number.isSafeInteger(line.amountMinor) || line.amountMinor <= 0) {
      throw new Error("Each ledger line amountMinor must be a positive safe integer.");
    }
    if (line.direction === "DEBIT") {
      totalDebitsMinor += line.amountMinor;
    } else if (line.direction === "CREDIT") {
      totalCreditsMinor += line.amountMinor;
    } else {
      throw new Error(`Invalid ledger direction: ${line.direction}`);
    }
  }
  if (totalDebitsMinor <= 0 || totalDebitsMinor !== totalCreditsMinor) {
    throw new Error(
      `Unbalanced double-entry ledger record: debits=${totalDebitsMinor}, credits=${totalCreditsMinor}`,
    );
  }
});

const IMMUTABLE_OPERATIONS = [
  "updateOne",
  "updateMany",
  "findOneAndUpdate",
  "replaceOne",
  "deleteOne",
  "deleteMany",
  "findOneAndDelete",
];

const rejectMutation = function () {
  throw new Error(
    "FinancialLedgerEntry is append-only and immutable; post a reversing entry instead.",
  );
};

for (const op of IMMUTABLE_OPERATIONS) {
  financialLedgerEntrySchema.pre(op, rejectMutation);
}

financialLedgerEntrySchema.index({ currency: 1, occurredAt: -1 });
financialLedgerEntrySchema.index({ "lines.account": 1, currency: 1, occurredAt: -1 });
financialLedgerEntrySchema.index({ sourceType: 1, sourceId: 1 });

const FinancialLedgerEntry = mongoose.model(
  "FinancialLedgerEntry",
  financialLedgerEntrySchema,
);
FinancialLedgerEntry.LEDGER_ACCOUNTS = LEDGER_ACCOUNTS;
FinancialLedgerEntry.LEDGER_EVENT_TYPES = LEDGER_EVENT_TYPES;

module.exports = FinancialLedgerEntry;
