const axios = require("axios");
const crypto = require("crypto");
const SignupVerification = require("../../models/client/signupVerification.schema");
const User = require("../../models/client/user.schema");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const { OAuth2Client } = require("google-auth-library");
const asyncHandler = require("express-async-handler");
const platformSettingsService = require("../../services/platformSettings.service");
const getPlatformSettings = (...args) => platformSettingsService.getPlatformSettings(...args);

const client = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

let cachedAppleKeys = null;
let cachedAppleKeysAt = 0;
const APPLE_KEYS_TTL_MS = 60 * 60 * 1000;

async function getAppleSigningKey(kid) {
  const now = Date.now();
  if (!cachedAppleKeys || now - cachedAppleKeysAt > APPLE_KEYS_TTL_MS || !cachedAppleKeys.some((k) => k.kid === kid)) {
    const res = await axios.get("https://appleid.apple.com/auth/keys", { timeout: 10000 });
    cachedAppleKeys = Array.isArray(res.data?.keys) ? res.data.keys : [];
    cachedAppleKeysAt = now;
  }
  const jwk = cachedAppleKeys.find((k) => k.kid === kid);
  if (!jwk) throw new Error("Matching Apple signing key not found.");
  return crypto.createPublicKey({ key: jwk, format: "jwk" });
}

const generateTokens = (user) => {
  const { _id: id, email, roles } = user;

  const accessToken = jwt.sign(
    { accountType: "client", UserInfo: { id, email, roles, sessionVersion: user.sessionVersion || 0 } },
    process.env.ACCESS_TOKEN_SECRET,
    { expiresIn: "15m" }
  );

  const refreshToken = jwt.sign(
    { accountType: "client", id, email, sessionVersion: user.sessionVersion || 0 },
    process.env.REFRESH_TOKEN_SECRET,
    { expiresIn: "7d" }
  );

  return { accessToken, refreshToken };
};

// 🔍 Check if user exists (before signup)
const handleCheckUser = asyncHandler(async (req, res) => {
  let { email } = req.body;
  if (!email) return res.status(400).json({ success: false, message: "Email required" });

  email = email.trim().toLowerCase();

  const foundUser = await User.findOne({ email }).exec();
  return res.json({
    success: true,
    message: "Check complete",
    data: { exists: !!foundUser },
  });
});



