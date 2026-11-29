const express = require("express");
const router = express.Router();
const geography = require("../../controllers/management/geography.controller");

router.get("/context", geography.getContext);
router.get("/locations", geography.listLocations);
router.post("/locations", geography.createLocation);
router.patch("/locations/:id", geography.updateLocation);
router.get("/settings/:scope", geography.getScopeSettings);
router.put("/settings/:scope", geography.putScopeSettings);
router.get("/records", geography.listRegionalRecords);
router.patch("/records/:type/:id/location", geography.assignRecordLocation);
router.post("/records/:type/:id/unlist", geography.unlistRegionalRecord);

module.exports = router;
