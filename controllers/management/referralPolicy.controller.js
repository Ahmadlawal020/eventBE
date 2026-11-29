const mongoose = require("mongoose");
const User = require("../../models/client/user.schema");
const { getPolicies, savePolicy } = require("../../services/referralPolicy.service");
const { previewAdjustment, applyAdjustment } = require("../../services/referralAdjustment.service");
const { recordAdminAction } = require("../../services/management/adminAudit.service");
const endpoint = (fn) => async (req,res) => {
  try { res.json({ success: true, data: await fn(req) }); }
  catch (error) { res.status(error.status || 500).json({ success: false, message: error.status ? error.message : "Could not update referral settings" }); }
};
const listPolicies = endpoint(() => getPolicies());
const updatePolicy = endpoint(async req => {
  const saved = await savePolicy(req.params.key, req.body, req.user.id);
  await recordAdminAction({
    req,
    action: "REFERRAL_POLICY_UPDATED",
    targetType: "ReferralPolicy",
    targetId: saved?._id || null,
    metadata: { key: req.params.key, version: saved?.version },
  });
  return saved;
});
const createGroup = endpoint(async req => {
  const key = "GROUP:" + new mongoose.Types.ObjectId();
  const created = await savePolicy(key, { ...req.body, expectedVersion: 0 }, req.user.id);
  await recordAdminAction({
    req,
    action: "REFERRAL_GROUP_CREATED",
    targetType: "ReferralPolicy",
    targetId: created?._id || null,
    metadata: { key, name: created?.name },
  });
  return created;
});
const searchUsers = endpoint(async req => {
  if (req.query.ids) {
    const ids = String(req.query.ids).split(",");
    if (ids.length > 500 || ids.some(id => !mongoose.isValidObjectId(id))) { const e = new Error("Invalid user selection"); e.status=400; throw e; }
    return User.find({ _id: { $in: ids } }).select("firstName surname email referralCode").lean();
  }
  const q = String(req.query.q || "").trim().slice(0,100);
  const escaped = q.replace(/[.*+?^$()|[\]\\{}]/g, match => "\\" + match);
  const filter = q ? { $or: ["firstName","surname","email","referralCode"].map(field => ({ [field]: { $regex: escaped, $options: "i" } })) } : {};
  return User.find(filter).select("firstName surname email referralCode").limit(50).lean();
});
const previewRates = endpoint(req => previewAdjustment(req.body, req.user.id));
const applyRates = endpoint(async req => {
  if (!mongoose.isValidObjectId(req.params.id)) { const e = new Error("Invalid adjustment ID"); e.status=400; throw e; }
  const applied = await applyAdjustment(req.params.id, req.user.id, req.body.confirm);
  await recordAdminAction({
    req,
    action: "REFERRAL_ADJUSTMENT_APPLIED",
    targetType: "ReferralAdjustment",
    targetId: req.params.id,
    metadata: { updatedCount: applied?.updatedCount },
  });
  return applied;
});
module.exports = { listPolicies, updatePolicy, createGroup, searchUsers, previewRates, applyRates };
