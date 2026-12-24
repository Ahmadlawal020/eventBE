const mongoose = require("mongoose");
const UserEventTicket = require("../models/client/userEventTicket.schema");
const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
const { matchesActiveQRPayload } = require("../utils/qr");
const { recordEventActivity, recordVenueActivity } = require("./recordAudit.service");

const TRANSFERRED_QR_CODE = "TICKET_TRANSFERRED_QR_INVALIDATED";
const QR_INVALIDATED_CODE = "QR_INVALIDATED";
const TRANSFERRED_QR_MESSAGE =
  "This QR code is no longer valid — this ticket was transferred to another user and a new QR code was issued.";
const QR_MISMATCH_MESSAGE =
  "This QR code has been invalidated and is no longer valid for entry.";

function assertQrPayloadMatchesTicket(qrPayload, ticket) {
  if (matchesActiveQRPayload(qrPayload, ticket?.qrPayload)) {
    return { ok: true };
  }
  return {
    ok: false,
    status: 409,
    code: QR_INVALIDATED_CODE,
    message: QR_MISMATCH_MESSAGE,
  };
}

async function findTransferredEventTicketByOldNumber(ticketNumber, expectedEventId = null) {
  if (!ticketNumber) return null;
  const found = await UserEventTicket.findOne({
    "transferHistory.previousTicketNumber": ticketNumber,
  })
    .select("_id eventId ticketNumber ticketName transferHistory")
    .lean();
  if (!found) return null;
  if (expectedEventId && String(found.eventId) !== String(expectedEventId)) {
    return null;
  }
  return found;
}

async function findTransferredVenueBookingByOldNumber(ticketNumber, expectedVenueId = null) {
  if (!ticketNumber) return null;
  const found = await EventCenterBooking.findOne({
    "transferHistory.previousTicketNumber": ticketNumber,
  })
    .select("_id eventCenter ticketNumber transferHistory")
    .lean();
  if (!found) return null;
  if (expectedVenueId && String(found.eventCenter) !== String(expectedVenueId)) {
    return null;
  }
  return found;
}

function recordTransferredQrRejection({
  ticketType,
  ticket,
  presentedTicketNumber,
  actorId,
  actorRole = "",
  reason = "TRANSFERRED_QR_INVALIDATED",
  req = null,
}) {
  if (!ticket) return;

  if (ticketType === "EVENT") {
    Promise.resolve(
      recordEventActivity({
        event: ticket.eventId,
        action: "SCAN_REJECTED",
        actorId,
        actorRole,
        summary: `Rejected invalidated QR code (${presentedTicketNumber})`,
        ticketNumber: presentedTicketNumber,
        tierName: ticket.ticketName || "",
        reason,
        metadata: { currentTicketNumber: ticket.ticketNumber, ticketId: ticket._id },
        req,
      }),
    ).catch(() => {});

    if (mongoose.connection.readyState === 1 || UserEventTicket.updateOne?.mock) {
      Promise.resolve(
        UserEventTicket.updateOne(
          { _id: ticket._id },
          {
            $push: {
              checkInHistory: {
                action: "SCAN_REJECTED",
                actor: actorId || null,
                actorRole: actorRole || "",
                method: "QR",
                reason:
                  reason === "TRANSFERRED_QR_INVALIDATED"
                    ? `Invalidated QR from transferred ticket (${presentedTicketNumber})`
                    : `Invalidated QR payload (${presentedTicketNumber})`,
                at: new Date(),
              },
            },
          },
        ),
      ).catch(() => {});
    }
    return;
  }

  if (ticketType === "EVENT_CENTER") {
    Promise.resolve(
      recordVenueActivity({
        eventCenter: ticket.eventCenter,
        action: "SCAN_REJECTED",
        actorId,
        actorRole,
        bookingId: String(ticket._id),
        summary: `Rejected invalidated QR code for transferred venue booking (${presentedTicketNumber})`,
        reason,
        metadata: { presentedTicketNumber, currentTicketNumber: ticket.ticketNumber },
        req,
      }),
    ).catch(() => {});
  }
}

module.exports = {
  TRANSFERRED_QR_CODE,
  QR_INVALIDATED_CODE,
  TRANSFERRED_QR_MESSAGE,
  QR_MISMATCH_MESSAGE,
  assertQrPayloadMatchesTicket,
  findTransferredEventTicketByOldNumber,
  findTransferredVenueBookingByOldNumber,
  recordTransferredQrRejection,
};
