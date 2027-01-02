const mongoose = require("mongoose");
const FinancialLedgerEntry = require("../../models/management/financialLedgerEntry.schema");

const { LEDGER_ACCOUNTS, LEDGER_EVENT_TYPES } = FinancialLedgerEntry;

const toMinor = (value) => Math.round(Number(value || 0) * 100);
const isDbReadyOrMocked = () =>
  mongoose.connection.readyState === 1 || Boolean(FinancialLedgerEntry.create?.mock);

function validateBalancedLines(lines) {
  if (!Array.isArray(lines) || lines.length < 2) {
    throw new Error("A double-entry ledger entry requires at least 2 lines.");
  }
  let totalDebitsMinor = 0;
  let totalCreditsMinor = 0;
  for (const line of lines) {
    if (!line || !LEDGER_ACCOUNTS.includes(line.account)) {
      throw new Error(`Invalid ledger account: ${line?.account}`);
    }
    if (!["DEBIT", "CREDIT"].includes(line.direction)) {
      throw new Error(`Invalid ledger direction: ${line.direction}`);
    }
    if (!Number.isSafeInteger(line.amountMinor) || line.amountMinor <= 0) {
      throw new Error(
        `Invalid ledger amountMinor for ${line.account}: ${line.amountMinor}`,
      );
    }
    if (line.direction === "DEBIT") totalDebitsMinor += line.amountMinor;
    else totalCreditsMinor += line.amountMinor;
  }
  if (totalDebitsMinor <= 0 || totalDebitsMinor !== totalCreditsMinor) {
    throw new Error(
      `Unbalanced double-entry ledger entry: debits=${totalDebitsMinor}, credits=${totalCreditsMinor}`,
    );
  }
  return { totalDebitsMinor, totalCreditsMinor };
}

async function postLedgerEntry({
  idempotencyKey,
  eventType,
  currency = "NGN",
  reference = "",
  sourceType = "",
  sourceId = null,
  settlementModel = null,
  actorId = null,
  occurredAt = new Date(),
  description = "",
  metadata = {},
  lines = [],
  session = null,
}) {
  if (!idempotencyKey || typeof idempotencyKey !== "string") {
    throw new Error("Ledger entry idempotencyKey is required.");
  }
  if (!LEDGER_EVENT_TYPES.includes(eventType)) {
    throw new Error(`Invalid ledger eventType: ${eventType}`);
  }
  validateBalancedLines(lines);

  if (!isDbReadyOrMocked()) {
    return { skipped: true, idempotencyKey };
  }

  const doc = {
    idempotencyKey: idempotencyKey.trim(),
    eventType,
    currency: String(currency || "NGN").trim().toUpperCase() || "NGN",
    reference: String(reference || "").trim(),
    sourceType: String(sourceType || "").trim(),
    sourceId: sourceId || null,
    settlementModel: settlementModel || null,
    actorId: actorId || null,
    occurredAt: occurredAt instanceof Date ? occurredAt : new Date(occurredAt),
    description: String(description || "").slice(0, 500),
    metadata: metadata && typeof metadata === "object" ? metadata : {},
    lines,
  };

  try {
    if (session && !FinancialLedgerEntry.create?.mock) {
      const [created] = await FinancialLedgerEntry.create([doc], { session });
      return created;
    }
    return await FinancialLedgerEntry.create(doc);
  } catch (err) {
    if (err?.code === 11000) {
      return { duplicate: true, idempotencyKey: doc.idempotencyKey };
    }
    throw err;
  }
}

