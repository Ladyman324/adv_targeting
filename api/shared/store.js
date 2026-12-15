/* Storage and identity for the call log.
 *
 * WHY TABLE STORAGE
 * -----------------
 * The volume here is a few thousand rows a year from a sales team of six. That
 * is far below the point where a relational database earns its cost or its
 * administration. Table Storage is pennies a month, needs no server, and gives
 * point lookups on the two access patterns that actually matter: "my queue" and
 * "is this CRD on the do-not-call list".
 *
 * WHY THE DATA MODEL IS CRM-NEUTRAL
 * ---------------------------------
 * Which CRM this firm ends up on is undecided. A disposition is stored as our
 * own record first and shipped outward second, so the record survives changing
 * CRM. Nothing here builds an Act! payload or knows an Act! id; the one
 * concession is `actStatus`, a single column recording whether the outward push
 * succeeded. That belongs on the row -- "which calls never reached the CRM" is
 * a question about these rows -- and it is named after the current CRM only
 * because pretending otherwise would make it harder to read.
 *
 * WHY IT REFUSES TO RUN UNCONFIGURED
 * ----------------------------------
 * The whole reason this endpoint exists is that dispositions in localStorage
 * are one browser's private scratchpad -- firm knowledge with no backup that
 * dies on a cache clear. An endpoint that silently accepted writes and dropped
 * them would be strictly worse than that, because it would look like it worked.
 * With no connection string configured every write returns 503 and says so.
 *
 * IDENTITY IS NEVER TAKEN FROM THE CLIENT
 * ---------------------------------------
 * Attribution comes from x-ms-client-principal, which Static Web Apps injects
 * at the edge from the session cookie. A body field claiming to be someone is
 * ignored. This is the whole reason the Azure move was worth doing.
 */
"use strict";

const { TableClient, odata } = require("@azure/data-tables");

const CONN = process.env.AZURE_STORAGE_CONNECTION_STRING || "";
// A LOOKUP, not a pass-through. table("whatever") with no entry here resolves
// to undefined and every call against it throws -- which is exactly how the
// contact flags shipped broken: the store function, the API route and the
// client were all correct and the table simply had no name.
const TABLES = { log: "CallLog", queue: "DialQueue", dnc: "DoNotCall",
                 settings: "RepSettings", contactactivities: "ContactActivities", contactflags: "ContactFlags", audience: "Audience" };

// A queue entry is a SNAPSHOT, not a CRD reference. The desktop resolves an
// advisor from contacts.json and the field view resolves them from whichever
// geographic tile they sit in -- so a queue of bare ids built at a desk would
// be unopenable on a phone standing somewhere else. Carrying name, firm and
// number means the list is dialable on any device with nothing else loaded.
//
// Table Storage caps EACH string property at 64 KiB and the whole entity at
// 1 MiB. Pack snapshots into bounded properties on the same list row: this
// keeps one ETag and one atomic replacement while allowing a 1,000-person
// audience. Older rows with a single 'items' property remain readable.
const MAX_QUEUE = 1000;
// Azure Table string properties are UTF-16: 64 KiB means at most 32K JS
// code units, not 64K UTF-8 bytes. Leave room beneath both its per-property
// and whole-entity limits for property names and other list metadata.
const MAX_QUEUE_CHUNK_UTF16_BYTES = 60 * 1024;
const MAX_QUEUE_ENTITY_UTF16_BYTES = 850 * 1024;

const clients = new Map();
let ensured = new Set();

function configured() {
  return Boolean(CONN);
}

async function table(which) {
  if (!configured()) {
    const err = new Error(
      "Call logging is not configured: AZURE_STORAGE_CONNECTION_STRING is " +
      "unset on the Static Web App. Nothing was saved."
    );
    err.statusCode = 503;
    throw err;
  }
  const name = TABLES[which];
  if (!clients.has(name)) {
    clients.set(name, TableClient.fromConnectionString(CONN, name, {
      allowInsecureConnection: false,
    }));
  }
  const client = clients.get(name);
  // Created on demand rather than by a deployment step, because a deployment
  // step is a thing someone can forget on the day they rotate the account.
  if (!ensured.has(name)) {
    await client.createTable().catch((e) => {
      if (e.statusCode !== 409) throw e;   // 409 = already there, which is fine
    });
    ensured.add(name);
  }
  return client;
}

/* ---------- identity ---------------------------------------------------- */
/* Shape, from Static Web Apps:
 *   { identityProvider, userId, userDetails, userRoles: [...], claims: [...] }
 * userId is the stable per-tenant object id; userDetails is the UPN, which is
 * what a human wants to read in a log. Both are stored: the id is the key, the
 * name is for display and survives the person leaving. */
function identity(req) {
  const raw = (req.headers && (req.headers["x-ms-client-principal"] ||
                               req.headers["X-MS-CLIENT-PRINCIPAL"])) || "";
  if (raw) {
    try {
      const p = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
      if (p && p.userId) {
        const roles = new Set(p.userRoles || []);
        for (const claim of (p.claims || [])) {
          const type = String(claim.typ || claim.type || "").toLowerCase();
          if (type === "roles" || type.endsWith("/role") || type.endsWith("/roles"))
            for (const role of String(claim.val || claim.value || "").split(","))
              if (role.trim()) roles.add(role.trim());
        }
        return { id: String(p.userId), name: String(p.userDetails || ""),
                 roles: [...roles], dev: false };
      }
    } catch { /* fall through to the refusal below */ }
  }
  // Local development only, and only when explicitly opted in. Without this
  // gate a misconfigured production route would file every rep's calls under
  // one shared pseudo-user and nobody would notice until an audit.
  if (process.env.ALLOW_DEV_IDENTITY === "1") {
    return { id: "dev-local", name: "local developer", roles: [], dev: true };
  }
  const err = new Error("Not signed in.");
  err.statusCode = 401;
  throw err;
}

