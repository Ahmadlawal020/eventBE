process.env.NODE_ENV = "test";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ticketEntryPreview } = require("../services/eventEntry.service");
const now = new Date("2030-01-01T12:00:00Z").getTime();
const event = { status: "LISTED", occurrence: 2, schedule: { from: new Date(now - 3600000), to: new Date(now + 86400000) } };
const ticket = { status: "UNREDEEMED", occurrence: 2, validSchedule: event.schedule };
test("scan preview returns the ticket's current date and permits an unused valid ticket", () => {
  const result = ticketEntryPreview(ticket, event, now);
  assert.equal(result.canCheckIn, true);
  assert.equal(result.entryClosed, false);
  assert.equal(result.eventDate, ticket.validSchedule.from);
});
for (const patch of [
  { occurrence: 1 }, { validSchedule: { to: new Date(now) } },
  { validSchedule: { to: "invalid" } }, { validSchedule: undefined },
]) test("scan preview rejects expired or unknown validity: " + JSON.stringify(patch), () => {
  const result = ticketEntryPreview({ ...ticket, ...patch }, event, now);
  assert.equal(result.canCheckIn, false);
  assert.equal(result.entryClosed, true);
  assert.equal(result.status, "EXPIRED");
  assert.equal(ticket.status, "UNREDEEMED");
});
test("scan preview uses the legacy snapshot only when no current validity exists", () => {
  assert.equal(ticketEntryPreview({ ...ticket, validSchedule: undefined, eventSnapshot: { schedule: { endDate: new Date(now + 1) } } }, event, now).canCheckIn, true);
});
for (const patch of [{ refundHold: true }, { status: "CANCELLED" }, { status: "REDEEMED" }, { checkIn: { isCheckedIn: true } }])
  test("scan preview never permits a held, cancelled or used ticket: " + JSON.stringify(patch), () => {
    assert.equal(ticketEntryPreview({ ...ticket, ...patch }, event, now).canCheckIn, false);
  });
test("scan preview closes entry even when the ticket itself still has future validity", () => {
  assert.equal(ticketEntryPreview(ticket, { ...event, status: "COMPLETED" }, now).entryClosed, true);
  assert.equal(ticketEntryPreview(ticket, { ...event, schedule: { to: new Date(now) } }, now).canCheckIn, false);
});

for (const end of [undefined, "invalid", new Date(0)]) {
  test("transfer rejects unknown, invalid or expired ticket validity: " + String(end), () => {
    const { assertTicketOccurrence } = require("../services/eventOccurrence.service");
    assert.throws(() => assertTicketOccurrence({ occurrence: 2, validSchedule: { to: end } }, event), /expired/);
  });
}
test("transfer accepts the same valid legacy snapshot as admission", () => {
  const { assertTicketOccurrence } = require("../services/eventOccurrence.service");
  assert.doesNotThrow(() => assertTicketOccurrence({ occurrence: 2, eventSnapshot: { schedule: { endDate: new Date(Date.now() + 86400000) } } }, event));
});

test("scan preview blocks check-in before event start and allows it once started", () => {
  const futureEvent = {
    status: "LISTED",
    occurrence: 2,
    schedule: { from: new Date(now + 3600000), to: new Date(now + 86400000) },
  };
  const futureTicket = { status: "UNREDEEMED", occurrence: 2, validSchedule: futureEvent.schedule };
  const before = ticketEntryPreview(futureTicket, futureEvent, now);
  assert.equal(before.notStarted, true);
  assert.equal(before.entryClosed, false);
  assert.equal(before.canCheckIn, false);
  assert.match(before.entryReason, /Check-in is not open yet/);

  const atStart = ticketEntryPreview(futureTicket, futureEvent, now + 3600000);
  assert.equal(atStart.notStarted, false);
  assert.equal(atStart.canCheckIn, true);
});

test("assertCheckInOpen rejects before event start while assertEntryOpen allows pre-event actions", () => {
  const { assertEntryOpen, assertCheckInOpen } = require("../services/eventEntry.service");
  const futureEvent = {
    status: "LISTED",
    schedule: { from: new Date(now + 3600000), to: new Date(now + 86400000) },
  };
  assert.doesNotThrow(() => assertEntryOpen(futureEvent, now));
  assert.throws(
    () => assertCheckInOpen(futureEvent, now),
    (err) => err.statusCode === 409 && err.code === "EVENT_NOT_STARTED" && /not open yet/i.test(err.message),
  );
  assert.doesNotThrow(() => assertCheckInOpen(futureEvent, now + 3600000));
  assert.throws(
    () => assertCheckInOpen({ ...futureEvent, schedule: { to: futureEvent.schedule.to } }, now),
    (err) => err.statusCode === 409 && err.code === "EVENT_NOT_STARTED",
  );
});

test("checkInEventTicket refuses redemption before event start without updating ticket", async () => {
  const { mock } = require("node:test");
  const mongoose = require("mongoose");
  const Event = require("../models/client/event.schema");
  const Ticket = require("../models/client/userEventTicket.schema");
  const { checkInEventTicket } = require("../services/eventEntry.service");

  const futureFrom = new Date(Date.now() + 3600000);
  const futureTo = new Date(Date.now() + 86400000);
  const txMock = mock.method(mongoose.connection, "transaction", (fn) => fn({}));
  const eventMock = mock.method(Event, "findOneAndUpdate", async () => ({
    _id: "evt-1",
    createdBy: "org-1",
    status: "LISTED",
    occurrence: 0,
    schedule: { from: futureFrom, to: futureTo },
  }));
  const ticketMock = mock.method(Ticket, "findOneAndUpdate", () => {
    assert.fail("Ticket must not be updated before event start time");
  });

  try {
    await assert.rejects(
      checkInEventTicket({ eventId: "evt-1", ticketNumber: "MNB-EARLY", actor: "org-1" }),
      (err) => err.statusCode === 409 && err.code === "EVENT_NOT_STARTED",
    );
    assert.equal(ticketMock.mock.callCount(), 0);
  } finally {
    txMock.mock.restore();
    eventMock.mock.restore();
    ticketMock.mock.restore();
  }
});
