const mongoose = require("mongoose");

const addressSchema = new mongoose.Schema({
  country: { type: String, trim: true },
  street: { type: String, trim: true },
  unit: { type: String, trim: true },
  city: { type: String, trim: true },
  county: { type: String, trim: true },
  postalCode: { type: String, trim: true },
}, { _id: false });

const emergencyContactSchema = new mongoose.Schema({
  name: { type: String, trim: true },
  relationship: { type: String, trim: true },
  email: { type: String, trim: true, lowercase: true },
  phoneNumber: { type: String, trim: true },
}, { _id: false });

const pushTokenSchema = new mongoose.Schema({
  token: { type: String, required: true, trim: true },
  platform: { type: String, enum: ["ios", "android", "web"], default: "android" },
  deviceId: { type: String, trim: true },
  deviceModel: { type: String, trim: true },
  lastUsedAt: { type: Date, default: Date.now },
}, { _id: false });

const notificationPreferencesSchema = new mongoose.Schema({
  channels: {
    push: { type: Boolean, default: true },
    email: { type: Boolean, default: true },
    sms: { type: Boolean, default: false },
  },
  categories: {
    bookings: { type: Boolean, default: true },
    tickets: { type: Boolean, default: true },
    teamAndInvites: { type: Boolean, default: true },
    messages: { type: Boolean, default: true },
    reminders: { type: Boolean, default: true },
    offersAndPromotions: { type: Boolean, default: true },
    newsAndUpdates: { type: Boolean, default: true },
  },
}, { _id: false });

const userSchema = new mongoose.Schema(
  {
    firstName: {
      type: String,
      required: true,
      trim: true,
    },
    surname: {
      type: String,
      required: true,
      trim: true,
    },
    preferredFirstName: {
      type: String,
      trim: true,
    },
    phoneNumber: {
      type: String,
      trim: true,
    },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    password: {
      type: String,
      // Make password optional for Google OAuth users or users transitioning to local
      required: function () {
        return this.isNew && this.authProvider === "local";
      },
    },
    dob: {
      type: Date,
      // Make dob optional for Google OAuth users or users transitioning to local
      required: function () {
        return this.isNew && this.authProvider === "local";
      },
    },
    googleId: {
      type: String,
      sparse: true, // Allows multiple null values but enforces uniqueness for non-null
      unique: true, // This already creates an index, no need to call schema.index() again
    },
    appleId: {
      type: String,
      sparse: true,
      unique: true,
    },
    authProvider: {
      type: String,
      enum: ["local", "google", "apple"],
      default: "local",
    },
    profilePicture: {
      url: { type: String, default: null },
      publicId: { type: String, default: null },
    },
    roles: {
      type: [String],
      default: ["user"],
    },
    refreshToken: {
      type: String,
      default: null,
    },
    merchantRefreshToken: {
      type: String,
      default: null,
      select: false,
    },
    merchantProfile: {
      businessName: { type: String, trim: true, default: "" },
      outletAddress: { type: String, trim: true, default: "" },
      merchantCode: {
        type: String,
        unique: true,
        sparse: true,
        uppercase: true,
        trim: true,
      },
      status: {
        type: String,
        enum: ["ACTIVE", "SUSPENDED"],
        default: "ACTIVE",
      },
      activatedAt: { type: Date, default: null },
    },
    // Additional fields for better user management
    isEmailVerified: {
      type: Boolean,
      default: false,
    },
    emailVerifiedAt: {
      type: Date,
      default: null,
    },
    isPhoneVerified: {
      type: Boolean,
      default: false,
    },
    phoneVerifiedAt: {
      type: Date,
      default: null,
    },
    isIdentityVerified: {
      type: Boolean,
      default: false,
    },
    residentialAddress: {
      type: addressSchema,
      default: () => ({}),
    },
    emergencyContact: {
      type: emergencyContactSchema,
      default: () => ({}),
    },
    lastLoginAt: {
      type: Date,
      default: Date.now,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    preferredLanguage: {
      type: String,
      default: "en",
    },
    wishlistEvents: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Event",
      },
    ],
    wishlistEventCenters: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "EventCenter",
      },
    ],
    // Finance / Payout fields
    vendorAccountCode: {
      type: String,
      default: null,
      index: true,
    },
    // Legacy alias — kept during migration period
    paystackSubaccountCode: {
      type: String,
      default: null,
    },
    bankDetails: {
      accountName: { type: String, trim: true },
      accountNumber: { type: String, trim: true },
      bankName: { type: String, trim: true },
      bankCode: { type: String, trim: true },
    },
    // Push Notifications & Preferences
    pushTokens: {
      type: [pushTokenSchema],
      default: () => [],
    },
    notificationPreferences: {
      type: notificationPreferencesSchema,
      default: () => ({}),
    },
    privacyPreferences: {
      readReceipts: { type: Boolean, default: true },
      searchIndexing: { type: Boolean, default: true },
      showLocationOnReviews: { type: Boolean, default: true },
      showEventTypeOnReviews: { type: Boolean, default: true },
    },
    closedAt: {
      type: Date,
      default: null,
    },
    // Referral Program Fields
    referralCode: {
      type: String,
      unique: true,
      sparse: true,
      uppercase: true,
      trim: true,
      index: true,
    },
    referredBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },
    referredAt: {
      type: Date,
      default: null,
    },
    referralEarnings: {
      type: Number,
      default: 0,
    },
    referralBankDetails: {
      accountName: { type: String, trim: true },
      accountNumber: { type: String, trim: true },
      bankName: { type: String, trim: true },
      bankCode: { type: String, trim: true },
    },
    referralRecipientCode: {
      type: String,
      default: null,
    },
  },
  {
    timestamps: true, // Adds createdAt and updatedAt automatically
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  },
);

