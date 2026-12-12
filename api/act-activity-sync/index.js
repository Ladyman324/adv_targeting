"use strict";

const { odata } = require("@azure/data-tables");
const store = require("../shared/store");
const act = require("../shared/act");

const delays = [1, 5, 15, 60, 240, 720, 1440];
const iso = ms => new Date(ms).toISOString();

async function processActivity(client, row, crm, now) {
  const update = async fields => {
    await client.updateEntity({ partitionKey: row.partitionKey, rowKey: row.rowKey, ...fields },
      "Merge", { etag: row.etag });
    row = await client.getEntity(row.partitionKey, row.rowKey);
  };
  try {
    await update({ syncDue: iso(now() + 5 * 60000) });
  } catch (error) {
    if (error.statusCode === 412) return;
    throw error;
  }

  const attempts = (row.syncAttempts || 0) + 1;
  const progress = JSON.parse(row.syncProgress || "{}");
  const who = { id: row.partitionKey, name: row.by };
  let result;
  try {
    result = await crm.logContactActivity(who, JSON.parse(row.data), undefined, {
      resolvePrimary: crm.resolveLoggedContact, progress,
      checkpoint: state => update({ syncProgress: JSON.stringify(state) }),
    });
  } catch (error) {
    const status = error.actHttpStatus;
    result = status >= 400 && status < 500 && ![401, 408, 429].includes(status)
      ? { status: "needs-review" } : { status: "retry" };
  }
  const retry = ["retry", "unverified", "off"].includes(result.status) || result.reason === "creation-unconfirmed";
  const delayed = retry && attempts <= delays.length;
  await update({
    syncStatus: delayed ? "pending" : result.status === "written" ? "written" : "needs-review",
    syncReason: result.reason || (["retry", "off"].includes(result.status) ? "unavailable" : result.status),
    syncAttempts: attempts,
    syncDue: delayed ? iso(now() + delays[attempts - 1] * 60000) : "",
    actHistoryIds: JSON.stringify(result.historyIds || []),
  });
}

async function run(deps = { store, act, now: Date.now }) {
  const client = await deps.store.contactActivityTable();
  const filter = odata`RowKey ge ${"activity-"} and RowKey lt ${"activity."} and syncStatus eq ${"pending"} and syncDue gt ${""} and syncDue le ${iso(deps.now())}`;
  const began = deps.now();
  let count = 0;
  for await (const row of client.listEntities({ queryOptions: { filter }, maxPageSize: 20 })) {
    await processActivity(client, row, deps.act, deps.now);
    if (++count >= 20 || deps.now() - began > 45000) break;
  }
}
module.exports = async function () { await run(); };
module.exports.processActivity = processActivity;
module.exports.run = run;
