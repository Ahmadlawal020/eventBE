const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const asyncHandler = require("express-async-handler");
const crypto = require("crypto");
const Staff = require("../../models/management/staff.schema");
const { ADMIN_ROLES } = require("../../middleware/management/verifyAdmin");
const { recordAdminAction } = require("../../services/management/adminAudit.service");
const OTPService = require("../../services/otp.service");
const platformSettingsService = require("../../services/platformSettings.service");
const { activeStaff } = require("../../services/management/geographicPolicy");

const REFRESH_COOKIE_NAME = "munasaba_admin_refresh";
const REFRESH_GRACE_WINDOW_MS = 60 * 1000;
const ACCESS_TOKEN_TTL_MINUTES = 15;
const DEFAULT_SESSION_TIMEOUT_MINUTES = 120;
const MIN_SESSION_TIMEOUT_MINUTES = 5;
const MAX_SESSION_TIMEOUT_MINUTES = 480;
const ABSOLUTE_SESSION_MAX_SECONDS = 24 * 60 * 60;

const clampSessionTimeoutMinutes = (value) =>
  Math.min(
    MAX_SESSION_TIMEOUT_MINUTES,
    Math.max(
      MIN_SESSION_TIMEOUT_MINUTES,
      Number(value) || DEFAULT_SESSION_TIMEOUT_MINUTES,
    ),
  );

const hashInviteToken = (token) => crypto.createHash("sha256").update(token).digest("hex");
const refreshCookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
  maxAge: ABSOLUTE_SESSION_MAX_SECONDS * 1000,
  path: "/api/admin/auth",
};

const setRefreshCookie = (res, refreshToken, maxAgeMs = ABSOLUTE_SESSION_MAX_SECONDS * 1000) => {
  res.cookie(REFRESH_COOKIE_NAME, refreshToken, {
    ...refreshCookieOptions,
    maxAge: maxAgeMs,
  });
};

const clearRefreshCookie = (res) => {
  res.clearCookie(REFRESH_COOKIE_NAME, {
    httpOnly: refreshCookieOptions.httpOnly,
    secure: refreshCookieOptions.secure,
    sameSite: refreshCookieOptions.sameSite,
    path: refreshCookieOptions.path,
  });
};

const generateTokens = (
  user,
  sessionTimeoutMinutes = DEFAULT_SESSION_TIMEOUT_MINUTES,
  options = {},
) => {
  const { _id: id, email, roles } = user;
  const clampedMinutes = clampSessionTimeoutMinutes(sessionTimeoutMinutes);
  const accessTtlMinutes = Math.min(ACCESS_TOKEN_TTL_MINUTES, clampedMinutes);

  const accessToken = jwt.sign(
    { accountType: "management", UserInfo: { id, email, roles, sessionVersion: user.sessionVersion || 0 } },
    process.env.ACCESS_TOKEN_SECRET,
    { expiresIn: `${accessTtlMinutes}m` },
  );

  const refreshTtlSeconds = Number.isFinite(options.refreshExpiresAtSeconds)
    ? Math.max(
        1,
        Math.min(
          ABSOLUTE_SESSION_MAX_SECONDS,
          Math.floor(options.refreshExpiresAtSeconds - Date.now() / 1000),
        ),
      )
    : ABSOLUTE_SESSION_MAX_SECONDS;

  const refreshToken = jwt.sign(
    {
      accountType: "management",
      id,
      email,
      sessionVersion: user.sessionVersion || 0,
      jti: crypto.randomUUID(),
    },
    process.env.REFRESH_TOKEN_SECRET,
    { expiresIn: refreshTtlSeconds },
  );

  return { accessToken, refreshToken, refreshMaxAgeMs: refreshTtlSeconds * 1000 };
};

const getAdminUserPayload = (user, sessionTimeoutMinutes = DEFAULT_SESSION_TIMEOUT_MINUTES) => ({
  id: user._id,
  email: user.email,
  firstName: user.firstName,
  surname: user.surname,
  roles: user.roles,
  pageOverrides: user.pageOverrides,
  profilePicture: user.profilePicture,
  geographicAccess: require("../../services/management/geographicPolicy").accessFor(user),
  dataRestrictions: user.dataRestrictions,
  sessionTimeoutMinutes: clampSessionTimeoutMinutes(sessionTimeoutMinutes),
});

