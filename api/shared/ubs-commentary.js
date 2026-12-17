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
  if(mode==="both")return result(codes,"Template setting");
  if(book?.individual?.length)return result(book.individual,"Individual holdings");
  if(discussions?.size)return result(codes.filter(s=>discussions.has(s)),[...discussions].sort().map(([s,a])=>
    s.toUpperCase()+" discussed in "+a.kind+" on "+new Date(a.at).toLocaleDateString("en-US",{timeZone:"America/New_York"})).join(" · "));
  if(book?.team?.length)return result(book.team,"Team holdings");
  return result(codes,"No qualifying holdings or recent ACV/LCV discussions");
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
    if(!(at>=since&&at<=now)||!(a.kind==="meeting"||a.kind==="call"&&a.result==="connected"))continue;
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
let books;
async function routes(rows,families,docs,policy,mode,deps={}){
  const result=new Map();
  const paired=families.some(materials.paired);
  const commentary=families.some(f=>materials.quarterly(f,docs));
  if(!paired&&!commentary)return result;
  const targets=rows.filter(r=>{
    const channel=materials.resolveChannel(r.email,policy);
    return channel==="ubs" || (paired && channel!=="ml");
  });
  const modeFor=r=>commentary&&materials.resolveChannel(r.email,policy)==="ubs"?mode:"auto";
  if(!targets.length)return result;
  const holdings=deps.holdings || (books??=require("./act_contacts.json").commentary_holdings);
  if(!holdings)throw Object.assign(new Error("Refresh the advisor holdings before selecting SMA materials."),{statusCode:409});
  const keys=new Set(targets.filter(r=>modeFor(r)!=="both"&&!choice(r.ubsOverride)&&!holdings[r.contactId]?.individual).map(r=>r.contactId).filter(Boolean));
  const hits=keys.size?await recent(await (deps.activityStore||require("./store")).contactActivityTable(),keys):new Map();
  for(const r of targets){
    const decision=select(holdings[r.contactId],hits.get(r.contactId),r.ubsOverride,modeFor(r));
    result.set(r.email,decision);
    r.materialStrategies=decision.strategies;
  }
  return result;
}
module.exports={choice,select,recent,routes};
