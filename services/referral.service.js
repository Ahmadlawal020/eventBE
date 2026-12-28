const mongoose = require("mongoose");
const bcrypt = require("bcrypt");
const User = require("../models/client/user.schema");
const ReferralEarning = require("../models/client/referralEarning.schema");
const ReferralPayout = require("../models/client/referralPayout.schema");
const Event = require("../models/client/event.schema");
const EventCenter = require("../models/client/eventCenter.schema");
const EventBooking = require("../models/client/eventBooking.schema");
const EventCenterBooking = require("../models/client/eventCenterBooking.schema");
const PlatformFees = require("../models/management/platformFees.schema");
const { codeForUser } = require("../utils/referralCode");
const { getEffectivePolicy, getEntryEligibility } = require("./referralPolicy.service");
const { addPeriod } = require("../utils/referralPolicy");
const { dispatchNotification } = require("./notification");
const { NOTIFICATION_TYPES } = require("../constants/notificationTypes");

const calculateAffiliateReward = (platformFeeAmount, percentage) =>
  Math.round(Number(platformFeeAmount || 0) * Number(percentage || 0)) / 100;

const ensureUserReferralCode = async (userDocOrId) => {
  const id = userDocOrId?._id || userDocOrId;
  const assigned = await User.findOneAndUpdate(
    { _id: id, $or: [{ referralCode: { $exists: false } }, { referralCode: null }, { referralCode: "" }] },
    { $set: { referralCode: codeForUser(id) } }, { new: true }
  ).select("referralCode").lean();
  const user = assigned || await User.findById(id).select("referralCode").lean();
  return user?.referralCode || null;
};