const handleAdminLogin = asyncHandler(async (req, res) => {
  let { email, password, role } = req.body;

  if (!email || !password) {
    return res.status(400).json({ success: false, message: "Email and password required" });
  }

  email = email.trim().toLowerCase();

  const foundAdmin = await Staff.findOne({ email }).exec();
  if (!foundAdmin || !foundAdmin.isActive || (foundAdmin.status && foundAdmin.status !== "active") || (foundAdmin.accountStatus && foundAdmin.accountStatus !== "Active")) {
    return res.status(401).json({ success: false, message: "Invalid admin credentials" });
  }
  const now = new Date();
  if (foundAdmin.lockoutUntil && foundAdmin.lockoutUntil > now) {
    return res.status(423).json({ success: false, message: "Account temporarily locked. Try again later" });
  }

  const hasAdminRole = foundAdmin.roles?.some((r) => ADMIN_ROLES.includes(r));
  if (!hasAdminRole) {
    return res.status(403).json({ success: false, message: "Admin access required" });
  }

  // Validate specific role selected by the user
  if (role) {
    const normalizedRole = role.toLowerCase().trim();
    const roleMapping = {
      finance: ["finance_admin", "finance_manager", "finance", "super_admin", "superadmin", "admin"],
      finance_admin: ["finance_admin", "finance_manager", "finance", "super_admin", "superadmin", "admin"],
      finance_manager: ["finance_admin", "finance_manager", "finance", "super_admin", "superadmin", "admin"],
      finance_ops: ["finance_ops", "super_admin", "superadmin", "admin"],
      compliance_auditor: ["compliance_auditor", "auditor", "super_admin", "superadmin", "admin"],
      auditor: ["compliance_auditor", "auditor", "super_admin", "superadmin", "admin"],
      modarator: ["moderator", "super_admin", "superadmin", "admin"],
      moderator: ["moderator", "super_admin", "superadmin", "admin"],
      marketplace_ops: ["marketplace_ops", "operations_admin", "super_admin", "superadmin", "admin"],
      operations_admin: ["marketplace_ops", "operations_admin", "super_admin", "superadmin", "admin"],
      ops: ["marketplace_ops", "operations_admin", "super_admin", "superadmin", "admin"],
      support: ["support_admin", "support", "super_admin", "superadmin", "admin"],
      support_admin: ["support_admin", "support", "super_admin", "superadmin", "admin"],
      superadmin: ["super_admin", "superadmin", "admin"],
      super_admin: ["super_admin", "superadmin", "admin"],
      admin: ["super_admin", "superadmin", "admin"],
    };

    const allowedDbRoles = roleMapping[normalizedRole] || [normalizedRole];
    const hasSelectedRole = foundAdmin.roles?.some((r) => allowedDbRoles.includes(r.toLowerCase()));
    if (!hasSelectedRole) {
      return res.status(403).json({
        success: false,
        message: `Account does not have authorization for the selected role: ${role}`,
      });
    }
  }

  const match = await bcrypt.compare(password, foundAdmin.password || "");
  if (!match) {
    foundAdmin.failedLoginAttempts += 1;
    if (foundAdmin.failedLoginAttempts >= 5) foundAdmin.lockoutUntil = new Date(Date.now() + 15 * 60 * 1000);
    await foundAdmin.save();
    return res.status(401).json({ success: false, message: "Invalid admin credentials" });
  }

  const platformSettings = await platformSettingsService.getPlatformSettings();
  const { accessToken, refreshToken } = generateTokens(
    foundAdmin,
    platformSettings.sessionTimeoutMinutes,
  );
  foundAdmin.refreshToken = refreshToken;
  foundAdmin.previousRefreshToken = null;
  foundAdmin.previousRefreshTokenExpiresAt = null;
  foundAdmin.lastLoginAt = new Date();
  foundAdmin.lastActiveAt = new Date();
  foundAdmin.failedLoginAttempts = 0;
  foundAdmin.lockoutUntil = null;
  await foundAdmin.save();
  setRefreshCookie(res, refreshToken);

  await recordAdminAction({
    req: { ...req, user: { id: foundAdmin._id } },
    action: "ADMIN_LOGIN",
    targetType: "Admin",
    targetId: foundAdmin._id,
  });

  res.json({
    success: true,
    message: "Admin login successful",
    data: {
      user: getAdminUserPayload(foundAdmin, platformSettings.sessionTimeoutMinutes),
      accessToken,
    },
  });
});

