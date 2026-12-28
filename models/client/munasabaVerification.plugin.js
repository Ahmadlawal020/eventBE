const mongoose = require("mongoose");

const VERIFICATION_STATUSES = [
  "NONE",
  "REQUESTED",
  "MEETING_SCHEDULED",
  "UNDER_REVIEW",
  "VERIFIED",
  "REJECTED",
  "REVOKED",
];

const MEETING_MODES = ["IN_PERSON", "VIDEO", "SITE_VISIT"];

module.exports = function munasabaVerificationPlugin(schema) {
  schema.add({
    munasabaVerification: {
      status: {
        type: String,
        enum: VERIFICATION_STATUSES,
        default: "NONE",
      },
      requestedAt: { type: Date, default: null },
      requestedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: null,
      },
      requestNotes: {
        type: String,
        trim: true,
        maxlength: 1000,
        select: false,
      },
      meeting: {
        type: new mongoose.Schema(
          {
            scheduledAt: { type: Date, default: null },
            completedAt: { type: Date, default: null },
            mode: { type: String, enum: MEETING_MODES, default: undefined },
            location: { type: String, trim: true, maxlength: 300 },
            conductedBy: {
              type: mongoose.Schema.Types.ObjectId,
              ref: "Staff",
              default: null,
            },
            summary: { type: String, trim: true, maxlength: 2000 },
          },
          { _id: false },
        ),
        default: undefined,
        select: false,
      },
      dossier: {
        type: new mongoose.Schema(
          {
            businessName: { type: String, trim: true, maxlength: 200 },
            businessRegistrationNumber: {
              type: String,
              trim: true,
              maxlength: 120,
            },
            eventPermitRef: { type: String, trim: true, maxlength: 120 },
            venueOwnershipProof: { type: String, trim: true, maxlength: 500 },
            emergencyContact: { type: String, trim: true, maxlength: 200 },
            additionalNotes: { type: String, trim: true, maxlength: 3000 },
            attachments: [
              {
                _id: false,
                attachmentId: { type: String, trim: true },
                label: { type: String, trim: true, maxlength: 120 },
                url: { type: String, trim: true },
                publicId: { type: String, trim: true },
                format: { type: String, trim: true },
                resourceType: {
                  type: String,
                  enum: ["image", "raw"],
                  default: "image",
                },
                mimeType: { type: String, trim: true },
                bytes: { type: Number },
                uploadedAt: { type: Date, default: Date.now },
                uploadedBy: {
                  type: mongoose.Schema.Types.ObjectId,
                  default: null,
                },
                uploadedByModel: {
                  type: String,
                  enum: ["User", "Staff"],
                  default: "Staff",
                },
              },
            ],
          },
          { _id: false },
        ),
        default: undefined,
        select: false,
      },
      verifiedAt: { type: Date, default: null },
      verifiedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Staff",
        default: null,
      },
      verifiedOccurrence: { type: Number, default: null },
      rejectedAt: { type: Date, default: null },
      rejectedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Staff",
        default: null,
      },
      rejectionReason: { type: String, trim: true, maxlength: 1000 },
      revokedAt: { type: Date, default: null },
      revokedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Staff",
        default: null,
      },
      revocationReason: { type: String, trim: true, maxlength: 1000 },
      history: [
        {
          _id: false,
          action: { type: String, required: true, trim: true },
          previousStatus: { type: String, trim: true },
          nextStatus: { type: String, trim: true },
          reason: { type: String, trim: true, maxlength: 1000 },
          actor: { type: mongoose.Schema.Types.ObjectId, default: null },
          actorModel: { type: String, enum: ["User", "Staff"], default: "Staff" },
          createdAt: { type: Date, default: Date.now },
        },
      ],
    },
  });

  schema.path("munasabaVerification.history").select(false);
  schema.index({ "munasabaVerification.status": 1, status: 1, createdAt: -1 });
};

module.exports.VERIFICATION_STATUSES = VERIFICATION_STATUSES;
module.exports.MEETING_MODES = MEETING_MODES;