// Only persisted bookings determine ownership, payment, currency and sale value.
// The earnings ledger is the source of balances; a separate counter could drift.
const processReferralCommission = async ({ sourceType, bookingId, notify = true }) => {
  const isTicket = sourceType === "EVENT_TICKET";
  if (!isTicket && sourceType !== "EVENT_CENTER_BOOKING") throw new Error("Invalid referral source");
  const Booking = isTicket ? EventBooking : EventCenterBooking;
  const booking = await Booking.findById(bookingId).lean();
  if (!booking) return null;
  const existing = await ReferralEarning.findOne({ bookingId, sourceType });
  if (booking.paymentStatus === "REFUNDED" || booking.paymentStatus === "FAILED_REFUND" || booking.status === "CANCELLED") {
    if (existing && existing.status !== "REFUNDED") {
      await ReferralEarning.updateOne({ _id: existing._id }, { $set: { status: "REFUNDED", notes: "Source booking cancelled or refunded" } });
      existing.status = "REFUNDED";
    }
    return existing;
  }
  const isPending = booking.paymentStatus !== "COMPLETED" || (!isTicket &&
    (booking.status === "PENDING_REVIEW" ||
      (booking.bookingMode === "REVIEW" && !["CONFIRMED", "COMPLETED"].includes(booking.status))));
  if (isPending) {
    if (existing?.status === "COMPLETED") {
      await ReferralEarning.updateOne({ _id: existing._id, status: "COMPLETED" }, { $set: { status: "PENDING" } });
      existing.status = "PENDING";
    }
    return existing || null;
  }
  if (existing && existing.status !== "PENDING") return existing;
  const listing = isTicket
    ? await Event.findById(booking.eventId).select("createdBy").lean()
    : await EventCenter.findById(booking.eventCenter).select("createdBy").lean();
  const organiserId = listing?.createdBy;
  if (!organiserId) return null;
  const organiser = await User.findById(organiserId).select("firstName surname referredBy referredAt createdAt").lean();
  if (!organiser?.referredBy || String(organiser.referredBy) === String(organiserId)) return null;
  const referrer = await User.findById(organiser.referredBy).select("isActive").lean();
  if (!referrer || referrer.isActive === false) return null;
  const totalAmount = isTicket
    ? Number(booking.subtotalAmount ?? booking.totalAmount) / 100
    : Number(booking.subtotalPrice?.amount ?? booking.totalPrice?.amount);
  let platformFeeAmount = isTicket
    ? Number(booking.platformFeeAmount) / 100
    : Number(booking.platformFeeAmount);
  if (!Number.isFinite(platformFeeAmount)) {
    const fees = await PlatformFees.findOne({ key: "platform_fees" }).lean();
    const rate = Number(
      isTicket ? fees?.eventCommission ?? 15 : fees?.eventCenterCommission ?? 15,
    );
    platformFeeAmount = Math.round(totalAmount * rate) / 100;
  }
  const currency = isTicket ? booking.currency : booking.totalPrice?.currency;
  const bookingReference = booking.paymentReference || booking.paystackReference;
  if (!bookingReference || (currency && currency !== "NGN") || !Number.isFinite(totalAmount) || totalAmount <= 0 || !Number.isFinite(platformFeeAmount) || platformFeeAmount <= 0) return null;
  const qualifiedAt = new Date(booking.referralQualifiedAt || booking.reviewedAt || booking.createdAt);
  const settings = await getEffectivePolicy(referrer._id, qualifiedAt);
  const percent = settings.commissionPercentage;
  if (settings.status !== "ACTIVE" || !Number.isFinite(percent) || percent <= 0) return null;
  const referredAt = new Date(organiser.referredAt || organiser.createdAt);
  // Linking a code cannot claim a sale that was already created before attribution.
  if (new Date(booking.createdAt) < referredAt) return null;
  const start = settings.startedAt && new Date(settings.startedAt) > referredAt ? new Date(settings.startedAt) : referredAt;
  const expiresAt = addPeriod(start, settings.duration);
  if (qualifiedAt < start || (expiresAt && qualifiedAt > expiresAt)) return null;
  const commissionAmount = calculateAffiliateReward(platformFeeAmount, percent);
  if (!Number.isFinite(commissionAmount) || commissionAmount <= 0) return null;
  let earning;
  try {
    const values = {
      referrer: referrer._id, referredUser: organiserId, sourceType, bookingId,
      bookingReference, totalAmount, platformFeeAmount,
      commissionPercentage: percent, commissionAmount,
      eventId: isTicket ? booking.eventId : null,
      eventCenterId: isTicket ? null : booking.eventCenter,
      currency: "NGN", status: "COMPLETED", qualifiedAt, policyVersions: settings.policyVersions,
    };
    earning = existing
      ? await ReferralEarning.findOneAndUpdate({ _id: existing._id, status: "PENDING" }, { $set: values }, { new: true })
      : await ReferralEarning.create(values);
    if (!earning) return ReferralEarning.findById(existing._id);
  } catch (error) {
    if (error.code !== 11000) throw error;
    return ReferralEarning.findOne({ bookingReference, referrer: referrer._id, sourceType });
  }
  if (!notify) return earning;
  try {
    await dispatchNotification({
      recipient: referrer._id, sender: organiserId, type: NOTIFICATION_TYPES.REFERRAL_REWARD,
      title: "Referral reward earned",
      message: "You earned NGN " + commissionAmount.toLocaleString() + " from Munasaba's fee on a referred host's " + (isTicket ? "ticket sale." : "venue booking."),
      referenceId: earning._id, referenceType: "ReferralEarning",
      data: { screen: "Referral", earningId: String(earning._id), amount: String(commissionAmount) },
    });
  } catch (error) {
    console.error("[REFERRAL] Reward saved; notification failed:", error.message);
  }
  return earning;
};

// Fulfillment can succeed during a ledger outage. The recovery job retries missed records.
const recordBookingReferral = async (bookingId, sourceType) => {
  try {
    return await processReferralCommission({ bookingId, sourceType });
  } catch (error) {
    console.error("[REFERRAL] Recording failed; reconciliation will retry:", String(bookingId), error.message);
    return null;
  }
};

/**
 * Get comprehensive referral statistics, history, and program settings for a user
 */
