const mongoose = require("mongoose");
const Policy = require("../models/management/referralPolicy.schema");
const Fees = require("../models/management/platformFees.schema");
const User = require("../models/client/user.schema");
const { addPeriod, resolvePolicy } = require("../utils/referralPolicy");
const { readFinanceSettings } = require("./financeSettings.service");

const MAX_COMMISSION_PERCENTAGE = 50;
const DURATION_MAX_BY_UNIT = Object.freeze({ DAYS: 1095, WEEKS: 156, MONTHS: 36 });
const ENTRY_WINDOW_MAX_BY_UNIT = Object.freeze({ DAYS: 90, WEEKS: 12 });
const MIN_PAYOUT_MINOR_MIN = 100000; // ₦1,000
const MIN_PAYOUT_MINOR_MAX = 10000000; // ₦100,000
const DEFAULT_MIN_PAYOUT_MINOR = 500000; // ₦5,000
const OFFICIAL_PAYSTACK_TRANSFER_MIN_MINOR = 10000; // ₦100
const MAX_GROUP_MEMBERS = 500;
const CONFIG_FIELDS = [
  "name",
  "userIds",
  "priority",
  "commissionPercentage",
  "duration",
  "entryWindow",
  "minPayoutMinor",
];

const fail = (message, status = 400) => {
  const error = new Error(message);
  error.status = status;
  throw error;
};

const ensureGlobalPolicy = async () => {
  const existing = await Policy.findOne({ key: "GLOBAL" }).lean();
  if (existing) return existing;
  const fees = await Fees.findOne({ key: "platform_fees" }).lean();
  const rawCommission = fees?.referralCommission ?? 5;
  const safeCommission = Math.min(
    MAX_COMMISSION_PERCENTAGE,
    Math.max(0, Number.isFinite(Number(rawCommission)) ? Number(rawCommission) : 5),
  );
  const rawDays = Number.isInteger(fees?.referralDurationDays) && fees.referralDurationDays >= 1
    ? Math.min(DURATION_MAX_BY_UNIT.DAYS, fees.referralDurationDays)
    : 90;
  try {
    return await Policy.findOneAndUpdate(
      { key: "GLOBAL" },
      {
        $setOnInsert: {
          key: "GLOBAL",
          scope: "GLOBAL",
          version: 1,
          revisions: [
            {
              version: 1,
              effectiveAt: new Date(0),
              name: "All users",
              commissionPercentage: safeCommission,
              duration: { value: rawDays, unit: "DAYS" },
              entryWindow: { value: 14, unit: "DAYS" },
              minPayoutMinor: DEFAULT_MIN_PAYOUT_MINOR,
              status: fees?.referralProgramEnabled === false ? "PAUSED" : "ACTIVE",
              userIds: [],
              priority: 0,
              reason: "Initial policy imported from platform settings",
            },
          ],
        },
      },
      { upsert: true, new: true },
    ).lean();
  } catch (error) {
    if (error.code !== 11000) throw error;
    return Policy.findOne({ key: "GLOBAL" }).lean();
  }
};

const getPolicies = async () => {
  await ensureGlobalPolicy();
  return Policy.find().lean();
};

const getEffectivePolicy = async (userId, at = new Date()) =>
  resolvePolicy(await getPolicies(), userId, at);

const getEntryEligibility = async (user) => {
  const policy = await getEffectivePolicy(user._id);
  const window = policy.entryWindow;
  // Entry-window zero means registration only, unlike legacy unlimited earnings.
  const deadline = window.value === 0 ? new Date(user.createdAt) : addPeriod(user.createdAt, window);
  return { canApply: !user.referredBy && new Date() <= deadline, deadline, window };
};

const validatePeriod = (value, maxByUnit, allowZero = false) => {
  if (!value || typeof value !== "object" || maxByUnit[value.unit] == null) {
    fail(`Period unit must be one of: ${Object.keys(maxByUnit).join(", ")}`);
  }
  const min = allowZero ? 0 : 1;
  const max = maxByUnit[value.unit];
  if (!Number.isInteger(value.value) || value.value < min || value.value > max) {
    fail(`Period in ${value.unit} must be between ${min} and ${max}`);
  }
  return { value: value.value, unit: value.unit };
};

