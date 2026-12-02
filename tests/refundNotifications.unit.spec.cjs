const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const vm=require("node:vm");
function harness(overrides = {}) {
 const record={_id:"notice",recipient:"buyer",type:overrides.type||"EVENT_CANCELLED",title:overrides.title||"Cancelled",message:"Event cancelled",attempts:0,pushDelivered:[]};
 const notices=new Map();let emailCalls=0,failEmail=overrides.failEmail!==undefined?overrides.failEmail:true;
 const pushCalls=[];const pulledTokens=[];
 const userRecord = overrides.user || {firstName:"Buyer",email:"buyer@example.test",pushTokens:[]};
 const dependencies={
  crypto:require("crypto"),
  "../models/client/notificationOutbox.schema":{
   findOneAndUpdate:async(filter,update)=>{if(record.completedAt || record.failedAt || record.nextAttemptAt>Date.now())return null;Object.assign(record,update.$set);record.attempts++;return {...record};},
   updateOne:async(filter,update)=>{
    assert.equal(filter.lockToken,record.lockToken);
    if(update.$set) Object.assign(record,update.$set);
    if(update.$addToSet?.pushDelivered) record.pushDelivered.push(update.$addToSet.pushDelivered);
   },
  },
  "../models/client/notification.schema":{updateOne:async(filter,update)=>{if(!notices.has(filter._id))notices.set(filter._id,update.$setOnInsert);}},
  "../models/client/user.schema":{
   findById:()=>({select(){return this;},lean:async()=>userRecord}),
   updateOne:async(_filter,update)=>{if(update.$pull?.pushTokens?.token) pulledTokens.push(update.$pull.pushTokens.token);},
  },
  "./notification/push.service":{
   sendPushNotifications:async args=>{
    pushCalls.push(args);
    if(overrides.onPush) return overrides.onPush(args);
    return {successCount:1,failureCount:0,invalidTokens:[],errors:[]};
   },
  },
  "./email.service":{sendEmail:async args=>{emailCalls++;assert.equal(args.idempotencyKey,"refund-notice/notice");if(failEmail)throw Error("Provider unavailable");return {id:"accepted"};}},
  "./notification/emailTemplates":{generalNotificationTemplate:()=>"test"},
  "../constants/notificationTypes":require("../constants/notificationTypes"),
 };
 const context={module:{exports:{}},require:name=>{assert.ok(name in dependencies,name);return dependencies[name];},console:{error(){}},setTimeout};
 vm.runInNewContext(fs.readFileSync(require.resolve("../services/refundNotifications.service"),"utf8"),context);
 return {record,notices,pushCalls,pulledTokens,get emailCalls(){return emailCalls;},recover(){failEmail=false;record.nextAttemptAt=new Date(0);},run:()=>context.module.exports.processRefundNotices({limit:1,delayMs:0})};
}
test("failed email remains queued, retries without duplicate in-app notification, and stops on success",async()=>{
 const f=harness();await f.run();assert.equal(f.notices.size,1);assert.equal(f.emailCalls,1);assert.ok(f.record.inAppSentAt);assert.equal(f.record.completedAt,undefined);assert.match(f.record.lastError,/Provider unavailable/);
 await f.run();assert.equal(f.emailCalls,1);
 f.recover();await f.run();assert.equal(f.notices.size,1);assert.equal(f.emailCalls,2);assert.ok(f.record.emailSentAt);assert.ok(f.record.completedAt);
 await f.run();assert.equal(f.emailCalls,2);
});
const {ticketPriceMinor}=require("../services/eventRefundAmount.service");
test("legacy checkout totals preserve ticket-only refunds and reject corrupt totals",()=>{
 assert.equal(ticketPriceMinor({totalAmount:1100,items:[{subtotalAmount:1000,totalPrice:1100}]}),1000);
 assert.equal(ticketPriceMinor({totalAmount:1000,items:[{pricePerUnit:500,quantity:2}]}),1000);
 for(const subtotalAmount of [-1,1.5,1200])assert.throws(()=>ticketPriceMinor({subtotalAmount,totalAmount:1100}),/invalid/);
});

test("twelve failed deliveries leave the retry queue for manual attention",async()=>{
 const f=harness();f.record.attempts=11;await f.run();assert.ok(f.record.failedAt);assert.equal(f.record.completedAt,undefined);
 f.record.nextAttemptAt=new Date(0);await f.run();assert.equal(f.emailCalls,1);assert.equal(f.notices.size,1);
});

test("outbox delivers push notifications and prunes invalid tokens on DeviceNotRegistered",async()=>{
 const f=harness({
  type:"TICKET_PURCHASED",
  failEmail:false,
  user:{
   firstName:"Buyer",
   email:"buyer@example.test",
   pushTokens:[{token:"ExponentPushToken[good]"},{token:"ExponentPushToken[dead]"}],
  },
  onPush:async({tokens})=>tokens[0]==="ExponentPushToken[dead]"
   ?{successCount:0,failureCount:1,invalidTokens:["ExponentPushToken[dead]"],errors:[]}
   :{successCount:1,failureCount:0,invalidTokens:[],errors:[]},
 });
 await f.run();
 assert.equal(f.pushCalls.length,2);
 assert.deepEqual(f.pulledTokens,["ExponentPushToken[dead]"]);
 assert.ok(f.record.pushSentAt);
 assert.ok(f.record.emailSentAt);
 assert.ok(f.record.completedAt);
});

test("outbox respects user opt-out on non-essential notices while delivering essential notices",async()=>{
 const nonEssential=harness({
  type:"BOOKING_CREATED",
  failEmail:false,
  user:{
   firstName:"Buyer",
   email:"buyer@example.test",
   pushTokens:[{token:"ExponentPushToken[tok]"}],
   notificationPreferences:{channels:{push:false,email:false},categories:{bookings:false}},
  },
 });
 await nonEssential.run();
 assert.equal(nonEssential.notices.size,1);
 assert.equal(nonEssential.pushCalls.length,0);
 assert.equal(nonEssential.emailCalls,0);
 assert.ok(nonEssential.record.completedAt);

 const essential=harness({
  type:"EVENT_CANCELLED",
  failEmail:false,
  user:{
   firstName:"Buyer",
   email:"buyer@example.test",
   pushTokens:[{token:"ExponentPushToken[tok]"}],
   notificationPreferences:{channels:{push:true,email:false},categories:{tickets:false}},
  },
 });
 await essential.run();
 assert.equal(essential.pushCalls.length,1);
 assert.equal(essential.emailCalls,1);
 assert.ok(essential.record.completedAt);
});
