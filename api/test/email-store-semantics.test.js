"use strict";

/* The tests that would have caught the deployment blockers.
 *
 * Every one of these exercises a REAL storage behaviour that the hand-written
 * mocks could not express -- Replace deleting absent properties, ascending key
 * order, and the characters Azure refuses in a key. 186 tests passed while all
 * of this was broken, because the mocks recorded writes and modelled nothing
 * about what a write destroys.
 *
 * These drive the store's own logic against the faithful double rather than
 * re-testing the double.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { FakeTableService } = require("./helpers/fake-table");

/* The store reads its connection string at require time and builds clients
 * lazily, so it is loaded fresh with the table factory swapped out. */
function loadStore() {
  const service = new FakeTableService();
  const path = require.resolve("../shared/email-store");
  delete require.cache[path];
  process.env.AZURE_STORAGE_CONNECTION_STRING =
    "DefaultEndpointsProtocol=https;AccountName=test;AccountKey=dGVzdA==;EndpointSuffix=core.windows.net";
  const store = require(path);
  const dataTables = require.resolve("@azure/data-tables");
  const real = require.cache[dataTables].exports.TableClient.fromConnectionString;
  require.cache[dataTables].exports.TableClient.fromConnectionString =
    (_conn, name) => service.table(name);
  return { store, service, restore: () => {
    require.cache[dataTables].exports.TableClient.fromConnectionString = real;
    delete require.cache[path];
  } };
}

function connection(overrides = {}) {
  return {
    partitionKey: "u1", rowKey: "graph", userName: "Bo",
    homeAccountId: "home-1", mailboxId: "u1", mailbox: "bo@example.test",
    profileJson: JSON.stringify({ id: "u1", profileVersion: 2 }),
    tokenCache: "cache-one", connectedUtc: "2026-08-24T12:00:00Z",
    needsReconnect: false, etag: 'W/"1"',
    ...overrides,
  };
}

test("batch source-list names and follow-up copy provenance survive storage without the active list", async () => {
  const { store, restore } = loadStore();
  try {
    await store.createBatch({ id: "u1", name: "Rep" }, { id: "source-batch",
      sourceListId: "deleted-list", sourceListName: "Priority contacts-SH", sourceRecipientName: "Bo Ladyman",
      recipientCount: 1 });
    const saved = await store.getBatch("u1", "source-batch");
    assert.equal(saved.sourceListName, "Priority contacts-SH");
    assert.equal(saved.sourceRecipientName, "Bo Ladyman");
    const paused=await store.patchBatch("u1",saved.id,{status:"paused",pauseReason:"bounces",
      reviewedHardBounces:5,domainWarning:"Check example.test"},saved.etag);
    assert.equal(paused.pauseReason,"bounces");
    assert.equal(paused.reviewedHardBounces,5);
    assert.equal(paused.domainWarning,"Check example.test");
    assert.equal((await store.listBatches("u1",0,true))[0].id,saved.id);
    await store.patchBatch("u1", saved.id, { status: "completed" }, paused.etag);
    assert.equal((await store.listBatches("u1"))[0].sourceListName, "Priority contacts-SH");
    await store.createMessage("u1", "source-batch", { id: "m", ordinal: 0,
      followUpOfGraphId: "original", originalAttachmentCount: 1,
      teammateCcJson: '["mate@example.com"]', teammateCcCrdsJson: '["123"]' });
    const m = await store.getMessage("u1", "source-batch", "m");
    assert.equal(m.originalAttachmentCount, 1);
    assert.deepEqual(m.teammateCc, ["mate@example.com"]);
    assert.deepEqual(m.teammateCcCrds, ["123"]);
  } finally { restore(); }
});

/* Load email-auth with deterministic MSAL, crypto and store seams. The module
 * itself remains unchanged apart from its real retry logic; only its external
 * systems are replaced. */
function loadAuthHarness({ current: initial, acquire, put }) {
  const store = require("../shared/email-store");
  const crypt = require("../shared/email-crypto");
  const msal = require("@azure/msal-node");
  const authPath = require.resolve("../shared/email-auth");
  const settingKeys = ["GRAPH_CLIENT_ID", "GRAPH_CLIENT_SECRET", "GRAPH_TENANT_ID", "GRAPH_REDIRECT_URI"];
  const saved = {
    getConnection: store.getConnection, putConnection: store.putConnection,
    encrypt: crypt.encrypt, decrypt: crypt.decrypt,
    cca: msal.ConfidentialClientApplication,
    interaction: msal.InteractionRequiredAuthError,
    env: Object.fromEntries(settingKeys.map((key) => [key, process.env[key]])),
  };
  let current = { ...initial };
  const caches = [];
  class InteractionRequiredAuthError extends Error {}
  class FakeCca {
    constructor() {
      this.cache = "";
      this.tokenCache = {
        deserialize: (value) => { this.cache = value; },
        getAllAccounts: async () => [{ homeAccountId: "home-1" }],
        serialize: () => `${this.cache}-rotated`,
      };
    }
    getTokenCache() { return this.tokenCache; }
    async acquireTokenSilent() {
      caches.push(this.cache);
      return acquire(this.cache, InteractionRequiredAuthError);
    }
  }
  store.getConnection = async () => current && { ...current };
  store.putConnection = async (userId, value, etag) => {
    const result = await put({ userId, value: { ...value }, etag, current: { ...current },
      setCurrent: (next) => { current = { ...next }; } });
    if (result) current = { ...result };
    return current && { ...current };
  };
  crypt.decrypt = (value) => value;
  crypt.encrypt = (value) => value;
  msal.ConfidentialClientApplication = FakeCca;
  msal.InteractionRequiredAuthError = InteractionRequiredAuthError;
  for (const [key, value] of Object.entries({ GRAPH_CLIENT_ID: "client", GRAPH_CLIENT_SECRET: "secret",
    GRAPH_TENANT_ID: "tenant", GRAPH_REDIRECT_URI: "https://example.test/callback" }))
    process.env[key] = value;
  delete require.cache[authPath];
  const auth = require(authPath);
  return { auth, caches, current: () => ({ ...current }), restore: () => {
    delete require.cache[authPath];
    store.getConnection = saved.getConnection;
    store.putConnection = saved.putConnection;
    crypt.encrypt = saved.encrypt;
    crypt.decrypt = saved.decrypt;
    msal.ConfidentialClientApplication = saved.cca;
    msal.InteractionRequiredAuthError = saved.interaction;
    for (const key of settingKeys) {
      if (saved.env[key] === undefined) delete process.env[key];
      else process.env[key] = saved.env[key];
    }
  } };
}

