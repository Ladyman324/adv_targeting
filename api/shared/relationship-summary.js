"use strict";

// Read only the signed-in rep's timestamp projections. One reference per attendee.
// Keep the most recent event of each type, even after a more recent missed call.
async function relationshipSummary(who, store, odata) {
  const [calls, activity] = await Promise.all([store.callLogTable(), store.contactActivityTable()]);
  const filter = odata`PartitionKey eq ${who.id}`;
  const latest = { meetings:new Map(), connected:new Map() };
  const keep = (group,key,at) => {
    const time = Date.parse(at);
    if (!key || !Number.isFinite(time) || time > Date.now()) return;
    key = String(key);
    if (time > (group.get(key) || 0)) group.set(key,time);
  };
  for await (const row of calls.listEntities({queryOptions:{filter, select:["crd","atUtc","disposition"]}})) {
    if (row.disposition === "connected" || row.disposition === "received")
      keep(latest.connected,row.crd,row.atUtc);
  }
  for await (const row of activity.listEntities({queryOptions:{filter, select:["contactKey","occurredAt","type","result"]}})) {
    if (row.type === "meeting") keep(latest.meetings,row.contactKey,row.occurredAt);
    if (row.type === "call" && ["connected","received"].includes(row.result))
      keep(latest.connected,row.contactKey,row.occurredAt);
  }
  const entries = group => Array.from(group, ([key,at]) => [key,new Date(at).toISOString()]);
  return { meetings:entries(latest.meetings), connected:entries(latest.connected) };
}

module.exports = {relationshipSummary};