async function recordClientCaptureLedger({
  booking,
  type,
  gatewayFeeMinor = null,
  session = null,
} = {}) {
  if (!booking?._id) return null;
  const isEvent = type === "EVENT_TICKET";
  const grossMinor = isEvent
    ? Math.round(Number(booking.totalAmount || 0))
    : toMinor(booking.totalPrice?.amount);
  if (!Number.isSafeInteger(grossMinor) || grossMinor <= 0) return null;

  const rawOrganiserMinor = isEvent
    ? Number.isFinite(Number(booking.organiserPayoutAmount))
      ? Math.round(Number(booking.organiserPayoutAmount))
      : Math.max(0, grossMinor - Math.round(Number(booking.platformFeeAmount || 0)) - Math.round(Number(booking.buyerGatewayFeeAmount || 0)))
    : Number.isFinite(Number(booking.organiserPayoutAmount))
      ? toMinor(booking.organiserPayoutAmount)
      : Math.max(0, grossMinor - toMinor(booking.platformFeeAmount) - toMinor(booking.buyerGatewayFeeAmount));

  const rawBuyerGatewayMinor = isEvent
    ? Math.round(Number(booking.buyerGatewayFeeAmount || 0))
    : toMinor(booking.buyerGatewayFeeAmount);

  const organiserNetMinor = Math.min(grossMinor, Math.max(0, rawOrganiserMinor));
  const buyerGatewayMinor = Math.min(
    grossMinor - organiserNetMinor,
    Math.max(0, rawBuyerGatewayMinor),
  );
  const platformFeeMinor = Math.max(0, grossMinor - organiserNetMinor - buyerGatewayMinor);
  const actualGatewayMinor = Math.max(
    0,
    Math.round(Number(gatewayFeeMinor ?? booking.gatewayFeeMinor ?? 0)),
  );

  const settlementModel =
    booking.settlementModel || (booking.checkoutSubaccount ? "SPLIT" : "ESCROW");
  const currency = isEvent ? booking.currency || "NGN" : booking.totalPrice?.currency || "NGN";
  const lines = [];

  if (settlementModel === "SPLIT") {
    const platformShareMinor = grossMinor - organiserNetMinor;
    if (organiserNetMinor > 0) {
      lines.push(
        {
          account: "ORGANISER_DIRECT_SPLIT",
          direction: "DEBIT",
          amountMinor: organiserNetMinor,
          entityType: "User",
          entityId: booking.organiser || null,
        },
        {
          account: "SPLIT_SUBACCOUNT_PASS_THROUGH",
          direction: "CREDIT",
          amountMinor: organiserNetMinor,
          entityType: "User",
          entityId: booking.organiser || null,
        },
      );
    }
    if (platformShareMinor > 0) {
      lines.push({
        account: "PAYSTACK_CLEARING",
        direction: "DEBIT",
        amountMinor: platformShareMinor,
      });
      if (platformFeeMinor > 0) {
        lines.push({
          account: "PLATFORM_FEE_REVENUE",
          direction: "CREDIT",
          amountMinor: platformFeeMinor,
        });
      }
      if (buyerGatewayMinor > 0) {
        lines.push({
          account: "GATEWAY_FEE_PASS_THROUGH_REVENUE",
          direction: "CREDIT",
          amountMinor: buyerGatewayMinor,
        });
      }
    }
  } else {
    lines.push({
      account: "PAYSTACK_CLEARING",
      direction: "DEBIT",
      amountMinor: grossMinor,
    });
    if (organiserNetMinor > 0) {
      lines.push({
        account: "ORGANISER_ESCROW_PAYABLE",
        direction: "CREDIT",
        amountMinor: organiserNetMinor,
        entityType: "User",
        entityId: booking.organiser || null,
      });
    }
    if (platformFeeMinor > 0) {
      lines.push({
        account: "PLATFORM_FEE_REVENUE",
        direction: "CREDIT",
        amountMinor: platformFeeMinor,
      });
    }
    if (buyerGatewayMinor > 0) {
      lines.push({
        account: "GATEWAY_FEE_PASS_THROUGH_REVENUE",
        direction: "CREDIT",
        amountMinor: buyerGatewayMinor,
      });
    }
    if (actualGatewayMinor > 0) {
      lines.push(
        {
          account: "GATEWAY_PROCESSING_EXPENSE",
          direction: "DEBIT",
          amountMinor: actualGatewayMinor,
        },
        {
          account: "PAYSTACK_CLEARING",
          direction: "CREDIT",
          amountMinor: actualGatewayMinor,
        },
      );
    }
  }

  if (lines.length < 2) return null;
  const kindKey = isEvent ? "event" : "venue";
  return postLedgerEntry({
    idempotencyKey: `capture:${kindKey}:${String(booking._id)}`,
    eventType: "CLIENT_CAPTURE",
    currency,
    reference: booking.paymentReference || "",
    sourceType: isEvent ? "EventBooking" : "EventCenterBooking",
    sourceId: booking._id,
    settlementModel,
    actorId: booking.buyer || null,
    description: `${isEvent ? "Event ticket" : "Venue booking"} payment capture (${settlementModel})`,
    metadata: {
      grossMinor,
      organiserNetMinor,
      platformFeeMinor,
      buyerGatewayMinor,
      actualGatewayMinor,
    },
    lines,
    session,
  });
}

