process.env.NODE_ENV = "test";
process.env.MONGOMS_RUNTIME_DOWNLOAD = "false";
process.env.QR_SIGNING_SECRET = "manual-email-tests-only";

const { test, mock } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");

const Venue = require("../models/client/eventCenter.schema");
const Operations = require("../models/client/bookingOperations.schema");
const History = require("../models/client/bookingHistory.schema");
const Attendance = require("../models/client/bookingAttendance.schema");
const Outbox = require("../models/client/eventCenterRefundOutbox.schema");
const User = require("../models/client/user.schema");
const { commitVenueUpdate } = require("../services/venueCalendarMutation.service");
const { saveOperation, getRecord } = require("../services/bookingOperations.service");
const { bookingSessions, saveAttendance, loadBooking } = require("../services/bookingAttendance.service");
const { processRefundNotices } = require("../services/eventCenterRefundNotifications.service");
const manualRefundSettlement = require("../services/manualRefundSettlement.service");
const organiserReschedule = require("../services/organiserReschedule.service");
const { dayOf } = require("../services/bookingAttendance.service");

const oid = () => new mongoose.Types.ObjectId();
const futureDay = offset => dayOf(new Date(Date.now() + offset * 86400000), "Africa/Lagos");

async function drainOutbox() {
  let count = 0;
  while (true) {
    const processed = await processRefundNotices({ limit: 50, delayMs: 0 });
    if (!processed) break;
    count += processed;
  }
  return count;
}