/* ---------- keys -------------------------------------------------------- */
// Descending time: Table Storage sorts RowKey ascending, and every query we run
// wants newest first. Subtracting from a fixed ceiling gets that for free
// rather than by fetching everything and sorting in memory.
const CEILING = 9999999999999;
function descendingKey(when) {
  const inv = String(CEILING - when.getTime()).padStart(13, "0");
  return `${inv}-${Math.random().toString(36).slice(2, 8)}`;
}

const clean = (v, max) => (v === undefined || v === null)
  ? "" : String(v).slice(0, max === undefined ? 256 : max);

/* ---------- the log ------------------------------------------------------ */
async function appendEvent(who, body) {
  const client = await table("log");
  const at = body.contactActivity ? new Date(body.contactActivity.at) : new Date();
  const run = body.listRun;
  const trackRun = body.kind === "outcome" && /^[a-z0-9-]{1,40}$/.test(run?.id || "")
    && typeof run.started === "string" && Number.isFinite(Date.parse(run.started))
    && /^[a-f0-9]{64}$/.test(run.membership || "")
    && Number.isInteger(run.total) && run.total >= 1 && run.total <= 1000;
  const entity = {
    partitionKey: who.id,
    rowKey: body.contactActivity ? descendingKey(at).split("-")[0] + "-" + body.contactActivity.id : descendingKey(at),
    contactActivityId: body.contactActivity?.id || "",
    atUtc: at.toISOString(),
    userName: clean(who.name),
    crd: clean(body.crd, 32),
    advisorName: clean(body.name),
    firm: clean(body.firm),
    phone: clean(body.phone, 40),
    phoneKind: clean(body.phoneKind, 24),
    kind: clean(body.kind, 24) || "outcome",
    disposition: clean(body.disposition, 32),
    // Why the call was made, from a closed list. Distinct from the note because
    // it is the field that becomes the Act! history SUBJECT -- the CRM's Title
    // column -- which makes it the only part of a logged call that is legible
    // without opening the record. Empty on every call logged before it existed.
    purpose: clean(body.purpose, 32),
    // The one free-text field, offered by both views. It reaches Act! in the
    // history details, so it is the rep's own words in front of the whole firm.
    note: clean(body.note, 4000),
    sessionId: clean(body.sessionId, 64),
    ...(trackRun ? { outreachListId:run.id, outreachRun:new Date(run.started).toISOString() + "/" + run.membership,
      outreachTotal:run.total } : {}),
    // Whether this outcome reached Act!, filled in immediately after. Stored on
    // the row rather than in a separate table so that "which calls are missing
    // from the CRM" is a query over the same rows the calls live in.
    actStatus: "",
  };
  try { await client.createEntity(entity); }
  catch (error) { if (!body.contactActivity || error.statusCode !== 409) throw error; }
  return { id: entity.rowKey, at: entity.atUtc };
}

// A MERGE, not a replace: this runs after the row exists and must touch exactly
// one column. `updateEntity(..., "Replace")` here would drop every field the
// caller did not resend -- the whole call outcome -- to record a status about
// it. Unconditional by design; there is no concurrent writer for this column,
// and an etag round trip to store a status string is not worth the latency on
// the rep's button press.
async function setActStatus(who, rowKey, status) {
  const client = await table("log");
  await client.updateEntity(
    { partitionKey: who.id, rowKey, actStatus: clean(status, 200) }, "Merge");
}

// History for ONE advisor, across every user -- "has anyone here called them
// already?" is a question a rep needs answered before dialling, and it is the
// question a private per-user log can never answer.
//
// Cross-partition, so it scans. At this firm's volume that is the right trade
// against maintaining a second copy of every row keyed the other way; if the
// log ever reaches six figures, add that copy rather than an index.
//
// IT READS EVERY MATCH BEFORE SORTING. It used to stop at limit * 4 rows and
// sort afterwards -- but the scan arrives in PartitionKey order, which is user
// id order, so the truncation kept whichever colleagues sorted first and could
// silently drop the newest call in the firm. That is the exact question this
// function exists to answer. The filter already narrows to one advisor, so the
// unbounded read is a handful of rows; a cap is a safety valve, not the plan.
const CRD_SCAN_CAP = 5000;

async function eventsForCrd(crd, limit) {
  const client = await table("log");
  const out = [];
  const iter = client.listEntities({
    queryOptions: { filter: odata`crd eq ${String(crd)}` },
  });
  for await (const e of iter) {
    out.push(e);
    if (out.length >= CRD_SCAN_CAP) break;
  }
  // RowKey is an inverted timestamp, so ascending IS newest-first.
  out.sort((a, b) => String(a.rowKey).localeCompare(String(b.rowKey)));
  return out.slice(0, limit);
}

