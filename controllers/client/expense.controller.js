const mongoose = require("mongoose");
const OrganiserExpense = require("../../models/client/organiserExpense.schema");
const { EXPENSE_CATEGORIES, PAYMENT_METHODS } = OrganiserExpense;
const Event = require("../../models/client/event.schema");
const EventCenter = require("../../models/client/eventCenter.schema");
const CoOrganiserInvitation = require("../../models/client/coOrganiserInvitation.schema");
const EventActivity = require("../../models/client/eventActivity.schema");
const { formatCsvRow, formatDateForCsv } = require("../../services/csvExport.service");

const minor = (amount) => Math.round(Number(amount || 0) * 100);

async function resolveFinanceScope(userId) {
  const userObjectId = new mongoose.Types.ObjectId(userId);
  const [userEvents, candidateVenues] = await Promise.all([
    require("../../services/eventFinanceAccess.service").financialEvents(userObjectId),
    EventCenter.find({
      $or: [{ createdBy: userObjectId }, { coOrganisers: userObjectId }],
    })
      .select("_id venueName createdBy")
      .lean(),
  ]);

  const venueInvites = candidateVenues.some((v) => String(v.createdBy) !== String(userId))
    ? await CoOrganiserInvitation.find({
        coOrganiser: userObjectId,
        status: "ACCEPTED",
        permissions: { $in: ["VIEW_FINANCES", "ALL_ACCESS"] },
      })
        .select("host listings")
        .lean()
    : [];

  const userVenues = candidateVenues.filter((v) => {
    if (String(v.createdBy) === String(userId)) return true;
    return venueInvites.some(
      (inv) =>
        String(inv.host) === String(v.createdBy) &&
        (inv.listings || []).some((l) => String(l.listingId) === String(v._id)),
    );
  });

  return {
    userObjectId,
    eventMap: new Map(userEvents.map((e) => [String(e._id), e])),
    venueMap: new Map(userVenues.map((v) => [String(v._id), v])),
    eventIds: userEvents.map((e) => e._id),
    venueIds: userVenues.map((v) => v._id),
  };
}

function buildScopeFilter(scope, queryParams = {}) {
  const { listingType, listingId, category, from, to, search, currency } = queryParams;
  const accessConditions = [{ organiser: scope.userObjectId }];
  if (scope.eventIds.length > 0) {
    accessConditions.push({ listingType: "Event", listingId: { $in: scope.eventIds } });
  }
  if (scope.venueIds.length > 0) {
    accessConditions.push({ listingType: "EventCenter", listingId: { $in: scope.venueIds } });
  }

  const filter = {
    isDeleted: false,
    $or: accessConditions,
  };

  if (listingType && ["Event", "EventCenter", "General"].includes(listingType)) {
    filter.listingType = listingType;
  }
  if (listingId && mongoose.Types.ObjectId.isValid(listingId)) {
    filter.listingId = new mongoose.Types.ObjectId(listingId);
  }
  if (category && EXPENSE_CATEGORIES.includes(category)) {
    filter.category = category;
  }
  if (currency && typeof currency === "string") {
    filter.currency = currency.trim().toUpperCase();
  }
  if (from || to) {
    const dateRange = {};
    if (from) {
      const start = new Date(from);
      if (!Number.isNaN(start.getTime())) dateRange.$gte = start;
    }
    if (to) {
      const end = new Date(to);
      if (!Number.isNaN(end.getTime())) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(String(to))) end.setUTCHours(23, 59, 59, 999);
        dateRange.$lte = end;
      }
    }
    if (Object.keys(dateRange).length > 0) filter.incurredAt = dateRange;
  }
  if (search && typeof search === "string" && search.trim()) {
    const rx = new RegExp(search.trim().slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    filter.$and = [
      {
        $or: [
          { title: rx },
          { vendorName: rx },
          { reference: rx },
          { notes: rx },
          { listingTitle: rx },
        ],
      },
    ];
  }

  return filter;
}

