"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fields = require("../shared/email-fields");
const core = require("../shared/email-core");
const db = require("../shared/email-store");
const service = require("../shared/email-service");
const campaign = require("../shared/email-campaign");
const suppress = require("../shared/email-suppress");

test("sales fields repeat safely, with automatic name merges still intact",()=>{
  const template={subject:"[[city]] trip",bodyText:"Hello {{first_name}}, [[city]]",
    bodyRichHtml:"<p>Hello {{first_name}}, <b>[[city]]</b></p>"};
  const mail=fields.resolve(template,{fieldValues:{city:"A & B"}},core);
  assert.equal(mail.subject,"A & B trip");
  assert.match(mail.bodyRichHtml,/A &amp; B/);
  assert.match(mail.bodyText,/{{first_name}}/);
  for(const city of ["","   ","[[city]]","{{sender_name}}","<div>","A\nB"])
    assert.throws(()=>fields.resolve(template,{fieldValues:{city},shared:{subject:"Edited",bodyText:"Test"}},core),/Complete/);
  assert.throws(()=>fields.guard({bodyText:"missed [[city]]"}),/bracketed/);
});
test("date, choice and optional values are validated independent of UI",()=>{
  const template={subject:"Visit [[visit_date]]",bodyText:"[[topic]] [[extra]]",
    fields:[{key:"topic",type:"choice",choices:"ACV|LCV"},{key:"extra",required:false}]};
  const fill=(visit_date,topic="LCV")=>fields.resolve(template,{fieldValues:{visit_date,topic}},core);
  const msg=fill("2099-03-21");
  assert.equal(msg.subject,"Visit March 21, 2099");
  assert.equal(msg.bodyText.trim(),"LCV");
  assert.throws(()=>fill("2099-02-29"),/Check/);
  assert.throws(()=>fill("2099-03-21","XXX"),/Choose/);
  assert.throws(()=>fields.guard({},msg,"2099-03-22T15:00Z"),/after the visit/);
});
test("material reminders exclude sent, copied, changed, blocked and old editions, with a single winner across tabs",async t=>{
  const records=[], parent={id:"a",templateId:"t",templateVersion:1,status:"completed",mode:"send",name:"Trial"};
  const table={
    createEntity:async x=>records.push({...x,etag:"v1"}),
    upsertEntity:async x=>records.push(x),
    listEntities:({queryOptions:q})=>records.filter(x=>q.filter.includes("'"+x.partitionKey+"'")),
    updateEntity:async(x,mode,opts)=>{
      const row=records.find(r=>r.rowKey===x.rowKey);
      if(row.etag!==opts.etag) throw Error("lease conflict");
      Object.assign(row,x,{etag:"v2"});return {etag:"v2"};
    }
  };
  t.mock.method(require("../shared/store"),"contactActivityTable",async()=>({listEntities:()=>[]}));
  t.mock.method(db,"table",async()=>table);
  t.mock.method(db,"getOptional",async(_,user,k)=>records.find(x=>x.partitionKey===user&&x.rowKey===k));
  t.mock.method(db,"getBatch",async()=>parent);
  t.mock.method(db,"getTemplate",async()=>({version:1}));
  t.mock.method(db,"listMessages",async()=>[{recipientEmail:"sent",teammateCc:["copied"]}]);
  t.mock.method(service,"checkRecipients",async()=>({excluded:[{email:"changed"}]}));
  t.mock.method(suppress,"blockedAmong",async()=>new Set(["blocked"]));
  let available=false;
  t.mock.method(service,"previewMaterials",async(_,x)=>({rows:x.recipients.map(({email})=>({email,signature:email,
    behindCurrent:email==="outdated"||(!available&&email==="ready"),unavailable:email==="missing"?[1]:[],documents:[{familyId:"fund",periodKey:email==="old"?"2025":"2026"}]}))}));
  const who={id:"test"}, people=["sent","copied","changed","blocked","missing","old","outdated","ready"].map(email=>({email}));
  await campaign.hold(who.id,parent.id,{waitForCurrent:true,minimum:{fund:"2026"}},people);
  assert.deepEqual(await campaign.notifications(who,[]),[]);
  available=true;
  parent.status="editing";
  assert.deepEqual(await campaign.notifications(who,[]),[]);
  parent.status="sending";
  assert.equal((await campaign.notifications(who,[])).length,1);
  parent.status="completed";
  const [task]=await campaign.notifications(who,[]);
  assert.equal(task.group,"Ready");
  assert.match(task.reasonLabel,/^1 ready/);
  await campaign.preference(who.id,{action:"later",id:task.id});
  assert.ok((await campaign.notifications(who,[]))[0].hiddenUntil>Date.now());
  assert.deepEqual(await campaign.notifications({id:"other"},[]),[]);
  const create=t.mock.method(service,"createBatch",async(_,input)=>input.recipients);
  const input={batchId:parent.id,token:task.id};
  await assert.rejects(campaign.resume(who,{...input,token:"old"}),/changed/);
  assert.deepEqual(await campaign.resume(who,input),[{email:"ready"}]);
  await assert.rejects(campaign.resume(who,input),/Already/);
  assert.equal(create.mock.callCount(),1);
  assert.deepEqual(await campaign.notifications(who,[]),[]);
});

