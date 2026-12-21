const express = require("express");
const router = express.Router();
const verifyJWT = require("../../middleware/verifyJWT");
const {
  requestMunasabaVerification,
  getMunasabaVerificationStatus,
} = require("../../controllers/client/munasabaVerification.controller");

router.use(verifyJWT);
router.post("/:type/:id/request", requestMunasabaVerification);
router.get("/:type/:id", getMunasabaVerificationStatus);

module.exports = router;
