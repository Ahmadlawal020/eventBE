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
  const shouldHoldForCheckIn = booking.verificationTierSnapshot === "STANDARD_KYC" && amountMinor > 0;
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
  const existingQuery = Payout.findOne({ booking: booking._id });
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
  return Payout.findOneAndUpdate(
    { booking: bookingId, status: "HOLDING", checkedInAt: null },
    { $set: update },
    { new: true },
  );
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
     if (!booking || !["ACTIVE", "CONFIRMED", "COMPLETED"].includes(booking.status) || booking.paymentStatus !== "COMPLETED" || booking.refund?.state) {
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
    .select("status paymentStatus paymentResolutionRequired refund.state")
    .lean();
  if (
    !booking ||
    !["ACTIVE", "CONFIRMED", "COMPLETED"].includes(booking.status) ||
    booking.paymentStatus !== "COMPLETED" ||
    booking.paymentResolutionRequired ||
    booking.refund?.state
  ) {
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

module.exports={
  confirmReviewBooking,
  processVenuePayout,
  initiateVenuePayoutTransfer,
  finalizeVenuePayoutTransfer,
  resendVenuePayoutTransferOtp,
  ensureInstantEscrowVenuePayout,
  markVenuePayoutCheckedIn,
  promoteEligibleHoldingVenuePayouts,
  computeVenueFallbackReleaseAt,
};
