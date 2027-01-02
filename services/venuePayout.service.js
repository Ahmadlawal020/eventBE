const mongoose=require("mongoose");
const Payout=require("../models/client/venuePayout.schema");
const Booking=require("../models/client/eventCenterBooking.schema");
const User=require("../models/client/user.schema");
const Venue=require("../models/client/eventCenter.schema");
const {getPaymentGateway}=require("./payment");
const {fail}=require("./checkoutSafety.service");
const {generateTicketNumber,generateQRPayload}=require("../utils/qr");

async function readVenueEscrowSettings() {
  try {
    const EventCenterSettings = require("../models/management/eventCenterSettings.schema");
    const settings = await EventCenterSettings.getSingleton();
    const afterCheckIn = settings?.escrow?.releaseAfterCheckInHours;
    const noShowFallback = settings?.escrow?.noShowFallbackHours;
    return {
      releaseAfterCheckInHours: Number.isFinite(Number(afterCheckIn)) ? Math.max(0, Number(afterCheckIn)) : 12,
      noShowFallbackHours: Number.isFinite(Number(noShowFallback)) ? Math.max(0, Number(noShowFallback)) : 24,
    };
  } catch {
    return { releaseAfterCheckInHours: 12, noShowFallbackHours: 24 };
  }
}

function computeVenueFallbackReleaseAt(booking, noShowFallbackHours = 24) {
  try {
    const sessions = require("./bookingAttendance.service").bookingSessions(booking);
    if (!sessions.length) return null;
    const maxEnd = Math.max(...sessions.map(s => new Date(s.endsAt).getTime()).filter(Number.isFinite));
    if (!Number.isFinite(maxEnd)) return null;
    return new Date(maxEnd + Math.max(0, Number(noShowFallbackHours)) * 3600000);
  } catch {
    return null;
  }
}

async function confirmReviewBooking(id,actorId){
 return mongoose.connection.transaction(async session=>{
  const booking=await Booking.findById(id).select("+payoutDestination").session(session);
  if(!booking)throw fail("Booking not found",404);
  const venue=await Venue.findById(booking.eventCenter).session(session);
  const isOwner=String(booking.organiser)===String(actorId);
  const CoOrganiserInvitation=require("../models/client/coOrganiserInvitation.schema");
  const hasCoOrgManageAccess=!isOwner && Boolean(venue && await CoOrganiserInvitation.exists({
    coOrganiser:actorId,
    host:venue.createdBy||booking.organiser,
    status:"ACCEPTED",
    "listings.listingId":venue._id,
    permissions:{$in:["MANAGE_BOOKINGS","ALL_ACCESS"]},
  }).session(session));
  if(!isOwner && !hasCoOrgManageAccess)throw fail("Not authorised to accept this booking",403);
  if(booking.status==="CONFIRMED")return {booking,changed:false};
  if(booking.status!=="PENDING_REVIEW" || booking.paymentStatus!=="COMPLETED" || booking.paymentResolutionRequired)throw fail("Only paid bookings awaiting review can be accepted",409);
  require("./venueReviewPolicy.service").assertReviewOpen(booking);
  const ownBlocks=booking.bookingUnit==="day"?venue?.availability?.unavailableDates:venue?.availability?.unavailableSlots;
  if(!booking.selectedDates.every(d=>(ownBlocks||[]).some(b=>String(b.bookingId)===String(booking._id)&&new Date(b.date).toISOString().slice(0,10)===new Date(d.date).toISOString().slice(0,10))))throw fail("The booking dates are no longer reserved. Contact the guest to resolve this booking.",409);
  const ownerId=booking.organiser;
  const destination=booking.payoutDestination || (await User.findById(ownerId).session(session))?.bankDetails;
  if(!destination?.accountNumber || !destination?.bankCode)throw fail("Add a valid payout bank account before accepting this booking",409);
  if(booking.totalPrice.currency!=="NGN")throw fail("Automatic review-booking payouts currently require NGN",409);
  if(!Number.isFinite(booking.organiserPayoutAmount))throw fail("This legacy booking requires payout reconciliation before approval",409);
  const amountMinor=Math.round(booking.organiserPayoutAmount*100);
  const verificationRevokedOrUnverified =
    venue?.munasabaVerification?.status != null &&
    venue.munasabaVerification.status !== "VERIFIED";
  const shouldHoldForCheckIn =
    (booking.verificationTierSnapshot === "STANDARD_KYC" ||
      verificationRevokedOrUnverified) &&
    amountMinor > 0;
  let holdFields = {};
  if (shouldHoldForCheckIn) {
    const { noShowFallbackHours } = await readVenueEscrowSettings();
    holdFields = {
      status: "HOLDING",
      holdReason: "AWAITING_CHECKIN",
      fallbackReleaseAt: computeVenueFallbackReleaseAt(booking, noShowFallbackHours),
    };
  }
  await Payout.create([{
    booking: booking._id,
    organiser: ownerId,
    reference: `venue-${booking._id}`,
    amountMinor,
    currency: booking.totalPrice.currency,
    destination,
    status: amountMinor === 0 ? "SUCCESS" : "READY",
    ...holdFields,
  }], { session });
  booking.status="CONFIRMED";booking.reviewedAt=new Date();booking.referralQualifiedAt=new Date();
  booking.ticketNumber=generateTicketNumber("MNS");booking.qrPayload=generateQRPayload(booking.ticketNumber,booking.eventCenter,"EVENT_CENTER");
  await booking.save({session});
  await require("./venueBookingEvents.service").recordVenueEvent(booking, "ACCEPTED", actorId, session);
  return {booking,changed:true};
 });
}

