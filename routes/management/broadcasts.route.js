const express = require("express");
const router = express.Router();
const verifyAdmin = require("../../middleware/management/verifyAdmin");
const {
  dispatchBroadcast,
  getBroadcasts,
} = require("../../controllers/management/broadcasts.controller");

router.use(verifyAdmin);
router.get("/", getBroadcasts);
router.post("/", dispatchBroadcast);

module.exports = router;
