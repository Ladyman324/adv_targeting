"use strict";
const crypto=require("node:crypto"), zlib=require("node:zlib");
const addresses=require("./act-address-review"), core=require("./email-core");
const phoneDigits=value=>String(value||"").replace(/\D/g,"").replace(/^1(?=\d{10}$)/,"");
const samePhone=(a,b)=>/^\d{10}$/.test(phoneDigits(a))&&phoneDigits(a)===phoneDigits(b);
const phoneField=k=>["businessPhone","mobilePhone","2nd_phone"].includes(k);
const norm=x=>String(x||"").trim().toLowerCase();
const words=x=>norm(x).replace(/[^a-z0-9]+/g," ").trim();
const hash=x=>crypto.createHash("sha256").update(JSON.stringify(x)).digest("hex");
const fail=(message,statusCode=409)=>{throw Object.assign(Error(message),{statusCode,addressReviewSafe:true});};
const unpack=s=>JSON.parse(zlib.gunzipSync(Buffer.from(s,"base64")));
const custom=["2nd_phone","user5","product_interest","comments"];
const limits={"2nd_phone":30,firstName:40,lastName:60,salutation:40,department:128,jobTitle:80,
  businessPhone:30,mobilePhone:30,businessExtension:10,emailAddress:254,website:250,
  comments:100,product_interest:20,user5:40};
const admin=who=>who.roles?.some(r=>["administrator","emailadministrator"].includes(norm(r)));
const keyOf=id=>"act-"+crypto.createHash("sha256").update(norm(id)).digest("hex").slice(0,26);
const readFields=r=>Object.fromEntries([...Object.keys(limits),"businessAddress"].map(k=>[k,
  k==="businessAddress"?addresses.clean(r[k]):String((custom.includes(k)?r.customFields?.[k]:r[k])||"")]));
