// Does not load .env, connect to MongoDB, or call a payment provider.
process.env.QR_SIGNING_SECRET="payment-unit-test-only";
process.env.PAYSTACK_SUPPORTED_CURRENCIES="NGN";
const {test,mock,afterEach,beforeEach}=require("node:test");
const assert=require("node:assert/strict");
const mongoose=require("mongoose");
const axios=require("axios");
const Event=require("../models/client/event.schema");
const EventBooking=require("../models/client/eventBooking.schema");
const Booking=require("../models/client/eventCenterBooking.schema");
const Venue=require("../models/client/eventCenter.schema");
const Ticket=require("../models/client/eventTicketType.schema");
const UserTicket=require("../models/client/userEventTicket.schema");
const Payout=require("../models/client/venuePayout.schema");
const User=require("../models/client/user.schema");
const Settings=require("../models/management/eventCenterSettings.schema");
const Fees=require("../models/management/platformFees.schema");
const Adapter=require("../services/payment/adapters/paystack.adapter");
const safety=require("../services/checkoutSafety.service");
const {confirmReviewBooking,processVenuePayout}=require("../services/venuePayout.service");
const {calculateEventCenterPricing,calculateTicketPricing,calculateBuyerGatewayFeeMinor,paystackNgnFeeMinor,roundUpToWholeUnitMinor}=require("../services/ticketFees.service");
const id="507f1f77bcf86cd799439011";
const future=new Date(Date.now()+86400000*2).toISOString().slice(0,10);
const query=value=>({select(){return this},sort(){return this},lean:async()=>value,session:async()=>value,then(resolve,reject){return Promise.resolve(value).then(resolve,reject)}});
const transaction=()=>mock.method(mongoose.connection,"transaction",fn=>fn({testSession:true}));
const response=()=>({code:200,status(code){this.code=code;return this},json(body){this.body=body;return this},send(body){this.body=body;return this}});
const booking=(extra={})=>({_id:id,buyer:"buyer",organiser:"owner",eventCenter:id,status:"ACTIVE",paymentStatus:"PENDING",paymentReference:"saved-ref",totalAmount:1150000,currency:"NGN",totalPrice:{amount:11500,currency:"NGN"},organiserPayoutAmount:10000,bookingUnit:"day",bookingMode:"REVIEW",selectedDates:[{date:future}],save:async function(){return this},...extra});
const payment={status:"success",reference:"saved-ref",amount:1150000,currency:"NGN"};
beforeEach(()=>{ mock.method(Event,"findOneAndUpdate",()=>query({_id:id,status:"LISTED"})); mock.method(require("../services/venueBookingEvents.service"),"recordVenueEvent",async()=>{}); });
afterEach(()=>mock.restoreAll());

