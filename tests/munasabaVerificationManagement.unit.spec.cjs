process.env.NODE_ENV = "test";
process.env.QR_SIGNING_SECRET = "test-only-secret";

const { test, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const Event = require("../models/client/event.schema");
const EventCenter = require("../models/client/eventCenter.schema");
const EventRefund = require("../models/client/eventRefund.schema");
const EventCenterRefund = require("../models/client/eventCenterRefund.schema");
const User = require("../models/client/user.schema");
const AdminAuditLog = require("../models/management/adminAuditLog.schema");
const cloudinary = require("../utils/cloudinary");
const geo = require("../services/management/geography.service");
const notificationService = require("../services/notification");
const {
  decodeVerificationFileBase64,
  MAX_ATTACHMENT_BYTES,
} = require("../services/management/verificationAttachment.service");
const {
  listVerificationRequests,
  getVerificationDetails,
  updateMeetingAndDossier,
  uploadVerificationDossierAttachment,
  getVerificationAttachmentUrl,
  deleteVerificationDossierAttachment,
  decideVerification,
} = require("../controllers/management/munasabaVerification.controller");
const {
  uploadOrganiserVerificationAttachment,
  getOrganiserVerificationAttachmentUrl,
  deleteOrganiserVerificationAttachment,
} = require("../controllers/client/munasabaVerification.controller");

afterEach(() => mock.restoreAll());

function createRes() {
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

function makeQuery(result) {
  const q = {
    select: () => q,
    populate: () => q,
    sort: () => q,
    limit: () => q,
    lean: async () => result,
    then: (resolve, reject) => Promise.resolve(result).then(resolve, reject),
  };
  return q;
}

const VALID_PNG_BASE64 =
  "data:image/png;base64," +
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]).toString("base64");
const VALID_JPEG_BASE64 =
  "data:image/jpeg;base64," +
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64");
const VALID_WEBP_BASE64 =
  "data:image/webp;base64," +
  Buffer.from("RIFF\x24\x00\x00\x00WEBP", "ascii").toString("base64");
const VALID_PDF_BASE64 =
  "data:application/pdf;base64," +
  Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n", "ascii").toString("base64");

test("decodeVerificationFileBase64 accepts JPEG, PNG, WebP, and PDF and rejects invalid or oversized inputs", () => {
  assert.equal(decodeVerificationFileBase64(VALID_PNG_BASE64).format, "png");
  assert.equal(decodeVerificationFileBase64(VALID_PNG_BASE64).resourceType, "image");
  assert.equal(decodeVerificationFileBase64(VALID_JPEG_BASE64).format, "jpeg");
  assert.equal(decodeVerificationFileBase64(VALID_WEBP_BASE64).format, "webp");
  const pdf = decodeVerificationFileBase64(VALID_PDF_BASE64);
  assert.equal(pdf.format, "pdf");
  assert.equal(pdf.resourceType, "raw");
  assert.equal(pdf.mimeType, "application/pdf");

  assert.throws(
    () => decodeVerificationFileBase64("data:text/plain;base64," + Buffer.from("hello").toString("base64")),
    (err) => err.statusCode === 400,
  );
  assert.throws(
    () => decodeVerificationFileBase64("not-valid-base64!!!"),
    (err) => err.statusCode === 400,
  );
  const oversized = Buffer.alloc(MAX_ATTACHMENT_BYTES + 64, 0);
  oversized[0] = 0x25; oversized[1] = 0x50; oversized[2] = 0x44; oversized[3] = 0x46; oversized[4] = 0x2d;
  assert.throws(
    () => decodeVerificationFileBase64("data:application/pdf;base64," + oversized.toString("base64")),
    (err) => err.statusCode === 400,
  );
});