test("resume acknowledges only seen bounces and queues only untouched remaining messages",async t=>{
  const batch={userId:"u",id:"batch",status:"paused",mode:"send",pauseReason:"bounces",warningLevel:"blocked"};
  const messages=Array.from({length:25},(_,i)=>({id:String(i),state:"sent",recipientEmail:i+"@example.test",
    bounceKind:i<5?"hard":""}));
  messages.push({id:"submitted",state:"submitted"},{id:"remaining",state:"send_scheduled"},
    {id:"manual",state:"send_scheduled",handledManuallyUtc:"today"},
    {id:"moved",state:"send_scheduled",retryBatchId:"other"});
  const jobs=[], who={id:"u"};
  t.mock.method(db,"getBatch",async()=>({...batch}));
  t.mock.method(db,"patchBatch",async(u,id,patch)=>Object.assign(batch,patch));
  t.mock.method(db,"listMessages",async()=>messages);
  t.mock.method(db,"audit",async()=>{});
  const {QueueClient}=require("@azure/storage-queue");
  const old=process.env.AZURE_STORAGE_CONNECTION_STRING;
  t.after(()=>{if(old===undefined)delete process.env.AZURE_STORAGE_CONNECTION_STRING;
    else process.env.AZURE_STORAGE_CONNECTION_STRING=old;});
  process.env.AZURE_STORAGE_CONNECTION_STRING="UseDevelopmentStorage=true";
  t.mock.method(QueueClient.prototype,"createIfNotExists",async()=>{});
  t.mock.method(QueueClient.prototype,"sendMessage",async text=>jobs.push(JSON.parse(Buffer.from(text,"base64"))));
  const resume=reviewedHardBounces=>service.control(who,{batchId:batch.id,action:"resume",reviewedHardBounces});
  await assert.rejects(resume(4),/bounce count changed/);
  assert.equal(batch.status,"paused");
  assert.equal(jobs.length,0);
  await resume(5);
  assert.equal(batch.status,"sending");
  assert.equal(batch.reviewedHardBounces,5);
  assert.deepEqual(jobs.map(j=>j.messageId),["remaining"]);
  await assert.rejects(resume(5),/not paused/);
  assert.equal(jobs.length,1);
});