test("generic initialization rejects client-supplied payment metadata",async()=>{
 const {initializePayment}=require("../controllers/client/payment.controller");mock.method(Adapter.prototype,"initializePayment",()=>assert.fail("must not initialize"));const res=response();await initializePayment({body:{amount:1,metadata:{type:"EVENT_TICKET"}}},res);assert.equal(res.code,410);
});
test("hourly quote ignores submitted amount and duration",()=>{
 const venue={basePrice:{amount:1000,unit:"hour",currency:"NGN"},availability:{}};
 const quote=safety.venueQuote(venue,{bookingUnit:"hour",duration:99,totalPrice:{amount:1,currency:"NGN"},selectedDates:[{date:future,startTime:"10:00",endTime:"13:00"}]});
 assert.equal(quote.subtotalAmount,3000);assert.equal(quote.duration,3);
 assert.throws(()=>safety.venueQuote(venue,{bookingUnit:"hour",selectedDates:[{date:future,startTime:"13:00",endTime:"12:00"}]}),/end after/);
});
test("date duplicates, wrong unit and unsupported currencies are rejected",()=>{
 const venue={basePrice:{amount:1000,unit:"day",currency:"NGN"}};
 assert.throws(()=>safety.venueQuote(venue,{bookingUnit:"day",selectedDates:[{date:future},{date:future}]}),/Duplicate/);
 assert.throws(()=>safety.venueQuote(venue,{bookingUnit:"hour",selectedDates:[]}),/unit/);
 assert.throws(()=>safety.currencyForCheckout("USD"),/not enabled/);
});
test("custom date price applies to each requested hour through midnight",()=>{
 const result=safety.venueQuote({basePrice:{unit:"hour",amount:1000,currency:"NGN"},availability:{customPrices:[{date:future,amount:1500}]}},{bookingUnit:"hour",selectedDates:[{date:future,startTime:"22:00",endTime:"00:00"}]});assert.equal(result.subtotalAmount,3000);assert.equal(result.selectedDates[0].endTime,"24:00");
});
for(const [name,changes,buyer] of [["underpayment",{amount:1}], ["wrong currency",{currency:"USD"}], ["wrong reference",{reference:"forged"}], ["pending payment",{status:"pending"}], ["another buyer",{},"intruder"]])test(name+" cannot complete a booking",()=>assert.throws(()=>safety.validatePayment(booking(),{...payment,...changes},"EVENT_TICKET",buyer)));
test("unknown payment cannot create a booking from metadata",async()=>{
 transaction();mock.method(EventBooking,"findOne",()=>query(null));mock.method(Booking,"findOne",()=>query(null));await assert.rejects(safety.completePayment("saved-ref",payment),{statusCode:404});
});
test("paid replay does not duplicate event tickets",async()=>{
 transaction();const saved=booking({paymentStatus:"COMPLETED"});mock.method(EventBooking,"findOne",()=>query(saved));mock.method(UserTicket,"find",()=>query([{_id:"existing"}]));mock.method(UserTicket,"insertMany",()=>assert.fail("duplicate tickets"));assert.equal((await safety.completePayment("saved-ref",payment)).changed,false);
});
for(const type of ["EVENT_TICKET","EVENT_CENTER"])for(const paymentStatus of ["REFUNDED","FAILED_REFUND"])test(type+" replay cannot revive "+paymentStatus,async()=>{
 transaction();const saved=booking({status:"CANCELLED",paymentStatus,save:async()=>assert.fail("must not save")});mock.method(EventBooking,"findOne",()=>query(type==="EVENT_TICKET"?saved:null));mock.method(Booking,"findOne",()=>query(type==="EVENT_CENTER"?saved:null));await assert.rejects(safety.completePayment("saved-ref",payment),{statusCode:409});assert.equal(saved.paymentStatus,paymentStatus);
});
test("a late payment is recorded without reviving an expired booking",async()=>{
 transaction();const saved=booking({status:"CANCELLED",paymentStatus:"FAILED"});mock.method(EventBooking,"findOne",()=>query(saved));const result=await safety.completePayment("saved-ref",payment);assert.equal(result.conflict,true);assert.equal(saved.status,"CANCELLED");assert.equal(saved.paymentStatus,"COMPLETED");assert.equal(saved.paymentResolutionRequired,true);
});
test("venue conflict records payment without issuing a ticket",async()=>{
 transaction();const saved=booking();mock.method(Booking,"findOne",()=>query(saved));mock.method(Venue,"findById",()=>query({status:"LISTED",availability:{unavailableSlots:[{date:future,startTime:"12:00",endTime:"14:00",bookingId:"other"}]}}));mock.method(Venue,"updateOne",async(_filter,update)=>{assert.ok(update.$pull);assert.equal(update.$push,undefined);return {modifiedCount:1}});const result=await safety.completePayment("saved-ref",payment,{kind:"EVENT_CENTER"});assert.equal(result.conflict,true);assert.equal(saved.ticketNumber,undefined);assert.equal(saved.paymentResolutionRequired,true);
});
test("review checkout reserves dates but creates no payout or ticket before approval",async()=>{
 transaction();const saved=booking();mock.method(Booking,"findOne",()=>query(saved));mock.method(Venue,"findById",()=>query({_id:id,status:"LISTED",availability:{}}));const reserve=mock.method(Venue,"updateOne",async()=>({modifiedCount:1}));mock.method(Payout,"create",()=>assert.fail("must hold funds"));await safety.completePayment("saved-ref",payment,{kind:"EVENT_CENTER"});assert.equal(saved.status,"PENDING_REVIEW");assert.equal(saved.ticketNumber,undefined);assert.equal(reserve.mock.callCount(),2);assert.ok(reserve.mock.calls[0].arguments[1].$pull);assert.ok(reserve.mock.calls[1].arguments[1].$push);
});
test("expiry releases event inventory once",async()=>{
 transaction();const saved=booking({inventoryReserved:true,items:[{ticketId:id,quantity:2}]});mock.method(EventBooking,"findOne",()=>query(saved.paymentStatus==="PENDING"?saved:null));const release=mock.method(Ticket,"updateOne",async()=>({modifiedCount:1}));assert.equal(await safety.expireEventReservation(id),true);assert.equal(await safety.expireEventReservation(id),false);assert.equal(release.mock.callCount(),1);assert.equal(saved.inventoryReserved,false);
});
test("free tickets are generated inside the reservation transaction",async()=>{
 transaction();const notices=mock.method(require("../services/eventPurchaseNotices.service"),"queueEventPurchase",async(_booking,session)=>assert.equal(session.testSession,true));mock.method(Ticket,"findOneAndUpdate",async()=>({_id:id}));mock.method(EventBooking.prototype,"save",async function(){return this});const ticketController=require("../controllers/client/userEventTicket.controller");const create=mock.method(ticketController,"createTicketsForBooking",async(saved,session)=>{assert.equal(session.testSession,true);return []});const saved=await safety.reserveEventBooking({eventId:id,buyer:id,items:[],paymentStatus:"COMPLETED",paymentMethod:"FREE",totalAmount:0});assert.equal(create.mock.callCount(),1);assert.equal(notices.mock.callCount(),1);assert.equal(saved.reservationExpiresAt,undefined);
});
function reviewFixture(extra={}){
 transaction();const saved=booking({status:"PENDING_REVIEW",paymentStatus:"COMPLETED",reviewDeadline:new Date(Date.now()+3600000),payoutDestination:{accountName:"Host",accountNumber:"0000000000",bankCode:"000"},...extra});mock.method(Booking,"findById",()=>query(saved));mock.method(Venue,"findById",()=>query({availability:{unavailableDates:[{date:future,bookingId:id}]}}));return saved;
}
test("approval queues one net payout and repeated acceptance is harmless",async()=>{
 const saved=reviewFixture();const create=mock.method(Payout,"create",async()=>[]);assert.equal((await confirmReviewBooking(id,"owner")).changed,true);assert.equal(saved.status,"CONFIRMED");assert.ok(saved.ticketNumber);assert.equal(create.mock.calls[0].arguments[0][0].amountMinor,1000000);assert.equal((await confirmReviewBooking(id,"owner")).changed,false);assert.equal(create.mock.callCount(),1);
});
for(const [name,extra,owner] of [["another organiser",{},"intruder"],["unpaid booking",{paymentStatus:"PENDING"},"owner"],["expired review",{reviewDeadline:new Date(0)},"owner"]])test(name+" cannot queue payout",async()=>{reviewFixture(extra);mock.method(Payout,"create",()=>assert.fail("must not pay"));await assert.rejects(confirmReviewBooking(id,owner));});
test("uncertain transfer is reconciled using the same reference, never submitted twice",async()=>{
 const saved={_id:id,status:"READY",recipientCode:"RCP_test",reference:"venue-"+id,amountMinor:1000000,currency:"NGN",save:async()=>{}};mock.method(Payout,"findOneAndUpdate",()=>query(saved));mock.method(Payout,"updateOne",async(_filter,update)=>{Object.assign(saved,update.$set);return {matchedCount:1,modifiedCount:1}});mock.method(Booking,"findById",()=>query({status:"CONFIRMED",paymentStatus:"COMPLETED"}));const transfer=mock.method(Adapter.prototype,"transferToOrganiser",async()=>{throw Error("timeout")});const verify=mock.method(Adapter.prototype,"verifyTransfer",async ref=>{assert.equal(ref,saved.reference);return {status:"success"}});await processVenuePayout(id);assert.equal(saved.status,"SUBMITTING");await processVenuePayout(id);assert.equal(saved.status,"SUCCESS");assert.equal(transfer.mock.callCount(),1);assert.equal(verify.mock.callCount(),1);
});
test("transfer rejection requires attention instead of repeated submission",async()=>{
 const saved={status:"READY",recipientCode:"RCP_test",save:async()=>{}};mock.method(Payout,"findOneAndUpdate",()=>query(saved));mock.method(Payout,"updateOne",async(_filter,update)=>{Object.assign(saved,update.$set);return {matchedCount:1,modifiedCount:1}});mock.method(Booking,"findById",()=>query({status:"CONFIRMED",paymentStatus:"COMPLETED"}));mock.method(Adapter.prototype,"transferToOrganiser",async()=>{throw Object.assign(Error("rejected"),{response:{status:400,data:{message:"Insufficient balance"}}})});await processVenuePayout(id);assert.equal(saved.status,"NEEDS_ATTENTION");assert.equal(saved.lastError,"Insufficient balance");
});
for(const mode of ["ORGANISER_CHOICE","PASS_TO_BUYER","ABSORB_BY_ORGANISER"])for(const preference of ["addon","deduct"])test(mode+" respects fee collection policy with "+preference,()=>{
 const result=calculateEventCenterPricing({subtotalAmount:10000,fees:{eventCenterCommission:15},feeMode:preference,feeCollectionMode:mode});const guestPays=mode==="PASS_TO_BUYER"||(mode==="ORGANISER_CHOICE"&&preference==="addon");const expectedBase=guestPays?11500:10000;const expectedGateway=Math.round(calculateBuyerGatewayFeeMinor(expectedBase*100,"NGN"))/100;assert.equal(result.baseTotalAmount,expectedBase);assert.equal(result.gatewayFeeAmount,expectedGateway);assert.equal(result.totalAmount,expectedBase+expectedGateway);assert.equal(result.organiserPayoutAmount,guestPays?10000:8500);assert.equal(result.platformFeeAmount,1500);
});
for(const mode of ["PASS_TO_BUYER","ABSORB_BY_ORGANISER"])test("venue checkout persists "+mode+" before contacting provider",async()=>{
 const {createTicket}=require("../controllers/client/eventCenterTicket.controller");mock.method(Settings,"getSingleton",async()=>new Settings({pricing:{feeCollectionMode:mode}}));mock.method(Fees,"findOneAndUpdate",async()=>({eventCenterCommission:15}));mock.method(User,"findById",who=>query(who==="buyer"?{firstName:"Guest",surname:"Test",email:"guest@example.com"}:{vendorAccountCode:"SUB_TEST",bankDetails:{accountName:"Host",accountNumber:"0123456789",bankCode:"057"}}));mock.method(Venue,"findById",()=>query({_id:id,createdBy:"owner",status:"LISTED",bookingSettings:"INSTANT",basePrice:{unit:"day",amount:10000,currency:"NGN",feeMode:mode==="PASS_TO_BUYER"?"deduct":"addon"},availability:{}}));mock.method(Booking,"findOne",()=>query(null));let saved;mock.method(require("../services/venueCheckout.service"),"reserveVenueCheckout",async(_venue,_version,data)=>{saved={...data,_id:id};return saved});mock.method(require("../services/venueCheckoutAttempt.service"),"resumeVenueCheckout",async(_id,gateway)=>{const payment=await gateway.initializePayment({amount:saved.totalPrice.amount,currency:saved.totalPrice.currency,reference:saved.paymentReference});return {success:true,data:payment}});mock.method(Adapter.prototype,"initializePayment",async args=>{assert.ok(saved);assert.equal(saved.settlementModel,"ESCROW");assert.equal(saved.checkoutSubaccount,undefined);const expectedBase=mode==="PASS_TO_BUYER"?11500:10000;const expectedGateway=calculateBuyerGatewayFeeMinor(expectedBase*100,"NGN")/100;assert.equal(saved.buyerGatewayFeeAmount,expectedGateway);assert.equal(args.amount,expectedBase+expectedGateway);assert.equal(args.currency,"NGN");assert.equal(args.reference,saved.paymentReference);return {access_code:"secure-code",authorization_url:"https://checkout.paystack.com/test"}});const res=response();await createTicket({user:{id:"buyer"},body:{eventCenterId:id,bookingUnit:"day",selectedDates:[{date:future}],totalPrice:{amount:1,currency:"NGN"}}},res);assert.equal(res.code,201);assert.equal(res.body.data.access_code,"secure-code");
});
test("calculateBuyerGatewayFeeMinor covers all Paystack NGN regimes, free orders, and non-NGN",()=>{
 assert.equal(calculateBuyerGatewayFeeMinor(0,"NGN"),0);
 assert.equal(calculateBuyerGatewayFeeMinor(115000,"USD"),0);
 for(const net of [11500,115000,246200,248000,1150000,23000000]){
  const fee=calculateBuyerGatewayFeeMinor(net,"NGN");
  const gross=net+fee;
  assert.equal(gross%100,0,`gross must be whole Naira for net=${net}`);
  assert.ok(gross-paystackNgnFeeMinor(gross)>=net,`gross-fee must cover net=${net}`);
  assert.ok((gross-100)-paystackNgnFeeMinor(gross-100)<net,`fee must be minimal whole Naira for net=${net}`);
 }
 assert.equal(calculateBuyerGatewayFeeMinor(23000000,"NGN"),200000);
 assert.equal(paystackNgnFeeMinor(11675),176);
 assert.equal(calculateBuyerGatewayFeeMinor(11500,"NGN"),200);
});
test("checkout pricing always rounds up to the nearest whole currency unit even for small decimals (.01, .10, .20, .30)",()=>{
 // Event ticket: ₦200 + 15% = ₦230 base, raw Paystack ₦233.51 -> ₦234
 const ev1=calculateTicketPricing({
  items:[{ticketId:"t1",name:"Standard",quantity:1,pricePerUnit:20000,subtotalAmount:20000,commissionType:"ADD_ON"}],
  fees:{eventCommission:15,ticketFeesEnabled:true,ticketFeeMode:"ORGANISER_CHOICE",ticketFixedFeeCents:0,ticketFeeCapCents:null},
  currency:{code:"NGN",symbol:"₦"},
  passGatewayFeeToBuyer:true,
 });
 assert.equal(ev1.totalAmount,23400);
 assert.equal(ev1.gatewayFeeAmount,400);
 assert.equal(ev1.subtotalAmount+ev1.buyerFeeAmount+ev1.gatewayFeeAmount,ev1.totalAmount);

 // Event ticket: ₦1,000 ABSORB_BY_ORGANISER -> raw Paystack ₦1,015.23 (.23) -> ₦1,016
 const ev2=calculateTicketPricing({
  items:[{ticketId:"t2",name:"VIP",quantity:1,pricePerUnit:100000,subtotalAmount:100000,commissionType:"DEDUCT_FROM_PRICE"}],
  fees:{eventCommission:15,ticketFeesEnabled:true,ticketFeeMode:"ABSORB_BY_ORGANISER",ticketFixedFeeCents:0,ticketFeeCapCents:null},
  currency:{code:"NGN",symbol:"₦"},
  passGatewayFeeToBuyer:true,
 });
 assert.equal(ev2.totalAmount,101600);
 assert.equal(ev2.subtotalAmount+ev2.buyerFeeAmount+ev2.gatewayFeeAmount,ev2.totalAmount);

 // Event ticket: ₦200 ABSORB_BY_ORGANISER -> raw Paystack ₦203.05 (.05) -> ₦204
 const ev3=calculateTicketPricing({
  items:[{ticketId:"t3",name:"Basic",quantity:1,pricePerUnit:20000,subtotalAmount:20000,commissionType:"DEDUCT_FROM_PRICE"}],
  fees:{eventCommission:15,ticketFeesEnabled:true,ticketFeeMode:"ABSORB_BY_ORGANISER",ticketFixedFeeCents:0,ticketFeeCapCents:null},
  currency:{code:"NGN",symbol:"₦"},
  passGatewayFeeToBuyer:true,
 });
 assert.equal(ev3.totalAmount,20400);
 assert.equal(ev3.subtotalAmount+ev3.buyerFeeAmount+ev3.gatewayFeeAmount,ev3.totalAmount);

 // Event ticket: ₦333 PASS_TO_BUYER (15% raw ₦49.95 -> ₦50)
 const ev4With=calculateTicketPricing({
  items:[{ticketId:"t4",name:"Pass",quantity:1,pricePerUnit:33300,subtotalAmount:33300,commissionType:"ADD_ON"}],
  fees:{eventCommission:15,ticketFeesEnabled:true,ticketFeeMode:"PASS_TO_BUYER",ticketFixedFeeCents:0,ticketFeeCapCents:null},
  currency:{code:"NGN",symbol:"₦"},
  passGatewayFeeToBuyer:true,
 });
 assert.equal(ev4With.buyerFeeAmount,5000);
 assert.equal(ev4With.gatewayFeeAmount,600);
 assert.equal(ev4With.totalAmount,38900);
 assert.equal(ev4With.platformFeeAmount,ev4With.buyerFeeAmount+ev4With.organiserFeeAmount);

 const ev4NoGw=calculateTicketPricing({
  items:[{ticketId:"t4",name:"Pass",quantity:1,pricePerUnit:33300,subtotalAmount:33300,commissionType:"ADD_ON"}],
  fees:{eventCommission:15,ticketFeesEnabled:true,ticketFeeMode:"PASS_TO_BUYER",ticketFixedFeeCents:0,ticketFeeCapCents:null},
  currency:{code:"NGN",symbol:"₦"},
  passGatewayFeeToBuyer:false,
 });
 assert.equal(ev4NoGw.buyerFeeAmount,5000);
 assert.equal(ev4NoGw.gatewayFeeAmount,0);
 assert.equal(ev4NoGw.totalAmount,38300);

 // Event Center: ₦100 PASS_TO_BUYER (15% = ₦115 base, raw Paystack ₦116.76 -> ₦117)
 const vc1=calculateEventCenterPricing({
  subtotalAmount:100,fees:{eventCenterCommission:15},feeCollectionMode:"PASS_TO_BUYER",passGatewayFeeToBuyer:true,
 });
 assert.equal(vc1.totalAmount,117);
 assert.equal(vc1.gatewayFeeAmount,2);
 assert.equal(Math.round((vc1.subtotalAmount+vc1.buyerFeeAmount+vc1.gatewayFeeAmount)*100),Math.round(vc1.totalAmount*100));

 // Event Center: ₦333 PASS_TO_BUYER (15% raw ₦49.95 -> ₦50, no gateway)
 const vc2=calculateEventCenterPricing({
  subtotalAmount:333,fees:{eventCenterCommission:15},feeCollectionMode:"PASS_TO_BUYER",passGatewayFeeToBuyer:false,
 });
 assert.equal(vc2.buyerFeeAmount,50);
 assert.equal(vc2.totalAmount,383);
 assert.equal(vc2.platformFeeAmount,vc2.buyerFeeAmount+vc2.organiserFeeAmount);

 // Exact whole unit & free orders stay exact
 const vcWhole=calculateEventCenterPricing({
  subtotalAmount:100,fees:{eventCenterCommission:15},feeCollectionMode:"ABSORB_BY_ORGANISER",passGatewayFeeToBuyer:false,
 });
 assert.equal(vcWhole.totalAmount,100);
 const evFree=calculateTicketPricing({
  items:[{ticketId:"tf",name:"Free",quantity:1,pricePerUnit:0,subtotalAmount:0,commissionType:"ADD_ON"}],
  fees:{eventCommission:15,ticketFeesEnabled:true,ticketFeeMode:"PASS_TO_BUYER",ticketFixedFeeCents:0,ticketFeeCapCents:null},
  currency:{code:"NGN",symbol:"₦"},
  passGatewayFeeToBuyer:true,
 });
 assert.equal(evFree.totalAmount,0);

 // Any non-zero or fractional kobo (e.g. 3 kobo, ₦100.03, 10000.3 kobo) rounds UP to nearest 100 kobo
 assert.equal(roundUpToWholeUnitMinor(3),100);
 assert.equal(roundUpToWholeUnitMinor(10003),10100);
 assert.equal(roundUpToWholeUnitMinor(10000.3),10100);
 assert.equal(roundUpToWholeUnitMinor(10000),10000);
 assert.equal(roundUpToWholeUnitMinor(0),0);

 const vc3Kobo=calculateEventCenterPricing({
  subtotalAmount:100.03,fees:{eventCenterCommission:15},feeCollectionMode:"ABSORB_BY_ORGANISER",passGatewayFeeToBuyer:false,
 });
 assert.equal(Math.round(vc3Kobo.totalAmount*100)%100,0);
 assert.equal(vc3Kobo.totalAmount,101);

 const ev3Kobo=calculateTicketPricing({
  items:[{ticketId:"t3k",name:"Kobo",quantity:1,pricePerUnit:10003,subtotalAmount:10003,commissionType:"DEDUCT_FROM_PRICE"}],
  fees:{eventCommission:15,ticketFeesEnabled:true,ticketFeeMode:"ABSORB_BY_ORGANISER",ticketFixedFeeCents:0,ticketFeeCapCents:null},
  currency:{code:"NGN",symbol:"₦"},
  passGatewayFeeToBuyer:false,
 });
 assert.equal(ev3Kobo.totalAmount%100,0);
 assert.equal(ev3Kobo.totalAmount,10100);
});
test("completePayment persists Paystack channel onto booking.paymentChannel",async()=>{
 transaction();
 const saved=booking({eventId:id,paymentStatus:"PENDING",status:"ACTIVE",paymentChannel:null});
 mock.method(EventBooking,"findOne",()=>query(saved));
 mock.method(UserTicket,"find",()=>query([{_id:"existing"}]));
 mock.method(require("../services/eventPurchaseNotices.service"),"queueEventPurchase",async()=>{});
 await safety.completePayment("saved-ref",{...payment,channel:"bank_transfer",fees:176},{buyerId:"buyer",kind:"EVENT_TICKET"});
 assert.equal(saved.paymentChannel,"bank_transfer");
 assert.equal(saved.gatewayFeeMinor,176);
});
test("resolvePaymentMethodDisplay accurately labels Paystack channels, manual sales, free, and legacy online orders",()=>{
 const {resolvePaymentMethodDisplay}=require("../services/management/paymentLedger.service");
 assert.equal(resolvePaymentMethodDisplay({paymentType:"event",saleChannel:"ONLINE",paymentMethod:"CARD",paymentChannel:"bank_transfer",ledgerAmount:116.75}),"Bank Transfer (Paystack)");
 assert.equal(resolvePaymentMethodDisplay({paymentType:"event",saleChannel:"ONLINE",paymentMethod:"CARD",paymentChannel:null,ledgerAmount:115}),"Online Checkout (Paystack)");
 assert.equal(resolvePaymentMethodDisplay({paymentType:"event",saleChannel:"MANUAL",customerPaymentMethod:"CASH",ledgerAmount:100}),"Cash (Manual)");
 assert.equal(resolvePaymentMethodDisplay({paymentType:"event",saleChannel:"COMP",paymentMethod:"FREE",ledgerAmount:0}),"Free / Comp");
});
test("calculateTicketPricing keeps platform fee and organiser payout unchanged while adding gateway fee to buyer total",()=>{
 const priced=calculateTicketPricing({
  items:[{ticketId:"t1",name:"Early Bird",quantity:1,pricePerUnit:10000,subtotalAmount:10000,commissionType:"ADD_ON"}],
  fees:{eventCommission:15,ticketFeesEnabled:true,ticketFeeMode:"ORGANISER_CHOICE",ticketFixedFeeCents:0,ticketFeeCapCents:null},
  currency:{code:"NGN",symbol:"₦"},
 });
 assert.equal(priced.subtotalAmount,10000);
 assert.equal(priced.platformFeeAmount,1500);
 assert.equal(priced.buyerFeeAmount,1500);
 assert.equal(priced.organiserFeeAmount,0);
 assert.equal(priced.organiserPayoutAmount,10000);
 assert.equal(priced.baseTotalAmount,11500);
 assert.equal(priced.gatewayFeeAmount,calculateBuyerGatewayFeeMinor(11500,"NGN"));
 assert.equal(priced.totalAmount,11500+priced.gatewayFeeAmount);
});
test("adapter sends exact currency and minor-unit amount with saved split fee",async()=>{
 const adapter=new Adapter();adapter.secretKey="isolated-test-key";mock.method(axios,"post",async(url,data)=>{assert.equal(data.currency,"GHS");assert.equal(data.amount,12345);assert.equal(data.subaccount,"SUB_TEST");assert.equal(data.transaction_charge,1000);assert.equal(data.bearer,"subaccount");return {data:{status:true,data:{access_code:"test"}}}});await adapter.initializePayment({email:"test@example.com",amount:123.45,currency:"GHS",reference:"saved",subaccount:"SUB_TEST",transactionCharge:1000});
});
test("eventCheckoutAttempt surfaces Paystack 4xx validation message inside 502 error",async()=>{
 const attempt=require("../services/eventCheckoutAttempt.service");
 const saved={_id:id,eventId:id,buyer:"buyer",status:"ACTIVE",paymentStatus:"PENDING",paymentResolutionRequired:false,settlementModel:"ESCROW",paymentReference:"MNB_ORD_TEST_400",totalAmount:11500,currency:"NGN",payerEmail:"buyer@example.test",reservationExpiresAt:new Date(Date.now()+600000)};
 mock.method(EventBooking,"findById",()=>query(saved));
 mock.method(EventBooking,"findOneAndUpdate",()=>query(saved));
 mock.method(EventBooking,"updateOne",async()=>({modifiedCount:1}));
 mock.method(require("../services/payment"),"getPaymentGateway",()=>({
  initializePayment:async()=>{throw Object.assign(new Error("Request failed with status code 400"),{response:{status:400,data:{message:"No active channel to process transaction. Please contact merchant"}}})},
  verifyPayment:async()=>{throw Object.assign(new Error("Not found"),{response:{status:400,data:{code:"transaction_not_found",message:"Transaction reference not found."}}})},
 }));
 await assert.rejects(
  attempt.respond(id,response()),
  err=>err.statusCode===502
   && err.paymentReference==="MNB_ORD_TEST_400"
   && /Payment setup could not be confirmed: No active channel to process transaction\. Please contact merchant/.test(err.message)
 );
});
test("verifyBooking returns 404 instead of 502 when Paystack reports transaction_not_found",async()=>{
 const {verifyBooking}=require("../controllers/client/eventBooking.controller");
 const saved=booking({eventId:id,paymentMethod:"CARD",paymentStatus:"PENDING",status:"ACTIVE",paymentReference:"MNB_ORD_MISSING"});
 mock.method(EventBooking,"findOne",()=>query(saved));
 mock.method(Adapter.prototype,"verifyPayment",async()=>{throw Object.assign(new Error("Request failed with status code 400"),{response:{status:400,data:{code:"transaction_not_found",message:"Transaction reference not found."}}})});
 const res=response();
 await verifyBooking({params:{reference:"MNB_ORD_MISSING"},user:{id:"buyer"}},res);
 assert.equal(res.code,404);
 assert.equal(res.body.success,false);
 assert.match(res.body.message,/No payment has been started/i);
});
test("reserveEventBooking rejects a FREE ticket whose salesEndAt has elapsed",async()=>{
 transaction();
 mock.method(Ticket,"findOneAndUpdate",async()=>({
  _id:id,
  name:"Free Tier",
  ticketType:"FREE",
  salesStartAt:new Date(Date.now()-86400000*2),
  salesEndAt:new Date(Date.now()-1000),
 }));
 mock.method(EventBooking.prototype,"save",async()=>assert.fail("must not save expired free booking"));
 await assert.rejects(
  safety.reserveEventBooking({
   eventId:id,
   buyer:id,
   items:[{ticketId:id,name:"Free Tier",quantity:1}],
   paymentStatus:"COMPLETED",
   paymentMethod:"FREE",
   totalAmount:0,
  }),
  {statusCode:409,message:/Ticket sales are closed/}
 );
});
test("createBooking rejects a FREE ticket when salesEndAt equals or precedes now",async()=>{
 const {createBooking}=require("../controllers/client/eventBooking.controller");
 const eventCheckoutAttempt=require("../services/eventCheckoutAttempt.service");
 const EventSettings=require("../models/management/eventSettings.schema");
 const geographyService=require("../services/management/geography.service");
 const now=Date.now();
 const origDate=global.Date;
 class FixedDate extends origDate{
  constructor(...args){super(...(args.length?args:[now]))}
  static now(){return now}
 }
 global.Date=FixedDate;
 try{
  mock.method(eventCheckoutAttempt,"findAttempt",async()=>null);
  mock.method(User,"findById",()=>query({firstName:"Ada",surname:"Lovelace",email:"ada@example.com"}));
  mock.method(Event,"findById",()=>query({_id:id,status:"LISTED",managementLocation:null}));
  mock.method(EventSettings,"getSingleton",async()=>({toObject:()=>({general:{},ticketing:{maxTicketsPerOrder:10}})}));
  mock.method(geographyService,"settingsFor",async()=>({values:{defaultTimezone:"Africa/Lagos",defaultCurrency:"NGN",onSiteTicketsEnabled:true,maxTicketsPerOrder:10}}));
  mock.method(Ticket,"findById",()=>query({
   _id:id,
   eventId:id,
   name:"Free Tier",
   ticketType:"FREE",
   totalQuantity:10,
   soldQuantity:0,
   perTransactionLimit:{min:1,max:10},
   salesStartAt:new origDate(now-3600000),
   salesEndAt:new origDate(now),
   currency:{code:"NGN",symbol:"₦"},
   updatedAt:new origDate(now-7200000),
  }));
  const res=response();
  await createBooking({
   user:{id},
   body:{
    eventId:id,
    paymentMethod:"FREE",
    idempotencyKey:"free_boundary_attempt_123456",
    items:[{product:id,quantity:1,pricePerUnit:0}],
   },
  },res);
  assert.equal(res.code,400);
  assert.equal(res.body.success,false);
  assert.match(res.body.message,/have ended/i);
 }finally{
  global.Date=origDate;
 }
});