test("listVerificationRequests excludes NONE by default, includes NONE with includeUnrequested=true or status=NONE, and excludes archived listings", async () => {
  const capturedEventFilters = [];
  mock.method(geo, "recordFilter", async () => ({}));
  mock.method(Event, "find", (filter) => {
    capturedEventFilters.push(filter);
    return makeQuery([]);
  });
  mock.method(Event, "countDocuments", async () => 0);
  mock.method(EventCenter, "find", () => makeQuery([]));
  mock.method(EventCenter, "countDocuments", async () => 0);

  // Default: excludes NONE, requires archivedAt: null
  const res1 = createRes();
  await listVerificationRequests({ query: { type: "event" }, headers: {}, managementStaff: { roles: ["super_admin"] } }, res1);
  assert.equal(res1.statusCode, 200);
  const f1 = JSON.stringify(capturedEventFilters[0]);
  assert.ok(f1.includes('"archivedAt":null'));
  assert.ok(f1.includes('"munasabaVerification.status":{"$in":["REQUESTED"'));

  // includeUnrequested=true: no status restriction, still archivedAt: null
  const res2 = createRes();
  await listVerificationRequests(
    { query: { type: "event", includeUnrequested: "true" }, headers: {}, managementStaff: { roles: ["super_admin"] } },
    res2,
  );
  assert.equal(res2.statusCode, 200);
  const f2 = JSON.stringify(capturedEventFilters[1]);
  assert.ok(f2.includes('"archivedAt":null'));
  assert.ok(!f2.includes("munasabaVerification.status"));

  // status=NONE: matches NONE / missing / null
  const res3 = createRes();
  await listVerificationRequests(
    { query: { type: "event", status: "NONE" }, headers: {}, managementStaff: { roles: ["super_admin"] } },
    res3,
  );
  assert.equal(res3.statusCode, 200);
  const f3 = JSON.stringify(capturedEventFilters[2]);
  assert.ok(f3.includes('"archivedAt":null'));
  assert.ok(f3.includes('"munasabaVerification.status":"NONE"'));

  // status=PENDING_ACTION: matches REQUESTED, MEETING_SCHEDULED, UNDER_REVIEW
  const res4 = createRes();
  await listVerificationRequests(
    { query: { type: "event", status: "PENDING_ACTION" }, headers: {}, managementStaff: { roles: ["super_admin"] } },
    res4,
  );
  assert.equal(res4.statusCode, 200);
  const f4 = JSON.stringify(capturedEventFilters[3]);
  assert.ok(f4.includes('"munasabaVerification.status":{"$in":["REQUESTED","MEETING_SCHEDULED","UNDER_REVIEW"]}'));
});

test("uploadVerificationDossierAttachment validates label, uploads, transitions NONE -> UNDER_REVIEW, and cleans up on DB failure", async () => {
  const eventId = String(new mongoose.Types.ObjectId());
  const staffId = new mongoose.Types.ObjectId();

  mock.method(geo, "recordFilter", async () => ({}));
  mock.method(cloudinary, "config", () => ({
    cloud_name: "demo",
    api_key: "key",
    api_secret: "secret",
  }));
  mock.method(AdminAuditLog, "create", async () => ({}));

  // Missing label -> 400
  const badRes = createRes();
  await uploadVerificationDossierAttachment(
    {
      params: { type: "event", id: eventId },
      body: { label: "   ", fileBase64: VALID_PDF_BASE64 },
      headers: {},
      managementStaff: { _id: staffId, roles: ["moderator"] },
    },
    badRes,
  );
  assert.equal(badRes.statusCode, 400);

  // Successful upload transitions NONE -> UNDER_REVIEW
  mock.method(Event, "findOne", () =>
    makeQuery({
      _id: eventId,
      munasabaVerification: { status: "NONE", dossier: { attachments: [] } },
    }),
  );
  mock.method(cloudinary.uploader, "upload", async (_uri, opts) => ({
    public_id: opts.public_id,
    format: "pdf",
  }));
  let savedUpdate = null;
  mock.method(Event, "findByIdAndUpdate", async (_id, update) => {
    savedUpdate = update;
    return { _id: eventId };
  });

  const okRes = createRes();
  await uploadVerificationDossierAttachment(
    {
      params: { type: "event", id: eventId },
      body: { label: "Event Permit", fileBase64: VALID_PDF_BASE64 },
      headers: {},
      managementStaff: { _id: staffId, roles: ["moderator"] },
    },
    okRes,
  );
  assert.equal(okRes.statusCode, 201);
  assert.equal(okRes.body.data.status, "UNDER_REVIEW");
  assert.equal(okRes.body.data.attachment.label, "Event Permit");
  assert.equal(okRes.body.data.attachment.format, "pdf");
  assert.equal(savedUpdate.$set["munasabaVerification.status"], "UNDER_REVIEW");

  // DB failure triggers Cloudinary cleanup
  const destroyed = [];
  mock.method(cloudinary.uploader, "destroy", async (publicId, opts) => {
    destroyed.push({ publicId, opts });
    return { result: "ok" };
  });
  mock.method(Event, "findByIdAndUpdate", async () => {
    throw new Error("DB write failed");
  });
  const failRes = createRes();
  await uploadVerificationDossierAttachment(
    {
      params: { type: "event", id: eventId },
      body: { label: "CAC Certificate", fileBase64: VALID_PDF_BASE64 },
      headers: {},
      managementStaff: { _id: staffId, roles: ["moderator"] },
    },
    failRes,
  );
  assert.equal(failRes.statusCode, 500);
  assert.equal(destroyed.length, 1);
  assert.equal(destroyed[0].opts.resource_type, "raw");
  assert.equal(destroyed[0].opts.type, "authenticated");
});