// authController.js - Update handleSignup
const handleSignup = asyncHandler(async (req, res) => {
  let {
    firstName,
    surname,
    email,
    password,
    dob,
    googleId,
    googleSignupToken,
    appleId,
    appleSignupToken,
    emailVerificationToken,
    authProvider = "local",
    referralCode: incomingReferralCode,
    marketingOptIn,
  } = req.body;

  email = email.trim().toLowerCase();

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

  // A client must not be able to create a Google account by merely supplying a
  // Google subject ID. The short-lived token is issued only after Google ID
  // token verification in handleGoogleAuth.
  if (authProvider === "google") {
    try {
      const verifiedGoogleSignup = jwt.verify(
        googleSignupToken,
        process.env.ACCESS_TOKEN_SECRET
      );
      if (
        verifiedGoogleSignup.type !== "google_signup" ||
        verifiedGoogleSignup.email !== email ||
        verifiedGoogleSignup.googleId !== googleId
      ) {
        return res.status(401).json({ success: false, message: "Invalid Google signup session" });
      }
    } catch {
      return res.status(401).json({ success: false, message: "Google signup session expired. Please sign in again." });
    }
  }
  if (authProvider === "apple") {
    try {
      const verifiedAppleSignup = jwt.verify(
        appleSignupToken,
        process.env.ACCESS_TOKEN_SECRET
      );
      if (
        verifiedAppleSignup.type !== "apple_signup" ||
        verifiedAppleSignup.email !== email ||
        verifiedAppleSignup.appleId !== appleId
      ) {
        return res.status(401).json({ success: false, message: "Invalid Apple signup session" });
      }
    } catch {
      return res.status(401).json({ success: false, message: "Apple signup session expired. Please sign in again." });
    }
  }

  const existingUser = await User.findOne({ email }).exec();
  if (existingUser) {
    return res.status(409).json({
      success: false,
      message: "User already exists",
    });
  }

  let hashedPassword;
  if (authProvider === "local" && password) {
    hashedPassword = await bcrypt.hash(password, 10);
  }

  const requireEmailProof =
    authProvider === "local" &&
    platformSettings.requireEmailVerification !== false;
  const hasProvidedProof =
    typeof emailVerificationToken === "string" &&
    emailVerificationToken.trim().length > 0;

  const isVerifiedOAuth = authProvider === "google" || authProvider === "apple";
  const userData = {
    firstName,
    surname,
    email,
    dob,
    password: hashedPassword,
    authProvider,
    isEmailVerified: isVerifiedOAuth || requireEmailProof || hasProvidedProof,
    emailVerifiedAt:
      isVerifiedOAuth || requireEmailProof || hasProvidedProof
        ? new Date()
        : null,
  };

  if (typeof marketingOptIn === "boolean") {
    userData.notificationPreferences = {
      categories: {
        offersAndPromotions: marketingOptIn,
        newsAndUpdates: marketingOptIn,
      },
    };
  }

  if (authProvider === "google" && googleId) {
    userData.googleId = googleId;
  }
  if (authProvider === "apple" && appleId) {
    userData.appleId = appleId;
  }

  // If user provided a referral code, link referrer
  if (incomingReferralCode !== undefined && incomingReferralCode !== "") {
    if (typeof incomingReferralCode !== "string" || !incomingReferralCode.trim()) {
      return res.status(400).json({ success: false, message: "Referral code is invalid" });
    }
    const cleanCode = incomingReferralCode.trim().toUpperCase();
    const referrer = await User.findOne({ referralCode: cleanCode, isActive: { $ne: false } }).select("_id").lean();
    if (!referrer) {
      return res.status(400).json({ success: false, message: "Invalid referral code. Please check it and try again." });
    }
    if (referrer) {
      userData.referredBy = referrer._id;
      userData.referredAt = new Date();
    }
  }

  const newUser = new User(userData);

  const { accessToken, refreshToken } = generateTokens(newUser);
  newUser.refreshToken = refreshToken;
  await require("mongoose").connection.transaction(async session => {
    if (authProvider === "local" && (requireEmailProof || hasProvidedProof)) {
      const proof = typeof emailVerificationToken === "string" && await SignupVerification.findOneAndDelete({
        digest: crypto.createHash("sha256").update(emailVerificationToken).digest("hex"),
        email, expiresAt: { $gt: new Date() },
      }, { session });
      if (!proof) { res.status(401); throw new Error("Verify your email before signing up."); }
    }
    await newUser.save({ session });
  });

  if (userData.referredBy) {
    const { dispatchNotification } = require("../../services/notification");
    const { NOTIFICATION_TYPES } = require("../../constants/notificationTypes");
    const joinedName = `${newUser.firstName || ""} ${newUser.surname || ""}`.trim() || "A new user";
    dispatchNotification({
      recipient: userData.referredBy,
      sender: newUser._id,
      type: NOTIFICATION_TYPES.REFERRAL_REWARD,
      title: "New Referral Joined!",
      message: `${joinedName} signed up using your referral code. You will earn commission on their eligible ticket sales and venue bookings.`,
      referenceId: newUser._id,
      referenceType: "User",
      data: {
        screen: "Referral",
        referredUserId: String(newUser._id),
      },
    }).catch((err) => console.error("[REFERRAL SIGNUP NOTIFY]", err?.message || err));
  }

  res.status(201).json({
    success: true,
    message: "Signup successful",
    data: {
      user: {
        id: newUser._id,
        email: newUser.email,
        firstName: newUser.firstName,
        surname: newUser.surname,
        roles: newUser.roles,
        authProvider: newUser.authProvider,
        googleId: newUser.googleId,
        appleId: newUser.appleId,
        privacyPreferences: newUser.privacyPreferences,
        profilePicture: newUser.profilePicture,
        referralCode: newUser.referralCode,
        isEmailVerified: newUser.isEmailVerified,
        isPhoneVerified: newUser.isPhoneVerified,
        isIdentityVerified: newUser.isIdentityVerified,
        phoneVerifiedAt: newUser.phoneVerifiedAt,
        emailVerifiedAt: newUser.emailVerifiedAt,
        hasPassword: !!newUser.password,
      },
      accessToken,
      refreshToken,
      signupCompleted: true,
    },
  });
});

