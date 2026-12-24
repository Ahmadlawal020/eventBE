const axios = require("axios");
const crypto = require("crypto");
const mongoose = require("mongoose");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const { OAuth2Client } = require("google-auth-library");
const asyncHandler = require("express-async-handler");
const User = require("../../models/client/user.schema");
const SignupVerification = require("../../models/client/signupVerification.schema");
const platformSettingsService = require("../../services/platformSettings.service");

const getConfiguredGoogleAudiences = () => [
  ...new Set(
    [
      process.env.MERCHANT_GOOGLE_CLIENT_IDS || "",
      process.env.GOOGLE_CLIENT_IDS || "",
      process.env.GOOGLE_IOS_CLIENT_ID || "",
      process.env.GOOGLE_ANDROID_CLIENT_ID || "",
      process.env.MERCHANT_GOOGLE_CLIENT_ID || "",
      process.env.GOOGLE_CLIENT_ID || "",
    ]
      .join(",")
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean),
  ),
];

const googleClient = new OAuth2Client(
  process.env.MERCHANT_GOOGLE_CLIENT_ID || process.env.GOOGLE_CLIENT_ID,
);

let cachedAppleKeys = null;
let cachedAppleKeysAt = 0;
const APPLE_KEYS_TTL_MS = 60 * 60 * 1000;

async function getAppleSigningKey(kid) {
  const now = Date.now();
  if (
    !cachedAppleKeys ||
    now - cachedAppleKeysAt > APPLE_KEYS_TTL_MS ||
    !cachedAppleKeys.some((k) => k.kid === kid)
  ) {
    const res = await axios.get("https://appleid.apple.com/auth/keys", {
      timeout: 10000,
    });
    cachedAppleKeys = Array.isArray(res.data?.keys) ? res.data.keys : [];
    cachedAppleKeysAt = now;
  }
  const jwk = cachedAppleKeys.find((k) => k.kid === kid);
  if (!jwk) throw new Error("Matching Apple signing key not found.");
  return crypto.createPublicKey({ key: jwk, format: "jwk" });
}

const getPlatformSettings = (...args) =>
  platformSettingsService.getPlatformSettings(...args);

