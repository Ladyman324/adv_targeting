"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { save, merge, validate, recentColleagues, recentTeammates, recentFieldActivity } = require("../shared/contact-activity");
const { activityStaffName, logContactActivity } = require("../shared/act");
const { processActivity } = require("../act-activity-sync");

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
  assert.equal(first.activity.syncStatus, "pending");
  assert.equal(mirrors, 0);
  await processActivity(table, stored, deps.act, Date.now);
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

test("field defaults can be removed without losing the card's history or logger", async () => {
  const table = fakeTable();
  const staff = { ...user, name:"bladyman@eicatlanta.com" };
  const omitted = draft({ omitDefaultAttendees:["self","contact"], attendees:[
    { kind:"contact", id:"1234567", name:"Alex Advisor" },
    { kind:"internal_user", id:staff.name, name:"Rep" },
  ] });
  const seen = [];
  const deps = { store:{ contactActivityTable:async () => table },
    act:{ logContactActivity:async (who, entry) => {
      assert.equal(who.name, staff.name);
      seen.push(entry);
      return { status:"written", historyIds:["act-meeting"] };
    } } };
  const saved = await save(staff, omitted, deps);
  await save(staff, omitted, deps);
  assert.equal(seen.length, 0);
  await processActivity(table, [...table.data.values()].find(row => row.data), deps.act, Date.now);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].attendees, []);
  assert.equal(seen[0].primaryContact.id, "1234567");
  assert.equal(saved.activity.by, staff.name);
  const refs = [...table.data.values()].filter(row => row.contactKey);
  assert.deepEqual(refs.map(row => row.contactKey), ["1234567"]);
  assert.throws(() => validate(staff, draft({ omitDefaultAttendees:["someone else"] })), /default attendees/);
});

test("do-not-call requires explicit confirmation, and Wrong number requires an actual number", () => {
  const call = { activityType:"call",result:"do-not-call",attendees:[] };
  assert.throws(() => validate(user,draft(call)), /Confirm/);
  assert.equal(validate(user,draft({ ...call,confirmedDoNotCall:true })).result,"do-not-call");
  assert.throws(() => validate(user,draft({ ...call,result:"wrong-number" })), /phone number/);
  assert.throws(() => validate(user,draft({ activityType:"email",attendees:[],products:[],note:" " })), /summary/);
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
  assert.equal(task.details.split("Products discussed: ACV, EICIX").length,2);
  assert.equal(task.activityTypeId,21);
  assert.equal(task.contacts.length,2);
  assert.deepEqual(activities.find(c => c.method==="PUT").body.result,{ id:33,name:"Meeting Held" });
  assert.equal(activities.filter(c=>c.path.endsWith("/history")).length,2);

  activities.length = 0;
  const noAttendees = validate(user,draft({ attendees:[], omitDefaultAttendees:["self","contact"] }));
  assert.equal((await logContactActivity(user,noAttendees,deps)).status,"written");
  const cardHistory = activities.find(c => c.method === "POST").body;
  assert.deepEqual(cardHistory.contacts,[{id:"valid-1234567"}]);
  assert.doesNotMatch(cardHistory.details,/Attendees:/);

  activities.length = 0;
  const day = activity.at.slice(0,10);
  historyStart = day + "T00:00:00Z";
  const timeless = { ...activity, at:day + "T12:00:00.000Z", occurredOn:day };
  assert.equal((await logContactActivity(user,timeless,deps)).status,"written");
  assert.equal(activities.find(c => c.method==="POST").body.isTimeless,true);
});

test("date-only calls, emails and meetings allow the last fourteen calendar days and reject older and future dates", () => {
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
  const email = date => validate(user,{ ...day(date), activityType:"email", products:[], attendees:[], note:"Discussion" },now);
  assert.equal(email("2026-10-18").occurredOn,"2026-10-18");
  assert.throws(() => email("2026-10-17"), /past 14 days/);
  assert.throws(() => email("2026-11-02"), /on or before today/);
  const call = fields => validate(user,{ ...fields, activityType:"call",result:"connected" },now);
  assert.equal(call(day("2026-10-18")).occurredOn,"2026-10-18");
  assert.throws(() => call(day("2026-10-17")), /past 14 days/);
  assert.throws(() => call(day("2026-11-02")), /on or before today/);
  assert.throws(() => call(draft({ occurredAt:"2026-10-17T18:00:00Z" })), /past 14 days/);
});

