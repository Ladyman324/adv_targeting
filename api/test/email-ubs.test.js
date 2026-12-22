"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const u=require("../shared/ubs-commentary"),m=require("../shared/email-materials");
const policy={rules:[{domain:"ubs.com",channel:"ubs"}]};
const docs=["acv","lcv"].map(strategy=>({id:strategy,channel:"ubs",strategy,familyId:"eic-commentary",approved:true,periodKey:"2026-Q3",freshness:"current"}));
test("Automatic combines personal signals before falling back to team holdings or both",()=>{
 const book={individual:["lcv"],team:["acv"],interest:["lcv"]};
 const hits=new Map([["acv",{kind:"meeting",at:"2026-10-12"}]]);
 assert.deepEqual(u.select(book,hits).strategies,["acv","lcv"]);
 assert.equal(u.select({individual:["acv"],interest:["lcv"]}).choice,"both");
 assert.equal(u.select({interest:["lcv"]},hits).choice,"both");
 assert.equal(u.select({individual:["acv"],interest:["acv"],team:["lcv"]},hits).choice,"acv");
 assert.equal(u.select({team:["lcv"]},hits).choice,"acv");
 assert.equal(u.select({team:["lcv"]}).choice,"lcv");
 assert.equal(u.select({interest:["lcv"],team:["acv"]}).choice,"lcv");
 assert.equal(u.select({interest:["acv","lcv"]}).choice,"both");
 assert.equal(u.select({}).choice,"both");
 assert.equal(u.select(book,hits,"acv","lcv").choice,"acv");
 assert.equal(u.select(book,hits,null,"lcv").choice,"lcv");
});
test("Automatic checks tagged email even for an owner and retains the combined reset choice",async()=>{
 const email="test@ubs.com",r={contactId:"1",email};
 const entry={data:JSON.stringify({kind:"email",at:new Date(Date.now()-60000).toISOString(),
   attendees:[{kind:"contact",id:"1"}],products:["ACV"]})};
 const deps={holdings:{1:{individual:["lcv"]}},interests:{1:["lcv"]},
   activityStore:{contactActivityTable:async()=>({listEntities:()=>[entry]})}};
 const route=async()=> (await u.routes([r],["eic-commentary"],docs,policy,"auto",deps)).get(email);
 const automatic=await route();
 assert.equal(automatic.choice,"both");
 assert.match(automatic.reason,/Individual holdings.*ACV discussed in email.*ACT! Product Interest/);
 assert.deepEqual(m.resolveFamilies(docs,["eic-commentary"],email,policy,{strategies:r.materialStrategies}).documents.map(d=>d.id),["acv","lcv"]);
 r.ubsOverride="lcv";
 const custom=await route();
 assert.equal(custom.choice,"lcv");
 assert.equal(custom.defaultChoice,"both");
});
test("Logged email products qualify alongside meetings and connected calls during the last year",async()=>{
 const activity=(kind,result,products,at="2026-10-12")=>({data:JSON.stringify({kind,result,products,at,attendees:[{kind:"contact",id:"1"}]})});
 const entries=[activity("meeting","",["EICIX","ACV"]),activity("call","voicemail",["LCV"]),activity("meeting","",["LCV"],"2025-12-01"),activity("email","",[])];
 const read=()=>u.recent({listEntities:()=>entries},new Set(["1"]),new Date("2026-12-15"));
 assert.deepEqual([...(await read()).get("1").keys()],["acv"]);
 entries.push(activity("email","",["LCV"]));
 assert.equal((await read()).get("1").get("lcv").kind,"email");
 entries.push(activity("call","connected",["LCV"]));
 assert.equal(u.select({},(await read()).get("1")).choice,"both");
});
test("UBS partial coverage, mixed periods and override",async()=>{
 const resolve=(d,strategies)=>m.resolveFamilies(d,["eic-commentary"],"sales@ubs.com",policy,{strategies});
 assert.throws(()=>resolve(docs.slice(0,1),[]),/LCV/);
 assert.throws(()=>resolve([docs[0],{...docs[1],periodKey:"2026-Q2"}],[]),/different periods/);
 assert.equal(resolve(docs.slice(0,1),["acv"]).documents.length,1);
 assert.equal(m.materialAvailability(docs.slice(0,1))["eic-commentary"].ubs.status,"partial");
 const svc=require("../shared/email-service");
 const rows=[{contactId:"1",email:"a@ubs.com"},{contactId:"2",email:"b@ubs.com"},{contactId:"3",email:"c@ubs.com",ubsOverride:"acv"}];
 const deps={store:{listDocuments:async()=>docs.slice(0,1),materialRoutes:async()=>policy},holdings:{"1":{individual:["acv"]}},activityStore:{contactActivityTable:async()=>({listEntities:()=>[]})}};
 const result=await svc.previewMaterials({}, {materialFamilyIds:["eic-commentary"],recipients:rows},deps);
 assert.deepEqual(result.rows.map(r=>r.commentary.choice),["acv","both","acv"]);
 assert.deepEqual(result.rows.map(r=>r.unavailable.length),[0,1,0]);
});

