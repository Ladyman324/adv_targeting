"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { save, merge, validate } = require("../shared/contact-activity");
const { activityStaffName, logContactActivity } = require("../shared/act");

const user = { id:"rep-1",name:"rep@eicatlanta.com" };
const date = new Date().toISOString();
const draft = (overrides = {}) => ({ id:"12345678-1234-4234-9234-123456789abc", crd:"1234567",
  activityType:"meeting", result:"", occurredAt:date, name:"Alex Advisor", note:"Reviewed mandate",
  products:["ACV","EICIX"], attendees:[{ kind:"contact",id:"7654321",name:"River Advisor" }], ...overrides });

function fakeTable() {
  const data = new Map();
  const key = (partition,row) => partition + "/" + row;
  const create = async entity => { data.set(key(entity.partitionKey,entity.rowKey),{ ...entity }); };
  return {
    data,
    async submitTransaction(ops) {
      if (ops.some(([,e]) => data.has(key(e.partitionKey,e.rowKey)))) throw { statusCode:409 };
      for (const [,row] of ops) await create(row);
    },
    async getEntity(partition,row) {
      const found = data.get(key(partition,row));
      if (!found) throw { statusCode:404 };
      return found;
    },
    async updateEntity(row) {
      await create({ ...data.get(key(row.partitionKey,row.rowKey)), ...row });
    },
  };
}

test("one durable meeting is shared with every attendee and mirrors only once on retry", async () => {
  const table = fakeTable();
  let mirrors = 0;
  const deps = { store:{ contactActivityTable:async () => table },
    act:{ logContactActivity:async () => { mirrors++; return { status:"written",historyIds:["act-meeting"] }; } } };
  const staff = { ...user, name:"bladyman@eicatlanta.com" };
  const first = await save(staff,draft(),deps);
  const stored = [...table.data.values()].find(row => row.rowKey.startsWith("activity-"));
  const previous = JSON.parse(stored.data);
  previous.attendees.find(person => person.kind === "internal_user").name = staff.name;
  stored.data = JSON.stringify(previous);
  const second = await save(staff,draft(),deps);
  assert.equal(second.activity.id, first.activity.id);
  assert.equal(second.activity.syncStatus, "written");
  assert.equal(mirrors,1);
  assert.equal(table.data.size,3);
  const refs = [...table.data.values()].filter(row => row.contactKey);
  assert.deepEqual(refs.map(row => row.contactKey).sort(),["1234567","7654321"]);
  assert.equal(refs[0].activityKey,refs[1].activityKey);
  await assert.rejects(save(staff,draft({ note:"changed" }),deps), /already used/);
});

test("do-not-call requires explicit confirmation, and Wrong number requires an actual number", () => {
  const call = { activityType:"call",result:"do-not-call",attendees:[] };
  assert.throws(() => validate(user,draft(call)), /Confirm/);
  assert.equal(validate(user,draft({ ...call,confirmedDoNotCall:true })).result,"do-not-call");
  assert.throws(() => validate(user,draft({ ...call,result:"wrong-number" })), /phone number/);
  assert.throws(() => validate(user,draft({ activityType:"email" })), /call or meeting/);
});

test("Wrong number flags only the specific number and never sets do-not-call", async () => {
  const table = fakeTable();
  const store = { contactActivityTable:async () => table,
    ensureActivityDnc:async () => assert.fail("Unexpected firm-wide suppression") };
  await save(user,draft({ activityType:"call",result:"wrong-number",phone:"404-555-0109",
    reviewOwner:"owner@eicatlanta.com" }),{
    store,act:{ logContactActivity:async () => ({ status:"off" }) },
  });
  const flags = [...table.data.values()].filter(row => row.reviewPending);
  assert.equal(flags.length,1);
  assert.equal(flags[0].contactKey,"1234567");
  assert.equal(flags[0].reviewNumber,"404-555-0109");
  assert.equal(flags[0].reviewOwner,"owner@eicatlanta.com");
});

test("ACT! Meeting Held uses the live catalog result, preserves time, and verifies every participant", async () => {
  const historyId = "history-1";
  const activity = validate(user,draft());
  const activities = [];
  let historyStart;
  const request = async (method,path,body) => {
    activities.push({ method,path,body });
    if (path==="api/task-types") return [{ id:21,name:"Meeting" }];
    if (path==="api/task-types/21/history-types") return [{ id:33,name:"Meeting Held" }];
    if (method==="POST") return { id:"task-1" };
    if (method==="PUT") return {};
    if (path.endsWith("/history")) return [{ id:historyId, historyType:{ id:33 }, recordManager:"Rep",
      startTime:historyStart, details:"AdvisorMapActivity:"+activity.id }];
    throw Error(path);
  };
  const deps = { request, configured:() => true, activityTarget:async attendee => "valid-" + attendee.id,
    userIdFor:async () => ({ id:"rep",name:"Rep" }) };
  assert.deepEqual(await logContactActivity(user,activity,deps),{ status:"written",historyIds:[historyId] });
  const task = activities.find(c => c.method==="POST").body;
  assert.equal(task.startTime,date);
  assert.equal(task.activityTypeId,21);
  assert.equal(task.contacts.length,2);
  assert.deepEqual(activities.find(c => c.method==="PUT").body.result,{ id:33,name:"Meeting Held" });
  assert.equal(activities.filter(c=>c.path.endsWith("/history")).length,2);

  activities.length = 0;
  const day = activity.at.slice(0,10);
  historyStart = day + "T00:00:00Z";
  const timeless = { ...activity, at:day + "T12:00:00.000Z", occurredOn:day };
  assert.equal((await logContactActivity(user,timeless,deps)).status,"written");
  assert.equal(activities.find(c => c.method==="POST").body.isTimeless,true);
});

