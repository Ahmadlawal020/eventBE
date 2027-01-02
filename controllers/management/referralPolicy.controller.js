const mongoose = require("mongoose");
const User = require("../../models/client/user.schema");
const { getPolicies, savePolicy, getReferralPosture } = require("../../services/referralPolicy.service");
const { recordAdminAction } = require("../../services/management/adminAudit.service");

const endpoint = (fn) => async (req, res) => {
  try {
    res.json({ success: true, data: await fn(req) });
  } catch (error) {
    res.status(error.status || 500).json({
      success: false,
      message: error.status ? error.message : "Could not update referral settings",
    });
  }
};

const listPolicies = async (_req, res) => {
  try {
    const [policies, posture] = await Promise.all([getPolicies(), getReferralPosture()]);
    res.json({ success: true, data: policies, posture });
  } catch (error) {
    res.status(error.status || 500).json({
      success: false,
      message: error.status ? error.message : "Could not load referral settings",
    });
  }
};

const updatePolicy = endpoint(async (req) => {
  const saved = await savePolicy(req.params.key, req.body, req.user.id);
  const latest = saved?.revisions?.at(-1);
  await recordAdminAction({
    req,
    action: "REFERRAL_POLICY_UPDATED",
    targetType: "ReferralPolicy",
    targetId: saved?._id || null,
    metadata: {
      key: req.params.key,
      scope: saved?.scope,
      version: saved?.version,
      action: req.body?.action || null,
      reason: latest?.reason || "",
      status: latest?.status,
      commissionPercentage: latest?.commissionPercentage,
      minPayoutMinor: latest?.minPayoutMinor,
    },
  });
  return saved;
});

const createGroup = endpoint(async (req) => {
  const key = "GROUP:" + new mongoose.Types.ObjectId();
  const created = await savePolicy(key, { ...req.body, expectedVersion: 0 }, req.user.id);
  const latest = created?.revisions?.at(-1);
  await recordAdminAction({
    req,
    action: "REFERRAL_GROUP_CREATED",
    targetType: "ReferralPolicy",
    targetId: created?._id || null,
    metadata: {
      key,
      scope: created?.scope,
      name: latest?.name || "",
      reason: latest?.reason || "",
      status: latest?.status,
      commissionPercentage: latest?.commissionPercentage,
    },
  });
  return created;
});

const searchUsers = endpoint(async (req) => {
  if (req.query.ids) {
    const ids = String(req.query.ids).split(",");
    if (ids.length > 500 || ids.some((id) => !mongoose.isValidObjectId(id))) {
      const e = new Error("Invalid user selection");
      e.status = 400;
      throw e;
    }
    return User.find({ _id: { $in: ids } }).select("firstName surname email referralCode").lean();
  }
  const q = String(req.query.q || "").trim().slice(0, 100);
  const escaped = q.replace(/[.*+?^$()|[\]\\{}]/g, (match) => "\\" + match);
  const filter = q
    ? {
        $or: ["firstName", "surname", "email", "referralCode"].map((field) => ({
          [field]: { $regex: escaped, $options: "i" },
        })),
      }
    : {};
  return User.find(filter).select("firstName surname email referralCode").limit(50).lean();
});

const RETROACTIVE_DISABLED_RESPONSE = {
  success: false,
  message:
    "Retroactive commission rewrites are disabled to preserve append-only ledger integrity. Policy updates apply forward-only to new qualifying bookings.",
};

const previewRates = (_req, res) => res.status(410).json(RETROACTIVE_DISABLED_RESPONSE);
const applyRates = (_req, res) => res.status(410).json(RETROACTIVE_DISABLED_RESPONSE);

module.exports = { listPolicies, updatePolicy, createGroup, searchUsers, previewRates, applyRates };