test("getVerificationAttachmentUrl returns signed URL and deleteVerificationDossierAttachment removes & destroys asset", async () => {
  const venueId = String(new mongoose.Types.ObjectId());
  const attId = "att-123";
  const att = {
    attachmentId: attId,
    label: "Venue Lease",
    publicId: "munasaba-verification/abc.pdf",
    format: "pdf",
    resourceType: "raw",
    mimeType: "application/pdf",
    uploadedAt: new Date("2026-12-01T10:00:00Z"),
  };

  mock.method(geo, "recordFilter", async () => ({}));
  mock.method(EventCenter, "findOne", () =>
    makeQuery({
      _id: venueId,
      munasabaVerification: { status: "UNDER_REVIEW", dossier: { attachments: [att] } },
    }),
  );
  mock.method(cloudinary.utils, "private_download_url", (pubId, format, opts) =>
    `https://signed.cloudinary.test/${opts.resource_type}/${pubId}.${format}`,
  );

  const viewRes = createRes();
  await getVerificationAttachmentUrl(
    {
      params: { type: "event-center", id: venueId, attachmentId: attId },
      headers: {},
      managementStaff: { roles: ["moderator"] },
    },
    viewRes,
  );
  assert.equal(viewRes.statusCode, 200);
  assert.match(viewRes.body.data.url, /^https:\/\/signed\.cloudinary\.test\/raw\//);

  let pullUpdate = null;
  mock.method(EventCenter, "findByIdAndUpdate", async (_id, update) => {
    pullUpdate = update;
    return {};
  });
  const destroyed = [];
  mock.method(cloudinary.uploader, "destroy", async (publicId, opts) => {
    destroyed.push({ publicId, opts });
    return { result: "ok" };
  });
  mock.method(AdminAuditLog, "create", async () => ({}));

  const delRes = createRes();
  await deleteVerificationDossierAttachment(
    {
      params: { type: "event-center", id: venueId, attachmentId: attId },
      headers: {},
      managementStaff: { _id: new mongoose.Types.ObjectId(), roles: ["moderator"] },
    },
    delRes,
  );
  assert.equal(delRes.statusCode, 200);
  assert.deepEqual(pullUpdate.$pull["munasabaVerification.dossier.attachments"], {
    attachmentId: attId,
  });
  assert.equal(destroyed.length, 1);
  assert.equal(destroyed[0].publicId, att.publicId);
});

test("regional geo scope is enforced on getVerificationDetails and uploadVerificationDossierAttachment", async () => {
  const eventId = String(new mongoose.Types.ObjectId());
  const queries = [];
  mock.method(geo, "recordFilter", async () => ({ "managementLocation.city": "Abuja" }));
  mock.method(Event, "findOne", (filter) => {
    queries.push(filter);
    return makeQuery(null);
  });

  const detailRes = createRes();
  await getVerificationDetails(
    {
      params: { type: "event", id: eventId },
      headers: {},
      managementStaff: { roles: ["moderator"], geographicAccess: { mode: "scoped" } },
    },
    detailRes,
  );
  assert.equal(detailRes.statusCode, 404);
  assert.ok(JSON.stringify(queries[0]).includes('"managementLocation.city":"Abuja"'));

  const uploadRes = createRes();
  await uploadVerificationDossierAttachment(
    {
      params: { type: "event", id: eventId },
      body: { label: "CAC Certificate", fileBase64: VALID_PDF_BASE64 },
      headers: {},
      managementStaff: { roles: ["moderator"], geographicAccess: { mode: "scoped" } },
    },
    uploadRes,
  );
  assert.equal(uploadRes.statusCode, 404);
  assert.ok(JSON.stringify(queries[1]).includes('"managementLocation.city":"Abuja"'));
});

test("decideVerification notifies organiser with targetRole=organiser and screen=MunasabaVerification", async () => {
  const venueId = String(new mongoose.Types.ObjectId());
  const ownerId = new mongoose.Types.ObjectId();
  const staffId = new mongoose.Types.ObjectId();

  mock.method(geo, "recordFilter", async () => ({}));
  mock.method(EventCenter, "findOne", () =>
    makeQuery({
      _id: venueId,
      venueName: "Emerald Hall",
      createdBy: ownerId,
      munasabaVerification: { status: "UNDER_REVIEW" },
    }),
  );
  mock.method(User, "findById", () =>
    makeQuery({ isIdentityVerified: true, vendorAccountCode: "ACCT_123" }),
  );
  mock.method(EventRefund, "find", () => makeQuery([]));
  mock.method(EventCenterRefund, "find", () => makeQuery([]));
  mock.method(EventCenter, "findByIdAndUpdate", () =>
    makeQuery({ munasabaVerification: { status: "VERIFIED" } }),
  );
  mock.method(AdminAuditLog, "create", async () => ({}));

  const dispatched = [];
  mock.method(notificationService, "dispatchNotification", async (payload) => {
    dispatched.push(payload);
    return payload;
  });

  const res = createRes();
  await decideVerification(
    {
      params: { type: "event-center", id: venueId },
      body: { decision: "VERIFY" },
      headers: {},
      managementStaff: { _id: staffId, roles: ["super_admin"] },
    },
    res,
  );
  assert.equal(res.statusCode, 200);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].targetRole, "organiser");
  assert.equal(dispatched[0].data.screen, "MunasabaVerification");
  assert.equal(dispatched[0].data.listingType, "event-center");
  assert.equal(dispatched[0].data.listingId, venueId);
});

