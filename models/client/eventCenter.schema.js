const mongoose = require("mongoose");

/* ===================== ENUMS ===================== */

const VENUE_TYPES = [
  "CONVENTION_CENTER",
  "CONFERENCE_HALL",
  "BANQUET_HALL",
  "HOTEL_VENUE",
  "THEATER_AUDITORIUM",
  "STADIUM_ARENA",
  "OUTDOOR_VENUE",
  "COMMUNITY_CENTER",
  "ART_GALLERY_MUSEUM",
  "CLUB_LOUNGE",
  "RELIGIOUS_VENUE",
  "MULTIPURPOSE_SPACE",
];
/* ===================== SAFETY OPTIONS ===================== */

const SAFETY_OPTIONS = [
  "FIRE_EXTINGUISHER",
  "EMERGENCY_EXIT",
  "CCTV",
  "FIRST_AID_KIT",
  "SMOKE_DETECTOR",
  "AED",
  "SECURITY_STATION",
  "EMERGENCY_LIGHTING",
];
const SAFETY_CONSIDERATIONS = [
  "FIRE_SAFETY_COMPLIANCE",
  "EMERGENCY_PLAN",
  "CROWD_MANAGEMENT",
  "MEDICAL_SUPPORT",
  "STRUCTURAL_INTEGRITY",
  "ACCESSIBILITY_SAFETY",
  "INCIDENT_REPORTING",
];
const AMENITIES = [
  "FOOD_STALLS",
  "BAR_DRINKS",
  "PARKING",
  "RESTROOMS",
  "FIRST_AID",
  "VIP_AREA",
  "SEATING",
  "MERCHANDISE",
  "WIFI",
  "ACCESSIBILITY",
  "PHOTOBOOTH",
  "CHARGING_STATIONS",
];

const SUPPORTED_EVENTS = Object.keys(
  require("./event.schema").eventLabels || {},
); // or hardcode same list

const VENUE_RULES = [
  "NO_SMOKING",
  "NO_ALCOHOL",
  "NO_LOUD_MUSIC",
  "NO_OUTSIDE_FOOD",
  "NO_PETS",
  "CHILD_FRIENDLY",
  "SECURITY_REQUIRED",
  "TIME_RESTRICTION",
  "CATERING_IN_HOUSE",
  "CATERING_OUTSIDE_ALLOWED",
  "NO_GLITTER_CONFETTI",
  "ALCOHOL_LICENSE_REQUIRED",
];

/* ===================== SCHEMA ===================== */