function conflict() {
  const err = new Error("stale etag");
  err.statusCode = 412;
  return err;
}

test("retry preparation persists ancestry and atomically retires all source rows", async () => {
  const { store, restore } = loadStore();
  try {
    await store.createBatch({ id: "u1", name: "Rep" }, { id: "child", status: "building",
      retrySourceBatchId: "parent", retrySourceMessageIds: ["m1", "m2"] });
    const child = await store.getBatch("u1", "child");
    assert.equal(child.retrySourceBatchId, "parent");
    assert.deepEqual(child.retrySourceMessageIds, ["m1", "m2"]);
    assert.equal(child.mode, ""); assert.equal(child.approvedUtc, "");
    for (const id of ["m1", "m2"]) await store.createMessage("u1", "parent", { id, ordinal: 0, state: "failed" });
    const stale = await store.listMessages("u1", "parent");
    await store.patchMessage("u1", "parent", "m2", { outlookCheckStatus: "draft" }, stale[1].etag);
    await assert.rejects(store.reserveRetryMessages("u1", "parent", stale, "child"), e => e.statusCode === 412);
    assert.ok((await store.listMessages("u1", "parent")).every(m => !m.retryBatchId && m.state === "failed"));
    await store.reserveRetryMessages("u1", "parent", await store.listMessages("u1", "parent"), "child");
    const original = await store.getMessage("u1", "parent", "m1");
    assert.equal(original.retryBatchId, "child"); assert.equal(original.retryOriginalState, "failed");
    assert.equal(original.retryPreparedBy, "u1"); assert.ok(original.retryPreparedUtc);
    assert.equal(original.state, "canceled");
    await store.patchMessage("u1", "parent", "m1", { state: "draft_pending" }, original.etag);
    assert.equal(await store.claimMessage("u1", "parent", "m1", ["draft_pending"], "draft_creating"), null);
    await store.createMessage("u1", "child", { id: "new", ordinal: 0, retryOfBatchId: "parent",
      retryOfMessageId: "m1", subjectOverridden: true, bodyOverridden: true, followUpOfGraphId: "sent-original" });
    const copy = await store.getMessage("u1", "child", "new");
    assert.equal(copy.retryOfBatchId, "parent"); assert.equal(copy.retryOfMessageId, "m1");
    assert.equal(copy.subjectOverridden, true); assert.equal(copy.bodyOverridden, true);
    assert.equal(copy.followUpOfGraphId, "sent-original"); assert.equal(copy.reviewed, false);
  } finally { restore(); }
});

test("manual exclusion and Outlook-check evidence survive real store round trips", async () => {
  const { store, restore } = loadStore();
  try {
    await store.createMessage("u1", "b1", { id: "m1", ordinal: 0, state: "failed" });
    const original = await store.getMessage("u1", "b1", "m1");
    const marked = await store.patchMessage("u1", "b1", "m1", {
      state: "canceled", handledManuallyUtc: "2026-09-21T13:00:00Z",
      handledManuallyBy: "u1", outlookCheckStatus: "not_found",
      outlookCheckedUtc: "2026-09-21T12:59:00Z",
    }, original.etag);
    assert.equal(marked.handledManuallyBy, "u1");
    assert.equal(marked.outlookCheckStatus, "not_found");
    assert.equal(marked.outlookCheckedUtc, "2026-09-21T12:59:00Z");
    // Even a legacy caller writing a runnable state cannot erase the exclusion.
    await store.patchMessage("u1", "b1", "m1", { state: "draft_pending" }, marked.etag);
    assert.equal(await store.claimMessage("u1", "b1", "m1", ["draft_pending"], "draft_creating"), null);
    assert.equal((await store.getMessage("u1", "b1", "m1")).handledManuallyUtc, "2026-09-21T13:00:00Z");
  } finally { restore(); }
});

/* ---- optimistic concurrency foundations -------------------------------- */