const getReferralStats = async (userId) => {
  const user = await User.findById(userId);
  if (!user) throw new Error("User not found");

  const referralCode = await ensureUserReferralCode(user);

  // 0. Fetch referrer info if user was referred by someone
  let referredByInfo = null;
  if (user.referredBy) {
    const referrerUser = await User.findById(user.referredBy)
      .select("firstName surname referralCode")
      .lean();
    if (referrerUser) {
      referredByInfo = {
        id: String(referrerUser._id),
        name: `${referrerUser.firstName || ""} ${referrerUser.surname || ""}`.trim(),
        code: referrerUser.referralCode || null,
        referredAt: user.referredAt || null,
      };
    }
  }

  const policy = await getEffectivePolicy(userId);
  const entryEligibility = await getEntryEligibility(user);
  const commissionPercent = policy.commissionPercentage;
  const durationDays = policy.duration.unit === "DAYS" ? policy.duration.value : policy.duration.unit === "WEEKS" ? policy.duration.value * 7 : null;
  const programEnabled = policy.status === "ACTIVE";

  // 1. Referred users (name & role only — no email or avatar exposed)
  const referredUsers = await User.find({ referredBy: userId })
    .select("firstName surname roles createdAt referredAt")
    .sort({ createdAt: -1 })
    .lean();

  const totalReferrals = referredUsers.length;
  const organiserReferrals = referredUsers.filter((u) => u.roles?.includes("organiser")).length;

  // 2. Aggregate total earnings and category breakdown from ReferralEarning collection
  const earningsAgg = await ReferralEarning.aggregate([
    { $match: { referrer: new mongoose.Types.ObjectId(userId) } },
    {
      $group: {
        _id: null,
        totalEarned: {
          $sum: {
            $cond: [{ $eq: ["$status", "COMPLETED"] }, "$commissionAmount", 0],
          },
        },
        ticketEarnings: {
          $sum: {
            $cond: [
              { $and: [{ $eq: ["$status", "COMPLETED"] }, { $eq: ["$sourceType", "EVENT_TICKET"] }] },
              "$commissionAmount",
              0,
            ],
          },
        },
        venueEarnings: {
          $sum: {
            $cond: [
              { $and: [{ $eq: ["$status", "COMPLETED"] }, { $eq: ["$sourceType", "EVENT_CENTER_BOOKING"] }] },
              "$commissionAmount",
              0,
            ],
          },
        },
        pendingEarnings: {
          $sum: {
            $cond: [{ $eq: ["$status", "PENDING"] }, "$commissionAmount", 0],
          },
        },
        totalTransactions: {
          $sum: {
            $cond: [{ $eq: ["$status", "COMPLETED"] }, 1, 0],
          },
        },
      },
    },
  ]);

  const totalEarned = Math.round((earningsAgg[0]?.totalEarned ?? 0) * 100) / 100;
  const ticketEarnings = Math.round((earningsAgg[0]?.ticketEarnings ?? 0) * 100) / 100;
  const venueEarnings = Math.round((earningsAgg[0]?.venueEarnings ?? 0) * 100) / 100;
  const pendingEarnings = Math.round((earningsAgg[0]?.pendingEarnings ?? 0) * 100) / 100;
  const totalTransactions = earningsAgg[0]?.totalTransactions ?? 0;

  const [payoutAgg, payoutDocs] = await Promise.all([
    ReferralPayout.aggregate([
      { $match: { referrer: new mongoose.Types.ObjectId(userId) } },
      {
        $group: {
          _id: null,
          paidOut: {
            $sum: { $cond: [{ $eq: ["$status", "PAID"] }, "$amount", 0] },
          },
          requestedAmount: {
            $sum: { $cond: [{ $eq: ["$status", "REQUESTED"] }, "$amount", 0] },
          },
        },
      },
    ]),
    ReferralPayout.find({ referrer: userId })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean(),
  ]);

  const paidOut = Math.round((payoutAgg[0]?.paidOut ?? 0) * 100) / 100;
  const requestedPayouts = Math.round((payoutAgg[0]?.requestedAmount ?? 0) * 100) / 100;
  const availableBalance = Math.max(0, Math.round((totalEarned - paidOut - requestedPayouts) * 100) / 100);
  const unpaidBalance = Math.max(0, Math.round((totalEarned - paidOut) * 100) / 100);

  // 3. Per-organiser completed commission totals (no salesCount or sensitive fields)
  const userEarningsMap = {};
  const earningsPerUser = await ReferralEarning.aggregate([
    { $match: { referrer: new mongoose.Types.ObjectId(userId), status: "COMPLETED" } },
    {
      $group: {
        _id: "$referredUser",
        earned: { $sum: "$commissionAmount" },
      },
    },
  ]);

  for (const item of earningsPerUser) {
    userEarningsMap[String(item._id)] = Math.round((item.earned || 0) * 100) / 100;
  }

  const referrals = referredUsers.map((u) => {
    const isOrganiser = Boolean(u.roles?.includes("organiser"));
    const earned = userEarningsMap[String(u._id)] || 0;
    return {
      id: String(u._id),
      name: `${u.firstName || ""} ${u.surname || ""}`.trim() || "Referred Organiser",
      date: u.referredAt || u.createdAt,
      isOrganiser,
      status: isOrganiser ? "Active Organiser" : "Registered",
      totalEarned: earned,
      reward: `₦${earned.toLocaleString()}`,
    };
  });

  // 4. Recent referral commission entries (organiser name only — no listing, sale amount, or booking ref)
  const recentEarnings = await ReferralEarning.find({
    referrer: userId,
  })
    .populate("referredUser", "firstName surname")
    .sort({ createdAt: -1 })
    .limit(50)
    .lean();

  const recentTransactions = recentEarnings.map((item) => {
    const isTicket = item.sourceType === "EVENT_TICKET";
    const referredUserName = item.referredUser
      ? `${item.referredUser.firstName || ""} ${item.referredUser.surname || ""}`.trim() || "Referred Organiser"
      : "Referred Organiser";
    return {
      id: String(item._id),
      referredUserName,
      title: isTicket ? "Event Ticket Commission" : "Venue Booking Commission",
      sourceType: item.sourceType,
      date: item.createdAt,
      amount: item.commissionAmount,
      formattedAmount: `₦${item.commissionAmount.toLocaleString()}`,
      commissionPercentage: item.commissionPercentage,
      status: item.status,
      reference: `REF-${String(item._id).slice(-6).toUpperCase()}`,
    };
  });

  const payoutMethod = user.referralBankDetails?.accountNumber ? user.referralBankDetails : null;

  const payouts = payoutDocs.map((p) => ({
    id: String(p._id),
    title:
      p.status === "PAID"
        ? "Referral Commission Payout"
        : p.status === "REJECTED"
          ? "Declined Payout Request"
          : p.status === "REQUESTED" && ["otp", "pending"].includes(p.paystackTransfer?.status)
            ? "Referral Payout Processing"
            : "Referral Payout Request",
    category: "REFERRAL_PAYOUT",
    settlementMethod: p.settlementMethod || (p.receipt?.uploadedAt ? "MANUAL" : "PAYSTACK_TRANSFER"),
    date: p.paidAt || p.createdAt,
    createdAt: p.createdAt,
    paidAt: p.paidAt,
    amount: p.amount,
    currency: p.currency || "NGN",
    type: "out",
    status:
      p.status === "PAID"
        ? "COMPLETED"
        : p.status === "REQUESTED"
          ? "PENDING"
          : "REJECTED",
    rawStatus: p.status,
    reference: p.settlementReference || `REFPAY-${String(p._id).slice(-6).toUpperCase()}`,
    notes: p.notes || "",
    bankDetails: p.bankDetails || null,
    hasReceipt: Boolean(p.receipt?.uploadedAt),
    receiptUploadedAt: p.receipt?.uploadedAt || null,
    supportFlag: p.supportFlag || null,
  }));

  return {
    referralCode,
    referralLink: `munasaba:///refer?code=${encodeURIComponent(referralCode)}`,
    referredBy: referredByInfo,
    entryEligibility,
    stats: {
      totalEarned,
      formattedTotalEarned: `₦${totalEarned.toLocaleString()}`,
      ticketEarnings,
      formattedTicketEarnings: `₦${ticketEarnings.toLocaleString()}`,
      venueEarnings,
      formattedVenueEarnings: `₦${venueEarnings.toLocaleString()}`,
      pendingEarnings,
      formattedPendingEarnings: `₦${pendingEarnings.toLocaleString()}`,
      paidOut,
      formattedPaidOut: `₦${paidOut.toLocaleString()}`,
      requestedPayouts,
      formattedRequestedPayouts: `₦${requestedPayouts.toLocaleString()}`,
      unpaidBalance,
      formattedUnpaidBalance: `₦${unpaidBalance.toLocaleString()}`,
      availableBalance,
      formattedAvailableBalance: `₦${availableBalance.toLocaleString()}`,
      totalReferrals,
      organiserReferrals,
      totalTransactions,
    },
    payoutMethod,
    payouts,
    programSettings: {
      commissionPercentage: commissionPercent,
      durationDays,
      isEnabled: programEnabled,
      durationLabel: policy.duration.value === 0 ? "Lifetime Rewards" : `${policy.duration.value} ${policy.duration.unit.toLowerCase()} Commission Window`,
      duration: policy.duration,
      status: policy.status,
    },
    referrals,
    recentTransactions,
  };
};

