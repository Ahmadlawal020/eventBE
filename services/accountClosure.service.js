const QRCode = require("qrcode");
const { sendEmail } = require("./email.service");
const cloudinary = require("../utils/cloudinary");

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function upcomingScheduleFilter(now) {
  return {
    $or: [
      { "validSchedule.to": { $gte: now } },
      { "validSchedule.to": null },
      { "validSchedule.to": { $exists: false } },
    ],
  };
}

function formatDateRange(from, to) {
  const fmt = (val) => {
    if (!val) return "";
    const d = new Date(val);
    if (Number.isNaN(d.getTime())) return "";
    return d.toUTCString().replace(/:\d{2} GMT$/, " UTC");
  };
  const start = fmt(from);
  const end = fmt(to);
  if (start && end) return `${start} – ${end}`;
  return start || end || "See ticket details";
}

function safeCount(promise) {
  return Promise.resolve(promise).then((val) => (typeof val === "number" ? val : 0));
}

async function evaluateUserAccountClosure(user) {
  const mongoose = require("mongoose");
  const Event = require("../models/client/event.schema");
  const EventCenter = require("../models/client/eventCenter.schema");
  const EventBooking = require("../models/client/eventBooking.schema");
  const UserEventTicket = require("../models/client/userEventTicket.schema");
  const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
  const EventRefund = require("../models/client/eventRefund.schema");
  const EventCenterRefund = require("../models/client/eventCenterRefund.schema");
  const VenuePayout = require("../models/client/venuePayout.schema");
  const EventPayout = require("../models/client/eventPayout.schema");
  const TicketTransferRequest = require("../models/client/ticketTransferRequest.schema");
  const ReferralEarning = require("../models/client/referralEarning.schema");
  const ReferralPayout = require("../models/client/referralPayout.schema");

  const now = new Date();
  const blockers = [];
  const warnings = [];
  const summary = {
    upcomingEventTickets: 0,
    upcomingVenueBookings: 0,
    emailableUpcomingTickets: 0,
    openBuyerRefunds: 0,
    pendingTransfers: 0,
    unpaidReferralBalance: 0,
    openReferralPayoutRequests: 0,
  };

  try {
    const [
      activeEventListings,
      activeVenueListings,
      organiserEventsRaw,
      activeOrganiserVenueBookings,
      openOrganiserEventRefunds,
      openOrganiserVenueRefunds,
      pendingVenuePayouts,
      pendingEventPayouts,
      upcomingEventTickets,
      upcomingVenueBookings,
      emailableVenueBookings,
      openBuyerEventRefunds,
      openBuyerVenueRefunds,
      pendingTransfers,
    ] = await Promise.all([
      safeCount(
        Event.countDocuments({
          createdBy: user._id,
          status: { $in: ["LISTED", "ACTION_REQUIRED", "AWAITING_REVIEW"] },
        }),
      ),
      safeCount(
        EventCenter.countDocuments({
          createdBy: user._id,
          status: { $in: ["LISTED", "ACTION_REQUIRED", "AWAITING_REVIEW"] },
        }),
      ),
      typeof Event.find === "function"
        ? Event.find({ createdBy: user._id }).distinct("_id")
        : Promise.resolve([]),
      safeCount(
        EventCenterBooking.countDocuments({
          organiser: user._id,
          status: { $in: ["PENDING_PAYMENT", "PENDING_REVIEW", "CONFIRMED", "ACTIVE"] },
        }),
      ),
      safeCount(
        EventRefund.countDocuments({
          organiser: user._id,
          status: { $nin: ["CONFIRMED_BY_BUYER", "CANCELLED"] },
        }),
      ),
      safeCount(
        EventCenterRefund.countDocuments({
          organiser: user._id,
          status: { $nin: ["CONFIRMED_BY_BUYER", "CANCELLED"] },
        }),
      ),
      safeCount(
        VenuePayout.countDocuments({
          organiser: user._id,
          status: { $nin: ["COMPLETED", "CANCELLED"] },
        }),
      ),
      safeCount(
        EventPayout.countDocuments({
          organiser: user._id,
          status: { $nin: ["SUCCESS", "CANCELLED"] },
        }),
      ),
      // Buyer-side warnings (do NOT block regular clients)
      safeCount(
        UserEventTicket.countDocuments({
          owner: user._id,
          status: "UNREDEEMED",
          ...upcomingScheduleFilter(now),
        }),
      ),
      safeCount(
        EventCenterBooking.countDocuments({
          $or: [
            { buyer: user._id, saleChannel: { $ne: "MERCHANT" } },
            { recipientUser: user._id },
          ],
          status: { $in: ["PENDING_REVIEW", "CONFIRMED", "ACTIVE"] },
        }),
      ),
      safeCount(
        EventCenterBooking.countDocuments({
          $or: [
            { buyer: user._id, saleChannel: { $ne: "MERCHANT" } },
            { recipientUser: user._id },
          ],
          status: { $in: ["CONFIRMED", "ACTIVE"] },
        }),
      ),
      safeCount(
        EventRefund.countDocuments({
          buyer: user._id,
          status: { $nin: ["CONFIRMED_BY_BUYER", "CANCELLED"] },
        }),
      ),
      safeCount(
        EventCenterRefund.countDocuments({
          buyer: user._id,
          status: { $nin: ["CONFIRMED_BY_BUYER", "CANCELLED"] },
        }),
      ),
      safeCount(
        TicketTransferRequest.countDocuments({
          $or: [{ sender: user._id }, { recipient: user._id }],
          status: "PENDING",
        }),
      ),
    ]);

    const organiserEventIds = Array.isArray(organiserEventsRaw) ? organiserEventsRaw : [];
    let soldBuyerTicketsOnOrganiserEvents = 0;
    let pendingCheckoutsOnOrganiserEvents = 0;

    if (organiserEventIds.length > 0) {
      [soldBuyerTicketsOnOrganiserEvents, pendingCheckoutsOnOrganiserEvents] =
        await Promise.all([
          safeCount(
            UserEventTicket.countDocuments({
              eventId: { $in: organiserEventIds },
              owner: { $ne: user._id },
              status: "UNREDEEMED",
              ...upcomingScheduleFilter(now),
            }),
          ),
          safeCount(
            EventBooking.countDocuments({
              eventId: { $in: organiserEventIds },
              $or: [
                {
                  paymentStatus: "PENDING",
                  createdAt: { $gte: new Date(now.getTime() - 24 * 3600000) },
                },
                { paymentResolutionRequired: true },
              ],
            }),
          ),
        ]);
    }

    // Organiser anti-fraud blockers
    if (activeEventListings > 0 || activeVenueListings > 0) {
      blockers.push("Active, pending review, or action-required listings");
    }
    if (soldBuyerTicketsOnOrganiserEvents > 0 || pendingCheckoutsOnOrganiserEvents > 0) {
      blockers.push("Upcoming buyer tickets or pending checkouts on your events");
    }
    if (activeOrganiserVenueBookings > 0) {
      blockers.push("Upcoming or active bookings on your venues");
    }
    if (openOrganiserEventRefunds > 0 || openOrganiserVenueRefunds > 0) {
      blockers.push("Open refunds owed to buyers (including manual refunds)");
    }
    if (pendingVenuePayouts > 0 || pendingEventPayouts > 0) {
      blockers.push("Unsettled organiser payouts");
    }

    // Regular client buyer-side warnings (never block deletion)
    summary.upcomingEventTickets = upcomingEventTickets;
    summary.upcomingVenueBookings = upcomingVenueBookings;
    summary.emailableUpcomingTickets = upcomingEventTickets + emailableVenueBookings;
    summary.openBuyerRefunds = openBuyerEventRefunds + openBuyerVenueRefunds;
    summary.pendingTransfers = pendingTransfers;

    if (summary.upcomingEventTickets > 0) {
      const n = summary.upcomingEventTickets;
      warnings.push(
        `You have ${n} upcoming event ticket${n === 1 ? "" : "s"} — you will lose in-app access after deletion.`,
      );
    }
    if (summary.upcomingVenueBookings > 0) {
      const n = summary.upcomingVenueBookings;
      warnings.push(
        `You have ${n} upcoming venue booking${n === 1 ? "" : "s"} — you will lose in-app access after deletion.`,
      );
    }
    if (summary.openBuyerRefunds > 0) {
      const n = summary.openBuyerRefunds;
      warnings.push(
        `You have ${n} pending refund${n === 1 ? "" : "s"} — you won't be able to track or confirm ${n === 1 ? "it" : "them"} in the app.`,
      );
    }
    if (summary.pendingTransfers > 0) {
      const n = summary.pendingTransfers;
      warnings.push(
        `You have ${n} pending ticket transfer${n === 1 ? "" : "s"} which will be cancelled.`,
      );
    }

    if (mongoose.Types.ObjectId.isValid(user._id)) {
      const refObjId = new mongoose.Types.ObjectId(user._id);
      const [refEarnAgg, refPayoutAgg] = await Promise.all([
        ReferralEarning.aggregate([
          { $match: { referrer: refObjId, status: "COMPLETED" } },
          { $group: { _id: null, total: { $sum: "$commissionAmount" } } },
        ]),
        ReferralPayout.aggregate([
          { $match: { referrer: refObjId } },
          {
            $group: {
              _id: null,
              paid: { $sum: { $cond: [{ $eq: ["$status", "PAID"] }, "$amount", 0] } },
              openCount: { $sum: { $cond: [{ $eq: ["$status", "REQUESTED"] }, 1, 0] } },
            },
          },
        ]),
      ]);
      const totalRefEarned = Math.round((refEarnAgg[0]?.total || 0) * 100) / 100;
      const totalRefPaid = Math.round((refPayoutAgg[0]?.paid || 0) * 100) / 100;
      summary.unpaidReferralBalance = Math.max(
        0,
        Math.round((totalRefEarned - totalRefPaid) * 100) / 100,
      );
      summary.openReferralPayoutRequests = refPayoutAgg[0]?.openCount || 0;

      if (summary.openReferralPayoutRequests > 0) {
        const n = summary.openReferralPayoutRequests;
        warnings.push(
          `You have ${n} pending referral payout request${n === 1 ? "" : "s"} awaiting finance settlement.`,
        );
      }
      if (summary.unpaidReferralBalance > 0) {
        warnings.push(
          `You have ₦${summary.unpaidReferralBalance.toLocaleString()} in unpaid referral earnings — withdraw before deleting, or you will lose in-app access to request payout.`,
        );
      }
    }
  } catch {
    blockers.push("Active obligations require support review before closure");
  }

  return {
    canDelete: blockers.length === 0,
    blockers,
    warnings,
    summary,
  };
}