test("connection replacement is conditional and returns the new etag", async () => {
  const { store, restore } = loadStore();
  try {
    const first = await store.putConnection("u1", connection({ etag: undefined }));
    assert.ok(first.etag);
    const second = await store.putConnection("u1", { ...first, tokenCache: "cache-two" }, first.etag);
    assert.notEqual(second.etag, first.etag);
    await assert.rejects(
      () => store.putConnection("u1", { ...first, tokenCache: "stale-cache" }, first.etag),
      (err) => err.statusCode === 412);
    assert.equal((await store.getConnection("u1")).tokenCache, "cache-two",
      "a stale refresh must never replace the cache that won");
  } finally { restore(); }
});

test("projection creation has one winner and stale folds cannot overwrite manual work", async () => {
  const { store, restore } = loadStore();
  try {
    const created = await store.putEngagementProjection("u1", "111", {
      lastActivityAt: "2026-08-24T12:00:00Z", replyState: "new",
    });
    assert.ok(created.etag);
    await store.putEngagement("u1", "111", {
      replyState: "done", actedAt: "2026-08-24T13:00:00Z",
    });
    await assert.rejects(
      () => store.putEngagementProjection("u1", "111", {
        lastActivityAt: "2026-08-24T14:00:00Z", replyState: "new",
      }, created.etag),
      (err) => err.statusCode === 412);
    const after = await store.getEngagement("u1", "111");
    assert.equal(after.replyState, "done");
    assert.equal(after.actedAt, "2026-08-24T13:00:00Z");
    await assert.rejects(
      () => store.putEngagementProjection("u1", "111", { lastActivityAt: "later" }),
      (err) => err.statusCode === 409,
      "two first writers must not silently become an upsert");
  } finally { restore(); }
});

test("the faithful double makes a transaction atomic on an etag conflict", async () => {
  const service = new FakeTableService();
  const table = service.table("ConcurrencyTest");
  const one = await table.createEntity({ partitionKey: "p", rowKey: "one", value: 1 });
  await table.createEntity({ partitionKey: "p", rowKey: "two", value: 2 });
  await assert.rejects(() => table.submitTransaction([
    ["update", { partitionKey: "p", rowKey: "one", value: 10 }, "Merge", { etag: one.etag }],
    ["delete", { partitionKey: "p", rowKey: "two" }, { etag: 'W/"stale"' }],
  ]), (err) => err.statusCode === 412);
  assert.equal((await table.getEntity("p", "one")).value, 1,
    "the successful first action must roll back when the second conflicts");
  assert.equal((await table.getEntity("p", "two")).value, 2);
});

test("recordActivity rolls its event back when the marker update conflicts", async () => {
  const { store, service, restore } = loadStore();
  try {
    const activity = service.table("EmailActivity");
    const markerKey = store.dirtyMarkerKey("u1");
    await activity.createEntity({ partitionKey: "111", rowKey: markerKey,
      kind: "engagement_dirty", userId: "u1", advisorCrd: "111", status: "pending" });
    const realUpdate = activity.updateEntity.bind(activity);
    activity.updateEntity = async (entity, ...args) => {
      if (entity.rowKey === markerKey) throw Object.assign(new Error("forced conflict"), { statusCode: 412 });
      return realUpdate(entity, ...args);
    };
    await assert.rejects(() => store.recordActivity({ userId: "u1", advisorCrd: "111",
      graphMessageId: "atomic", occurredAt: "2026-08-24T12:00:00Z",
      direction: "inbound", classification: "reply" }),
    (err) => err.code === "email_activity_changed");
    assert.equal(service.all("EmailActivity").length, 1,
      "the event action must roll back when the marker action fails");
  } finally { restore(); }
});

/* ---- token cache concurrency -------------------------------------------- */

test("tokenFor reloads the winning cache and repeats silent acquisition after 412", async () => {
  let writes = 0;
  const h = loadAuthHarness({
    current: connection(),
    acquire: async (cache) => ({ accessToken: `token:${cache}` }),
    put: async ({ value, etag, setCurrent }) => {
      writes++;
      if (writes === 1) {
        assert.equal(etag, 'W/"1"');
        setCurrent(connection({ tokenCache: "cache-two", etag: 'W/"2"' }));
        throw conflict();
      }
      assert.equal(etag, 'W/"2"');
      return { ...value, etag: 'W/"3"' };
    },
  });
  try {
    const result = await h.auth.tokenFor("u1");
    assert.equal(result.accessToken, "token:cache-two");
    assert.deepEqual(h.caches, ["cache-one", "cache-two"],
      "a 412 retries acquisition from the new encrypted cache, not the stale write");
    assert.equal(h.current().tokenCache, "cache-two-rotated");
  } finally { h.restore(); }
});

test("a stale interaction-required result cannot mark a reconnected mailbox", async () => {
  let writes = 0;
  const h = loadAuthHarness({
    current: connection(),
    acquire: async (cache, Interaction) => {
      if (cache === "cache-one") throw new Interaction("reconnect");
      return { accessToken: `token:${cache}` };
    },
    put: async ({ value, etag, setCurrent }) => {
      writes++;
      if (writes === 1) {
        assert.equal(value.needsReconnect, true);
        setCurrent(connection({ tokenCache: "oauth-cache", etag: 'W/"9"', needsReconnect: false }));
        throw conflict();
      }
      assert.equal(etag, 'W/"9"');
      return { ...value, etag: 'W/"10"' };
    },
  });
  try {
    const result = await h.auth.tokenFor("u1");
    assert.equal(result.accessToken, "token:oauth-cache");
    assert.equal(h.current().needsReconnect, false,
      "the OAuth callback that won must remain authoritative");
    assert.deepEqual(h.caches, ["cache-one", "oauth-cache"]);
  } finally { h.restore(); }
});