test("History library exposes only approved published templates even to admins",async t=>{
 const base=require("../shared/store"),store=require("../shared/email-store");
 const handler=require("../email/index");
 t.mock.method(base,"identity",()=>({id:"test",roles:["administrator"]}));
 const live={id:"live",name:"Live",published:true,status:"approved",images:[]};
 t.mock.method(store,"listTemplates",async()=>[live,{...live,id:"draft",published:false},{...live,id:"retired",status:"retired"}]);
 const ctx={log:{error(){}}};
 await handler(ctx,{method:"GET",query:{op:"browse_templates"}});
 assert.equal(ctx.res.status,200);
 assert.deepEqual(JSON.parse(ctx.res.body).templates.map(t=>t.id),["live"]);
});

test("SMA series route independently of firm, retain pinned editions, and respect missing versions",async()=>{
  const docs=["generic","ubs","rj","mswm","ml"].flatMap(channel=>["fact-sheet","presentation"].flatMap(kind=>
    ["acv","lcv"].map(s=>({channel,id:channel+s+kind,familyId:"eic-"+s+"-"+kind,strategy:"general",approved:true}))));
  const rules=["ubs","rj","mswm","ml"].map(channel=>({channel,domain:channel+".example"}));
  const deps={store:{listDocuments:async()=>docs,materialRoutes:async()=>({rules})},
    holdings:{1:{individual:["acv"]},2:{team:["lcv"]}},activityStore:{contactActivityTable:async()=>({listEntities:()=>[]})}};
  const recipients=["generic","ubs","rj","mswm","ml"].map((channel,i)=>({contactId:String(i+1),email:"a@"+channel+".example",ubsOverride:i>=3?"acv":undefined}));
  const result=await require("../shared/email-service").previewMaterials({}, {materialFamilyIds:["eic-fact-sheet","eic-presentation"],recipients},deps);
  assert.deepEqual(result.rows.map(r=>r.documents.map(d=>d.strategy)),[["acv","acv"],["lcv","lcv"],["acv","lcv","acv","lcv"],["acv","acv"],["acv","acv"]]);
  const prior=docs.find(d=>d.id==="genericacvpresentation");
  prior.periodKey="2026-Q2";
  docs.find(d=>d.id==="ubsacvpresentation").periodKey="2026-Q3";
  const older=await require("../shared/email-service").previewMaterials({}, {materialFamilyIds:["eic-presentation"],recipients:recipients.slice(0,1)},deps);
  assert.equal(older.rows[0].behindCurrent,true);
  assert.equal(m.resolveFamilies(docs,["eic-acv-presentation"],"a@generic.example",{rules}).documents[0].id,"genericacvpresentation");
  assert.throws(()=>m.resolveFamilies(docs.filter(d=>d.id!=="genericlcvpresentation"),["eic-presentation"],"a@generic.example",{rules}),/LCV/);
});
test("Merrill accepts ACV and Case for Value, including for CCs and old batches",()=>{
  const addresses=["a@ml.com","a@bofa.com","a@sub.merrill.com"];
  const doc={id:"case",familyId:"eic-the-case-for-value-vs-growth",channel:"ml",strategy:"general"};
  for(const email of addresses){
    assert.equal(m.resolveFamilies([doc],[doc.familyId],email,{}).documents[0].id,doc.id);
    const update={...doc,familyId:"eic-update-positioning"};
    assert.equal(m.resolveFamilies([update],[update.familyId],email,{}).documents[0].strategy,"acv");
    for(const bad of [{...update,strategy:"lcv"},{...doc,name:"LCV"},{...doc,channel:"generic"},{...doc,familyId:"case"},{...doc,strategy:"combined"},{...doc,familyId:"eic-lcv-fact-sheet"}]){
      assert.throws(()=>m.checkMerrill({recipientEmail:"a@example.org",teammateCc:[email]},[bad],{}),/Merrill/);
      assert.throws(()=>m.resolveFamilies([bad],[bad.familyId],email,{}),/Merrill/);
    }
  }
});