async function evaluateMerchantAccountClosure(user) {
  const base = await evaluateUserAccountClosure(user);
  const EventBooking = require("../models/client/eventBooking.schema");
  const EventCenterBooking = require("../models/client/eventCenterBooking.schema");

  const blockers = [...base.blockers];
  const now = new Date();

  try {
    const [pendingEventSales, pendingVenueSales] = await Promise.all([
      safeCount(
        EventBooking.countDocuments({
          issuedBy: user._id,
          $or: [
            {
              paymentStatus: "PENDING",
              createdAt: { $gte: new Date(now.getTime() - 24 * 3600000) },
            },
            { paymentResolutionRequired: true },
          ],
        }),
      ),
      safeCount(
        EventCenterBooking.countDocuments({
          issuedBy: user._id,
          status: { $in: ["PENDING_PAYMENT", "PENDING_REVIEW"] },
        }),
      ),
    ]);

    if (pendingEventSales > 0 || pendingVenueSales > 0) {
      blockers.push("Pending or unresolved merchant ticket sales");
    }
  } catch {
    if (!blockers.includes("Active obligations require support review before closure")) {
      blockers.push("Active obligations require support review before closure");
    }
  }

  return {
    ...base,
    canDelete: blockers.length === 0,
    blockers,
  };
}

