"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {restrict}=require("../dnc");
const who={id:"staff1",name:"Test rep"};
const body={crd:"123456",name:"Example",email:"advisor@external.example",confirmed:true};
function fixture(){
  const calls=[];
  return {calls,
    registry:{resolve:async()=>({email:body.email})},
    store:{ensureActivityDnc:async(_,a)=>{calls.push(["call",a.key]);return {crd:a.key};}},
    mail:{restrictContact:async(_,key,email)=>calls.push(["email",key,email])}};
}
test("channel choices are independent for CRDs and ACT-only contacts",async()=>{
  for(const crd of [body.crd,"act-"+"a".repeat(26)]){
    for(const mode of ["email","call","both"]){
      const f=fixture();
      const saved=await restrict(who,{...body,mode,crd},f);
      assert.equal(saved.emailBlocked,mode!=="call");
      assert.equal(!!saved.dnc,mode!=="email");
      assert.deepEqual(f.calls.map(x=>x[0]),mode==="both"?["email","call"]:[mode]);
      assert.ok(f.calls.every(x=>x[1]===crd));
    }
  }
});
test("no unconfirmed or mismatched restriction",async()=>{
  const f=fixture();
  for(const patch of [{confirmed:false},{crd:"bad"},{email:"wrong@external.example"},{mode:"unknown"}])
    await assert.rejects(restrict(who,{...body,mode:"both",...patch},f));
  assert.equal(f.calls.length,0);
});
test("partial writes are reported honestly",async()=>{
  const f=fixture();
  f.store.ensureActivityDnc=async()=>{throw Error("offline");};
  const saved=await restrict(who,{...body,mode:"both"},f);
  assert.deepEqual(saved,{emailBlocked:true,callFailed:true});
});
test("manual blocks protect address, CC and contact ID without entering ACT! unsubscribe sync",async t=>{
  const {TableClient}=require("@azure/data-tables");
  process.env.AZURE_STORAGE_CONNECTION_STRING="unit-test";
  const data=[];
  t.mock.method(TableClient,"fromConnectionString",()=>({
    createTable:async()=>{},createEntity:async r=>{data.push(r);},
    listEntities:({queryOptions:q})=>data.filter(r=>q.filter.includes("'"+r.partitionKey+"'"))
  }));
  const mail=require("../shared/email-suppress");
  await mail.restrictContact(who,body.crd,body.email);
  assert.deepEqual(await mail.restrictedContacts(),[body.crd]);
  for(const recipient of [body.email,{email:body.email},{contactId:body.crd,email:"new@example.org"}]){
    const blocked=await mail.blockedAmong([recipient]);
    assert.equal([...blocked.values()][0],mail.MAP_BLOCK);
  }
  assert.equal((await mail.blockedAmong(["other@example.org"])).size,0);
  assert.deepEqual(await mail.pendingActSync(),[]);
});

test("review-only address cannot suppress unrelated contacts",async()=>{
 const f=fixture();
 f.registry.resolve=async()=>{throw Object.assign(Error("review"),{code:"recipient_not_approved"});};
 const result=await restrict(who,{...body,mode:"both"},f);
 assert.equal(result.idOnly,true);
 assert.deepEqual(f.calls,[["email",body.crd,""],["call",body.crd]]);
});
