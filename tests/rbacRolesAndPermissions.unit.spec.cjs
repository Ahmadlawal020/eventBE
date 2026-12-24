const { describe, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const Staff = require("../models/management/staff.schema");
const AdminAuditLog = require("../models/management/adminAuditLog.schema");
const verifyAdmin = require("../middleware/management/verifyAdmin");
const verifyModerator = require("../middleware/management/verifyModerator");
const enforceDataRestrictions = require("../middleware/management/enforceDataRestrictions");
const geographicBoundary = require("../middleware/management/geographicBoundary");
const venuePayoutsController = require("../controllers/management/venuePayouts.controller");
const eventPayoutsController = require("../controllers/management/eventPayouts.controller");
const broadcastsController = require("../controllers/management/broadcasts.controller");
const staffController = require("../controllers/management/staff.controller");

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

describe("7-Role RBAC Model & Enforcement", () => {
  it("Staff schema accepts all 7 roles and rejects invalid or multiple roles", () => {
    const validRoles = [
      "super_admin",
      "compliance_auditor",
      "finance_admin",
      "finance_ops",
      "moderator",
      "marketplace_ops",
      "support_admin",
    ];
    for (const role of validRoles) {
      const doc = new Staff({
        firstName: "Test",
        surname: "User",
        email: `${role}@munasaba.test`,
        roles: [role],
      });
      const err = doc.validateSync();
      assert.equal(err, undefined, `Role ${role} should pass validation`);
    }

    const badRole = new Staff({
      firstName: "Bad",
      surname: "Role",
      email: "bad@munasaba.test",
      roles: ["unknown_role"],
    });
    const badErrors = badRole.validateSync()?.errors || {};
    assert.ok(badErrors.roles || badErrors["roles.0"], "Invalid role must fail schema validation");

    const multiRole = new Staff({
      firstName: "Multi",
      surname: "Role",
      email: "multi@munasaba.test",
      roles: ["moderator", "finance_ops"],
    });
    assert.ok(multiRole.validateSync()?.errors?.roles);
  });

  it("verifyAdmin enforces strict read-only access for compliance_auditor", async () => {
    const auditor = {
      _id: new mongoose.Types.ObjectId(),
      roles: ["compliance_auditor"],
      isActive: true,
      status: "active",
      accountStatus: "Active",
      geographicAccess: { mode: "global", grants: [] },
    };
    const handler = verifyAdmin[1];

    let getNext = false;
    await handler(
      { method: "GET", path: "/audit-logs", originalUrl: "/api/admin/audit-logs", managementStaff: auditor },
      makeRes(),
      () => { getNext = true; },
    );
    assert.equal(getNext, true);

    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const res = makeRes();
      let calledNext = false;
      await handler(
        { method, path: "/users/123/status", originalUrl: "/api/admin/users/123/status", managementStaff: auditor },
        res,
        () => { calledNext = true; },
      );
      assert.equal(calledNext, false);
      assert.equal(res.statusCode, 403);
      assert.equal(res.body?.code, "READ_ONLY_ROLE");
    }
  });

  it("verifyModerator permits compliance_auditor on GET only, blocks mutations", () => {
    const auditorReqGet = {
      method: "GET",
      user: { roles: ["compliance_auditor"] },
      managementStaff: { roles: ["compliance_auditor"] },
    };
    let getNext = false;
    verifyModerator(auditorReqGet, makeRes(), () => { getNext = true; });
    assert.equal(getNext, true);

    const auditorReqPatch = {
      method: "PATCH",
      user: { roles: ["compliance_auditor"] },
      managementStaff: { roles: ["compliance_auditor"] },
    };
    const res = makeRes();
    let patchNext = false;
    verifyModerator(auditorReqPatch, res, () => { patchNext = true; });
    assert.equal(patchNext, false);
    assert.equal(res.statusCode, 403);
  });

  it("pageOverrides grants read visibility on GET without elevating mutation methods", async () => {
    const staffWithOverride = {
      _id: new mongoose.Types.ObjectId(),
      roles: ["support_admin"],
      isActive: true,
      status: "active",
      accountStatus: "Active",
      geographicAccess: { mode: "global", grants: [] },
      pageOverrides: [
        { routePath: "/kyc", allowed: true },
        { routePath: "/event-ticket", allowed: false },
      ],
    };
    const handler = verifyAdmin[1];

    const reqGet = {
      method: "GET",
      path: "/kyc",
      originalUrl: "/api/admin/kyc",
      managementStaff: staffWithOverride,
    };
    let getNext = false;
    await handler(reqGet, makeRes(), () => { getNext = true; });
    assert.equal(getNext, true);
    assert.equal(reqGet.hasPageGrant, true);

    const reqPut = {
      method: "PUT",
      path: "/kyc/123/review",
      originalUrl: "/api/admin/kyc/123/review",
      managementStaff: staffWithOverride,
    };
    let putNext = false;
    await handler(reqPut, makeRes(), () => { putNext = true; });
    assert.equal(putNext, true);
    assert.equal(reqPut.hasPageGrant, undefined);

    const denyRes = makeRes();
    let denyNext = false;
    await handler(
      {
        method: "GET",
        path: "/tickets",
        originalUrl: "/api/admin/tickets",
        managementStaff: staffWithOverride,
      },
      denyRes,
      () => { denyNext = true; },
    );
    assert.equal(denyNext, false);
    assert.equal(denyRes.statusCode, 403);
    assert.equal(denyRes.body?.code, "PAGE_OVERRIDE_DENIED");
  });

  it("enforceDataRestrictions enforces export_data, financial_data, identity_documents, and attendee_pii", () => {
    // export_data
    const exportRes = makeRes();
    let exportNext = false;
    enforceDataRestrictions(
      {
        originalUrl: "/api/admin/payments/export.csv",
        managementStaff: { dataRestrictions: ["export_data"] },
      },
      exportRes,
      () => { exportNext = true; },
    );
    assert.equal(exportNext, false);
    assert.equal(exportRes.statusCode, 403);
    assert.equal(exportRes.body?.code, "DATA_RESTRICTION_EXPORT");

    let listNext = false;
    enforceDataRestrictions(
      {
        originalUrl: "/api/admin/payments",
        managementStaff: { dataRestrictions: ["export_data"] },
      },
      makeRes(),
      () => { listNext = true; },
    );
    assert.equal(listNext, true);

    // financial_data
    const finRes = makeRes();
    enforceDataRestrictions(
      {
        originalUrl: "/api/admin/refunds",
        managementStaff: { dataRestrictions: ["financial_data"] },
      },
      finRes,
      () => { assert.fail("should block financial_data"); },
    );
    assert.equal(finRes.statusCode, 403);
    assert.equal(finRes.body?.code, "DATA_RESTRICTION_FINANCIAL");

    // identity_documents
    const kycRes = makeRes();
    enforceDataRestrictions(
      {
        originalUrl: "/api/admin/kyc/123",
        managementStaff: { dataRestrictions: ["identity_documents"] },
      },
      kycRes,
      () => { assert.fail("should block identity_documents"); },
    );
    assert.equal(kycRes.statusCode, 403);
    assert.equal(kycRes.body?.code, "DATA_RESTRICTION_IDENTITY_DOCS");

    // attendee_pii masking preserves ObjectIds and Dates
    const oid = new mongoose.Types.ObjectId();
    const createdAt = new Date("2026-01-01T00:00:00.000Z");
    const piiRes = makeRes();
    enforceDataRestrictions(
      {
        originalUrl: "/api/admin/users",
        managementStaff: { dataRestrictions: ["attendee_pii"] },
      },
      piiRes,
      () => {},
    );
    piiRes.json({
      success: true,
      data: {
        _id: oid,
        createdAt,
        email: "alice@example.com",
        phoneNumber: "+2348000000000",
        bankDetails: { accountNumber: "0123456789", accountName: "Alice Doe" },
      },
    });
    assert.equal(piiRes.body.data._id, oid);
    assert.equal(piiRes.body.data.createdAt, createdAt);
    assert.equal(piiRes.body.data.email, "[Restricted]");
    assert.equal(piiRes.body.data.phoneNumber, "[Restricted]");
    assert.equal(piiRes.body.data.bankDetails.accountNumber, "[Restricted]");
    assert.equal(piiRes.body.data.bankDetails.accountName, "[Restricted]");
  });

  it("geographicBoundary allows global restricted staff and newly scoped-aware routes", () => {
    const globalRestricted = {
      roles: ["finance_admin"],
      geographicAccess: { mode: "global", grants: [] },
      dataRestrictions: ["export_data"],
    };
    let finAllowed = false;
    geographicBoundary(
      { method: "GET", path: "/payments", managementStaff: globalRestricted },
      makeRes(),
      () => { finAllowed = true; },
    );
    assert.equal(finAllowed, true);

    const scopedStaff = {
      roles: ["marketplace_ops"],
      geographicAccess: { mode: "scoped", grants: [] },
    };
    for (const p of ["/munasaba-verification", "/co-organisers", "/dashboard/notifications", "/search"]) {
      let ok = false;
      geographicBoundary({ method: "GET", path: p, managementStaff: scopedStaff }, makeRes(), () => { ok = true; });
      assert.equal(ok, true, `Scoped staff should pass boundary for ${p}`);
    }
    const blockedRes = makeRes();
    geographicBoundary(
      { method: "GET", path: "/dashboard/overview", managementStaff: scopedStaff },
      blockedRes,
      () => { assert.fail("scoped staff must not access global dashboard overview"); },
    );
    assert.equal(blockedRes.statusCode, 403);
    assert.equal(blockedRes.body?.code, "REGIONAL_WORKSPACE_REQUIRED");
  });

  it("finance_ops is blocked from settling/cancelling/retrying payouts", async () => {
    const reqBase = {
      params: { id: String(new mongoose.Types.ObjectId()) },
      managementStaff: { _id: new mongoose.Types.ObjectId(), roles: ["finance_ops"] },
      user: { id: String(new mongoose.Types.ObjectId()), roles: ["finance_ops"] },
    };
    for (const action of ["MARK_SETTLED", "RETRY", "CANCEL"]) {
      const resVenue = makeRes();
      await venuePayoutsController.updateVenuePayout({ ...reqBase, body: { action } }, resVenue);
      assert.equal(resVenue.statusCode, 403, `venuePayouts ${action} should return 403 for finance_ops`);

      const resEvent = makeRes();
      await eventPayoutsController.updateEventPayout({ ...reqBase, body: { action } }, resEvent);
      assert.equal(resEvent.statusCode, 403, `eventPayouts ${action} should return 403 for finance_ops`);
    }
  });

  it("marketplace_ops cannot dispatch broadcast to all users", async () => {
    const res = makeRes();
    await broadcastsController.dispatchBroadcast(
      {
        body: {
          title: "Maintenance",
          message: "Notice body",
          targetGroup: "all",
          priority: "NORMAL",
          requestId: "req-1234567890-abcdef",
        },
        user: { id: String(new mongoose.Types.ObjectId()), roles: ["marketplace_ops"] },
        managementStaff: { roles: ["marketplace_ops"] },
      },
      res,
    );
    assert.equal(res.statusCode, 403);
  });

  it("super_admin cannot silently overwrite another super_admin password", async (t) => {
    const targetId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const origFindById = Staff.findById;
    t.after(() => {
      Staff.findById = origFindById;
    });
    mock.method(Staff, "findById", async () => ({
      _id: targetId,
      roles: ["super_admin"],
    }));

    const res = makeRes();
    await staffController.updateStaffPassword(
      {
        params: { id: String(targetId) },
        body: { newPassword: "new-strong-password" },
        user: { id: String(actorId), roles: ["super_admin"] },
      },
      res,
      (err) => { if (err) throw err; },
    );
    assert.equal(res.statusCode, 403);
  });

  it("deleteStaff permanently removes another staff document and logs STAFF_DELETED", async (t) => {
    const targetId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const origFindById = Staff.findById;
    const origDeleteOne = Staff.deleteOne;
    const origAuditCreate = AdminAuditLog.create;
    t.after(() => {
      Staff.findById = origFindById;
      Staff.deleteOne = origDeleteOne;
      AdminAuditLog.create = origAuditCreate;
    });

    mock.method(Staff, "findById", async (id) =>
      String(id) === String(targetId)
        ? {
            _id: targetId,
            firstName: "Jane",
            surname: "Doe",
            email: "jane@munasaba.test",
            roles: ["moderator"],
          }
        : null,
    );
    const deleteMock = mock.method(Staff, "deleteOne", async () => ({ deletedCount: 1 }));
    const auditMock = mock.method(AdminAuditLog, "create", async (payload) => payload);

    const res = makeRes();
    await staffController.deleteStaff(
      {
        params: { id: String(targetId) },
        user: { id: String(actorId), roles: ["super_admin"] },
        managementStaff: {
          _id: actorId,
          firstName: "Super",
          surname: "Admin",
          email: "owner@munasaba.test",
          roles: ["super_admin"],
        },
        ip: "127.0.0.1",
      },
      res,
      (err) => { if (err) throw err; },
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body?.success, true);
    assert.equal(deleteMock.mock.callCount(), 1);
    assert.deepEqual(deleteMock.mock.calls[0].arguments[0], { _id: targetId });
    assert.equal(auditMock.mock.callCount(), 1);
    assert.equal(auditMock.mock.calls[0].arguments[0].action, "STAFF_DELETED");
    assert.equal(auditMock.mock.calls[0].arguments[0].targetType, "Staff");
    assert.equal(auditMock.mock.calls[0].arguments[0].targetId, targetId);
  });

  it("deleteStaff prevents deleting your own account", async (t) => {
    const actorId = new mongoose.Types.ObjectId();
    const origFindById = Staff.findById;
    const origDeleteOne = Staff.deleteOne;
    t.after(() => {
      Staff.findById = origFindById;
      Staff.deleteOne = origDeleteOne;
    });

    mock.method(Staff, "findById", async () => ({
      _id: actorId,
      firstName: "Super",
      surname: "Admin",
      email: "owner@munasaba.test",
      roles: ["super_admin"],
    }));
    const deleteMock = mock.method(Staff, "deleteOne", async () => ({ deletedCount: 1 }));

    const res = makeRes();
    await staffController.deleteStaff(
      {
        params: { id: String(actorId) },
        user: { id: String(actorId), roles: ["super_admin"] },
      },
      res,
      (err) => { if (err) throw err; },
    );

    assert.equal(res.statusCode, 403);
    assert.equal(deleteMock.mock.callCount(), 0);
  });

  it("deleteStaff returns 404 when the staff member does not exist", async (t) => {
    const missingId = new mongoose.Types.ObjectId();
    const origFindById = Staff.findById;
    const origDeleteOne = Staff.deleteOne;
    t.after(() => {
      Staff.findById = origFindById;
      Staff.deleteOne = origDeleteOne;
    });

    mock.method(Staff, "findById", async () => null);
    const deleteMock = mock.method(Staff, "deleteOne", async () => ({ deletedCount: 0 }));

    const res = makeRes();
    await staffController.deleteStaff(
      {
        params: { id: String(missingId) },
        user: { id: String(new mongoose.Types.ObjectId()), roles: ["super_admin"] },
      },
      res,
      (err) => { if (err) throw err; },
    );

    assert.equal(res.statusCode, 404);
    assert.equal(deleteMock.mock.callCount(), 0);
  });
});
