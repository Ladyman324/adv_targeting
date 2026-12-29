"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {recheck}=require("../shared/act-email-recheck");
const registry=require("../shared/recipient-registry"),directory=require("../shared/act-directory");
const suppress=require("../shared/email-suppress");
const key="555111",id="test-guid",email="casey@example.test",who={id:"rep"};
function fixture(){
  const saved=new Map(),calls=[];
  const record={id,firstName:"Casey",lastName:"Example",company:"Example LLC",emailAddress:email,
    customFields:{crd:Number(key),email__y_n:"2"}};
  const proof={id,name:"Ms. Casey Example",company:record.company,email:"casey@exampletest",manifest:"d".repeat(64),conflicts:()=>false};
  const db={getEntity:async()=>{throw Object.assign(Error(),{statusCode:404});},
    upsertEntity:async row=>saved.set(key,row)};
  const deps={directory:{emailEvidence:()=>proof,invalidate(){}},journal:{table:async()=>db,lock:async(_,fn)=>fn()},
    suppress:{floorCodeFor:()=>null},act:{qualityRequest:async(_,method,path)=>{
      assert.equal(method,"GET");calls.push(path);return path.includes("?")?[record]:record;
    }}};
  const check=(issue="act_identity_not_approved")=>recheck(who,key,issue,deps);
  return {record,proof,check,deps,saved,calls,db};
}
test("a linked contact with a repaired email needs the new address for verification",async t=>{
  const f=fixture();
  registry.useIndex({ineligible:{[key]:"act_identity_not_approved"}});
  t.after(()=>registry.reset());
  t.mock.method(directory,"corrections",async()=>f.saved);
  await assert.rejects(registry.resolve(key),/approved email/);
  assert.equal((await f.check()).address,email);
  assert.equal(f.calls.length,2);
  assert.equal((await registry.verify(key,email)).actContactId,id);
  await assert.rejects(registry.verify(key,f.proof.email),/no longer matches/);
  f.saved.get(key).emailAddress=JSON.stringify("other@example.test");
  await assert.rejects(registry.resolve(key),/approved email/);
});
test("only a verified N correction at the original address clears the snapshot block",async t=>{
  const f=fixture();f.proof.email=email;f.deps.suppress.floorCodeFor=()=>"N";
  const floor=suppress.mailCodeFloor();
  floor.byCrd.set(key,"N");
  t.after(()=>{floor.byCrd.delete(key);floor.byAddress.delete(email);});
  const r={email,contactId:key};
  assert.equal(suppress.effectiveCode(r),"N");
  await f.check("act_mail_code");
  const saved=f.saved.get(key);
  assert.equal(suppress.effectiveCode(r,saved),null);
  assert.equal(suppress.effectiveCode({...r,email:"other@example.test"},saved),"N");
  for(const code of ["U","NC","BB"]){
    floor.byAddress.set(email,code);
    assert.equal(suppress.effectiveCode(r,saved),code);
  }
});
test("identity conflicts, private records, employees, duplicates and rejected links remain excluded",async()=>{
  for(const change of [f=>f.record.customFields.crd++,f=>f.record.isUser=true,f=>f.record.isPrivate=true,
    f=>f.record.company="Other",f=>f.record.lastName="Other",f=>f.proof.conflicts=()=>true,
    f=>f.proof.email=email,f=>f.db.getEntity=async()=>({state:"rejected"}),
    f=>f.deps.act.qualityRequest=async(_,m,p)=>p.includes("?")?[f.record,f.record]:f.record]){
    const f=fixture();change(f);
    assert.ok((await f.check()).reason);
    assert.equal(f.saved.size,0);
  }
});
test("explicit live restrictions are retained, including after a recheck",async()=>{
  for(const code of ["U","NC","BB","N"]){
    const f=fixture();f.record.customFields.email__y_n=code;
    assert.ok((await f.check()).reason);
    assert.equal(f.saved.get(key).actMailBlock,code);
    assert.equal(f.saved.get(key).verifiedRecipient,"");
  }
});
test("ACT! outage cannot grant email eligibility",async()=>{
  const f=fixture();f.deps.act.qualityRequest=async()=>{throw Error("Offline");};
  await assert.rejects(f.check(),/Offline/);assert.equal(f.saved.size,0);
});