async function buildQrSvg(payload) {
  if (!payload) return "";
  try {
    return await QRCode.toString(String(payload), {
      type: "svg",
      margin: 1,
      width: 160,
    });
  } catch {
    return "";
  }
}

async function emailUpcomingTicketsBeforeClosure(user) {
  const recipientEmail = typeof user?.email === "string" ? user.email.trim() : "";
  if (!recipientEmail || recipientEmail.endsWith("@closed.munasaba.local")) {
    return { sent: false, count: 0 };
  }

  const UserEventTicket = require("../models/client/userEventTicket.schema");
  const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
  const now = new Date();

  const [eventTickets, venueBookings] = await Promise.all([
    UserEventTicket.find({
      owner: user._id,
      status: "UNREDEEMED",
      ...upcomingScheduleFilter(now),
    })
      .populate("eventId", "title location")
      .lean(),
    EventCenterBooking.find({
      $or: [
        { buyer: user._id, saleChannel: { $ne: "MERCHANT" } },
        { recipientUser: user._id },
      ],
      status: { $in: ["CONFIRMED", "ACTIVE"] },
    })
      .select("ticketNumber qrPayload venueSnapshot selectedDates eventCenter")
      .lean(),
  ]);

  const totalCount = eventTickets.length + venueBookings.length;
  if (totalCount === 0) {
    return { sent: false, count: 0 };
  }

  const cards = [];

  for (const ticket of eventTickets) {
    const title = ticket.eventId?.title || "Event Ticket";
    const loc =
      ticket.eventId?.location?.addressString ||
      ticket.eventId?.location?.city ||
      "";
    const schedule = formatDateRange(
      ticket.validSchedule?.from,
      ticket.validSchedule?.to,
    );
    const svg = await buildQrSvg(ticket.qrPayload || ticket.ticketNumber);
    cards.push(`
      <div style="border:1px solid #E5E7EB;border-radius:12px;padding:16px;margin-bottom:16px;background:#FFFFFF;">
        <h3 style="margin:0 0 6px;font-size:16px;color:#222222;">${escapeHtml(title)}</h3>
        <p style="margin:0 0 4px;font-size:13px;color:#595959;">Type: <strong>${escapeHtml(ticket.ticketName || "Ticket")}</strong></p>
        <p style="margin:0 0 4px;font-size:13px;color:#595959;">Ticket #: <strong>${escapeHtml(ticket.ticketNumber)}</strong></p>
        <p style="margin:0 0 4px;font-size:13px;color:#595959;">When: ${escapeHtml(schedule)}</p>
        ${loc ? `<p style="margin:0 0 8px;font-size:13px;color:#595959;">Where: ${escapeHtml(loc)}</p>` : ""}
        ${svg ? `<div style="margin-top:8px;">${svg}</div>` : ""}
      </div>
    `);
  }

  for (const booking of venueBookings) {
    const title = booking.venueSnapshot?.venueName || "Venue Booking";
    const loc =
      booking.venueSnapshot?.location?.addressString ||
      booking.venueSnapshot?.location?.city ||
      "";
    const svg = await buildQrSvg(booking.qrPayload || booking.ticketNumber);
    cards.push(`
      <div style="border:1px solid #E5E7EB;border-radius:12px;padding:16px;margin-bottom:16px;background:#FFFFFF;">
        <h3 style="margin:0 0 6px;font-size:16px;color:#222222;">${escapeHtml(title)}</h3>
        <p style="margin:0 0 4px;font-size:13px;color:#595959;">Booking #: <strong>${escapeHtml(booking.ticketNumber || "—")}</strong></p>
        ${loc ? `<p style="margin:0 0 8px;font-size:13px;color:#595959;">Where: ${escapeHtml(loc)}</p>` : ""}
        ${svg ? `<div style="margin-top:8px;">${svg}</div>` : ""}
      </div>
    `);
  }

  const html = `
    <div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;background:#F7F7F7;color:#222222;">
      <h2 style="margin:0 0 8px;">Your Munasaba Tickets</h2>
      <p style="margin:0 0 20px;font-size:14px;color:#595959;">
        As requested before closing your account, here is a copy of your upcoming tickets and bookings. Keep this email safe for entry.
      </p>
      ${cards.join("")}
      <p style="margin:16px 0 0;font-size:12px;color:#717171;">
        Your Munasaba account has been closed. You will no longer be able to view or transfer these tickets inside the app.
      </p>
    </div>
  `;

  const res = await sendEmail({
    to: recipientEmail,
    subject: "Your Munasaba Tickets Copy",
    html,
    idempotencyKey: `closure-tickets-${user._id}`,
  });

  return { sent: Boolean(res), count: totalCount };
}