test("tokenFor stops after a bounded number of connection conflicts", async () => {
  let version = 1;
  const h = loadAuthHarness({
    current: connection(),
    acquire: async (cache) => ({ accessToken: `token:${cache}` }),
    put: async ({ setCurrent }) => {
      version++;
      setCurrent(connection({ tokenCache: `cache-${version}`, etag: `W/"${version}"` }));
      throw conflict();
    },
  });
  try {
    await assert.rejects(() => h.auth.tokenFor("u1"),
      (err) => err.statusCode === 409 && err.code === "graph_connection_changed");
    assert.equal(h.caches.length, 3, "conflict retries must be bounded");
  } finally { h.restore(); }
});

/* ---- the watermark ------------------------------------------------------- */

test("a failed sweep does not erase the watermark it had", async () => {
  const { store, restore } = loadStore();
  try {
    await store.putSweepState("u1", "reply", {
      watermarkUtc: "2026-08-22T10:00:00Z", lastOkUtc: "2026-08-22T10:00:05Z",
      lookupHash: "hash-1", backfillUntilUtc: "2026-08-24T12:00:00Z",
    });
    // The error path writes health fields and nothing else. Under Replace this
    // deleted the watermark and sent the rep back to a 48-hour window.
    const written = await store.putSweepState("u1", "reply",
      { lastError: "graph_reconnect_required" });
    const after = await store.getSweepState("u1", "reply");
    assert.equal(after.watermarkUtc, "2026-08-22T10:00:00Z",
      "one failed run must not undo days of progress");
    assert.equal(after.lastError, "graph_reconnect_required");
    assert.equal(after.lookupHash, "hash-1");
    assert.equal(after.backfillUntilUtc, "2026-08-24T12:00:00Z");
    assert.equal(written.etag, after.etag, "the write returns the stored generation's ETag");
    assert.equal(written.watermarkUtc, after.watermarkUtc,
      "the returned row includes fields preserved by Merge");
  } finally { restore(); }
});

test("a stale sweep cannot move the watermark or clear a newer backfill generation", async () => {
  const { store, restore } = loadStore();
  try {
    const atStart = await store.putSweepState("u1", "reply", {
      watermarkUtc: "2026-08-22T10:00:00Z", backfillUntilUtc: "",
    });
    const newer = await store.putSweepState("u1", "reply", {
      watermarkUtc: "2026-07-01T00:00:00Z",
      backfillUntilUtc: "2026-08-24T12:00:00Z",
      backfillStartedUtc: "2026-08-24T12:00:00Z",
    });

    await assert.rejects(() => store.putSweepState("u1", "reply", {
      watermarkUtc: "2026-08-24T12:05:00Z", lastOkUtc: "2026-08-24T12:05:00Z",
      backfillUntilUtc: "",
    }, { ifMatch: atStart.etag }), (err) => err.statusCode === 412);

    const after = await store.getSweepState("u1", "reply");
    assert.equal(after.etag, newer.etag);
    assert.equal(after.watermarkUtc, "2026-07-01T00:00:00Z");
    assert.equal(after.backfillUntilUtc, "2026-08-24T12:00:00Z");
    assert.equal(after.backfillStartedUtc, "2026-08-24T12:00:00Z");
  } finally { restore(); }
});

test("create-only sweep progress loses to concurrent first state creation", async () => {
  const { store, restore } = loadStore();
  try {
    assert.equal(await store.getSweepState("u1", "reply"), null);
    const winner = await store.putSweepState("u1", "reply", {
      watermarkUtc: "2026-07-01T00:00:00Z",
      backfillUntilUtc: "2026-08-24T12:00:00Z",
    });
    await assert.rejects(() => store.putSweepState("u1", "reply", {
      watermarkUtc: "2026-08-24T12:00:00Z", backfillUntilUtc: "",
    }, { ifMatch: null }), (err) => err.statusCode === 409);
    const after = await store.getSweepState("u1", "reply");
    assert.equal(after.etag, winner.etag);
    assert.equal(after.watermarkUtc, "2026-07-01T00:00:00Z");
    assert.equal(after.backfillUntilUtc, "2026-08-24T12:00:00Z");
    await assert.rejects(() => store.putSweepState("u2", "reply", {
      watermarkUtc: "2026-08-24T12:00:00Z",
    }, { ifMatch: undefined }), (err) => err.statusCode === 500
      && err.code === "sweep_state_etag_required");
  } finally { restore(); }
});

test("the watermark can still be moved forward", async () => {
  const { store, restore } = loadStore();
  try {
    await store.putSweepState("u1", "reply", { watermarkUtc: "2026-08-22T10:00:00Z" });
    await store.putSweepState("u1", "reply", { watermarkUtc: "2026-08-22T11:00:00Z", lastError: "" });
    const after = await store.getSweepState("u1", "reply");
    assert.equal(after.watermarkUtc, "2026-08-22T11:00:00Z");
  } finally { restore(); }
});

/* ---- activity ordering --------------------------------------------------- */