const savePolicy = async (key, input, adminId) => {
  await ensureGlobalPolicy();
  const scope =
    key === "GLOBAL"
      ? "GLOBAL"
      : key.startsWith("USER:")
        ? "USER"
        : key.startsWith("GROUP:")
          ? "GROUP"
          : null;
  if (!scope || (scope !== "GLOBAL" && !mongoose.isValidObjectId(key.split(":")[1]))) {
    fail("Invalid policy scope");
  }
  const allowed = ["expectedVersion", ...CONFIG_FIELDS, "action", "reason"];
  if (!input || typeof input !== "object" || Object.keys(input).some((k) => !allowed.includes(k))) {
    fail("Unknown policy setting");
  }
  const existing = await Policy.findOne({ key }).lean();
  if (input.expectedVersion !== (existing?.version || 0)) {
    fail("Settings changed. Refresh and try again.", 409);
  }

  const trimmedReason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (trimmedReason.length < 3 || trimmedReason.length > 500) {
    fail("A change reason of 3 to 500 characters is required");
  }

  const hasConfigChanges = CONFIG_FIELDS.some((field) => field in input);
  if (existing && input.action && hasConfigChanges) {
    fail("Program status changes must be submitted separately from reward rule edits.");
  }

  const previous = existing?.revisions.at(-1);
  const next = previous
    ? { ...previous }
    : {
        name: "",
        userIds: [],
        priority: 0,
        commissionPercentage: null,
        duration: null,
        entryWindow: null,
        minPayoutMinor: scope === "GLOBAL" ? DEFAULT_MIN_PAYOUT_MINOR : null,
        status: "INHERIT",
        startedAt: null,
      };
  if (scope === "GLOBAL" && (next.minPayoutMinor === null || next.minPayoutMinor === undefined)) {
    next.minPayoutMinor = DEFAULT_MIN_PAYOUT_MINOR;
  }

  const now = new Date();
  next.version = (existing?.version || 0) + 1;
  next.effectiveAt = now;
  next.changedBy = adminId;
  next.reason = trimmedReason;

  if ("commissionPercentage" in input) {
    const rate = input.commissionPercentage;
    if (rate === null && scope !== "GLOBAL") {
      next.commissionPercentage = null;
    } else {
      if (
        typeof rate !== "number" ||
        !Number.isFinite(rate) ||
        rate < 0 ||
        rate > MAX_COMMISSION_PERCENTAGE
      ) {
        fail(`Commission must be between 0% and ${MAX_COMMISSION_PERCENTAGE}% of Munasaba's platform fee`);
      }
      next.commissionPercentage = Math.round(rate * 100) / 100;
    }
  }
  if ("duration" in input) {
    next.duration =
      input.duration === null && scope !== "GLOBAL"
        ? null
        : validatePeriod(input.duration, DURATION_MAX_BY_UNIT, false);
  }
  if ("entryWindow" in input) {
    if (scope !== "GLOBAL") fail("The code-entry window is a global setting");
    next.entryWindow = validatePeriod(input.entryWindow, ENTRY_WINDOW_MAX_BY_UNIT, true);
  }
  if ("minPayoutMinor" in input) {
    if (scope !== "GLOBAL") fail("Minimum payout threshold is a global setting");
    const threshold = input.minPayoutMinor;
    if (
      typeof threshold !== "number" ||
      !Number.isInteger(threshold) ||
      threshold < MIN_PAYOUT_MINOR_MIN ||
      threshold > MIN_PAYOUT_MINOR_MAX
    ) {
      fail(
        `Minimum payout must be between NGN ${(MIN_PAYOUT_MINOR_MIN / 100).toLocaleString()} and NGN ${(MIN_PAYOUT_MINOR_MAX / 100).toLocaleString()}`,
      );
    }
    next.minPayoutMinor = threshold;
  }
  if ("name" in input) {
    if (typeof input.name !== "string" || !input.name.trim() || input.name.trim().length > 100) {
      fail("Name must be 1-100 characters");
    }
    next.name = input.name.trim();
  }
  if (scope === "USER" && !(await User.exists({ _id: key.split(":")[1] }))) {
    fail("User not found", 404);
  }
  if ("userIds" in input) {
    if (
      scope !== "GROUP" ||
      !Array.isArray(input.userIds) ||
      input.userIds.length > MAX_GROUP_MEMBERS ||
      input.userIds.some((id) => !mongoose.isValidObjectId(id))
    ) {
      fail(`A group must contain valid users (maximum ${MAX_GROUP_MEMBERS})`);
    }
    const ids = [...new Set(input.userIds.map(String))];
    if ((await User.countDocuments({ _id: { $in: ids } })) !== ids.length) {
      fail("One or more group users do not exist");
    }
    next.userIds = ids;
  }
  if ("priority" in input) {
    if (
      scope !== "GROUP" ||
      !Number.isInteger(input.priority) ||
      input.priority < 0 ||
      input.priority > 10000
    ) {
      fail("Invalid group priority");
    }
    next.priority = input.priority;
  }
  if (input.action) {
    if (input.action === "START") {
      next.status = "ACTIVE";
      next.startedAt = now;
    } else if (input.action === "PAUSE") {
      if (next.status === "ENDED") fail("Ended rewards must be started again");
      next.status = "PAUSED";
    } else if (input.action === "RESUME") {
      if (next.status !== "PAUSED") fail("Only paused rewards can resume");
      next.status = "ACTIVE";
    } else if (input.action === "END") {
      next.status = "ENDED";
    } else if (input.action === "INHERIT" && scope !== "GLOBAL") {
      next.status = "INHERIT";
      next.startedAt = null;
    } else {
      fail("Invalid referral action");
    }
  }
  if (!existing) {
    try {
      return await Policy.create({
        key,
        scope,
        targetUser: scope === "USER" ? key.split(":")[1] : null,
        version: 1,
        revisions: [next],
      });
    } catch (error) {
      if (error.code === 11000) fail("Settings changed. Refresh and try again.", 409);
      throw error;
    }
  }
  const saved = await Policy.findOneAndUpdate(
    { key, version: input.expectedVersion },
    { $push: { revisions: next }, $inc: { version: 1 } },
    { new: true, runValidators: true },
  );
  if (!saved) fail("Settings changed. Refresh and try again.", 409);
  return saved;
};