// 🔑 Login
const handleLogin = asyncHandler(async (req, res) => {
  let { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ success: false, message: "Email and password required" });

  email = email.trim().toLowerCase();

  const foundUser = await User.findOne({ email }).exec();
  if (!foundUser) {
    return res
      .status(401)
      .json({ success: false, message: "Invalid email or password" });
  }

  if (foundUser.isActive === false) return res.status(403).json({ success: false, message: "Account is suspended." });

  // Handle accounts without a local password before bcrypt.compare
  if (!foundUser.password) {
    const msg =
      foundUser.authProvider === "apple"
        ? "Please sign in with Apple"
        : foundUser.authProvider === "google"
        ? "Please login with Google"
        : "No password is set for this account yet. Use Forgot password to create one.";
    return res.status(400).json({ success: false, message: msg });
  }

  const match = await bcrypt.compare(password, foundUser.password);
  if (!match)
    return res
      .status(401)
      .json({ success: false, message: "Invalid email or password" });

  const { accessToken, refreshToken } = generateTokens(foundUser);
  foundUser.refreshToken = refreshToken;
  await foundUser.save();

  res.json({
    success: true,
    message: "Login successful",
    data: {
      user: {
        id: foundUser._id,
        email: foundUser.email,
        firstName: foundUser.firstName,
        surname: foundUser.surname,
        roles: foundUser.roles,
        authProvider: foundUser.authProvider,
        googleId: foundUser.googleId,
        appleId: foundUser.appleId,
        privacyPreferences: foundUser.privacyPreferences,
        profilePicture: foundUser.profilePicture,
        isEmailVerified: foundUser.isEmailVerified,
        isPhoneVerified: foundUser.isPhoneVerified,
        isIdentityVerified: foundUser.isIdentityVerified,
        phoneVerifiedAt: foundUser.phoneVerifiedAt,
        emailVerifiedAt: foundUser.emailVerifiedAt,
        hasPassword: !!foundUser.password,
      },
      accessToken,
      refreshToken,
    },
  });
});

//  Logout
const handleLogout = asyncHandler(async (req, res) => {
  const { refreshToken, pushToken } = req.body || {};
  if (refreshToken === undefined) return res.sendStatus(204);
  if (typeof refreshToken !== "string" || !refreshToken.trim() || refreshToken.length > 8192 ||
    (pushToken !== undefined && (typeof pushToken !== "string" || !pushToken.trim() || pushToken.length > 4096))) {
    return res.status(400).json({ success: false, message: "Invalid logout token." });
  }
  // Match a literal token and clear it atomically, without overwriting a concurrent refresh.
  await User.updateOne({ refreshToken: { $eq: refreshToken } }, {
    $set: { refreshToken: "" },
    ...(pushToken ? { $pull: { pushTokens: { token: pushToken } } } : {}),
  });

  res.status(200).json({ success: true, message: "Logged out" });
});