test("updateMeetingAndDossier notifies organiser on schedule, reschedule, and UNDER_REVIEW transition", async () => {
  const eventId = String(new mongoose.Types.ObjectId());
  const ownerId = new mongoose.Types.ObjectId();
  const staffId = new mongoose.Types.ObjectId();

  mock.method(geo, "recordFilter", async () => ({}));
  mock.method(AdminAuditLog, "create", async () => ({}));
  const dispatched = [];
  mock.method(notificationService, "dispatchNotification", async (payload) => {
    dispatched.push(payload);
    return payload;
  });

  // 1. REQUESTED -> MEETING_SCHEDULED
  mock.method(Event, "findOne", () =>
    makeQuery({
      _id: eventId,
      title: "Eid Durbar",
      createdBy: ownerId,
      munasabaVerification: { status: "REQUESTED", meeting: {} },
    }),
  );
  mock.method(Event, "findByIdAndUpdate", () =>
    makeQuery({
      munasabaVerification: {
        status: "MEETING_SCHEDULED",
        meeting: {
          scheduledAt: new Date("2026-12-30T10:00:00.000Z"),
          mode: "VIDEO",
          location: "https://meet.example/durbar",
        },
      },
    }),
  );

  const res1 = createRes();
  await updateMeetingAndDossier(
    {
      params: { type: "event", id: eventId },
      body: {
        meeting: {
          scheduledAt: "2026-12-30T10:00:00.000Z",
          mode: "VIDEO",
          location: "https://meet.example/durbar",
        },
      },
      headers: {},
      managementStaff: { _id: staffId, roles: ["moderator"] },
    },
    res1,
  );
  assert.equal(res1.statusCode, 200);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].title, "Verification meeting scheduled");
  assert.equal(dispatched[0].data.screen, "MunasabaVerification");

  // 2. Reschedule notifies "Verification meeting updated"
  mock.method(Event, "findOne", () =>
    makeQuery({
      _id: eventId,
      title: "Eid Durbar",
      createdBy: ownerId,
      munasabaVerification: {
        status: "MEETING_SCHEDULED",
        meeting: {
          scheduledAt: new Date("2026-12-30T10:00:00.000Z"),
          mode: "VIDEO",
        },
      },
    }),
  );
  mock.method(Event, "findByIdAndUpdate", () =>
    makeQuery({
      munasabaVerification: {
        status: "MEETING_SCHEDULED",
        meeting: {
          scheduledAt: new Date("2026-12-31T14:00:00.000Z"),
          mode: "IN_PERSON",
          location: "Abuja Office",
        },
      },
    }),
  );

  const res2 = createRes();
  await updateMeetingAndDossier(
    {
      params: { type: "event", id: eventId },
      body: {
        meeting: {
          scheduledAt: "2026-12-31T14:00:00.000Z",
          mode: "IN_PERSON",
          location: "Abuja Office",
        },
      },
      headers: {},
      managementStaff: { _id: staffId, roles: ["moderator"] },
    },
    res2,
  );
  assert.equal(res2.statusCode, 200);
  assert.equal(dispatched.length, 2);
  assert.equal(dispatched[1].title, "Verification meeting updated");

  // 3. MEETING_SCHEDULED -> UNDER_REVIEW
  mock.method(Event, "findByIdAndUpdate", () =>
    makeQuery({
      munasabaVerification: {
        status: "UNDER_REVIEW",
        meeting: { completedAt: new Date("2026-12-31T15:00:00.000Z") },
      },
    }),
  );

  const res3 = createRes();
  await updateMeetingAndDossier(
    {
      params: { type: "event", id: eventId },
      body: {
        meeting: { completedAt: "2026-12-31T15:00:00.000Z" },
      },
      headers: {},
      managementStaff: { _id: staffId, roles: ["moderator"] },
    },
    res3,
  );
  assert.equal(res3.statusCode, 200);
  assert.equal(dispatched.length, 3);
  assert.equal(dispatched[2].title, "Verification under review");
});

