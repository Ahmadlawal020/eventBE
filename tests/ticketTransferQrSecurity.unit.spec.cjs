process.env.NODE_ENV = "test";
process.env.QR_SIGNING_SECRET = "transfer-qr-security-test-secret";

const { describe, it, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const mongoose = require("mongoose");

const {
  generateTicketNumber,
  generateQRPayload,
  verifyQRPayload,
  matchesActiveQRPayload,
} = require("../utils/qr");

const UserEventTicket = require("../models/client/userEventTicket.schema");
const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
const BookingAttendance = require("../models/client/bookingAttendance.schema");
const Event = require("../models/client/event.schema");
const EventCenter = require("../models/client/eventCenter.schema");
const StaffInvitation = require("../models/client/staffInvitation.schema");
const TicketTransferRequest = require("../models/client/ticketTransferRequest.schema");
const EventBooking = require("../models/client/eventBooking.schema");
const User = require("../models/client/user.schema");
const EventActivity = require("../models/client/eventActivity.schema");
const VenueActivity = require("../models/client/venueActivity.schema");
const Operations = require("../models/client/bookingOperations.schema");

const ticketTransferController = require("../controllers/client/ticketTransfer.controller");
const userEventTicketController = require("../controllers/client/userEventTicket.controller");
const eventCenterTicketController = require("../controllers/client/eventCenterTicket.controller");
const staffScannerController = require("../controllers/client/staffScanner.controller");
const adminTicketsController = require("../controllers/management/tickets.controller");
const merchantSalesController = require("../controllers/client/merchantSales.controller");
const refundNotifications = require("../services/refundNotifications.service");
const recordAudit = require("../services/recordAudit.service");

const eventEntryService = require("../services/eventEntry.service");
const bookingAttendanceService = require("../services/bookingAttendance.service");
const {
  TRANSFERRED_QR_CODE,
  QR_INVALIDATED_CODE,
} = require("../services/ticketQrSecurity.service");

afterEach(() => mock.restoreAll());

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

function chainQuery(value) {
  return {
    select() { return this; },
    populate() { return this; },
    sort() { return this; },
    skip() { return this; },
    limit() { return this; },
    session() { return this; },
    lean: async () => value,
    then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); },
  };
}

function signLegacyPayload(ticketNumber, entityId, type) {
  const payload = {
    tn: ticketNumber,
    [type === "EVENT" ? "eid" : "ecid"]: String(entityId),
    ts: Date.now(),
    v: 1,
    type,
  };
  const sig = crypto
    .createHmac("sha256", process.env.QR_SIGNING_SECRET)
    .update(JSON.stringify(payload))
    .digest("hex")
    .slice(0, 12);
  return JSON.stringify({ ...payload, sig });
}