// `since` is what makes cycle progress cheap. RowKey is an inverted timestamp,
// so "everything newer than T" is a contiguous range at the START of the
// partition -- the scan stops as soon as it passes T rather than reading a
// year of history to count this week's calls.
async function recentForUser(who, limit, since) {
  const client = await table("log");
  const out = [];
  const iter = client.listEntities({
    queryOptions: { filter: odata`PartitionKey eq ${who.id}` },
  });
  const cutoff = since ? new Date(since).getTime() : null;
  for await (const e of iter) {          // already newest-first by RowKey
    if (cutoff && new Date(e.atUtc).getTime() < cutoff) break;
    out.push(e);
    if (out.length >= limit) break;
  }
  return out;
}

async function recentListCalls(who) {
  const client = await table("log");
  const events = [];
  const iter = client.listEntities({
    queryOptions: {
      filter: odata`PartitionKey eq ${who.id} and outreachListId gt ${""}`,
      select:["crd","atUtc","disposition","outreachListId","outreachRun","outreachTotal"],
    },
  });
  for await (const event of iter) {
    events.push(event);
    if (events.length === 5000) break;
  }
  return events;
}

/* ---------- the queue ---------------------------------------------------- */
// A list is one row; the row key IS the list id. This was hardcoded to
// "current", which is why there could only ever be one -- everything else about
// the shape already supported many. "current" is kept as the id of the working
// list so queues that exist today survive untouched.
const DEFAULT_LIST = "current";

function listId(v) {
  const s = String(v || DEFAULT_LIST).toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 40);
  return s || DEFAULT_LIST;
}

function summarise(e) {
  let n = Number.isInteger(Number(e.itemCount)) && e.itemCount !== undefined
    ? Number(e.itemCount) : 0;
  if (e.itemCount === undefined) {
    try { n = JSON.parse(e.items || "[]").length; } catch { n = 0; }
  }
  return {
    id: e.rowKey,
    name: e.name || (e.rowKey === DEFAULT_LIST ? "Call list" : e.rowKey),
    count: n,
    cursor: Number(e.cursor) || 0,
    cycle: Number(e.cycle) || 1,
    cycleStartedUtc: e.cycleStartedUtc || "",
    updatedUtc: e.updatedUtc || "",
    // The row's version, so a client that read it can prove it is writing on
    // top of what it read. A queue save replaces the WHOLE row, and the same
    // rep works from a desk and a phone -- without this, the second device to
    // save silently erases whatever the first one added.
    etag: e.etag || "",
  };
}

function queueItems(e) {
  const count = Number(e.itemChunks) || 0;
  if (!count) return JSON.parse(e.items || "[]");
  if (!Number.isInteger(count) || count < 0 || count > 30)
    throw new Error("Saved list storage is invalid.");
  const out = [];
  for (let i = 0; i < count; i++) {
    if (typeof e["items" + i] !== "string")
      throw new Error("Saved list storage is incomplete.");
    out.push(...JSON.parse(e["items" + i]));
  }
  if (out.length !== Number(e.itemCount))
    throw new Error("Saved list count does not match its stored members.");
  return out;
}

function queueItemProperties(items) {
  const result = { itemCount:items.length, itemChunks:0 };
  if (!items.length) { result.items = "[]"; return result; }
  let chunk = [], totalUtf16Bytes = 0;
  const flush = () => {
    if (!chunk.length) return;
    const payload = JSON.stringify(chunk);
    result["items" + result.itemChunks++] = payload;
    totalUtf16Bytes += payload.length * 2;
    chunk = [];
  };
  for (const item of items) {
    const candidate = JSON.stringify([...chunk, item]);
    if (candidate.length * 2 > MAX_QUEUE_CHUNK_UTF16_BYTES) {
      if (!chunk.length) {
        const err = new Error("One saved contact is too large for a list.");
        err.statusCode = 413; throw err;
      }
      flush();
    }
    chunk.push(item);
  }
  flush();
  if (totalUtf16Bytes > MAX_QUEUE_ENTITY_UTF16_BYTES) {
    const err = new Error("This list exceeds its storage budget; narrow the selection.");
    err.statusCode = 413; throw err;
  }
  return result;
}

async function getQueue(who, id) {
  const client = await table("queue");
  const key = listId(id);
  try {
    const e = await client.getEntity(who.id, key);
    return { ...summarise(e), items: queueItems(e) };
  } catch (e) {
    if (e.statusCode === 404) {
      return { id: key, name: key === DEFAULT_LIST ? "Call list" : key,
               items: [], count: 0, cursor: 0, cycle: 1,
               cycleStartedUtc: "", updatedUtc: "" };
    }
    throw e;
  }
}

// Summaries only -- the items are the bulk, and a picker needs a name and a
// count, not 1,000 snapshots per list.
async function listQueues(who) {
  const client = await table("queue");
  const out = [];
  const iter = client.listEntities({
    // A rep can now have seven 1,000-person territory lists. Do not download
    // every snapshot merely to populate the list picker at startup.
    queryOptions: { filter: odata`PartitionKey eq ${who.id}`,
      select:["PartitionKey", "RowKey", "name", "itemCount", "cursor",
        "cycle", "cycleStartedUtc", "updatedUtc"] },
  });
  for await (const e of iter) {
    if (e.itemCount === undefined) {
      // Legacy rows predate itemCount. Fetch only these once, and migrate them
      // on their next write instead of showing a false zero in the picker.
      const legacy = await client.getEntity(who.id, e.rowKey);
      out.push(summarise(legacy));
    } else out.push(summarise(e));
  }
  out.sort((a, b) => String(b.updatedUtc).localeCompare(String(a.updatedUtc)));
  return out;
}

async function deleteQueue(who, id) {
  const client = await table("queue");
  await client.deleteEntity(who.id, listId(id)).catch((e) => {
    if (e.statusCode !== 404) throw e;
  });
  return { id: listId(id), deleted: true };
}

