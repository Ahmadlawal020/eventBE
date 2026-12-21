const {
  createManualBooking,
  updateManualBooking,
  cancelManualBooking,
} = require("../../services/manualBookingCrud.service");

const handleError = (res, err) => {
  const status = err.status || err.statusCode;
  if (status || err.name === "ValidationError" || err.name === "CastError") {
    return res.status(status || 400).json({
      success: false,
      message: err.message,
      ...(err.code ? { code: err.code } : {}),
      ...(err.code === "SCHEDULE_REVIEW_REQUIRED"
        ? { warnings: err.warnings, reviewToken: err.reviewToken }
        : {}),
    });
  }
  console.error("[MANUAL BOOKING CRUD]", err);
  return res.status(500).json({
    success: false,
    message: "Could not update the manual booking.",
  });
};

exports.create = async (req, res) => {
  try {
    const result = await createManualBooking(req.params.id, req.body || {}, req.user.id);
    return res.status(201).json({
      success: true,
      message: "Manual booking created successfully",
      data: result,
    });
  } catch (err) {
    return handleError(res, err);
  }
};

exports.update = async (req, res) => {
  try {
    const result = await updateManualBooking(
      req.params.id,
      req.params.bookingId,
      req.body || {},
      req.user.id,
    );
    return res.json({
      success: true,
      message: "Manual booking updated successfully",
      data: result,
    });
  } catch (err) {
    return handleError(res, err);
  }
};

exports.cancel = async (req, res) => {
  try {
    const result = await cancelManualBooking(
      req.params.id,
      req.params.bookingId,
      req.body || {},
      req.user.id,
    );
    return res.json({
      success: true,
      message:
        result.status === "PARTIALLY_CANCELLED"
          ? "Selected booking sessions cancelled"
          : "Manual booking cancelled successfully",
      data: result,
    });
  } catch (err) {
    return handleError(res, err);
  }
};
