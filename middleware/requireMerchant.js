const User = require("../models/client/user.schema");

/**
 * Ensures the authenticated JWT belongs to an active merchant session
 * issued for the munasaba-merchant app scope.
 */
module.exports = async (req, res, next) => {
  try {
    if (!req.user?.id) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }
    if (req.user.appScope !== "merchant") {
      return res.status(403).json({
        success: false,
        code: "MERCHANT_SCOPE_REQUIRED",
        message: "Please sign in through the Munasaba Merchant app.",
      });
    }
    const roles = Array.isArray(req.user.roles) ? req.user.roles : [];
    if (!roles.includes("merchant")) {
      return res.status(403).json({
        success: false,
        code: "MERCHANT_ROLE_REQUIRED",
        message: "Merchant access is required for this account.",
      });
    }

    const account = await User.findById(req.user.id)
      .select("merchantProfile.status")
      .lean();
    if (!account) {
      return res.status(401).json({ success: false, message: "Account not found." });
    }
    if (account.merchantProfile?.status === "SUSPENDED") {
      return res.status(403).json({
        success: false,
        code: "MERCHANT_SUSPENDED",
        message: "Your merchant account has been suspended. Please contact support.",
      });
    }

    next();
  } catch (error) {
    next(error);
  }
};

