const { getPaymentGateway } = require("../payment");

const round2 = (value) => Math.round(Number(value || 0) * 100) / 100;

function ensureRow(map, rawCode) {
  const currency = String(rawCode || "NGN").trim().toUpperCase() || "NGN";
  if (!map.has(currency)) {
    map.set(currency, {
      currency,
      availableTransferBalance: 0,
      lastSettlement: null,
      processingSettlements: [],
      processingSettlementTotal: 0,
      recentSettlements: [],
      unsettledGrossCollected: 0,
      unsettledPaystackFees: 0,
      unsettledSubaccountSplit: 0,
      unsettledMerchantNet: 0,
      unsettledTransactionCount: 0,
      pendingRefundDeductions: 0,
      pendingRefundsCount: 0,
      estimatedNextSettlement: 0,
      totalIncomingFromPaystack: 0,
      unsettledTransactions: [],
      unsettledRefunds: [],
    });
  }
  return map.get(currency);
}

async function computePaystackSettlementSummary({ gateway = getPaymentGateway("paystack") } = {}) {
  const [balances, settlements, refunds] = await Promise.all([
    gateway.getBalance(),
    gateway.listSettlements({ perPage: 10, page: 1 }),
    gateway.listAllRefunds({ perPage: 100, page: 1 }),
  ]);

  const byCurrency = new Map();
  ensureRow(byCurrency, "NGN");

  for (const b of Array.isArray(balances) ? balances : []) {
    const row = ensureRow(byCurrency, b?.currency);
    row.availableTransferBalance = round2(Number(b?.balance || 0) / 100);
  }

  const normalizedSettlements = (Array.isArray(settlements) ? settlements : [])
    .slice()
    .sort((a, b) => Date.parse(b?.settlement_date || 0) - Date.parse(a?.settlement_date || 0));

  const latestBatchedByCurrency = new Map();
  const settlementsToFetchByCurrency = new Map();

  for (const s of normalizedSettlements) {
    const row = ensureRow(byCurrency, s?.currency);
    const status = String(s.status || "unknown").toLowerCase();
    const mapped = {
      id: s.id,
      status: s.status || "unknown",
      settlementDate: s.settlement_date || null,
      totalProcessed: round2(Number(s.total_processed || 0) / 100),
      totalFees: round2(Number(s.total_fees || 0) / 100),
      totalAmount: round2(Number(s.total_amount || 0) / 100),
      effectiveAmount: round2(Number(s.effective_amount ?? s.total_amount ?? 0) / 100),
      deductions: round2(Number(s.deductions || 0) / 100),
    };
    if (row.recentSettlements.length < 5) {
      row.recentSettlements.push(mapped);
    }
    if (!row.lastSettlement && ["success", "processed"].includes(status)) {
      row.lastSettlement = mapped;
    }
    if (["processing", "pending"].includes(status)) {
      row.processingSettlements.push(mapped);
      row.processingSettlementTotal = round2(
        row.processingSettlementTotal + mapped.effectiveAmount,
      );
      const list = settlementsToFetchByCurrency.get(row.currency) || [];
      list.push(s);
      settlementsToFetchByCurrency.set(row.currency, list);
    }
    if (
      !latestBatchedByCurrency.has(row.currency) &&
      ["success", "processed", "processing", "pending"].includes(status)
    ) {
      latestBatchedByCurrency.set(row.currency, s);
      const list = settlementsToFetchByCurrency.get(row.currency) || [];
      if (!list.some((item) => String(item.id) === String(s.id))) {
        list.push(s);
        settlementsToFetchByCurrency.set(row.currency, list);
      }
    }
  }

  const batchedTxIdsByCurrency = new Map();
  const hasCompleteBatchIdsByCurrency = new Map();

  if (typeof gateway.listSettlementTransactions === "function") {
    const fetchJobs = [];
    for (const [currency, batchList] of settlementsToFetchByCurrency.entries()) {
      const txIds = new Set();
      batchedTxIdsByCurrency.set(currency, txIds);
      let complete = true;
      for (const batch of batchList) {
        if (!batch?.id) {
          complete = false;
          continue;
        }
        fetchJobs.push(
          (async () => {
            try {
              const items = await gateway.listSettlementTransactions(batch.id, {
                perPage: 100,
                page: 1,
              });
              if (!Array.isArray(items) || items.length >= 100) {
                complete = false;
              }
              if (Array.isArray(items)) {
                for (const item of items) {
                  if (item?.id != null) txIds.add(String(item.id));
                  if (item?.reference) txIds.add(String(item.reference));
                }
              }
            } catch {
              complete = false;
            }
          })(),
        );
      }
      hasCompleteBatchIdsByCurrency.set(currency, () => complete);
    }
    await Promise.all(fetchJobs);
  }

  // Global cutoff = 24h before oldest latest-batched settlement date, or 30 days ago if none exist.
  const cutoffCandidates = [...latestBatchedByCurrency.values()]
    .map((s) => Date.parse(s?.settlement_date || 0))
    .filter((ms) => Number.isFinite(ms) && ms > 0);
  const fallbackFrom = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const queryFrom = cutoffCandidates.length
    ? new Date(Math.min(...cutoffCandidates) - 24 * 60 * 60 * 1000).toISOString()
    : fallbackFrom;

  const transactions = [];
  for (let page = 1; page <= 5; page += 1) {
    const batch = await gateway.listTransactions({ perPage: 100, page, from: queryFrom });
    if (!Array.isArray(batch) || !batch.length) break;
    transactions.push(...batch);
    if (batch.length < 100) break;
  }

  const acc = new Map();
  const getAcc = (currency) => {
    if (!acc.has(currency)) {
      acc.set(currency, {
        unsettledGrossMinor: 0,
        unsettledPaystackFeesMinor: 0,
        unsettledSubaccountSplitMinor: 0,
        unsettledMerchantNetMinor: 0,
        unsettledTransactionCount: 0,
        pendingRefundDeductionsMinor: 0,
        pendingRefundsCount: 0,
      });
    }
    return acc.get(currency);
  };

  for (const t of transactions) {
    const status = String(t?.status || "").toLowerCase();
    if (!["success", "reversed"].includes(status)) continue;
    const row = ensureRow(byCurrency, t?.currency);
    const batchedIds = batchedTxIdsByCurrency.get(row.currency);
    if (
      batchedIds &&
      ((t?.id != null && batchedIds.has(String(t.id))) ||
        (t?.reference && batchedIds.has(String(t.reference))))
    ) {
      continue;
    }

    const latestBatched = latestBatchedByCurrency.get(row.currency);
    const cutoffMs = latestBatched?.settlement_date
      ? Date.parse(latestBatched.settlement_date)
      : Number.NaN;
    const paidAtMs = Date.parse(t?.paid_at || t?.created_at || t?.createdAt || 0);
    if (Number.isFinite(cutoffMs) && Number.isFinite(paidAtMs) && paidAtMs <= cutoffMs) {
      const completeFn = hasCompleteBatchIdsByCurrency.get(row.currency);
      const hasCompleteBatchIds = typeof completeFn === "function" ? completeFn() : false;
      const withinTimezoneWindow = paidAtMs >= cutoffMs - 2 * 60 * 60 * 1000;
      if (!(hasCompleteBatchIds && withinTimezoneWindow)) {
        continue;
      }
    }

    const grossMinor = Number(t?.amount || 0);
    const feeMinor = Number(t?.fees || 0);
    const isSplit = Boolean(t?.fees_split && typeof t.fees_split.integration === "number");
    const subaccountMinor = isSplit ? Number(t.fees_split.subaccount || 0) : 0;
    const merchantNetMinor = isSplit
      ? Number(t.fees_split.integration || 0)
      : Math.max(0, grossMinor - feeMinor);

    const a = getAcc(row.currency);
    a.unsettledGrossMinor += grossMinor;
    a.unsettledPaystackFeesMinor += feeMinor;
    a.unsettledSubaccountSplitMinor += subaccountMinor;
    a.unsettledMerchantNetMinor += merchantNetMinor;
    a.unsettledTransactionCount += 1;

    row.unsettledTransactions.push({
      id: t.id,
      reference: t.reference || "",
      status,
      channel: t.channel || "",
      amount: round2(grossMinor / 100),
      fees: round2(feeMinor / 100),
      net: round2(merchantNetMinor / 100),
      isSplit,
      paidAt: t.paid_at || null,
    });
  }

  for (const r of Array.isArray(refunds) ? refunds : []) {
    const status = String(r?.status || "").toLowerCase();
    if (!["processed", "processing", "pending"].includes(status)) continue;
    if (r?.fully_deducted === true || r?.fully_deducted === 1) continue;
    const amountMinor = Number(r?.amount || 0);
    const deductedMinor = Number(r?.deducted_amount || 0);
    if (amountMinor <= deductedMinor) continue;

    const remainingMinor = amountMinor - deductedMinor;
    const row = ensureRow(byCurrency, r?.currency);
    const a = getAcc(row.currency);
    a.pendingRefundDeductionsMinor += remainingMinor;
    a.pendingRefundsCount += 1;

    row.unsettledRefunds.push({
      id: r.id,
      status,
      amount: round2(amountMinor / 100),
      deductedAmount: round2(deductedMinor / 100),
      remainingDeduction: round2(remainingMinor / 100),
      refundedAt: r.refunded_at || null,
      createdAt: r.createdAt || r.created_at || null,
    });
  }

  const currencies = [...byCurrency.values()]
    .map((row) => {
      const a = getAcc(row.currency);
      const estimatedNextSettlement = round2(
        (a.unsettledMerchantNetMinor - a.pendingRefundDeductionsMinor) / 100,
      );
      return {
        ...row,
        unsettledGrossCollected: round2(a.unsettledGrossMinor / 100),
        unsettledPaystackFees: round2(a.unsettledPaystackFeesMinor / 100),
        unsettledSubaccountSplit: round2(a.unsettledSubaccountSplitMinor / 100),
        unsettledMerchantNet: round2(a.unsettledMerchantNetMinor / 100),
        unsettledTransactionCount: a.unsettledTransactionCount,
        pendingRefundDeductions: round2(a.pendingRefundDeductionsMinor / 100),
        pendingRefundsCount: a.pendingRefundsCount,
        estimatedNextSettlement,
        totalIncomingFromPaystack: round2(
          row.processingSettlementTotal + estimatedNextSettlement,
        ),
      };
    })
    .sort((a, b) => a.currency.localeCompare(b.currency));

  return {
    generatedAt: new Date().toISOString(),
    provider: "paystack",
    currencies,
  };
}

module.exports = {
  computePaystackSettlementSummary,
};