const getReferralPosture = async () => {
  const [fees, finance] = await Promise.all([
    Fees.findOne({ key: "platform_fees" }).lean().catch(() => null),
    readFinanceSettings().catch(() => null),
  ]);
  return {
    currency: "NGN",
    eventCommission: fees?.eventCommission ?? 15,
    eventCenterCommission: fees?.eventCenterCommission ?? 15,
    paystackTransfersEnabled:
      finance?.paystack?.transfersAndWebhooks?.paystackTransfersEnabled !== false,
    officialTransferMinMinor: OFFICIAL_PAYSTACK_TRANSFER_MIN_MINOR,
    defaultMinPayoutMinor: DEFAULT_MIN_PAYOUT_MINOR,
    minPayoutRangeMinor: { min: MIN_PAYOUT_MINOR_MIN, max: MIN_PAYOUT_MINOR_MAX },
    maxCommissionPercentage: MAX_COMMISSION_PERCENTAGE,
    durationLimits: DURATION_MAX_BY_UNIT,
    entryWindowLimits: ENTRY_WINDOW_MAX_BY_UNIT,
    maxGroupMembers: MAX_GROUP_MEMBERS,
    roundingRule: "FLOOR_100_KOBO",
    vestingRule: "DELIVERY_BASED",
    clawbackEnabled: true,
    retroactiveAdjustmentDisabled: true,
  };
};

module.exports = {
  MAX_COMMISSION_PERCENTAGE,
  DURATION_MAX_BY_UNIT,
  ENTRY_WINDOW_MAX_BY_UNIT,
  MIN_PAYOUT_MINOR_MIN,
  MIN_PAYOUT_MINOR_MAX,
  DEFAULT_MIN_PAYOUT_MINOR,
  OFFICIAL_PAYSTACK_TRANSFER_MIN_MINOR,
  MAX_GROUP_MEMBERS,
  ensureGlobalPolicy,
  getPolicies,
  getEffectivePolicy,
  getEntryEligibility,
  getReferralPosture,
  savePolicy,
};
