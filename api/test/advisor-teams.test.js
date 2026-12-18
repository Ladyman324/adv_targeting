"use strict";
const test=require("node:test"), assert=require("node:assert/strict");
const teams=require("../shared/advisor-teams");
const pack=d=>require("node:zlib").gzipSync(JSON.stringify(d)).toString("base64");
const data={team_directory:pack({101:["27","The Smith & Jones Group","a"],102:["27","Beta","b"],
  103:["27","Beta","b"],104:["45","Smith and Jones Group","c"]}),
  quality_candidates:pack({101:["Sara","A"],102:["Pat","A"],103:["Sam","A"],104:["Rob","B"]})};
test("team typography is normalized, without fuzzy or cross-firm joins",()=>{
  assert.equal(teams.normalize(" The Smith-Jones    Group."),teams.normalize("Smith Jones Group"));
  assert.equal(teams.normalize("Smith & Jones"),teams.normalize("  Smith and Jones"));
  assert.notEqual(teams.normalize("Smith Group"),teams.normalize("Smith Group of Raymond James"));
  const v=teams.view(data,{102:{department:"Smith and Jones Group."}});
  assert.equal(teams.relation(v,"101","102").team,true);
  assert.equal(teams.relation(v,"104","102").team,false);
  const result=v.update();
  assert.deepEqual(result[101].m,result[102].m);
  assert.equal(result[101].sz,2);assert.equal(result[103].sz,1);
  assert.equal(result[104],undefined);
  assert.equal(teams.view(data,{102:{department:""}}).update()[102],null);
});
test("colliding group identities are not combined",()=>{
  const v=teams.view({...data,team_directory:pack({101:["27","Smith Group","a"],102:["27","The Smith Group","b"],103:["27","",""]})},{103:{department:"Smith Group"}});
  assert.equal(v.update()[103],null);
  assert.deepEqual(v.members(v.groupFor("103")),[]);
});
test("CCs must be eligible for each attachment",()=>{
  const materials=require("../shared/email-materials");
  const m={recipientEmail:"p@abc.test",teammateCc:["t@other.test"]};
  assert.throws(()=>materials.checkMerrill(m,[{channel:"ubs"}],{}),/eligible/);
  assert.throws(()=>materials.checkMerrill(m,[{channel:"generic",approved:false}],{}),/eligible/);
  assert.doesNotThrow(()=>materials.checkMerrill(m,[{channel:"generic",approved:true}],{}));
});

test("reopening Add CC in an old draft refreshes both sides of a team change and drops suppressed candidates",async t=>{
  const context=require("../shared/act-contact-context");
  const registry=require("../shared/recipient-registry");
  const db=require("../shared/email-store");
  let changes={},suppressed=false;
  t.mock.method(db,"getMessage",async()=>({contactId:"102",recipientEmail:"pat@example.test"}));
  t.mock.method(context,"service",()=>({teamView:async()=>teams.view(data,changes)}));
  t.mock.method(registry,"verify",async()=>({teammates:[{crd:"103"}]}));
  t.mock.method(registry,"resolve",async crd=>({crd,email:crd+"@example.test"}));
  t.mock.method(require("../shared/email-suppress"),"blockedAmong",async()=>new Map(suppressed?[["101@example.test",true]]:[]));
  const read=async query=>(await teams.search({id:"rep"},{batchId:"old",messageId:"a",query})).people;
  assert.deepEqual((await read("")).map(p=>p.crd),["103"]);
  changes={102:{department:"Smith & Jones Group"}};
  assert.deepEqual((await read("")).map(p=>p.crd),["101"]);
  assert.equal((await read("Rob"))[0].same,false);
  assert.equal((await read("Sam"))[0].same,true);
  suppressed=true;
  assert.deepEqual(await read(""),[]);
});
test("a saved ACT! team survives the next directory build",()=>{
  const v=teams.view({...data,team_directory:pack({101:["27","Smith Group","a"],102:["27","Beta","b","The Smith Group."]})});
  assert.equal(v.update()[101].sz,2);
});

test("building matches use street and ZIP and respect ACT! corrections",()=>{
  const a={line1:"123 North Main Street, Suite 10",postalCode:"30309-1234"};
  const b={line1:"123 N. Main St. Ste 8",postalCode:"30309"};
  const index=teams.view(data,{101:{businessAddress:a},102:{businessAddress:b}});
  assert.equal(teams.relation(index,"101","102").office,true);
  for(const changed of [{postalCode:"30308"},{line1:"125 N Main St"},{line1:""},{postalCode:""}]){
    index.changes[102].businessAddress={...b,...changed};
    assert.equal(teams.relation(index,"101","102").office,false);
  }
});
test("selected same-firm CC remains actionable even after the search is cleared",async t=>{
  const db=require("../shared/email-store"),registry=require("../shared/recipient-registry");
  t.mock.method(db,"getMessage",async()=>({contactId:"101",recipientEmail:"a@example.test",teammateCcCrds:["102"]}));
  t.mock.method(require("../shared/act-contact-context"),"service",()=>({teamView:async()=>teams.view({...data,contacts:{102:"mapped"}})}));
  t.mock.method(registry,"verify",async()=>({teammates:[]}));
  t.mock.method(registry,"resolve",async crd=>({crd,email:crd+"@example.test"}));
  t.mock.method(require("../shared/email-suppress"),"blockedAmong",async()=>new Map());
  const r=await teams.search({id:"rep"},{batchId:"test",messageId:"m"});
  assert.equal(r.copies[0].associate,true);
  assert.equal(r.copies[0].currentTeam,"Beta");
  assert.equal(r.people.length,0);
});
