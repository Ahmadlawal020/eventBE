const mongoose = require("mongoose");
const User = require("../models/client/user.schema");
const EventCenter = require("../models/client/eventCenter.schema");
const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
const EventCenterRefund = require("../models/client/eventCenterRefund.schema");
const CoOrganiserInvitation = require("../models/client/coOrganiserInvitation.schema");
const EventBooking = require("../models/client/eventBooking.schema");
const EventRefund = require("../models/client/eventRefund.schema");
const VenuePayout = require("../models/client/venuePayout.schema");
const EventPayout = require("../models/client/eventPayout.schema");
const OrganiserExpense = require("../models/client/organiserExpense.schema");
const { loadEventMoney } = require("./eventMoney.service");
const { loadVenueMoney } = require("./venueMoney.service");
const { getManualBookings } = require("./manualBookingRead.service");
const { financialEvents } = require("./eventFinanceAccess.service");

/**
 * Shared loader for organiser financial context (owned + VIEW_FINANCES / ALL_ACCESS
 * co-organiser events and venues, bookings, refunds, operations, payouts, expenses).
 */
async function loadOrganiserFinanceContext(
  userId,
  { populateCustomers = false, includeManualBookings = true } = {},
) {
  const userObjectId = new mongoose.Types.ObjectId(userId);
  const [user, userEvents, candidateVenues] = await Promise.all([
    User.findById(userId).select("firstName surname fullName email bankDetails vendorAccountCode").lean(),
    financialEvents(userObjectId),
    EventCenter.find({
      $or: [{ createdBy: userObjectId }, { coOrganisers: userObjectId }],
    })
      .select("_id venueName status createdBy availability basePrice images location createdAt updatedAt")
      .lean(),
  ]);

  const venueInvites = candidateVenues.some((v) => String(v.createdBy) !== String(userId))
    ? await CoOrganiserInvitation.find({
        coOrganiser: userObjectId,
        status: "ACCEPTED",
        permissions: { $in: ["VIEW_FINANCES", "ALL_ACCESS"] },
      })
        .select("host listings")
        .lean()
    : [];

  const ownedVenues = candidateVenues.filter((v) => {
    if (String(v.createdBy) === String(userId)) return true;
    return venueInvites.some(
      (inv) =>
        String(inv.host) === String(v.createdBy) &&
        (inv.listings || []).some((l) => String(l.listingId) === String(v._id)),
    );
  });

  const eventIds = userEvents.map((e) => e._id);
  const eventMap = new Map(userEvents.map((e) => [String(e._id), e.title]));
  const financeVenueIds = ownedVenues.map((v) => v._id);
  const venueNameById = new Map(ownedVenues.map((v) => [String(v._id), v.venueName || "Event Venue"]));
  const venueMatch =
    financeVenueIds.length > 0
      ? { $or: [{ organiser: userObjectId }, { eventCenter: { $in: financeVenueIds } }] }
      : { organiser: userObjectId };

  const expenseOr = [{ organiser: userObjectId }];
  if (eventIds.length > 0) expenseOr.push({ listingType: "Event", listingId: { $in: eventIds } });
  if (financeVenueIds.length > 0) expenseOr.push({ listingType: "EventCenter", listingId: { $in: financeVenueIds } });

  const [directBookings, eventMoneyData, venueBookingsForPayout, expenses] = await Promise.all([
    includeManualBookings ? getManualBookings(ownedVenues) : Promise.resolve([]),
    loadEventMoney(eventIds),
    financeVenueIds.length > 0
      ? EventCenterBooking.find(venueMatch).select("_id").lean()
      : [],
    OrganiserExpense.find({ isDeleted: false, $or: expenseOr })
      .sort({ incurredAt: -1 })
      .lean(),
  ]);

  const venueBookingIds = venueBookingsForPayout.map((b) => b._id);
  const payoutQuery =
    venueBookingIds.length > 0
      ? { $or: [{ organiser: userObjectId }, { booking: { $in: venueBookingIds } }] }
      : { organiser: userObjectId };
  const eventPayoutQuery =
    eventIds.length > 0
      ? { $or: [{ organiser: userObjectId }, { event: { $in: eventIds } }] }
      : { organiser: userObjectId };

  const [venueMoneyData, payoutRecords, eventPayoutRecords] = await Promise.all([
    loadVenueMoney(financeVenueIds, directBookings),
    VenuePayout.find(payoutQuery)
      .populate({
        path: "booking",
        select: "eventCenter ticketNumber",
        populate: { path: "eventCenter", select: "venueName" },
      })
      .sort({ createdAt: -1 })
      .lean(),
    EventPayout.find(eventPayoutQuery)
      .populate("event", "title")
      .sort({ createdAt: -1 })
      .lean(),
  ]);

  let populatedVenueBookings = venueMoneyData.bookings || [];
  let populatedEventBookings = eventMoneyData.bookings || [];
  let populatedVenueRefunds = venueMoneyData.refunds || [];
  let populatedEventRefunds = eventMoneyData.refunds || [];

  if (populateCustomers) {
    const [vb, eb, vr, er] = await Promise.all([
      financeVenueIds.length > 0
        ? EventCenterBooking.find(venueMatch)
            .populate("eventCenter", "venueName")
            .populate("buyer", "firstName surname fullName email")
            .sort({ createdAt: -1 })
            .lean()
        : [],
      eventIds.length > 0
        ? EventBooking.find({ eventId: { $in: eventIds } })
            .populate("buyer", "firstName surname fullName email")
            .sort({ createdAt: -1 })
            .lean()
        : [],
      financeVenueIds.length > 0
        ? EventCenterRefund.find({
            $or: [{ organiser: userObjectId }, { eventCenterId: { $in: financeVenueIds } }],
            $and: [
              {
                $or: [
                  { markedPaidAt: { $type: "date" } },
                  { "installments.0": { $exists: true } },
                  { status: "CONFIRMED_BY_BUYER" },
                ],
              },
            ],
          })
            .select("eventCenterId buyer amountMinor sentMinor confirmedMinor installments currency markedPaidAt confirmedAt status organiserReference createdAt")
            .populate("eventCenterId", "venueName")
            .populate("buyer", "firstName surname fullName email")
            .sort({ updatedAt: -1 })
            .lean()
        : [],
      eventIds.length > 0
        ? EventRefund.find({
            eventId: { $in: eventIds },
            markedPaidAt: { $type: "date" },
          })
            .select("eventId bookingId buyer amountMinor currency markedPaidAt confirmedAt status organiserReference")
            .populate("eventId", "title")
            .populate("buyer", "firstName surname fullName email")
            .sort({ markedPaidAt: -1 })
            .lean()
        : [],
    ]);
    const refundedEventBookingIds = new Set(
      (eventMoneyData.refunds || []).map((f) => String(f.bookingId)),
    );
    for (const ebDoc of eb) {
      if (refundedEventBookingIds.has(String(ebDoc._id))) {
        ebDoc._hasRefundRecord = true;
      }
    }
    populatedVenueBookings = vb;
    populatedEventBookings = eb;
    populatedVenueRefunds = vr;
    populatedEventRefunds = er;
  }

  return {
    user,
    userObjectId,
    userEvents,
    ownedVenues,
    eventIds,
    financeVenueIds,
    eventMap,
    venueNameById,
    venueMatch,
    directBookings,
    eventMoneyData,
    venueMoneyData,
    payoutRecords,
    eventPayoutRecords,
    expenses,
    populatedVenueBookings,
    populatedEventBookings,
    populatedVenueRefunds,
    populatedEventRefunds,
  };
}