function summarizeExpenses(expenses = []) {
  const byCurrency = new Map();
  const byCategory = new Map();

  for (const exp of expenses) {
    const curr = exp.currency || "NGN";
    const amount = (exp.amountMinor || 0) / 100;
    byCurrency.set(curr, (byCurrency.get(curr) || 0) + amount);
    const catKey = exp.category || "OTHER";
    byCategory.set(catKey, (byCategory.get(catKey) || 0) + amount);
  }

  return {
    totalCount: expenses.length,
    byCurrency: [...byCurrency.entries()].map(([currency, total]) => ({
      currency,
      total: Number(total.toFixed(2)),
    })),
    byCategory: [...byCategory.entries()]
      .map(([category, total]) => ({ category, total: Number(total.toFixed(2)) }))
      .sort((a, b) => b.total - a.total),
  };
}

/**
 * GET /api/expenses
 */
const listExpenses = async (req, res) => {
  try {
    const scope = await resolveFinanceScope(req.user.id);
    const filter = buildScopeFilter(scope, req.query);
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
    const skip = (page - 1) * limit;

    const [items, total, allForSummary] = await Promise.all([
      OrganiserExpense.find(filter)
        .populate("recordedBy", "firstName surname")
        .sort({ incurredAt: -1, createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      OrganiserExpense.countDocuments(filter),
      OrganiserExpense.find(filter).select("amountMinor currency category").lean(),
    ]);

    const summary = summarizeExpenses(allForSummary);

    res.status(200).json({
      success: true,
      data: items.map((item) => ({
        ...item,
        amount: (item.amountMinor || 0) / 100,
      })),
      summary,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error("[LIST EXPENSES ERROR]", error);
    res.status(500).json({ success: false, message: "Server error fetching expenses" });
  }
};

/**
 * POST /api/expenses
 */
const createExpense = async (req, res) => {
  try {
    const userId = req.user.id;
    const {
      title,
      category = "OTHER",
      amount,
      currency = "NGN",
      paymentMethod = "BANK_TRANSFER",
      vendorName = "",
      reference = "",
      incurredAt,
      notes = "",
      receiptUrl = "",
      listingType = "General",
      listingId = null,
    } = req.body || {};

    if (!title || typeof title !== "string" || !title.trim()) {
      return res.status(400).json({ success: false, message: "Expense title is required." });
    }
    const amountMinor = minor(amount);
    if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
      return res.status(400).json({ success: false, message: "Enter a valid positive expense amount." });
    }
    if (!EXPENSE_CATEGORIES.includes(category)) {
      return res.status(400).json({ success: false, message: "Invalid expense category." });
    }
    if (!PAYMENT_METHODS.includes(paymentMethod)) {
      return res.status(400).json({ success: false, message: "Invalid payment method." });
    }
    if (!["Event", "EventCenter", "General"].includes(listingType)) {
      return res.status(400).json({ success: false, message: "Invalid listing type." });
    }

    const parsedDate = incurredAt ? new Date(incurredAt) : new Date();
    if (Number.isNaN(parsedDate.getTime())) {
      return res.status(400).json({ success: false, message: "Invalid expense date." });
    }

    const scope = await resolveFinanceScope(userId);
    let ownerId = scope.userObjectId;
    let resolvedListingId = null;
    let resolvedListingTitle = "";

    if (listingType === "Event" && listingId) {
      if (!mongoose.Types.ObjectId.isValid(listingId)) {
        return res.status(400).json({ success: false, message: "Invalid event ID." });
      }
      const ev = scope.eventMap.get(String(listingId));
      if (!ev) {
        return res.status(403).json({ success: false, message: "You do not have finance access to this event." });
      }
      ownerId = ev.createdBy || scope.userObjectId;
      resolvedListingId = ev._id;
      resolvedListingTitle = ev.title || "Event";
    } else if (listingType === "EventCenter" && listingId) {
      if (!mongoose.Types.ObjectId.isValid(listingId)) {
        return res.status(400).json({ success: false, message: "Invalid event center ID." });
      }
      const venue = scope.venueMap.get(String(listingId));
      if (!venue) {
        return res.status(403).json({ success: false, message: "You do not have finance access to this event center." });
      }
      ownerId = venue.createdBy || scope.userObjectId;
      resolvedListingId = venue._id;
      resolvedListingTitle = venue.venueName || "Event Center";
    }

    const created = await OrganiserExpense.create({
      organiser: ownerId,
      listingType: resolvedListingId ? listingType : "General",
      listingId: resolvedListingId,
      listingTitle: resolvedListingTitle,
      title: title.trim().slice(0, 160),
      category,
      amountMinor,
      currency: String(currency || "NGN").trim().toUpperCase().slice(0, 8),
      paymentMethod,
      vendorName: String(vendorName || "").trim().slice(0, 160),
      reference: String(reference || "").trim().slice(0, 150),
      incurredAt: parsedDate,
      notes: String(notes || "").trim().slice(0, 2000),
      receiptUrl: String(receiptUrl || "").trim().slice(0, 1000),
      recordedBy: scope.userObjectId,
      audit: [
        {
          action: "CREATED",
          actor: scope.userObjectId,
          at: new Date(),
          note: "Expense recorded",
          snapshot: { title: title.trim(), category, amountMinor, currency },
        },
      ],
    });

    const { recordEventActivity, recordVenueActivity } = require("../../services/recordAudit.service");
    if (listingType === "Event" && resolvedListingId) {
      recordEventActivity({
        event: resolvedListingId,
        action: "EXPENSE_LOGGED",
        actorId: scope.userObjectId,
        summary: `Logged expense: ${created.title}`,
        amountMinor,
        currency: created.currency,
        metadata: { expenseId: created._id, category },
        req,
      }).catch((err) => console.error("[EVENT ACTIVITY LOG ERROR]", err.message));
    } else if (listingType === "EventCenter" && resolvedListingId) {
      recordVenueActivity({
        eventCenter: resolvedListingId,
        action: "EXPENSE_LOGGED",
        actorId: scope.userObjectId,
        summary: `Logged expense: ${created.title}`,
        amountMinor,
        currency: created.currency,
        metadata: { expenseId: created._id, category },
        req,
      }).catch((err) => console.error("[VENUE ACTIVITY LOG ERROR]", err.message));
    }

    res.status(201).json({
      success: true,
      data: { ...created.toObject(), amount: created.amountMinor / 100 },
    });
  } catch (error) {
    console.error("[CREATE EXPENSE ERROR]", error);
    res.status(500).json({ success: false, message: "Server error saving expense" });
  }
};

/**
 * PATCH /api/expenses/:id
 */
const updateExpense = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid expense ID." });
    }
    const scope = await resolveFinanceScope(req.user.id);
    const expense = await OrganiserExpense.findOne({ _id: id, isDeleted: false });
    if (!expense) {
      return res.status(404).json({ success: false, message: "Expense not found." });
    }

    const canEdit =
      String(expense.organiser) === String(req.user.id) ||
      (expense.listingType === "Event" && scope.eventMap.has(String(expense.listingId))) ||
      (expense.listingType === "EventCenter" && scope.venueMap.has(String(expense.listingId)));

    if (!canEdit) {
      return res.status(403).json({ success: false, message: "Not authorized to update this expense." });
    }

    const before = {
      title: expense.title,
      category: expense.category,
      amountMinor: expense.amountMinor,
      paymentMethod: expense.paymentMethod,
      vendorName: expense.vendorName,
      reference: expense.reference,
      incurredAt: expense.incurredAt,
      notes: expense.notes,
      receiptUrl: expense.receiptUrl,
    };

    const { title, category, amount, paymentMethod, vendorName, reference, incurredAt, notes, receiptUrl } =
      req.body || {};

    if (title !== undefined) {
      if (typeof title !== "string" || !title.trim()) {
        return res.status(400).json({ success: false, message: "Expense title cannot be empty." });
      }
      expense.title = title.trim().slice(0, 160);
    }
    if (category !== undefined) {
      if (!EXPENSE_CATEGORIES.includes(category)) {
        return res.status(400).json({ success: false, message: "Invalid expense category." });
      }
      expense.category = category;
    }
    if (amount !== undefined) {
      const amountMinor = minor(amount);
      if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
        return res.status(400).json({ success: false, message: "Enter a valid positive amount." });
      }
      expense.amountMinor = amountMinor;
    }
    if (paymentMethod !== undefined) {
      if (!PAYMENT_METHODS.includes(paymentMethod)) {
        return res.status(400).json({ success: false, message: "Invalid payment method." });
      }
      expense.paymentMethod = paymentMethod;
    }
    if (vendorName !== undefined) expense.vendorName = String(vendorName || "").trim().slice(0, 160);
    if (reference !== undefined) expense.reference = String(reference || "").trim().slice(0, 150);
    if (incurredAt !== undefined) {
      const d = new Date(incurredAt);
      if (Number.isNaN(d.getTime())) {
        return res.status(400).json({ success: false, message: "Invalid date." });
      }
      expense.incurredAt = d;
    }
    if (notes !== undefined) expense.notes = String(notes || "").trim().slice(0, 2000);
    if (receiptUrl !== undefined) expense.receiptUrl = String(receiptUrl || "").trim().slice(0, 1000);

    const after = {
      title: expense.title,
      category: expense.category,
      amountMinor: expense.amountMinor,
      paymentMethod: expense.paymentMethod,
      vendorName: expense.vendorName,
      reference: expense.reference,
      incurredAt: expense.incurredAt,
      notes: expense.notes,
      receiptUrl: expense.receiptUrl,
    };
    const updateReason = String(req.body?.reason || "Expense updated").trim().slice(0, 500);
    expense.audit.push({
      action: "UPDATED",
      actor: scope.userObjectId,
      at: new Date(),
      note: updateReason,
      snapshot: { before, after },
    });

    await expense.save();

    const { recordEventActivity, recordVenueActivity } = require("../../services/recordAudit.service");
    if (expense.listingType === "Event" && expense.listingId) {
      recordEventActivity({
        event: expense.listingId,
        action: "EXPENSE_UPDATED",
        actorId: scope.userObjectId,
        summary: `Updated expense: ${expense.title}`,
        amountMinor: expense.amountMinor,
        currency: expense.currency,
        reason: updateReason,
        previousValue: before,
        newValue: after,
        metadata: { expenseId: expense._id },
        req,
      }).catch(() => {});
    } else if (expense.listingType === "EventCenter" && expense.listingId) {
      recordVenueActivity({
        eventCenter: expense.listingId,
        action: "EXPENSE_UPDATED",
        actorId: scope.userObjectId,
        summary: `Updated expense: ${expense.title}`,
        amountMinor: expense.amountMinor,
        currency: expense.currency,
        reason: updateReason,
        previousValue: before,
        newValue: after,
        metadata: { expenseId: expense._id },
        req,
      }).catch(() => {});
    }

    res.status(200).json({
      success: true,
      data: { ...expense.toObject(), amount: expense.amountMinor / 100 },
    });
  } catch (error) {
    console.error("[UPDATE EXPENSE ERROR]", error);
    res.status(500).json({ success: false, message: "Server error updating expense" });
  }
};