const generateMerchantCode = () =>
  `MCH-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;

function ensureMerchantRole(user) {
  if (user.merchantProfile?.status === "SUSPENDED") {
    return { suspended: true, needsMerchantSetup: false };
  }
  const roles = Array.isArray(user.roles) ? [...user.roles] : ["user"];
  if (!roles.includes("merchant")) {
    roles.push("merchant");
  }
  user.roles = roles;
  const existingName =
    typeof user.merchantProfile?.businessName === "string"
      ? user.merchantProfile.businessName.trim()
      : "";
  user.merchantProfile = {
    businessName: existingName,
    outletAddress: user.merchantProfile?.outletAddress || "",
    merchantCode: user.merchantProfile?.merchantCode || generateMerchantCode(),
    status: "ACTIVE",
    activatedAt: user.merchantProfile?.activatedAt || new Date(),
  };
  return { suspended: false, needsMerchantSetup: !Boolean(existingName) };
}

const generateMerchantTokens = (user) => {
  const { _id: id, email, roles } = user;

  const accessToken = jwt.sign(
    {
      accountType: "client",
      appScope: "merchant",
      UserInfo: {
        id,
        email,
        roles,
        sessionVersion: user.sessionVersion || 0,
      },
    },
    process.env.ACCESS_TOKEN_SECRET,
    { expiresIn: "15m" },
  );

  const refreshToken = jwt.sign(
    {
      accountType: "client",
      appScope: "merchant",
      id,
      email,
      sessionVersion: user.sessionVersion || 0,
    },
    process.env.REFRESH_TOKEN_SECRET,
    { expiresIn: "7d" },
  );

  return { accessToken, refreshToken };
};

const serializeMerchantUser = (user) => ({
  id: user._id,
  email: user.email,
  firstName: user.firstName,
  surname: user.surname,
  phoneNumber: user.phoneNumber || "",
  roles: user.roles || [],
  authProvider: user.authProvider,
  profilePicture: user.profilePicture,
  isEmailVerified: Boolean(user.isEmailVerified),
  isPhoneVerified: Boolean(user.isPhoneVerified),
  isIdentityVerified: Boolean(user.isIdentityVerified),
  hasPassword: Boolean(user.password),
  merchantProfile: {
    businessName: user.merchantProfile?.businessName || "",
    outletAddress: user.merchantProfile?.outletAddress || "",
    merchantCode: user.merchantProfile?.merchantCode || "",
    status: user.merchantProfile?.status || "ACTIVE",
    activatedAt: user.merchantProfile?.activatedAt || null,
  },
});

const handleCheckMerchant = asyncHandler(async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  if (!email) {
    return res.status(400).json({ success: false, message: "Email required" });
  }

  const foundUser = await User.findOne({ email })
    .select("roles password authProvider isActive merchantProfile.status")
    .lean();

  return res.json({
    success: true,
    message: "Check complete",
    data: {
      exists: Boolean(foundUser),
      isMerchant: Boolean(foundUser?.roles?.includes("merchant")),
      hasPassword: Boolean(foundUser?.password),
      authProvider: foundUser?.authProvider || null,
      isActive: foundUser ? foundUser.isActive !== false : true,
      merchantStatus: foundUser?.merchantProfile?.status || null,
    },
  });
});

const handleMerchantSignup = asyncHandler(async (req, res) => {
  const {
    firstName,
    surname,
    password,
    dob,
    phoneNumber,
    businessName,
    outletAddress,
    authProvider = "local",
    googleId,
    googleSignupToken,
    appleId,
    appleSignupToken,
    emailVerificationToken,
  } = req.body;
  const email = String(req.body.email || "").trim().toLowerCase();

  const platformSettings = await getPlatformSettings();
  if (platformSettings.registrationEnabled === false) {
    return res.status(403).json({
      success: false,
      code: "REGISTRATION_DISABLED",
      message: "New account registrations are currently disabled.",
    });
  }
  if (authProvider === "google" && platformSettings.allowGoogleAuth === false) {
    return res.status(403).json({
      success: false,
      code: "GOOGLE_AUTH_DISABLED",
      message: "Google sign-in is currently disabled.",
    });
  }
  if (authProvider === "apple" && platformSettings.allowAppleAuth === false) {
    return res.status(403).json({
      success: false,
      code: "APPLE_AUTH_DISABLED",
      message: "Apple sign-in is currently disabled.",
    });
  }

  if (authProvider === "google") {
    try {
      const verified = jwt.verify(googleSignupToken, process.env.ACCESS_TOKEN_SECRET);
      if (
        verified.type !== "google_signup" ||
        verified.email !== email ||
        verified.googleId !== googleId
      ) {
        return res.status(401).json({ success: false, message: "Invalid Google signup session" });
      }
    } catch {
      return res.status(401).json({
        success: false,
        message: "Google signup session expired. Please sign in again.",
      });
    }
  }

  if (authProvider === "apple") {
    try {
      const verified = jwt.verify(appleSignupToken, process.env.ACCESS_TOKEN_SECRET);
      if (
        verified.type !== "apple_signup" ||
        verified.email !== email ||
        verified.appleId !== appleId
      ) {
        return res.status(401).json({ success: false, message: "Invalid Apple signup session" });
      }
    } catch {
      return res.status(401).json({
        success: false,
        message: "Apple signup session expired. Please sign in again.",
      });
    }
  }

  const existingUser = await User.findOne({ email }).select("_id").lean();
  if (existingUser) {
    return res.status(409).json({
      success: false,
      code: "ACCOUNT_EXISTS",
      message: "An account with this email already exists. Sign in to continue.",
    });
  }

  const requireEmailProof =
    authProvider === "local" && platformSettings.requireEmailVerification !== false;
  const hasProvidedProof =
    typeof emailVerificationToken === "string" &&
    emailVerificationToken.trim().length > 0;

  if (requireEmailProof && !hasProvidedProof) {
    return res.status(401).json({
      success: false,
      message: "Verify your email before creating a merchant account.",
    });
  }

  const isVerifiedOAuth = authProvider === "google" || authProvider === "apple";
  const hashedPassword =
    authProvider === "local" && password ? await bcrypt.hash(password, 10) : undefined;

  const newUser = new User({
    firstName: firstName.trim(),
    surname: surname.trim(),
    email,
    dob,
    phoneNumber: phoneNumber ? phoneNumber.trim() : undefined,
    password: hashedPassword,
    authProvider,
    ...(authProvider === "google" && googleId ? { googleId } : {}),
    ...(authProvider === "apple" && appleId ? { appleId } : {}),
    roles: ["user", "merchant"],
    isEmailVerified: isVerifiedOAuth || requireEmailProof || hasProvidedProof,
    emailVerifiedAt:
      isVerifiedOAuth || requireEmailProof || hasProvidedProof ? new Date() : null,
    merchantProfile: {
      businessName: businessName.trim(),
      outletAddress: outletAddress ? outletAddress.trim() : "",
      merchantCode: generateMerchantCode(),
      status: "ACTIVE",
      activatedAt: new Date(),
    },
  });

  const { accessToken, refreshToken } = generateMerchantTokens(newUser);
  newUser.merchantRefreshToken = refreshToken;

  await mongoose.connection.transaction(async (session) => {
    if (authProvider === "local" && (requireEmailProof || hasProvidedProof)) {
      const proof =
        typeof emailVerificationToken === "string" &&
        (await SignupVerification.findOneAndDelete(
          {
            digest: crypto
              .createHash("sha256")
              .update(emailVerificationToken)
              .digest("hex"),
            email,
            expiresAt: { $gt: new Date() },
          },
          { session },
        ));
      if (!proof) {
        res.status(401);
        throw new Error("Verify your email before signing up.");
      }
    }
    await newUser.save({ session });
  });

  return res.status(201).json({
    success: true,
    message: "Merchant account created",
    data: {
      user: serializeMerchantUser(newUser),
      accessToken,
      refreshToken,
      needsMerchantSetup: false,
    },
  });
});

const handleMerchantActivate = asyncHandler(async (req, res) => {
  const { password, businessName, outletAddress, phoneNumber } = req.body;
  const email = String(req.body.email || "").trim().toLowerCase();

  const foundUser = await User.findOne({ email }).exec();
  if (!foundUser) {
    return res.status(404).json({
      success: false,
      message: "No account found for this email.",
    });
  }
  if (foundUser.isActive === false) {
    return res.status(403).json({
      success: false,
      message: "Account is suspended.",
    });
  }
  if (!foundUser.password) {
    return res.status(400).json({
      success: false,
      code: "PASSWORD_REQUIRED",
      message:
        "This Munasaba account uses social sign-in without a password. Set a password first via Reset Password.",
    });
  }

  const match = await bcrypt.compare(password, foundUser.password);
  if (!match) {
    return res.status(401).json({
      success: false,
      message: "Invalid email or password",
    });
  }

  if (foundUser.merchantProfile?.status === "SUSPENDED") {
    return res.status(403).json({
      success: false,
      code: "MERCHANT_SUSPENDED",
      message: "Your merchant account has been suspended. Please contact support.",
    });
  }

  const roles = Array.isArray(foundUser.roles) ? [...foundUser.roles] : ["user"];
  if (!roles.includes("merchant")) {
    roles.push("merchant");
  }
  foundUser.roles = roles;

  if (phoneNumber && !foundUser.phoneNumber) {
    foundUser.phoneNumber = phoneNumber.trim();
  }

  foundUser.merchantProfile = {
    businessName: businessName.trim(),
    outletAddress: outletAddress ? outletAddress.trim() : foundUser.merchantProfile?.outletAddress || "",
    merchantCode: foundUser.merchantProfile?.merchantCode || generateMerchantCode(),
    status: "ACTIVE",
    activatedAt: foundUser.merchantProfile?.activatedAt || new Date(),
  };

  const { accessToken, refreshToken } = generateMerchantTokens(foundUser);
  foundUser.merchantRefreshToken = refreshToken;
  foundUser.lastLoginAt = new Date();
  await foundUser.save();

  return res.json({
    success: true,
    message: "Merchant access activated",
    data: {
      user: serializeMerchantUser(foundUser),
      accessToken,
      refreshToken,
    },
  });
});

const handleMerchantLogin = asyncHandler(async (req, res) => {
  const { password } = req.body;
  const email = String(req.body.email || "").trim().toLowerCase();

  const foundUser = await User.findOne({ email }).exec();
  if (!foundUser) {
    return res.status(401).json({
      success: false,
      message: "Invalid email or password",
    });
  }
  if (foundUser.isActive === false) {
    return res.status(403).json({
      success: false,
      message: "Account is suspended.",
    });
  }
  if (!foundUser.password) {
    return res.status(400).json({
      success: false,
      code: "PASSWORD_REQUIRED",
      message:
        foundUser.authProvider === "apple"
          ? "This account uses Apple Sign-In. Continue with Apple or reset your password."
          : foundUser.authProvider === "google"
            ? "This account uses Google Sign-In. Continue with Google or reset your password."
            : "This Munasaba account has no password yet. Use Forgot Password to create one.",
    });
  }

  const match = await bcrypt.compare(password, foundUser.password);
  if (!match) {
    return res.status(401).json({
      success: false,
      message: "Invalid email or password",
    });
  }

  const { suspended, needsMerchantSetup } = ensureMerchantRole(foundUser);
  if (suspended) {
    return res.status(403).json({
      success: false,
      code: "MERCHANT_SUSPENDED",
      message: "Your merchant account has been suspended. Please contact support.",
    });
  }

  const { accessToken, refreshToken } = generateMerchantTokens(foundUser);
  foundUser.merchantRefreshToken = refreshToken;
  foundUser.lastLoginAt = new Date();
  await foundUser.save();

  return res.json({
    success: true,
    message: "Login successful",
    data: {
      user: serializeMerchantUser(foundUser),
      accessToken,
      refreshToken,
      needsMerchantSetup,
    },
  });
});

const handleMerchantGoogleAuth = asyncHandler(async (req, res) => {
  const { idToken, code, codeVerifier, redirectUri } = req.body;

  const platformSettings = await getPlatformSettings();
  if (platformSettings.allowGoogleAuth === false) {
    return res.status(403).json({
      success: false,
      code: "GOOGLE_AUTH_DISABLED",
      message: "Google authentication is currently disabled.",
    });
  }

  const googleAudiences = getConfiguredGoogleAudiences();
  const primaryGoogleClientId =
    process.env.MERCHANT_GOOGLE_CLIENT_ID ||
    process.env.GOOGLE_CLIENT_ID ||
    googleAudiences[0];
  const primaryGoogleSecret =
    process.env.MERCHANT_GOOGLE_CLIENT_SECRET || process.env.GOOGLE_CLIENT_SECRET;

  if (googleAudiences.length === 0) {
    return res.status(500).json({
      success: false,
      message: "Server configuration error",
    });
  }

  let tokenToVerify = idToken;
  if (!tokenToVerify) {
    if (!primaryGoogleClientId || !primaryGoogleSecret) {
      return res.status(500).json({ success: false, message: "Server configuration error" });
    }
    const targetRedirectUri = redirectUri || process.env.GOOGLE_REDIRECT_URI;
    const { tokens } = await googleClient.getToken({
      code,
      codeVerifier,
      client_id: primaryGoogleClientId,
      client_secret: primaryGoogleSecret,
      redirect_uri: targetRedirectUri,
    });
    tokenToVerify = tokens.id_token;
  }

  if (!tokenToVerify) {
    return res.status(400).json({ success: false, message: "No ID token received from Google" });
  }

  const ticket = await googleClient.verifyIdToken({
    idToken: tokenToVerify,
    audience: googleAudiences,
  });

  const payload = ticket.getPayload();
  const {
    email: rawEmail,
    given_name: firstName,
    family_name: surname,
    sub: googleId,
    picture,
  } = payload || {};
  const email = typeof rawEmail === "string" ? rawEmail.trim().toLowerCase() : "";

  if (!email || payload?.email_verified !== true) {
    return res.status(400).json({
      success: false,
      message: "Google account has no verified email",
    });
  }

  const user = await User.findOne({ $or: [{ email }, { googleId }] }).exec();
  if (user) {
    if (user.isActive === false) {
      return res.status(403).json({ success: false, message: "Account is suspended." });
    }

    const { suspended, needsMerchantSetup } = ensureMerchantRole(user);
    if (suspended) {
      return res.status(403).json({
        success: false,
        code: "MERCHANT_SUSPENDED",
        message: "Your merchant account has been suspended. Please contact support.",
      });
    }

    if (!user.googleId) {
      user.googleId = googleId;
      if (!user.password && user.authProvider === "local") {
        user.authProvider = "google";
      }
    }
    if (!user.isEmailVerified) {
      user.isEmailVerified = true;
      user.emailVerifiedAt = new Date();
    }

    const { accessToken, refreshToken } = generateMerchantTokens(user);
    user.merchantRefreshToken = refreshToken;
    user.lastLoginAt = new Date();
    await user.save();

    return res.json({
      success: true,
      message: "Google authentication successful",
      data: {
        user: serializeMerchantUser(user),
        accessToken,
        refreshToken,
        needsMerchantSetup,
      },
    });
  }

  if (platformSettings.registrationEnabled === false) {
    return res.status(403).json({
      success: false,
      code: "REGISTRATION_DISABLED",
      message: "New account registrations are currently disabled.",
    });
  }

  return res.json({
    success: true,
    message: "Google user needs to complete merchant signup",
    data: {
      needsSignup: true,
      user: {
        email,
        firstName: firstName || "",
        surname: surname || "",
        profilePicture: picture,
        googleId,
        authProvider: "google",
        signupToken: jwt.sign(
          { type: "google_signup", email, googleId },
          process.env.ACCESS_TOKEN_SECRET,
          { expiresIn: "10m" },
        ),
      },
    },
  });
});

const handleMerchantAppleAuth = asyncHandler(async (req, res) => {
  const {
    identityToken,
    firstName: providedFirstName,
    surname: providedSurname,
    email: providedEmail,
  } = req.body;

  const platformSettings = await getPlatformSettings();
  if (platformSettings.allowAppleAuth === false) {
    return res.status(403).json({
      success: false,
      code: "APPLE_AUTH_DISABLED",
      message: "Apple authentication is currently disabled.",
    });
  }

  const decodedComplete = jwt.decode(identityToken, { complete: true });
  if (!decodedComplete?.header?.kid || decodedComplete.header.alg !== "RS256") {
    return res.status(400).json({ success: false, message: "Invalid Apple identity token." });
  }

  const configuredAudiences = [
    process.env.APPLE_CLIENT_IDS || "",
    process.env.MERCHANT_APPLE_BUNDLE_ID || "",
    process.env.APPLE_BUNDLE_ID || "",
  ]
    .join(",")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);

  let payload;
  try {
    const publicKey = await getAppleSigningKey(decodedComplete.header.kid);
    const verifyOptions = {
      algorithms: ["RS256"],
      issuer: "https://appleid.apple.com",
      ...(configuredAudiences.length > 0 ? { audience: configuredAudiences } : {}),
    };
    payload = jwt.verify(identityToken, publicKey, verifyOptions);
  } catch (err) {
    console.error("[MERCHANT APPLE AUTH VERIFY ERROR]", err?.message || err);
    return res.status(401).json({
      success: false,
      message: "Invalid or expired Apple sign-in token.",
    });
  }

  const appleId = payload?.sub;
  const tokenEmail =
    typeof payload?.email === "string" ? payload.email.trim().toLowerCase() : "";
  const resolvedEmail =
    tokenEmail ||
    (typeof providedEmail === "string" ? providedEmail.trim().toLowerCase() : "");

  if (!appleId) {
    return res.status(400).json({ success: false, message: "Apple account identifier missing." });
  }

  const queryOr = [{ appleId }];
  if (tokenEmail && (payload.email_verified === true || payload.email_verified === "true")) {
    queryOr.push({ email: tokenEmail });
  }

  const user = await User.findOne({ $or: queryOr }).exec();
  if (user) {
    if (user.isActive === false) {
      return res.status(403).json({ success: false, message: "Account is suspended." });
    }

    const { suspended, needsMerchantSetup } = ensureMerchantRole(user);
    if (suspended) {
      return res.status(403).json({
        success: false,
        code: "MERCHANT_SUSPENDED",
        message: "Your merchant account has been suspended. Please contact support.",
      });
    }

    if (!user.appleId) {
      user.appleId = appleId;
      if (!user.password && user.authProvider === "local") {
        user.authProvider = "apple";
      }
    }

    const { accessToken, refreshToken } = generateMerchantTokens(user);
    user.merchantRefreshToken = refreshToken;
    user.lastLoginAt = new Date();
    await user.save();

    return res.json({
      success: true,
      message: "Apple authentication successful",
      data: {
        user: serializeMerchantUser(user),
        accessToken,
        refreshToken,
        needsMerchantSetup,
      },
    });
  }

  if (platformSettings.registrationEnabled === false) {
    return res.status(403).json({
      success: false,
      code: "REGISTRATION_DISABLED",
      message: "New account registrations are currently disabled.",
    });
  }

  if (!resolvedEmail) {
    return res.status(400).json({
      success: false,
      message:
        "Apple did not share an email address. Remove Munasaba Merchant from your Apple ID apps in iOS Settings and sign in again.",
    });
  }

  return res.json({
    success: true,
    message: "Apple user needs to complete merchant signup",
    data: {
      needsSignup: true,
      user: {
        email: resolvedEmail,
        firstName: (providedFirstName || "").trim(),
        surname: (providedSurname || "").trim(),
        appleId,
        authProvider: "apple",
        signupToken: jwt.sign(
          { type: "apple_signup", email: resolvedEmail, appleId },
          process.env.ACCESS_TOKEN_SECRET,
          { expiresIn: "10m" },
        ),
      },
    },
  });
});

const handleMerchantRefreshToken = asyncHandler(async (req, res) => {
  const { refreshToken } = req.body;

  const foundUser = await User.findOne({
    merchantRefreshToken: refreshToken,
  }).exec();
  if (!foundUser || foundUser.isActive === false) {
    return res.status(403).json({ success: false, message: "Forbidden" });
  }

  let decoded;
  try {
    decoded = jwt.verify(refreshToken, process.env.REFRESH_TOKEN_SECRET);
  } catch {
    return res.status(403).json({ success: false, message: "Forbidden" });
  }

  if (
    decoded.accountType !== "client" ||
    decoded.appScope !== "merchant" ||
    foundUser.email !== decoded.email ||
    (decoded.sessionVersion || 0) !== (foundUser.sessionVersion || 0) ||
    !foundUser.roles?.includes("merchant") ||
    foundUser.merchantProfile?.status === "SUSPENDED"
  ) {
    return res.status(403).json({ success: false, message: "Forbidden" });
  }

  const { accessToken, refreshToken: newRefresh } =
    generateMerchantTokens(foundUser);

  const rotated = await User.updateOne(
    { _id: foundUser._id, merchantRefreshToken: { $eq: refreshToken } },
    { $set: { merchantRefreshToken: newRefresh } },
  );
  if (!rotated.modifiedCount) {
    return res.status(403).json({ success: false, message: "Forbidden" });
  }

  return res.json({
    success: true,
    message: "Token refreshed",
    data: {
      user: serializeMerchantUser(foundUser),
      accessToken,
      refreshToken: newRefresh,
    },
  });
});

const handleMerchantLogout = asyncHandler(async (req, res) => {
  const { refreshToken, pushToken } = req.body || {};
  if (refreshToken === undefined) return res.sendStatus(204);
  if (
    typeof refreshToken !== "string" ||
    !refreshToken.trim() ||
    refreshToken.length > 8192 ||
    (pushToken !== undefined &&
      (typeof pushToken !== "string" ||
        !pushToken.trim() ||
        pushToken.length > 4096))
  ) {
    return res
      .status(400)
      .json({ success: false, message: "Invalid logout token." });
  }

  await User.updateOne(
    { merchantRefreshToken: { $eq: refreshToken } },
    {
      $set: { merchantRefreshToken: "" },
      ...(pushToken ? { $pull: { pushTokens: { token: pushToken } } } : {}),
    },
  );

  return res.status(200).json({ success: true, message: "Logged out" });
});

const handleGetMerchantMe = asyncHandler(async (req, res) => {
  const user = await User.findById(req.user.id).exec();
  if (!user) {
    return res.status(404).json({ success: false, message: "Merchant not found." });
  }

  return res.json({
    success: true,
    data: { user: serializeMerchantUser(user) },
  });
});

const handleUpdateMerchantProfile = asyncHandler(async (req, res) => {
  const user = await User.findById(req.user.id).exec();
  if (!user) {
    return res.status(404).json({ success: false, message: "Merchant not found." });
  }

  const { firstName, surname, phoneNumber, businessName, outletAddress } = req.body;
  if (firstName !== undefined) user.firstName = firstName.trim();
  if (surname !== undefined) user.surname = surname.trim();
  if (phoneNumber !== undefined) user.phoneNumber = phoneNumber ? phoneNumber.trim() : "";

  user.merchantProfile = {
    businessName:
      businessName !== undefined
        ? businessName.trim()
        : user.merchantProfile?.businessName || `${user.firstName} ${user.surname}`.trim(),
    outletAddress:
      outletAddress !== undefined
        ? (outletAddress || "").trim()
        : user.merchantProfile?.outletAddress || "",
    merchantCode: user.merchantProfile?.merchantCode || generateMerchantCode(),
    status: user.merchantProfile?.status || "ACTIVE",
    activatedAt: user.merchantProfile?.activatedAt || new Date(),
  };

  await user.save();

  return res.json({
    success: true,
    message: "Merchant profile updated",
    data: { user: serializeMerchantUser(user) },
  });
});

const handleMerchantDeletionCheck = asyncHandler(async (req, res) => {
  const user = await User.findById(req.user.id).exec();
  if (!user) {
    return res.status(404).json({ success: false, message: "Merchant not found." });
  }
  const { evaluateMerchantAccountClosure } = require("../../services/accountClosure.service");
  const evaluation = await evaluateMerchantAccountClosure(user);
  return res.json({ success: true, data: evaluation });
});

const handleDeleteMerchantAccount = asyncHandler(async (req, res) => {
  const user = await User.findById(req.user.id).exec();
  if (!user) {
    return res.status(404).json({ success: false, message: "Merchant not found." });
  }
  const {
    evaluateMerchantAccountClosure,
    softCloseUserDocument,
  } = require("../../services/accountClosure.service");

  const evaluation = await evaluateMerchantAccountClosure(user);
  if (!evaluation.canDelete) {
    return res.status(409).json({
      success: false,
      code: "ACCOUNT_CLOSURE_REQUIRES_SUPPORT",
      blockers: evaluation.blockers,
      message:
        "Immediate deletion is paused because your account has pending merchant sales or unresolved obligations. Please settle them or contact Support.",
    });
  }

  await softCloseUserDocument(user, { isMerchant: true });

  return res.json({
    success: true,
    closed: true,
    message: "Your merchant account and personal data have been permanently deleted.",
  });
});

module.exports = {
  generateMerchantTokens,
  generateMerchantCode,
  ensureMerchantRole,
  serializeMerchantUser,
  handleCheckMerchant,
  handleMerchantSignup,
  handleMerchantActivate,
  handleMerchantLogin,
  handleMerchantGoogleAuth,
  handleMerchantAppleAuth,
  handleMerchantRefreshToken,
  handleMerchantLogout,
  handleGetMerchantMe,
  handleUpdateMerchantProfile,
  handleMerchantDeletionCheck,
  handleDeleteMerchantAccount,
};
