const axios = require("axios");
const crypto = require("crypto");
const PaymentGateway = require("../paymentGateway.interface");

class PaystackAdapter extends PaymentGateway {
  constructor() {
    super();
    this.secretKey = process.env.PAYMENT_SECRET_KEY || process.env.PAYSTACK_SECRET_KEY;
    this.webhookSecret = process.env.PAYSTACK_WEBHOOK_SECRET || process.env.PAYMENT_WEBHOOK_SECRET || null;
    this.baseUrl = "https://api.paystack.co";
  }

  get name() {
    return "paystack";
  }

  _headers() {
    return {
      Authorization: `Bearer ${this.secretKey}`,
      "Content-Type": "application/json",
    };
  }

  _ensureKey() {
    if (!this.secretKey) {
      throw new Error("PAYMENT_SECRET_KEY (or PAYSTACK_SECRET_KEY) is not set in environment variables.");
    }
  }

  _policy() {
    try {
      return require("../../financeSettings.service").getCachedPaystackSettings();
    } catch {
      return {
        transfersAndWebhooks: {
          splitFeeBearer: "subaccount",
          paystackTransfersEnabled: true,
          paystackRefundsEnabled: true,
          maxSingleTransferMinor: 0,
          apiTimeoutSeconds: 30,
          webhookReplayWindowSeconds: 300,
        },
      };
    }
  }

  _timeoutMs() {
    const seconds = Number(this._policy()?.transfersAndWebhooks?.apiTimeoutSeconds);
    return Number.isFinite(seconds) && seconds >= 5 && seconds <= 60
      ? Math.round(seconds * 1000)
      : 30000;
  }

  // ────────────────────────────────────────────────────────────────
  // CORE PAYMENT
  // ────────────────────────────────────────────────────────────────

  async initializePayment({ email, amount, reference, metadata, subaccount, callbackUrl, transactionCharge, bearer, channels, splitCode, split, currency = "NGN" }) {
    this._ensureKey();

    const hasSubaccount = Boolean(subaccount);
    const payload = {
      email,
      currency,
      amount: Math.round(amount * 100), // Convert to kobo
      reference,
      callback_url: callbackUrl,
      metadata,
      subaccount: hasSubaccount ? subaccount : undefined,
      transaction_charge:
        hasSubaccount && Number.isInteger(transactionCharge)
          ? transactionCharge
          : undefined,
      bearer: hasSubaccount
        ? bearer || this._policy()?.transfersAndWebhooks?.splitFeeBearer || "subaccount"
        : undefined,
      channels: Array.isArray(channels) && channels.length ? channels : undefined,
      split_code: splitCode || undefined,
      split: split || undefined,
    };

    const response = await axios.post(
      `${this.baseUrl}/transaction/initialize`,
      payload,
      { headers: this._headers(), timeout: this._timeoutMs() }
    );

    if (!response.data.status) {
      throw new Error(response.data.message || "Payment initialization failed.");
    }

    return response.data.data;
  }

  async createTransferRecipient({ accountName, accountNumber, bankCode, currency, type = "nuban" }) {
    this._ensureKey();
    const response = await axios.post(
      `${this.baseUrl}/transferrecipient`,
      { type, name: accountName, account_number: accountNumber, bank_code: bankCode, currency },
      { headers: this._headers(), timeout: this._timeoutMs() }
    );
    if (!response.data.status) throw new Error(response.data.message || "Recipient creation failed");
    return response.data.data;
  }
  async transferToOrganiser({ amount, currency, recipient, reference, reason = "Approved venue booking" }) {
    this._ensureKey();
    const tw = this._policy()?.transfersAndWebhooks || {};
    if (tw.paystackTransfersEnabled === false) {
      throw Object.assign(
        new Error(
          "Outgoing Paystack transfers are currently paused in Paystack Settings. Settle via manual bank transfer with receipt or resume transfers.",
        ),
        { statusCode: 503, code: "PAYSTACK_TRANSFERS_PAUSED" },
      );
    }
    const maxSingleTransferMinor = Number(tw.maxSingleTransferMinor || 0);
    if (maxSingleTransferMinor > 0 && Number(amount) > maxSingleTransferMinor) {
      throw Object.assign(
        new Error(
          `Single Paystack transfer (₦${(Number(amount) / 100).toLocaleString()}) exceeds the configured ceiling (₦${(maxSingleTransferMinor / 100).toLocaleString()}). Settle via manual bank transfer with receipt or raise the ceiling in Paystack Settings.`,
        ),
        { statusCode: 409, code: "PAYSTACK_TRANSFER_CEILING_EXCEEDED" },
      );
    }
    if (typeof reference !== "string" || !/^[a-z0-9_-]{16,50}$/.test(reference)) {
      throw Object.assign(new Error("Invalid Paystack transfer reference format. Must be 16-50 chars using lowercase a-z, 0-9, _ or -."), { statusCode: 400 });
    }
    const response = await axios.post(
      `${this.baseUrl}/transfer`,
      { source: "balance", amount, currency, recipient, reference, reason },
      { headers: this._headers(), timeout: this._timeoutMs() }
    );
    if (!response.data.status) throw new Error(response.data.message || "Payout request failed");
    return response.data.data;
  }
  async verifyTransfer(reference) {
    this._ensureKey();
    const response=await axios.get(`${this.baseUrl}/transfer/verify/${encodeURIComponent(reference)}`,{headers:this._headers(),timeout:30000});
    if(!response.data.status)throw new Error(response.data.message || "Payout verification failed");
    return response.data.data;
  }