/**
 * DELETE /api/expenses/:id (Soft-delete with immutable audit entry)
 */
const deleteExpense = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid expense ID." });
    }
    const scope = await resolveFinanceScope(req.user.id);
    const expense = await OrganiserExpense.findOne({ _id: id, isDeleted: false });
    if (!expense) {
      return res.status(404).json({ success: false, message: "Expense not found." });
    }

    const canDelete =
      String(expense.organiser) === String(req.user.id) ||
      (expense.listingType === "Event" && scope.eventMap.has(String(expense.listingId))) ||
      (expense.listingType === "EventCenter" && scope.venueMap.has(String(expense.listingId)));

    if (!canDelete) {
      return res.status(403).json({ success: false, message: "Not authorized to delete this expense." });
    }

    const reason = String(req.body?.reason || req.query?.reason || "Removed by organiser").trim().slice(0, 500);
    expense.isDeleted = true;
    expense.deletedAt = new Date();
    expense.deletedBy = scope.userObjectId;
    expense.deletedReason = reason;
    expense.audit.push({
      action: "DELETED",
      actor: scope.userObjectId,
      at: new Date(),
      note: reason,
    });
    await expense.save();

    const { recordEventActivity, recordVenueActivity } = require("../../services/recordAudit.service");
    if (expense.listingType === "Event" && expense.listingId) {
      recordEventActivity({
        event: expense.listingId,
        action: "EXPENSE_DELETED",
        actorId: scope.userObjectId,
        summary: `Removed expense: ${expense.title}`,
        amountMinor: expense.amountMinor,
        currency: expense.currency,
        reason,
        metadata: { expenseId: expense._id },
        req,
      }).catch((err) => console.error("[EVENT ACTIVITY LOG ERROR]", err.message));
    } else if (expense.listingType === "EventCenter" && expense.listingId) {
      recordVenueActivity({
        eventCenter: expense.listingId,
        action: "EXPENSE_DELETED",
        actorId: scope.userObjectId,
        summary: `Removed expense: ${expense.title}`,
        amountMinor: expense.amountMinor,
        currency: expense.currency,
        reason,
        metadata: { expenseId: expense._id },
        req,
      }).catch((err) => console.error("[VENUE ACTIVITY LOG ERROR]", err.message));
    }

    res.status(200).json({ success: true, message: "Expense removed from active ledger." });
  } catch (error) {
    console.error("[DELETE EXPENSE ERROR]", error);
    res.status(500).json({ success: false, message: "Server error removing expense" });
  }
};