const handleAdminRefreshToken = asyncHandler(async (req, res) => {
  const refreshToken = req.cookies?.[REFRESH_COOKIE_NAME] ?? req.body?.refreshToken;
  if (!refreshToken) {
    if (req.body?.restore === true) return res.status(200).json({ success: true, message: "No active session" });
    return res.status(401).json({ success: false, message: "Refresh token required" });
  }
  const forbidden = () => {
    clearRefreshCookie(res);
    return res.status(403).json({ success: false, message: "Forbidden" });
  };
  const isClientDisconnected = () => Boolean(req.aborted || res.writableEnded || res.destroyed);
  if (typeof refreshToken !== "string" || refreshToken.length > 8192) return forbidden();

  const now = new Date();
  const foundAdmin = await Staff.findOne({
    $or: [
      { refreshToken: { $eq: refreshToken } },
      {
        previousRefreshToken: { $eq: refreshToken },
        previousRefreshTokenExpiresAt: { $gt: now },
        refreshToken: { $nin: [null, ""] },
      },
    ],
  })
    .select("+previousRefreshToken +previousRefreshTokenExpiresAt")
    .exec();
  if (!activeStaff(foundAdmin)) return forbidden();

  const hasAdminRole = foundAdmin.roles?.some((role) => ADMIN_ROLES.includes(role));
  if (!hasAdminRole) {
    clearRefreshCookie(res);
    return res.status(403).json({ success: false, message: "Admin access required" });
  }

  // Synchronous verification keeps every failure inside asyncHandler.
  let decoded;
  try {
    decoded = jwt.verify(refreshToken, process.env.REFRESH_TOKEN_SECRET);
  } catch {
    return forbidden();
  }
  if (decoded.accountType !== "management" || foundAdmin.email !== decoded.email || (decoded.sessionVersion || 0) !== (foundAdmin.sessionVersion || 0)) {
    return forbidden();
  }
  if (typeof decoded.exp === "number" && decoded.exp * 1000 <= Date.now()) {
    return forbidden();
  }

  const remainingRefreshMaxAgeMs =
    typeof decoded.exp === "number"
      ? Math.max(
          1000,
          Math.min(ABSOLUTE_SESSION_MAX_SECONDS * 1000, decoded.exp * 1000 - Date.now()),
        )
      : ABSOLUTE_SESSION_MAX_SECONDS * 1000;
  const shouldTouchActivity = req.body?.active !== false;

  const platformSettings = await platformSettingsService.getPlatformSettings();
  const clampedTimeoutMinutes = clampSessionTimeoutMinutes(
    platformSettings.sessionTimeoutMinutes,
  );
  // Enforce true idle session timeout when lastActiveAt exceeds configured window.
  if (
    foundAdmin.lastActiveAt &&
    Date.now() - new Date(foundAdmin.lastActiveAt).getTime() >
      clampedTimeoutMinutes * 60 * 1000
  ) {
    await Staff.updateOne(
      {
        _id: foundAdmin._id,
        $or: [
          { refreshToken: { $eq: refreshToken } },
          { previousRefreshToken: { $eq: refreshToken } },
        ],
      },
      {
        $set: { refreshToken: "" },
        $unset: { previousRefreshToken: "", previousRefreshTokenExpiresAt: "" },
      },
    );
    clearRefreshCookie(res);
    return res
      .status(403)
      .json({ success: false, code: "IDLE_TIMEOUT", message: "Session expired due to inactivity" });
  }

  if (isClientDisconnected()) return;

  const isGraceWindowMatch =
    foundAdmin.refreshToken !== refreshToken &&
    foundAdmin.previousRefreshToken === refreshToken &&
    Boolean(foundAdmin.previousRefreshTokenExpiresAt) &&
    new Date(foundAdmin.previousRefreshTokenExpiresAt) > now;

  if (isGraceWindowMatch) {
    const { accessToken } = generateTokens(foundAdmin, clampedTimeoutMinutes, {
      refreshExpiresAtSeconds: decoded.exp,
    });
    if (shouldTouchActivity) {
      await Staff.updateOne(
        { _id: foundAdmin._id, refreshToken: { $eq: foundAdmin.refreshToken } },
        { $set: { lastActiveAt: new Date() } },
      );
    }
    setRefreshCookie(res, foundAdmin.refreshToken, remainingRefreshMaxAgeMs);

    return res.json({
      success: true,
      message: "Token refreshed",
      data: {
        user: getAdminUserPayload(foundAdmin, clampedTimeoutMinutes),
        accessToken,
      },
    });
  }

  const { accessToken, refreshToken: newRefresh, refreshMaxAgeMs } = generateTokens(
    foundAdmin,
    clampedTimeoutMinutes,
    { refreshExpiresAtSeconds: decoded.exp },
  );
  if (isClientDisconnected()) return;

  const rotationSet = {
    refreshToken: newRefresh,
    previousRefreshToken: refreshToken,
    previousRefreshTokenExpiresAt: new Date(Date.now() + REFRESH_GRACE_WINDOW_MS),
    ...(shouldTouchActivity ? { lastActiveAt: new Date() } : {}),
  };
  // Rotate atomically so two concurrent refreshes cannot both succeed.
  const rotated = await Staff.updateOne(
    { _id: foundAdmin._id, refreshToken: { $eq: refreshToken } },
    { $set: rotationSet },
  );
  if (!rotated.modifiedCount) {
    const latest = await Staff.findById(foundAdmin._id)
      .select("+previousRefreshToken +previousRefreshTokenExpiresAt")
      .exec();
    const latestGraceValid =
      latest &&
      activeStaff(latest) &&
      latest.refreshToken &&
      latest.previousRefreshToken === refreshToken &&
      latest.previousRefreshTokenExpiresAt &&
      new Date(latest.previousRefreshTokenExpiresAt) > new Date() &&
      (decoded.sessionVersion || 0) === (latest.sessionVersion || 0);
    if (!latestGraceValid) return forbidden();

    const { accessToken: recoveredAccessToken } = generateTokens(latest, clampedTimeoutMinutes, {
      refreshExpiresAtSeconds: decoded.exp,
    });
    setRefreshCookie(res, latest.refreshToken, remainingRefreshMaxAgeMs);
    return res.json({
      success: true,
      message: "Token refreshed",
      data: {
        user: getAdminUserPayload(latest, clampedTimeoutMinutes),
        accessToken: recoveredAccessToken,
      },
    });
  }
  setRefreshCookie(res, newRefresh, refreshMaxAgeMs);

  // The refresh token lives only in the HttpOnly cookie, never in script-readable JSON.
  res.json({
    success: true,
    message: "Token refreshed",
    data: {
      user: getAdminUserPayload(foundAdmin, clampedTimeoutMinutes),
      accessToken,
    },
  });
});