async function ensureInstantEscrowVenuePayout(booking, session = null) {
  if (
    !booking ||
    booking.bookingMode === "REVIEW" ||
    booking.settlementModel !== "ESCROW" ||
    !booking.payoutDestination?.accountNumber ||
    !booking.payoutDestination?.bankCode ||
    !Number.isFinite(booking.organiserPayoutAmount)
  ) {
    return null;
  }
  const existingQuery = Payout.findOne({ booking: booking._id, isSupplemental: { $ne: true } });
  const existing = session && existingQuery.session ? await existingQuery.session(session) : await existingQuery;
  if (existing) return existing;

  const amountMinor = Math.round(booking.organiserPayoutAmount * 100);
  const { noShowFallbackHours } = await readVenueEscrowSettings();
  const payload = {
    booking: booking._id,
    organiser: booking.organiser,
    reference: `venue-${booking._id}`,
    amountMinor,
    currency: booking.totalPrice.currency,
    destination: booking.payoutDestination,
    status: amountMinor === 0 ? "SUCCESS" : "HOLDING",
    holdReason: amountMinor === 0 ? null : "AWAITING_CHECKIN",
    fallbackReleaseAt: computeVenueFallbackReleaseAt(booking, noShowFallbackHours),
  };
  const [created] = await Payout.create([payload], session ? { session } : {});
  return created;
}

async function markVenuePayoutCheckedIn(bookingId, checkedInAt = new Date()) {
  const { releaseAfterCheckInHours } = await readVenueEscrowSettings();
  const at = checkedInAt instanceof Date ? checkedInAt : new Date(checkedInAt);
  const releaseEligibleAt = new Date(at.getTime() + releaseAfterCheckInHours * 3600000);
  const update =
    releaseAfterCheckInHours === 0
      ? {
          checkedInAt: at,
          releaseEligibleAt,
          status: "READY",
          holdReason: null,
        }
      : {
          checkedInAt: at,
          releaseEligibleAt,
          holdReason: "POST_CHECKIN_BUFFER",
        };
  const updated = await Payout.findOneAndUpdate(
    { booking: bookingId, status: "HOLDING", checkedInAt: null },
    { $set: update },
    { new: true },
  );
  if (typeof Payout.updateMany === "function" && (mongoose.connection.readyState === 1 || Payout.updateMany?.mock)) {
    await Payout.updateMany(
      { booking: bookingId, status: "HOLDING", checkedInAt: null },
      { $set: update },
    );
  }
  return updated;
}