test("the timeline returns the NEWEST rows, not the oldest", async () => {
  const { store, restore } = loadStore();
  try {
    // 40 rows over 40 days, written oldest-first so insertion order cannot be
    // what makes this pass.
    for (let i = 0; i < 40; i++) {
      await store.recordActivity({
        userId: "u1", advisorCrd: "111", direction: "inbound", classification: "reply",
        occurredAt: new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
        graphMessageId: `g${i}`, advisorEmail: "advisor@ml.com",
      });
    }
    const rows = await store.listActivity("111", 5);
    assert.equal(rows.length, 5);
    const got = rows.map((r) => r.occurredAt);
    const expected = [39, 38, 37, 36, 35]
      .map((i) => new Date(Date.UTC(2026, 0, i + 1)).toISOString());
    assert.deepEqual(got, expected,
      "a cut taken in key order must keep the most recent activity");
  } finally { restore(); }
});

test("a Graph id containing a slash does not blow up a row key", async () => {
  const { store, restore } = loadStore();
  try {
    // Graph immutable ids are base64-flavoured; "/" is legal in one and illegal
    // in an Azure Table key. clean() only truncated, so this used to throw.
    const nasty = "AAkALgAAAAAAHYQDEapmEc2byACqAC/EWg==";
    await store.recordActivity({
      userId: "u1", advisorCrd: "111", direction: "inbound",
      occurredAt: "2026-08-22T10:00:00Z", graphMessageId: nasty,
    });
    await store.markReplySeen("u1", nasty, "reply");
    assert.equal(await store.replyAlreadySeen("u1", nasty), true);
    const rows = await store.listActivity("111", 5);
    assert.equal(rows[0].graphMessageId, nasty, "the id is preserved as a property");
  } finally { restore(); }
});

/* ---- the engagement projection ------------------------------------------- */

test("bounce dismissal time is serialized separately from reply actedAt", async () => {
  const { store, restore } = loadStore();
  try {
    const dismissedAt = "2026-08-24T15:00:00.000Z";
    await store.putEngagement("u1", "111", {
      bounceDismissed: true, bounceDismissedAt: dismissedAt,
    });
    const after = await store.getEngagement("u1", "111");
    assert.equal(after.bounceDismissed, true);
    assert.equal(after.bounceDismissedAt, dismissedAt,
      "the bounce identity must survive the storage whitelist");
    assert.equal(after.actedAt, undefined,
      "dismissing address work must not fabricate a handled-reply timestamp");
  } finally { restore(); }
});

test("a duplicate observation preserves first provenance, marker age, and changes its ETag", async () => {
  const { store, restore } = loadStore();
  try {
    const base = { userId: "u1", advisorCrd: "111", direction: "inbound",
      classification: "reply", occurredAt: "2026-08-24T10:00:00Z", graphMessageId: "same" };
    const first = await store.recordActivity(base);
    const second = await store.recordActivity({ ...base, historicalImport: true,
      seedBeforeUtc: "2026-08-24T12:00:00Z" });
    assert.equal(second.historicalImport, false, "a later backfill cannot rewrite current provenance");
    assert.notEqual(second.dirtyMarker.etag, first.dirtyMarker.etag);
    assert.equal(second.dirtyMarker.dirtyAtUtc, first.dirtyMarker.dirtyAtUtc,
      "new events in one pending generation preserve oldest-dirty telemetry");
    assert.equal(second.dirtyMarker.historicalOnly, false);
  } finally { restore(); }
});

test("one current event defeats historical marker seeding for the pending generation", async () => {
  const { store, restore } = loadStore();
  try {
    const historical = await store.recordActivity({ userId: "u1", advisorCrd: "111",
      direction: "inbound", classification: "reply", occurredAt: "2025-01-01T00:00:00Z",
      graphMessageId: "history", historicalImport: true,
      seedBeforeUtc: "2026-08-24T12:00:00Z" });
    assert.equal(historical.dirtyMarker.historicalOnly, true);
    const current = await store.recordActivity({ userId: "u1", advisorCrd: "111",
      direction: "inbound", classification: "reply", occurredAt: "2026-08-24T13:00:00Z",
      graphMessageId: "current", historicalImport: false,
      seedBeforeUtc: "2026-08-24T12:00:00Z" });
    assert.equal(current.dirtyMarker.historicalOnly, false);
    assert.equal(current.dirtyMarker.seedBeforeUtc, "");
    const laterHistory = await store.recordActivity({ userId: "u1", advisorCrd: "111",
      direction: "outbound", classification: "sent", occurredAt: "2024-01-01T00:00:00Z",
      graphMessageId: "more-history", historicalImport: true,
      seedBeforeUtc: "2026-08-24T12:00:00Z" });
    assert.equal(laterHistory.dirtyMarker.historicalOnly, false,
      "later imported rows cannot hide current work already in the generation");
  } finally { restore(); }
});

test("activity consumers exclude internal dirty markers", async () => {
  const { store, restore } = loadStore();
  try {
    await store.recordActivity({ userId: "u1", advisorCrd: "111", direction: "inbound",
      classification: "reply", occurredAt: "2026-08-24T10:00:00Z", graphMessageId: "visible" });
    const rows = await store.listActivity("111", 20);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].kind, undefined);
    assert.equal(await store.activityOwner("111", "visible"), "u1");
  } finally { restore(); }
});