const handleAdminLogout = asyncHandler(async (req, res) => {
  const refreshToken = req.cookies?.[REFRESH_COOKIE_NAME] ?? req.body?.refreshToken;
  clearRefreshCookie(res);
  if (refreshToken === undefined) return res.sendStatus(204);
  if (typeof refreshToken !== "string" || !refreshToken.trim() || refreshToken.length > 8192) {
    return res.status(400).json({ success: false, message: "Invalid logout token." });
  }
  await Staff.updateOne(
    { refreshToken: { $eq: refreshToken } },
    {
      $set: { refreshToken: "" },
      $unset: { previousRefreshToken: "", previousRefreshTokenExpiresAt: "" },
    },
  );

  res.status(200).json({ success: true, message: "Admin logged out" });
});

const registerAdmin = asyncHandler(async (req, res) => {
  const { firstName, surname, email, password, roles } = req.body;
  const assignableRoles = [
    "super_admin",
    "compliance_auditor",
    "finance_admin",
    "finance_ops",
    "moderator",
    "marketplace_ops",
    "support_admin",
  ];

  if (!firstName || !surname || !email || !password) {
    return res.status(400).json({ success: false, message: "First name, surname, email, and password are required" });
  }

  const assignedRole = Array.isArray(roles) && roles.length === 1 ? roles[0] : null;
  if (!assignableRoles.includes(assignedRole) || typeof password !== "string" || password.length < 8) {
    return res.status(400).json({ success: false, message: "One valid role and a password of at least 8 characters are required." });
  }
  if (!require("../../services/management/geographicPolicy").isOwner(req.managementStaff)) {
    return res.status(403).json({ success: false, message: "Only the platform owner can register administrators." });
  }
  const requestingUser = req.user;

  const existingAdmin = await Staff.findOne({ email: email.toLowerCase() }).exec();
  if (existingAdmin) {
    return res.status(409).json({ success: false, message: "Admin with this email already exists" });
  }

  const newAdmin = await Staff.create({
    firstName,
    surname,
    email: email.toLowerCase(),
    password,
    roles: [assignedRole],
    geographicAccess: { mode: "scoped", grants: [] },
  });

  if (requestingUser && requestingUser.id) {
    await recordAdminAction({
      req: { ...req, user: requestingUser },
      action: "ADMIN_REGISTERED",
      targetType: "Admin",
      targetId: newAdmin._id,
      metadata: { email: newAdmin.email, roles: newAdmin.roles }
    });
  }

  res.status(201).json({
    success: true,
    message: "Admin registered successfully",
  });
});