const eventCenterSchema = new mongoose.Schema(
  {
    /* ===== BASIC ===== */

    bookingVersion: { type: Number, default: 0 },
    archivedAt: { type: Date, default: null },
    archivedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    archiveReasons: { type: [String], default: [] },
    venueType: {
      type: String,
      enum: VENUE_TYPES,
    },
    yearEstablished: {
      type: Number,
      min: 1800,
    },

    totalArea: {
      value: Number,
      unit: {
        type: String,
        enum: ["SQ_METERS", "SQ_FEET", "ACRES", "HECTARES"],
      },
    },

    hallType: {
      type: String,
    },

    venueSetting: {
      type: String,
    },

    venueName: {
      type: String,
      trim: true,
      maxlength: 100,
    },

    shortDescription: {
      type: String,
      trim: true,
      maxlength: 250,
    },
    description: {
      type: String,
      trim: true,
      maxlength: 1000,
    },
    guestAccessDescription: {
      type: String,
      trim: true,
    },
    interactionDescription: {
      type: String,
      trim: true,
    },
    neighborhoodDescription: {
      type: String,
      trim: true,
    },
    transitDescription: {
      type: String,
      trim: true,
    },
    otherDetailsDescription: {
      type: String,
      trim: true,
    },
    oneLiner: {
      type: String,
      trim: true,
      maxlength: 250,
    },
    theSpace: {
      type: String,
      trim: true,
      maxlength: 1000,
    },
    yourProperty: {
      type: String,
      trim: true,
      maxlength: 1000,
    },
    guestAccess: {
      type: String,
      trim: true,
    },
    interaction: {
      type: String,
      trim: true,
    },
    neighborhood: {
      type: String,
      trim: true,
    },
    transit: {
      type: String,
      trim: true,
    },
    otherDetails: {
      type: String,
      trim: true,
    },
    /* ===== LOCATION ===== */

    location: {
      countryCode: { type: String, uppercase: true, trim: true, enum: ["", ...Object.keys(require("../../data/address/countries.json").countries)] },
      building: { type: String, trim: true, maxlength: 200 },
      locality: { type: String, trim: true, maxlength: 200 },
      district: { type: String, trim: true, maxlength: 200 },
      addressString: String,
      street: String,
      flat: String,
      city: String,
      area: String,
      postcode: String,
      country: String,

      coordinates: {
        latitude: { type: Number, min: -90, max: 90, validate: value => value == null || Number.isFinite(value) },
        longitude: { type: Number, min: -180, max: 180, validate: value => value == null || Number.isFinite(value) },
      },

    },

    timeZone: { type: String, trim: true, maxlength: 80 },

    /* ===== SUPPORTED EVENTS ===== */

    supportedEvents: [
      {
        type: String,
        enum: SUPPORTED_EVENTS,
      },
    ],

    /* ===== MEDIA ===== */

    images: [
      {
        publicId: {
          type: String,
          required: true,
        },
        url: {
          type: String,
          required: true,
        },
        position: {
          type: Number,
          required: true,
          min: 0,
        },
      },
    ],

    /* ===== AMENITIES ===== */

    amenities: [
      {
        type: String,
        enum: AMENITIES,
      },
    ],

    /* ===== NEW AVAILABILITY SECTION ===== */
    availability: {
      minDuration: { type: Number, default: 1 },
      maxDuration: { type: Number, default: 365 },
      bookingWindow: { type: Number, enum: [3, 6, 9, 12, 18, 24, 36], default: 12 },
      unavailableDates: [
        {
          date: { type: Date, required: true },
          type: {
            type: String,
            enum: ["BLOCKED", "MANUAL", "BOOKED"],
            default: "BLOCKED",
          },
          bookingId: { type: String },
          bookingUnit: { type: String, enum: ["hour", "day"] },
          currency: String,
          pendingCheckout: Boolean,
          holdId: String, // Read-only legacy marker: retired holds are ignored.
          clientName: {
            type: String,
            validate: {
              validator: function (v) {
                return this.type !== "MANUAL" || (v && v.trim().length > 0);
              },
              message: "clientName is required for manual bookings",
            },
          },
          clientPhone: String,
          clientEmail: String,
          totalPrice: {
            type: Number,
            validate: {
              validator: function (v) {
                return this.type !== "MANUAL" || (v != null && v > 0);
              },
              message:
                "totalPrice must be a positive number for manual bookings",
            },
          },
          depositAmount: Number,
          paymentStatus: {
            type: String,
            enum: ["pending", "partially_paid", "paid"],
            default: "pending",
          },
        },
      ],
      unavailableSlots: [
        {
          date: { type: Date, required: true },
          startTime: { type: String, required: true },
          endTime: { type: String, required: true },
          type: {
            type: String,
            enum: ["BLOCKED", "MANUAL", "BOOKED"],
            default: "BLOCKED",
          },
          bookingId: { type: String },
          bookingUnit: { type: String, enum: ["hour", "day"] },
          currency: String,
          pendingCheckout: Boolean,
          holdId: String, // Read-only legacy marker: retired holds are ignored.
          clientName: {
            type: String,
            validate: {
              validator: function (v) {
                return this.type !== "MANUAL" || (v && v.trim().length > 0);
              },
              message: "clientName is required for manual bookings",
            },
          },
          clientPhone: String,
          clientEmail: String,
          totalPrice: {
            type: Number,
            validate: {
              validator: function (v) {
                return this.type !== "MANUAL" || (v != null && v > 0);
              },
              message:
                "totalPrice must be a positive number for manual bookings",
            },
          },
          depositAmount: Number,
          paymentStatus: {
            type: String,
            enum: ["pending", "partially_paid", "paid"],
            default: "pending",
          },
        },
      ],
      customPrices: [
        {
          date: { type: Date, required: true },
          amount: { type: Number, required: true },
        },
      ],
      advanceNotice: {
        days: { type: Number, min: 0, max: 365, validate: Number.isInteger, default: 0 },
        sameDayCutoffTime: { type: String },
      },
      preparationTime: { type: Number, enum: [0, 1, 2, 3], default: 0 },
      operationalHours: {
        open: { type: String },
        close: { type: String },
      },
    },

    /* ===== CAPACITY ===== */

    capacity: {
      max: {
        type: Number,
        min: 1,
        validate: { validator: (value) => value === undefined || Number.isInteger(value),
          message: "Capacity must be a positive whole number" },
      },
    },

    /* ===== BOOKING ===== */

    cancellationPolicy: { type: require("./venueCancellationPolicy.schema"), default: () => ({}) },
    bookingSettings: {
      type: String,
      enum: ["REVIEW", "INSTANT"],
      default: "INSTANT",
    },

    basePrice: {
      amount: {
        type: Number,
        min: 0,
        validate: { validator: (value) => value === undefined || Number.isFinite(value),
          message: "Price must be finite" },
      },
      currency: {
        type: String,
        default: "NGN",
      },
      unit: {
        type: String,
        enum: ["hour", "day", "event"],
      },
      feeMode: {
        type: String,
        enum: ["addon", "deduct"],
      },
      minDuration: {
        type: Number,
        min: 0,
      },
    },

    weekendPrice: {
      amount: {
        type: Number,
        min: 0,
        validate: { validator: (value) => value === undefined || Number.isFinite(value),
          message: "Price must be finite" },
      },
      currency: {
        type: String,
        default: "NGN",
      },
      unit: {
        type: String,
        enum: ["hour", "day", "event"],
      },
      feeMode: {
        type: String,
        enum: ["addon", "deduct"],
      },
      minDuration: {
        type: Number,
        min: 0,
      },
    },

    priceHistory: [
      {
        effectiveUntil: { type: Date, required: true },
        basePrice: { type: Number, min: 0 },
        weekendPrice: { type: Number, min: 0 },
        currency: { type: String },
        updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      },
    ],

    /* ===== RULES ===== */

    venueRules: [
      {
        type: String,
        enum: VENUE_RULES,
      },
    ],

    customVenueRules: [
      {
        title: {
          type: String,
          required: true,
        },
        description: String,
      },
    ],

    /* ===== SAFETY ===== */

    safety: [
      {
        type: String,
        enum: SAFETY_OPTIONS,
      },
    ],
    safetyConsiderations: [
      {
        type: String,
        enum: SAFETY_CONSIDERATIONS,
      },
    ],
    /* ===== ARRIVAL GUIDE ===== */

    checkIn: {
      isFlexible: { type: Boolean },
      start: { type: String },
      end: { type: String },
    },
    checkOut: {
      time: { type: String },
    },

    loadingDockDetails: {
      type: String,
      trim: true,
    },
    handoverDetails: {
      type: String,
      trim: true,
    },
    entry: {
      requireProfilePhoto: { type: Boolean, default: false },
    },

    /* ===== META ===== */

    status: {
      type: String,
      enum: ["IN_PROGRESS", "ACTION_REQUIRED", "LISTED", "UNLISTED"],
      default: "IN_PROGRESS",
    },

    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    coOrganisers: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
      },
    ],
    staff: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
      },
    ],
    /* ===== PERFORMANCE & ANALYTICS ===== */
    performance: {
      views: { type: Number, default: 0 },
      clicks: { type: Number, default: 0 },
      wishlists: { type: Number, default: 0 },
      reach: { type: Number, default: 0 },
      engagement: { type: Number, default: 0 },
      messages: { type: Number, default: 0 },
      pendingInquiries: { type: Number, default: 0 },
      responseRate: { type: Number, default: 0 },
      shares: { type: Number, default: 0 },
      bookings: { type: Number, default: 0 },
      revenue: { type: Number, default: 0 },
    },
  },
  { timestamps: true },
);

eventCenterSchema.pre("validate", function () {
  if (this.archivedAt && this.status !== "UNLISTED") this.invalidate("status", "Archived venues cannot be republished.");
});
eventCenterSchema.pre(["findOneAndUpdate", "updateOne", "updateMany"], function () {
  const change = this.getUpdate() || {};
  const status = change.status || change.$set?.status;
  if (status && status !== "UNLISTED") this.where({ archivedAt: null });
});
/* ===================== EXPORT ===================== */

eventCenterSchema.add({ managementLocation: { type: mongoose.Schema.Types.ObjectId, ref: "GeographicLocation", default: null, index: true } });
eventCenterSchema.index({ managementLocation: 1, createdAt: -1 });
eventCenterSchema.plugin(require("./geographicAssignment"));
eventCenterSchema.plugin(require("./listingModeration"));
eventCenterSchema.plugin(require("./munasabaVerification.plugin"));
eventCenterSchema.plugin(require("../plugins/legalHoldGuard"), { label: "Event Center" });

module.exports = mongoose.model("EventCenter", eventCenterSchema);
