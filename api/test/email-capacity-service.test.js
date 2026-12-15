"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const service = require("../shared/email-service");
const capacity = require("../shared/email-limit-guard");

test("delivery plans count the final To and advisor Cc envelope, not stale batch totals", async () => {
  const batch = { id: "b1", status: "editing", externalCount: 99 };
  const messages = [
    { id: "m1", recipientEmail: "advisor@ubs.com",
      teammateCc: ["partner@ubs.com", "rep@eicatlanta.com"] },
    { id: "m2", recipientEmail: "colleague@eicatlanta.com", teammateCc: [] },
  ];
  const cfg = { calendarCapacityEnabled: true, dailyExternalLimit: 25,
    cancellationSeconds: 20, mailboxIntervalSeconds: 10,
    internalDomains: new Set(["eicatlanta.com"]) };
  const result = await service.capacityPlan({ id: "u1" }, {
    batchId: "b1", dailyStartTime: "10:30",
  }, {
    store: { getBatch: async () => batch, listMessages: async () => messages },
    core: { config: () => cfg },
    limitGuard: {
      capacitySnapshot: async () => ({ days: [] }),
      previewPlan: capacity.previewPlan,
    },
  });
  assert.equal(result.deliveryPlan.recipientCount, 2);
  assert.equal(result.deliveryPlan.externalUnits, 2,
    "one external To plus one external advisor teammate Cc consumes two units");
  assert.equal(result.deliveryPlan.days[0].units, 2);
  assert.equal(result.deliveryPlan.dailyStartTime, "10:30");
});

test("a new plan finishes deferred release from a prior schedule review", async () => {
  let batch = { id: "b1", status: "editing", etag: "v1",
    capacityReservationId: "b1-p1", capacityPlanHash: "old-hash" };
  const released = [];
  const cfg = { calendarCapacityEnabled: true, dailyExternalLimit: 25,
    cancellationSeconds: 20, mailboxIntervalSeconds: 10,
    internalDomains: new Set(["eicatlanta.com"]) };
  const result = await service.capacityPlan({ id: "u1" }, { batchId: "b1" }, {
    store: {
      getBatch: async () => batch,
      patchBatch: async (_user, _batch, patch, etag) => {
        assert.equal(etag, "v1"); batch = { ...batch, ...patch, etag: "v2" }; return batch;
      },
      listMessages: async () => [{ id: "m1", recipientEmail: "advisor@ubs.com", teammateCc: [] }],
    },
    core: { config: () => cfg },
    limitGuard: {
      assertReservation: async () => ({ assignments: [{ key: "m1" }] }),
      releaseAllocations: async (_user, reservationId, keys) => released.push({ reservationId, keys }),
      capacitySnapshot: async () => ({ days: [] }),
      previewPlan: capacity.previewPlan,
    },
  });
  assert.deepEqual(released, [{ reservationId: "b1-p1", keys: ["m1"] }]);
  assert.equal(batch.capacityReservationId, "");
  assert.equal(result.deliveryPlan.fit, true);
});

test("an individual override changes the daily plan without changing the default", async () => {
  const cfg = { calendarCapacityEnabled: true, dailyExternalLimit: 25,
    cancellationSeconds: 20, mailboxIntervalSeconds: 10,
    internalDomains: new Set(["eicatlanta.com"]) };
  const seen = [];
  const result = await service.capacityPlan({ id: "u1" }, { batchId: "b1" }, {
    store: {
      getDailyCap: async (userId) => userId === "u1" ? 75 : null,
      getBatch: async () => ({ id: "b1", status: "editing" }),
      listMessages: async () => [{ id: "m1", recipientEmail: "advisor@ubs.com" }],
    },
    core: { config: () => ({ ...cfg }) },
    limitGuard: {
      capacitySnapshot: async (_user, options) => {
        seen.push(options.limit); return { days: [] };
      },
      previewPlan: capacity.previewPlan,
    },
  });
  assert.deepEqual(seen, [75]);
  assert.equal(result.deliveryPlan.dailyLimit, 75);
  assert.equal(cfg.dailyExternalLimit, 25);
});