async function recordRescheduleCaptureLedger({
  attempt,
  booking,
  gatewayFeeMinor = null,
  session = null,
} = {}) {
  if (!attempt?._id) return null;
  const grossMinor = toMinor(attempt.totalPrice?.amount);
  if (!Number.isSafeInteger(grossMinor) || grossMinor <= 0) return null;

  const rawFeeMinor = Math.round(
    Number(
      attempt.review?.additionalFeeMinor ??
        toMinor(attempt.platformFeeAmount || 0),
    ),
  );
  const feeMinor = Math.min(grossMinor, Math.max(0, rawFeeMinor));
  const organiserNetMinor = Math.max(0, grossMinor - feeMinor);
  const actualGatewayMinor = Math.max(
    0,
    Math.round(Number(gatewayFeeMinor ?? attempt.gatewayFeeMinor ?? 0)),
  );
  const settlementModel =
    attempt.settlementModel || (attempt.checkoutSubaccount ? "SPLIT" : "ESCROW");
  const currency = attempt.totalPrice?.currency || "NGN";
  const lines = [];

  if (settlementModel === "SPLIT") {
    if (organiserNetMinor > 0) {
      lines.push(
        {
          account: "ORGANISER_DIRECT_SPLIT",
          direction: "DEBIT",
          amountMinor: organiserNetMinor,
          entityType: "User",
          entityId: attempt.organiser || booking?.organiser || null,
        },
        {
          account: "SPLIT_SUBACCOUNT_PASS_THROUGH",
          direction: "CREDIT",
          amountMinor: organiserNetMinor,
          entityType: "User",
          entityId: attempt.organiser || booking?.organiser || null,
        },
      );
    }
    if (feeMinor > 0) {
      lines.push(
        { account: "PAYSTACK_CLEARING", direction: "DEBIT", amountMinor: feeMinor },
        { account: "PLATFORM_FEE_REVENUE", direction: "CREDIT", amountMinor: feeMinor },
      );
    }
  } else {
    lines.push({
      account: "PAYSTACK_CLEARING",
      direction: "DEBIT",
      amountMinor: grossMinor,
    });
    if (organiserNetMinor > 0) {
      lines.push({
        account: "ORGANISER_ESCROW_PAYABLE",
        direction: "CREDIT",
        amountMinor: organiserNetMinor,
        entityType: "User",
        entityId: attempt.organiser || booking?.organiser || null,
      });
    }
    if (feeMinor > 0) {
      lines.push({
        account: "PLATFORM_FEE_REVENUE",
        direction: "CREDIT",
        amountMinor: feeMinor,
      });
    }
    if (actualGatewayMinor > 0) {
      lines.push(
        {
          account: "GATEWAY_PROCESSING_EXPENSE",
          direction: "DEBIT",
          amountMinor: actualGatewayMinor,
        },
        {
          account: "PAYSTACK_CLEARING",
          direction: "CREDIT",
          amountMinor: actualGatewayMinor,
        },
      );
    }
  }

  if (lines.length < 2) return null;
  return postLedgerEntry({
    idempotencyKey: `capture:reschedule:${String(attempt._id)}`,
    eventType: "RESCHEDULE_CAPTURE",
    currency,
    reference: attempt.paymentReference || "",
    sourceType: "VenueRescheduleCheckout",
    sourceId: attempt._id,
    settlementModel,
    actorId: attempt.buyer || null,
    description: `Venue reschedule top-up capture (${settlementModel})`,
    metadata: { bookingId: booking?._id || attempt.booking || null, grossMinor, feeMinor, organiserNetMinor },
    lines,
    session,
  });
}

