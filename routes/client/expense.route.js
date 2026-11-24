const express = require("express");
const router = express.Router();
const verifyJWT = require("../../middleware/verifyJWT");
const expenseController = require("../../controllers/client/expense.controller");

router.use(verifyJWT);

router.get("/", expenseController.listExpenses);
router.get("/export.csv", expenseController.exportExpensesCSV);
router.post("/", expenseController.createExpense);
router.patch("/:id", expenseController.updateExpense);
router.delete("/:id", expenseController.deleteExpense);

module.exports = router;
