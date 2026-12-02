const User = require("../../models/client/user.schema");
const IdentityVerification = require("../../models/client/identityVerification.schema");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const asyncHandler = require("express-async-handler");
const cloudinary = require("../../utils/cloudinary");
const otpService = require("../../services/otp.service");

const PROFILE_UPLOAD_MAX_AGE_MS = 60 * 60 * 1000;
const PUBLIC_ID_PATTERN = /^[A-Za-z0-9_\-/]{1,255}$/;

// Client uploads use an unsigned preset, so the server must prove a submitted
// asset is a fresh image nobody else owns before accepting (and later deleting) it.
async function validateNewProfilePicture(userId, picture) {
  const { url, publicId } = picture;
  if (typeof publicId !== "string" || !PUBLIC_ID_PATTERN.test(publicId) || publicId.includes("..")) {
    return { ok: false, message: "Invalid profile picture reference." };
  }
  const cloudName = cloudinary.config().cloud_name;
  const expectedPrefix = `https://res.cloudinary.com/${cloudName}/image/upload/`;
  if (typeof url !== "string" || !url.startsWith(expectedPrefix) || !url.includes(`/${publicId}.`)) {
    return { ok: false, message: "Profile picture URL does not match the uploaded image." };
  }
  if (await User.exists({ _id: { $ne: userId }, "profilePicture.publicId": publicId })) {
    return { ok: false, message: "This image cannot be used as your profile picture." };
  }
  const EventMedia = require("../../models/client/eventMedia.schema");
  const tracked = await EventMedia.findOne({
    publicId,
    owner: userId,
    state: { $in: ["READY", "ATTACHED"] },
  }).lean();
  if (tracked && tracked.url === url) {
    return { ok: true };
  }
  try {
    const resource = await cloudinary.api.resource(publicId, { resource_type: "image" });
    const createdAt = new Date(resource?.created_at).getTime();
    if (!Number.isFinite(createdAt) || Date.now() - createdAt > PROFILE_UPLOAD_MAX_AGE_MS) {
      return { ok: false, message: "Please upload a new image for your profile picture." };
    }
  } catch {
    return { ok: false, message: "Profile picture could not be verified. Please upload it again." };
  }
  return { ok: true };
}

// @desc    Look up a user by email (lightweight — name + email + picture only)
// @route   GET /api/user-info/lookup?email=...
// @access  Private
const lookupUserByEmail = asyncHandler(async (req, res) => {
  const { email } = req.query;

  if (!email || typeof email !== "string" || !email.trim()) {
    return res.status(400).json({ success: false, message: "Email query param is required." });
  }

  const user = await User.findOne({ email: email.toLowerCase().trim() })
    .select("firstName surname email profilePicture")
    .lean();

  if (!user) {
    return res.status(404).json({ success: false, message: "No user found with that email." });
  }

  res.status(200).json({
    success: true,
    data: {
      id: user._id,
      firstName: user.firstName,
      surname: user.surname,
      fullName: `${user.firstName || ""} ${user.surname || ""}`.trim(),
      email: user.email,
      profilePicture: user.profilePicture,
    },
  });
});

// @desc    Get user by ID
// @route   GET /api/user-info/:id
// @access  Private
const getUserById = asyncHandler(async (req, res) => {
  const { id } = req.params;

  // Ownership check: users can only view their own profile
  if (req.user.id !== id) {
    return res.status(403).json({ message: "Not authorized to view this profile." });
  }

  const user = await User.findById(id).lean();

  if (!user) {
    return res.status(404).json({ message: "User not found." });
  }

  // Remove sensitive fields
  user.id = user._id;
  user.hasPassword = !!user.password;
  delete user.password;
  delete user.refreshToken;

  res.json(user);
});

