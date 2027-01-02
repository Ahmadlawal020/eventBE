const { Schema, model } = require("mongoose");
const { getPlatformEmailDefaults } = require("../../config/platformEmails");

const platformTargetPolicySchema = new Schema(
  {
    latestVersion: { type: String, default: "1.0.0", trim: true },
    minimumVersion: { type: String, default: "1.0.0", trim: true },
    deprecationDeadline: { type: Date, default: null },
    storeUrl: { type: String, default: "", trim: true, maxlength: 500 },
  },
  { _id: false },
);

const appLifecyclePolicySchema = new Schema(
  {
    ios: { type: platformTargetPolicySchema, default: () => ({}) },
    android: { type: platformTargetPolicySchema, default: () => ({}) },
    releaseNotes: { type: String, default: "", trim: true, maxlength: 400 },
  },
  { _id: false },
);

const maintenanceScopesSchema = new Schema(
  {
    ticketSales: { type: Boolean, default: false },
    venueBookings: { type: Boolean, default: false },
    newListings: { type: Boolean, default: false },
    ticketTransfers: { type: Boolean, default: false },
  },
  { _id: false },
);

const maintenanceConfigSchema = new Schema(
  {
    globalMode: {
      type: String,
      enum: ["none", "tickets_only", "full"],
      default: "none",
    },
    scopes: { type: maintenanceScopesSchema, default: () => ({}) },
    message: { type: String, default: "", trim: true, maxlength: 240 },
    estimatedEndTime: { type: Date, default: null },
  },
  { _id: false },
);

const platformSettingsSchema = new Schema(
  {
    key: {
      type: String,
      default: "platform_settings",
      unique: true,
    },
    mapProvider: { type: String, enum: ["leaflet", "google"], default: "leaflet" },
    googleMapsApiKey: { type: String, default: "", trim: true, maxlength: 200 },
    googleMapsMapId: { type: String, default: "", trim: true, maxlength: 100 },
    platformName: {
      type: String,
      default: "Munasaba",
    },
    supportEmail: {
      type: String,
      default: () => getPlatformEmailDefaults().supportEmail,
      trim: true,
    },
    replyToEmail: {
      type: String,
      default: () => getPlatformEmailDefaults().replyToEmail,
      trim: true,
    },
    safetyEmail: {
      type: String,
      default: () => getPlatformEmailDefaults().safetyEmail,
      trim: true,
    },
    feedbackEmail: {
      type: String,
      default: () => getPlatformEmailDefaults().feedbackEmail,
      trim: true,
    },
    legalEmail: {
      type: String,
      default: () => getPlatformEmailDefaults().legalEmail,
      trim: true,
    },
    privacyEmail: {
      type: String,
      default: () => getPlatformEmailDefaults().privacyEmail,
      trim: true,
    },
    supportPhone: {
      type: String,
      default: "",
      trim: true,
    },
    supportWhatsappNumber: {
      type: String,
      default: "",
      trim: true,
      maxlength: 30,
    },
    supportWhatsappEnabled: {
      type: Boolean,
      default: false,
    },
    supportHoursText: {
      type: String,
      default: "Mon–Sat: 8:00 AM – 8:00 PM (WAT) • Sun: 10:00 AM – 6:00 PM",
      trim: true,
      maxlength: 240,
    },
    maintenanceMode: {
      type: Boolean,
      default: false,
    },
    maintenanceConfig: {
      type: maintenanceConfigSchema,
      default: () => ({}),
    },
    registrationEnabled: {
      type: Boolean,
      default: true,
    },
    defaultCurrency: {
      type: String,
      default: "USD",
    },
    maxUploadSizeMB: {
      type: Number,
      default: 10,
      min: 1,
      max: 50,
    },
    sessionTimeoutMinutes: {
      type: Number,
      default: 120,
      min: 5,
      max: 480,
    },
    requireEmailVerification: {
      type: Boolean,
      default: true,
    },
    allowGoogleAuth: {
      type: Boolean,
      default: true,
    },
    allowAppleAuth: {
      type: Boolean,
      default: true,
    },
    mobileAppPolicies: {
      munasaba: { type: appLifecyclePolicySchema, default: () => ({}) },
      merchant: { type: appLifecyclePolicySchema, default: () => ({}) },
    },
  },
  { timestamps: true }
);

module.exports = model("PlatformSettings", platformSettingsSchema);