  async finalizeTransfer({ transferCode, otp }) {
    this._ensureKey();
    const code = typeof transferCode === "string" ? transferCode.trim() : "";
    const token = typeof otp === "string" ? otp.trim() : "";
    if (!code) {
      throw Object.assign(new Error("transferCode is required."), { statusCode: 400 });
    }
    if (!token) {
      throw Object.assign(new Error("OTP is required to finalize the transfer."), { statusCode: 400 });
    }
    const response = await axios.post(
      `${this.baseUrl}/transfer/finalize_transfer`,
      { transfer_code: code, otp: token },
      { headers: this._headers(), timeout: this._timeoutMs() },
    );
    if (!response.data.status) {
      throw new Error(response.data.message || "Could not finalize transfer with OTP.");
    }
    return response.data.data;
  }

  async resendTransferOtp({ transferCode, reason = "transfer" }) {
    this._ensureKey();
    const code = typeof transferCode === "string" ? transferCode.trim() : "";
    if (!code) {
      throw Object.assign(new Error("transferCode is required."), { statusCode: 400 });
    }
    const response = await axios.post(
      `${this.baseUrl}/transfer/resend_otp`,
      { transfer_code: code, reason },
      { headers: this._headers(), timeout: this._timeoutMs() },
    );
    if (!response.data.status) {
      throw new Error(response.data.message || "Could not resend transfer OTP.");
    }
    return response.data;
  }

  async verifyPayment(reference) {
    this._ensureKey();

    const response = await axios.get(
      `${this.baseUrl}/transaction/verify/${encodeURIComponent(reference)}`,
      { headers: this._headers(), timeout: this._timeoutMs() }
    );

    if (!response.data.status) {
      throw new Error(response.data.message || "Payment verification failed.");
    }

    return response.data.data;
  }

  async verifyRefund(id) {
    this._ensureKey();
    const response = await axios.get(`${this.baseUrl}/refund/${encodeURIComponent(id)}`, { headers: this._headers(), timeout: this._timeoutMs() });
    if (!response.data.status) throw new Error("Refund verification failed");
    return response.data.data;
  }
  async listRefunds(transactionId) {
    this._ensureKey();
    if (!transactionId) throw new Error("Transaction ID required for refund reconciliation");
    const response = await axios.get(`${this.baseUrl}/refund`, { params: { transaction: transactionId, perPage: 100 }, headers: this._headers(), timeout: this._timeoutMs() });
    if (!response.data.status || !Array.isArray(response.data.data)) throw new Error("Refund lookup failed");
    return response.data.data;
  }
  async refundPayment(reference, { amountMinor, currency, customerNote, merchantNote } = {}) {
    this._ensureKey();
    const tw = this._policy()?.transfersAndWebhooks || {};
    if (tw.paystackRefundsEnabled === false) {
      throw Object.assign(
        new Error(
          "Paystack API refunds are currently paused in Paystack Settings.",
        ),
        { statusCode: 503, code: "PAYSTACK_REFUNDS_PAUSED" },
      );
    }

    const payload = { transaction: reference };
    if (amountMinor !== undefined && amountMinor !== null) {
      if (!Number.isInteger(amountMinor) || amountMinor <= 0) {
        throw Object.assign(new Error("Refund amountMinor must be a positive integer."), { statusCode: 400 });
      }
      payload.amount = amountMinor;
    }
    if (currency) payload.currency = currency;
    if (customerNote) payload.customer_note = customerNote;
    if (merchantNote) payload.merchant_note = merchantNote;

    const response = await axios.post(
      `${this.baseUrl}/refund`,
      payload,
      { headers: this._headers(), timeout: this._timeoutMs() }
    );

    if (!response.data.status) {
      throw new Error(response.data.message || "Refund failed.");
    }

    return response.data.data;
  }