test("projection activity is user-scoped and has no 500-row correctness cap", async () => {
  const { store, service, restore } = loadStore();
  try {
    const table = service.table("EmailActivity");
    // Relative rather than a fixed calendar date: this test proves pagination,
    // and an August 2026 fixture silently stopped being inside the rolling
    // 30-day count when the wall clock reached September 23.
    const recent = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    for (let i = 0; i < 510; i++) await table.createEntity({ partitionKey: "111",
      rowKey: `1000-${String(i).padStart(4, "0")}`, userId: "other",
      direction: "outbound", classification: "sent", occurredAt: recent });
    for (let i = 0; i < 525; i++) await table.createEntity({ partitionKey: "111",
      rowKey: `2000-${String(i).padStart(4, "0")}`, userId: "u1",
      direction: "outbound", classification: "sent", occurredAt: recent });
    const rows = await store.listActivityForUser("111", "u1");
    assert.equal(rows.length, 525);
    assert.ok(rows.every((row) => row.userId === "u1"));
    const state = await require("../shared/email-engagement").refresh("u1", "111", { store });
    assert.equal(state.outbound30d, 525, "the fold itself receives every same-user row");
  } finally { restore(); }
});

test("marker claims are exclusive, expire, and stale acknowledgements preserve new work", async () => {
  const { store, restore } = loadStore();
  try {
    const first = await store.recordActivity({ userId: "u1", advisorCrd: "111",
      direction: "inbound", classification: "reply", occurredAt: "2026-08-24T10:00:00Z",
      graphMessageId: "one" });
    const at = new Date("2026-08-24T12:00:00Z");
    const [a, b] = await Promise.all([
      store.claimEngagementDirty(first.dirtyMarker, { now: at, leaseSeconds: 30 }),
      store.claimEngagementDirty(first.dirtyMarker, { now: at, leaseSeconds: 30 }),
    ]);
    const claimed = a || b;
    assert.ok(claimed);
    assert.equal(Number(!!a) + Number(!!b), 1, "only one worker owns an ETag generation");
    assert.equal(await store.claimEngagementDirty(claimed,
      { now: new Date(at.getTime() + 1000), leaseSeconds: 30 }), null);
    const expired = await store.claimEngagementDirty(claimed,
      { now: new Date(at.getTime() + 31000), leaseSeconds: 30 });
    assert.ok(expired, "a crashed worker's lease is recoverable");

    await store.recordActivity({ userId: "u1", advisorCrd: "111", direction: "inbound",
      classification: "reply", occurredAt: "2026-08-24T13:00:00Z", graphMessageId: "two" });
    assert.equal(await store.ackEngagementDirty(expired), false,
      "the old generation cannot delete a marker updated by new activity");
    assert.ok(await store.getEngagementDirty("111", "u1"));
  } finally { restore(); }
});

test("a reviewed reply stays reviewed across TWO persisted refreshes", async () => {
  const { store, restore } = loadStore();
  try {
    const engagement = require("../shared/email-engagement");
    const when = new Date(Date.now() - 3 * 86400000).toISOString();
    await store.recordActivity({
      userId: "u1", advisorCrd: "111", direction: "inbound", classification: "reply",
      occurredAt: when, graphMessageId: "g1", advisorEmail: "advisor@ml.com",
    });

    await engagement.refresh("u1", "111", { store });
    assert.equal((await store.getEngagement("u1", "111")).replyState, "new");

    await engagement.setReplyState("u1", "111", "reviewed", { store });
    assert.equal((await store.getEngagement("u1", "111")).replyState, "reviewed");

    /* THE BUG: fold() read previous.actedAt and did not return it, so the next
     * refresh replaced the row without it -- and with no record that anybody
     * had acted, an old reply came back to the top of the queue as new. */
    await engagement.refresh("u1", "111", { store });
    const after = await store.getEngagement("u1", "111");
    assert.equal(after.replyState, "reviewed", "a handled reply must not re-open itself");
    assert.ok(after.actedAt, "actedAt must survive a refresh");
  } finally { restore(); }
});

test("a genuinely newer reply still re-opens a reviewed conversation", async () => {
  const { store, restore } = loadStore();
  try {
    const engagement = require("../shared/email-engagement");
    await store.recordActivity({ userId: "u1", advisorCrd: "111", direction: "inbound",
      classification: "reply", occurredAt: new Date(Date.now() - 5 * 86400000).toISOString(),
      graphMessageId: "g1", advisorEmail: "a@ml.com" });
    await engagement.refresh("u1", "111", { store });
    await engagement.setReplyState("u1", "111", "reviewed", { store });

    // Clearly after the review, not milliseconds after -- a test that depends
    // on clock resolution tells you nothing when it fails.
    await store.recordActivity({ userId: "u1", advisorCrd: "111", direction: "inbound",
      classification: "reply", occurredAt: new Date(Date.now() + 60000).toISOString(),
      graphMessageId: "g2", advisorEmail: "a@ml.com" });
    await engagement.refresh("u1", "111", { store });
    assert.equal((await store.getEngagement("u1", "111")).replyState, "new",
      "they have answered again since we last acted");
  } finally { restore(); }
});

test("a snooze silences the row and then gives it back as due", async () => {
  const { store, restore } = loadStore();
  try {
    const engagement = require("../shared/email-engagement");
    await store.recordActivity({ userId: "u1", advisorCrd: "111", direction: "inbound",
      classification: "reply", occurredAt: new Date(Date.now() - 86400000).toISOString(),
      graphMessageId: "g1", advisorEmail: "a@ml.com" });
    await engagement.refresh("u1", "111", { store });
    assert.equal((await engagement.queue("u1", { store })).count, 0,
      "Outlook owns ordinary reply notifications");

    await engagement.snooze("u1", "111", 7, { store });
    assert.equal((await engagement.queue("u1", { store })).count, 0, "not now");

    const later = Date.now() + 8 * 86400000;
    const back = await engagement.queue("u1", { store, now: later });
    assert.equal(back.count, 1, "not now is not never");
    assert.equal(back.entries[0].reason, "due");
  } finally { restore(); }
});