// @desc    Update user profile
// @route   PATCH /api/user-info/:id
// @access  Private (owner only)
const updateUser = asyncHandler(async (req, res) => {
  const { id } = req.params;

  // Ownership check
  if (req.user.id !== id) {
    return res.status(403).json({ message: "Not authorized to update this profile." });
  }

  // Whitelist ONLY safe fields — roles (restricted to toggling 'organiser'), isActive, isIdentityVerified,
  // isPhoneVerified, phoneVerifiedAt are admin-only and NOT accepted here
  const {
    firstName,
    surname,
    preferredFirstName,
    phoneNumber,
    email,
    dob,
    password,
    residentialAddress,
    emergencyContact,
    preferredLanguage,
    profilePicture,
    privacyPreferences,
    roles,
  } = req.body;

  const user = await User.findById(id).exec();
  if (!user) return res.status(404).json({ message: "User not found." });

  if (password !== undefined || (email !== undefined && (typeof email !== "string" || email.trim().toLowerCase() !== user.email))) {
    return res.status(400).json({ success: false, message: "Use the verified email-change or password-reset flow to change account credentials." });
  }

  if (firstName !== undefined && (typeof firstName !== "string" || !firstName.trim())) {
    return res.status(400).json({ success: false, message: "First name cannot be empty." });
  }
  if (surname !== undefined && (typeof surname !== "string" || !surname.trim())) {
    return res.status(400).json({ success: false, message: "Surname cannot be empty." });
  }

  let parsedDob;
  if (dob !== undefined) {
    if (dob === null || (typeof dob !== "string" && typeof dob !== "number" && !(dob instanceof Date))) {
      return res.status(400).json({ success: false, message: "Invalid date of birth." });
    }
    parsedDob = new Date(dob);
    if (Number.isNaN(parsedDob.getTime())) {
      return res.status(400).json({ success: false, message: "Invalid date of birth." });
    }
  }

  const firstNameChanged =
    firstName !== undefined && firstName.trim() !== (user.firstName || "").trim();
  const surnameChanged =
    surname !== undefined && surname.trim() !== (user.surname || "").trim();
  const currentDobMs = user.dob ? new Date(user.dob).getTime() : null;
  const dobChanged = dob !== undefined && currentDobMs !== parsedDob.getTime();

  if (firstNameChanged || surnameChanged || dobChanged) {
    const activeKyc = await IdentityVerification.findOne({
      userId: user._id,
      status: { $in: ["pending", "approved"] },
    })
      .sort({ createdAt: -1 })
      .select("status")
      .lean();

    if (user.isIdentityVerified || activeKyc?.status === "approved") {
      return res.status(409).json({
        success: false,
        code: "LEGAL_IDENTITY_LOCKED_VERIFIED",
        message:
          "Your legal name and date of birth are locked because they match your verified ID. Update your preferred name instead, or contact support if your legal details changed.",
      });
    }

    if (activeKyc?.status === "pending") {
      return res.status(409).json({
        success: false,
        code: "LEGAL_IDENTITY_LOCKED_PENDING_KYC",
        message:
          "Your legal name and date of birth cannot be changed while identity verification is in review. Cancel your pending verification request first to make corrections.",
      });
    }
  }

  const phoneChanged = phoneNumber !== undefined && phoneNumber !== user.phoneNumber;
  if (phoneChanged) {
    if (typeof phoneNumber !== "string") return res.status(400).json({ message: "Invalid phone number." });
    user.isPhoneVerified = false;
    user.phoneVerifiedAt = null;
  }

  if (firstName !== undefined) user.firstName = firstName.trim();
  if (surname !== undefined) user.surname = surname.trim();
  user.preferredFirstName = preferredFirstName ?? user.preferredFirstName;
  user.phoneNumber = phoneNumber ?? user.phoneNumber;
  if (parsedDob !== undefined) user.dob = parsedDob;

  // Handle Profile Picture update. The previous asset is only deleted after the
  // new profile is saved, and only when this user was its sole owner.
  let replacedProfilePublicId = null;
  if (profilePicture && typeof profilePicture === 'object') {
    const nextPublicId = profilePicture.publicId || null;
    const currentPublicId = user.profilePicture?.publicId || null;
    if (nextPublicId !== currentPublicId) {
      if (nextPublicId) {
        const validation = await validateNewProfilePicture(user._id, profilePicture);
        if (!validation.ok) {
          return res.status(400).json({ success: false, code: "INVALID_PROFILE_PICTURE", message: validation.message });
        }
      }
      replacedProfilePublicId = currentPublicId;
      user.profilePicture = {
        url: nextPublicId ? profilePicture.url : null,
        publicId: nextPublicId,
      };
    }
  }

  // Robustly update nested objects
  if (residentialAddress) {
    user.residentialAddress = { ...(user.residentialAddress?.toObject?.() || user.residentialAddress || {}), ...residentialAddress };
  }
  if (emergencyContact) {
    user.emergencyContact = { ...(user.emergencyContact?.toObject?.() || user.emergencyContact || {}), ...emergencyContact };
  }

  user.preferredLanguage = preferredLanguage ?? user.preferredLanguage;

  if (privacyPreferences && typeof privacyPreferences === "object") {
    const prevPrivacy = user.privacyPreferences?.toObject?.() || user.privacyPreferences || {};
    const nextPrivacy = { ...prevPrivacy };
    for (const key of ["readReceipts", "searchIndexing", "showLocationOnReviews", "showEventTypeOnReviews"]) {
      if (typeof privacyPreferences[key] === "boolean") {
        nextPrivacy[key] = privacyPreferences[key];
      }
    }
    user.privacyPreferences = nextPrivacy;
  }

  // Safe update for roles: users can toggle "organiser" themselves but cannot assign "admin" or "staff"
  if (roles && Array.isArray(roles)) {
    const allowedRoles = ["user", "organiser"];
    const verifiedRoles = roles.filter(role => allowedRoles.includes(role));
    const existingRestrictedRoles = user.roles.filter(role => !allowedRoles.includes(role));
    user.roles = [...new Set([...existingRestrictedRoles, ...verifiedRoles])];
  }

  const updatedUser = await user.save();

  if (updatedUser.profilePicture?.publicId) {
    const EventMedia = require("../../models/client/eventMedia.schema");
    await EventMedia.updateOne(
      { owner: updatedUser._id, publicId: updatedUser.profilePicture.publicId },
      { $set: { state: "ATTACHED" } }
    ).catch(() => {});
  }

  if (replacedProfilePublicId) {
    try {
      const stillReferenced = await User.exists({ "profilePicture.publicId": replacedProfilePublicId });
      if (!stillReferenced) await cloudinary.uploader.destroy(replacedProfilePublicId);
    } catch (err) {
      console.error("[CLOUDINARY DELETE ERROR]", err?.message || err);
    }
  }

  if (phoneChanged) {
    try {
      const { syncUserEvents } = require("./event.controller");
      const { syncUserEventCenters } = require("./eventCenter.controller");
      await Promise.all([
        syncUserEvents(updatedUser._id),
        syncUserEventCenters(updatedUser._id),
      ]);
    } catch (syncErr) {
      console.warn("[PHONE CHANGE SYNC ERROR]", syncErr);
    }
  }

  res.json({
    message: `User ${updatedUser.firstName} ${updatedUser.surname} updated successfully.`,
    user: {
      id: updatedUser._id,
      email: updatedUser.email,
      firstName: updatedUser.firstName,
      surname: updatedUser.surname,
      preferredFirstName: updatedUser.preferredFirstName,
      phoneNumber: updatedUser.phoneNumber,
      roles: updatedUser.roles,
      authProvider: updatedUser.authProvider,
      googleId: updatedUser.googleId,
      appleId: updatedUser.appleId,
      dob: updatedUser.dob,
      profilePicture: updatedUser.profilePicture,
      residentialAddress: updatedUser.residentialAddress,
      emergencyContact: updatedUser.emergencyContact,
      preferredLanguage: updatedUser.preferredLanguage,
      privacyPreferences: updatedUser.privacyPreferences,
      isActive: updatedUser.isActive,
      isIdentityVerified: updatedUser.isIdentityVerified,
      isEmailVerified: updatedUser.isEmailVerified,
      emailVerifiedAt: updatedUser.emailVerifiedAt,
      isPhoneVerified: updatedUser.isPhoneVerified,
      phoneVerifiedAt: updatedUser.phoneVerifiedAt,
      hasPassword: !!updatedUser.password,
    },
  });
});

