const {
  submitListingReport,
  getMyListingReportStatus,
} = require("../../services/listingReport.service");

const handleSubmit = (sourceApp) => async (req, res) => {
  try {
    const { targetType, targetId, reasonCode, description } = req.body || {};
    const data = await submitListingReport({
      targetType,
      targetId,
      reasonCode,
      description,
      reporterId: req.user?.id,
      sourceApp,
      ipAddress: req.ip || "",
    });
    return res.status(201).json({
      success: true,
      message: "Report submitted to our moderation team.",
      data,
    });
  } catch (error) {
    const status = error.status || (error.name === "ValidationError" ? 400 : 500);
    if (status >= 500) {
      console.error("[SUBMIT LISTING REPORT]", error);
    }
    return res.status(status).json({
      success: false,
      message:
        status < 500
          ? error.message
          : "Could not submit your report right now. Please try again.",
      ...(status === 409 && error.existingReport
        ? { existingReport: error.existingReport }
        : {}),
    });
  }
};

const getMyReportStatus = async (req, res) => {
  try {
    const { targetType, targetId } = req.query || {};
    const data = await getMyListingReportStatus({
      targetType,
      targetId,
      reporterId: req.user?.id,
    });
    return res.json({
      success: true,
      data,
    });
  } catch (error) {
    const status = error.status || 500;
    if (status >= 500) {
      console.error("[GET REPORT STATUS]", error);
    }
    return res.status(status).json({
      success: false,
      message:
        status < 500
          ? error.message
          : "Could not check report status right now.",
    });
  }
};

module.exports = {
  submitClientReport: handleSubmit("CLIENT"),
  submitMerchantReport: handleSubmit("MERCHANT"),
  getMyReportStatus,
};
