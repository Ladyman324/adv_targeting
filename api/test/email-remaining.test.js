"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {inspect,preview,transfer,check,recheck}=require("../shared/email-remaining");
const who={id:"rep"};
function fixture(){
  const parent={id:"old",mode:"send",approvedUtc:"date",status:"sending",etag:1,graphMailboxId:"box"};
  const child={id:"new",remainingFrom:"old",status:"building",graphMailboxId:"box"};
  const rows=Array.from({length:338},(_,i)=>({contactId:String(i+1),recipientEmail:i+"@example.test",state:"draft_pending"}));
  const store={
    async patchBatch(user,id,p,etag){
      assert.equal(user,who.id);
      if(id===parent.id && etag!==parent.etag) throw Error("stale");
      return id===parent.id?Object.assign(parent,p,{etag:etag+1}):Object.assign(child,p);
    },
    async getBatch(){return {...parent};}, async listMessages(){return rows;}, async audit(){}
  };
  const deps={store,auth:{tokenFor:async()=>({mailboxId:"box"})},
    graph:{findByAppId:async()=>null,getMessage:async(_,id)=>({isDraft:id==="draft"})},mapMessagesBounded:(rows,fn)=>Promise.all(rows.map(fn))};
  return {parent,child,deps,rows};
}
test("pause before review, protect To and copies, allow more than 100 remaining",async()=>{
  const {deps,parent,rows}=fixture();
  Object.assign(rows[0],{state:"sent",teammateCc:["1@EXAMPLE.test"]});
  rows[2].state="submitted";
  rows[3].state="send_ambiguous";
  rows[4].handledManuallyUtc="date";
  rows[5].retryBatchId="other";
  rows[6].bounceKind="hard";
  rows[7].sendAttemptId="attempt";
  rows[8].failureCode="uncertain";
  rows[9].state="sending";
  const scope=await inspect(who,parent,deps,true);
  assert.equal(parent.status,"paused");
  assert.equal(scope.eligible.length,328);
  const r=preview(scope).recipients;
  assert.equal(r[0].contactId,"11");
  check(scope,r,"box");
  assert.throws(()=>check(scope,[{...r[0],email:rows[0].recipientEmail}],"box"));
  assert.throws(()=>check(scope,r,"different"));
  assert.throws(()=>check(scope,[r[0],r[0]],"box"));
});
test("active lease waits and concurrent resume prevents opening child",async()=>{
  const {deps,parent,child,rows}=fixture();
  rows[0].leaseUntilUtc=new Date(Date.now()+60000).toISOString();
  assert.ok((await inspect(who,parent,deps,true)).waiting);
  const old={...parent};
  await deps.store.patchBatch(who.id,parent.id,{status:"sending"},parent.etag);
  await assert.rejects(transfer(deps.store,who.id,old,child.id),/stale/);
  assert.equal(child.status,"building");
});
test("canceled draft verified again before approval and no second transfer",async()=>{
  const {deps,parent,child,rows}=fixture();
  parent.status="canceled";
  rows.forEach(m=>m.state="canceled");
  rows[0].graphMessageId="draft";
  rows[1].graphMessageId="sent";
  rows[2].sendStartedUtc="date";
  const scope=await inspect(who,parent,deps,true);
  assert.equal(scope.eligible.length,336);
  await transfer(deps.store,who.id,parent,child.id);
  assert.equal(child.status,"editing");
  await assert.rejects(inspect(who,parent,deps,true));
  await recheck(who,child,[rows[0]],deps);
  deps.graph.findByAppId=async()=>({isDraft:false});
  await assert.rejects(recheck(who,child,[rows[0]],deps),/recipients changed/);
  deps.graph.getMessage=async()=>({isDraft:false});
  await assert.rejects(recheck(who,child,[rows[0]],deps),/recipients changed/);
});
test("only approved regular sends; uncertain Outlook checks fail closed",async()=>{
  const {deps,parent,rows}=fixture();
  for(const change of [{parentBatchId:"f"},{templateTest:true},{mode:"drafts"},{discardedUtc:"date"},{status:"completed"}])
    await assert.rejects(inspect(who,{...parent,...change},deps,true));
  rows[0].graphMessageId="draft";
  deps.graph.getMessage=async()=>{throw Error("offline");};
  await assert.rejects(inspect(who,parent,deps,true),/Outlook/);
  assert.equal(parent.status,"paused");
});
