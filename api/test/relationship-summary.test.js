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