test("date-only meetings allow the last fourteen calendar days and reject older and future dates", () => {
  const now = Date.parse("2026-11-02T04:30:00Z"); // November 1 in California after the DST change.
  const day = occurredOn => draft({ occurredOn, timeZone:"America/Los_Angeles" });
  const boundary = validate(user,day("2026-10-18"),now);
  assert.equal(boundary.occurredOn,"2026-10-18");
  assert.equal(boundary.at,"2026-10-18T12:00:00.000Z");
  assert.equal(validate(user,day("2026-11-01"),now).occurredOn,"2026-11-01");
  assert.throws(() => validate(user,day("2026-10-17"),now), /past 14 days/);
  assert.throws(() => validate(user,day("2026-11-02"),now), /on or before today/);
  assert.throws(() => validate(user,day("2026-02-30"),now), /valid activity date/);
  assert.throws(() => validate(user,draft({ occurredAt:"2026-10-17T18:00:00Z" }),now), /past 14 days/);
  assert.equal(validate(user,{ ...day("2026-10-17"), activityType:"call",result:"connected" },now).occurredOn,"2026-10-17");
});

test("known EIC users use preferred staff names in the activity and history", () => {
  const staff = { id:"rep-1",name:"bladyman@eicatlanta.com" };
  const activity = validate(staff,draft({ attendees: [
    { kind:"internal_user",id:"dmckinney@eicatlanta.com",name:"Mr. Dennis McKinney" },
  ] }));
  assert.equal(activityStaffName("bladyman"),"Bo Ladyman");
  assert.equal(activityStaffName("Dr. Alex Example"),"Alex Example");
  assert.deepEqual(activity.attendees.filter(a => a.kind === "internal_user").map(a => a.name),
    ["Dennis McKinney","Bo Ladyman"]);
  const rows = merge("1234567",[{ ...activity, by:staff.name }],[],[],[]);
  assert.equal(rows[0].by,"Bo Ladyman");
});

test("ACT! unknown meeting result leaves both the calendar and history untouched", async () => {
  const request = async (method,path) => {
    assert.equal(method,"GET");
    return path==="api/task-types" ? [{ id:1,name:"Meeting" }] : [{ id:4,name:"Meeting not held" }];
  };
  assert.equal((await logContactActivity(user,validate(user,draft()),{
    configured:() => true, request,
  })).status,"result-unavailable");
});

test("merge collapses exact ACT! copies, prefers mailbox access, and preserves same-day similar subjects", () => {
  const activity = { ...validate(user,draft()),by:"rep",actHistoryIds:["hid"] };
  const mirror = "b".repeat(32);
  const mails = [
    { id:"other", internetKey:"a", occurredAt:date, direction:"outbound", label:"Email sent", subject:"Checking in" },
    { id:"mine", internetKey:"a", occurredAt:date, mine:true, direction:"outbound", label:"Email sent", subject:"Checking in", actMirror:mirror },
    { id:"two", internetKey:"b", occurredAt:date, mine:true, direction:"inbound", label:"Email received", subject:"Checking in" },
  ];
  const history = [
    { id:"hid", at:date, subject:"Meeting", type:"Meeting Held" },
    { id:"mail", at:date, subject:"Checking in", type:"E-mail Sent", details:"AdvisorMapEmail:"+mirror },
    { id:"manual", at:date, subject:"Checking in", type:"E-mail Sent" },
  ];
  const rows = merge("7654321",[activity],[],history,mails);
  assert.equal(rows.length,4);
  assert.equal(rows.find(row=>row.messageId==="mine").source,"Outlook · ACT!");
  assert.equal(rows.find(row=>row.messageId==="two").canReply,true);
  assert.equal(rows.find(row=>row.kind==="meeting").attendees.length,3);
  assert(rows.some(row=>row.id==="act:manual"));
});

test("a confirmed do-not-call flag is available on retry without another ACT! history write", async () => {
  const table = fakeTable();
  const dnc = { crd:"1234567",by:user.name };
  let count = 0;
  let calls = 0;
  const deps = {
    store:{ contactActivityTable:async () => table, ensureActivityDnc:async (_actor, activity) => {
      assert.equal(activity.key,dnc.crd);
      calls++;
      return dnc;
    } },
    act:{ logContactActivity:async () => { count++; return { status:"written",historyIds:["act-dnc"] }; } },
  };
  const entry = draft({ activityType:"call",result:"do-not-call",confirmedDoNotCall:true,attendees:[] });
  assert.deepEqual((await save(user,entry,deps)).dnc,dnc);
  assert.deepEqual((await save(user,entry,deps)).dnc,dnc);
  assert.equal(count,1);
  assert.equal(calls,2);
});