userSchema.add({ sessionVersion: { type: Number, default: 0 } });
userSchema.plugin(require("../plugins/legalHoldGuard"), { label: "User account" });

// Assign codes across every account creation path & prevent self-referral.
userSchema.pre("validate", function () {
  if (!this.referralCode) this.referralCode = require("../../utils/referralCode").codeForUser(this._id);
  if (this.referredBy && String(this.referredBy) === String(this._id)) {
    this.invalidate("referredBy", "A user cannot refer themselves");
  }
});

// Referrer attribution is immutable once linked and cannot be reassigned.
userSchema.pre("save", async function () {
  if (this.isNew || !this.isModified("referredBy")) return;
  const existing = await this.constructor.findById(this._id).select("referredBy").lean();
  if (existing?.referredBy && String(existing.referredBy) !== String(this.referredBy)) {
    throw new Error("A user's referrer is immutable once linked and cannot be reassigned");
  }
});

// Indexes for better query performance
userSchema.index({ authProvider: 1 });

// Virtual for full name
userSchema.virtual("fullName").get(function () {
  return `${this.firstName} ${this.surname}`.trim();
});

// Virtual populates for events and venues
userSchema.virtual("createdEvents", {
  ref: "Event",
  localField: "_id",
  foreignField: "createdBy",
});

userSchema.virtual("coOrganisedEvents", {
  ref: "Event",
  localField: "_id",
  foreignField: "coOrganisers",
});

userSchema.virtual("staffedEvents", {
  ref: "Event",
  localField: "_id",
  foreignField: "staff",
});

userSchema.virtual("createdEventCenters", {
  ref: "EventCenter",
  localField: "_id",
  foreignField: "createdBy",
});

userSchema.virtual("coOrganisedEventCenters", {
  ref: "EventCenter",
  localField: "_id",
  foreignField: "coOrganisers",
});

userSchema.virtual("staffedEventCenters", {
  ref: "EventCenter",
  localField: "_id",
  foreignField: "staff",
});

userSchema.index({ roles: 1, "merchantProfile.status": 1 });
module.exports = mongoose.model("User", userSchema);