test("known EIC users use preferred staff names in the activity and history", () => {
  const staff = { id:"rep-1",name:"bladyman@eicatlanta.com" };
  const activity = validate(staff,draft({ products:["ACV","ETF"], attendees: [
    { kind:"internal_user",id:"dmckinney@eicatlanta.com",name:"Mr. Dennis McKinney" },
  ] }));
  assert.deepEqual(activity.products, ["ACV","ETF"]);
  assert.equal(activityStaffName("bladyman"),"Bo Ladyman");
  assert.equal(activityStaffName("Dr. Alex Example"),"Alex Example");
  assert.deepEqual(activity.attendees.filter(a => a.kind === "internal_user").map(a => a.name),
    ["Dennis McKinney","Bo Ladyman"]);
  const rows = merge("1234567",[{ ...activity, by:staff.name }],[],[],[]);
  assert.equal(rows[0].by,"Bo Ladyman");
});

test("the new form uses server save time and retries keep the first timestamp", async () => {
  const now = Date.parse("2026-12-10T20:21:15Z");
  const body = draft({ occurredAt:undefined });
  assert.equal(validate(user,body,now).at,"2026-12-10T20:21:15.000Z");
  const table = fakeTable();
  let writes = 0;
  const deps = { store:{ contactActivityTable:async () => table },
    act:{ logContactActivity:async () => { writes++; return { status:"written" }; } } };
  await save(user,body,deps);
  const stored = [...table.data.values()].find(row => row.rowKey.startsWith("activity-"));
  const old = { ...JSON.parse(stored.data), at:"2026-12-10T20:21:15.000Z" };
  stored.data = JSON.stringify(old);
  assert.equal((await save(user,body,deps)).activity.at,old.at);
  assert.equal(writes,0);
  await assert.rejects(save(user,{ ...body, note:"A different meeting" },deps), /already used/);
});

test("colleague suggestions use only the signed-in rep's saved attendee history", async () => {
  const attendee = { kind:"internal_user",id:"dennis@eicatlanta.com" };
  const self = { kind:"internal_user",id:user.name };
  const external = { kind:"contact",id:"7654321" };
  const rows = [
    { loggedAt:"2026-12-09T20:00:00Z", data:JSON.stringify({ at:"2026-12-06T15:00:00Z", attendees:[attendee,self,external] }) },
    { timestamp:"2026-12-10T17:00:00Z", data:JSON.stringify({ at:"2026-12-05T15:00:00Z", attendees:[attendee,self] }) },
  ];
  assert.deepEqual(await recentColleagues(user,{ contactActivityTable:async () => ({
    async *listEntities({ queryOptions }) {
      assert.match(queryOptions.filter,/PartitionKey eq 'rep-1'/);
      assert.match(queryOptions.filter,/RowKey ge 'activity-'/);
      yield* rows;
    },
  }) }),[[attendee.id,"2026-12-10T17:00:00.000Z"]]);
});

test("teammate suggestions use the latest meaningful entry in each existing timeline", async () => {
  const asked = [];
  const recent = await recentTeammates(user,["1234567","7654321","1234567"],async (who,key,full) => {
    assert.equal(who,user);
    assert.equal(full,false);
    asked.push(key);
    return { last:key === "1234567" ? date : "" };
  });
  assert.deepEqual(asked,["1234567","7654321"]);
  assert.deepEqual(recent,[["1234567",date]]);
  await assert.rejects(recentTeammates(user,["not-an-id"]),/valid teammates/);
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
  await processActivity(table, [...table.data.values()].find(row => row.data), deps.act, Date.now);
  assert.deepEqual((await save(user,entry,deps)).dnc,dnc);
  assert.equal(count,1);
  assert.equal(calls,2);
});

test("the unified timeline exposes email and ACT! subjects separately from note text", () => {
  const rows = merge("1234567",[],[],[
    { id:"crm-note", at:date, type:"Meeting Held", subject:"Portfolio review", details:"First line\nSecond line" },
  ],[
    { id:"email-note", occurredAt:date, direction:"outbound", label:"Email sent", subject:"Follow-up" },
  ]);
  const meeting = rows.find(row=>row.kind==="meeting");
  const email = rows.find(row=>row.kind==="email");
  assert.equal(meeting.subject,"Portfolio review");
  assert.equal(meeting.noteBody,"First line\nSecond line");
  assert.equal(meeting.note,"Portfolio review\nFirst line\nSecond line");
  assert.equal(email.subject,"Follow-up");
  assert.equal(email.note,"Follow-up");
});

