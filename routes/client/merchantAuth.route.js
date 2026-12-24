const express = require("express");
const router = express.Router();
const limits = require("../../middleware/eventSecurityLimits");
const validateRequest = require("../../middleware/validateRequest");
const verifyJWT = require("../../middleware/verifyJWT");
const requireMerchant = require("../../middleware/requireMerchant");

const {
  checkUserSchema,
  loginSchema,
  refreshTokenSchema,
  googleAuthSchema,
  appleAuthSchema,
  otpRequestSchema,
  otpVerifySchema,
  passwordChangeRequestSchema,
  updatePasswordSchema,
} = require("../../utils/validationSchemas");
const {
  merchantSignupSchema,
  merchantActivateSchema,
  merchantProfileUpdateSchema,
} = require("../../utils/merchantValidationSchemas");

const {
  handleRequestOTP,
  handleVerifyOTP,
  handleRequestPasswordOTP,
  handleUpdatePassword,
} = require("../../controllers/client/auth.controller");

const {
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
} = require("../../controllers/client/merchantAuth.controller");

router.use(limits.auth);

router.post("/check", validateRequest(checkUserSchema), handleCheckMerchant);
router.post("/otp/request", limits.otpSend, validateRequest(otpRequestSchema), handleRequestOTP);
router.post("/otp/verify", limits.otpVerify, validateRequest(otpVerifySchema), handleVerifyOTP);

router.post("/signup", limits.login, validateRequest(merchantSignupSchema), handleMerchantSignup);
router.post("/activate", limits.login, validateRequest(merchantActivateSchema), handleMerchantActivate);
router.post("/login", limits.login, validateRequest(loginSchema), handleMerchantLogin);
router.post("/google", limits.login, validateRequest(googleAuthSchema), handleMerchantGoogleAuth);
router.post("/apple", limits.login, validateRequest(appleAuthSchema), handleMerchantAppleAuth);
router.post("/refresh", validateRequest(refreshTokenSchema), handleMerchantRefreshToken);
router.post("/logout", handleMerchantLogout);

router.post("/password/request", limits.otpSend, validateRequest(passwordChangeRequestSchema), handleRequestPasswordOTP);
router.post("/password/update", limits.otpVerify, validateRequest(updatePasswordSchema), handleUpdatePassword);

router.get("/me", verifyJWT, requireMerchant, handleGetMerchantMe);
router.patch(
  "/profile",
  verifyJWT,
  requireMerchant,
  validateRequest(merchantProfileUpdateSchema),
  handleUpdateMerchantProfile,
);

router.get("/account/deletion-check", verifyJWT, requireMerchant, handleMerchantDeletionCheck);
router.delete("/account", verifyJWT, requireMerchant, handleDeleteMerchantAccount);

module.exports = router;