async function promoteEligibleHoldingVenuePayouts() {
  const now = new Date();
  const candidates = await Payout.find({
    status: "HOLDING",
    $or: [
      { releaseEligibleAt: { $ne: null, $lte: now } },
      { checkedInAt: null, fallbackReleaseAt: { $ne: null, $lte: now } },
    ],
  })
    .select("_id booking")
    .limit(200)
    .lean();

  let promoted = 0;
  for (const row of candidates) {
    const booking = await Booking.findById(row.booking)
      .select("status paymentStatus paymentResolutionRequired refund.state")
      .lean();
    if (
      !booking ||
      !["ACTIVE", "CONFIRMED", "COMPLETED"].includes(booking.status) ||
      booking.paymentStatus !== "COMPLETED" ||
      booking.paymentResolutionRequired ||
      booking.refund?.state
    ) {
      continue;
    }
    const res = await Payout.updateOne(
      { _id: row._id, status: "HOLDING" },
      { $set: { status: "READY", holdReason: null } },
    );
    if (res?.modifiedCount) promoted += 1;
  }
  return { promoted };
}

async function syncHoldingVenuePayouts() {
  const { releaseAfterCheckInHours, noShowFallbackHours } =
    await readVenueEscrowSettings();
  const holding = await Payout.find({ status: "HOLDING" })
    .select("_id booking checkedInAt releaseEligibleAt fallbackReleaseAt")
    .lean();

  let synced = 0;
  for (const row of holding || []) {
    if (row.checkedInAt) {
      const nextRelease = new Date(
        new Date(row.checkedInAt).getTime() +
          releaseAfterCheckInHours * 3600000,
      );
      const prevMs = row.releaseEligibleAt
        ? new Date(row.releaseEligibleAt).getTime()
        : null;
      if (prevMs !== nextRelease.getTime()) {
        await Payout.updateOne(
          { _id: row._id, status: "HOLDING" },
          { $set: { releaseEligibleAt: nextRelease } },
        );
        synced += 1;
      }
    } else if (row.booking) {
      const booking = await Booking.findById(row.booking).lean();
      if (!booking) continue;
      const nextFallback = computeVenueFallbackReleaseAt(
        booking,
        noShowFallbackHours,
      );
      if (!nextFallback) continue;
      const prevMs = row.fallbackReleaseAt
        ? new Date(row.fallbackReleaseAt).getTime()
        : null;
      if (prevMs !== nextFallback.getTime()) {
        await Payout.updateOne(
          { _id: row._id, status: "HOLDING" },
          { $set: { fallbackReleaseAt: nextFallback } },
        );
        synced += 1;
      }
    }
  }

  const { promoted } = await promoteEligibleHoldingVenuePayouts();
  return { synced, promoted };
}

function isVenueBookingEligibleForPayout(booking, payout = null) {
  if (!booking) return false;
  if (
    ["ACTIVE", "CONFIRMED", "COMPLETED"].includes(booking.status) &&
    booking.paymentStatus === "COMPLETED" &&
    !booking.paymentResolutionRequired &&
    !booking.refund?.state
  ) {
    return true;
  }
  if (
    booking.status === "CANCELLED" &&
    ["COMPLETED", "REFUNDED"].includes(booking.paymentStatus) &&
    (!booking.refund?.state || booking.refund.state === "PROCESSED")
  ) {
    const payoutMinor = Number(payout?.amountMinor || 0);
    if (!Number.isFinite(payoutMinor) || payoutMinor <= 0) return false;
    const baseNetMinor = Number.isFinite(Number(booking.organiserPayoutAmount))
      ? Math.round(Number(booking.organiserPayoutAmount) * 100)
      : Number.isFinite(Number(booking.subtotalPrice?.amount))
        ? Math.round(Number(booking.subtotalPrice.amount) * 100)
        : null;
    if (baseNetMinor === null) return false;
    const refundedMinor = Math.max(0, Math.round(Number(booking.refund?.amountMinor || 0)));
    const maxRetainedMinor = Math.max(0, baseNetMinor - refundedMinor);
    return payoutMinor <= maxRetainedMinor;
  }
  return false;
}

