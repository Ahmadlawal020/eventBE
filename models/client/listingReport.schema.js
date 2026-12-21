const mongoose = require("mongoose");

const reportHistorySchema = new mongoose.Schema(
  {
    status: {
      type: String,
      enum: ["OPEN", "INVESTIGATING", "ACTIONED", "DISMISSED"],
      required: true,
    },
    previousStatus: { type: String, default: "" },
    actor: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Staff",
      default: null,
    },
    actorName: { type: String, trim: true, default: "" },
    adminNotes: { type: String, trim: true, maxlength: 4000, default: "" },
    resolutionAction: { type: String, trim: true, maxlength: 1000, default: "" },
    at: { type: Date, default: Date.now },
  },
  { _id: false },
);

const reporterSnapshotSchema = new mongoose.Schema(
  {
    name: { type: String, trim: true, default: "Unknown user" },
    email: { type: String, trim: true, default: "" },
    phone: { type: String, trim: true, default: "" },
    role: { type: String, trim: true, default: "Munasaba User" },
  },
  { _id: false },
);

const listingReportSchema = new mongoose.Schema(
  {
    reportNumber: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    targetType: {
      type: String,
      enum: ["Event", "EventCenter"],
      required: true,
      index: true,
    },
    targetId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      index: true,
    },
    targetName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 200,
    },
    targetOwner: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },
    managementLocation: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "GeographicLocation",
      default: null,
      index: true,
    },
    reporter: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    reporterSnapshot: {
      type: reporterSnapshotSchema,
      default: () => ({}),
    },
    sourceApp: {
      type: String,
      enum: ["CLIENT", "MERCHANT"],
      default: "CLIENT",
      index: true,
    },
    reasonCode: {
      type: String,
      enum: [
        "INACCURATE",
        "FAKE_LISTING",
        "SCAM",
        "OFFENSIVE",
        "SAFETY_HAZARD",
        "OTHER",
      ],
      required: true,
      index: true,
    },
    reasonLabel: {
      type: String,
      required: true,
      trim: true,
      maxlength: 200,
    },
    category: {
      type: String,
      enum: [
        "SAFETY_HAZARD",
        "FRAUD_FAKE_LISTING",
        "INACCURATE_LISTING",
        "HARASSMENT_MISCONDUCT",
        "PROPERTY_DAMAGE",
        "NO_SHOW",
        "OTHER",
      ],
      required: true,
      index: true,
    },
    severity: {
      type: String,
      enum: ["CRITICAL", "HIGH", "MEDIUM", "LOW"],
      required: true,
      index: true,
    },
    description: {
      type: String,
      trim: true,
      maxlength: 2000,
      default: "",
    },
    status: {
      type: String,
      enum: ["OPEN", "INVESTIGATING", "ACTIONED", "DISMISSED"],
      default: "OPEN",
      index: true,
    },
    adminNotes: {
      type: String,
      trim: true,
      maxlength: 4000,
      default: "",
    },
    resolutionAction: {
      type: String,
      trim: true,
      maxlength: 1000,
      default: "",
    },
    reviewedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Staff",
      default: null,
    },
    reviewedAt: {
      type: Date,
      default: null,
    },
    history: {
      type: [reportHistorySchema],
      default: () => [],
    },
    ipAddress: {
      type: String,
      trim: true,
      default: "",
    },
  },
  { timestamps: true },
);

listingReportSchema.index({ targetType: 1, targetId: 1, status: 1, createdAt: -1 });
listingReportSchema.index({ reporter: 1, targetType: 1, targetId: 1, createdAt: -1 });
listingReportSchema.index({ status: 1, severity: 1, createdAt: -1 });

module.exports = mongoose.model("ListingReport", listingReportSchema);
