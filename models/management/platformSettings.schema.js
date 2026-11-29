const { Schema, model } = require("mongoose");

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
      default: "support@munasabahub.com",
      trim: true,
    },
    safetyEmail: {
      type: String,
      default: "safety@munasabahub.com",
      trim: true,
    },
    feedbackEmail: {
      type: String,
      default: "feedback@munasabahub.com",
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
      default: 15,
      min: 5,
      max: 120,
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
  },
  { timestamps: true }
);

module.exports = model("PlatformSettings", platformSettingsSchema);