async function processVenuePayout(id) {
 const token = require("crypto").randomUUID();
 const payout = await Payout.findOneAndUpdate({ _id:id, status:{$in:["READY","PREPARING","SUBMITTING","PENDING"]}, $or:[{leaseUntil:{$exists:false}},{leaseUntil:null},{leaseUntil:{$lt:new Date()}}] },
   {$set:{leaseUntil:new Date(Date.now()+120000),leaseToken:token}}, {new:true}).select("+destination");
 if (!payout || payout.status === "FROZEN") return;
 const filter = { _id:id, leaseToken:token };
 const gateway = getPaymentGateway();
 const write = async values => (await Payout.updateOne(filter, {$set:values})).modifiedCount;
 try {
   if (["READY", "PREPARING"].includes(payout.status)) {
     const claimed = await Payout.updateOne({...filter, status:{$in:["READY","PREPARING"]},leaseUntil:{$gt:new Date()}}, {$set:{status:"PREPARING"}});
     if (!claimed.matchedCount) return;
     const booking = await Booking.findById(payout.booking).lean();
     if (!isVenueBookingEligibleForPayout(booking, payout)) {
       await write({status:"NEEDS_ATTENTION",lastError:"Booking is not eligible for payout"}); return;
     }
     let recipientCode = payout.recipientCode;
     if (!recipientCode) {
       const recipient = await gateway.createTransferRecipient({...payout.destination,currency:payout.currency});
       recipientCode = recipient.recipient_code;
       if (!await write({recipientCode})) return;
     }
     // Only the current lease owner can cross the external-transfer boundary.
     const submitting = await Payout.updateOne({...filter,status:"PREPARING",leaseUntil:{$gt:new Date()}},{$set:{status:"SUBMITTING"}});
     if (!submitting.modifiedCount) return;
     const transfer = await gateway.transferToOrganiser({amount:payout.amountMinor,currency:payout.currency,recipient:recipientCode,reference:payout.reference});
     await write({providerStatus:transfer.status,status:transfer.status==="success"?"SUCCESS":transfer.status==="otp"?"NEEDS_ATTENTION":["failed","reversed"].includes(transfer.status)?"FAILED":"PENDING",lastError:""});
   } else {
     const current = await gateway.verifyTransfer(payout.reference);
     await write({providerStatus:current.status,status:current.status==="success"?"SUCCESS":["failed","reversed"].includes(current.status)?"FAILED":current.status==="otp"?"NEEDS_ATTENTION":"PENDING",lastError:""});
   }
 } catch (error) {
   await write({lastError:error.response?.data?.message || error.message,...(error.response?.status>=400 && error.response.status<500?{status:"NEEDS_ATTENTION"}:{})});
 } finally { await write({leaseUntil:new Date(Date.now()+60000)}); }
}
async function initiateVenuePayoutTransfer(
  id,
  { actorId = null, notes, gateway = getPaymentGateway() } = {},
) {
  const payout = await Payout.findById(id).select("+destination");
  if (!payout) throw fail("Venue payout not found.", 404);
  if (!["READY", "FAILED", "NEEDS_ATTENTION"].includes(payout.status)) {
    throw fail(
      `Cannot initiate Paystack transfer from ${payout.status} status. Unfreeze or wait until READY first.`,
      409,
    );
  }

  const booking = await Booking.findById(payout.booking)
    .select("status paymentStatus paymentResolutionRequired refund organiserPayoutAmount subtotalPrice")
    .lean();
  if (!isVenueBookingEligibleForPayout(booking, payout)) {
    throw fail("Associated booking is not eligible for payout transfer.", 409);
  }

  let destination = payout.destination;
  if (!destination?.accountNumber || !destination?.bankCode) {
    const owner = await User.findById(payout.organiser).select("bankDetails").lean();
    destination = owner?.bankDetails || null;
  }
  if (!destination?.accountNumber || !destination?.bankCode) {
    throw fail("Organiser has no valid bank account connected for transfer.", 400);
  }

  try {
    let recipientCode = payout.recipientCode;
    if (!recipientCode) {
      const recipient = await gateway.createTransferRecipient({
        accountName: destination.accountName || "Organiser",
        accountNumber: destination.accountNumber,
        bankCode: destination.bankCode,
        currency: payout.currency,
      });
      recipientCode = recipient.recipient_code;
      payout.recipientCode = recipientCode;
    }

    const previousStatus = payout.status;
    const previousReference = payout.reference;
    const transferRef = `vnpay_${String(payout._id).slice(-12).toLowerCase()}_${Date.now().toString(36)}`;

    if (["FAILED", "NEEDS_ATTENTION"].includes(previousStatus)) {
      payout.attemptHistory = payout.attemptHistory || [];
      payout.attemptHistory.push({
        reference: previousReference,
        status: previousStatus,
        providerStatus: payout.providerStatus,
        lastError: payout.lastError,
        recordedAt: new Date(),
        actor: actorId,
      });
    }

    const transfer = await gateway.transferToOrganiser({
      amount: payout.amountMinor,
      currency: payout.currency,
      recipient: recipientCode,
      reference: transferRef,
      reason: "Munasaba venue escrow payout",
    });

    const transferStatus = String(transfer?.status || "").toLowerCase();
    payout.reference = transferRef;
    payout.providerTransferCode = transfer?.transfer_code || payout.providerTransferCode;
    payout.providerStatus = transferStatus || "pending";
    payout.lastError = "";
    if (typeof notes === "string" && notes.trim()) {
      payout.notes = notes.trim().slice(0, 2000);
    }

    if (transferStatus === "success") {
      payout.status = "SUCCESS";
      payout.settledAt = new Date();
      payout.settledBy = actorId;
      payout.settlementReference = transferRef;
    } else if (transferStatus === "otp") {
      payout.status = "PENDING";
      payout.providerStatus = "otp";
    } else if (["failed", "reversed"].includes(transferStatus)) {
      payout.status = "FAILED";
    } else {
      payout.status = "PENDING";
    }

    await payout.save();
    if (payout.status === "SUCCESS") {
      await require("./management/financialLedger.service")
        .recordOrganiserPayoutLedger({ payout, kind: "venue", settlementMethod: "PAYSTACK_TRANSFER", actorId })
        .catch((err) => console.warn("[LEDGER VENUE PAYOUT]", err?.message || err));
    }
    return {
      payout,
      requiresOtp: transferStatus === "otp",
      transferCode: transfer?.transfer_code || null,
    };
  } catch (error) {
    const message = error.response?.data?.message || error.message || "Paystack transfer failed.";
    payout.lastError = message;
    await payout.save();
    const status = error.response?.status;
    throw Object.assign(new Error(message), {
      statusCode: status && status >= 400 && status < 500 ? 400 : 502,
    });
  }
}

