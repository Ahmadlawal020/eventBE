const { isListingMunasabaVerified } = require("./munasabaVerification.service");

const fail = (message, statusCode = 409) =>
  Object.assign(new Error(message), { statusCode });

function resolveBookingSettlementModel(booking) {
  if (booking?.settlementModel) return booking.settlementModel;
  return booking?.checkoutSubaccount ? "SPLIT" : "ESCROW";
}

function hasBankDetails(user) {
  return Boolean(
    user?.bankDetails?.accountNumber && user?.bankDetails?.bankCode,
  );
}

function resolveEventCheckoutSettlement({
  event,
  organiser,
  amountMinor,
  currency = "NGN",
}) {
  const verified = isListingMunasabaVerified(event, "event");
  const verificationTierSnapshot = verified
    ? "MUNASABA_VERIFIED"
    : "STANDARD_KYC";

  if (!amountMinor || amountMinor <= 0) {
    return {
      settlementModel: "NONE",
      verificationTierSnapshot,
      checkoutSubaccount: undefined,
      payoutDestination: undefined,
      bearer: undefined,
    };
  }

  if (verified) {
    if (!organiser?.vendorAccountCode) {
      throw fail(
        "The organiser must connect a Paystack split payout account before accepting verified online payments.",
        409,
      );
    }
    return {
      settlementModel: "SPLIT",
      verificationTierSnapshot,
      checkoutSubaccount: organiser.vendorAccountCode,
      payoutDestination: undefined,
      bearer: "subaccount",
    };
  }

  if (String(currency || "NGN").toUpperCase() !== "NGN") {
    throw fail("Escrow event checkout currently requires NGN pricing.", 409);
  }
  if (!hasBankDetails(organiser)) {
    throw fail(
      "The organiser must connect a payout bank account before accepting online payments.",
      409,
    );
  }

  return {
    settlementModel: "ESCROW",
    verificationTierSnapshot,
    checkoutSubaccount: undefined,
    payoutDestination: organiser.bankDetails,
    bearer: undefined,
  };
}

function resolveVenueCheckoutSettlement({
  venue,
  owner,
  bookingMode = "INSTANT",
  currency = "NGN",
}) {
  const verified = isListingMunasabaVerified(venue, "event-center");
  const verificationTierSnapshot = verified
    ? "MUNASABA_VERIFIED"
    : "STANDARD_KYC";

  // REVIEW bookings never split pre-approval regardless of listing tier.
  if (bookingMode !== "REVIEW" && verified) {
    if (!owner?.vendorAccountCode) {
      throw fail(
        "The organiser must connect a Paystack split payout account before accepting verified instant bookings.",
        409,
      );
    }
    return {
      settlementModel: "SPLIT",
      verificationTierSnapshot,
      checkoutSubaccount: owner.vendorAccountCode,
      payoutDestination: undefined,
      bearer: "subaccount",
    };
  }

  if (String(currency || "NGN").toUpperCase() !== "NGN") {
    throw fail("Escrow venue bookings currently require NGN pricing.", 409);
  }
  if (!hasBankDetails(owner)) {
    throw fail(
      "The organiser must connect an NGN payout bank account before accepting online bookings.",
      409,
    );
  }

  return {
    settlementModel: "ESCROW",
    verificationTierSnapshot,
    checkoutSubaccount: undefined,
    payoutDestination: owner.bankDetails,
    bearer: undefined,
  };
}

module.exports = {
  resolveBookingSettlementModel,
  resolveEventCheckoutSettlement,
  resolveVenueCheckoutSettlement,
};