function combineCurrencyTotals(eventBreakdown = [], venueBreakdown = [], expenses = []) {
  const map = new Map();
  const get = (currency) => {
    const code = currency || "NGN";
    if (!map.has(code)) {
      map.set(code, {
        currency: code,
        ticketNetEarnings: 0,
        venueNetEarnings: 0,
        totalNetEarnings: 0,
        totalRefundsSent: 0,
        totalRefundsOwed: 0,
        totalExpenses: 0,
        netProfit: 0,
      });
    }
    return map.get(code);
  };

  for (const row of eventBreakdown) {
    const r = get(row.currency);
    r.ticketNetEarnings += Number(row.netEventEarnings || 0);
    r.totalRefundsSent += Number(row.refundsSent || 0);
    r.totalRefundsOwed += Number(row.refundsOwed || 0);
  }
  for (const row of venueBreakdown) {
    const r = get(row.currency);
    r.venueNetEarnings += Number(row.netOrganiserEarnings || 0);
    r.totalRefundsSent += Number(row.totalRefundsSent || 0);
    r.totalRefundsOwed += Number(row.totalRefundsOwed || 0);
  }
  for (const exp of expenses) {
    if (exp.isDeleted) continue;
    const r = get(exp.currency);
    r.totalExpenses += (exp.amountMinor || 0) / 100;
  }

  return [...map.values()].map((r) => {
    const totalNet = r.ticketNetEarnings + r.venueNetEarnings;
    return {
      currency: r.currency,
      ticketNetEarnings: Number(r.ticketNetEarnings.toFixed(2)),
      venueNetEarnings: Number(r.venueNetEarnings.toFixed(2)),
      totalNetEarnings: Number(totalNet.toFixed(2)),
      totalRefundsSent: Number(r.totalRefundsSent.toFixed(2)),
      totalRefundsOwed: Number(r.totalRefundsOwed.toFixed(2)),
      totalExpenses: Number(r.totalExpenses.toFixed(2)),
      netProfit: Number((totalNet - r.totalExpenses).toFixed(2)),
    };
  });
}


module.exports = { loadOrganiserFinanceContext, combineCurrencyTotals };
