const test = require("node:test");
const assert = require("node:assert/strict");
const {relationshipSummary} = require("../shared/relationship-summary");
test("relationship dates include attendees and preserve connected calls after attempts",async()=>{
  const table = rows => () => ({listEntities({queryOptions:q}){
    assert.equal(q.filter,"rep");
    assert.ok(!q.select.includes("data") && !q.select.includes("note"));
    return rows;
  }});
  const store = {
    callLogTable:table([{crd:"1",atUtc:"2025-05-01",disposition:"connected"},{crd:"1",atUtc:"2025-06-01",disposition:"voicemail"}]),
    contactActivityTable:table([{type:"meeting",contactKey:"2",occurredAt:"2025-04-01"},{type:"meeting",contactKey:"2",occurredAt:"2025-03-01"},
      {type:"call",result:"no_answer",contactKey:"2",occurredAt:"2025-06-01"}])
  };
  const data=await relationshipSummary({id:"rep"},store,(_,id)=>id);
  assert.deepEqual(data.connected,[["1","2025-05-01T00:00:00.000Z"]]);
  assert.deepEqual(data.meetings,[["2","2025-04-01T00:00:00.000Z"]]);
});

test("interaction badges change at local midnight, including daylight saving transitions",()=>{
  const fs=require("node:fs"), path=require("node:path"), vm=require("node:vm");
  const read=name=>fs.readFileSync(path.join(__dirname,"../../webapp",name),"utf8");
  const source=read("contact-activity.js");
  const {interactionAge}=vm.runInNewContext(source.slice(source.indexOf("const Outreach ="))+"\nOutreach");
  const local=(month,date,hour,minute=0)=>new Date(2026,month-1,date,hour,minute).getTime();
  assert.equal(interactionAge(local(12,11,17,46),local(12,12,9,54)),"yesterday");
  assert.equal(interactionAge(local(12,11,0),local(12,11,23,59)),"today");
  assert.equal(interactionAge(local(12,11,23,59),local(12,12,0)),"yesterday");
  assert.equal(interactionAge(local(3,7,23),local(3,9,0)),"2d");
  assert.equal(interactionAge(local(11,1,0),local(11,1,23,59)),"today");
  assert.equal(interactionAge(local(11,28,20),local(12,12,8)),"2w");
});
