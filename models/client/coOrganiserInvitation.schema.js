const mongoose = require("mongoose");

const coOrganiserInvitationSchema = new mongoose.Schema(
  {
    host: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    coOrganiserEmail: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
    },
    coOrganiser: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    listings: [
      {
        listingId: {
          type: mongoose.Schema.Types.ObjectId,
          required: true,
          refPath: "listings.listingType",
        },
        listingType: {
          type: String,
          required: true,
          enum: ["Event", "EventCenter"],
        },
      },
    ],
    permissions: [
      {
        type: String,
        enum: [
          "ALL_ACCESS",
          "MANAGE_LISTING",
          "MANAGE_CALENDAR",
          "MANAGE_BOOKINGS",
          "MANAGE_TICKETS",
          "VIEW_FINANCES",
          "VIEW_CALENDAR",
          "CUSTOMER_CARE",
          "MANAGE_STAFF",
          "SCAN_TICKET",
        ],
      },
    ],
    status: {
      type: String,
      enum: ["PENDING", "ACCEPTED", "DECLINED", "REVOKED", "REMOVED", "LEFT", "CANCELLED", "EXPIRED"],
      default: "PENDING",
    },
    acceptedAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
    revokedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    leftAt: { type: Date, default: null },
    revocationReason: { type: String, maxlength: 500, default: "" },
    permissionHistory: [
      {
        _id: false,
        action: {
          type: String,
          enum: [
            "INVITED",
            "REINVITED",
            "ACCEPTED",
            "DECLINED",
            "PERMISSIONS_UPDATED",
            "LISTING_REMOVED",
            "LEFT",
            "REVOKED",
            "CANCELLED",
          ],
        },
        permissions: [{ type: String }],
        listings: [
          {
            _id: false,
            listingId: { type: mongoose.Schema.Types.ObjectId },
            listingType: { type: String },
          },
        ],
        actor: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
        actorRole: { type: String, default: "" },
        actorSnapshot: { name: String, email: String },
        reason: { type: String, default: "" },
        at: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true }
);

module.exports = mongoose.model("CoOrganiserInvitation", coOrganiserInvitationSchema);