// Only these fields, whatever the client sends. A queue row is not a place to
// accumulate whatever the calling page happened to have in scope.
function snapshot(it) {
  const directory = require("./act-directory");
  if (directory.isContactKey(it?.crd)) {
    const contact = directory.get(it.crd);
    it = { ...it,
      name:contact?.name || it.name, firm:contact?.firm || contact?.company || "",
      city:contact?.primary?.city || "", state:contact?.primary?.state || "",
      phone:contact?.phone || "", phoneKind:"office", email:contact?.email || "",
      identityApproved:!!contact, unconfirmed:!contact, emailConfirmed:contact?.emailApproved === true,
      emailEligibilityKnown:true, contactTier:contact ? "confirmed" : "", contactSource:"act-only",
      routeIssue:contact ? "" : "missing",
    };
  }
  return {
    crd: clean(it && it.crd, 32),
    name: clean(it && it.name, 120),
    firm: clean(it && it.firm, 120),
    phone: clean(it && it.phone, 40),
    phoneKind: clean(it && it.phoneKind, 24),
    city: clean(it && it.city, 60),
    state: clean(it && it.state, 8),
    email: clean(it && it.email, 160),
    // Telephone route proof is a cache of the current static contact build,
    // not permanent authority. The client compares the version again before
    // rendering tel: and reconciles stale/legacy rows against current data.
    unconfirmed: !!(it && it.unconfirmed),
    identityApproved: !!(it && it.identityApproved),
    // Email eligibility is a bounded proof from the current contact build and
    // the active server policy. `confirmed` and `high` are both actionable;
    // the tier/source remain visible so the UI never presents them as the same
    // kind of identity evidence.
    emailConfirmed: !!(it && it.emailConfirmed),
    emailEligibilityKnown: !!(it && it.emailEligibilityKnown),
    emailTierKey: clean(it && it.emailTierKey, 80),
    contactTier: clean(it && it.contactTier, 16),
    contactSource: clean(it && it.contactSource, 120),
    contactRouteVersion: clean(it && it.contactRouteVersion, 80),
    routeIssue: clean(it && it.routeIssue, 24),
  };
}

async function putQueue(who, opts) {
  const client = await table("queue");
  const { id, name, items, cursor, cycle, cycleStartedUtc, etag, createOnly } = opts || {};
  const valid = (items || []).filter((it) => it && it.crd);
  if (valid.length > MAX_QUEUE) {
    const err = new Error("A list can hold at most " + MAX_QUEUE + " people.");
    err.statusCode = 409; throw err;
  }
  const savedItems = valid.map(snapshot);
  const itemProperties = queueItemProperties(savedItems);
  const key = listId(id);
  const entity = {
    partitionKey: who.id,
    rowKey: key,
    name: clean(name, 60) || (key === DEFAULT_LIST ? "Call list" : key),
    ...itemProperties,
    cursor: Math.max(0, Math.min(Number(cursor) || 0, savedItems.length)),
    // A cycle is one pass through a saved list. Progress is NOT stored here --
    // it is derived from the call log since cycleStartedUtc, so it stays right
    // when the list is reordered, added to, or worked from two devices.
    cycle: Math.max(1, Number(cycle) || 1),
    cycleStartedUtc: cycleStartedUtc || new Date().toISOString(),
    updatedUtc: new Date().toISOString(),
    userName: clean(who.name),
  };
  // With an etag this is a guarded replace: if the row moved since the client
  // read it, the write is REFUSED rather than silently winning. Without one it
  // is an ordinary upsert, so a first write (no row yet) and any older client
  // still work.
  let written;
  if (etag) {
    try {
      const r = await client.updateEntity(entity, "Replace", { etag });
      written = { ...entity, etag: r.etag };
    } catch (e) {
      if (e.statusCode === 412 || e.statusCode === 404) {
        const err = new Error(
          "This list changed on another device. Reload to pick up the newer "
          + "version — nothing was overwritten.");
        err.statusCode = 409;
        throw err;
      }
      throw e;
    }
  } else {
    const r = await (createOnly ? client.createEntity(entity) : client.upsertEntity(entity, "Replace"));
    written = { ...entity, etag: (r && r.etag) || "" };
  }
  return { ...summarise(written), items: savedItems,
           dropped: Math.max(0, (items || []).length - savedItems.length) };
}

/* Add or remove one advisor from ANY saved list without making that list the
 * active list in the browser. The read/conditional-write retry is important:
 * desk and phone can update the same list at once, and whole-row storage must
 * merge those intentions rather than silently choose a winner. */
