process.env.NODE_ENV = "test";
process.env.QR_SIGNING_SECRET = "listing-reports-test-secret";

const { describe, it, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const ListingReport = require("../models/client/listingReport.schema");
const Event = require("../models/client/event.schema");
const EventCenter = require("../models/client/eventCenter.schema");
const User = require("../models/client/user.schema");
const AdminAuditLog = require("../models/management/adminAuditLog.schema");
const Staff = require("../models/management/staff.schema");
const notifications = require("../services/notification/notification.service");
const geo = require("../services/management/geography.service");
const {
  submitListingReport,
  getMyListingReportStatus,
  serializeReportForAdmin,
} = require("../services/listingReport.service");
const reportsController = require("../controllers/management/reports.controller");
const geographicBoundary = require("../middleware/management/geographicBoundary");

afterEach(() => mock.restoreAll());

const makeRes = () => ({
  code: 200,
  body: null,
  status(c) {
    this.code = c;
    return this;
  },
  json(payload) {
    this.body = payload;
    return this;
  },
});

describe("Listing reports (Event & EventCenter)", () => {
  it("submits valid Event and EventCenter reports from CLIENT and MERCHANT with canonical metadata", async () => {
    const ownerId = new mongoose.Types.ObjectId();
    const reporterId = new mongoose.Types.ObjectId();
    const eventId = new mongoose.Types.ObjectId();
    const venueId = new mongoose.Types.ObjectId();
    const locId = new mongoose.Types.ObjectId();

    const createdDocs = [];
    mock.method(Event, "findOne", () => ({
      select() { return this; },
      lean: async () => ({
        _id: eventId,
        title: "Lagos Night Live",
        createdBy: ownerId,
        status: "LISTED",
        managementLocation: locId,
      }),
    }));
    mock.method(EventCenter, "findOne", () => ({
      select() { return this; },
      lean: async () => ({
        _id: venueId,
        venueName: "Emerald Hall",
        createdBy: ownerId,
        status: "LISTED",
        managementLocation: locId,
      }),
    }));
    mock.method(User, "findById", () => ({
      select() { return this; },
      lean: async () => ({
        _id: reporterId,
        firstName: "Ada",
        surname: "Okafor",
        email: "ada@example.test",
        phoneNumber: "+2348011112222",
      }),
    }));
    mock.method(ListingReport, "findOne", () => ({
      select() { return this; },
      lean: async () => null,
    }));
    mock.method(ListingReport, "distinct", async () => []);
    mock.method(ListingReport, "create", async (doc) => {
      const saved = { _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...doc };
      createdDocs.push(saved);
      return saved;
    });

    const clientResult = await submitListingReport({
      targetType: "Event",
      targetId: String(eventId),
      reasonCode: "SAFETY_HAZARD",
      description: "Blocked emergency exit near the stage.",
      reporterId: String(reporterId),
      sourceApp: "CLIENT",
      ipAddress: "127.0.0.1",
    });

    const merchantResult = await submitListingReport({
      targetType: "venue",
      targetId: String(venueId),
      reasonCode: "SCAM",
      description: "Suspected fraudulent bank transfer instructions.",
      reporterId: String(reporterId),
      sourceApp: "MERCHANT",
    });

    assert.equal(clientResult.targetType, "Event");
    assert.match(clientResult.reportNumber, /^RPT-\d{4}-/);
    assert.equal(createdDocs[0].category, "SAFETY_HAZARD");
    assert.equal(createdDocs[0].severity, "CRITICAL");
    assert.equal(createdDocs[0].sourceApp, "CLIENT");
    assert.equal(String(createdDocs[0].managementLocation), String(locId));
    assert.equal(createdDocs[0].history.length, 1);
    assert.equal(createdDocs[0].history[0].status, "OPEN");

    assert.equal(merchantResult.targetType, "EventCenter");
    assert.equal(createdDocs[1].category, "FRAUD_FAKE_LISTING");
    assert.equal(createdDocs[1].severity, "HIGH");
    assert.equal(createdDocs[1].sourceApp, "MERCHANT");
    assert.equal(createdDocs[1].reporterSnapshot.role, "Merchant Partner");
  });

  it("rejects invalid inputs, draft/missing listings, self-reports, and duplicates", async () => {
    const ownerId = new mongoose.Types.ObjectId();
    const reporterId = new mongoose.Types.ObjectId();
    const eventId = new mongoose.Types.ObjectId();

    await assert.rejects(
      () => submitListingReport({ targetType: "Bogus", targetId: String(eventId), reasonCode: "SCAM", reporterId: String(reporterId) }),
      (e) => e.status === 400,
    );
    await assert.rejects(
      () => submitListingReport({ targetType: "Event", targetId: "not-an-id", reasonCode: "SCAM", reporterId: String(reporterId) }),
      (e) => e.status === 400,
    );
    await assert.rejects(
      () => submitListingReport({ targetType: "Event", targetId: String(eventId), reasonCode: "INVALID_REASON", reporterId: String(reporterId) }),
      (e) => e.status === 400,
    );
    await assert.rejects(
      () => submitListingReport({ targetType: "Event", targetId: String(eventId), reasonCode: "OTHER", description: "short", reporterId: String(reporterId) }),
      (e) => e.status === 400,
    );
    await assert.rejects(
      () => submitListingReport({ targetType: "Event", targetId: String(eventId), reasonCode: "SCAM", description: "x".repeat(2001), reporterId: String(reporterId) }),
      (e) => e.status === 400,
    );

    // Draft target returns 404
    mock.method(Event, "findOne", () => ({
      select() { return this; },
      lean: async () => ({ _id: eventId, title: "Draft Event", createdBy: ownerId, status: "IN_PROGRESS" }),
    }));
    await assert.rejects(
      () => submitListingReport({ targetType: "Event", targetId: String(eventId), reasonCode: "SCAM", reporterId: String(reporterId) }),
      (e) => e.status === 404,
    );

    // Self-report returns 400
    mock.restoreAll();
    mock.method(Event, "findOne", () => ({
      select() { return this; },
      lean: async () => ({ _id: eventId, title: "My Event", createdBy: ownerId, status: "LISTED" }),
    }));
    await assert.rejects(
      () => submitListingReport({ targetType: "Event", targetId: String(eventId), reasonCode: "SCAM", reporterId: String(ownerId) }),
      (e) => e.status === 400,
    );

    // Duplicate active/24h report returns 409 with existingReport metadata
    mock.method(ListingReport, "findOne", () => ({
      select() { return this; },
      lean: async () => ({
        _id: new mongoose.Types.ObjectId(),
        reportNumber: "RPT-2026-000001",
        status: "OPEN",
        reasonCode: "SCAM",
        reasonLabel: "It's a scam",
        createdAt: new Date("2026-12-21T10:00:00.000Z"),
      }),
    }));
    await assert.rejects(
      () => submitListingReport({ targetType: "Event", targetId: String(eventId), reasonCode: "SCAM", reporterId: String(reporterId) }),
      (e) => e.status === 409 && e.existingReport?.reportNumber === "RPT-2026-000001",
    );
  });

  it("returns active report status via getMyListingReportStatus", async () => {
    const reporterId = new mongoose.Types.ObjectId();
    const venueId = new mongoose.Types.ObjectId();

    mock.method(ListingReport, "findOne", () => ({
      sort() { return this; },
      select() { return this; },
      lean: async () => null,
    }));
    const none = await getMyListingReportStatus({
      targetType: "EventCenter",
      targetId: String(venueId),
      reporterId: String(reporterId),
    });
    assert.deepEqual(none, { reported: false, report: null });

    mock.restoreAll();
    const createdAt = new Date("2026-12-21T11:00:00.000Z");
    mock.method(ListingReport, "findOne", () => ({
      sort() { return this; },
      select() { return this; },
      lean: async () => ({
        reportNumber: "RPT-2026-000042",
        status: "INVESTIGATING",
        reasonCode: "SAFETY_HAZARD",
        reasonLabel: "Safety or security hazard",
        createdAt,
      }),
    }));
    const found = await getMyListingReportStatus({
      targetType: "EventCenter",
      targetId: String(venueId),
      reporterId: String(reporterId),
    });
    assert.equal(found.reported, true);
    assert.equal(found.report.reportNumber, "RPT-2026-000042");
    assert.equal(found.report.status, "INVESTIGATING");
  });

  it("supports status=ACTIVE and targetId filters in listReports and allows /reports through geographicBoundary", async () => {
    const targetId = new mongoose.Types.ObjectId();
    const capturedQueries = [];

    mock.method(geo, "recordFilter", async () => ({}));
    mock.method(ListingReport, "find", (query) => {
      capturedQueries.push(query);
      return {
        sort() { return this; },
        skip() { return this; },
        limit() { return this; },
        lean: async () => [
          {
            _id: new mongoose.Types.ObjectId(),
            reportNumber: "RPT-2026-000077",
            category: "SAFETY_HAZARD",
            reasonCode: "SAFETY_HAZARD",
            reasonLabel: "Safety or security hazard",
            severity: "CRITICAL",
            status: "INVESTIGATING",
            sourceApp: "CLIENT",
            reporterSnapshot: { name: "Ada", email: "ada@example.test", role: "Munasaba User" },
            targetType: "EventCenter",
            targetId,
            targetName: "Grand Hall",
            createdAt: new Date(),
          },
        ],
      };
    });
    mock.method(ListingReport, "countDocuments", async () => 1);
    mock.method(ListingReport, "aggregate", async () => [{ _id: targetId, count: 3 }]);

    const res = makeRes();
    await reportsController.listReports(
      {
        query: { status: "ACTIVE", targetId: String(targetId), page: "1" },
        user: { id: String(new mongoose.Types.ObjectId()), roles: ["moderator"] },
        managementStaff: { _id: new mongoose.Types.ObjectId(), roles: ["moderator"], geographicAccess: { mode: "global", grants: [] } },
      },
      res,
      (err) => { throw err; },
    );
    assert.equal(res.code, 200);
    assert.deepEqual(capturedQueries[0].status, { $in: ["OPEN", "INVESTIGATING"] });
    assert.equal(String(capturedQueries[0].targetId), String(targetId));
    assert.equal(res.body.data.incidents[0].relatedReportsCount, 3);

    // geographicBoundary must permit /reports and /reports/:id for scoped/restricted moderators
    let passedRoot = false;
    let passedDetail = false;
    const scopedStaff = { roles: ["moderator"], geographicAccess: { mode: "scoped", grants: [] }, dataRestrictions: ["attendee_pii"] };
    geographicBoundary({ path: "/reports", managementStaff: scopedStaff }, makeRes(), () => { passedRoot = true; });
    geographicBoundary({ path: "/reports/123", managementStaff: scopedStaff }, makeRes(), () => { passedDetail = true; });
    assert.equal(passedRoot, true);
    assert.equal(passedDetail, true);
  });

  it("auto-escalates severity to HIGH when 3+ unique reporters report the same listing", async () => {
    const ownerId = new mongoose.Types.ObjectId();
    const reporterId = new mongoose.Types.ObjectId();
    const venueId = new mongoose.Types.ObjectId();

    mock.method(EventCenter, "findOne", () => ({
      select() { return this; },
      lean: async () => ({ _id: venueId, venueName: "Test Hall", createdBy: ownerId, status: "LISTED" }),
    }));
    mock.method(User, "findById", () => ({
      select() { return this; },
      lean: async () => ({ _id: reporterId, firstName: "Tolu", surname: "Bello", email: "tolu@example.test" }),
    }));
    mock.method(ListingReport, "findOne", () => ({
      select() { return this; },
      lean: async () => null,
    }));
    mock.method(ListingReport, "distinct", async () => [
      new mongoose.Types.ObjectId(),
      new mongoose.Types.ObjectId(),
    ]);

    let escalatedUpdate = null;
    mock.method(ListingReport, "updateMany", async (filter, update) => {
      escalatedUpdate = { filter, update };
      return { modifiedCount: 2 };
    });

    let createdDoc = null;
    mock.method(ListingReport, "create", async (doc) => {
      createdDoc = doc;
      return { _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...doc };
    });

    await submitListingReport({
      targetType: "EventCenter",
      targetId: String(venueId),
      reasonCode: "INACCURATE",
      description: "Wrong address shown.",
      reporterId: String(reporterId),
      sourceApp: "CLIENT",
    });

    assert.equal(createdDoc.severity, "HIGH");
    assert.ok(escalatedUpdate);
    assert.deepEqual(escalatedUpdate.update, { $set: { severity: "HIGH" } });
  });

  it("masks reporter PII when restricted, requires notes when closing, audits updates, and suspends reported listing", async () => {
    const reportId = new mongoose.Types.ObjectId();
    const adminId = new mongoose.Types.ObjectId();
    const venueId = new mongoose.Types.ObjectId();
    const ownerId = new mongoose.Types.ObjectId();

    const masked = serializeReportForAdmin(
      {
        _id: reportId,
        reportNumber: "RPT-2026-000010",
        category: "FRAUD_FAKE_LISTING",
        reasonCode: "SCAM",
        reasonLabel: "It's a scam",
        severity: "HIGH",
        status: "OPEN",
        sourceApp: "CLIENT",
        reporterSnapshot: { name: "Ada", email: "ada@example.test", phone: "0801234", role: "Munasaba User" },
        targetType: "EventCenter",
        targetId: venueId,
        targetName: "Fake Hall",
        createdAt: new Date(),
      },
      { maskPii: true },
    );
    assert.equal(masked.reporter.email, "[Restricted]");
    assert.equal(masked.reporter.phone, "[Restricted]");

    const reportDoc = {
      _id: reportId,
      reportNumber: "RPT-2026-000010",
      targetType: "EventCenter",
      targetId: venueId,
      targetName: "Fake Hall",
      severity: "HIGH",
      status: "OPEN",
      adminNotes: "",
      resolutionAction: "",
      reporterSnapshot: { name: "Ada", email: "ada@example.test", phone: "0801234", role: "Munasaba User" },
      history: [],
      save: async () => reportDoc,
    };

    mock.method(geo, "recordFilter", async () => ({}));
    mock.method(ListingReport, "findOne", async () => reportDoc);
    mock.method(Staff, "findById", () => ({
      select() { return this; },
      lean: async () => ({ _id: adminId, firstName: "Mod", surname: "One", email: "mod@munasaba.test", roles: ["moderator"] }),
    }));
    const auditLogs = [];
    mock.method(AdminAuditLog, "create", async (payload) => {
      auditLogs.push(payload);
      return payload;
    });

    // Closing without notes or resolution must fail with 400
    const badRes = makeRes();
    await reportsController.updateReport(
      {
        params: { id: String(reportId) },
        body: { status: "DISMISSED", adminNotes: "", resolutionAction: "" },
        user: { id: String(adminId), roles: ["moderator"] },
        managementStaff: { _id: adminId, firstName: "Mod", surname: "One", roles: ["moderator"], geographicAccess: { mode: "global", grants: [] } },
      },
      badRes,
      (err) => { throw err; },
    );
    assert.equal(badRes.code, 400);

    // Valid status transition writes audit log
    const okRes = makeRes();
    await reportsController.updateReport(
      {
        params: { id: String(reportId) },
        body: { status: "INVESTIGATING", adminNotes: "Checking venue ownership documents." },
        user: { id: String(adminId), roles: ["moderator"] },
        managementStaff: { _id: adminId, firstName: "Mod", surname: "One", roles: ["moderator"], geographicAccess: { mode: "global", grants: [] } },
      },
      okRes,
      (err) => { throw err; },
    );
    assert.equal(okRes.code, 200);
    assert.equal(reportDoc.status, "INVESTIGATING");
    assert.equal(auditLogs.length, 1);
    assert.equal(auditLogs[0].action, "LISTING_REPORT_UPDATED");
    assert.equal(auditLogs[0].targetType, "ListingReport");

    // Suspending listing unlists venue, marks report ACTIONED, notifies owner, and logs audit
    const venueDoc = {
      _id: venueId,
      venueName: "Fake Hall",
      createdBy: ownerId,
      status: "LISTED",
      moderation: { status: "APPROVED", history: [] },
      save: async () => venueDoc,
    };
    mock.method(EventCenter, "findById", async () => venueDoc);
    let notifiedPayload = null;
    mock.method(notifications, "dispatchNotification", async (payload) => {
      notifiedPayload = payload;
    });

    const suspendRes = makeRes();
    await reportsController.suspendReportedListing(
      {
        params: { id: String(reportId) },
        body: { reason: "Confirmed fraudulent listing photos." },
        user: { id: String(adminId), roles: ["moderator"] },
        managementStaff: { _id: adminId, firstName: "Mod", surname: "One", roles: ["moderator"], geographicAccess: { mode: "global", grants: [] } },
      },
      suspendRes,
      (err) => { throw err; },
    );
    assert.equal(suspendRes.code, 200);
    assert.equal(venueDoc.status, "UNLISTED");
    assert.equal(venueDoc.moderation.status, "UNLISTED");
    assert.equal(venueDoc.moderation.history.length, 1);
    assert.equal(reportDoc.status, "ACTIONED");
    assert.equal(auditLogs.length, 2);
    assert.equal(auditLogs[1].action, "LISTING_SUSPENDED_FROM_REPORT");
    assert.equal(notifiedPayload.recipient, String(ownerId));
  });
});