  async retryRefundWithCustomerDetails(refundId, { currency = "NGN", accountNumber, bankId } = {}) {
    this._ensureKey();

    const response = await axios.post(
      `${this.baseUrl}/refund/retry_with_customer_details/${encodeURIComponent(refundId)}`,
      {
        refund_account_details: {
          currency,
          account_number: accountNumber,
          bank_id: bankId,
        },
      },
      { headers: this._headers(), timeout: this._timeoutMs() }
    );

    if (!response.data.status) {
      throw new Error(response.data.message || "Refund retry failed.");
    }

    return response.data.data;
  }

  async getBalance() {
    this._ensureKey();

    const response = await axios.get(`${this.baseUrl}/balance`, {
      headers: this._headers(),
      timeout: this._timeoutMs(),
    });

    if (!response.data.status) {
      throw new Error(response.data.message || "Could not fetch Paystack balance.");
    }

    return response.data.data;
  }

  async listSettlements({ perPage = 10, page = 1 } = {}) {
    this._ensureKey();
    const response = await axios.get(`${this.baseUrl}/settlement`, {
      params: { perPage, page },
      headers: this._headers(),
      timeout: this._timeoutMs(),
    });
    if (!response.data.status || !Array.isArray(response.data.data)) {
      throw new Error(response.data.message || "Could not fetch Paystack settlements.");
    }
    return response.data.data;
  }

  async listSettlementTransactions(settlementId, { perPage = 100, page = 1 } = {}) {
    this._ensureKey();
    const response = await axios.get(
      `${this.baseUrl}/settlement/${encodeURIComponent(settlementId)}/transactions`,
      {
        params: { perPage, page },
        headers: this._headers(),
        timeout: this._timeoutMs(),
      },
    );
    if (!response.data.status || !Array.isArray(response.data.data)) {
      throw new Error(response.data.message || "Could not fetch Paystack settlement transactions.");
    }
    return response.data.data;
  }

  async listTransactions({ perPage = 100, page = 1, from, to } = {}) {
    this._ensureKey();
    const params = { perPage, page };
    if (from) params.from = from;
    if (to) params.to = to;
    const response = await axios.get(`${this.baseUrl}/transaction`, {
      params,
      headers: this._headers(),
      timeout: this._timeoutMs(),
    });
    if (!response.data.status || !Array.isArray(response.data.data)) {
      throw new Error(response.data.message || "Could not fetch Paystack transactions.");
    }
    return response.data.data;
  }

  async listAllRefunds({ perPage = 100, page = 1, from, to } = {}) {
    this._ensureKey();
    const params = { perPage, page };
    if (from) params.from = from;
    if (to) params.to = to;
    const response = await axios.get(`${this.baseUrl}/refund`, {
      params,
      headers: this._headers(),
      timeout: this._timeoutMs(),
    });
    if (!response.data.status || !Array.isArray(response.data.data)) {
      throw new Error(response.data.message || "Could not fetch Paystack refunds.");
    }
    return response.data.data;
  }

  // ────────────────────────────────────────────────────────────────
  // SPLIT PAYMENTS / VENDOR ACCOUNTS
  // ────────────────────────────────────────────────────────────────

  async createVendorAccount({ businessName, bankCode, accountNumber, platformFeePercent = 10 }) {
    this._ensureKey();

    const response = await axios.post(
      `${this.baseUrl}/subaccount`,
      {
        business_name: businessName,
        settlement_bank: bankCode,
        account_number: accountNumber,
        percentage_charge: platformFeePercent,
      },
      { headers: this._headers(), timeout: this._timeoutMs() }
    );

    if (!response.data.status) {
      throw new Error(response.data.message || "Vendor account creation failed.");
    }

    return {
      vendorCode: response.data.data.subaccount_code,
      accountName: response.data.data.account_name || businessName,
    };
  }

  async deactivateVendorAccount(vendorCode) {
    this._ensureKey();

    const response = await axios.put(
      `${this.baseUrl}/subaccount/${vendorCode}`,
      { active: false },
      { headers: this._headers(), timeout: this._timeoutMs() }
    );

    if (!response.data.status) {
      throw new Error(response.data.message || "Vendor account deactivation failed.");
    }

    return { status: "deactivated" };
  }