test("Field history reads the signed-in rep's recent meetings and call outcomes", async () => {
  const meeting = validate(user,draft());
  const rows = await recentFieldActivity(user, {
    contactActivityTable:async () => ({
      async *listEntities({queryOptions}) {
        assert.match(queryOptions.filter, /PartitionKey eq 'rep-1'/);
        assert.match(queryOptions.filter, /Timestamp ge datetime/);
        yield {data:JSON.stringify(meeting),by:user.name};
      },
    }),
    recentForUser:async (actor, limit, cutoff) => {
      assert.equal(actor,user);
      assert.equal(limit,100);
      assert.ok(Date.parse(cutoff) < Date.parse(date));
      return [{kind:"outcome", disposition:"connected", advisorName:"Call contact", atUtc:"2026-01-01T00:00:00Z"}];
    },
  });
  assert.deepEqual(rows.map(row => [row.kind,row.name]), [["meeting","Alex Advisor"],["call","Call contact"]]);
  assert.equal(rows[0].contactKey,"1234567");
  assert.equal(rows[0].note,"Reviewed mandate");
  assert.equal(rows[0].attendees,undefined);
});

test("a temporary CRM outage leaves the activity durable and schedules another attempt", async () => {
  const table = fakeTable();
  const deps = { store:{ contactActivityTable:async () => table } };
  await save(user, draft(), deps);
  const row = [...table.data.values()].find(entry => entry.data);
  const now = Date.now();
  const crm = { logContactActivity:async () => { throw Object.assign(Error("unavailable"), { actHttpStatus:503 }); } };
  await processActivity(table, row, crm, () => now);
  const after = await table.getEntity(row.partitionKey, row.rowKey);
  assert.equal(after.syncStatus, "pending");
  assert.equal(after.syncAttempts, 1);
  assert.equal(after.syncDue, new Date(now + 60000).toISOString());
});

test("an ambiguous task creation never issues a second POST when its marker is missing", async () => {
  const entry = validate(user, draft({ activityType:"call", result:"connected" }));
  const calls = [];
  const result = await logContactActivity(user, entry, {
    configured:() => true, userIdFor:async () => ({ id:"rep", name:"Rep" }),
    request:async (method, url) => { calls.push([method, url]); return []; },
    progress:{ phase:"posting", contactIds:["contact-one"] },
  });
  assert.equal(result.status, "unverified");
  assert.deepEqual(calls, [["GET", "api/contacts/contact-one/history"]]);
});

test("queue products are validated and stored separately from the note, with one line in queue history", async t => {
  const store=require("../shared/store"), log=require("../log"), table=fakeTable();
  const events=[];
  t.mock.method(store,"identity",()=>user);
  t.mock.method(store,"contactActivityTable",async()=>table);
  t.mock.method(store,"appendEvent",async(who,entry)=>{events.push(entry);return {};});
  async function post(products,id=draft().id){
    const ctx={log:{error(){}}};
    await log(ctx,{method:"POST",body:{activityId:id,kind:"outcome",crd:"1234567",
      disposition:"connected",name:"Test Advisor",note:"Call notes",products}});
    return ctx.res.status;
  }
  assert.equal(await post(["ETF","LCV","ETF"]),200);
  const activity=JSON.parse((await table.getEntity(user.id,"activity-"+draft().id)).data);
  assert.deepEqual(activity.products,["ETF","LCV"]);
  assert.equal(activity.note,"Call notes");
  assert.equal(events[0].note,"Call notes\nProducts discussed: ETF, LCV");
  assert.equal(await post(["INVALID"]),400);
  assert.equal(await post(undefined,"22345678-1234-4234-9234-123456789abc"),200);
  assert.equal(events[1].note,"Call notes");
  const ctx={log:{error(){}}}, extra=draft().attendees[0];
  const id="32345678-1234-4234-9234-123456789abc";
  await log(ctx,{method:"POST",body:{activityId:id,kind:"outcome",crd:"1234567",
    disposition:"connected",name:"Alex",note:"Discussed outlook",products:["LCV"],materials:["CFV"],
    attendees:[extra,{kind:"internal_user",name:"Team Member",id:"team@eicatlanta.com"}],omitDefaultAttendees:["self"]}});
  assert.equal(ctx.res.status,200);
  const saved=JSON.parse((await table.getEntity(user.id,"activity-"+id)).data);
  assert.equal(saved.note,"Discussed outlook");
  assert.deepEqual(saved.materials,["CFV"]);
  assert.deepEqual(saved.attendees.map(a=>a.id).sort(),["1234567","7654321","team@eicatlanta.com"]);

});

test("a requested history range includes older calls beyond the Field default cap",async()=>{
  const since=new Date(Date.now()-365*86400000);
  const rows=await recentFieldActivity(user,{
    contactActivityTable:async()=>({async *listEntities(){}}),
    recentForUser:async(actor,limit,cutoff)=>{
      assert.equal(cutoff,since.toISOString());
      return Array.from({length:130},(_,i)=>({kind:"outcome",disposition:"connected",advisorName:"Test",
        atUtc:new Date(+since+(i-1)*86400000).toISOString()})).slice(0,limit);
    }
  },since);
  assert.equal(rows.length,129);
  assert.equal(Date.parse(rows.at(-1).at),+since);
});