test("decideVerification blocks approval when organiser has overdue or disputed refund obligations", async () => {
  const eventId = String(new mongoose.Types.ObjectId());
  const ownerId = new mongoose.Types.ObjectId();
  const staffId = new mongoose.Types.ObjectId();

  mock.method(geo, "recordFilter", async () => ({}));
  mock.method(Event, "findOne", () =>
    makeQuery({
      _id: eventId,
      title: "Blocked Event",
      createdBy: ownerId,
      munasabaVerification: { status: "UNDER_REVIEW" },
    }),
  );
  mock.method(User, "findById", () =>
    makeQuery({ isIdentityVerified: true, vendorAccountCode: "ACCT_123" }),
  );
  mock.method(EventRefund, "find", () =>
    makeQuery([{ amountMinor: 500000, currency: "NGN", status: "OVERDUE", markedPaidAt: null }]),
  );
  mock.method(EventCenterRefund, "find", () =>
    makeQuery([{ amountMinor: 200000, sentMinor: 0, currency: "NGN", status: "DISPUTED", markedPaidAt: null }]),
  );
  let updateCalled = false;
  mock.method(Event, "findByIdAndUpdate", async () => {
    updateCalled = true;
    return {};
  });

  const res = createRes();
  await decideVerification(
    {
      params: { type: "event", id: eventId },
      body: { decision: "VERIFY" },
      headers: {},
      managementStaff: { _id: staffId, roles: ["super_admin"] },
    },
    res,
  );
  assert.equal(res.statusCode, 409);
  assert.equal(updateCalled, false);
  assert.match(res.body.message, /2 overdue or disputed refund obligations/i);
});

