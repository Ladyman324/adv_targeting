"use strict";
const db = require("./email-store");
const {odata} = require("@azure/data-tables");
const crypto = require("node:crypto");
const key = value => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const error = message => Object.assign(new Error(message),{statusCode:409});
async function rows(user) {
  const result = [];
  for await (const row of (await db.table("campaigns")).listEntities({queryOptions:{filter:odata`PartitionKey eq ${user}`}})) result.push(row);
  return result;
}
async function preference(user, {id,action}) {
  if (!/^[a-f0-9]{64}$/.test(id) || !["dismiss","later","restore"].includes(action)) throw error("Unknown reminder.");
  const until = action==="later" ? Date.now()+86400000 : action==="dismiss" ? 8640000000000000 : 0;
  await (await db.table("campaigns")).upsertEntity({partitionKey:user,rowKey:"pref-"+id,until:String(until)},"Replace");
  return {ok:true};
}
// An immutable, private snapshot. Publish the manifest last, after all chunks exist.
async function hold(user,id,input,recipients) {
  if (!recipients.length) return;
  const payload=JSON.stringify({recipients, materialMode:input.materialMode, materialFamilyIds:input.materialFamilyIds, attachmentIds:input.attachmentIds,
    includeAttachments:!!input.includeAttachments, fieldValues:input.fieldValues, waitForCurrent:input.waitForCurrent===true, minimum:input.minimum || {}});
  const table=await db.table("campaigns"), partitionKey=user+":"+id;
  let chunks=0;
  for(let i=0;i<payload.length;i+=24000)
    await table.createEntity({partitionKey,rowKey:String(chunks++),data:payload.slice(i,i+24000)});
  await table.createEntity({partitionKey:user,rowKey:"hold-"+id,chunks});
}
async function inspect(who,manifest,svc) {
  const id=manifest.rowKey.slice(5), user=who.id;
  const parent=await db.getBatch(user,id);
  if(!parent || !["drafting","sending","scheduled","completed","partial_failure"].includes(parent.status) || parent.mode!=="send") return null;
  if(!parent.parentBatchId) {
    const tpl=await db.getTemplate(parent.templateId);
    if(!tpl || tpl.published===false || tpl.version!==parent.templateVersion) throw error("Review changed template.");
  }
  const pieces=[];
  for(const row of await rows(user+":"+id)) pieces[Number(row.rowKey)]=row.data;
  if(pieces.filter(Boolean).length!==manifest.chunks) throw error("Incomplete material hold.");
  const data=JSON.parse(pieces.join(""));
  const prior=JSON.parse(manifest.prepared||"[]");
  const sent=[...await db.listMessages(user,id)];
  // Each continuation owns just its group. Exclude its CCs from later waves too.
  for(const wave of prior){
    for(const index of wave.indices) sent.push({recipientEmail:data.recipients[index].email});
    sent.push(...await db.listMessages(user,wave.batch));
  }
  const excluded=new Set(sent.flatMap(m=>[m.recipientEmail,...(m.cc||[]),...(m.teammateCc||[])]).map(x=>x.toLowerCase()));
  let candidates=data.recipients.filter(r=>!excluded.has(r.email));
  if(parent.parentBatchId){
    const fresh=await svc.followUpCandidates(who,parent.parentBatchId);
    candidates=candidates.filter(r=>fresh.remaining.some(m=>m.messageId===r.messageId && m.email===r.email));
  }
  if(!candidates.length) return null;
  const checks=await svc.checkRecipients(who,{recipients:candidates,requireSameAddress:true});
  for(const r of checks.excluded) excluded.add(r.email);
  const blocked=await require("./email-suppress").blockedAmong(candidates);
  const preview=await svc.previewMaterials(who,{...data,templateId:parent.parentBatchId?undefined:parent.templateId,recipients:candidates});
  const ready=preview.rows.filter(r=>!excluded.has(r.email)&&!blocked.has(r.email)&&!r.unavailable.length
    && (!data.waitForCurrent || (!r.behindCurrent && !r.older && r.documents.every(d=>d.freshness!=="stale")))
    && r.documents.every(d=>!data.minimum[d.familyId] || d.periodKey>=data.minimum[d.familyId]));
  if(!ready.length) return null;
  const byPlatform=new Map();
  for(const row of ready){
    const platform=row.channel||"generic";
    if(!byPlatform.has(platform))byPlatform.set(platform,[]);
    byPlatform.get(platform).push(row);
  }
  const groups=Array.from(byPlatform,([platform,rows])=>{
    const expectedMaterialSignatures=Object.fromEntries(rows.map(r=>[r.email,r.signature]));
    const recipients=candidates.filter(r=>Object.hasOwn(expectedMaterialSignatures,r.email));
    const name=({ubs:"UBS",ml:"Merrill",mswm:"Morgan Stanley",rj:"Raymond James",generic:"Generic"})[platform]||platform;
    return {name,expectedMaterialSignatures,token:key([id,platform,expectedMaterialSignatures]),recipients};
  });
  return {parent,data,groups,prior,waiting:candidates.filter(r=>!excluded.has(r.email)&&!blocked.has(r.email)).length-ready.length};
}
async function resume(who,input) {
  const svc=require("./email-service"), user=who.id, table=await db.table("campaigns");
  const item=await db.getOptional("campaigns",user,"hold-"+String(input.batchId));
  if(!item || item.claim) throw error("Already prepared. Check Email history.");
  if(JSON.parse(item.prepared||"[]").some(w=>w.token===input.token))throw error("Already prepared. Check Email history.");
  const result=await inspect(who,item,svc);
  const group=result?.groups.find(g=>g.token===input.token);
  if(!group) throw error("Availability changed. Refresh notifications.");
  const {parent:p,data,prior}=result;
  const {recipients,expectedMaterialSignatures}=group;
  const id=db.id();
  const indices=recipients.map(r=>data.recipients.indexOf(r));
  const mark=async (waves,etag)=>table.updateEntity({partitionKey:user,rowKey:item.rowKey,
    prepared:JSON.stringify(waves),claim:waves.reduce((n,w)=>n+w.indices.length,0)===data.recipients.length?id:""},"Merge",{etag});
  const lease=await mark([...prior,{batch:id,indices,token:group.token}],item.etag);
  try {
    const options={...data,recipients,held:[],expectedMaterialSignatures,templateId:p.templateId,
      name:group.name+" - "+p.name, sourceListId:p.sourceListId,sourceListName:p.sourceListName,
      ccColleague:p.ccColleague,followUpDays:p.followUpDays,
      shared:{subject:p.commonSubject,bodyText:p.commonBodyText,bodyRichHtml:p.commonBodyRichHtml}};
    const continuation={id,parent:p};
    return p.parentBatchId ? await svc.createFollowUp(who,{...options,batchId:p.parentBatchId,
      text:p.commonBodyText,messageIds:recipients.map(r=>r.messageId)}, {},continuation)
      : await svc.createBatch(who,options,continuation);
  } catch(err) {
    if(lease.etag && !await db.getBatch(user,id)) await mark(prior,lease.etag);
    throw err;
  }
}
async function notifications(who,entries) {
  const all=await rows(who.id), prefs=new Map(all.map(r=>[r.rowKey,Number(r.until)]));
  const items=entries.map(e=>({...e,id:key([e.kind,e.reason,e.batchId,e.advisorCrd||e.crd||e.contactId||e.id,e.dueAt,e.lastActivityAt,e.mailbox]),
    group:e.reason==="batch_followup_due"?"Due":"Attention"}));
  const activity = await require("./store").contactActivityTable();
  const filter = odata`PartitionKey eq ${who.id} and RowKey ge ${"reminder-"} and RowKey lt ${"reminder."}`;
  for await (const r of activity.listEntities({queryOptions:{filter}})) {
    const id = key(r.rowKey);
    if (prefs.get("pref-"+id) === 8640000000000000) continue;
    items.push({id,kind:"reminder",group:"Due",reasonLabel:"Follow up after "+r.activityKind,
      advisorName:r.advisorName,crd:r.advisorKey,detail:r.summary,dueAt:r.dueAt});
  }
  for(const m of all.filter(x=>x.rowKey.startsWith("hold-")&&!x.claim)){
    try {
      const r=await inspect(who,m,require("./email-service"));
      if(r) for(const group of r.groups) items.push({id:group.token,group:"Ready",batchId:r.parent.id,batchName:r.parent.name,
        platformName:group.name,reasonLabel:group.recipients.length+" ready for "+group.name+" materials",
        detail:"Review and approve this group before sending."+(r.waiting?" "+r.waiting+" still waiting for materials.":"")});
    } catch { items.push({id:key(m.rowKey),group:"Attention",batchId:m.rowKey.slice(5),reasonLabel:"Could not check material availability"}); }
  }
  return items.map(x=>({...x,hiddenUntil:x.reason==="batch_delivery_warning"?0:Math.max(x.kind==="reminder"?Date.parse(x.dueAt):0,prefs.get("pref-"+x.id)||0)}));
}
module.exports={notifications,preference,hold,resume,inspect};