async function mutateQueueMember(who, id, operation, itemOrCrd) {
  const op = String(operation || "").toLowerCase();
  if (op !== "add" && op !== "remove") {
    const err = new Error("operation must be add or remove."); err.statusCode = 400; throw err;
  }
  const key = listId(id);
  const rawItem = op === "add" ? itemOrCrd : null;
  const crd = clean(op === "add" ? rawItem?.crd : itemOrCrd, 32);
  if (!crd) { const err = new Error("A contact ID is required."); err.statusCode = 400; throw err; }
  const item = op === "add" && require("./act-directory").isContactKey(crd) ? snapshot(rawItem) : rawItem;
  if (op === "add" && (item.unconfirmed || item.identityApproved !== true)) {
    const err = new Error("Only confirmed contact matches can be added to a call list.");
    err.statusCode = 409; throw err;
  }
  if (op === "add") {
    const dnc = await table("dnc");
    try {
      await dnc.getEntity("dnc", crd);
      const err = new Error("This advisor is on the firm do-not-call list.");
      err.statusCode = 409; throw err;
    } catch (e) { if (e.statusCode !== 404) throw e; }
  }

  const client = await table("queue");
  for (let attempt = 0; attempt < 5; attempt++) {
    let existing;
    try { existing = await client.getEntity(who.id, key); }
    catch (e) {
      if (e.statusCode !== 404) throw e;
      const err = new Error("That call list no longer exists."); err.statusCode = 404; throw err;
    }
    const items = queueItems(existing);
    const index = items.findIndex((it) => String(it && it.crd) === crd);
    if ((op === "add" && index !== -1) || (op === "remove" && index === -1)) {
      return { ...summarise(existing), items, added: false, removed: false };
    }

    const anchor = items[Number(existing.cursor) || 0];
    if (op === "add") items.push(snapshot(item));
    else items.splice(index, 1);
    if (items.length > MAX_QUEUE) {
      const err = new Error(`A call list can hold at most ${MAX_QUEUE} people.`);
      err.statusCode = 409; throw err;
    }
    const itemProperties = queueItemProperties(items);
    let cursor = Math.max(0, Math.min(Number(existing.cursor) || 0, items.length));
    if (op === "remove" && anchor) {
      const anchored = items.findIndex((it) => String(it && it.crd) === String(anchor.crd));
      if (anchored !== -1) cursor = anchored;
    }
    const entity = {
      partitionKey: who.id, rowKey: key,
      name: existing.name || (key === DEFAULT_LIST ? "Call list" : key),
      ...itemProperties, cursor,
      cycle: Math.max(1, Number(existing.cycle) || 1),
      cycleStartedUtc: existing.cycleStartedUtc || "",
      updatedUtc: new Date().toISOString(), userName: clean(who.name),
    };
    try {
      const result = await client.updateEntity(entity, "Replace", { etag: existing.etag });
      const written = { ...entity, etag: (result && result.etag) || "" };
      return { ...summarise(written), items,
               added: op === "add", removed: op === "remove" };
    } catch (e) {
      if (e.statusCode !== 412 || attempt === 4) throw e;
    }
  }
}
/* ---------- saved dynamic audiences ------------------------------------- */
function audienceSummary(entity) {
  let definition = {};
  try { definition = JSON.parse(entity.definitionJson || "{}"); } catch {}
  return {
    id: entity.rowKey,
    name: entity.name || "Untitled audience",
    type: "dynamic",
    scopeLabel: (definition.scope && definition.scope.label) || "",
    updatedUtc: entity.updatedUtc || "",
    createdUtc: entity.createdUtc || "",
    description: entity.description || "",
    etag: entity.etag || "",
  };
}

async function listAudiences(who) {
  const client = await table("audience");
  const out = [];
  for await (const entity of client.listEntities({
    queryOptions: { filter: odata`PartitionKey eq ${who.id}` },
  })) out.push(audienceSummary(entity));
  out.sort((a, b) => String(b.updatedUtc).localeCompare(String(a.updatedUtc)));
  return out;
}

/* Latest recorded OUTBOUND call per advisor for one rep. `received` is inbound
 * and `skipped` records no call; neither may reset a "Last called" relationship
 * clock. Compare timestamps explicitly so a repaired/imported row cannot make
 * storage-key order choose an older business event. */
async function latestCallsForUser(who) {
  const client = await table("log");
  const latest = new Map();
  const iter = client.listEntities({
    queryOptions: {
      filter: odata`PartitionKey eq ${who.id}`,
      select: ["crd", "atUtc", "disposition"],
    },
  });
  for await (const event of iter) {
    const crd = String(event.crd || "");
    const disposition = String(event.disposition || "");
    const atUtc = String(event.atUtc || "");
    if (!crd || !atUtc || !disposition || disposition === "received" || disposition === "skipped") continue;
    if (!latest.has(crd) || atUtc > latest.get(crd)) latest.set(crd, atUtc);
  }
  return [...latest];
}

/* latestCallsForUser() across the whole team: each advisor's latest outbound
 * call from anyone, with who made it. Same exclusions -- an incoming call or a
 * skipped queue entry is not somebody reaching out. A cross-partition scan,
 * which is fine at a few thousand calls a year; only four columns are read,
 * never the note. */
async function latestCallsForTeam() {
  const client = await table("log");
  const latest = new Map();
  const iter = client.listEntities({
    queryOptions: { select: ["crd", "atUtc", "disposition", "userName"] },
  });
  for await (const event of iter) {
    const crd = String(event.crd || "");
    const disposition = String(event.disposition || "");
    const atUtc = String(event.atUtc || "");
    if (!crd || !atUtc || !disposition || disposition === "received" || disposition === "skipped") continue;
    const seen = latest.get(crd);
    if (!seen || atUtc > seen[0]) latest.set(crd, [atUtc, String(event.userName || "")]);
  }
  return [...latest].map(([crd, [atUtc, userName]]) => [crd, atUtc, userName]);
}

async function getAudience(who, id) {
  const client = await table("audience");
  try {
    const entity = await client.getEntity(who.id, id);
    let definition = null;
    try { definition = JSON.parse(entity.definitionJson || ""); } catch {}
    return { ...audienceSummary(entity), definition,
      invalidDefinition: definition === null };
  } catch (error) {
    if (error.statusCode === 404) {
      const missing = new Error("That audience does not exist.");
      missing.statusCode = 404;
      throw missing;
    }
    throw error;
  }
}