/**
 * Apply referral code for a user
 */
const applyReferralCode = async (userId, rawCode) => {
  if (!rawCode || typeof rawCode !== "string") {
    throw new Error("Referral code is required");
  }

  const code = rawCode.trim().toUpperCase();
  if (!code) throw new Error("Referral code is required");
  const user = await User.findById(userId);
  if (!user) throw new Error("User not found");

  if (user.referredBy) {
    throw new Error("You have already linked a referral code to your account");
  }
  const eligibility = await getEntryEligibility(user);
  if (!eligibility.canApply) throw new Error("The referral-code entry window has expired");

  if (user.referralCode && user.referralCode.toUpperCase() === code) {
    throw new Error("You cannot use your own referral code");
  }

  const referrer = await User.findOne({ referralCode: code, isActive: { $ne: false } });
  if (!referrer) {
    throw new Error("Invalid referral code. Please verify the code and try again.");
  }

  if (String(referrer._id) === String(userId)) {
    throw new Error("You cannot use your own referral code");
  }

  const linked = await User.findOneAndUpdate(
    { _id: userId, referredBy: null, $expr: { $lte: ["$NOW", eligibility.deadline] } },
    { $set: { referredBy: referrer._id, referredAt: new Date() } },
    { new: true }
  );
  if (!linked) throw new Error("You have already linked a referral code to your account");

  // Dispatch real-time notification to the referrer
  try {
    const organiserName = `${user.firstName || ""} ${user.surname || ""}`.trim() || "A new host";
    await dispatchNotification({
      recipient: referrer._id,
      sender: user._id,
      type: NOTIFICATION_TYPES.REFERRAL_REWARD,
      title: "New Referral Connected! 🎉",
      message: `${organiserName} linked your referral code. You will earn commission when they sell tickets or book venues!`,
      referenceId: user._id,
      referenceType: "User",
      data: {
        screen: "Referral",
        referredUserId: String(user._id),
      },
      email: {
        subject: `${organiserName} joined using your referral link! - Munasaba`,
        html: `
          <div style="font-family: Arial, sans-serif; padding: 20px; color: #111;">
            <h2 style="color: #00A699;">New Referral Added! 🎉</h2>
            <p><strong>${organiserName}</strong> has linked your referral code to their account.</p>
            <p>You will earn commission on their ticket sales and venue bookings.</p>
          </div>
        `,
      },
    });
  } catch (notifErr) {
    console.error("[REFERRAL] Error dispatching referral connection notification:", notifErr);
  }

  return {
    success: true,
    referrerName: `${referrer.firstName} ${referrer.surname}`.trim(),
    referrerCode: referrer.referralCode,
  };
};