async function recordOrganiserPayoutLedger({
  payout,
  kind,
  settlementMethod = "PAYSTACK_TRANSFER",
  actorId = null,
  session = null,
} = {}) {
  if (!payout?._id) return null;
  const amountMinor = Math.round(Number(payout.amountMinor || 0));
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) return null;

  const rail =
    settlementMethod === "MANUAL" ? "PLATFORM_BANK_SETTLED" : "PAYSTACK_CLEARING";
  const normalizedKind = kind === "event" ? "event" : "venue";
  return postLedgerEntry({
    idempotencyKey: `payout:${normalizedKind}:${String(payout._id)}`,
    eventType: "ORGANISER_PAYOUT",
    currency: payout.currency || "NGN",
    reference: payout.reference || payout.settlementReference || "",
    sourceType: normalizedKind === "event" ? "EventPayout" : "VenuePayout",
    sourceId: payout._id,
    settlementModel: settlementMethod === "MANUAL" ? "MANUAL" : "ESCROW",
    actorId,
    description: `${normalizedKind === "event" ? "Event" : "Venue"} organiser payout (${settlementMethod})`,
    lines: [
      {
        account: "ORGANISER_ESCROW_PAYABLE",
        direction: "DEBIT",
        amountMinor,
        entityType: "User",
        entityId: payout.organiser || null,
      },
      {
        account: rail,
        direction: "CREDIT",
        amountMinor,
      },
    ],
    session,
  });
}

async function recordReferralVestLedger({ earning, session = null } = {}) {
  if (!earning?._id) return null;
  const amountMinor =
    Number.isInteger(earning.commissionAmountMinor) && earning.commissionAmountMinor > 0
      ? earning.commissionAmountMinor
      : toMinor(earning.commissionAmount);
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) return null;

  return postLedgerEntry({
    idempotencyKey: `referral:vest:${String(earning._id)}`,
    eventType: "REFERRAL_VEST",
    currency: earning.currency || "NGN",
    reference: earning.bookingReference || "",
    sourceType: "ReferralEarning",
    sourceId: earning._id,
    settlementModel: "NONE",
    description: "Referral commission vested into affiliate payable",
    lines: [
      {
        account: "REFERRAL_COMMISSION_EXPENSE",
        direction: "DEBIT",
        amountMinor,
      },
      {
        account: "REFERRAL_PAYABLE",
        direction: "CREDIT",
        amountMinor,
        entityType: "User",
        entityId: earning.referrer || null,
      },
    ],
    session,
  });
}