async function finalizeVenuePayoutTransfer(
  id,
  { otp, actorId = null, gateway = getPaymentGateway() } = {},
) {
  const cleanOtp = typeof otp === "string" ? otp.trim() : "";
  if (!/^\S{4,10}$/.test(cleanOtp)) {
    throw fail("Enter the valid OTP code sent by Paystack.", 400);
  }
  const payout = await Payout.findById(id).select("+destination");
  if (!payout) throw fail("Venue payout not found.", 404);
  if (!payout.providerTransferCode) {
    throw fail("No Paystack transfer code is awaiting OTP for this payout.", 409);
  }
  if (payout.status !== "PENDING" && payout.providerStatus !== "otp") {
    throw fail("This payout is not awaiting OTP confirmation.", 409);
  }

  try {
    const transfer = await gateway.finalizeTransfer({
      transferCode: payout.providerTransferCode,
      otp: cleanOtp,
    });
    const transferStatus = String(transfer?.status || "").toLowerCase();
    payout.providerStatus = transferStatus || "pending";
    payout.lastError = "";
    if (transferStatus === "success") {
      payout.status = "SUCCESS";
      payout.settledAt = new Date();
      payout.settledBy = actorId;
      payout.settlementReference = payout.reference;
    } else if (["failed", "reversed"].includes(transferStatus)) {
      payout.status = "FAILED";
    } else {
      payout.status = "PENDING";
    }
    await payout.save();
    if (payout.status === "SUCCESS") {
      await require("./management/financialLedger.service")
        .recordOrganiserPayoutLedger({ payout, kind: "venue", settlementMethod: "PAYSTACK_TRANSFER", actorId })
        .catch((err) => console.warn("[LEDGER VENUE PAYOUT]", err?.message || err));
    }
    return { payout };
  } catch (error) {
    const message = error.response?.data?.message || error.message || "Could not finalize transfer.";
    payout.lastError = message;
    await payout.save();
    const status = error.response?.status;
    throw Object.assign(new Error(message), {
      statusCode: status && status >= 400 && status < 500 ? 400 : 502,
    });
  }
}