test("an individual mailbox interval spaces the plan and does not change the default", async () => {
  const cfg = { calendarCapacityEnabled: true, dailyExternalLimit: 25,
    cancellationSeconds: 20, mailboxIntervalSeconds: 20,
    internalDomains: new Set(["eicatlanta.com"]) };
  const messages = [
    { id: "m1", recipientEmail: "a@ubs.com" },
    { id: "m2", recipientEmail: "b@ubs.com" },
  ];
  async function plan(userId) {
    return service.capacityPlan({ id: userId }, { batchId: "b1" }, {
      store: {
        getMailboxInterval: async (id) => id === "u1" ? 60 : null,
        getBatch: async () => ({ id: "b1", status: "editing" }),
        listMessages: async () => messages,
      },
      core: { config: () => ({ ...cfg }) },
      limitGuard: { capacitySnapshot: async () => ({ days: [] }),
        previewPlan: capacity.previewPlan },
    });
  }
  const slower = (await plan("u1")).deliveryPlan;
  const normal = (await plan("u2")).deliveryPlan;
  assert.equal(slower.mailboxIntervalSeconds, 60);
  assert.equal(normal.mailboxIntervalSeconds, 20);
  assert.notEqual(slower.hash, normal.hash);
  assert.equal(cfg.mailboxIntervalSeconds, 20);
});

for (const limit of [200, 300]) test(`a ${limit}-recipient override does not stop a campaign at the 25-person default`, async () => {
  const cfg = { calendarCapacityEnabled: true, dailyExternalLimit: 25,
    cancellationSeconds: 20, mailboxIntervalSeconds: 20,
    internalDomains: new Set(["eicatlanta.com"]) };
  const messages = Array.from({ length: limit + 1 }, (_, i) => ({
    id: `m${i + 1}`, recipientEmail: `advisor${i + 1}@example.com`, teammateCc: [],
  }));
  const st = {
    getDailyCap: async (userId) => userId === "high-cap" ? limit : null,
    getBatch: async () => ({ id: "b1", status: "editing" }),
    listMessages: async () => messages,
  };
  const guard = {
    capacitySnapshot: async () => ({ days: [] }),
    previewPlan: (ordered, options) => capacity.previewPlan(ordered, {
      ...options, nowMs: Date.parse("2026-09-24T12:00:00Z"),
      startUtc: "2026-09-24T12:01:00Z",
    }),
  };
  const high = await service.capacityPlan({ id: "high-cap" },
    { batchId: "b1" }, { store: st, core: { config: () => ({ ...cfg }) }, limitGuard: guard });
  assert.equal(high.deliveryPlan.dailyLimit, limit);
  assert.deepEqual(high.deliveryPlan.days.map((day) => day.messageCount), [limit, 1]);
  const ordinary = await service.capacityPlan({ id: "ordinary" },
    { batchId: "b1" }, { store: st, core: { config: () => ({ ...cfg }) }, limitGuard: guard });
  assert.equal(ordinary.deliveryPlan.dailyLimit, 25);
  assert.equal(ordinary.deliveryPlan.days[0].messageCount, 25);
});