const lists={user5:"1cf5b0d5-ad5f-4737-aa07-f15c7d3bcafa",product_interest:"4b857079-a6ac-4f77-8207-314b6c031610"};
async function options(act,key){
  const result={};
  await Promise.all(Object.entries(lists).map(async ([k,id])=>{
    const data=await act.qualityRequest(key,"GET","api/metadata/drop-down/lists/"+id+"/items");
    result[k]=(Array.isArray(data)?data:data.value).map(i=>[i.value,i.description||i.value]);
  }));
  return result;
}
async function find(act,key,filter){
  const data=await act.qualityRequest(key,"GET","api/contacts?"+new URLSearchParams({$top:"2",$filter:filter}));
  const rows=Array.isArray(data)?data:data?.value;
  if(!Array.isArray(rows)) fail("ACT! could not check for duplicate contacts.");
  return rows;
}
async function apply(who,key,record,fields,act,creating=false){
  const next={...record,customFields:{...record.customFields}};
  if(!fields || typeof fields!=="object" || Array.isArray(fields)) fail("Check the fields.",400);
  for(const [k,raw] of Object.entries(fields)){
    if(k==="businessAddress"){
      const a=addresses.clean(raw);
      if(!addresses.usable(a) || Object.values(a).some(x=>x.length>100))fail("Enter a full US business address.");
      next.businessAddress={...record.businessAddress,...a,latitude:null,longitude:null};
      continue;
    }
    if(!Object.hasOwn(limits,k)||typeof raw!=="string"||raw.length>limits[k]||/[\x00-\x1f]/.test(raw))
      fail("Check the field length and format.",400);
    let value=raw.trim();
    if(["firstName","lastName"].includes(k)&&!value)fail("First and last names are required.");
    if(k==="emailAddress"){
      value=norm(value);
      if(record.isUser || /@eicatlanta\.com$/.test(norm(record.emailAddress)) || /@eicatlanta\.com$/.test(value))
        fail("Employee email addresses are read-only in Advisor Map.",403);
      if(creating && value!==norm(record.emailAddress))fail("Use the approved address when adding a contact.");
      if(!core.validEmail(value)||!core.isExternal(value)) fail("Enter a valid external email.");
      const literal="'"+value.replace(/'/g,"''")+"'";
      const hits=await find(act,key,["EmailAddress","AltEmailAddress","PersonalEmailAddress"].map(f=>f+" eq "+literal).join(" or "));
      if(hits.some(r=>norm(r.id)!==norm(record.id)))fail("Another ACT! contact uses that address.");
    }
    if(k==="website" && value && !/^https?:\/\/[^/\s]+/i.test(value))fail("Use a complete website URL.");
    if((k.endsWith("Phone")||k==="2nd_phone")&&value){
      value=value.replace(/\D/g,"").replace(/^1(?=\d{10}$)/,"");
      if(value.length!==10)fail("Use a ten-digit phone number.");
    }
    if(lists[k]&&value){
      const rows=(await options(act,key))[k];
      if((k==="user5"?[value]:value.split(";")).some(v=>!rows.some(([code])=>code===v)))fail("Choose a current ACT! option.");
    }
    (custom.includes(k)?next.customFields:next)[k]=value;
  }
  if("firstName" in fields||"lastName" in fields)
    next.fullName=[next.namePrefix,next.firstName,next.middleName,next.lastName,next.nameSuffix].filter(Boolean).join(" ");
  return next;
}
function suggest(index,record,query="",limit=3,exact="",roster=""){
  const q=words(query),surname=words(record.lastName),given=[record.firstName,record.salutation].map(words).filter(Boolean);
  const firm=words(record.company),city=words(record.businessAddress?.city),email=norm(record.emailAddress);
  const phone=String(record.businessPhone||"").replace(/\D/g,"").slice(-10);
  const results=[];
  for(const crd in index){
    const [name,company,town,state,d={}]=index[crd];
    if(q && !(crd+" "+words([name,company,town,state].join(" "))).includes(q))continue;
    if(!q && crd!==exact && !norm(name).includes(surname) && !(email && email===norm(d.emailAddress)) &&
       !(phone && d.businessPhone && String(d.businessPhone).replace(/\D/g,"").endsWith(phone)))continue;
    const parts=words(name).split(" "), reasons=[];
    let score=0;
    const add=(test,n,label)=>{if(test){score+=n;reasons.push(label);}};
    add(crd===exact,50,"Unique ACT! and map email");
    if(email&&email===norm(d.emailAddress)){
      add(crd===roster,80,"Unique ACT! and firm roster email");
      add(crd!==roster,9,"Roster email");
    }
    add(d.direct&&phone.length===10&&String(d.businessPhone||"").replace(/\D/g,"").endsWith(phone),6,"Direct phone");
    add(surname&&parts.includes(surname),3,"Last name");
    add(given.some(v=>parts.includes(v)),2,"First name or salutation");
    add(firm&&words(company)&&(words(company).startsWith(firm)||firm.startsWith(words(company))),3,"Firm");
    add(city&&city===words(town),2,"City");
    if(!q && score<7)continue;
    results.push({crd,name,company,town,state,reasons,score:score+(crd===q?100:0),strong:score>=10&&reasons.includes("Last name")&&reasons.includes("First name or salutation")});
  }
  results.sort((a,b)=>b.score-a.score||a.name.localeCompare(b.name));
  return {total:results.length,items:results.slice(0,limit).map(m=>({...m,details:index[m.crd][4]||{}}))};
}
function emailHints(lookup){
  const hints=new Map();
  for(const [crd,route] of Object.entries(lookup.activity_contacts||{})){
    if(route.id&&route.email)hints.set(keyOf(route.id),{crd,email:norm(route.email)});
  }
  return hints;
}
function discrepancies(book){
  return (book.discrepancies||[]).map(({code,copies})=>{
    const values=copies.map(c=>c.amounts[0]);
    const spread=Math.max(...values)-Math.min(...values);
    // Only account allocations affect the review fingerprint, never edit dates.
    const key=hash([code,[...new Set(copies.map(c=>JSON.stringify(c.amounts)))].sort()]);
    return {key,code,spread,copies:copies.map(c=>({...c,name:book.people[c.key]?.[1]||"Restricted contact"}))};
  }).sort((a,b)=>b.spread-a.spread);
}
function report(book,lookup,filter={}){
  const hints=emailHints(lookup);
  const linkedIds=new Set(Object.values(lookup.contacts).map(keyOf));
  const contacts=new Map(), totals=[0,0,0], buckets={};
  const amount=v=>v.reduce((n,x,i)=>n+(!filter.product||["ACV","LCV","EICIX","MCV"][i]===filter.product?Math.round(x*100):0),0);
  for(const [raw,shown,linked,ids] of book.accounts){
    const available=ids.filter(id=>book.people[id]);
    const chosen=available.filter(id=>{const r=book.people[id];return (!filter.owner||filter.owner===r[3])&&(!filter.firm||filter.firm===r[2]);});
    if(!chosen.length&&(filter.owner||filter.firm))continue;
    const source=amount(raw),map=amount(shown);
    totals[0]+=source;totals[1]+=map;if(linked)totals[2]+=map;
    const group=linked?"CRD linked":shown.length?"ACT! only":"Off map";
    buckets[group]=(buckets[group]||0)+source;
    for(const key of chosen){
      const row=contacts.get(key)||{value:0,gap:0,shared:0,linked:0};
      row.value+=source;row.gap+=source-map;row.linked+=linked?map:0;
      if(ids.length>1)row.shared++;
      contacts.set(key,row);
    }
  }
  const rows=[];
  for(const [key,[,name,firm,owner,crd,email,city,state,stale]] of Object.entries(book.people)){
    if((filter.owner&&owner!==filter.owner)||(filter.firm&&firm!==filter.firm))continue;
    const a=contacts.get(key)||{};
    const reason=stale?"Stale attribution":!crd?"Missing CRD":!linkedIds.has(key)?"Review identity":a.gap?"Check placement":"Linked";
    const hint=hints.get(key);
    const exact=!crd && hint?.email===norm(email)?hint.crd:"";
    const roster=!crd && lookup.quality_roster_matches?.[norm(email)]||"";
    const conflict=!!(roster && exact && roster!==exact);
    rows.push({key,name,firm,owner,crd,email,city,state,reason,exact:conflict?"":roster||exact,roster,conflict,...a});
  }
  return {totals,buckets,source:book.source,asOf:book.asOf,rows:rows.sort((a,b)=>(b.gap||0)-(a.gap||0)||(b.value||0)-(a.value||0))};
}

const statuses=["Open","Researching","Needs research","No match","Stale attribution","Corrected","Reviewed"];
// Only the server's published ACT! match can be reviewed. Never accept a supplied
// contact UUID or email. A staff link belongs to Map, not the ACT! user profile.
async function decision(journal,key,route){
  if(!route?.id||!route.email||!journal.table)return null;
  let saved;
  try{saved=await (await journal.table()).getEntity("advisor-match",key);}
  catch(e){if(e.statusCode===404)return null;throw e;}
  return saved?.binding===hash([key,norm(route.id),norm(route.email)])?saved:null;
}
async function reviewMatch(lookup,act,journal,who,input){
  const key=input.key,route=lookup.activity_contacts?.[key];
  const elevated=!!admin(who);
  const deciding=input.quality==="decideMatch";
  if(deciding && !elevated)fail("An administrator must confirm this link.",403);
  if(!/^\d{3,12}$/.test(key)||!route?.id||!route.email||lookup.contacts?.[key])
    fail("No unique email match is available. Flag this advisor for administrator review.");
  if(Object.keys(input).some(k=>!["key","quality","revision","decision","confirmed"].includes(k)))
    fail("No contact fields can be edited during a match review.",400);
  const row=require("./advisor-teams").directory(lookup).people[key];
  if(!row)fail("Advisor unavailable. Refresh the map.");
  const id=route.id,email=norm(route.email),path="api/contacts/"+encodeURIComponent(id);
  const read=async()=>{
    const r=await act.qualityRequest(key,"GET",path);
    if(!r||norm(r.id)!==norm(id)||r.isPrivate||r.isActive===false)
      fail("This ACT! contact is unavailable for review.");
    return r;
  };
  async function compare(){
    const r=await read(),staff=!!r.isUser||email.endsWith("@eicatlanta.com");
    const crd=String(r.customFields?.crd||"").trim();
    const prior=await decision(journal,key,route);
    let reason="";
    if(norm(r.emailAddress)!==email)reason="The primary email in ACT! has changed.";
    else if(staff&&(!r.isUser||!email.endsWith("@eicatlanta.com")))reason="The ACT! user and EIC email could not be verified together.";
    else if(crd&&crd!==key)reason="ACT! already has a different CRD.";
    else if(Object.entries(lookup.contacts||{}).some(([other,v])=>other!==key&&norm(v)===norm(id))||
      Object.entries(lookup.activity_contacts||{}).some(([other,v])=>other!==key&&(norm(v.id)===norm(id)||norm(v.email)===email)))
      reason="More than one advisor is associated with this ACT! contact or email.";
    if(!reason){
      const hits=await find(act,key,"EmailAddress eq '"+email.replace(/'/g,"''")+"' or customFields/crd eq "+key);
      if(hits.length!==1||norm(hits[0].id)!==norm(id))reason="ACT! could not verify a unique contact for this email and CRD.";
    }
    const confirmed=prior?.state==="confirmed"&&!reason&&(staff||crd===key);
    const map={name:row[0],company:row[1],office:[row[2],row[3]].filter(Boolean).join(", "),email,crd:key};
    const contact={name:r.fullName||[r.firstName,r.lastName].filter(Boolean).join(" "),company:r.company,
      office:[r.businessAddress?.city,r.businessAddress?.state].filter(Boolean).join(", "),email:r.emailAddress,crd};
    return {r,view:{map,contact,staff,admin:elevated,reason,confirmed,rejected:prior?.state==="rejected",
      revision:hash([key,map,r,prior?.at||""])}};
  }
  if(!elevated)return {admin:false,reason:"An administrator can review this match. Flag it to request a review."};
  if(!deciding)return (await compare()).view;
  if(!["confirm","reject"].includes(input.decision)||input.confirmed!==true)fail("Confirm your decision.",400);
  return journal.lock("create-"+key,()=>journal.lock(id,async()=>{
    const {r,view}=await compare();
    if(view.revision!==input.revision)fail("This match changed. Reopen it before confirming.");
    const yes=input.decision==="confirm";
    if(yes&&view.reason)fail(view.reason);
    const db=await journal.table(),at=new Date().toISOString();
    const writeCrd=yes&&!view.staff&&!view.contact.crd;
    const audit=await journal.begin({contactId:id,actorId:who.id,actorName:who.name,
      action:yes?"confirm_match":"reject_match",link:key,fields:writeCrd?["crd"]:[],before:view.revision});
    try{
      if(writeCrd){
        if(hash(await read())!==hash(r))fail("The ACT! contact changed. Reopen it.");
        await act.qualityRequest(key,"PUT",path,{...r,customFields:{...r.customFields,crd:Number(key)}});
        const saved=await read();
        if(String(saved.customFields?.crd)!==key||norm(saved.emailAddress)!==email)fail("ACT! did not verify this link.");
      }
      if(!yes)await db.upsertEntity({partitionKey:"advisor-flags",rowKey:"match-"+key,advisor:key,actor:who.name,
        name:view.map.name,firm:view.map.company||"",fields:"ACT! or CRD match",note:"Administrator rejected this email match.",at,state:"Open"},"Replace");
      await db.upsertEntity({partitionKey:"advisor-match",rowKey:key,binding:hash([key,norm(id),email]),
        actor:who.name,at,state:yes?"confirmed":"rejected",staff:view.staff},"Replace");
      await journal.finish(audit,"verified");
      return {confirmed:yes,staff:view.staff,rejected:!yes};
    }catch(e){await journal.finish(audit,"needs-review").catch(()=>{});throw e;}
  }));
}
let book,index;
function service(lookup,act,journal){
  const getBook=()=>book||=(lookup.quality?unpack(lookup.quality):fail("Run the ACT! data refresh to enable reconciliation."));
  const getIndex=()=>index||=(lookup.quality_candidates?require("./advisor-teams").directory(lookup).people:fail("Roster comparisons need the next data refresh."));
  const read=async(key,id)=>{
    const record=await act.qualityRequest(key,"GET","api/contacts/"+encodeURIComponent(id));
    if(!id || norm(record?.id)!==norm(id)||record.isPrivate||record.isUser)fail("This record requires ACT! review.");
    return record;
  };
  return async(who,input)=>{
    const {quality:op,key}=input, elevated=admin(who);
    if(!who.id||who.dev)fail("Sign in first.",401);
    if(op==="updates"){
      const db=await journal.table(),changes={};
      const tag="overlay-"+lookup.identity_manifest_hash;
      if(!/^overlay-[a-f0-9]{64}$/i.test(tag))return {changes};
      for await(const r of db.listEntities({queryOptions:{filter:"PartitionKey eq '"+tag+"'"}})){
        if(!lookup.contacts[r.rowKey]&&!lookup.crm_contact_ids[r.rowKey])continue;
        const fields={};
        for(const k of [...Object.keys(limits),"businessAddress","direct"])if(!custom.includes(k)&&r[k])fields[k]=JSON.parse(r[k]);
        changes[r.rowKey]=fields;
      }
      if(input.internalView||!lookup.team_directory)return {changes};
      const roster=require("./advisor-teams").view(lookup,changes).update();
      const teams={};
      for(const [id,team] of Object.entries(roster)){
        if(team)teams[team.key]=team;
        (changes[id]??={}).liveKey=team?.key||null;
      }
      return {changes,teams};
    }
    if(op==="flag"){
      const allowed=["Email","Phone","Address","Firm or team","Name or title","ACT! or CRD match","Assets","Other"];
      const fields=[...new Set(Array.isArray(input.fields)?input.fields:[])];
      const note=String(input.note||"").trim();
      if(!fields.length&&!note)fail("Select an item or add a note.",400);
      if(note.length>1000||fields.some(v=>!allowed.includes(v)))fail("Check the fields and note.",400);
      if(typeof key!=="string"||!/^([0-9]{1,12}|act-[a-f0-9]{26})$/.test(key))fail("Invalid advisor.",400);
      const crm=key.startsWith("act-");
      const row=crm?getBook().people[key]:getIndex()[key];
      if(!row)fail("Contact unavailable. Refresh the map and try again.");
      const db=await journal.table();
      const rowKey=hash([who.id,key,fields.slice().sort(),note,input.requestId]);
      const entity={partitionKey:"advisor-flags",rowKey,advisor:key,actor:who.name,
        name:row[crm?1:0],firm:row[crm?2:1]||"",fields:fields.join(", "),note,
        at:new Date().toISOString(),state:"Open"};
      try{await db.createEntity(entity);}catch(e){if(e.statusCode!==409)throw e;}
      return {saved:true};
    }
    if(["report","review","sync","flags","resolveFlag","accounts","reviewAccount"].includes(op)&&!elevated)fail("Administrator access required.",403);
    if(op==="accounts"||op==="reviewAccount"){
      const rows=discrepancies(getBook()),db=await journal.table();
      if(op==="accounts"){
        const states=new Map();
        for await(const r of db.listEntities({queryOptions:{filter:"PartitionKey eq 'quality-accounts'"}}))
          states.set(r.rowKey,{reviewed:r.reviewed,by:r.actor,at:r.at,etag:r.etag});
        return {rows:rows.map(r=>({...r,...states.get(r.key)}))};
      }
      if(!rows.some(r=>r.key===key)||typeof input.reviewed!=="boolean"||input.etag==="*")fail("Refresh discrepancies.");
      const record={partitionKey:"quality-accounts",rowKey:key,actor:who.name,at:new Date().toISOString(),reviewed:input.reviewed};
      if(input.etag)await db.updateEntity(record,"Replace",{etag:input.etag});
      else await db.createEntity(record);
      const saved=await db.getEntity(record.partitionKey,key);
      return {reviewed:saved.reviewed,by:saved.actor,at:saved.at,etag:saved.etag};
    }
    if(op==="flags"){
      const rows=[],db=await journal.table();
      for await(const r of db.listEntities({queryOptions:{filter:"PartitionKey eq 'advisor-flags'"}}))
        rows.push({...r,editable:Boolean(lookup.contacts[r.advisor]||lookup.crm_contact_ids[r.advisor])});
      return {rows:rows.sort((a,b)=>Number(b.state==="Open")-Number(a.state==="Open")||b.at.localeCompare(a.at))};
    }
    if(op==="resolveFlag"){
      if(!/^[a-f0-9]{64}$/.test(key)||!input.etag||input.etag==="*"||!["Open","Reviewed"].includes(input.state))
        fail("Refresh this flag and try again.");
      const db=await journal.table();
      await db.updateEntity({partitionKey:"advisor-flags",rowKey:key,state:input.state,reviewer:who.name,
        resolution:String(input.resolution||"").trim().slice(0,1000),reviewedAt:new Date().toISOString()},"Merge",{etag:input.etag});
      return {saved:true};
    }
    if(op==="sync"){
      const rows=await require("./contact-activity").syncReviews(who);
      const db=await journal.table();
      for await(const r of db.listEntities({queryOptions:{filter:"state eq 'needs-review' or state eq 'pending'"}})){
        if(!r.rowKey.startsWith("change-") && r.rowKey!=="contact")continue;
        rows.push({advisorName:r.rowKey==="contact"?"ACT! creation · CRD "+r.partitionKey.slice(7):"ACT! contact update",
          detail:[r.state,r.atUtc||r.utc].join(" · "),key:r.rowKey==="contact"?"":keyOf(r.partitionKey)});
      }
      return {rows};
    }
    if(op==="report"){
      const b=getBook(),result=report(b,lookup,input.filter);
      const db=await journal.table(),reviews=new Map();
      for await(const r of db.listEntities({queryOptions:{filter:"PartitionKey eq 'quality'"}}))
        reviews.set(r.rowKey,{status:r.status,note:r.note,assigned:r.assigned,by:r.actor,at:r.at,etag:r.etag});
      const q=words(input.search),tab=input.tab||"assets";
      result.owners=[...new Set(Object.values(b.people).map(r=>r[3]).filter(Boolean))].sort();
      result.firms=[...new Set(Object.values(b.people).map(r=>r[2]).filter(Boolean))].sort();
      result.rows=result.rows.filter(r=>{
        r.review=reviews.get(r.key)||{status:"Open"};
        return (tab==="assets"?r.value && (r.value!==r.linked || r.reason==="Stale attribution"):tab==="identity"?r.reason!=="Linked":true)
          && (!input.status||r.review.status===input.status)
          && (!q||words([r.name,r.firm,r.email,r.city,r.crd,r.owner,r.review.assigned].join(" ")).includes(q));
      });
      if(tab==="identity")result.rows.sort((a,b)=>Number(!!b.roster)-Number(!!a.roster)||Number(!!b.exact)-Number(!!a.exact));
      result.count=result.rows.length;
      result.rows=result.rows.slice(0,Math.min(Number(input.limit)||50,1000));
      return result;
    }
    if(op==="review"){
      if(!Object.hasOwn(getBook().people,key)||!statuses.includes(input.status)||input.etag==="*")fail("Check this review.");
      const db=await journal.table();
      const row={partitionKey:"quality",rowKey:key,actor:who.name,at:new Date().toISOString(),status:input.status,
        assigned:String(input.assigned||"").slice(0,100),note:String(input.note||"").slice(0,500)};
      try{
        if(input.etag)await db.updateEntity(row,"Replace",{etag:input.etag});
        else await db.createEntity(row);
      }catch{fail("The review could not be saved. Refresh and check for another edit.");}
      return {saved:true};
    }
    if(!/^(act-[a-f0-9]{26}|\d{3,12})$/.test(key))fail("Choose an ACT! contact.",400);
    if(op==="reviewMatch"||op==="decideMatch")return reviewMatch(lookup,act,journal,who,input);
    if(op==="options"){
      const values=await options(act,key);
      const detail=lookup.quality_candidates&&getIndex()[key]?.[4];
      return {...values,teams:[...new Set([...(lookup.team_choices?.[norm(input.company)]||[]),...require("./advisor-teams").view(lookup).choices(key)])],
        directPhone:detail?.direct?detail.businessPhone:""};
    }
    let id=lookup.contacts[key]||lookup.crm_contact_ids[key];
    if(!id&&elevated&&key.startsWith("act-"))id=getBook().people[key]?.[0];
    if(!id&&!key.startsWith("act-")){
      const created=await journal.creationStatus(key);
      if(created?.state==="verified")id=created.contactId;
    }
    if(!id)fail("Open the contact in ACT! to verify the link.");
    const mappedKey=Object.keys(lookup.contacts).find(k=>norm(lookup.contacts[k])===norm(id));
    const canonical=mappedKey||key;
    const current=async()=>{
      const r=await read(key,id),crd=String(r.customFields?.crd||"");
      if(!key.startsWith("act-") && crd!==key)fail("The ACT! identity has changed. Review this contact before editing.");
      return {r,crd};
    };
    if(op==="save"){
      if(input.confirmed!==true)fail("Confirm your changes.");
      const link=input.link;
      if(link&&(!elevated||!/^\d{3,12}$/.test(link)||!Object.hasOwn(getIndex(),link)))fail("An administrator must confirm a mapped advisor.",403);
      const write=()=>journal.lock(id,async()=>{
        const {r,crd}=await current();
        if(hash(r)!==input.revision||r.isActive===false)fail("This record changed or is inactive. Reopen it first.");
        if(!link&&!Object.keys(input.fields||{}).length)fail("Select a change.");
        const next=await apply(who,key,r,input.fields||{},act);
        if(link){
          if(crd || lookup.contacts[link] || (await find(act,key,"customFields/crd eq "+link)).length)
            fail("An existing CRD link needs review in ACT! No changes made.");
          next.customFields.crd=Number(link);
        }
        const before=readFields(r),after=readFields(next),keys=Object.keys(input.fields||{});
        const audit=await journal.begin({contactId:id,actorId:who.id,actorName:who.name,action:"edit_contact",
          fields:keys,link:link||"",before:hash(before),after:hash(after)});
        let attempted=false;
        try {
          if(hash(await read(key,id))!==input.revision)fail("ACT! changed. Reopen the contact.");
          attempted=true;
          await act.qualityRequest(key,"PUT","api/contacts/"+encodeURIComponent(id),next);
          const saved=await read(key,id),fields=readFields(saved);
          if(keys.some(k=>hash(fields[k])!==hash(after[k])&&!(phoneField(k)&&samePhone(fields[k],after[k]))) || String(saved.customFields?.crd||"")!==(link||crd))
            fail("ACT! did not confirm every field. Reopen the contact to check.");
          await journal.finish(audit,"verified");
          const changes=Object.fromEntries(keys.map(k=>[k,fields[k]]));
          // Publish only map-facing corrections. Private comments and interests stay in ACT!.
          const visible=Object.fromEntries(Object.entries(changes).filter(([k])=>!custom.includes(k)));
          if("businessPhone" in visible){
            const d=lookup.quality_candidates && getIndex()[link||crd]?.[4];
            visible.direct=!!(d?.direct && samePhone(d.businessPhone,visible.businessPhone));
          }
          if(Object.keys(visible).length) {
            const db=await journal.table();
            await db.upsertEntity({partitionKey:"overlay-"+lookup.identity_manifest_hash,rowKey:canonical,
              contactId:id,
              ...("emailAddress" in visible?{verifiedRecipient:"",checkedAddress:"",checkedCode:""}:{}),
              ...Object.fromEntries(Object.entries(visible).map(([k,v])=>[k,JSON.stringify(v)]))},"Merge");
          }
          require("./act-directory").invalidate();
          return {verified:true,fields,visible,canonical,crd:link||crd};
        }catch(e){
          await journal.finish(audit,attempted?"needs-review":"aborted").catch(()=>{});
          if(e.addressReviewSafe)throw e;
          fail("Could not verify the update. Reopen ACT! before retrying.");
        }
      });
      return link?journal.lock("create-"+link,write):write();
    }
    const {r,crd}=await current();
    const profile={key,crd,teams:[...new Set([...(lookup.team_choices?.[norm(r.company)]||[]),...require("./advisor-teams").view(lookup).choices(crd)])],company:r.company,name:r.fullName,fields:readFields(r),admin:elevated,
      revision:hash(r),inactive:r.isActive===false,edited:r.edited};
    if(op==="match" || op==="detail"){
      if(lookup.quality_candidates){
        const candidates=getIndex();
        if(crd&&candidates[crd]){
          const [name,company,town,state,details={}]=candidates[crd];
          profile.match={crd,name,company,town,state,details};
        }else if(!crd){
          const hint=emailHints(lookup).get(keyOf(id));
          const exact=hint?.email===norm(r.emailAddress)?hint.crd:"";
          profile.matches=suggest(candidates,r,input.query,Math.min(100,Number(input.limit)||3),exact,lookup.quality_roster_matches?.[norm(r.emailAddress)]);
        }
      }
      if(op==="detail")profile.options=await options(act,key);
      return profile;
    }
    fail("Choose a contact action.",400);
  };
}
module.exports={decision,service,apply,suggest,report,readFields,discrepancies};