// @desc    Self-service account closure when zero active obligations exist; 409 support escalation otherwise
// @route   DELETE /api/user-info/:id
// @access  Private (owner only)
const deleteUserAccount = asyncHandler(async (req, res) => {
  const { id } = req.params;

  if (req.user.id !== id) {
    return res.status(403).json({ message: "Not authorized to delete this account." });
  }

  const user = await User.findById(id).exec();
  if (!user) {
    return res.status(404).json({ message: "User not found." });
  }

  const Event = require("../../models/client/event.schema");
  const EventCenter = require("../../models/client/eventCenter.schema");
  const EventBooking = require("../../models/client/eventBooking.schema");
  const UserEventTicket = require("../../models/client/userEventTicket.schema");
  const EventCenterBooking = require("../../models/client/eventCenterBooking.schema");
  const EventRefund = require("../../models/client/eventRefund.schema");
  const EventCenterRefund = require("../../models/client/eventCenterRefund.schema");
  const VenuePayout = require("../../models/client/venuePayout.schema");

  const now = new Date();
  let blockers = [];
  try {
    const [
      activeEventListings,
      activeVenueListings,
      unredeemedTickets,
      pendingEventCheckouts,
      activeVenueBookings,
      openEventRefunds,
      openVenueRefunds,
      pendingVenuePayouts,
    ] = await Promise.all([
      Event.countDocuments({
        createdBy: user._id,
        status: { $in: ["LISTED", "ACTION_REQUIRED"] },
      }),
      EventCenter.countDocuments({
        createdBy: user._id,
        status: { $in: ["LISTED", "ACTION_REQUIRED"] },
      }),
      UserEventTicket.countDocuments({
        owner: user._id,
        status: "UNREDEEMED",
      }),
      EventBooking.countDocuments({
        buyer: user._id,
        $or: [
          { paymentStatus: "PENDING", createdAt: { $gte: new Date(now.getTime() - 24 * 3600000) } },
          { paymentResolutionRequired: true },
        ],
      }),
      EventCenterBooking.countDocuments({
        $or: [{ buyer: user._id }, { organiser: user._id }],
        status: { $in: ["PENDING_PAYMENT", "PENDING_REVIEW", "CONFIRMED", "ACTIVE"] },
      }),
      EventRefund.countDocuments({
        $or: [{ buyer: user._id }, { organiser: user._id }],
        status: { $nin: ["CONFIRMED_BY_BUYER", "CANCELLED"] },
      }),
      EventCenterRefund.countDocuments({
        $or: [{ buyer: user._id }, { organiser: user._id }],
        status: { $nin: ["CONFIRMED_BY_BUYER", "CANCELLED"] },
      }),
      VenuePayout.countDocuments({
        organiser: user._id,
        status: { $nin: ["COMPLETED", "CANCELLED"] },
      }),
    ]);

    if (activeEventListings > 0 || activeVenueListings > 0) {
      blockers.push("Active published or action-required listings");
    }
    if (unredeemedTickets > 0 || pendingEventCheckouts > 0) {
      blockers.push("Unredeemed event tickets or pending checkouts");
    }
    if (activeVenueBookings > 0) {
      blockers.push("Upcoming or active venue bookings");
    }
    if (openEventRefunds > 0 || openVenueRefunds > 0) {
      blockers.push("Open buyer or organiser refund settlements");
    }
    if (pendingVenuePayouts > 0) {
      blockers.push("Pending organiser payouts");
    }
  } catch {
    blockers = ["Active obligations require support review before closure"];
  }

  if (blockers.length > 0) {
    return res.status(409).json({
      success: false,
      code: "ACCOUNT_CLOSURE_REQUIRES_SUPPORT",
      blockers,
      message:
        "Immediate deletion is paused because your account has active bookings, listings, refunds, or payouts. Submit an Account Closure Request so Support can settle and close your account.",
    });
  }

  const oldPublicId = user.profilePicture?.publicId || null;

  user.isActive = false;
  user.closedAt = now;
  user.firstName = "Deleted";
  user.surname = "User";
  user.preferredFirstName = "";
  user.email = `deleted+${user._id}@closed.munasaba.local`;
  user.phoneNumber = "";
  user.isEmailVerified = false;
  user.emailVerifiedAt = null;
  user.isPhoneVerified = false;
  user.phoneVerifiedAt = null;
  user.isIdentityVerified = false;
  user.googleId = undefined;
  user.appleId = undefined;
  user.password = undefined;
  user.refreshToken = "";
  user.pushTokens = [];
  user.residentialAddress = {};
  user.emergencyContact = {};
  user.bankDetails = {};
  user.vendorAccountCode = null;
  user.paystackSubaccountCode = null;
  user.profilePicture = { url: null, publicId: null };
  user.wishlistEvents = [];
  user.wishlistEventCenters = [];
  user.sessionVersion = (user.sessionVersion || 0) + 1;

  await user.save();

  await Promise.allSettled([
    Event.deleteMany({ createdBy: user._id, status: "IN_PROGRESS" }),
    EventCenter.updateMany(
      { createdBy: user._id, status: { $in: ["IN_PROGRESS", "UNLISTED"] } },
      { $set: { status: "ARCHIVED" } }
    ),
    IdentityVerification.updateMany(
      { userId: user._id, status: "pending" },
      { $set: { status: "cancelled", supersededAt: now } }
    ),
  ]);

  if (oldPublicId) {
    try {
      const stillReferenced = await User.exists({ "profilePicture.publicId": oldPublicId });
      if (!stillReferenced) await cloudinary.uploader.destroy(oldPublicId);
    } catch (err) {
      console.error("[CLOSURE CLOUDINARY DELETE ERROR]", err?.message || err);
    }
  }

  return res.json({
    success: true,
    closed: true,
    message: "Your account and personal data have been permanently deleted.",
  });
});