async function softCloseUserDocument(user, { isMerchant = false } = {}) {
  const Event = require("../models/client/event.schema");
  const EventCenter = require("../models/client/eventCenter.schema");
  const IdentityVerification = require("../models/client/identityVerification.schema");
  const TicketTransferRequest = require("../models/client/ticketTransferRequest.schema");
  const User = require("../models/client/user.schema");

  const now = new Date();
  const oldPublicId = user.profilePicture?.publicId || null;

  user.isActive = false;
  user.closedAt = now;
  user.firstName = "Deleted";
  user.surname = "User";
  user.preferredFirstName = "";
  user.email = `deleted+${user._id}@closed.munasaba.local`;
  user.phoneNumber = "";
  user.isEmailVerified = false;
  user.emailVerifiedAt = null;
  user.isPhoneVerified = false;
  user.phoneVerifiedAt = null;
  user.isIdentityVerified = false;
  user.googleId = undefined;
  user.appleId = undefined;
  user.password = undefined;
  user.refreshToken = "";
  user.merchantRefreshToken = "";
  user.pushTokens = [];
  user.residentialAddress = {};
  user.emergencyContact = {};
  user.bankDetails = {};
  user.vendorAccountCode = null;
  user.paystackSubaccountCode = null;
  user.profilePicture = { url: null, publicId: null };
  user.wishlistEvents = [];
  user.wishlistEventCenters = [];
  user.sessionVersion = (user.sessionVersion || 0) + 1;

  if (isMerchant && user.merchantProfile) {
    user.merchantProfile.status = "SUSPENDED";
  }

  await user.save();

  await Promise.allSettled([
    Event.deleteMany({ createdBy: user._id, status: "IN_PROGRESS" }),
    EventCenter.updateMany(
      { createdBy: user._id, status: { $in: ["IN_PROGRESS", "UNLISTED"] } },
      { $set: { status: "ARCHIVED" } },
    ),
    IdentityVerification.updateMany(
      { userId: user._id, status: "pending" },
      { $set: { status: "cancelled", supersededAt: now } },
    ),
    TicketTransferRequest.updateMany(
      { $or: [{ sender: user._id }, { recipient: user._id }], status: "PENDING" },
      { $set: { status: "CANCELLED", respondedAt: now } },
    ),
  ]);

  if (oldPublicId) {
    try {
      const stillReferenced = await User.exists({
        "profilePicture.publicId": oldPublicId,
      });
      if (!stillReferenced) await cloudinary.uploader.destroy(oldPublicId);
    } catch (err) {
      console.error("[CLOSURE CLOUDINARY DELETE ERROR]", err?.message || err);
    }
  }
}

module.exports = {
  evaluateUserAccountClosure,
  evaluateMerchantAccountClosure,
  emailUpcomingTicketsBeforeClosure,
  softCloseUserDocument,
};