/**
 * GET /api/expenses/export.csv
 */
const exportExpensesCSV = async (req, res) => {
  try {
    const scope = await resolveFinanceScope(req.user.id);
    const filter = buildScopeFilter(scope, req.query);
    const dateStamp = new Date().toISOString().slice(0, 10);
    const filename = `munasaba_expenses_${dateStamp}.csv`;

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.write("\uFEFF");

    const headers = [
      "Date",
      "Title",
      "Category",
      "Scope",
      "Listing",
      "Vendor / Payee",
      "Payment Method",
      "Reference",
      "Amount",
      "Currency",
      "Notes",
      "Recorded By",
    ];
    res.write(formatCsvRow(headers) + "\r\n");

    const cursor = OrganiserExpense.find(filter)
      .populate("recordedBy", "firstName surname")
      .sort({ incurredAt: -1 })
      .cursor();

    for await (const doc of cursor) {
      const recorder = doc.recordedBy
        ? `${doc.recordedBy.firstName || ""} ${doc.recordedBy.surname || ""}`.trim()
        : "";
      const row = [
        formatDateForCsv(doc.incurredAt),
        doc.title || "",
        doc.category || "OTHER",
        doc.listingType || "General",
        doc.listingTitle || "",
        doc.vendorName || "",
        doc.paymentMethod || "",
        doc.reference || "",
        ((doc.amountMinor || 0) / 100).toFixed(2),
        doc.currency || "NGN",
        doc.notes || "",
        recorder,
      ];
      res.write(formatCsvRow(row) + "\r\n");
    }

    res.end();
  } catch (error) {
    console.error("[EXPORT EXPENSES CSV ERROR]", error);
    if (!res.headersSent) {
      res.status(500).json({ success: false, message: "Server error exporting expenses" });
    } else {
      res.end();
    }
  }
};

module.exports = {
  listExpenses,
  createExpense,
  updateExpense,
  deleteExpense,
  exportExpensesCSV,
  summarizeExpenses,
  resolveFinanceScope,
};