test("Case for Value is strategy-neutral but approval editions stay separate even when another platform is newer",()=>{
  const familyId="eic-the-case-for-value-vs-growth";
  const docs=["generic","ubs","ml","mswm","rj"].map(channel=>({
    familyId,id:channel,channel,strategy:"general",periodKind:"month",approved:true,
    periodKey:channel==="ml"?"2026-10":"2026-11",genericFallbackChannels:channel==="generic"?["ml","ubs","mswm","rj"]:[]
  }));
  const policy={rules:docs.slice(1).map(d=>({domain:d.channel+".example",channel:d.channel}))};
  for(const doc of docs.slice(1)){
    const resolve=(catalog,strategies)=>m.resolveFamilies(catalog,[familyId],"rep@"+doc.channel+".example",policy,{strategies});
    for(const strategies of [["acv"],["lcv"],["acv","lcv"],[]])
      assert.deepEqual(resolve(docs,strategies).documents.map(d=>d.id),[doc.id]);
    assert.throws(()=>resolve(docs.filter(d=>d!==doc),[]),e=>e.code==="material_variant_unavailable");
  }
});

test("New Edward Jones messages are ACV only, existing messages retain both",async()=>{
 const email="test@edwardjones.com";
 const pair=docs.map(d=>({...d,channel:"generic",familyId:"eic-"+d.strategy+"-fact-sheet",strategy:"general"}));
 const limit=m.platformLimit(email,"",policy);
 assert.equal(limit.only,"acv");
 assert.equal(m.platformLimit("test@example.com","Edward D. Jones & Co.",policy).only,"acv");
 assert.equal(m.platformLimit("test@notedwardjones.com","",policy),null);
 const r={contactId:"1",email};
 await u.routes([r],["eic-fact-sheet"],pair,policy,"auto",{holdings:{1:{individual:["lcv"]}}});
 assert.deepEqual(r.materialStrategies,["acv"]);
 const old={recipientEmail:email};
 m.checkMerrill(old,pair,policy);
 m.checkMerrill({...old,routing:{limit}},[pair[0]],policy);
 m.checkStrategy(limit,[{strategy:"general",channel:"generic",familyId:"general"}]);
 assert.throws(()=>m.checkMerrill({...old,routing:{limit}},pair,policy),/ACV only/);
 assert.throws(()=>m.checkMerrill({recipientEmail:"a@test.com",teammateCc:[email],routing:{}},pair,policy),/ACV only/);
 assert.throws(()=>m.checkStrategy(limit,[{strategy:"combined"}]),/ACV only/);
});
test("Template defaults, recipient overrides and restrictive platform policy",async()=>{
 const r={contactId:"1",email:"a@ubs.com",ubsOverride:"acv"};
 const decision=(await u.routes([r],["eic-commentary"],docs,policy,"lcv",{holdings:{}})).get(r.email);
 assert.equal(decision.choice,"acv");
 assert.equal(decision.defaultChoice,"lcv");
 const restricted=m.validateRoutes({...policy,strategyLimits:{ubs:"lcv"}});
 assert.equal(m.platformLimit(r.email,"",restricted).only,"lcv");
 assert.throws(()=>m.validateRoutes({...policy,strategyLimits:{ml:"both"}}));
});