test("manual mailbox limits display the current minimums and accept only authorized values", async () => {
  const handler = require("../email/index");
  const store = require("../shared/email-store");
  const saved = Object.fromEntries(["listConnections", "listDailyCaps", "listMailboxIntervals", "setDailyCap"]
    .map((key) => [key, store[key]]));
  const writes = [];
  store.listConnections = async () => [
    { userId: "rep", mailbox: "rep@eicatlanta.com" },
    { userId: "custom", mailbox: "sales@eicatlanta.com" },
  ];
  store.listDailyCaps = async () => [{ userId: "rep", limit: 30 }, { userId: "custom", limit: 90 }];
  store.listMailboxIntervals = async () => [{ userId: "rep", seconds: 5 }, { userId: "custom", seconds: 25 }];
  store.setDailyCap = async (_who, userId, limit) => {
    writes.push({ userId, limit }); return { userId, limit };
  };
  async function request(method, op, body, admin = true) {
    const context = { log: { error: () => {} } };
    const principal = Buffer.from(JSON.stringify({ userId: "admin", userDetails: "Admin",
      userRoles: admin ? ["authenticated", "EmailAdministrator"] : ["authenticated"] })).toString("base64");
    await handler(context, { method, query: { op }, body,
      headers: { "x-ms-client-principal": principal } });
    return { status: context.res.status, body: JSON.parse(context.res.body) };
  }
  const defaults = { EMAIL_EXTERNAL_DAILY_LIMIT: "40", EMAIL_MAILBOX_INTERVAL_SECONDS: "10" };
  const priorEnv = Object.fromEntries(Object.keys(defaults).map((key) => [key, process.env[key]]));
  Object.assign(process.env, defaults);
  try {
    const settings = await request("GET", "daily_caps");
    assert.equal(settings.status, 200);
    assert.equal(settings.body.maxLimit, 300);
    assert.equal(settings.body.defaultLimit, 40);
    assert.equal(settings.body.defaultIntervalSeconds, 10);
    const [rep, custom] = settings.body.reps;
    assert.equal(rep.limit, 40);
    assert.equal(rep.intervalSeconds, 10);
    assert.equal(rep.override, null);
    assert.equal(rep.intervalOverride, null);
    assert.equal(custom.limit, 90);
    assert.equal(custom.intervalSeconds, 25);
    assert.equal(custom.override.limit, 90);
    assert.equal(custom.intervalOverride.seconds, 25);
    process.env.EMAIL_EXTERNAL_DAILY_LIMIT = "60";
    const updated = await request("GET", "daily_caps");
    assert.equal(updated.body.defaultLimit, 60);
    assert.equal(updated.body.reps[0].limit, 60);
    assert.equal(updated.body.reps[1].limit, 90);
    assert.equal((await request("POST", "set_daily_cap", { userId: "rep", limit: 59 })).status, 400);
    assert.equal((await request("POST", "set_daily_cap", { userId: "rep", limit: 300 })).status, 200);
    assert.equal((await request("POST", "set_daily_cap", { userId: "rep", limit: 301 })).status, 400);
    assert.equal((await request("POST", "set_daily_cap", { userId: "rep", limit: 300 }, false)).status, 403);
    assert.deepEqual(writes, [{ userId: "rep", limit: 300 }]);
  } finally {
    Object.assign(store, saved);
    for (const [key, value] of Object.entries(priorEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("Settings returns configured colleagues to a signed-in user without loading the email catalog", async () => {
  const handler = require("../email/index");
  const saved = process.env.EMAIL_INTERNAL_RECIPIENTS;
  process.env.EMAIL_INTERNAL_RECIPIENTS = "Teammate <teammate@eicatlanta.com>";
  const principal = Buffer.from(JSON.stringify({
    userId: "settings-test-user", userDetails: "Rep", userRoles: ["authenticated"],
  })).toString("base64");
  try {
    const context = { log: { error: () => {} } };
    await handler(context, { method: "GET", query: { op: "settings" },
      headers: { "x-ms-client-principal": principal } });
    assert.equal(context.res.status, 200);
    const body = JSON.parse(context.res.body);
    assert.deepEqual(body.internalRecipients,
      [{ address: "teammate@eicatlanta.com", name: "Teammate" }]);
    assert.equal(body.isAdmin, false);
    const anonymous = { log: { error: () => {} } };
    await handler(anonymous, { method: "GET", query: { op: "settings" }, headers: {} });
    assert.equal(anonymous.res.status, 401);
  } finally {
    if (saved === undefined) delete process.env.EMAIL_INTERNAL_RECIPIENTS;
    else process.env.EMAIL_INTERNAL_RECIPIENTS = saved;
  }
});

test("only a verified asset holder with the matching address is exempt from daily capacity", async t => {
  const hash = email => require("node:crypto").createHash("sha256").update(email).digest("hex");
  t.mock.method(require("../shared/act-directory"), "assetAddresses", () =>
    ({"111":hash("client@ubs.com"), "222":hash("partner@ubs.com")}));
  const messages = [
    {id:"1", contactId:"111", recipientEmail:"Client@ubs.com", teammateCc:["partner@ubs.com"],teammateCcCrds:["222"]},
    {id:"2", contactId:"111", recipientEmail:"other@ubs.com"},
    {id:"3", contactId:"333", recipientEmail:"client@ubs.com"},
  ];
  const {deliveryPlan} = await service.capacityPlan({id:"u1"}, {batchId:"b1"}, {
    store:{getBatch:async()=>({id:"b1",status:"editing"}), listMessages:async()=>messages},
    core:{config:()=>({calendarCapacityEnabled:true,dailyExternalLimit:25,cancellationSeconds:20,
      mailboxIntervalSeconds:10,internalDomains:new Set(["eicatlanta.com"])})},
    limitGuard:{capacitySnapshot:async()=>({days:[]}),previewPlan:capacity.previewPlan},
  });
  assert.equal(deliveryPlan.recipientCount,3);
  assert.equal(deliveryPlan.externalUnits,2);
  assert.equal(deliveryPlan.assignments.find(row=>row.key==="1").units,0);
});