  // ────────────────────────────────────────────────────────────────
  // BANKING
  // ────────────────────────────────────────────────────────────────

  async getBanks(country = "nigeria") {
    this._ensureKey();

    const response = await axios.get(
      `${this.baseUrl}/bank?country=${country}`,
      { headers: this._headers(), timeout: this._timeoutMs() }
    );

    return response.data.data;
  }

  async resolveBankAccount(accountNumber, bankCode) {
    this._ensureKey();

    const response = await axios.get(
      `${this.baseUrl}/bank/resolve?account_number=${accountNumber}&bank_code=${bankCode}`,
      { headers: this._headers(), timeout: this._timeoutMs() }
    );

    return response.data.data;
  }

  // ────────────────────────────────────────────────────────────────
  // WEBHOOK
  // ────────────────────────────────────────────────────────────────

  validateWebhookSignature(rawBody, headers = {}) {
    if (!rawBody) return false;

    const getHeader = (name) => {
      const lower = name.toLowerCase();
      for (const [k, v] of Object.entries(headers)) {
        if (k.toLowerCase() === lower) return v;
      }
      return undefined;
    };

    const paystackSigHeader = getHeader("paystack-signature");
    const legacySigHeader = getHeader("x-paystack-signature");
    const webhookSecret =
      this.webhookSecret ||
      process.env.PAYSTACK_WEBHOOK_SECRET ||
      process.env.PAYMENT_WEBHOOK_SECRET ||
      null;

    if (paystackSigHeader && webhookSecret) {
      const parts = String(paystackSigHeader)
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);
      let timestamp = null;
      const v1Signatures = [];
      for (const part of parts) {
        const eqIdx = part.indexOf("=");
        if (eqIdx === -1) continue;
        const key = part.slice(0, eqIdx).trim();
        const value = part.slice(eqIdx + 1).trim();
        if (key === "t") {
          const parsed = Number(value);
          if (Number.isInteger(parsed)) timestamp = parsed;
        } else if (key === "v1" && value) {
          const colonIdx = value.indexOf(":");
          v1Signatures.push(colonIdx === -1 ? value : value.slice(colonIdx + 1));
        }
      }
      if (timestamp === null || !v1Signatures.length) return false;
      const nowSec = Math.floor(Date.now() / 1000);
      const maxSkew =
        Number(this._policy()?.transfersAndWebhooks?.webhookReplayWindowSeconds) || 300;
      if (Math.abs(nowSec - timestamp) > maxSkew) return false;

      const rawText = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody);
      const expected = crypto
        .createHmac("sha512", webhookSecret)
        .update(`${timestamp}.${rawText}`)
        .digest("hex");
      const expectedBuf = Buffer.from(expected, "utf8");

      return v1Signatures.some((sig) => {
        const sigBuf = Buffer.from(sig, "utf8");
        return sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(expectedBuf, sigBuf);
      });
    }

    if (!legacySigHeader) return false;
    this._ensureKey();

    const hash = crypto
      .createHmac("sha512", this.secretKey)
      .update(rawBody)
      .digest("hex");

    const hashBuf = Buffer.from(hash, "utf8");
    const sigBuf = Buffer.from(String(legacySigHeader), "utf8");

    if (hashBuf.length !== sigBuf.length) return false;

    return crypto.timingSafeEqual(hashBuf, sigBuf);
  }

  parseWebhookEvent(body) {
    const { event, data } = body || {};
    const { reference, status, amount, currency, customer, metadata } = data || {};

    return {
      event,                          // e.g., 'charge.success'
      id: data?.id ?? null,
      reference,                      // Transaction / transfer reference
      transferCode: data?.transfer_code || null,
      transactionReference: data?.transaction_reference || data?.transaction?.reference || reference || null,
      reason: data?.reason || data?.message || null,
      status,                         // 'success', 'failed', etc.
      amount: amount ? amount / 100 : 0, // Convert from kobo to main unit
      currency: currency || "NGN",
      customer: {
        email: customer?.email || "",
        name: customer?.first_name ? `${customer.first_name} ${customer.last_name || ""}`.trim() : "",
      },
      metadata: metadata || {},
      paidAt: data?.paid_at || data?.paidAt || null,
      gateway: "paystack",
      rawEvent: body,
    };
  }
}

module.exports = PaystackAdapter;