describe("Ticket Transfer QR Rotation & Anti-Fraud Security", () => {
  it("generateQRPayload embeds a unique jti on every call and verifyQRPayload accepts both new and legacy payloads", () => {
    const eventId = new mongoose.Types.ObjectId();
    const tn = generateTicketNumber("MNB");

    const qr1 = generateQRPayload(tn, eventId, "EVENT");
    const qr2 = generateQRPayload(tn, eventId, "EVENT");
    assert.notEqual(qr1, qr2);

    const parsed1 = JSON.parse(qr1);
    const parsed2 = JSON.parse(qr2);
    assert.equal(typeof parsed1.jti, "string");
    assert.equal(parsed1.jti.length, 12);
    assert.notEqual(parsed1.jti, parsed2.jti);

    assert.equal(verifyQRPayload(qr1).valid, true);
    assert.equal(verifyQRPayload(qr2).valid, true);

    const legacy = signLegacyPayload(tn, eventId, "EVENT");
    assert.equal(verifyQRPayload(legacy).valid, true);

    const tampered = JSON.stringify({ ...parsed1, tn: "MNB-DEADBEEF-0000" });
    assert.equal(verifyQRPayload(tampered).valid, false);
  });

  it("matchesActiveQRPayload accepts exact active payload and rejects stale/different signed payloads", () => {
    const eventId = new mongoose.Types.ObjectId();
    const tn = generateTicketNumber("MNB");
    const oldQr = generateQRPayload(tn, eventId, "EVENT");
    const activeQr = generateQRPayload(tn, eventId, "EVENT");

    assert.equal(matchesActiveQRPayload(activeQr, activeQr), true);
    assert.equal(matchesActiveQRPayload(oldQr, activeQr), false);
    assert.equal(matchesActiveQRPayload(undefined, activeQr), true);
    assert.equal(matchesActiveQRPayload(oldQr, undefined), true);
    assert.equal(matchesActiveQRPayload(123, activeQr), false);
  });

  it("acceptTransfer (USER_EVENT) rotates ticketNumber & qrPayload, updates guestDetails, clears walkInBuyer, and stores previousQrHash", async () => {
    const senderId = new mongoose.Types.ObjectId();
    const recipientId = new mongoose.Types.ObjectId();
    const eventId = new mongoose.Types.ObjectId();
    const ticketId = new mongoose.Types.ObjectId();
    const requestId = new mongoose.Types.ObjectId();

    const oldTicketNumber = "MNB-11111111-2222";
    const oldQrPayload = generateQRPayload(oldTicketNumber, eventId, "EVENT");
    const futureFrom = new Date(Date.now() + 86400000);
    const futureTo = new Date(Date.now() + 2 * 86400000);

    let capturedUpdate = null;

    mock.method(mongoose.connection, "transaction", (fn) => fn({}));
    mock.method(TicketTransferRequest, "findOneAndUpdate", async () => ({
      _id: requestId,
      sender: senderId,
      recipient: recipientId,
      ticketId,
      ticketCategory: "USER_EVENT",
      status: "ACCEPTED",
    }));
    mock.method(UserEventTicket, "findOne", () =>
      chainQuery({
        _id: ticketId,
        owner: senderId,
        eventId,
        ticketName: "VIP",
        ticketNumber: oldTicketNumber,
        qrPayload: oldQrPayload,
        status: "UNREDEEMED",
        occurrence: 0,
        validSchedule: { from: futureFrom, to: futureTo },
        walkInBuyer: true,
        guestDetails: { fullName: "Old Sender", email: "old@test.com", phoneNumber: "08000000001" },
      }),
    );
    mock.method(Event, "findOneAndUpdate", async () => ({
      _id: eventId,
      status: "LISTED",
      occurrence: 0,
      schedule: { from: futureFrom, to: futureTo },
    }));
    mock.method(User, "findById", () =>
      chainQuery({
        _id: recipientId,
        firstName: "New",
        surname: "Owner",
        email: "new@test.com",
        phoneNumber: "08000000002",
      }),
    );
    mock.method(UserEventTicket, "findOneAndUpdate", async (_filter, update) => {
      capturedUpdate = update;
      return { _id: ticketId, ticketNumber: update.$set.ticketNumber, qrPayload: update.$set.qrPayload };
    });
    mock.method(recordAudit, "recordEventActivity", async () => ({}));
    mock.method(refundNotifications, "queueNotices", async () => ({}));

    const res = makeRes();
    await ticketTransferController.acceptTransfer(
      { params: { requestId: String(requestId) }, user: { id: String(recipientId) } },
      res,
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.qrRotated, true);
    assert.notEqual(res.body.data.newTicketNumber, oldTicketNumber);
    assert.ok(capturedUpdate);
    assert.equal(String(capturedUpdate.$set.owner), String(recipientId));
    assert.equal(capturedUpdate.$set.walkInBuyer, false);
    assert.equal(capturedUpdate.$set["guestDetails.fullName"], "New Owner");
    assert.equal(capturedUpdate.$set["guestDetails.email"], "new@test.com");
    assert.equal(capturedUpdate.$set["guestDetails.phoneNumber"], "08000000002");
    assert.notEqual(capturedUpdate.$set.qrPayload, oldQrPayload);
    assert.equal(verifyQRPayload(capturedUpdate.$set.qrPayload).valid, true);
    assert.equal(
      JSON.parse(capturedUpdate.$set.qrPayload).tn,
      capturedUpdate.$set.ticketNumber,
    );
    assert.equal(capturedUpdate.$push.transferHistory.previousTicketNumber, oldTicketNumber);
    assert.equal(
      capturedUpdate.$push.transferHistory.previousQrHash,
      crypto.createHash("sha256").update(oldQrPayload).digest("hex"),
    );
  });

  it("acceptTransfer (EVENT_CENTER merchant booking) rotates QR and updates buyer, recipientUser, and guestDetails", async () => {
    const senderId = new mongoose.Types.ObjectId();
    const recipientId = new mongoose.Types.ObjectId();
    const venueId = new mongoose.Types.ObjectId();
    const bookingId = new mongoose.Types.ObjectId();
    const requestId = new mongoose.Types.ObjectId();

    const oldTicketNumber = "MNS-AAAAAAAA-BBBB";
    const oldQrPayload = generateQRPayload(oldTicketNumber, venueId, "EVENT_CENTER");
    const futureDate = new Date(Date.now() + 5 * 86400000);

    let capturedUpdate = null;

    mock.method(mongoose.connection, "transaction", (fn) => fn({}));
    mock.method(TicketTransferRequest, "findOneAndUpdate", async () => ({
      _id: requestId,
      sender: senderId,
      recipient: recipientId,
      ticketId: bookingId,
      ticketCategory: "EVENT_CENTER",
      status: "ACCEPTED",
    }));
    mock.method(EventCenterBooking, "findOne", () =>
      chainQuery({
        _id: bookingId,
        buyer: senderId,
        recipientUser: senderId,
        saleChannel: "MERCHANT",
        eventCenter: venueId,
        ticketNumber: oldTicketNumber,
        qrPayload: oldQrPayload,
        status: "CONFIRMED",
        paymentStatus: "COMPLETED",
        bookingUnit: "day",
        selectedDates: [{ date: futureDate }],
        guestDetails: { fullName: "Merchant Buyer", email: "mb@test.com" },
      }),
    );
    mock.method(User, "findById", () =>
      chainQuery({
        _id: recipientId,
        firstName: "Venue",
        surname: "Recipient",
        email: "vr@test.com",
        phoneNumber: "08099999999",
      }),
    );
    mock.method(EventCenterBooking, "findOneAndUpdate", async (_filter, update) => {
      capturedUpdate = update;
      return { _id: bookingId, ticketNumber: update.$set.ticketNumber, qrPayload: update.$set.qrPayload };
    });
    mock.method(BookingAttendance, "exists", () => chainQuery(null));
    mock.method(Operations, "updateOne", async () => ({ modifiedCount: 1 }));
    mock.method(recordAudit, "recordVenueActivity", async () => ({}));
    mock.method(refundNotifications, "queueNotices", async () => ({}));

    const res = makeRes();
    await ticketTransferController.acceptTransfer(
      { params: { requestId: String(requestId) }, user: { id: String(recipientId) } },
      res,
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.qrRotated, true);
    assert.notEqual(capturedUpdate.$set.ticketNumber, oldTicketNumber);
    assert.notEqual(capturedUpdate.$set.qrPayload, oldQrPayload);
    assert.equal(String(capturedUpdate.$set.buyer), String(recipientId));
    assert.equal(String(capturedUpdate.$set.recipientUser), String(recipientId));
    assert.equal(capturedUpdate.$set["guestDetails.fullName"], "Venue Recipient");
    assert.equal(capturedUpdate.$set["guestDetails.email"], "vr@test.com");
    assert.equal(capturedUpdate.$push.transferHistory.previousTicketNumber, oldTicketNumber);
    assert.equal(
      capturedUpdate.$push.transferHistory.previousQrHash,
      crypto.createHash("sha256").update(oldQrPayload).digest("hex"),
    );
  });

  it("scanning the old transferred QR code returns 409 TICKET_TRANSFERRED_QR_INVALIDATED across all scanner and admin endpoints", async () => {
    const ownerId = new mongoose.Types.ObjectId();
    const staffId = new mongoose.Types.ObjectId();
    const eventId = new mongoose.Types.ObjectId();
    const venueId = new mongoose.Types.ObjectId();
    const eventTicketId = new mongoose.Types.ObjectId();
    const venueBookingId = new mongoose.Types.ObjectId();

    const oldEventTn = "MNB-00001111-2222";
    const oldEventQr = generateQRPayload(oldEventTn, eventId, "EVENT");
    const newEventTn = "MNB-99998888-7777";

    const oldVenueTn = "MNS-00003333-4444";
    const oldVenueQr = generateQRPayload(oldVenueTn, venueId, "EVENT_CENTER");
    const newVenueTn = "MNS-99996666-5555";

    mock.method(Event, "findById", () => chainQuery({ _id: eventId, createdBy: ownerId }));
    mock.method(EventCenter, "findById", () => chainQuery({ _id: venueId, createdBy: ownerId }));
    mock.method(StaffInvitation, "findOne", (query) => {
      const listingId = String(query["listings.listingId"]);
      const isEvent = listingId === String(eventId);
      return chainQuery({
        staff: staffId,
        status: "ACCEPTED",
        permissions: ["SCAN_TICKET"],
        listings: [{ listingId: isEvent ? eventId : venueId, listingType: isEvent ? "Event" : "EventCenter" }],
      });
    });

    mock.method(UserEventTicket, "findOne", (query) => {
      if (query.ticketNumber) return chainQuery(null);
      if (query["transferHistory.previousTicketNumber"] === oldEventTn) {
        return chainQuery({
          _id: eventTicketId,
          eventId,
          ticketNumber: newEventTn,
          ticketName: "VIP",
          transferHistory: [{ previousTicketNumber: oldEventTn }],
        });
      }
      return chainQuery(null);
    });
    mock.method(EventCenterBooking, "findOne", (query) => {
      if (query.ticketNumber) return chainQuery(null);
      if (query["transferHistory.previousTicketNumber"] === oldVenueTn) {
        return chainQuery({
          _id: venueBookingId,
          eventCenter: venueId,
          ticketNumber: newVenueTn,
          transferHistory: [{ previousTicketNumber: oldVenueTn }],
        });
      }
      return chainQuery(null);
    });
    mock.method(EventActivity, "create", async () => ({}));
    mock.method(VenueActivity, "create", async () => ({}));
    mock.method(UserEventTicket, "updateOne", async () => ({ modifiedCount: 1 }));
    mock.method(eventEntryService, "checkInEventTicket", async () => null);

    // 1. userEventTicket.verifyTicket
    const evVerifyRes = makeRes();
    await userEventTicketController.verifyTicket(
      { body: { qrPayload: oldEventQr }, user: { id: String(ownerId) } },
      evVerifyRes,
    );
    assert.equal(evVerifyRes.statusCode, 409);
    assert.equal(evVerifyRes.body.code, TRANSFERRED_QR_CODE);

    // 2. userEventTicket.validateTicket
    const evValidateRes = makeRes();
    await userEventTicketController.validateTicket(
      { body: { qrPayload: oldEventQr }, user: { id: String(ownerId) } },
      evValidateRes,
    );
    assert.equal(evValidateRes.statusCode, 409);
    assert.equal(evValidateRes.body.code, TRANSFERRED_QR_CODE);

    // 3. eventCenterTicket.verifyTicket
    const vcVerifyRes = makeRes();
    await eventCenterTicketController.verifyTicket(
      { body: { qrPayload: oldVenueQr }, user: { id: String(ownerId) } },
      vcVerifyRes,
    );
    assert.equal(vcVerifyRes.statusCode, 409);
    assert.equal(vcVerifyRes.body.code, TRANSFERRED_QR_CODE);

    // 4. eventCenterTicket.validateTicket
    const vcValidateRes = makeRes();
    await eventCenterTicketController.validateTicket(
      { body: { qrPayload: oldVenueQr }, user: { id: String(ownerId) } },
      vcValidateRes,
    );
    assert.equal(vcValidateRes.statusCode, 409);
    assert.equal(vcValidateRes.body.code, TRANSFERRED_QR_CODE);

    // 5. staffScanner.verifyTicketStaff (event & event-center)
    const staffEvVerifyRes = makeRes();
    await staffScannerController.verifyTicketStaff(
      {
        params: { listingId: String(eventId), listingType: "event" },
        body: { qrPayload: oldEventQr },
        user: { id: String(staffId) },
      },
      staffEvVerifyRes,
    );
    assert.equal(staffEvVerifyRes.statusCode, 409);
    assert.equal(staffEvVerifyRes.body.code, TRANSFERRED_QR_CODE);

    const staffVcVerifyRes = makeRes();
    await staffScannerController.verifyTicketStaff(
      {
        params: { listingId: String(venueId), listingType: "event-center" },
        body: { qrPayload: oldVenueQr },
        user: { id: String(staffId) },
      },
      staffVcVerifyRes,
    );
    assert.equal(staffVcVerifyRes.statusCode, 409);
    assert.equal(staffVcVerifyRes.body.code, TRANSFERRED_QR_CODE);

    // 6. staffScanner.validateTicketStaff (event & event-center)
    const staffEvValRes = makeRes();
    await staffScannerController.validateTicketStaff(
      {
        params: { listingId: String(eventId), listingType: "event" },
        body: { qrPayload: oldEventQr },
        user: { id: String(staffId) },
      },
      staffEvValRes,
    );
    assert.equal(staffEvValRes.statusCode, 409);
    assert.equal(staffEvValRes.body.code, TRANSFERRED_QR_CODE);

    const staffVcValRes = makeRes();
    await staffScannerController.validateTicketStaff(
      {
        params: { listingId: String(venueId), listingType: "event-center" },
        body: { qrPayload: oldVenueQr },
        user: { id: String(staffId) },
      },
      staffVcValRes,
    );
    assert.equal(staffVcValRes.statusCode, 409);
    assert.equal(staffVcValRes.body.code, TRANSFERRED_QR_CODE);

    // 7. management/tickets.controller.js adminManualCheckIn
    const adminRes = makeRes();
    await adminTicketsController.adminManualCheckIn(
      { body: { ticketNumber: oldEventTn }, user: { id: String(ownerId) } },
      adminRes,
    );
    assert.equal(adminRes.statusCode, 409);
    assert.equal(adminRes.body.code, TRANSFERRED_QR_CODE);
  });

  it("scanning a stale signed qrPayload for the current ticketNumber returns 409 QR_INVALIDATED", async () => {
    const ownerId = new mongoose.Types.ObjectId();
    const eventId = new mongoose.Types.ObjectId();
    const venueId = new mongoose.Types.ObjectId();
    const ticketId = new mongoose.Types.ObjectId();
    const bookingId = new mongoose.Types.ObjectId();

    const eventTn = "MNB-12345678-90AB";
    const staleEventQr = generateQRPayload(eventTn, eventId, "EVENT");
    const activeEventQr = generateQRPayload(eventTn, eventId, "EVENT");

    const venueTn = "MNS-12345678-90AB";
    const staleVenueQr = generateQRPayload(venueTn, venueId, "EVENT_CENTER");
    const activeVenueQr = generateQRPayload(venueTn, venueId, "EVENT_CENTER");

    mock.method(Event, "findById", () => chainQuery({ _id: eventId, createdBy: ownerId }));
    mock.method(EventCenter, "findById", () => chainQuery({ _id: venueId, createdBy: ownerId }));
    mock.method(EventActivity, "create", async () => ({}));
    mock.method(VenueActivity, "create", async () => ({}));
    mock.method(UserEventTicket, "updateOne", async () => ({ modifiedCount: 1 }));

    mock.method(UserEventTicket, "findOne", () =>
      chainQuery({
        _id: ticketId,
        eventId: { _id: eventId, title: "Gala", status: "LISTED", occurrence: 0 },
        ticketNumber: eventTn,
        ticketName: "VIP",
        qrPayload: activeEventQr,
        status: "UNREDEEMED",
      }),
    );
    mock.method(EventCenterBooking, "findOne", () =>
      chainQuery({
        _id: bookingId,
        eventCenter: { _id: venueId, venueName: "Hall" },
        ticketNumber: venueTn,
        qrPayload: activeVenueQr,
        status: "CONFIRMED",
      }),
    );

    const evRes = makeRes();
    await userEventTicketController.verifyTicket(
      { body: { qrPayload: staleEventQr }, user: { id: String(ownerId) } },
      evRes,
    );
    assert.equal(evRes.statusCode, 409);
    assert.equal(evRes.body.code, QR_INVALIDATED_CODE);

    const vcRes = makeRes();
    await eventCenterTicketController.verifyTicket(
      { body: { qrPayload: staleVenueQr }, user: { id: String(ownerId) } },
      vcRes,
    );
    assert.equal(vcRes.statusCode, 409);
    assert.equal(vcRes.body.code, QR_INVALIDATED_CODE);

    mock.method(bookingAttendanceService, "currentSessionCheckIn", async () => ({
      isCheckedIn: false,
      canCheckIn: true,
    }));
  });

  it("scanning the new rotated QR code succeeds (200) on userEventTicket.verifyTicket", async () => {
    const ownerId = new mongoose.Types.ObjectId();
    const holderId = new mongoose.Types.ObjectId();
    const eventId = new mongoose.Types.ObjectId();
    const ticketId = new mongoose.Types.ObjectId();
    const newTn = "MNB-CAFEBABE-1234";
    const newQr = generateQRPayload(newTn, eventId, "EVENT");
    const futureFrom = new Date(Date.now() + 86400000);
    const futureTo = new Date(Date.now() + 2 * 86400000);

    mock.method(Event, "findById", () => chainQuery({ _id: eventId, createdBy: ownerId }));
    mock.method(UserEventTicket, "findOne", () =>
      chainQuery({
        _id: ticketId,
        ticketNumber: newTn,
        ticketName: "VIP",
        qrPayload: newQr,
        status: "UNREDEEMED",
        occurrence: 0,
        validSchedule: { from: futureFrom, to: futureTo },
        owner: { _id: holderId, firstName: "New", surname: "Owner", email: "new@test.com" },
        eventId: { _id: eventId, title: "Gala", status: "LISTED", occurrence: 0, schedule: { from: futureFrom, to: futureTo } },
        eventSnapshot: { title: "Gala", schedule: { startDate: futureFrom, endDate: futureTo } },
        ticketSnapshot: { name: "VIP", price: { amount: 5000, currency: "NGN" } },
        checkIn: { isCheckedIn: false },
      }),
    );

    const res = makeRes();
    await userEventTicketController.verifyTicket(
      { body: { qrPayload: newQr }, user: { id: String(ownerId) } },
      res,
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.data.ticketNumber, newTn);
    assert.equal(res.body.data.canCheckIn, true);
  });

  it("uncheckInTicket rejects old transferred QR (409) and stale qrPayload (409)", async () => {
    const ownerId = new mongoose.Types.ObjectId();
    const eventId = new mongoose.Types.ObjectId();
    const ticketId = new mongoose.Types.ObjectId();

    const oldTn = "MNB-11110000-2222";
    const oldQr = generateQRPayload(oldTn, eventId, "EVENT");
    const activeTn = "MNB-33330000-4444";
    const staleActiveQr = generateQRPayload(activeTn, eventId, "EVENT");
    const activeQr = generateQRPayload(activeTn, eventId, "EVENT");

    mock.method(Event, "findById", () => chainQuery({ _id: eventId, createdBy: ownerId, status: "LISTED" }));
    mock.method(EventActivity, "create", async () => ({}));
    mock.method(UserEventTicket, "updateOne", async () => ({ modifiedCount: 1 }));

    const findOneMock = mock.method(UserEventTicket, "findOne", (query) => {
      if (query.ticketNumber === oldTn) return chainQuery(null);
      if (query["transferHistory.previousTicketNumber"] === oldTn) {
        return chainQuery({
          _id: ticketId,
          eventId,
          ticketNumber: activeTn,
          ticketName: "VIP",
          transferHistory: [{ previousTicketNumber: oldTn }],
        });
      }
      if (query.ticketNumber === activeTn) {
        return chainQuery({
          _id: ticketId,
          eventId,
          ticketNumber: activeTn,
          ticketName: "VIP",
          qrPayload: activeQr,
          status: "REDEEMED",
        });
      }
      return chainQuery(null);
    });

    const transferredRes = makeRes();
    await userEventTicketController.uncheckInTicket(
      { body: { qrPayload: oldQr }, user: { id: String(ownerId) } },
      transferredRes,
    );
    assert.equal(transferredRes.statusCode, 409);
    assert.equal(transferredRes.body.code, TRANSFERRED_QR_CODE);

    const staleRes = makeRes();
    await userEventTicketController.uncheckInTicket(
      { body: { qrPayload: staleActiveQr }, user: { id: String(ownerId) } },
      staleRes,
    );
    assert.equal(staleRes.statusCode, 409);
    assert.equal(staleRes.body.code, QR_INVALIDATED_CODE);
    assert.ok(findOneMock.mock.callCount() >= 3);
  });

  it("merchant-sold EVENT_CENTER transfer denies merchant (buyer) and permits customer (recipientUser)", async () => {
    const merchantId = new mongoose.Types.ObjectId();
    const customerId = new mongoose.Types.ObjectId();
    const newRecipientId = new mongoose.Types.ObjectId();
    const venueId = new mongoose.Types.ObjectId();
    const bookingId = new mongoose.Types.ObjectId();
    const requestId = new mongoose.Types.ObjectId();
    const futureDate = new Date(Date.now() + 5 * 86400000);

    const bookingDoc = {
      _id: bookingId,
      buyer: merchantId,
      recipientUser: customerId,
      saleChannel: "MERCHANT",
      eventCenter: { _id: venueId, venueName: "Grand Hall" },
      status: "CONFIRMED",
      paymentStatus: "COMPLETED",
      ticketNumber: "MNS-ABCD1234-5678",
      bookingUnit: "day",
      selectedDates: [{ date: futureDate }],
      checkIn: { isCheckedIn: false },
    };

    mock.method(User, "findOne", () =>
      chainQuery({ _id: newRecipientId, firstName: "Rec", surname: "User", email: "rec@test.com" }),
    );
    mock.method(User, "findById", () =>
      chainQuery({ _id: customerId, firstName: "Cust", surname: "User" }),
    );
    mock.method(EventCenterBooking, "findOne", (query) => {
      const orClauses = query.$or || [];
      const matchesCustomer = orClauses.some(
        (c) => c.saleChannel === "MERCHANT" && String(c.recipientUser) === String(customerId),
      );
      return chainQuery(matchesCustomer ? bookingDoc : null);
    });
    mock.method(EventCenterBooking, "findById", () =>
      chainQuery({
        buyer: merchantId,
        recipientUser: customerId,
        saleChannel: "MERCHANT",
        status: "CONFIRMED",
        paymentStatus: "COMPLETED",
      }),
    );
    mock.method(BookingAttendance, "exists", () => chainQuery(null));
    mock.method(TicketTransferRequest, "findOne", () => chainQuery(null));
    mock.method(mongoose.connection, "transaction", (fn) => fn({}));
    mock.method(EventCenterBooking, "exists", () => chainQuery({ _id: bookingId }));
    mock.method(TicketTransferRequest, "create", async (docs) => [{ _id: requestId, ...docs[0] }]);
    mock.method(refundNotifications, "queueNotices", async () => ({}));

    const merchantRes = makeRes();
    await ticketTransferController.initiateTransfer(
      {
        user: { id: String(merchantId) },
        body: {
          ticketId: String(bookingId),
          ticketCategory: "EVENT_CENTER",
          recipientEmail: "rec@test.com",
        },
      },
      merchantRes,
    );
    assert.equal(merchantRes.statusCode, 403);

    const customerRes = makeRes();
    await ticketTransferController.initiateTransfer(
      {
        user: { id: String(customerId) },
        body: {
          ticketId: String(bookingId),
          ticketCategory: "EVENT_CENTER",
          recipientEmail: "rec@test.com",
        },
      },
      customerRes,
    );
    assert.equal(customerRes.statusCode, 201);
  });

  it("merchant sales detail endpoints redact qrPayload and ticketNumber after transfer", async () => {
    const merchantId = new mongoose.Types.ObjectId();
    const eventBookingId = new mongoose.Types.ObjectId();
    const venueBookingId = new mongoose.Types.ObjectId();
    const eventId = new mongoose.Types.ObjectId();
    const venueId = new mongoose.Types.ObjectId();

    mock.method(EventBooking, "findOne", () =>
      chainQuery({ _id: eventBookingId, issuedBy: merchantId, saleChannel: "MERCHANT", eventId }),
    );
    mock.method(UserEventTicket, "find", () =>
      chainQuery([
        {
          _id: new mongoose.Types.ObjectId(),
          bookingId: eventBookingId,
          ticketNumber: "MNB-ROTATED-9999",
          qrPayload: "secret-rotated-qr",
          guestDetails: { fullName: "New Holder", email: "new@holder.test" },
          transferHistory: [{ previousTicketNumber: "MNB-OLD-1111" }],
        },
        {
          _id: new mongoose.Types.ObjectId(),
          bookingId: eventBookingId,
          ticketNumber: "MNB-ACTIVE-2222",
          qrPayload: "valid-untransferred-qr",
          guestDetails: { fullName: "Original Buyer", email: "orig@buyer.test" },
          transferHistory: [],
        },
      ]),
    );
    mock.method(EventCenterBooking, "findOne", () =>
      chainQuery({
        _id: venueBookingId,
        issuedBy: merchantId,
        saleChannel: "MERCHANT",
        eventCenter: venueId,
        ticketNumber: "MNS-ROTATED-8888",
        qrPayload: "secret-venue-qr",
        guestDetails: { fullName: "New Venue Holder", email: "newvenue@holder.test" },
        originalGuestDetails: { fullName: "Original Venue Customer", email: "orig@venue.test" },
        transferHistory: [{ previousTicketNumber: "MNS-OLD-1111" }],
      }),
    );

    const evRes = makeRes();
    await merchantSalesController.getMerchantEventSaleDetail(
      { params: { bookingId: String(eventBookingId) }, user: { id: String(merchantId) } },
      evRes,
    );
    assert.equal(evRes.statusCode, 200);
    assert.equal(evRes.body.data.tickets[0].transferredToAnotherUser, true);
    assert.equal(evRes.body.data.tickets[0].ticketNumber, null);
    assert.equal(evRes.body.data.tickets[0].qrPayload, null);
    assert.equal(evRes.body.data.tickets[0].guestDetails, undefined);
    assert.equal(evRes.body.data.tickets[1].ticketNumber, "MNB-ACTIVE-2222");
    assert.equal(evRes.body.data.tickets[1].qrPayload, "valid-untransferred-qr");

    const vcRes = makeRes();
    await merchantSalesController.getMerchantVenueSaleDetail(
      { params: { bookingId: String(venueBookingId) }, user: { id: String(merchantId) } },
      vcRes,
    );
    assert.equal(vcRes.statusCode, 200);
    assert.equal(vcRes.body.data.booking.transferredToAnotherUser, true);
    assert.equal(vcRes.body.data.booking.ticketNumber, null);
    assert.equal(vcRes.body.data.booking.qrPayload, null);
    assert.equal(vcRes.body.data.booking.guestDetails.fullName, "Original Venue Customer");
  });

  it("initiateTransfer and acceptTransfer reject redeemed, expired, and cancelled USER_EVENT tickets", async () => {
    const senderId = new mongoose.Types.ObjectId();
    const recipientId = new mongoose.Types.ObjectId();
    const eventId = new mongoose.Types.ObjectId();
    const ticketId = new mongoose.Types.ObjectId();
    const requestId = new mongoose.Types.ObjectId();
    const futureFrom = new Date(Date.now() + 86400000);
    const futureTo = new Date(Date.now() + 2 * 86400000);
    const pastTo = new Date(Date.now() - 86400000);

    mock.method(User, "findOne", () =>
      chainQuery({ _id: recipientId, firstName: "Rec", surname: "User", email: "rec@test.com" }),
    );
    mock.method(User, "findById", () =>
      chainQuery({ _id: senderId, firstName: "Send", surname: "User" }),
    );

    // 1. initiateTransfer rejects checked-in (redeemed) ticket even if status is stale UNREDEEMED
    let activeTicket = {
      _id: ticketId,
      owner: senderId,
      status: "UNREDEEMED",
      checkIn: { isCheckedIn: true },
      eventId: { _id: eventId, title: "Show", status: "LISTED", schedule: { from: futureFrom, to: futureTo }, occurrence: 0 },
      validSchedule: { from: futureFrom, to: futureTo },
      occurrence: 0,
    };
    mock.method(UserEventTicket, "findOne", () => chainQuery(activeTicket));

    let res = makeRes();
    await ticketTransferController.initiateTransfer(
      { user: { id: String(senderId) }, body: { ticketId: String(ticketId), ticketCategory: "USER_EVENT", recipientEmail: "rec@test.com" } },
      res,
    );
    assert.equal(res.statusCode, 409);
    assert.match(res.body.message, /redeemed/i);

    // 2. initiateTransfer rejects expired ticket
    activeTicket = {
      _id: ticketId,
      owner: senderId,
      status: "UNREDEEMED",
      checkIn: { isCheckedIn: false },
      eventId: { _id: eventId, title: "Show", status: "LISTED", schedule: { from: futureFrom, to: futureTo }, occurrence: 0 },
      validSchedule: { from: new Date(Date.now() - 2 * 86400000), to: pastTo },
      occurrence: 0,
    };
    res = makeRes();
    await ticketTransferController.initiateTransfer(
      { user: { id: String(senderId) }, body: { ticketId: String(ticketId), ticketCategory: "USER_EVENT", recipientEmail: "rec@test.com" } },
      res,
    );
    assert.equal(res.statusCode, 409);
    assert.match(res.body.message, /expired/i);

    // 3. initiateTransfer rejects cancelled event ticket
    activeTicket = {
      _id: ticketId,
      owner: senderId,
      status: "UNREDEEMED",
      checkIn: { isCheckedIn: false },
      eventId: { _id: eventId, title: "Show", status: "CANCELLED", schedule: { from: futureFrom, to: futureTo }, occurrence: 0 },
      validSchedule: { from: futureFrom, to: futureTo },
      occurrence: 0,
    };
    res = makeRes();
    await ticketTransferController.initiateTransfer(
      { user: { id: String(senderId) }, body: { ticketId: String(ticketId), ticketCategory: "USER_EVENT", recipientEmail: "rec@test.com" } },
      res,
    );
    assert.equal(res.statusCode, 409);
    assert.match(res.body.message, /cancelled/i);

    // 4. acceptTransfer rejects expired ticket
    mock.method(mongoose.connection, "transaction", (fn) => fn({}));
    mock.method(TicketTransferRequest, "findOneAndUpdate", async () => ({
      _id: requestId,
      sender: senderId,
      recipient: recipientId,
      ticketId,
      ticketCategory: "USER_EVENT",
      status: "ACCEPTED",
    }));
    mock.method(Event, "findOneAndUpdate", async () => ({
      _id: eventId,
      status: "LISTED",
      occurrence: 0,
      schedule: { from: futureFrom, to: futureTo },
    }));
    activeTicket = {
      _id: ticketId,
      owner: senderId,
      status: "UNREDEEMED",
      eventId,
      occurrence: 0,
      ticketNumber: "MNB-EXP1-2345",
      validSchedule: { from: new Date(Date.now() - 2 * 86400000), to: pastTo },
    };
    res = makeRes();
    await ticketTransferController.acceptTransfer(
      { params: { requestId: String(requestId) }, user: { id: String(recipientId) } },
      res,
    );
    assert.equal(res.statusCode, 409);
    assert.match(res.body.message, /expired/i);
  });

  it("initiateTransfer and acceptTransfer reject attended, expired/past, and cancelled EVENT_CENTER bookings", async () => {
    const senderId = new mongoose.Types.ObjectId();
    const recipientId = new mongoose.Types.ObjectId();
    const venueId = new mongoose.Types.ObjectId();
    const bookingId = new mongoose.Types.ObjectId();
    const requestId = new mongoose.Types.ObjectId();
    const futureDate = new Date(Date.now() + 5 * 86400000);
    const pastDate = new Date(Date.now() - 5 * 86400000);

    mock.method(User, "findOne", () =>
      chainQuery({ _id: recipientId, firstName: "Rec", surname: "User", email: "rec@test.com" }),
    );
    mock.method(User, "findById", () =>
      chainQuery({ _id: senderId, firstName: "Send", surname: "User" }),
    );

    let bookingDoc = {
      _id: bookingId,
      buyer: senderId,
      eventCenter: { _id: venueId, venueName: "Grand Hall" },
      status: "CONFIRMED",
      paymentStatus: "COMPLETED",
      ticketNumber: "MNS-ATT1-2345",
      bookingUnit: "day",
      selectedDates: [{ date: futureDate }],
      checkIn: { isCheckedIn: false },
    };
    mock.method(EventCenterBooking, "findOne", () => chainQuery(bookingDoc));
    mock.method(BookingAttendance, "exists", () => chainQuery({ _id: "att-1" }));

    // 1. initiateTransfer rejects booking with an ATTENDED session in BookingAttendance
    let res = makeRes();
    await ticketTransferController.initiateTransfer(
      { user: { id: String(senderId) }, body: { ticketId: String(bookingId), ticketCategory: "EVENT_CENTER", recipientEmail: "rec@test.com" } },
      res,
    );
    assert.equal(res.statusCode, 409);
    assert.match(res.body.message, /redeemed|checked-in/i);

    // 2. initiateTransfer rejects past/expired booking
    mock.restoreAll();
    mock.method(User, "findOne", () =>
      chainQuery({ _id: recipientId, firstName: "Rec", surname: "User", email: "rec@test.com" }),
    );
    mock.method(User, "findById", () =>
      chainQuery({ _id: senderId, firstName: "Send", surname: "User" }),
    );
    mock.method(BookingAttendance, "exists", () => chainQuery(null));
    bookingDoc = {
      ...bookingDoc,
      selectedDates: [{ date: pastDate }],
    };
    mock.method(EventCenterBooking, "findOne", () => chainQuery(bookingDoc));
    res = makeRes();
    await ticketTransferController.initiateTransfer(
      { user: { id: String(senderId) }, body: { ticketId: String(bookingId), ticketCategory: "EVENT_CENTER", recipientEmail: "rec@test.com" } },
      res,
    );
    assert.equal(res.statusCode, 409);

    // 3. initiateTransfer rejects cancelled/completed booking
    mock.method(EventCenterBooking, "findOne", () => chainQuery(null));
    mock.method(EventCenterBooking, "findById", () =>
      chainQuery({ buyer: senderId, status: "CANCELLED", paymentStatus: "COMPLETED" }),
    );
    res = makeRes();
    await ticketTransferController.initiateTransfer(
      { user: { id: String(senderId) }, body: { ticketId: String(bookingId), ticketCategory: "EVENT_CENTER", recipientEmail: "rec@test.com" } },
      res,
    );
    assert.equal(res.statusCode, 400);
    assert.match(res.body.message, /CANCELLED/);

    // 4. acceptTransfer rejects booking with ATTENDED session
    mock.method(mongoose.connection, "transaction", (fn) => fn({}));
    mock.method(TicketTransferRequest, "findOneAndUpdate", async () => ({
      _id: requestId,
      sender: senderId,
      recipient: recipientId,
      ticketId: bookingId,
      ticketCategory: "EVENT_CENTER",
      status: "ACCEPTED",
    }));
    mock.method(EventCenterBooking, "findOne", () =>
      chainQuery({
        ...bookingDoc,
        selectedDates: [{ date: futureDate }],
      }),
    );
    mock.method(BookingAttendance, "exists", () => chainQuery({ _id: "att-1" }));
    res = makeRes();
    await ticketTransferController.acceptTransfer(
      { params: { requestId: String(requestId) }, user: { id: String(recipientId) } },
      res,
    );
    assert.equal(res.statusCode, 409);
    assert.match(res.body.message, /redeemed|checked-in/i);
  });
});
