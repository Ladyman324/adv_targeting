/* GET /api/flags     — every key-person, analyst, and scheduler contact
 * PUT /api/flags     — set or clear one flag on one advisor
 *
 * FIRM-WIDE, like /api/dnc and unlike /api/queue. Which person at a firm runs
 * manager due diligence is a fact about that firm rather than a private note,
 * so one rep working it out saves the next rep from working it out again. Each
 * row records who set it and when, so the knowledge has a source.
 *
 * Unlike a do-not-call entry these can be cleared: a key contact who moves firm
 * is stale sales knowledge, not a compliance suppression. Clearing every flag
 * deletes the row rather than leaving one that says "this person is nothing".
 *
 * The whole set ships to the client on load. It is a few hundred rows at most,
 * and having it locally means the map can draw a star without a round trip per
 * pin.
 */
"use strict";

const store = require("../shared/store");

const directory = require("../shared/act-directory");
function mergeRoles(entries, roles) {
  const index = new Map(entries.map(entry => [entry.crd, entry]));
  for (const [crd, {tags,name}] of Object.entries(roles)) {
    const entry = index.get(crd) || {crd,name,firmCrd:"",key:false,dd:false,scheduler:false,
      keyBy:[],ddBy:[],schedulerBy:[]};
    for (const tag of tags) {
      if (!entry[tag]) {
        entry[tag] = true;
        entry[tag + "By"] = ["ACT!"];
      }
    }
    index.set(crd,entry);
  }
  return [...index.values()];
}

async function saveRole(who, entry, kind, on) {
  const saved = await store.setFlag(who, entry.crd, kind, on, entry.name, entry.firmCrd);
  if (kind !== "scheduler" && (on || saved.removedMine)) {
    try {
      saved.actSync = await require("../shared/act").syncRole(saved.crd, kind, saved[kind]);
    } catch { saved.actSync = "unavailable"; }
  }
  const other = directory.roles()[saved.crd];
  if (other) mergeRoles([saved], {[saved.crd]:{...other, tags:other.tags.filter(tag =>
    tag !== kind || saved.actSync !== "verified")}});
  return saved;
}

module.exports = async function (context, req) {
  try {
    const who = store.identity(req);
    if (req.method === "GET") {
      const entries = mergeRoles(await store.listFlags(), directory.roles());
      return store.ok(context, { entries, count: entries.length });
    }
    const body = req.body || {};
    if (req.method === "POST") {
      const entries = body.entries;
      if (!["key", "dd", "scheduler"].includes(body.kind)
          || !Array.isArray(entries) || !entries.length || entries.length > 200
          || entries.some(entry => !entry || !/^\d{1,32}$/.test(String(entry.crd || ""))
            || String(entry.name || "").length > 256
            || !/^\d{0,32}$/.test(String(entry.firmCrd || "")))) {
        const err = new Error("Choose one role and 1 to 200 valid advisor records.");
        err.statusCode = 400;
        throw err;
      }
      const unique = new Set(entries.map(entry => String(entry.crd)));
      if (unique.size !== entries.length) {
        const err = new Error("Each advisor may appear only once in a bulk role update.");
        err.statusCode = 400;
        throw err;
      }
      const failed = [];
      let updated = 0, syncIssues = 0;
      // Bounded concurrency keeps a 200-person import responsive without
      // flooding Table Storage. setFlag joins this rep's membership and is
      // idempotent, so a partial result can be retried safely.
      for (let i = 0; i < entries.length; i += 8) {
        const chunk = entries.slice(i, i + 8);
        const results = await Promise.allSettled(chunk.map(entry =>
          saveRole(who, entry, body.kind, true)));
        results.forEach((result, n) => {
          if (result.status === "fulfilled") {
            updated++;
            if (["review","unavailable"].includes(result.value.actSync)) syncIssues++;
          }
          else failed.push(String(chunk[n].crd));
        });
      }
      return store.ok(context, { updated, failed, syncIssues });
    }
    const crd = String(body.crd || "").trim();
    if (!crd) {
      const err = new Error("An advisor CRD is required.");
      err.statusCode = 400;
      throw err;
    }
    if (!/^\d{1,32}$/.test(crd) && !directory.isContactKey(crd))
      throw Object.assign(new Error("Invalid advisor key."), {statusCode:400});
    const saved = await saveRole(who, {...body, crd}, body.kind, body.on === true);
    return store.ok(context, { saved });
  } catch (err) {
    return store.fail(context, err);
  }
};