async function recordReferralReversalLedger({ earning, session = null } = {}) {
  if (!earning?._id) return null;
  const amountMinor =
    Number.isInteger(earning.commissionAmountMinor) && earning.commissionAmountMinor > 0
      ? earning.commissionAmountMinor
      : toMinor(earning.commissionAmount);
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) return null;

  return postLedgerEntry({
    idempotencyKey: `referral:refund:${String(earning._id)}`,
    eventType: "REFERRAL_REVERSAL",
    currency: earning.currency || "NGN",
    reference: earning.bookingReference || "",
    sourceType: "ReferralEarning",
    sourceId: earning._id,
    settlementModel: "NONE",
    description: "Referral commission reversed due to cancellation or refund",
    lines: [
      {
        account: "REFERRAL_PAYABLE",
        direction: "DEBIT",
        amountMinor,
        entityType: "User",
        entityId: earning.referrer || null,
      },
      {
        account: "REFERRAL_COMMISSION_EXPENSE",
        direction: "CREDIT",
        amountMinor,
      },
    ],
    session,
  });
}

async function recordReferralPayoutLedger({
  payout,
  settlementMethod = "PAYSTACK_TRANSFER",
  actorId = null,
  session = null,
} = {}) {
  if (!payout?._id) return null;
  const amountMinor =
    Number.isInteger(payout.amountMinor) && payout.amountMinor > 0
      ? payout.amountMinor
      : toMinor(payout.amount);
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) return null;

  const rail =
    settlementMethod === "MANUAL" ? "PLATFORM_BANK_SETTLED" : "PAYSTACK_CLEARING";
  return postLedgerEntry({
    idempotencyKey: `payout:referral:${String(payout._id)}`,
    eventType: "REFERRAL_PAYOUT",
    currency: payout.currency || "NGN",
    reference: payout.settlementReference || payout.paystackTransfer?.reference || "",
    sourceType: "ReferralPayout",
    sourceId: payout._id,
    settlementModel: settlementMethod === "MANUAL" ? "MANUAL" : "ESCROW",
    actorId,
    description: `Referral affiliate payout (${settlementMethod})`,
    lines: [
      {
        account: "REFERRAL_PAYABLE",
        direction: "DEBIT",
        amountMinor,
        entityType: "User",
        entityId: payout.referrer || null,
      },
      {
        account: rail,
        direction: "CREDIT",
        amountMinor,
      },
    ],
    session,
  });
}

async function recordClientRefundLedger({
  sourceType,
  sourceId,
  reference = "",
  amountMinor,
  organiserMinor = null,
  platformFeeMinor = null,
  currency = "NGN",
  settlementMethod = "PAYSTACK_REFUND",
  actorId = null,
  session = null,
} = {}) {
  if (!sourceId || !sourceType) return null;
  const totalMinor = Math.round(Number(amountMinor || 0));
  if (!Number.isSafeInteger(totalMinor) || totalMinor <= 0) return null;

  const rail =
    settlementMethod === "MANUAL" ? "PLATFORM_BANK_SETTLED" : "PAYSTACK_CLEARING";
  const lines = [];
  if (organiserMinor !== null || platformFeeMinor !== null) {
    const org = Math.min(totalMinor, Math.max(0, Math.round(Number(organiserMinor || 0))));
    const fee = Math.min(totalMinor - org, Math.max(0, Math.round(Number(platformFeeMinor || 0))));
    const residual = totalMinor - org - fee;
    if (org + residual > 0) {
      lines.push({
        account: "ORGANISER_ESCROW_PAYABLE",
        direction: "DEBIT",
        amountMinor: org + residual,
      });
    }
    if (fee > 0) {
      lines.push({
        account: "PLATFORM_FEE_REVENUE",
        direction: "DEBIT",
        amountMinor: fee,
      });
    }
  } else {
    lines.push({
      account: "ORGANISER_ESCROW_PAYABLE",
      direction: "DEBIT",
      amountMinor: totalMinor,
    });
  }
  lines.push({
    account: rail,
    direction: "CREDIT",
    amountMinor: totalMinor,
  });

  return postLedgerEntry({
    idempotencyKey: `refund:${sourceType}:${String(sourceId)}`,
    eventType: "CLIENT_REFUND",
    currency,
    reference,
    sourceType,
    sourceId,
    settlementModel: settlementMethod === "MANUAL" ? "MANUAL" : "ESCROW",
    actorId,
    description: `Client refund processed (${settlementMethod})`,
    lines,
    session,
  });
}