//  Refresh token
const handleRefreshToken = asyncHandler(async (req, res) => {
  const { refreshToken } = req.body;
  // Validation handled by middleware

  const foundUser = await User.findOne({ refreshToken }).exec();
  if (!foundUser || foundUser.isActive === false)
    return res.status(403).json({ success: false, message: "Forbidden" });

  // Synchronous verification keeps every failure inside asyncHandler.
  let decoded;
  try {
    decoded = jwt.verify(refreshToken, process.env.REFRESH_TOKEN_SECRET);
  } catch {
    return res.status(403).json({ success: false, message: "Forbidden" });
  }
  if (decoded.accountType !== "client" || foundUser.email !== decoded.email || (decoded.sessionVersion || 0) !== (foundUser.sessionVersion || 0))
    return res.status(403).json({ success: false, message: "Forbidden" });

  const { accessToken, refreshToken: newRefresh } = generateTokens(foundUser);

  // Rotate atomically so two concurrent refreshes cannot both succeed.
  const rotated = await User.updateOne(
    { _id: foundUser._id, refreshToken: { $eq: refreshToken } },
    { $set: { refreshToken: newRefresh } },
  );
  if (!rotated.modifiedCount) return res.status(403).json({ success: false, message: "Forbidden" });

  res.json({
    success: true,
    message: "Token refreshed",
    data: {
      user: {
        id: foundUser._id,
        email: foundUser.email,
        firstName: foundUser.firstName,
        surname: foundUser.surname,
        roles: foundUser.roles,
        authProvider: foundUser.authProvider,
        googleId: foundUser.googleId,
        appleId: foundUser.appleId,
        privacyPreferences: foundUser.privacyPreferences,
        profilePicture: foundUser.profilePicture,
        isEmailVerified: foundUser.isEmailVerified,
        isPhoneVerified: foundUser.isPhoneVerified,
        isIdentityVerified: foundUser.isIdentityVerified,
        phoneVerifiedAt: foundUser.phoneVerifiedAt,
        emailVerifiedAt: foundUser.emailVerifiedAt,
        hasPassword: !!foundUser.password,
      },
      accessToken,
      refreshToken: newRefresh,
    },
  });
});

const handleGoogleAuth = asyncHandler(async (req, res) => {
  const { idToken, code, codeVerifier, redirectUri } = req.body;
  // Input validation handled by middleware

  const platformSettings = await getPlatformSettings();
  if (platformSettings.allowGoogleAuth === false) {
    return res.status(403).json({
      success: false,
      code: "GOOGLE_AUTH_DISABLED",
      message: "Google authentication is currently disabled.",
    });
  }

  // Validate environment variables
  if (!process.env.GOOGLE_CLIENT_ID) {
    console.error("Missing Google OAuth environment variables");
    return res.status(500).json({
      success: false,
      message: "Server configuration error",
    });
  }

  let tokenToVerify = idToken;

  // Web retains the browser PKCE flow. Native applications submit the ID token
  // returned by the Google SDK, so no client secret is exposed or required there.
  if (!tokenToVerify) {
    if (!process.env.GOOGLE_CLIENT_SECRET) {
      return res.status(500).json({ success: false, message: "Server configuration error" });
    }

    const targetRedirectUri = redirectUri || process.env.GOOGLE_REDIRECT_URI;
    const { tokens } = await client.getToken({
      code,
      codeVerifier,
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      redirect_uri: targetRedirectUri,
    });
    tokenToVerify = tokens.id_token;
  }

  if (!tokenToVerify) {
    return res.status(400).json({ success: false, message: "No ID token received from Google" });
  }

  // Verify the ID token
  const ticket = await client.verifyIdToken({
    idToken: tokenToVerify,
    audience: process.env.GOOGLE_CLIENT_ID,
  });

  const payload = ticket.getPayload();
  const {
    email,
    given_name: firstName,
    family_name: surname,
    sub: googleId,
    picture,
  } = payload;

  if (!email || payload.email_verified !== true) {
    return res.status(400).json({
      success: false,
      message: "Google account has no email",
    });
  }

  // Check for existing user by email or googleId
  let user = await User.findOne({
    $or: [{ email }, { googleId }],
  }).exec();

  if (user) {
    if (user.isActive === false) return res.status(403).json({ success: false, message: "Account is suspended." });
    // ✅ EXISTING USER: Generate tokens and log them in

    // Update googleId if missing/changed (merging accounts if email matches)
    if (!user.googleId) {
      user.googleId = googleId;
      user.authProvider = 'google'; // convert to google auth or hybrid
    }

    const { accessToken, refreshToken } = generateTokens(user);

    // Save refresh token to user
    user.refreshToken = refreshToken;
    await user.save();

    return res.json({
      success: true,
      message: "Google authentication successful",
      data: {
        user: {
          id: user._id,
          email: user.email,
          firstName: user.firstName,
          surname: user.surname,
          roles: user.roles,
          authProvider: user.authProvider,
          googleId: user.googleId,
          appleId: user.appleId,
          privacyPreferences: user.privacyPreferences,
          profilePicture: user.profilePicture,
          isEmailVerified: user.isEmailVerified,
          isPhoneVerified: user.isPhoneVerified,
          isIdentityVerified: user.isIdentityVerified,
          phoneVerifiedAt: user.phoneVerifiedAt,
          emailVerifiedAt: user.emailVerifiedAt,
          hasPassword: !!user.password,
        },
        accessToken,
        refreshToken,
      },
    });
  } else {
    if (platformSettings.registrationEnabled === false) {
      return res.status(403).json({
        success: false,
        code: "REGISTRATION_DISABLED",
        message: "New account registrations are currently disabled.",
      });
    }
    // ❌ NEW USER: Return user data for signup completion
    console.log("New Google user - redirecting to signup form");

    return res.json({
      success: true,
      message: "Google user needs to complete signup",
      data: {
        needsSignup: true,
        user: {
          email,
          firstName: firstName || "",
          surname: surname || "",
          profilePicture: picture,
          googleId: googleId,
          authProvider: 'google',
          signupToken: jwt.sign(
            { type: "google_signup", email, googleId },
            process.env.ACCESS_TOKEN_SECRET,
            { expiresIn: "10m" }
          ),
        },
      },
    });
  }
});