async function resendVenuePayoutTransferOtp(
  id,
  { gateway = getPaymentGateway() } = {},
) {
  const payout = await Payout.findById(id);
  if (!payout) throw fail("Venue payout not found.", 404);
  if (!payout.providerTransferCode || payout.providerStatus !== "otp") {
    throw fail("This payout is not awaiting a Paystack OTP.", 409);
  }
  try {
    await gateway.resendTransferOtp({
      transferCode: payout.providerTransferCode,
      reason: "transfer",
    });
    return { resent: true };
  } catch (error) {
    const message = error.response?.data?.message || error.message || "Could not resend OTP.";
    const status = error.response?.status;
    throw Object.assign(new Error(message), {
      statusCode: status && status >= 400 && status < 500 ? 400 : 502,
    });
  }
}

async function applyEscrowRescheduleTopUp({ booking, attempt = null, session = null } = {}) {
  const appendNote = (prev, line) => (prev ? `${prev}\n${line}` : line).slice(0, 2000);
  const recordAlert = async (message, signature) => {
    try {
      const crypto = require("crypto");
      const OperationalAlert = require("../models/client/operationalAlert.schema");
      if (mongoose.connection.readyState !== 1 && !OperationalAlert.create?.mock) return;
      const destinationHash = crypto
        .createHash("sha256")
        .update(process.env.EVENT_ALERT_WEBHOOK_URL || "paystack-dispute-internal")
        .digest("hex");
      await OperationalAlert.create({
        destinationHash,
        signature,
        alerts: [message],
        canary: false,
      });
    } catch (err) {
      console.error("[ESCROW RESCHEDULE TOP-UP ALERT]", err?.message || err);
    }
  };

  if (attempt?.settlementModel === "ESCROW") {
    const grossMinor = Math.round(Number(attempt.totalPrice?.amount || 0) * 100);
    const feeMinor = Math.round(
      Number(
        attempt.review?.additionalFeeMinor ??
          Math.round(Number(attempt.platformFeeAmount || 0) * 100),
      ),
    );
    const topUpNetMinor = Math.max(0, grossMinor - feeMinor);
    const { noShowFallbackHours } = await readVenueEscrowSettings();
    const nextFallback = computeVenueFallbackReleaseAt(booking, noShowFallbackHours);

    let existingQuery = Payout.findOne({ booking: booking._id });
    if (existingQuery && typeof existingQuery.select === "function") {
      existingQuery = existingQuery.select("+destination");
    }
    if (existingQuery && typeof existingQuery.sort === "function") {
      existingQuery = existingQuery.sort({ payoutSequence: -1, createdAt: -1 });
    }
    const existing =
      session && existingQuery?.session
        ? await existingQuery.session(session)
        : await existingQuery;

    if (existing) {
      if (["HOLDING", "READY", "FROZEN", "FAILED", "NEEDS_ATTENTION"].includes(existing.status)) {
        existing.amountMinor = Math.max(0, Number(existing.amountMinor || 0)) + topUpNetMinor;
        if (existing.status === "HOLDING" && !existing.checkedInAt && nextFallback) {
          existing.fallbackReleaseAt = nextFallback;
        }
        if (topUpNetMinor > 0) {
          const line = `Reschedule top-up (${attempt.paymentReference}): +${(topUpNetMinor / 100).toFixed(2)} ${existing.currency || "NGN"}`;
          existing.notes = appendNote(existing.notes, line);
        }
        await existing.save(session ? { session } : {});
        return { action: "UPDATED", payout: existing, addedMinor: topUpNetMinor };
      }
      if (
        ["PREPARING", "SUBMITTING", "PENDING", "SUCCESS"].includes(existing.status) &&
        topUpNetMinor > 0
      ) {
        const currency = existing.currency || attempt.totalPrice?.currency || "NGN";
        if (attempt._id && (mongoose.connection.readyState === 1 || Payout.create?.mock)) {
          let existingSupp = null;
          if (mongoose.connection.readyState === 1) {
            const suppQ = Payout.findOne({ rescheduleAttempt: attempt._id });
            existingSupp = session && suppQ?.session ? await suppQ.session(session) : await suppQ;
          }
          if (existingSupp) {
            return { action: "CREATED_SUPPLEMENTAL", payout: existingSupp, basePayout: existing, addedMinor: 0 };
          }
          let destination = attempt.payoutDestination || existing.destination || null;
          if (
            (!destination?.accountNumber || !destination?.bankCode) &&
            (mongoose.connection.readyState === 1 || User.findById?.mock)
          ) {
            const ownerQ = User.findById(booking.organiser).select("bankDetails");
            const owner = session && ownerQ?.session ? await ownerQ.session(session) : await ownerQ;
            destination = owner?.bankDetails || null;
          }
          if (destination?.accountNumber && destination?.bankCode) {
            const nextSeq = Math.max(1, Number(existing.payoutSequence || 0) + 1);
            const alreadyCheckedIn = existing.status === "SUCCESS" && Boolean(existing.checkedInAt);
            const suppPayload = {
              booking: booking._id,
              organiser: booking.organiser,
              payoutSequence: nextSeq,
              isSupplemental: true,
              rescheduleAttempt: attempt._id,
              reference: `venue-${booking._id}-rs-${String(attempt._id).slice(-8)}`,
              amountMinor: topUpNetMinor,
              currency,
              destination,
              status: alreadyCheckedIn ? "READY" : "HOLDING",
              holdReason: alreadyCheckedIn ? null : "AWAITING_CHECKIN",
              checkedInAt: alreadyCheckedIn ? existing.checkedInAt : null,
              fallbackReleaseAt: alreadyCheckedIn ? null : nextFallback,
              notes: `Supplemental payout for post-settlement escrow reschedule top-up (${attempt.paymentReference})`,
            };
            const [createdSupp] = await Payout.create(
              [suppPayload],
              session ? { session } : {},
            );
            const line = `Post-settlement escrow reschedule top-up (${attempt.paymentReference}): supplemental payout ${suppPayload.reference} created (+${(topUpNetMinor / 100).toFixed(2)} ${currency}).`;
            existing.notes = appendNote(existing.notes, line);
            await existing.save(session ? { session } : {});
            return {
              action: "CREATED_SUPPLEMENTAL",
              payout: createdSupp,
              basePayout: existing,
              addedMinor: topUpNetMinor,
            };
          }
        }
        const line = `Post-settlement escrow reschedule top-up (${attempt.paymentReference}): +${(topUpNetMinor / 100).toFixed(2)} ${currency} requires manual treasury reconciliation.`;
        existing.notes = appendNote(existing.notes, line);
        await existing.save(session ? { session } : {});
        await recordAlert(
          `Post-settlement escrow reschedule top-up requires reconciliation: booking=${booking._id}, ref=${attempt.paymentReference}, payoutStatus=${existing.status}, amount=${currency} ${(topUpNetMinor / 100).toFixed(2)}`,
          `escrow-reschedule-post-settlement:${attempt.paymentReference}`,
        );
        return { action: "ALERTED_POST_SETTLEMENT", payout: existing, addedMinor: topUpNetMinor };
      }
      return { action: "NOOP", payout: existing, addedMinor: 0 };
    }

    if (topUpNetMinor > 0) {
      let destination = attempt.payoutDestination;
      if (!destination?.accountNumber || !destination?.bankCode) {
        const ownerQuery = User.findById(booking.organiser).select("bankDetails");
        const owner =
          session && ownerQuery.session ? await ownerQuery.session(session) : await ownerQuery;
        destination = owner?.bankDetails || null;
      }
      const currency = attempt.totalPrice?.currency || booking.totalPrice?.currency || "NGN";
      if (destination?.accountNumber && destination?.bankCode) {
        const [created] = await Payout.create(
          [
            {
              booking: booking._id,
              organiser: booking.organiser,
              reference: `venue-${booking._id}`,
              amountMinor: topUpNetMinor,
              currency,
              destination,
              status: "HOLDING",
              holdReason: "AWAITING_CHECKIN",
              fallbackReleaseAt: nextFallback,
              notes: `Created from escrow reschedule top-up (${attempt.paymentReference})`,
            },
          ],
          session ? { session } : {},
        );
        return { action: "CREATED", payout: created, addedMinor: topUpNetMinor };
      }
      await recordAlert(
        `Missing payout destination for escrow reschedule top-up: booking=${booking._id}, ref=${attempt.paymentReference}, amount=${currency} ${(topUpNetMinor / 100).toFixed(2)}`,
        `escrow-reschedule-missing-dest:${attempt.paymentReference}`,
      );
      return { action: "MISSING_DESTINATION", payout: null, addedMinor: topUpNetMinor };
    }
    return { action: "NOOP", payout: null, addedMinor: 0 };
  }

  if (
    !attempt &&
    booking?.settlementModel === "ESCROW" &&
    (mongoose.connection.readyState === 1 || Boolean(Payout.findOne?.mock))
  ) {
    const { noShowFallbackHours } = await readVenueEscrowSettings();
    const nextFallback = computeVenueFallbackReleaseAt(booking, noShowFallbackHours);
    if (!nextFallback) return { action: "NOOP", payout: null, addedMinor: 0 };
    const existingQuery = Payout.findOne({ booking: booking._id });
    const existing =
      session && existingQuery.session
        ? await existingQuery.session(session)
        : await existingQuery;
    if (existing && existing.status === "HOLDING" && !existing.checkedInAt) {
      existing.fallbackReleaseAt = nextFallback;
      await existing.save(session ? { session } : {});
      return { action: "FALLBACK_UPDATED", payout: existing, addedMinor: 0 };
    }
  }

  return { action: "NOOP", payout: null, addedMinor: 0 };
}

module.exports={
  confirmReviewBooking,
  processVenuePayout,
  initiateVenuePayoutTransfer,
  finalizeVenuePayoutTransfer,
  resendVenuePayoutTransferOtp,
  ensureInstantEscrowVenuePayout,
  isVenueBookingEligibleForPayout,
  applyEscrowRescheduleTopUp,
  markVenuePayoutCheckedIn,
  promoteEligibleHoldingVenuePayouts,
  syncHoldingVenuePayouts,
  computeVenueFallbackReleaseAt,
};