async function putAudience(who, options) {
  const client = await table("audience");
  const now = new Date().toISOString();
  let existing = null;
  try {
    existing = await client.getEntity(who.id, options.id);
  } catch (error) {
    if (error.statusCode !== 404) throw error;
  }
  const entity = {
    partitionKey: who.id,
    rowKey: options.id,
    name: clean(options.name, 100) || "Untitled audience",
    description: clean(options.description, 500),
    definitionJson: options.definitionJson,
    createdUtc: (existing && existing.createdUtc) || now,
    updatedUtc: now,
    userName: clean(who.name),
  };
  let result;
  if (!existing) {
    result = await client.createEntity(entity);
  } else {
    if (!options.etag) {
      const conflict = new Error(
        "This audience already exists; reload it before saving changes.");
      conflict.statusCode = 409;
      throw conflict;
    }
    try {
      result = await client.updateEntity(entity, "Replace", { etag: options.etag });
    } catch (error) {
      if ([404, 412].includes(error.statusCode)) {
        const conflict = new Error(
          "This audience changed on another device. Reload it before saving.");
        conflict.statusCode = 409;
        throw conflict;
      }
      throw error;
    }
  }
  return {
    ...audienceSummary({ ...entity, etag: (result && result.etag) || "" }),
    definition: options.definition,
  };
}
async function deleteAudience(who, id) {
  const client = await table("audience");
  try {
    await client.deleteEntity(who.id, id);
  } catch (error) {
    if (error.statusCode !== 404) throw error;
  }
  return { id, deleted: true };
}

/* ---------- do not call --------------------------------------------------- */
// Firm-wide, not per-user. A rep who is told "take me off your list" has been
// told on behalf of the firm, and the next rep dialling the same person three
// weeks later is the exact failure this prevents. One partition, so listing it
// is a single cheap scan and the whole set ships to the client.
async function listDnc() {
  const client = await table("dnc");
  const out = [];
  const iter = client.listEntities({
    queryOptions: { filter: odata`PartitionKey eq ${"dnc"}` },
  });
  for await (const e of iter) {
    out.push({ crd: e.rowKey, by: e.userName || "", at: e.atUtc || "",
               reason: e.reason || "" });
  }
  return out;
}

/* KEY PERSON, ANALYST (legacy `dd`) and SCHEDULER, per advisor.
 *
 * FIRM-WIDE, like the do-not-call list and unlike a call queue. Which person at
 * a firm runs manager due diligence is a fact about that firm, not a private
 * note: if Kate works it out, Will should not have to work it out again. Each
 * flag records who set it and when, so the knowledge has a source.
 *
 * Independent booleans rather than one exclusive role field. A contact may hold
 * more than one sales role, and each mark keeps its own per-rep membership.
 *
 * Deletable, unlike a do-not-call entry: this is sales knowledge that goes out
 * of date, not a compliance suppression.
 */
const FLAG_KINDS = new Set(["key", "dd", "scheduler"]);

/* A FLAG IS A SET OF REPS, not a boolean.
 *
 * It was one shared true/false with a single name attached, and that model
 * broke the moment the standing lists became personal: the star on a card read
 * "somebody marked this person", so a second rep saw it already lit, and
 * clicking it CLEARED the first rep's flag instead of adding their own. One
 * rep could silently delete another's, and there was no way to join.
 *
 * So `keyBy`/`ddBy` carry every rep who marked them, newline-separated. The
 * flag is on when the set is non-empty; a rep's own list is the rows their
 * name appears in; and a click adds or removes exactly one member.
 *
 * Bounded in practice -- a handful of reps per advisor -- and capped anyway,
 * because a Table Storage string property is not a place to discover a limit.
 */
const FLAG_MEMBER_CAP = 40;

function flagMembers(raw, fallback) {
  const text = String(raw == null ? "" : raw).trim();
  const source = text || String(fallback || "").trim();
  const seen = new Map();
  for (const part of source.split(/[\n;,]/)) {
    const name = part.trim();
    if (!name) continue;
    // Case-insensitive identity, first spelling wins -- a UPN is not
    // case-sensitive and two casings of one rep are one rep.
    const key = name.toLowerCase();
    if (!seen.has(key)) seen.set(key, name);
  }
  return [...seen.values()].slice(0, FLAG_MEMBER_CAP);
}

const flagMembersText = (list) => list.join(String.fromCharCode(10));

async function listFlags() {
  const client = await table("contactflags");
  const out = [];
  for await (const e of client.listEntities({
    queryOptions: { filter: odata`PartitionKey eq ${"flags"}` } })) {
    // Rows written before the set existed carry one `userName`. Treated as a
    // set of one, which is the best attribution those rows ever had.
    const last = e.userName || "";
    const keyBy = e.keyContact === true ? flagMembers(e.keyBy, last) : [];
    const ddBy = e.dueDiligence === true ? flagMembers(e.ddBy, last) : [];
    const schedulerBy = e.scheduler === true ? flagMembers(e.schedulerBy, last) : [];
    out.push({ crd: e.rowKey, key: keyBy.length > 0, dd: ddBy.length > 0,
               scheduler: schedulerBy.length > 0,
               name: e.advisorName || "", firmCrd: e.firmCrd || "",
               by: last, at: e.atUtc || "",
               keyBy, ddBy, schedulerBy });
  }
  return out;
}