test("today follow-up is due immediately, completion does not clear a later reminder",async t=>{
  const prefs=[],who={id:"user"};
  t.mock.method(db,"table",async()=>({listEntities:()=>prefs,upsertEntity:x=>prefs.push(x)}));
  const records=[0,1].map(i=>({rowKey:"reminder-"+i,advisorKey:"123",activityKind:"meeting",
    dueAt:new Date(Date.now()+i*86400000-5000).toISOString()}));
  t.mock.method(require("../shared/store"),"contactActivityTable",async()=>({listEntities:({queryOptions})=>{
    assert.match(queryOptions.filter,/PartitionKey eq 'user'/);return records;
  }}));
  const [today,later]=await campaign.notifications(who,[]);
  assert.ok(today.hiddenUntil<=Date.now());
  assert.ok(later.hiddenUntil>Date.now());
  await campaign.preference(who.id,{id:today.id,action:"dismiss"});
  assert.deepEqual(await campaign.notifications(who,[]),[later]);
  assert.equal(records.length,2);
});

test("platform alerts stay independent while earlier groups are in review",async t=>{
  const records=[], parent={id:"a",templateId:"t",templateVersion:1,status:"completed",mode:"send",name:"Trial"};
  const table={
    createEntity:async x=>records.push({...x,etag:"v1"}),
    upsertEntity:async x=>records.push(x),
    listEntities:({queryOptions:q})=>records.filter(x=>q.filter.includes("'"+x.partitionKey+"'")),
    updateEntity:async(x,mode,opts)=>{
      const row=records.find(r=>r.rowKey===x.rowKey);
      if(row.etag!==opts.etag) throw Error("lease conflict");
      Object.assign(row,x,{etag:"v2"});return {etag:"v2"};
    }
  };
  t.mock.method(require("../shared/store"),"contactActivityTable",async()=>({listEntities:()=>[]}));
  t.mock.method(db,"table",async()=>table);
  t.mock.method(db,"getOptional",async(_,user,k)=>records.find(x=>x.partitionKey===user&&x.rowKey===k));
  t.mock.method(db,"getBatch",async()=>parent);
  t.mock.method(db,"getTemplate",async()=>({version:1}));
  const who={id:"test"}, ready=new Set(["ubs"]);
  t.mock.method(db,"listMessages",async()=>[]);
  t.mock.method(service,"checkRecipients",async()=>({excluded:[]}));
  t.mock.method(suppress,"blockedAmong",async()=>new Set());
  t.mock.method(service,"previewMaterials",async(_,x)=>({rows:x.recipients.map(({email})=>({
    email,channel:email,signature:email,unavailable:ready.has(email)?[]:[1],documents:[]}))}));
  t.mock.method(service,"createBatch",async(_,input)=>{
    assert.deepEqual(input.held,[]);
    return input.recipients.map(r=>r.email);
  });
  await campaign.hold(who.id,parent.id,{},["ubs","ml","rj"].map(email=>({email})));
  const alerts=()=>campaign.notifications(who,[]);
  const review=a=>campaign.resume(who,{batchId:a.batchId,token:a.id});
  const [ubs]=await alerts();
  assert.match(ubs.reasonLabel,/UBS/);
  ready.add("ml");
  assert.equal((await alerts()).length,2);
  assert.deepEqual(await review(ubs),["ubs"]);
  ready.add("rj");
  const [ml,rj]=await alerts();
  assert.match(ml.reasonLabel,/Merrill/);
  assert.match(rj.reasonLabel,/Raymond James/);
  await assert.rejects(review(ubs),/changed|Already/);
  assert.deepEqual(await review(rj),["rj"]);
  assert.deepEqual(await review(ml),["ml"]);
  assert.deepEqual(await alerts(),[]);
});

test("material withdrawal surfaces in Attention while the rest of the batch sends",async()=>{
  const batch={id:"a",name:"Trial",materialHoldUtc:"2026-12-23T12:00:00Z",status:"sending",mode:"send"};
  const alerts=await require("../shared/email-engagement").batchAttention("user",{store:{listBatches:async()=>[batch]}});
  assert.equal(alerts[0].reason,"attachment_unavailable");
  assert.equal(alerts[0].batchId,batch.id);
});