async function computeLedgerTrialBalance({
  currency = "NGN",
  fromDate = null,
  toDate = null,
} = {}) {
  const normCurrency = String(currency || "NGN").trim().toUpperCase() || "NGN";
  const match = { currency: normCurrency };
  if (fromDate || toDate) {
    match.occurredAt = {};
    if (fromDate) match.occurredAt.$gte = new Date(fromDate);
    if (toDate) match.occurredAt.$lte = new Date(toDate);
  }

  const [entryCount, agg] = await Promise.all([
    FinancialLedgerEntry.countDocuments(match),
    FinancialLedgerEntry.aggregate([
      { $match: match },
      { $unwind: "$lines" },
      {
        $group: {
          _id: { account: "$lines.account", direction: "$lines.direction" },
          totalMinor: { $sum: "$lines.amountMinor" },
        },
      },
    ]),
  ]);

  const accounts = {};
  for (const account of LEDGER_ACCOUNTS) {
    accounts[account] = {
      debitsMinor: 0,
      creditsMinor: 0,
      netDebitMinor: 0,
      netCreditMinor: 0,
    };
  }

  let totalDebitsMinor = 0;
  let totalCreditsMinor = 0;
  for (const row of Array.isArray(agg) ? agg : []) {
    const acc = row?._id?.account;
    const dir = row?._id?.direction;
    const amount = Math.round(Number(row?.totalMinor || 0));
    if (!acc || !accounts[acc]) continue;
    if (dir === "DEBIT") {
      accounts[acc].debitsMinor += amount;
      totalDebitsMinor += amount;
    } else if (dir === "CREDIT") {
      accounts[acc].creditsMinor += amount;
      totalCreditsMinor += amount;
    }
  }

  for (const acc of LEDGER_ACCOUNTS) {
    const item = accounts[acc];
    item.netDebitMinor = item.debitsMinor - item.creditsMinor;
    item.netCreditMinor = item.creditsMinor - item.debitsMinor;
  }

  const varianceMinor = totalDebitsMinor - totalCreditsMinor;
  return {
    currency: normCurrency,
    entryCount: Number(entryCount || 0),
    totalDebitsMinor,
    totalCreditsMinor,
    varianceMinor,
    isBalanced: varianceMinor === 0,
    accounts,
  };
}

async function listLedgerEntries({
  currency,
  eventType,
  account,
  reference,
  page = 1,
  limit = 50,
} = {}) {
  const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
  const safeLimit = Math.min(200, Math.max(1, Number.parseInt(limit, 10) || 50));
  const filter = {};
  if (currency) filter.currency = String(currency).trim().toUpperCase();
  if (eventType) filter.eventType = String(eventType).trim().toUpperCase();
  if (account) filter["lines.account"] = String(account).trim().toUpperCase();
  if (reference) filter.reference = String(reference).trim();

  const [total, entries] = await Promise.all([
    FinancialLedgerEntry.countDocuments(filter),
    FinancialLedgerEntry.find(filter)
      .sort({ occurredAt: -1, _id: -1 })
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit)
      .lean(),
  ]);

  return {
    entries,
    pagination: {
      total,
      page: safePage,
      pages: Math.ceil(total / safeLimit),
      limit: safeLimit,
    },
  };
}

module.exports = {
  LEDGER_ACCOUNTS,
  LEDGER_EVENT_TYPES,
  validateBalancedLines,
  postLedgerEntry,
  recordClientCaptureLedger,
  recordRescheduleCaptureLedger,
  recordOrganiserPayoutLedger,
  recordReferralVestLedger,
  recordReferralReversalLedger,
  recordReferralPayoutLedger,
  recordClientRefundLedger,
  computeLedgerTrialBalance,
  listLedgerEntries,
};