const verifyInviteToken = asyncHandler(async (req, res) => {
  const { token } = req.query;

  if (!token) {
    return res.status(400).json({ success: false, message: "Invitation token required" });
  }

  const staff = await Staff.findOne({
    inviteToken: { $in: [hashInviteToken(token), token] },
    inviteTokenExpiresAt: { $gt: new Date() },
    status: "pending",
  });

  if (!staff) {
    return res.status(400).json({ success: false, message: "Invalid or expired invitation token" });
  }

  res.status(200).json({
    success: true,
    message: "Token is valid",
    data: {
      email: staff.email,
      firstName: staff.firstName,
      surname: staff.surname,
    },
  });
});

const acceptInvite = asyncHandler(async (req, res) => {
  const { token, password } = req.body;

  if (!token || !password) {
    return res.status(400).json({ success: false, message: "Token and password are required" });
  }
  if (typeof password !== "string" || password.length < 8) {
    return res.status(400).json({ success: false, message: "Password must be at least 8 characters" });
  }

  const staff = await Staff.findOne({
    inviteToken: { $in: [hashInviteToken(token), token] },
    inviteTokenExpiresAt: { $gt: new Date() },
    status: "pending",
  });

  if (!staff) {
    return res.status(400).json({ success: false, message: "Invalid or expired invitation token" });
  }

  // Set the password and activate the user
  staff.password = password;
  staff.status = "active";
  staff.isActive = true;
  staff.emailVerified = true;
  staff.activatedAt = new Date();
  staff.inviteToken = null;
  staff.inviteTokenExpiresAt = null;
  
  await staff.save();

  // Generate tokens so they are logged in immediately
  const platformSettings = await platformSettingsService.getPlatformSettings();
  const { accessToken, refreshToken } = generateTokens(
    staff,
    platformSettings.sessionTimeoutMinutes,
  );
  staff.refreshToken = refreshToken;
  staff.previousRefreshToken = null;
  staff.previousRefreshTokenExpiresAt = null;
  staff.lastLoginAt = new Date();
  staff.lastActiveAt = new Date();
  await staff.save();
  setRefreshCookie(res, refreshToken);

  await recordAdminAction({
    req: { ...req, user: { id: staff._id } },
    action: "STAFF_INVITE_ACCEPTED",
    targetType: "Admin",
    targetId: staff._id,
    metadata: { email: staff.email },
  });

  res.status(200).json({
    success: true,
    message: "Account activated successfully",
    data: {
      user: getAdminUserPayload(staff, platformSettings.sessionTimeoutMinutes),
      accessToken,
    },
  });
});

const requestPasswordReset = asyncHandler(async (req, res) => {
  let { email } = req.body;

  if (!email) {
    return res.status(400).json({ success: false, message: "Email is required" });
  }

  email = email.trim().toLowerCase();

  // Respond identically whether or not the account exists to prevent enumeration.
  const genericResponse = {
    success: true,
    message: "If an admin account exists for that email, a reset code has been sent.",
  };
  const foundAdmin = await Staff.findOne({ email }).exec();
  const hasAdminRole = foundAdmin?.roles?.some((role) => ADMIN_ROLES.includes(role));
  if (!foundAdmin || !hasAdminRole) {
    return res.status(200).json(genericResponse);
  }

  await OTPService.requestOTP(email, "password_change");

  res.status(200).json(genericResponse);
});

const updatePassword = asyncHandler(async (req, res) => {
  let { email, code, newPassword } = req.body;

  if (!email || !code || !newPassword) {
    return res.status(400).json({ success: false, message: "Email, code, and new password are required" });
  }

  if (newPassword.length < 8) {
    return res.status(400).json({ success: false, message: "Password must be at least 8 characters" });
  }

  email = email.trim().toLowerCase();

  const otpResult = await OTPService.verifyOTP(email, code, "password_change", { consume: true });
  if (!otpResult.success) {
    return res.status(400).json({ success: false, message: otpResult.message });
  }

  const foundAdmin = await Staff.findOne({ email }).exec();
  if (!foundAdmin) {
    return res.status(404).json({ success: false, message: "Admin not found" });
  }

  foundAdmin.password = newPassword;
  foundAdmin.refreshToken = "";
  foundAdmin.previousRefreshToken = null;
  foundAdmin.previousRefreshTokenExpiresAt = null;
  foundAdmin.sessionVersion = (foundAdmin.sessionVersion || 0) + 1;
  foundAdmin.failedLoginAttempts = 0;
  await foundAdmin.save();

  const OTP = require("../../models/client/otp.schema");
  await OTP.deleteMany({ identifier: email, type: "password_change" });

  res.status(200).json({
    success: true,
    message: "Password updated successfully",
  });
});

module.exports = {
  handleAdminLogin,
  handleAdminRefreshToken,
  handleAdminLogout,
  registerAdmin,
  verifyInviteToken,
  acceptInvite,
  requestPasswordReset,
  updatePassword,
};