const requestReferralPayout = async (userId, { amount, notes } = {}) => {
  const user = await User.findById(userId).select("firstName surname email referralBankDetails isActive").lean();
  if (!user || user.isActive === false) {
    throw Object.assign(new Error("Account is not eligible for payout requests."), { statusCode: 403 });
  }
  if (!user.referralBankDetails?.accountNumber || !user.referralBankDetails?.bankCode) {
    throw Object.assign(
      new Error("Please connect your referral payout bank account first before requesting a referral payout."),
      { statusCode: 400 },
    );
  }

  const referrerObjectId = new mongoose.Types.ObjectId(userId);
  const hasOpenRequest = await ReferralPayout.exists({
    referrer: referrerObjectId,
    status: "REQUESTED",
  });
  if (hasOpenRequest) {
    throw Object.assign(
      new Error("You already have a pending referral payout request. Wait for management to process it before submitting another."),
      { statusCode: 409 },
    );
  }

  const [earnAgg, payoutAgg] = await Promise.all([
    ReferralEarning.aggregate([
      { $match: { referrer: referrerObjectId, status: "COMPLETED" } },
      { $group: { _id: null, totalEarned: { $sum: "$commissionAmount" } } },
    ]),
    ReferralPayout.aggregate([
      { $match: { referrer: referrerObjectId, status: { $in: ["PAID", "REQUESTED"] } } },
      { $group: { _id: null, reserved: { $sum: "$amount" } } },
    ]),
  ]);

  const totalEarned = Math.round((earnAgg[0]?.totalEarned ?? 0) * 100) / 100;
  const reserved = Math.round((payoutAgg[0]?.reserved ?? 0) * 100) / 100;
  const available = Math.max(0, Math.round((totalEarned - reserved) * 100) / 100);

  if (available <= 0) {
    throw Object.assign(new Error("You have no available referral balance to withdraw right now."), {
      statusCode: 409,
    });
  }

  const requestedAmount =
    amount === undefined || amount === null || amount === ""
      ? available
      : Math.round(Number(amount) * 100) / 100;

  if (!Number.isFinite(requestedAmount) || requestedAmount <= 0) {
    throw Object.assign(new Error("Enter a valid payout amount greater than zero."), { statusCode: 400 });
  }
  if (requestedAmount > available) {
    throw Object.assign(
      new Error(`Requested amount (NGN ${requestedAmount.toLocaleString()}) exceeds your available referral balance (NGN ${available.toLocaleString()}).`),
      { statusCode: 409 },
    );
  }

  try {
    const created = await ReferralPayout.create({
      referrer: referrerObjectId,
      amount: requestedAmount,
      currency: "NGN",
      status: "REQUESTED",
      requestedByRole: "USER",
      settlementMethod: "PAYSTACK_TRANSFER",
      bankDetails: {
        bankName: user.referralBankDetails.bankName || "",
        bankCode: user.referralBankDetails.bankCode || "",
        accountName: user.referralBankDetails.accountName || "",
        accountNumber: user.referralBankDetails.accountNumber || "",
      },
      notes: typeof notes === "string" ? notes.trim().slice(0, 500) : "",
    });
    return created;
  } catch (err) {
    if (err?.code === 11000) {
      throw Object.assign(
        new Error("You already have a pending referral payout request. Wait for management to process it before submitting another."),
        { statusCode: 409 },
      );
    }
    throw err;
  }
};