async function setFlag(who, crd, kind, on, name, firmCrd) {
  if (!FLAG_KINDS.has(String(kind))) {
    const err = new Error("Unknown flag."); err.statusCode = 400; throw err;
  }
  const rowKey = String(crd).slice(0, 32);
  const client = await table("contactflags");
  const me = clean(who.name);
  for (let attempt = 0; attempt < 5; attempt++) {
    let existing = null;
    try { existing = await client.getEntity("flags", rowKey); }
    catch (e) { if (e.statusCode !== 404) throw e; }

    const last = (existing && existing.userName) || "";
    const members = {
      key: existing && existing.keyContact === true ? flagMembers(existing.keyBy, last) : [],
      dd: existing && existing.dueDiligence === true ? flagMembers(existing.ddBy, last) : [],
      scheduler: existing && existing.scheduler === true
        ? flagMembers(existing.schedulerBy, last) : [],
    };
    const target = String(kind);
    const without = members[target].filter((n) => n.toLowerCase() !== me.toLowerCase());
    const removedMine = !on && members[target].length > without.length;
    members[target] = on ? [...without, me].slice(0, FLAG_MEMBER_CAP) : without;

    try {
      if (!members.key.length && !members.dd.length && !members.scheduler.length) {
        if (existing) await client.deleteEntity("flags", rowKey, { etag: existing.etag });
        return { crd: rowKey, removedMine, key: false, dd: false, scheduler: false,
                 keyBy: [], ddBy: [], schedulerBy: [], removed: true };
      }
      const at = new Date().toISOString();
      const entity = {
        partitionKey: "flags", rowKey,
        keyContact: members.key.length > 0, dueDiligence: members.dd.length > 0,
        scheduler: members.scheduler.length > 0,
        advisorName: clean(name || (existing && existing.advisorName), 256),
        firmCrd: clean(firmCrd || (existing && existing.firmCrd), 32),
        keyBy: flagMembersText(members.key), ddBy: flagMembersText(members.dd),
        schedulerBy: flagMembersText(members.scheduler),
        userName: me, userId: who.id, atUtc: at,
      };
      if (existing) await client.updateEntity(entity, "Replace", { etag: existing.etag });
      else await client.createEntity(entity);
      return { crd: rowKey, removedMine, key: members.key.length > 0, dd: members.dd.length > 0,
               scheduler: members.scheduler.length > 0,
               keyBy: members.key, ddBy: members.dd, schedulerBy: members.scheduler,
               name: entity.advisorName, firmCrd: entity.firmCrd, by: me, at };
    } catch (e) {
      // Concurrent final-member deletes can make our conditional delete see a
      // row that has just disappeared. Re-read: absence is the desired state.
      if (![404, 409, 412].includes(e.statusCode) || attempt === 4) throw e;
    }
  }
}
async function addDnc(who, crd, reason, name) {
  const client = await table("dnc");
  const at = new Date().toISOString();
  await client.upsertEntity({
    partitionKey: "dnc",
    rowKey: String(crd).slice(0, 32),
    advisorName: clean(name),
    userName: clean(who.name),
    userId: who.id,
    atUtc: at,
    reason: clean(reason, 500),
  }, "Replace");
  // The SAME shape listDnc returns. The client stores whichever it received
  // last, so a POST answering with entity-shaped fields and a GET answering
  // with these would make "who added this" appear and vanish depending on the
  // order of two unrelated requests.
  return { crd: String(crd), by: clean(who.name), at, reason: clean(reason, 500) };
}

async function ensureActivityDnc(who, activity) {
  const client = await table("dnc");
  const rowKey = activity.key;
  const at = new Date().toISOString();
  const name = activity.attendees.find(entry => entry.kind === "contact" && entry.id === rowKey)?.name;
  const entry = { partitionKey: "dnc", rowKey, advisorName: clean(name),
    userName: clean(who.name), userId: who.id, atUtc: at, reason: clean(activity.note, 500) };
  try { await client.createEntity(entry); }
  catch (error) {
    if (error.statusCode !== 409) throw error;
    const existing = await client.getEntity("dnc", rowKey);
    return { crd: rowKey, by: existing.userName, at: existing.atUtc, reason: existing.reason };
  }
  return { crd: rowKey, by: entry.userName, at, reason: entry.reason };
}

/* ---------- per-rep settings ----------------------------------------------
 * WHY THIS IS NOT localStorage.
 *
 * Every preference here was going to be a browser key, and this application
 * has already learned what that costs: the active-list preference started in
 * localStorage and the phone kept forgetting where the desk had got to. A rep
 * works the same territory from two devices, and a "default" that is different
 * on each is not a default -- it is two settings with one name.
 *
 * So one row per user, keyed on the Entra object id like everything else. It
 * is a handful of bytes read once at load.
 *
 * A CLOSED SET OF KEYS, and unknown ones are DROPPED rather than stored. A
 * settings row that accepts whatever the page had in scope becomes a junk
 * drawer nobody dares delete from, and it is the one row read on every single
 * page load.
 */