test("manual booking email lifecycle for unlinked and linked clients", { timeout: 120000 }, async (t) => {
  let db;
  const sentEmails = [];
  let emailMock;

  try {
    db = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(db.getUri(), { dbName: "isolated_manual_booking_emails" });
    await Promise.all([
      Venue.init(),
      Operations.init(),
      History.init(),
      Attendance.init(),
      Outbox.init(),
      User.init(),
    ]);

    emailMock = mock.method(require("../services/email.service"), "sendEmail", async msg => {
      sentEmails.push(msg);
      return { id: `mock-email-${sentEmails.length}` };
    });

    async function createUserDoc(overrides = {}, domain = "host.invalid") {
      const _id = oid();
      await User.collection.insertOne({
        _id,
        firstName: "Test",
        surname: "User",
        email: `${_id}@${domain}`,
        password: "hashed-password",
        dob: new Date("1995-01-01"),
        notificationPreferences: {},
        ...overrides,
      });
      return _id;
    }
    const clientEmails = (to = null) =>
      sentEmails.filter(m => (to ? m.to === to : !m.to.endsWith("@host.invalid")));

    async function createVenue(ownerId) {
      return Venue.create({
        createdBy: ownerId,
        venueName: "Lagos Hall",
        status: "LISTED",
        timeZone: "Africa/Lagos",
        location: {
          street: "12 Marina Road",
          city: "Lagos",
          country: "Nigeria",
          countryCode: "NG",
        },
        basePrice: { amount: 10000, currency: "NGN", unit: "day" },
        availability: {
          minDuration: 1,
          maxDuration: 30,
          advanceNotice: { days: 0 },
          unavailableDates: [],
          unavailableSlots: [],
        },
      });
    }

    await t.test("unlinked client (no Munasaba account) receives confirmation and all activity emails without leaking privateNotes", async () => {
      sentEmails.length = 0;
      const actor = await createUserDoc({ firstName: "Host", surname: "Owner" });
      const venue = await createVenue(actor);
      const d1 = futureDay(0);
      const d2 = futureDay(11);
      const d3 = futureDay(12);
      const bookingId = "manual-guest-email-1";
      const rows = [d1, d2, d3].map(date => ({
        date: new Date(`${date}T12:00:00Z`),
        type: "MANUAL",
        bookingId,
        clientName: "Amaka Guest",
        clientEmail: "amaka@example.invalid",
        clientPhone: "08012345678",
        totalPrice: 30000,
        depositAmount: 10000,
        paymentStatus: "partially_paid",
        bookingUnit: "day",
        currency: "NGN",
      }));

      // 1. Create booking -> initial confirmation email
      await commitVenueUpdate(
        venue._id,
        { availability: { ...venue.availability.toObject(), unavailableDates: rows } },
        venue.updatedAt,
        actor,
      );
      await drainOutbox();

      assert.equal(clientEmails("amaka@example.invalid").length, 1);
      const confirmEmail = clientEmails("amaka@example.invalid")[0];
      assert.equal(confirmEmail.to, "amaka@example.invalid");
      assert.match(confirmEmail.subject, /Booking confirmed — Lagos Hall/);
      assert.ok(confirmEmail.html.includes(bookingId));
      assert.ok(confirmEmail.html.includes("12 Marina Road, Lagos, Nigeria"));
      assert.ok(confirmEmail.html.includes("30,000.00"));
      assert.ok(confirmEmail.html.includes("10,000.00"));
      assert.ok(confirmEmail.html.includes("20,000.00"));
      assert.match(confirmEmail.html, /No Munasaba account is required/);
      assert.match(confirmEmail.html, /Direct venue bookings/);

      // 2. Payment recorded -> payment receipt email
      sentEmails.length = 0;
      let booking = await loadBooking(venue._id, bookingId);
      let rec = await getRecord(venue._id, booking);
      await saveOperation(
        venue._id,
        booking,
        {
          action: "PAYMENT",
          id: "pay-installment-1",
          kind: "PAYMENT",
          amount: 10000,
          method: "BANK_TRANSFER",
          reference: "TRX-1001",
          expectedRevision: rec.revision,
        },
        actor,
      );
      await drainOutbox();

      assert.equal(clientEmails("amaka@example.invalid").length, 1);
      assert.match(clientEmails("amaka@example.invalid")[0].subject, /Payment received — Lagos Hall/);
      assert.ok(clientEmails("amaka@example.invalid")[0].html.includes("TRX-1001"));
      assert.ok(clientEmails("amaka@example.invalid")[0].html.includes("Bank transfer"));
      assert.ok(clientEmails("amaka@example.invalid")[0].html.includes("20,000.00")); // total paid

      // 3. Security deposit -> security deposit email
      sentEmails.length = 0;
      booking = await loadBooking(venue._id, bookingId);
      rec = await getRecord(venue._id, booking);
      await saveOperation(
        venue._id,
        booking,
        {
          action: "PAYMENT",
          id: "dep-hold-1",
          kind: "SECURITY_DEPOSIT",
          amount: 5000,
          method: "CASH",
          reference: "DEP-1",
          expectedRevision: rec.revision,
        },
        actor,
      );
      await drainOutbox();

      assert.equal(clientEmails("amaka@example.invalid").length, 1);
      assert.match(clientEmails("amaka@example.invalid")[0].subject, /Security deposit received — Lagos Hall/);
      assert.ok(clientEmails("amaka@example.invalid")[0].html.includes("5,000.00"));

      // 4. Operational details: public fields send email; privateNotes-only sends nothing and never leaks
      sentEmails.length = 0;
      booking = await loadBooking(venue._id, bookingId);
      rec = await getRecord(venue._id, booking);
      await saveOperation(
        venue._id,
        booking,
        {
          action: "DETAILS",
          eventPurpose: "Wedding Reception",
          guestCount: 150,
          privateNotes: "SECRET STAFF ONLY NOTE",
          expectedRevision: rec.revision,
        },
        actor,
      );
      await drainOutbox();

      assert.equal(clientEmails("amaka@example.invalid").length, 1);
      assert.match(clientEmails("amaka@example.invalid")[0].subject, /Booking details updated — Lagos Hall/);
      assert.ok(clientEmails("amaka@example.invalid")[0].html.includes("Wedding Reception"));
      assert.ok(clientEmails("amaka@example.invalid")[0].html.includes("150"));
      assert.equal(clientEmails("amaka@example.invalid")[0].html.includes("SECRET STAFF ONLY NOTE"), false);

      sentEmails.length = 0;
      rec = await getRecord(venue._id, booking);
      await saveOperation(
        venue._id,
        booking,
        {
          action: "DETAILS",
          privateNotes: "ANOTHER PRIVATE STAFF NOTE",
          expectedRevision: rec.revision,
        },
        actor,
      );
      await drainOutbox();
      assert.equal(clientEmails().length, 0);

      // 5. Attendance check-in -> check-in email
      sentEmails.length = 0;
      const sessions = bookingSessions(booking);
      await saveAttendance({
        eventCenterId: venue._id,
        bookingId,
        sessionId: sessions[0].sessionId,
        status: "ATTENDED",
        expectedRevision: 0,
        proofVerified: true,
        reason: "Guest verified at gate",
        actor,
        booking,
        now: new Date(new Date(sessions[0].startsAt).getTime() + 60000),
      });
      await drainOutbox();

      assert.equal(clientEmails("amaka@example.invalid").length, 1);
      assert.match(clientEmails("amaka@example.invalid")[0].subject, /Checked in — Lagos Hall/);

      // 5b. Handover recorded -> handover email
      sentEmails.length = 0;
      rec = await getRecord(venue._id, booking);
      await saveOperation(
        venue._id,
        booking,
        {
          action: "HANDOVER",
          sessionId: sessions[0].sessionId,
          cleaned: true,
          overtimeMinutes: 30,
          reason: "Hall inspected and handed over",
          damageNotes: "None",
          expectedRevision: rec.revision,
        },
        actor,
      );
      await drainOutbox();
      assert.equal(clientEmails("amaka@example.invalid").length, 1);
      assert.match(clientEmails("amaka@example.invalid")[0].subject, /Session handover recorded — Lagos Hall/);
      assert.ok(clientEmails("amaka@example.invalid")[0].html.includes("30 minutes"));

      // 6. Partial cancellation (keep d1, cancel d2 & d3) with price review -> partial cancellation email with refund due
      sentEmails.length = 0;
      const latestVenue = await Venue.findById(venue._id).lean();
      const keptRows = latestVenue.availability.unavailableDates
        .filter(r => new Date(r.date).toISOString().slice(0, 10) === d1)
        .map(r => ({ ...r, totalPrice: 10000 }));
      await commitVenueUpdate(
        latestVenue._id,
        { availability: { ...latestVenue.availability, unavailableDates: keptRows } },
        latestVenue.updatedAt,
        actor,
        { reason: "Client reduced event to 1 day" },
      );
      await drainOutbox();

      assert.equal(clientEmails("amaka@example.invalid").length, 1);
      assert.match(clientEmails("amaka@example.invalid")[0].subject, /Booking dates updated — Lagos Hall/);
      assert.ok(clientEmails("amaka@example.invalid")[0].html.includes("Client reduced event to 1 day"));
      assert.ok(clientEmails("amaka@example.invalid")[0].html.includes("10,000.00")); // refund due (20,000 paid - 10,000 price)

      // 7. Refund approve + bank details + prepare + mark sent -> masked account and refund emails
      sentEmails.length = 0;
      booking = await loadBooking(venue._id, bookingId);
      rec = await getRecord(venue._id, booking);
      await saveOperation(
        venue._id,
        booking,
        {
          action: "REFUND_APPROVE",
          id: "refund-part-1",
          amount: 10000,
          reason: "Overpayment after 2-day cancellation",
          expectedRevision: rec.revision,
        },
        actor,
      );
      await drainOutbox();
      assert.equal(clientEmails("amaka@example.invalid").length, 1);
      assert.match(clientEmails("amaka@example.invalid")[0].subject, /Refund approved — Lagos Hall/);

      sentEmails.length = 0;
      rec = await getRecord(venue._id, booking);
      await manualRefundSettlement.update(venue._id, bookingId, actor, {
        action: "BANK_DETAILS",
        accountName: "Amaka Guest",
        accountNumber: "0123456789",
        bankCode: "058",
        bankName: "Guaranty Trust Bank",
        expectedRevision: rec.revision,
      });
      await drainOutbox();
      // Organiser entering client bank details shouldn't spam client before prepare; 0 client emails for BANK_DETAILS
      assert.equal(clientEmails("amaka@example.invalid").length, 0);

      sentEmails.length = 0;
      rec = await getRecord(venue._id, booking);
      await manualRefundSettlement.update(venue._id, bookingId, actor, {
        action: "PREPARE",
        refundId: "refund-part-1",
        method: "BANK_TRANSFER",
        expectedRevision: rec.revision,
      });
      await drainOutbox();
      assert.equal(clientEmails("amaka@example.invalid").length, 1);
      assert.match(clientEmails("amaka@example.invalid")[0].subject, /Refund payment being prepared — Lagos Hall/);
      assert.ok(clientEmails("amaka@example.invalid")[0].html.includes("••••6789"));
      assert.equal(clientEmails("amaka@example.invalid")[0].html.includes("0123456789"), false);

      // Attach receipt metadata directly so PAYMENT kind: REFUND can pass receipt validation cleanly
      await Operations.updateOne(
        { _id: `${venue._id}:${bookingId}`, "refunds.id": "refund-part-1" },
        { $set: { "refunds.$.receipt": { publicId: "receipt-1", format: "png", uploadedAt: new Date(), settlementId: (await getRecord(venue._id, booking)).refunds[0].settlement.id } } },
      );
      sentEmails.length = 0;
      rec = await getRecord(venue._id, booking);
      await saveOperation(
        venue._id,
        booking,
        {
          action: "PAYMENT",
          id: "pay-refund-1",
          kind: "REFUND",
          refundId: "refund-part-1",
          amount: 10000,
          method: "BANK_TRANSFER",
          reference: "REF-9988",
          reason: "Sent refund via GTB",
          expectedRevision: rec.revision,
        },
        actor,
      );
      await drainOutbox();
      assert.equal(clientEmails("amaka@example.invalid").length, 1);
      assert.match(clientEmails("amaka@example.invalid")[0].subject, /Refund sent — Lagos Hall/);
      assert.ok(clientEmails("amaka@example.invalid")[0].html.includes("REF-9988"));
      assert.ok(clientEmails("amaka@example.invalid")[0].html.includes("••••6789"));

      // 8. Upcoming unstarted booking -> reschedule & full cancellation emails
      sentEmails.length = 0;
      const d4 = futureDay(25);
      const d5 = futureDay(26);
      const upcomingId = "manual-guest-email-2";
      const vForUpcoming = await Venue.findById(venue._id).lean();
      await commitVenueUpdate(
        vForUpcoming._id,
        {
          availability: {
            ...vForUpcoming.availability,
            unavailableDates: [
              ...vForUpcoming.availability.unavailableDates,
              {
                date: new Date(`${d4}T12:00:00Z`),
                type: "MANUAL",
                bookingId: upcomingId,
                clientName: "Amaka Guest",
                clientEmail: "amaka@example.invalid",
                clientPhone: "08012345678",
                totalPrice: 10000,
                depositAmount: 10000,
                paymentStatus: "paid",
                bookingUnit: "day",
                currency: "NGN",
              },
            ],
          },
        },
        vForUpcoming.updatedAt,
        actor,
      );
      await drainOutbox();
      assert.equal(clientEmails("amaka@example.invalid").length, 1);

      sentEmails.length = 0;
      const preparedResched = await organiserReschedule.prepare(upcomingId, venue._id, [{ date: d5 }], actor);
      await organiserReschedule.commit(upcomingId, venue._id, [{ date: d5 }], actor, {
        reviewToken: preparedResched.review.reviewToken,
        reason: "Client moved event date",
      });
      await drainOutbox();
      assert.equal(clientEmails("amaka@example.invalid").length, 1);
      assert.match(clientEmails("amaka@example.invalid")[0].subject, /Booking rescheduled — Lagos Hall/);
      assert.ok(clientEmails("amaka@example.invalid")[0].html.includes("Client moved event date"));

      sentEmails.length = 0;
      const vAfterResched = await Venue.findById(venue._id).lean();
      await commitVenueUpdate(
        vAfterResched._id,
        {
          availability: {
            ...vAfterResched.availability,
            unavailableDates: vAfterResched.availability.unavailableDates.filter(
              r => r.bookingId !== upcomingId,
            ),
          },
        },
        vAfterResched.updatedAt,
        actor,
        { reason: "Event postponed indefinitely" },
      );
      await drainOutbox();
      assert.equal(clientEmails("amaka@example.invalid").length, 1);
      assert.match(clientEmails("amaka@example.invalid")[0].subject, /Booking cancelled — Lagos Hall/);
      assert.ok(clientEmails("amaka@example.invalid")[0].html.includes("Event postponed indefinitely"));
    });

    await t.test("manual booking without clientEmail runs cleanly and sends no emails", async () => {
      sentEmails.length = 0;
      const actor = await createUserDoc({ firstName: "Host", surname: "Two" });
      const venue = await createVenue(actor);
      const d1 = futureDay(15);
      const bookingId = "manual-no-email-1";
      await commitVenueUpdate(
        venue._id,
        {
          availability: {
            ...venue.availability.toObject(),
            unavailableDates: [{
              date: new Date(`${d1}T12:00:00Z`),
              type: "MANUAL",
              bookingId,
              clientName: "Walk-in Client",
              clientEmail: "",
              clientPhone: "08000000000",
              totalPrice: 10000,
              depositAmount: 0,
              paymentStatus: "pending",
              bookingUnit: "day",
              currency: "NGN",
            }],
          },
        },
        venue.updatedAt,
        actor,
      );
      const booking = await loadBooking(venue._id, bookingId);
      const rec = await getRecord(venue._id, booking);
      await saveOperation(
        venue._id,
        booking,
        {
          action: "PAYMENT",
          id: "no-email-pay-1",
          kind: "PAYMENT",
          amount: 5000,
          method: "CASH",
          expectedRevision: rec.revision,
        },
        actor,
      );
      await drainOutbox();
      assert.equal(clientEmails().length, 0);
    });

    await t.test("linked client with both customerId and clientEmail receives one rich email without duplicate notice email", async () => {
      sentEmails.length = 0;
      const actor = await createUserDoc({ firstName: "Host", surname: "Three" });
      const customerId = await createUserDoc({
        firstName: "Linked",
        surname: "Client",
        email: "linked.client@example.invalid",
      });
      const venue = await createVenue(actor);
      const d1 = futureDay(20);
      const bookingId = "manual-linked-email-1";
      await commitVenueUpdate(
        venue._id,
        {
          availability: {
            ...venue.availability.toObject(),
            unavailableDates: [{
              date: new Date(`${d1}T12:00:00Z`),
              type: "MANUAL",
              bookingId,
              clientName: "Linked Client",
              clientEmail: "linked.client@example.invalid",
              clientPhone: "08099999999",
              totalPrice: 10000,
              depositAmount: 0,
              paymentStatus: "pending",
              bookingUnit: "day",
              currency: "NGN",
            }],
          },
        },
        venue.updatedAt,
        actor,
      );
      await drainOutbox();
      sentEmails.length = 0;

      await Operations.updateOne(
        { _id: `${venue._id}:${bookingId}` },
        { $set: { customerId } },
      );

      const booking = await loadBooking(venue._id, bookingId);
      const rec = await getRecord(venue._id, booking);
      await saveOperation(
        venue._id,
        booking,
        {
          action: "PAYMENT",
          id: "linked-pay-1",
          kind: "PAYMENT",
          amount: 4000,
          method: "CASH",
          reference: "CASH-4000",
          expectedRevision: rec.revision,
        },
        actor,
      );

      const userOutbox = await Outbox.findOne({ recipient: customerId, key: { $regex: /^manual-finance:/ } }).lean();
      assert.ok(userOutbox);
      assert.deepEqual(userOutbox.channels, ["in_app", "push"]);

      await drainOutbox();
      const customerEmails = sentEmails.filter(m => m.to === "linked.client@example.invalid");
      assert.equal(customerEmails.length, 1);
      assert.match(customerEmails[0].subject, /Payment received — Lagos Hall/);
    });
  } finally {
    if (emailMock) emailMock.mock.restore();
    await mongoose.disconnect();
    if (db) await db.stop();
  }
});