const getUserReferralPayoutReceipt = async (userId, payoutId) => {
  if (!mongoose.isValidObjectId(payoutId)) {
    throw Object.assign(new Error("Invalid payout ID."), { statusCode: 400 });
  }
  const payout = await ReferralPayout.findOne({
    _id: payoutId,
    referrer: userId,
  })
    .select("+receipt.publicId")
    .lean();
  if (!payout) {
    throw Object.assign(new Error("Referral payout record not found."), { statusCode: 404 });
  }
  if (!payout.receipt?.publicId) {
    throw Object.assign(new Error("No payment receipt has been uploaded for this payout yet."), {
      statusCode: 404,
    });
  }
  const { getSignedReceiptUrl } = require("./management/settlementReceipt.service");
  return {
    url: getSignedReceiptUrl(payout.receipt),
    uploadedAt: payout.receipt.uploadedAt,
    settlementReference: payout.settlementReference || "",
    amount: payout.amount,
    currency: payout.currency || "NGN",
  };
};

const flagReferralPayoutIssue = async (userId, payoutId, message) => {
  if (!mongoose.isValidObjectId(payoutId)) {
    throw Object.assign(new Error("Invalid payout ID."), { statusCode: 400 });
  }
  const trimmed = typeof message === "string" ? message.trim() : "";
  if (trimmed.length < 5 || trimmed.length > 1000) {
    throw Object.assign(new Error("Describe the issue in 5 to 1000 characters."), { statusCode: 400 });
  }
  const payout = await ReferralPayout.findOne({ _id: payoutId, referrer: userId });
  if (!payout) {
    throw Object.assign(new Error("Referral payout record not found."), { statusCode: 404 });
  }
  payout.supportFlag = {
    isOpen: true,
    message: trimmed,
    flaggedAt: new Date(),
    resolvedAt: null,
    resolvedBy: null,
    resolution: "",
  };
  await payout.save();
  return payout;
};