// 📧 Request OTP to change email
const requestChangeEmailOTP = asyncHandler(async (req, res) => {
  let { newEmail } = req.body;
  if (!newEmail || typeof newEmail !== "string" || !newEmail.trim()) {
    return res.status(400).json({ success: false, message: "New email is required." });
  }

  newEmail = newEmail.trim().toLowerCase();

  const user = await User.findById(req.user.id).exec();
  if (!user) {
    return res.status(404).json({ success: false, message: "User not found." });
  }

  if (user.email.toLowerCase() === newEmail) {
    return res.status(400).json({ success: false, message: "New email cannot be the same as your current email." });
  }

  // Check if email is already taken by another person
  const existingUser = await User.findOne({ email: newEmail, _id: { $ne: user._id } }).lean().exec();
  if (existingUser) {
    return res.status(409).json({
      success: false,
      message: "The address has been taken",
    });
  }

  // Generate and send OTP
  await otpService.requestOTP(newEmail, "email_change");

  res.json({
    success: true,
    message: `Verification code sent to ${newEmail}`,
  });
});

// ✅ Verify OTP and update email (resets auth forms to local)
const verifyChangeEmailOTP = asyncHandler(async (req, res) => {
  let { newEmail, code } = req.body;
  if (!newEmail || !code) {
    return res.status(400).json({ success: false, message: "Email and verification code are required." });
  }

  newEmail = newEmail.trim().toLowerCase();

  const user = await User.findById(req.user.id).exec();
  if (!user) {
    return res.status(404).json({ success: false, message: "User not found." });
  }

  // Ensure not taken concurrently
  const existingUser = await User.findOne({ email: newEmail, _id: { $ne: user._id } }).lean().exec();
  if (existingUser) {
    return res.status(409).json({
      success: false,
      message: "The address has been taken",
    });
  }

  // Verify OTP
  const result = await otpService.verifyOTP(newEmail, code.trim(), "email_change", { consume: true });
  if (!result.success) {
    return res.status(400).json({
      success: false,
      message: result.message || "Invalid verification code",
    });
  }

  // Update user email and mark as verified
  user.email = newEmail;
  user.isEmailVerified = true;
  user.emailVerifiedAt = new Date();

  // Reset all other auth forms to local
  user.authProvider = "local";
  user.googleId = undefined;

  // Set the new version in memory so the issued tokens carry the persisted value.
  user.sessionVersion = (user.sessionVersion || 0) + 1;
  // Generate new tokens for the updated email
  const accessToken = jwt.sign(
    { accountType: "client", UserInfo: { id: user._id, email: user.email, roles: user.roles, sessionVersion: user.sessionVersion || 0 } },
    process.env.ACCESS_TOKEN_SECRET,
    { expiresIn: "15m" }
  );

  const refreshToken = jwt.sign(
    { accountType: "client", id: user._id, email: user.email, sessionVersion: user.sessionVersion || 0 },
    process.env.REFRESH_TOKEN_SECRET,
    { expiresIn: "7d" }
  );

  user.refreshToken = refreshToken;
  const updatedUser = await user.save();

  if (updatedUser.profilePicture?.publicId) {
    const EventMedia = require("../../models/client/eventMedia.schema");
    await EventMedia.updateOne(
      { owner: updatedUser._id, publicId: updatedUser.profilePicture.publicId },
      { $set: { state: "ATTACHED" } }
    ).catch(() => {});
  }

  // Auto-sync event centers and events
  try {
    const { syncUserEventCenters } = require("./eventCenter.controller");
    const { syncUserEvents } = require("./event.controller");
    await syncUserEventCenters(updatedUser._id);
    await syncUserEvents(updatedUser._id);
  } catch (syncErr) {
    console.warn("[SYNC ERROR]", syncErr);
  }

  res.json({
    success: true,
    message: "Email address changed and verified successfully.",
    data: {
      user: {
        id: updatedUser._id,
        firstName: updatedUser.firstName,
        surname: updatedUser.surname,
        preferredFirstName: updatedUser.preferredFirstName,
        phoneNumber: updatedUser.phoneNumber,
        email: updatedUser.email,
        dob: updatedUser.dob,
        roles: updatedUser.roles,
        isEmailVerified: updatedUser.isEmailVerified,
        emailVerifiedAt: updatedUser.emailVerifiedAt,
        isPhoneVerified: updatedUser.isPhoneVerified,
        phoneVerifiedAt: updatedUser.phoneVerifiedAt,
        isIdentityVerified: updatedUser.isIdentityVerified,
        residentialAddress: updatedUser.residentialAddress,
        emergencyContact: updatedUser.emergencyContact,
        profilePicture: updatedUser.profilePicture,
        authProvider: updatedUser.authProvider,
        googleId: updatedUser.googleId,
        hasPassword: !!updatedUser.password,
      },
      accessToken,
      refreshToken,
    },
  });
});

module.exports = {
  lookupUserByEmail,
  getUserById,
  updateUser,
  deleteUserAccount,
  requestChangeEmailOTP,
  verifyChangeEmailOTP,
};
