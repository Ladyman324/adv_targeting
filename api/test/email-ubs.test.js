"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const u=require("../shared/ubs-commentary"),m=require("../shared/email-materials");
const policy={rules:[{domain:"ubs.com",channel:"ubs"}]};
const docs=["acv","lcv"].map(strategy=>({id:strategy,channel:"ubs",strategy,familyId:"eic-commentary",approved:true,periodKey:"2026-Q3",freshness:"current"}));
test("UBS precedence and overrides ignore ACT Interest",()=>{
 const book={individual:["lcv"],team:["acv"],interest:"All Cap"};
 const hits=new Map([["acv",{kind:"meeting",at:"2026-10-12"}]]);
 assert.equal(u.select(book,hits).choice,"lcv");
 assert.equal(u.select({team:["lcv"]},hits).choice,"acv");
 assert.equal(u.select({team:["lcv"]}).choice,"lcv");
 assert.equal(u.select({interest:"Large"}).choice,"both");
 assert.equal(u.select(book,hits,"acv").choice,"acv");
 assert.equal(u.select(book,hits,null,"both").choice,"both");
});
test("UBS counts attended meetings and connected calls in past year only",async()=>{
 const activity=(kind,result,products,at="2026-10-12")=>({data:JSON.stringify({kind,result,products,at,attendees:[{kind:"contact",id:"1"}]})});
 const entries=[activity("meeting","",["EICIX","ACV"]),activity("call","voicemail",["LCV"]),activity("meeting","",["LCV"],"2025-12-01"),activity("email","",["LCV"])];
 const read=()=>u.recent({listEntities:()=>entries},new Set(["1"]),new Date("2026-12-15"));
 assert.deepEqual([...(await read()).get("1").keys()],["acv"]);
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
