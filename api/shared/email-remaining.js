"use strict";

// A replacement has its own approval, messages and capacity plan. The previous
// batch remains the historical record of what actually went out.
const key = value => String(value || "").trim().toLowerCase();
function conflict(message) {
  throw Object.assign(new Error(message), {statusCode:409});
}
function candidate(m) {
  return ["draft_pending","draft_ready","send_scheduled","canceled"].includes(m.state)
    && !!m.recipientEmail && !!m.contactId && !m.sentUtc && !m.submittedUtc
    && !m.sendStartedUtc && !m.sendAttemptId && !m.sendAttempts && !m.sendIntentUtc
    && !m.reconcileStartedUtc && !m.failureCode && !m.bounceKind && !m.bounceAtUtc
    && !m.handledManuallyUtc && !m.retryBatchId && !m.draftCreationStartedUtc
    && (!m.sendOutcome || m.sendOutcome==="not_started")
    && (!m.graphMessageId ? !m.draftCreatedUtc && !m.draftAttempts &&
        !["draft_ready","send_scheduled"].includes(m.state) : true);
}
function protect(blocked,m) {
  for(const a of [m.recipientEmail,...(m.teammateCc||[])]) if(a) blocked.add(key(a));
  for(const id of [m.contactId,...(m.teammateCcCrds||[])]) if(id) blocked.add("#"+id);
}
function allowed(blocked,email,id) {
  return !blocked.has(key(email)) && !blocked.has("#"+id);
}
async function previous(store,user,parentId) {
  const blocked=new Set(), seen=new Set();
  while(parentId) {
    if(seen.has(parentId)) conflict("Invalid batch history.");
    seen.add(parentId);
    const parent=await store.getBatch(user,parentId);
    if(!parent || parent.status!=="canceled") conflict("Refresh the original batch.");
    for(const m of await store.listMessages(user,parentId))
      if(!candidate(m)) protect(blocked,m);
    parentId=parent.remainingFrom;
  }
  return blocked;
}
async function inspect(who,parent,deps,pause=false,childId="") {
  const {store,auth,graph,mapMessagesBounded}=deps;
  if(!parent || !parent.etag || parent.mode!=="send" || !parent.approvedUtc ||
      parent.templateTest || parent.parentBatchId || parent.discardedUtc || (parent.replacementBatchId||"")!==childId)
    conflict("Open the latest approved direct-send batch in History.");
  if(pause && ["sending","drafting"].includes(parent.status)) {
    parent=await store.patchBatch(who.id,parent.id,{status:"paused",pauseReason:"manual",
      pausedUtc:new Date().toISOString()},parent.etag);
    await store.audit(who.id,parent.id,"remaining_paused_for_edit",{});
  }
  if(!["paused","canceled"].includes(parent.status)) conflict("Sending changed. Reopen the batch and pause it before editing.");
  const rows=await store.listMessages(who.id,parent.id);
  if(rows.some(m=>Date.parse(m.leaseUntilUtc)>Date.now())) {
    if(pause) return {waiting:true};
    conflict("An email is still processing. Try again shortly.");
  }
  const blocked=await previous(store,who.id,parent.remainingFrom);
  const possible=rows.filter(m=>candidate(m) && (!m.outlookCheckStatus || (m.outlookCheckStatus==="draft" && m.graphMessageId)));
  const drafts=possible.filter(m=>m.graphMessageId);
  const verified=new Set(possible.filter(m=>!m.graphMessageId));
  if(drafts.length) {
    const token=await auth.tokenFor(who.id);
    if(!parent.graphMailboxId || key(token.mailboxId)!==key(parent.graphMailboxId))
      conflict("Reconnect the original sending mailbox to check drafts.");
    await mapMessagesBounded(drafts,async m=>{
      const remote=await graph.getMessage(token.accessToken,m.graphMessageId).catch(error=>{
        if(error.statusCode===404 || error.status===404) return null;
        conflict("Outlook could not verify the remaining drafts. Try again before continuing.");
      });
      // A legacy Outlook draft can coexist with a sent copy carrying the same app ID.
      if(remote?.isDraft===true) {
        const found=await graph.findByAppId(token.accessToken,m.id);
        if(!found || found.isDraft===true) verified.add(m);
      }
    },3);
  }
  for(const m of rows) if(!verified.has(m)) protect(blocked,m);
  const eligible=rows.filter(m=>verified.has(m)&&allowed(blocked,m.recipientEmail,m.contactId));
  return {parent,rows,blocked,eligible};
}

async function recheck(who,batch,messages,deps) {
  if(!batch.remainingFrom) return;
  const parent=await deps.store.getBatch(who.id,batch.remainingFrom);
  const scope=await inspect(who,parent,deps,false,batch.id);
  check(scope,messages.map(m=>({email:m.recipientEmail,contactId:m.contactId})),batch.graphMailboxId);
  for(const m of messages) if((m.teammateCc||[]).some((a,i)=>!allowed(scope.blocked,a,m.teammateCcCrds?.[i])))
    conflict("A copied recipient has already been contacted. Review Cc before approving.");
}
function preview(scope) {
  if(scope.waiting) return {waiting:true};
  const {parent:b,eligible,rows}=scope;
  return {recipients:eligible.map(m=>({contactId:m.contactId,email:m.recipientEmail,name:m.recipientName,
    firstName:m.greetingName,lastName:m.recipientLastName,firm:m.companyName,contactTier:m.recipientTier,
    contactSource:m.recipientSource,materialStrategies:m.materialStrategies})),
    originalCount:rows.length,drafts:eligible.filter(m=>m.graphMessageId).length,
    sourceList:{remainingFrom:b.id,name:"Remaining · "+(b.sourceListName||b.name),size:eligible.length,
      templateId:b.templateId,version:b.templateVersion,subject:b.commonSubject,bodyText:b.commonBodyText,
      bodyRichHtml:b.commonBodyRichHtml,personalized:eligible.filter(m=>m.subjectOverridden||m.bodyOverridden).length}};
}
function check(scope,recipients,mailboxId) {
  if(!mailboxId || key(scope.parent.graphMailboxId)!==key(mailboxId)) conflict("Use the original sending mailbox.");
  const originals=new Map(scope.eligible.map(m=>[key(m.recipientEmail),m]));
  const seen=new Set();
  for(const r of recipients) {
    const a=key(r.email),m=originals.get(a);
    if(!m || String(m.contactId)!==String(r.contactId) || seen.has(a))
      conflict("The remaining recipients changed. Open the original batch again to refresh them.");
    seen.add(a);
  }
  return originals;
}
async function transfer(store,user,parent,id) {
  // Only one editor or resume operation can win. No child is editable before
  // its full message set exists and the parent has stopped permanently.
  await store.patchBatch(user,parent.id,{status:"canceled",replacementBatchId:id,
    canceledUtc:parent.canceledUtc||new Date().toISOString()},parent.etag);
  await store.patchBatch(user,id,{status:"editing"});
}
module.exports={inspect,recheck,preview,check,transfer,allowed,previous};