test("organiser attachment endpoints enforce ownership, Staff/User isolation, and VERIFIED lock", async () => {
  const eventId = String(new mongoose.Types.ObjectId());
  const ownerId = new mongoose.Types.ObjectId();
  const otherId = new mongoose.Types.ObjectId();

  mock.method(cloudinary, "config", () => ({
    cloud_name: "demo",
    api_key: "key",
    api_secret: "secret",
  }));
  mock.method(cloudinary.uploader, "upload", async (_uri, opts) => ({
    public_id: opts.public_id,
    format: "png",
  }));
  mock.method(cloudinary.utils, "private_download_url", (pubId, format) =>
    `https://signed.cloudinary.test/image/${pubId}.${format}`,
  );
  const destroyed = [];
  mock.method(cloudinary.uploader, "destroy", async (pubId) => {
    destroyed.push(pubId);
    return { result: "ok" };
  });

  // Non-owner upload -> 403
  mock.method(Event, "findById", () =>
    makeQuery({
      _id: eventId,
      createdBy: ownerId,
      munasabaVerification: { status: "REQUESTED", dossier: { attachments: [] } },
    }),
  );
  const nonOwnerRes = createRes();
  await uploadOrganiserVerificationAttachment(
    {
      params: { type: "event", id: eventId },
      body: { label: "CAC Certificate", fileBase64: VALID_PNG_BASE64 },
      user: { id: String(otherId) },
    },
    nonOwnerRes,
  );
  assert.equal(nonOwnerRes.statusCode, 403);

  // Owner upload succeeds with uploadedByModel = "User"
  mock.method(User, "findById", () => makeQuery({ isIdentityVerified: true }));
  let savedAttachment = null;
  mock.method(Event, "findByIdAndUpdate", async (_id, update) => {
    if (update.$push?.["munasabaVerification.dossier.attachments"]) {
      savedAttachment = update.$push["munasabaVerification.dossier.attachments"];
    }
    return {};
  });
  const okRes = createRes();
  await uploadOrganiserVerificationAttachment(
    {
      params: { type: "event", id: eventId },
      body: { label: "CAC Certificate", fileBase64: VALID_PNG_BASE64 },
      user: { id: String(ownerId) },
    },
    okRes,
  );
  assert.equal(okRes.statusCode, 201);
  assert.equal(savedAttachment.uploadedByModel, "User");
  assert.equal(okRes.body.data.attachment.uploadedByModel, "User");
  assert.equal(okRes.body.data.attachment.publicId, undefined);

  // Organiser can view own attachment, blocked from viewing Staff attachment
  const staffAtt = {
    attachmentId: "staff-att",
    label: "Internal Notes Scan",
    publicId: "munasaba-verification/staff.png",
    format: "png",
    resourceType: "image",
    uploadedByModel: "Staff",
  };
  mock.method(Event, "findById", () =>
    makeQuery({
      _id: eventId,
      createdBy: ownerId,
      munasabaVerification: { status: "UNDER_REVIEW", dossier: { attachments: [savedAttachment, staffAtt] } },
    }),
  );

  const viewOwnRes = createRes();
  await getOrganiserVerificationAttachmentUrl(
    {
      params: { type: "event", id: eventId, attachmentId: savedAttachment.attachmentId },
      user: { id: String(ownerId) },
    },
    viewOwnRes,
  );
  assert.equal(viewOwnRes.statusCode, 200);
  assert.match(viewOwnRes.body.data.url, /^https:\/\/signed\.cloudinary\.test\/image\//);

  const viewStaffRes = createRes();
  await getOrganiserVerificationAttachmentUrl(
    {
      params: { type: "event", id: eventId, attachmentId: "staff-att" },
      user: { id: String(ownerId) },
    },
    viewStaffRes,
  );
  assert.equal(viewStaffRes.statusCode, 403);

  // Organiser cannot delete Staff attachment -> 403
  const delStaffRes = createRes();
  await deleteOrganiserVerificationAttachment(
    {
      params: { type: "event", id: eventId, attachmentId: "staff-att" },
      user: { id: String(ownerId) },
    },
    delStaffRes,
  );
  assert.equal(delStaffRes.statusCode, 403);

  // Organiser can delete own attachment while not VERIFIED
  const delOwnRes = createRes();
  await deleteOrganiserVerificationAttachment(
    {
      params: { type: "event", id: eventId, attachmentId: savedAttachment.attachmentId },
      user: { id: String(ownerId) },
    },
    delOwnRes,
  );
  assert.equal(delOwnRes.statusCode, 200);
  assert.equal(destroyed.length, 1);

  // Cannot delete after VERIFIED -> 409
  mock.method(Event, "findById", () =>
    makeQuery({
      _id: eventId,
      createdBy: ownerId,
      munasabaVerification: { status: "VERIFIED", dossier: { attachments: [savedAttachment] } },
    }),
  );
  const delVerifiedRes = createRes();
  await deleteOrganiserVerificationAttachment(
    {
      params: { type: "event", id: eventId, attachmentId: savedAttachment.attachmentId },
      user: { id: String(ownerId) },
    },
    delVerifiedRes,
  );
  assert.equal(delVerifiedRes.statusCode, 409);
});
