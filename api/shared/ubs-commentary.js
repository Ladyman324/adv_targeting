"use strict";
const materials=require("./email-materials");
const codes=["acv","lcv"];
const variants={acv:["acv"],lcv:["lcv"],both:codes};
function choice(value){
  return Object.hasOwn(variants,value) ? variants[value] : null;
}
function select(book, discussions, override, mode){
  const result=(strategies,reason)=>({strategies,reason,choice:strategies.length===2?"both":strategies[0]});
  if(choice(override))return result(choice(override),"Selected for this recipient");
  if(choice(mode))return result(choice(mode),"Material selection");
  // Personal signals are additive. Team holdings are only a fallback.
  const selected=new Set(), reasons=[];
  function include(values,label){
    const matched=codes.filter(code=>Array.isArray(values)&&values.includes(code));
    if(!matched.length)return;
    matched.forEach(code=>selected.add(code));
    reasons.push(label+" ("+matched.join(" + ").toUpperCase()+")");
  }
  include(book?.individual,"Individual holdings");
  for(const code of codes){
    const activity=discussions?.get(code);
    if(!activity)continue;
    selected.add(code);
    reasons.push(code.toUpperCase()+" discussed in "+activity.kind+" on "+
      new Date(activity.at).toLocaleDateString("en-US",{timeZone:"America/New_York"}));
  }
  include(book?.interest,"ACT! Product Interest");
  if(!selected.size)include(book?.team,"Team holdings");
  if(!selected.size)return result(codes,"No ACV or LCV holdings or interest recorded");
  return result(codes.filter(code=>selected.has(code)),reasons.join(" \u00b7 "));
}
async function recent(client,keys,now=new Date()){
  const since=new Date(now);
  since.setUTCFullYear(now.getUTCFullYear()-1);
  if(since.getUTCMonth()!==now.getUTCMonth())since.setUTCDate(0);
  const cutoff=new Date(+since-86400000);
  const {odata}=require("@azure/data-tables");
  const filter=odata`RowKey ge ${"activity-"} and RowKey lt ${"activity."} and Timestamp ge ${cutoff}`;
  const hits=new Map();
  for await(const row of client.listEntities({queryOptions:{filter,select:["data"]}})){
    const a=JSON.parse(row.data);
    const at=Date.parse(a.at);
    if(!(at>=since&&at<=now)||!(a.kind==="meeting"||a.kind==="email"||a.kind==="call"&&a.result==="connected"))continue;
    for(const p of a.attendees||[]){
      if(p.kind!=="contact"||!keys.has(p.id))continue;
      for(const s of codes){
        if(!a.products?.includes(s.toUpperCase()))continue;
        if(!hits.has(p.id))hits.set(p.id,new Map());
        const entry=hits.get(p.id);
        if(!entry.has(s)||Date.parse(entry.get(s).at)<at)entry.set(s,{kind:a.kind,at:a.at});
      }
    }
  }
  return hits;
}
let lookup;
async function routes(rows,families,docs,policy,mode,deps={}){
  const result=new Map();
  const paired=families.some(materials.paired);
  const commentary=families.some(f=>materials.quarterly(f,docs));
  if(!paired&&!commentary)return result;
  const targets=rows.filter(r=>{
    const channel=materials.resolveChannel(r.email,policy);
    return channel==="ubs" || (paired && channel!=="ml");
  });
  const modeFor=r=>paired || commentary&&materials.resolveChannel(r.email,policy)==="ubs"?mode:"auto";
  if(!targets.length)return result;
  const data=deps.holdings?{}:(lookup??=require("./act_contacts.json"));
  const holdings=deps.holdings || data.commentary_holdings;
  const interests=deps.interests || data.product_interests || {};
  if(!holdings)throw Object.assign(new Error("Refresh the advisor holdings before selecting SMA materials."),{statusCode:409});
  const keys=new Set(targets.filter(r=>!choice(modeFor(r))&&!materials.platformLimit(r.email,r.firm,policy)).map(r=>r.contactId).filter(Boolean));
  const hits=keys.size?await recent(await (deps.activityStore||require("./store")).contactActivityTable(),keys):new Map();
  for(const r of targets){
    const limit=materials.platformLimit(r.email,r.firm,policy);
    const book={...holdings[r.contactId],interest:interests[r.contactId]};
    const base=select(book,hits.get(r.contactId),null,modeFor(r));
    if(limit&&!choice(modeFor(r))) Object.assign(base,{choice:limit.only,strategies:[limit.only],reason:limit.label+" approval"});
    const decision=choice(r.ubsOverride)?select(book,null,r.ubsOverride):{...base};
    decision.defaultChoice=base.choice;
    decision.defaultReason=base.reason;
    if(limit) decision.limit=limit.only;
    result.set(r.email,decision);
    r.materialStrategies=decision.strategies;
  }
  return result;
}
module.exports={choice,select,recent,routes};