test("materials are optional, distinct from products and restricted to compact labels", () => {
  const entry = validate(user, draft({materials:["ACV-PD","U&P","U&P"]}));
  assert.deepEqual(entry.materials,["ACV-PD","U&P"]);
  assert.deepEqual(entry.products,["ACV","EICIX"]);
  assert.throws(() => validate(user,draft({materials:["<script>"]})),/material tags/);
});

test("one optional follow-up in the same transaction survives a retried meeting", async()=>{
  const table=fakeTable(),deps={store:{contactActivityTable:async()=>table}};
  const body=draft({remindAt:new Date().toISOString()});
  await save(user,body,deps);
  await save(user,body,deps);
  const tasks=[...table.data.values()].filter(row=>row.rowKey.startsWith("reminder-"));
  assert.equal(tasks.length,1);
  assert.equal(tasks[0].advisorKey,body.crd);
  assert.equal(tasks[0].partitionKey,user.id);
  await assert.rejects(save(user,draft({remindAt:"invalid"}),deps),/follow-up/);
});

test("manual email summary logs one verified ACT history entry without sending mail",async()=>{
  const table=fakeTable(),deps={store:{contactActivityTable:async()=>table}};
  const body=draft({activityType:"email",products:["LCV"],materials:["CFV"],attendees:[],note:"Requested next quarter numbers"});
  const {activity}=await save(user,body,deps);
  await save(user,body,deps);
  assert.equal(table.data.size,2);
  assert.equal(activity.syncStatus,"pending");
  assert.equal(activity.phone,"");
  assert.throws(()=>validate(user,{...body,result:"connected"}),/result/);
  let task,clear;
  const request=async(method,path,payload)=>{
    if(method==="POST"){task=payload;return {id:"task"};}
    if(method==="PUT"){clear=payload;return {};}
    if(path.endsWith("/history"))return [{id:"h",historyType:{id:16},recordManager:"Rep",details:task.details}];
    throw Error(path);
  };
  const result=await logContactActivity(user,activity,{configured:()=>true,request,
    activityTarget:async()=>"crm",userIdFor:async()=>({id:"r",name:"Rep"})});
  assert.equal(result.status,"written");
  assert.equal(task.activityTypeId,0);
  assert.match(task.subject,/Email exchange/);
  assert.match(task.details,/LCV/);
  assert.match(task.details,/CFV/);
  assert.throws(()=>validate(user,{...body,remindAt:"2030-01-01"}),/current contact/);
  assert.ok(task.details.includes(body.note));
  assert.deepEqual(clear.result,{id:16,name:"E-mail Sent"});
  const entries=merge(body.crd,[{...activity,actHistoryIds:["h"]}],[],[{id:"h",details:task.details}],[]);
  assert.equal(entries.length,1);
  assert.equal(entries[0].label,"Email exchange");
});

test("ACT! links unique active colleagues by contact ID, flags ambiguous staff and retains the advisor",async()=>{
  const member={id:"staff-contact",emailAddress:"team@eicatlanta.com",isUser:true};
  for(const matches of [[member],[member,{...member,id:"duplicate"}],[{...member,isUser:false}],[]]){
    const activity=validate(user,draft({attendees:[{kind:"internal_user",id:member.emailAddress,name:"Team Member"}]}));
    const histories=[];
    let task;
    const request=async(method,path,body)=>{
      if(path==="api/task-types")return [{id:21,name:"Meeting"}];
      if(path==="api/task-types/21/history-types")return [{id:33,name:"Meeting Held"}];
      if(path.startsWith("api/contacts?")){
        assert.match(decodeURIComponent(path),/team@eicatlanta.com/);
        return {value:matches};
      }
      if(method==="POST"){task=body;return {id:"task"};}
      if(method==="PUT")return {};
      if(path.endsWith("/history")){
        histories.push(path);
        return [{id:"h",historyType:{id:33},recordManager:"Rep",details:task.details}];
      }
      throw Error(path);
    };
    const linked=matches.length===1 && matches[0].isUser;
    const result=await logContactActivity(user,activity,{request,configured:()=>true,
      activityTarget:async()=>"advisor",userIdFor:async()=>({id:"rep",name:"Rep"})});
    assert.equal(result.status,linked?"written":"partial");
    assert.deepEqual(task.contacts.map(c=>c.id),linked?["advisor","staff-contact"]:["advisor"]);
    assert.equal(histories.length,task.contacts.length);
  }
});