const handleAppleAuth = asyncHandler(async (req, res) => {
  const { identityToken, firstName: providedFirstName, surname: providedSurname, email: providedEmail } = req.body;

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

  const configuredAudiences = (process.env.APPLE_CLIENT_IDS || process.env.APPLE_BUNDLE_ID || "")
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
    console.error("[APPLE AUTH VERIFY ERROR]", err?.message || err);
    return res.status(401).json({ success: false, message: "Invalid or expired Apple sign-in token." });
  }

  const appleId = payload?.sub;
  const tokenEmail = typeof payload?.email === "string" ? payload.email.trim().toLowerCase() : "";
  const resolvedEmail = tokenEmail || (typeof providedEmail === "string" ? providedEmail.trim().toLowerCase() : "");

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
    if (!user.appleId) {
      user.appleId = appleId;
      if (!user.password && user.authProvider === "local") {
        user.authProvider = "apple";
      }
    }
    const { accessToken, refreshToken } = generateTokens(user);
    user.refreshToken = refreshToken;
    await user.save();

    return res.json({
      success: true,
      message: "Apple authentication successful",
      data: {
        user: {
          id: user._id,
          email: user.email,
          firstName: user.firstName,
          surname: user.surname,
          roles: user.roles,
          authProvider: user.authProvider,
          googleId: user.googleId,
          appleId: user.appleId,
          privacyPreferences: user.privacyPreferences,
          profilePicture: user.profilePicture,
          isEmailVerified: user.isEmailVerified,
          isPhoneVerified: user.isPhoneVerified,
          isIdentityVerified: user.isIdentityVerified,
          phoneVerifiedAt: user.phoneVerifiedAt,
          emailVerifiedAt: user.emailVerifiedAt,
          hasPassword: !!user.password,
        },
        accessToken,
        refreshToken,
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
      message: "Apple did not share an email address. Remove Munasaba from your Apple ID apps in iOS Settings and sign in again.",
    });
  }

  return res.json({
    success: true,
    message: "Apple user needs to complete signup",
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
          { expiresIn: "10m" }
        ),
      },
    },
  });
});

const otpService = require("../../services/otp.service");