test("a snoozed quiet contact comes back as a follow-up due", async () => {
  const { store, restore } = loadStore();
  try {
    const engagement = require("../shared/email-engagement");
    // Replied once, long ago, and already dealt with -- so the only reason they
    // are in the queue at all is that they have gone quiet.
    await store.recordActivity({ userId: "u1", advisorCrd: "222", direction: "inbound",
      classification: "reply", occurredAt: new Date(Date.now() - 200 * 86400000).toISOString(),
      graphMessageId: "old", advisorEmail: "a@ubs.com" });
    await engagement.refresh("u1", "222", { store });
    await engagement.setReplyState("u1", "222", "done", { store });
    assert.equal((await engagement.queue("u1", { store })).count, 0,
      "relationship-maintenance candidates belong in filters, not notifications");

    await engagement.snooze("u1", "222", 14, { store });
    assert.equal((await engagement.queue("u1", { store })).count, 0);

    const back = await engagement.queue("u1", { store, now: Date.now() + 15 * 86400000 });
    assert.equal(back.entries[0].reason, "due",
      "the snooze itself is what is now due -- this is the path that reason exists for");
  } finally { restore(); }
});

test("the projection survives being thrown away and rebuilt", async () => {
  const { store, restore } = loadStore();
  try {
    const engagement = require("../shared/email-engagement");
    await store.recordActivity({ userId: "u1", advisorCrd: "111", direction: "inbound",
      classification: "reply", occurredAt: new Date(Date.now() - 86400000).toISOString(),
      graphMessageId: "g1", advisorEmail: "a@ml.com" });
    await engagement.refresh("u1", "111", { store });
    await engagement.setReplyState("u1", "111", "reviewed", { store });

    const report = await engagement.rebuild("u1", { store });
    assert.equal(report.advisors, 1);
    assert.deepEqual(report.changed, [], "a cache that matches its log has no drift");
    assert.equal((await store.getEngagement("u1", "111")).replyState, "reviewed",
      "a rebuild recomputes what the log knows and keeps what only the rep knows");
  } finally { restore(); }
});

test("the follow-up address is the newest on file, not the oldest", async () => {
  const { store, restore } = loadStore();
  try {
    const engagement = require("../shared/email-engagement");
    await store.recordActivity({ userId: "u1", advisorCrd: "111", direction: "inbound",
      classification: "reply", occurredAt: "2024-01-01T00:00:00Z",
      graphMessageId: "old", advisorEmail: "old.address@ml.com" });
    await store.recordActivity({ userId: "u1", advisorCrd: "111", direction: "inbound",
      classification: "reply", occurredAt: "2026-08-01T00:00:00Z",
      graphMessageId: "new", advisorEmail: "current.address@ml.com" });
    await engagement.refresh("u1", "111", { store });
    assert.equal((await store.getEngagement("u1", "111")).advisorEmail, "current.address@ml.com",
      "a follow-up to the old one would reach nobody, silently");
  } finally { restore(); }
});

/* ---- internal contacts, and backfill ------------------------------------- */

test("a backfill records history without queueing it as work", async () => {
  const { store, restore } = loadStore();
  try {
    const engagement = require("../shared/email-engagement");
    // Eight months old: a real reply, long since dealt with or forgotten.
    await store.recordActivity({ userId: "u1", advisorCrd: "111", direction: "inbound",
      classification: "reply", occurredAt: new Date(Date.now() - 240 * 86400000).toISOString(),
      graphMessageId: "old-reply", advisorEmail: "a@ml.com",
      historicalImport: true, seedBeforeUtc: new Date().toISOString() });

    await engagement.refresh("u1", "111", { store });
    const q = await engagement.queue("u1", { store });
    assert.equal(q.count, 0,
      "four hundred of these would destroy the queue on the first morning");
    // Still on the timeline, in full.
    assert.equal((await store.listActivity("111", 10)).length, 1);
  } finally { restore(); }
});