const setupReferralPayoutMethod = async (userId, { bankCode, accountNumber, bankName } = {}) => {
  const cleanBankCode = String(bankCode || "").trim();
  const cleanAccountNumber = String(accountNumber || "").trim();
  const cleanBankName = String(bankName || "").trim();
  if (!cleanBankCode || !cleanAccountNumber) {
    throw Object.assign(new Error("Bank code and account number are required."), { statusCode: 400 });
  }

  const user = await User.findById(userId)
    .select("firstName surname referralBankDetails")
    .lean();
  if (!user) {
    throw Object.assign(new Error("User not found"), { statusCode: 404 });
  }
  if (user.referralBankDetails?.accountNumber) {
    throw Object.assign(
      new Error("An existing referral payout account must be removed before adding a new one."),
      { statusCode: 400 },
    );
  }

  const {
    getCachedResolvedBankAccount,
    deleteCachedResolvedBankAccount,
  } = require("../controllers/client/financeDashboard.controller");
  const { getPaymentGateway } = require("./payment");
  const { evaluateBankAccountNameMatch } = require("../utils/bankAccountNameMatch");

  let resolvedAccount = getCachedResolvedBankAccount(userId, cleanBankCode, cleanAccountNumber);
  if (!resolvedAccount) {
    try {
      resolvedAccount = await getPaymentGateway().resolveBankAccount(
        cleanAccountNumber,
        cleanBankCode,
      );
    } catch (resolveErr) {
      const isRateLimited = resolveErr?.response?.status === 429;
      if (isRateLimited) {
        throw Object.assign(
          new Error(
            resolveErr?.response?.data?.message ||
              "Bank account verification limit reached temporarily. Please try again later.",
          ),
          { statusCode: 429 },
        );
      }
      throw Object.assign(
        new Error(
          resolveErr?.response?.data?.message ||
            "Could not verify bank account details. Please check the account number and bank.",
        ),
        { statusCode: 400 },
      );
    }
  }

  const resolvedAccountName = String(resolvedAccount?.account_name || "").trim();
  if (!resolvedAccountName) {
    throw Object.assign(new Error("Could not resolve bank account holder name."), {
      statusCode: 400,
    });
  }

  const match = evaluateBankAccountNameMatch({
    accountName: resolvedAccountName,
    firstName: user.firstName,
    surname: user.surname,
  });

  const referralBankDetails = {
    accountName: resolvedAccountName,
    accountNumber: String(resolvedAccount?.account_number || cleanAccountNumber).trim(),
    bankName: cleanBankName,
    bankCode: cleanBankCode,
  };

  await User.findByIdAndUpdate(userId, {
    $set: { referralBankDetails, referralRecipientCode: null },
  });
  deleteCachedResolvedBankAccount(userId, cleanBankCode, cleanAccountNumber);

  return { data: referralBankDetails, nameMatchesProfile: match.matches };
};

const removeReferralPayoutMethod = async (userId, { password } = {}) => {
  const user = await User.findById(userId)
    .select("+password authProvider referralBankDetails")
    .lean();
  if (!user) {
    throw Object.assign(new Error("User not found"), { statusCode: 404 });
  }

  if (!(["google", "apple"].includes(user.authProvider) && !user.password)) {
    if (!password || typeof password !== "string") {
      throw Object.assign(
        new Error("Password is required to remove your referral payout account"),
        { statusCode: 400 },
      );
    }
    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      throw Object.assign(new Error("Incorrect password"), { statusCode: 401 });
    }
  }

  if (!user.referralBankDetails?.accountNumber) {
    throw Object.assign(new Error("No referral payout account linked to remove"), {
      statusCode: 400,
    });
  }

  const openReferralPayout = await ReferralPayout.exists({
    referrer: userId,
    status: "REQUESTED",
  });
  if (openReferralPayout) {
    throw Object.assign(
      new Error(
        "You have a pending referral payout request. Wait for management to process it before removing or changing your referral bank account.",
      ),
      { statusCode: 409 },
    );
  }

  await User.findByIdAndUpdate(userId, {
    $unset: { referralBankDetails: 1, referralRecipientCode: 1 },
  });

  return { removed: true };
};

module.exports = {
  ensureUserReferralCode,
  calculateAffiliateReward,
  processReferralCommission,
  recordBookingReferral,
  getReferralStats,
  applyReferralCode,
  requestReferralPayout,
  setupReferralPayoutMethod,
  removeReferralPayoutMethod,
  getUserReferralPayoutReceipt,
  flagReferralPayoutIssue,
};
