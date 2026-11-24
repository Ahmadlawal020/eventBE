const mongoose = require("mongoose");

const EXPENSE_CATEGORIES = [
  "VENUE_RENTAL",
  "CATERING",
  "SECURITY",
  "SOUND_LIGHTING",
  "DECOR",
  "STAFF_WAGES",
  "GENERATOR_FUEL",
  "MAINTENANCE_REPAIRS",
  "MARKETING",
  "LOGISTICS",
  "UTILITIES",
  "OTHER",
];

const PAYMENT_METHODS = ["CASH", "BANK_TRANSFER", "POS", "CARD", "OTHER"];

const expenseAuditSchema = new mongoose.Schema(
  {
    action: { type: String, enum: ["CREATED", "UPDATED", "DELETED"], required: true },
    actor: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    at: { type: Date, default: Date.now, required: true },
    note: { type: String, maxlength: 500 },
    snapshot: { type: mongoose.Schema.Types.Mixed },
  },
  { _id: false },
);

const organiserExpenseSchema = new mongoose.Schema(
  {
    organiser: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    listingType: {
      type: String,
      enum: ["Event", "EventCenter", "General"],
      default: "General",
      index: true,
    },
    listingId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
      index: true,
    },
    listingTitle: {
      type: String,
      trim: true,
      maxlength: 200,
      default: "",
    },
    title: {
      type: String,
      required: true,
      trim: true,
      maxlength: 160,
    },
    category: {
      type: String,
      enum: EXPENSE_CATEGORIES,
      default: "OTHER",
      index: true,
    },
    amountMinor: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isSafeInteger,
        message: "Expense amount must be in whole minor currency units.",
      },
    },
    currency: {
      type: String,
      default: "NGN",
      uppercase: true,
      trim: true,
      maxlength: 8,
    },
    paymentMethod: {
      type: String,
      enum: PAYMENT_METHODS,
      default: "BANK_TRANSFER",
    },
    vendorName: {
      type: String,
      trim: true,
      maxlength: 160,
      default: "",
    },
    reference: {
      type: String,
      trim: true,
      maxlength: 150,
      default: "",
    },
    incurredAt: {
      type: Date,
      required: true,
      default: Date.now,
      index: true,
    },
    notes: {
      type: String,
      trim: true,
      maxlength: 2000,
      default: "",
    },
    receiptUrl: {
      type: String,
      trim: true,
      maxlength: 1000,
      default: "",
    },
    recordedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    isDeleted: {
      type: Boolean,
      default: false,
      index: true,
    },
    deletedAt: {
      type: Date,
      default: null,
    },
    deletedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    deletedReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },
    audit: {
      type: [expenseAuditSchema],
      default: [],
    },
  },
  { timestamps: true },
);

for (const hook of ["findOneAndDelete", "deleteMany"]) {
  organiserExpenseSchema.pre(hook, function () {
    throw new Error("Organiser expenses must be soft-deleted to preserve ledger history.");
  });
}
organiserExpenseSchema.pre("deleteOne", { document: true, query: true }, function () {
  throw new Error("Organiser expenses must be soft-deleted to preserve ledger history.");
});

organiserExpenseSchema.index({ organiser: 1, isDeleted: 1, incurredAt: -1 });
organiserExpenseSchema.index({ listingType: 1, listingId: 1, isDeleted: 1, incurredAt: -1 });

module.exports = mongoose.model("OrganiserExpense", organiserExpenseSchema);
module.exports.EXPENSE_CATEGORIES = EXPENSE_CATEGORIES;
module.exports.PAYMENT_METHODS = PAYMENT_METHODS;