test("a reply arriving AFTER the backfill is current without becoming an app notification", async () => {
  const { store, restore } = loadStore();
  try {
    const engagement = require("../shared/email-engagement");
    await store.recordActivity({ userId: "u1", advisorCrd: "111", direction: "inbound",
      classification: "reply", occurredAt: new Date(Date.now() - 240 * 86400000).toISOString(),
      graphMessageId: "old-reply", advisorEmail: "a@ml.com",
      historicalImport: true, seedBeforeUtc: new Date().toISOString() });
    await engagement.refresh("u1", "111", { store });

    await store.recordActivity({ userId: "u1", advisorCrd: "111", direction: "inbound",
      classification: "reply", occurredAt: new Date(Date.now() + 60000).toISOString(),
      graphMessageId: "new-reply", advisorEmail: "a@ml.com" });
    await engagement.refresh("u1", "111", { store });
    assert.equal((await store.getEngagement("u1", "111")).replyState, "new",
      "the current reply must remain available to timeline and follow-up logic");
    assert.equal((await engagement.queue("u1", { store })).count, 0,
      "Outlook remains the notification surface for the individual reply");
  } finally { restore(); }
});
test("material route provenance and seed version survive store round-trip", async () => {
  const { store, restore } = loadStore();
  try {
    const saved = await store.putMaterialRoutes({ name: "Admin User" }, {
      seedVersion: "material-domains-v1-test",
      rules: [
        { domain: "rjf.com", channel: "rj", status: "active", source: "Roster seed",
          evidenceCount: 42, seedVersion: "material-domains-v1-test" },
        { domain: "newfirm.com", channel: "ml", status: "disabled", disabled: true },
      ],
    });
    assert.equal(saved.seedVersion, "material-domains-v1-test");
    assert.deepEqual(saved.rules.map(({ domain, channel, status, source, evidenceCount, seedVersion }) =>
      ({ domain, channel, status, source, evidenceCount, seedVersion })), [
      { domain: "newfirm.com", channel: "ml", status: "disabled", source: "Administrator",
        evidenceCount: 0, seedVersion: "material-domains-v1-test" },
      { domain: "rjf.com", channel: "rj", status: "active", source: "Roster seed",
        evidenceCount: 42, seedVersion: "material-domains-v1-test" },
    ]);

    const reread = await store.materialRoutes();
    assert.equal(reread.seedVersion, "material-domains-v1-test");
    assert.equal(reread.rules.find(r => r.domain === "rjf.com").evidenceCount, 42);
    assert.equal(reread.rules.find(r => r.domain === "newfirm.com").source, "Administrator");
    assert.equal(reread.rules.find(r => r.domain === "newfirm.com").status, "disabled");
  } finally { restore(); }
});

test("legacy mojibake batch titles read correctly and new writes are clean", async () => {
  const { store, service, restore } = loadStore();
  const broken = "Case for Value Touch \u00e2\u20ac\u201d 8/31/2026";
  const repaired = "Case for Value Touch \u2014 8/31/2026";
  try {
    const saved = await store.createBatch({ id: "u1", name: "Rep" }, {
      id: "new-batch", name: broken, attachmentIds: [], attachmentSummary: [],
      recipientCount: 1, externalCount: 1,
    });
    assert.equal(saved.name, repaired);
    assert.equal((await service.table("EmailBatches").getEntity("u1", "new-batch")).name, repaired,
      "the malformed sequence must not be persisted again");

    await service.table("EmailBatches").createEntity({
      partitionKey: "u1", rowKey: "legacy-batch", status: "editing", name: broken,
    });
    assert.equal((await store.getBatch("u1", "legacy-batch")).name, repaired,
      "an already-stored title should repair as soon as the batch is read");
  } finally { restore(); }
});

test("follow-up reminder and parent linkage survive the initial batch write", async () => {
  const { store, restore } = loadStore();
  try {
    const original = await store.createBatch({ id: "u1", name: "Rep" }, {
      id: "original", name: "Original", attachmentIds: [], attachmentSummary: [],
      recipientCount: 3, externalCount: 3, followUpDays: 7,
    });
    assert.equal(original.followUpDays, 7,
      "the reminder picker is useless if createBatch silently drops the value");

    const child = await store.createBatch({ id: "u1", name: "Rep" }, {
      id: "follow-up", name: "Follow-up", attachmentIds: [], attachmentSummary: [],
      recipientCount: 2, externalCount: 2, parentBatchId: "original",
    });
    assert.equal(child.parentBatchId, "original",
      "a follow-up must never be mistaken for another original campaign");

    const claimed = await store.patchBatch("u1", "original", {
      followUpSentUtc: "2026-09-01T12:00:00Z", followUpBatchId: "follow-up",
    });
    assert.equal(claimed.followUpBatchId, "follow-up");
  } finally { restore(); }
});

test("calendar capacity plan fields survive batch and message round trips", async () => {
  const { store, restore } = loadStore();
  try {
    await store.createBatch({ id: "u1", name: "Rep" }, {
      id: "capacity-batch", name: "Capacity", attachmentIds: [], attachmentSummary: [],
      recipientCount: 1, externalCount: 1,
    });
    await store.createMessage("u1", "capacity-batch", {
      id: "m1", ordinal: 0, recipientName: "Advisor", recipientEmail: "advisor@ubs.com",
    });
    await store.patchBatch("u1", "capacity-batch", {
      capacityReservationId: "capacity-batch-p1", capacityPlanHash: "hash-1",
      capacityTimeZone: "America/New_York", capacityPlanVersion: 1,
      capacityExternalCount: 2,
      capacityPlan: { schemaVersion: 2, hash: "hash-1", days: [{ day: "2026-09-01" }] },
    });
    await store.patchMessage("u1", "capacity-batch", "m1", {
      capacityDay: "2026-09-01", capacityUnits: 2,
      plannedSendUtc: "2026-09-01T13:00:00.000Z", capacityPlanHash: "hash-1",
      trancheIndex: 1, tranchePosition: 3,
    });
    const batch = await store.getBatch("u1", "capacity-batch");
    const message = await store.getMessage("u1", "capacity-batch", "m1");
    assert.equal(batch.capacityReservationId, "capacity-batch-p1");
    assert.equal(batch.capacityPlan.days[0].day, "2026-09-01");
    assert.equal(batch.capacityExternalCount, 2);
    assert.equal(message.capacityDay, "2026-09-01");
    assert.equal(message.capacityUnits, 2);
    assert.equal(message.plannedSendUtc, "2026-09-01T13:00:00.000Z");
    assert.equal(message.trancheIndex, 1);
    assert.equal(message.tranchePosition, 3);
  } finally { restore(); }
});