// 📧 Request OTP
const handleRequestOTP = asyncHandler(async (req, res) => {
  const { identifier, type } = req.body;

  try {
    await otpService.requestOTP(identifier, type);
    res.json({
      success: true,
      message: `OTP sent to ${identifier}`,
    });
  } catch (error) {
    res.status(400);
    throw error;
  }
});

// ✅ Verify OTP
const handleVerifyOTP = asyncHandler(async (req, res) => {
  const { code, type } = req.body;
  const identifier = req.body.identifier.trim().toLowerCase();

  const result = await otpService.verifyOTP(identifier, code, type, { consume: ["email", "phone"].includes(type) });

  if (!result.success) {
    return res.status(400).json({
      success: false,
      message: result.message,
    });
  }

  // Update user record depending on type
  let updatedUser = null;
  if (type === "email" || type === "phone") {
    const updateQuery = type === "email" ? { email: identifier } : { phoneNumber: identifier };
    const updateField = type === "email"
      ? { isEmailVerified: true, emailVerifiedAt: new Date() }
      : { phoneNumber: identifier, isPhoneVerified: true, phoneVerifiedAt: new Date() };

    updatedUser = await User.findOneAndUpdate(
      updateQuery,
      updateField,
      { new: true }
    );

    // Auto-sync event centers and events status on verification
    if (updatedUser) {
      const { syncUserEventCenters } = require("./eventCenter.controller");
      const { syncUserEvents } = require("./event.controller");
      await syncUserEventCenters(updatedUser._id);
      await syncUserEvents(updatedUser._id);
    }
  }

  let emailVerificationToken;
  if (type === "email" && !updatedUser) {
    emailVerificationToken = crypto.randomBytes(32).toString("hex");
    await SignupVerification.create({
      digest: crypto.createHash("sha256").update(emailVerificationToken).digest("hex"),
      email: identifier.trim().toLowerCase(), expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    });
  }
  res.json({
    emailVerificationToken,
    success: true,
    message: "Verification successful",
    user: updatedUser ? { id: updatedUser._id, isEmailVerified: updatedUser.isEmailVerified, isPhoneVerified: updatedUser.isPhoneVerified } : null,
  });
});

// 🏠 Password Management
const handleRequestPasswordOTP = asyncHandler(async (req, res) => {
  const { email } = req.body;
  if (!email || typeof email !== "string") return res.status(400).json({ success: false, message: "Email required" });
  const normalizedEmail = email.trim().toLowerCase();

  await otpService.requestOTP(normalizedEmail, "password_change");

  res.json({
    success: true,
    message: `Verification code sent to ${normalizedEmail}`,
  });
});

const handleUpdatePassword = asyncHandler(async (req, res) => {
  const { email, code, newPassword } = req.body;
  if (!email || typeof email !== "string" || !code || !newPassword) {
    return res.status(400).json({ success: false, message: "All fields required" });
  }
  const normalizedEmail = email.trim().toLowerCase();

  const hashedPassword = await bcrypt.hash(newPassword, 10);
  const outcome = await require("mongoose").connection.transaction(async session => {
    const result = await otpService.verifyOTP(normalizedEmail, code, "password_change", { consume: true, session });
    if (!result.success) return result;
    const user = await User.findOneAndUpdate({ email: normalizedEmail }, {
      $set: { password: hashedPassword, refreshToken: "", merchantRefreshToken: "" }, $inc: { sessionVersion: 1 },
    }, { new: true, session });
    return user ? { success: true } : { success: false, message: "Could not reset this account." };
  });
  if (!outcome.success) return res.status(400).json(outcome);

  res.json({
    success: true,
    message: "Password updated successfully",
  });
});

module.exports = {
  handleCheckUser,
  handleSignup,
  handleLogin,
  handleLogout,
  handleRefreshToken,
  handleGoogleAuth,
  handleAppleAuth,
  handleRequestOTP,
  handleVerifyOTP,
  handleRequestPasswordOTP,
  handleUpdatePassword,
};