const SETTING_KEYS = {
  // The map's opening scope -- a state code or a territory key. Not validated
  // against a list here: the options come from territories.yaml and the SEC
  // feed, and a server that had its own copy of that list would be a second
  // copy to keep in step. A bad value costs one wrong opening view.
  defaultScope: 24,
  // Which call list opens first, on both devices. This is the one that was
  // living in localStorage and disagreeing with itself.
  defaultListId: 64,
  /* Who to copy on every email this rep sends. Off unless set.
   *
   *   copySelf       ""  |  "cc"  |  "bcc"
   *   copyInternal   ""  |  "cc"  |  "bcc"
   *   copyInternalTo an address, which the SERVER re-checks against the
   *                  EMAIL_INTERNAL_RECIPIENTS allowlist on every send -- a
   *                  value saved here is a preference, never a permission.
   *
   * Stored as strings like every other setting; the length caps are the only
   * validation this layer does.
   */
  copySelf: 8,
  copyInternal: 8,
  copyInternalTo: 254,
  actEmailWrite: 1,
  signaturePhotoEnabled: 1,
  signatureDesignation: 80,
  // The field view's starting point when "Near me" is not what is wanted --
  // a rep planning a trip to a city they are not standing in.
  homeLabel: 80,
  homeLat: 24,
  homeLon: 24,
  // Signs the email drafts. Free text on purpose: it goes into the rep's own
  // outgoing mail, not into the CRM or anyone else's screen.
  //
  // 1500, NOT 600. A real signature from Outlook -- name, title, address, two
  // numbers, a web address and the SEC registration disclaimer -- measures 603
  // characters, so the original cap cut it mid-sentence. Silently, and in the
  // disclaimer, which is the one part of an email where a truncated version is
  // worse than none at all. 1500 clears that with room for a longer legal
  // block; beyond it the mailto: URL itself becomes the binding limit, which
  // the settings screen warns about rather than storing and hoping.
  emailSignature: 1500,
  // Auto-dial, which was per-device for no reason anyone chose.
  autoDialOn: 8,
  autoDialDelay: 8,
  autoDialAnnounce: 8,
  // The field view's opening radius, by index into its own RADII table.
  fieldRadius: 8,
  // Which onboarding recording this rep has either started or deliberately
  // dismissed. Versioned rather than boolean so a materially updated guide can
  // be offered once without nagging people about the same recording forever.
  introVideoSeenVersion: 64,
};

async function getSettings(who) {
  const client = await table("settings");
  try {
    const e = await client.getEntity(who.id, "settings");
    const out = {};
    for (const k of Object.keys(SETTING_KEYS)) {
      if (e[k] !== undefined && e[k] !== null) out[k] = String(e[k]);
    }
    return out;
  } catch (e) {
    if (e.statusCode === 404) return {};
    throw e;
  }
}

// A MERGE of the keys actually sent, not a replace. The field view saves a
// radius and the desktop saves a scope, and a replace would mean whichever
// page saved last silently cleared the other's preference.
async function putSettings(who, patch) {
  const client = await table("settings");
  const entity = { partitionKey: who.id, rowKey: "settings" };
  let touched = 0;
  for (const [k, max] of Object.entries(SETTING_KEYS)) {
    if (!(k in (patch || {}))) continue;
    entity[k] = clean(patch[k], max);
    touched++;
  }
  if (!touched) return getSettings(who);
  // upsert: the row does not exist until the first preference is set, and
  // creating it on read would write on every page load.
  await client.upsertEntity(entity, "Merge");
  return getSettings(who);
}

const LIST_DELEGATES = "list-delegates";
const listDelegation = require("./list-delegation");
function listGrant(entity) {
  return { id:entity.partitionKey, email:entity.email, delegates:String(entity.delegates || "").split(",").filter(Boolean) };
}

async function getListGrant(ownerId) {
  const client = await table("settings");
  try { return listGrant(await client.getEntity(ownerId, LIST_DELEGATES)); }
  catch (error) { if (error.statusCode !== 404) throw error; return null; }
}

async function saveListGrant(who, value) {
  const delegates = listDelegation.delegates(value, who);
  const client = await table("settings");
  await client.upsertEntity({ partitionKey:who.id, rowKey:LIST_DELEGATES,
    email:listDelegation.emailOf(who), delegates:delegates.join(",") }, "Replace");
  return delegates.join(", ");
}

async function delegatedListOwners(who) {
  if (!listDelegation.internalUser(who)) return [];
  const client = await table("settings");
  const owners = [];
  for await (const entity of client.listEntities({ queryOptions:{ filter:"RowKey eq 'list-delegates'" } })) {
    const grant = listGrant(entity);
    if (listDelegation.canUse(who, grant)) owners.push({ id:grant.id, email:grant.email });
  }
  return owners.sort((a, b) => a.email.localeCompare(b.email));
}

/* ---------- http helpers -------------------------------------------------- */
function ok(context, body) {
  context.res = {
    status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    body: JSON.stringify(body),
  };
}

function fail(context, err) {
  const status = err && err.statusCode ? err.statusCode : 500;
  context.res = {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    body: JSON.stringify({
      error: (err && err.message) || "Unexpected error",
      configured: configured(),
    }),
  };
  if (status >= 500) context.log.error(err);
}

module.exports = {
  configured, identity, callLogTable: () => table("log"), contactActivityTable: () => table("contactactivities"), ensureActivityDnc, appendEvent, setActStatus, eventsForCrd, recentForUser, recentListCalls, latestCallsForUser, latestCallsForTeam,
  getQueue, putQueue, listQueues, deleteQueue, mutateQueueMember, listDnc, addDnc,
  getAudience, putAudience, listAudiences, deleteAudience,
  listFlags, setFlag,
  getSettings, putSettings, SETTING_KEYS, getListGrant, saveListGrant, delegatedListOwners,
  ok, fail, MAX_QUEUE, DEFAULT_LIST,
};
