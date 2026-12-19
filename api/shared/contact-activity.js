"use strict";
const crypto = require("node:crypto");
const { odata } = require("@azure/data-tables");
const store = require("./store");
const act = require("./act");
const mail = require("./email-activity");
const directory = require("./act-directory");

const PRODUCTS = ["ACV", "LCV", "EICIX", "MCV", "ETF"];
const RESULTS = {
  connected: "Connected", voicemail: "Voicemail", "no-answer": "No answer",
  callback: "Call back requested", "wrong-number": "Wrong number",
  "do-not-call": "Do not call", received: "Call received",
  attempted: "Attempted", gatekeeper: "Gatekeeper",
};
const CONTACT = /^(?:\d{3,12}|act-[a-f0-9]{26})$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const text = (value, max = 256) => String(value ?? "").trim().slice(0, max);
const email = value => text(value, 320).toLowerCase();
const timestamp = value => Date.parse(value || "") || 0;
const error = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const isInternal = value => /^[^@\s]+@eicatlanta\.com$/i.test(value);

const DAY_MS = 86400000;
const ACTIVITY_LOOKBACK_DAYS = 14;
const ACTIVITY_TIME_ZONE = "America/New_York";

function isoDay(at, timeZone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(at);
  const value = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return value.year + "-" + value.month + "-" + value.day;
}

function occurrenceDate(body, now) {
  if (body.occurredOn === undefined && body.occurredAt === undefined)
    return { at: new Date(now).toISOString(), automatic: true };
  if (body.occurredOn !== undefined) {
    const day = text(body.occurredOn, 20);
    // The calendar day drives display. This stable timestamp is used for sorting and storage.
    const at = Date.parse(day + "T12:00:00Z");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(at)
        || new Date(at).toISOString().slice(0, 10) !== day)
      throw error("Enter a valid activity date.");
    let today;
    try { today = isoDay(now, text(body.timeZone, 80) || ACTIVITY_TIME_ZONE); }
    catch { throw error("Enter a valid activity time zone."); }
    if (day > today) throw error("Choose a date on or before today.");
    if (Date.parse(today) - Date.parse(day) > ACTIVITY_LOOKBACK_DAYS * DAY_MS)
      throw error("Activities can only be logged for the past 14 days.");
    return { at: new Date(at).toISOString(), occurredOn: day };
  }
  const at = timestamp(body.occurredAt);
  if (!at || at > now + 60000) throw error("Enter a valid time for an activity that already happened.");
  // Older clients still submit a timestamp. Apply the same calendar limit in EIC's time zone.
  if (Date.parse(isoDay(now, ACTIVITY_TIME_ZONE)) -
      Date.parse(isoDay(at, ACTIVITY_TIME_ZONE)) > ACTIVITY_LOOKBACK_DAYS * DAY_MS)
    throw error("Activities can only be logged for the past 14 days.");
  return { at: new Date(at).toISOString() };
}

function validate(who, body, now = Date.now()) {
  const id = text(body.id);
  const key = text(body.crd);
  const kind = text(body.activityType);
  const result = text(body.result);
  if (!UUID.test(id) || !CONTACT.test(key) || !["call", "meeting", "email"].includes(kind))
    throw error("Choose a contact and an activity.");
  const occurrence = occurrenceDate(body, now);
  const exchange = kind==="email";
  if(exchange && !text(body.note,4000)) throw error("Enter a summary of the email exchange.");
  if(exchange && (body.attendees?.length || body.omitDefaultAttendees?.length || body.remindAt))
    throw error("Log an email exchange for the current contact only.");
  if (kind !== "call" ? result !== "" : !Object.hasOwn(RESULTS, result) || result === "attempted" || result === "gatekeeper")
    throw error("Choose a valid call result.");
  if (result === "do-not-call" && body.confirmedDoNotCall !== true)
    throw error("Confirm Do not call before saving.");
  if (!Array.isArray(body.products) || body.products.some(value => !PRODUCTS.includes(value)))
    throw error("Choose valid products.");
  const materials = body.materials ?? [];
  if (!Array.isArray(materials) || materials.length > 12 ||
      materials.some(label => typeof label !== "string" || !/^[A-Z0-9&.-]{1,20}$/.test(label)))
    throw error("Choose up to 12 material tags.");
  if (!Array.isArray(body.attendees) || body.attendees.length > 24) throw error("Choose up to 24 attendees.");
  const omissions = body.omitDefaultAttendees ?? [];
  if (!Array.isArray(omissions) || omissions.length > 2 || omissions.some(value => value !== "contact" && value !== "self"))
    throw error("Choose valid default attendees to remove.");
  const phone = kind==="call" ? text(body.phone, 40) : "";
  if (result === "wrong-number" && phone.replace(/\D/g, "").length < 5)
    throw error("Choose the phone number that should be reviewed.");
  const attendees = new Map();
  for (const candidate of body.attendees) {
    if (!candidate || typeof candidate !== "object") throw error("Choose valid attendees.");
    const type = text(candidate.kind);
    const id = text(candidate.id);
    if (type === "internal_user" ? !isInternal(id) : type !== "contact" || !CONTACT.test(id))
      throw error("Choose a valid advisor, ACT! contact, or EIC colleague.");
    const known = type === "contact" && directory.isContactKey(id) ? directory.get(id) : null;
    if (directory.isContactKey(id) && !known) throw error("This ACT! contact is no longer available.");
    attendees.set(type + ":" + id.toLowerCase(), { kind: type, id: id.toLowerCase(),
      name: text(type === "internal_user" ? act.activityStaffName(id, candidate.name || id)
        : known?.name || candidate.name || id),
      email: email(known?.email || candidate.email) });
  }
  const card = directory.isContactKey(key) ? directory.get(key) : null;
  if (directory.isContactKey(key) && !card) throw error("This ACT! contact is no longer available.");
  const primaryContact = { kind: "contact", id: key, name: text(card?.name || body.name || key),
    email: email(card?.email || body.email) };
  const omitPrimary = omissions.includes("contact");
  if (omitPrimary) attendees.delete("contact:" + key);
  else attendees.set("contact:" + key, primaryContact);
  const me = email(who.name);
  if (omissions.includes("self")) attendees.delete("internal_user:" + me);
  else if (isInternal(me)) attendees.set("internal_user:" + me, { kind: "internal_user", id: me, name: act.activityStaffName(me) });
  const owner = email(body.reviewOwner);
  const reviewOwner = isInternal(owner) ? owner : me;
  return { id, key, kind, result, reviewOwner, ...occurrence,
    products: [...new Set(body.products)], ...(materials.length ? {materials:[...new Set(materials)]} : {}), attendees: [...attendees.values()],
    ...(omitPrimary ? { primaryContact } : {}), note: text(body.note, 4000), phone,
    source: body.source === "dialer_prompt" && kind === "call" ? "dialer_prompt" : "manual" };
}

function decode(entry) {
  return { ...JSON.parse(entry.data), by: entry.by, syncStatus: entry.syncStatus, syncReason: entry.syncReason,
    actHistoryIds: JSON.parse(entry.actHistoryIds || "[]") };
}

async function getOptional(client, partition, row) {
  try { return await client.getEntity(partition, row); }
  catch (e) { if (e.statusCode !== 404) throw e; return null; }
}

async function save(who, body, deps = { store, act }) {
  const activity = validate(who, body);
  if (body.remindAt) {
    const due = new Date(body.remindAt);
    if (!Number.isFinite(due.getTime()) || due.getTime() > Date.now()+367*86400000 ||
        due.getTime() < Date.now()-86400000 || activity.result === "do-not-call")
      throw error("Choose a valid follow-up date within the next year.");
    activity.remindAt = due.toISOString();
  }
  const client = await deps.store.contactActivityTable();
  const record = { partitionKey: who.id, rowKey: "activity-" + activity.id,
    data: JSON.stringify(activity), by: who.name, loggedAt: new Date().toISOString(), syncStatus: "pending", syncDue: new Date().toISOString() };
  const occurrence = String(9999999999999 - timestamp(activity.at)).padStart(13, "0");
  const contactRefs = activity.attendees.filter(a => a.kind === "contact");
  if (activity.primaryContact) contactRefs.push(activity.primaryContact);
  const refs = contactRefs.map(a => ({
    partitionKey: who.id, rowKey: occurrence + "-" + activity.id + "-" + a.id,
    activityKey: record.rowKey, contactKey: a.id, occurredAt: activity.at,
    type: activity.kind, result: activity.result, by: who.name,
    ...(a.id === activity.key && activity.result === "wrong-number" ? {
      reviewId: activity.id, reviewOwner: activity.reviewOwner, reviewPending: true,
      reviewNumber: activity.phone, reviewName: a.name,
    } : {}),
  }));
  if (activity.remindAt) refs.push({partitionKey:who.id, rowKey:"reminder-"+activity.id,
    dueAt:activity.remindAt, advisorKey:activity.key, advisorName:text(body.name || activity.key),
    activityKind:activity.kind, summary:activity.note?.slice(0,200) || ""});
  try {
    await client.submitTransaction([["create", record], ...refs.map(row => ["create", row])]);
  } catch (e) {
    if (e.statusCode !== 409) throw e;
    const saved = await getOptional(client, who.id, record.rowKey);
    if (!saved) throw error("This activity ID was already used. Close the form and try again.", 409);
    const previous = JSON.parse(saved.data);
    // Retrying an automatic save keeps the timestamp of the first durable write.
    if (previous.automatic && activity.automatic) previous.at = activity.at;
    // Older clients saved the EIC login or formal ACT! name on the same attendee.
    for (const person of previous.attendees) {
      if (person.kind === "internal_user") person.name = act.activityStaffName(person.id, person.name);
    }
    if (JSON.stringify(previous) !== record.data)
      throw error("This activity ID was already used. Close the form and try again.", 409);
    const dnc = activity.result === "do-not-call" ? await deps.store.ensureActivityDnc(who, activity) : null;
    return { activity: decode(saved), dnc };
  }
  let dnc = null;
  if (activity.result === "do-not-call") dnc = await deps.store.ensureActivityDnc(who, activity);
  return { activity: decode(record), dnc };
}

async function recordsFor(key, limit, st) {
  const client = await st.contactActivityTable();
  const references = [];
  for await (const item of client.listEntities({ queryOptions: { filter: odata`contactKey eq ${key}` } }))
    references.push(item);
  references.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt) || a.rowKey.localeCompare(b.rowKey));
  const recent = references.slice(0, limit);
  const records = [];
  for (let i = 0; i < recent.length; i += 8) {
    const group = await Promise.all(recent.slice(i, i + 8)
      .map(ref => getOptional(client, ref.partitionKey, ref.activityKey)));
    records.push(...group.filter(Boolean).map(decode));
  }
  return records;
}

function legacyRow(row) {
  if (row.kind !== "outcome" || row.disposition === "skipped" || row.contactActivityId) return null;
  return { id: "call:" + row.partitionKey + ":" + row.rowKey, kind: "call", at: row.atUtc,
    label: RESULTS[row.disposition] || row.disposition || "Logged call", by: act.activityStaffName(row.userName),
    note: row.note, legacyTag: row.purpose, source: "Map", status: row.actStatus };
}

function cardRow(activity, contactKey) {
  return { id: "activity:" + activity.id, kind: activity.kind, at: activity.at,
    occurredOn: activity.occurredOn, by: act.activityStaffName(activity.by),
    ...(activity.kind==="email"?{exchange:true}:{}),
    label: activity.kind==="email" ? "Email exchange" : activity.kind === "meeting" ? "Meeting held" : RESULTS[activity.result],
    note: activity.note, products: activity.products, materials:activity.materials || [], source: "Map", status: activity.syncStatus, syncReason: SYNC_REASONS[activity.syncReason] || "",
    attendees: activity.attendees.map(({ id, kind, name }) => ({
      id, kind, name: kind === "internal_user" ? act.activityStaffName(id, name) : name,
    })),
    phoneReview: activity.result === "wrong-number" && activity.key === contactKey ? activity.phone : "" };
}

const EMAIL_MARKER = /\bAdvisorMapEmail:([a-f0-9]{32})\b/i;
const LOG_MARKER = /\bAdvisorMapActivity:([a-f0-9-]{36})\b/i;
function merge(contactKey, records, calls, crm, messages) {
  const rows = records.map(record => cardRow(record, contactKey)).concat(calls.map(legacyRow).filter(Boolean));
  const savedIds = new Set(records.map(record => record.id));
  const savedHistoryIds = new Set(records.flatMap(record => record.actHistoryIds || []));
  const exactMail = new Map();
  const mailByMarker = new Map();
  const indexed = [...messages].sort((a,b) => Number(!!b.mine) - Number(!!a.mine));
  for (const [i,msg] of indexed.entries()) {
    const k = "email:" + msg.direction + ":" + (msg.internetKey || msg.id || msg.recordKey || i);
    if (exactMail.has(k)) {
      if (msg.actMirror) mailByMarker.set(msg.actMirror, exactMail.get(k));
      continue;
    }
    const automated = ["auto_reply", "bounce"].includes(msg.classification);
    const display = { id: k, kind: "email", at: msg.occurredAt, by: act.activityStaffName(msg.who), note: msg.subject, subject: msg.subject,
      label: msg.label, source: "Outlook", automated, direction: msg.direction,
      messageId: msg.mine ? msg.id : "", canReply: msg.mine && !!msg.id && msg.direction === "inbound" && !automated };
    exactMail.set(k, display);
    if (msg.actMirror) mailByMarker.set(msg.actMirror, display);
    rows.push(display);
  }
  for (const h of crm) {
    const id = text(h.id);
    const details = String(h.details || "");
    const activityId = details.match(LOG_MARKER)?.[1];
    const matchEmail = details.match(EMAIL_MARKER)?.[1];
    if (savedHistoryIds.has(id) || savedIds.has(activityId)) continue;
    const existingEmail = matchEmail && mailByMarker.get(matchEmail);
    if (existingEmail) { existingEmail.source = "Outlook · ACT!"; continue; }
    const type = text(h.result || h.type);
    let kind = "other";
    if (/^e-?mail\b/i.test(type)) kind = "email";
    else if (/^call\b/i.test(type)) kind = "call";
    else if (/^(?:meeting|appointment)\b/i.test(type)) kind = "meeting";
    const noteBody = details.replace(EMAIL_MARKER, "").replace(LOG_MARKER, "");
    rows.push({ id: "act:" + id, kind, at: h.at, label: type || "ACT! history", by: act.activityStaffName(h.who),
      note: [h.subject, noteBody].filter(Boolean).join("\n"), subject: h.subject, noteBody,
      source: "ACT!" });
  }
  return rows.sort((a, b) => timestamp(b.at) - timestamp(a.at) || a.id.localeCompare(b.id));
}

async function timeline(who, key, full, deps = { store, act, mail }) {
  if (!CONTACT.test(key)) throw error("Choose a valid advisor or ACT! contact.");
  const limit = full ? 100 : 12;
  const result = await Promise.allSettled([
    recordsFor(key, limit, deps.store), deps.store.eventsForCrd(key, limit),
    deps.act.historyFor(key, full ? 8000 : 4000), deps.mail.timeline(who, key, { includeHistoryLinks: true }),
  ]);
  const [saved, calls, crm, emails] = result.map(r => r.status === "fulfilled" ? r.value : null);
  const partial = result.some(r => r.status === "rejected") || (!crm?.ok && !["off", "no-contact"].includes(crm?.why));
  const own = new Set((saved || []).filter(row => email(row.by) === email(who.name)).map(row => "activity:" + row.id));
  const rows = merge(key, saved || [], calls || [], crm?.events || [], emails?.entries || []);
  for (const row of rows) row.canRetrySync = row.status === "needs-review" && own.has(row.id);
  const meaningful = rows.filter(row => !row.automated && row.kind !== "other");
  return { rows: full ? rows : meaningful.slice(0, 3), last: meaningful[0]?.at || "", lastDay: meaningful[0]?.occurredOn || "", partial };
}

async function recentCalls(who, team, deps = store) {
  const client = await deps.contactActivityTable();
  const filter = team ? odata`type eq ${"call"}`
    : odata`PartitionKey eq ${who.id} and type eq ${"call"}`;
  const best = new Map();
  for await (const row of client.listEntities({ queryOptions: { filter,
    select: ["contactKey", "occurredAt", "result", "by"] } })) {
    if (!row.contactKey || ["received", "skipped"].includes(row.result)) continue;
    if (!best.has(row.contactKey) || best.get(row.contactKey)[0] < row.occurredAt)
      best.set(row.contactKey, [row.occurredAt, row.by]);
  }
  return Array.from(best, ([id, [at, by]]) => team ? [id, at, by] : [id, at]);
}

async function recentFieldActivity(who, st = store, since = null) {
  const client = await st.contactActivityTable();
  const cutoff = since || new Date(Date.now() - 90 * 86400000);
  const limit = since ? Infinity : 100;
  const filter = odata`PartitionKey eq ${who.id} and RowKey ge ${"activity-"} and RowKey lt ${"activity."} and Timestamp ge ${cutoff}`;
  const records = [];
  for await (const row of client.listEntities({ queryOptions: { filter, select: ["data", "by", "syncStatus", "syncReason"] } })) {
    const activity = JSON.parse(row.data);
    const primary = activity.primaryContact || activity.attendees.find(person => person.id === activity.key);
    records.push({ ...cardRow({ ...activity, by:row.by, syncStatus:row.syncStatus, syncReason:row.syncReason }, activity.key),
      name:primary?.name || activity.key, contactKey:activity.key });
  }
  const legacy = (await st.recentForUser(who,limit,cutoff.toISOString())).map(row => {
    const result = legacyRow(row);
    return result && { ...result, name:row.advisorName || row.crd, contactKey:row.crd };
  }).filter(Boolean);
  return records.concat(legacy).filter(r => !since || timestamp(r.at) >= cutoff.getTime())
    .sort((a,b) => timestamp(b.at) - timestamp(a.at)).slice(0,limit)
    .map(({ id, kind, at, label, note, name, status, syncReason, contactKey }) => ({ id, kind, at, label, note, name, status, syncReason, contactKey }));
}

async function recentColleagues(who, st = store) {
  const client = await st.contactActivityTable();
  const latest = new Map();
  const me = email(who.name);
  const filter = odata`PartitionKey eq ${who.id} and RowKey ge ${"activity-"} and RowKey lt ${"activity."}`;
  for await (const row of client.listEntities({ queryOptions: { filter, select: ["data", "loggedAt", "Timestamp"] } })) {
    const activity = JSON.parse(row.data);
    const when = timestamp(row.loggedAt || row.timestamp || activity.at);
    for (const person of activity.attendees) {
      const id = email(person.id);
      if (person.kind !== "internal_user" || !isInternal(id) || id === me || !when) continue;
      if (when > (latest.get(id) || 0)) latest.set(id, when);
    }
  }
  return Array.from(latest, ([id, when]) => [id, new Date(when).toISOString()]);
}

async function recentTeammates(who, keys, readTimeline = timeline) {
  if (keys.length > 12 || keys.some(key => !CONTACT.test(key)))
    throw error("Choose up to 12 valid teammates per request.");
  const latest = [];
  const batch = [...new Set(keys)];
  for (let i = 0; i < batch.length; i += 4) {
    const rows = await Promise.allSettled(batch.slice(i, i + 4).map(async key => {
      const activity = await readTimeline(who, key, false);
      return [key, activity.last];
    }));
    latest.push(...rows.filter(row => row.status === "fulfilled" && row.value[1]).map(row => row.value));
  }
  return latest;
}

async function reviewRows(who, st, id) {
  const account = email(who.name);
  if (!isInternal(account)) return [];
  const client = await st.contactActivityTable();
  const filter = id
    ? odata`reviewOwner eq ${account} and reviewPending eq ${true} and reviewId eq ${id}`
    : odata`reviewOwner eq ${account} and reviewPending eq ${true}`;
  const rows = [];
  for await (const row of client.listEntities({ queryOptions:{ filter } })) rows.push(row);
  return rows;
}

async function phoneReviews(who, st = store) {
  return (await reviewRows(who, st)).map(row => ({
    advisorCrd: row.contactKey, advisorName: row.reviewName, reviewId: row.reviewId,
    reason: "phone_review", reasonLabel: "Review phone number", detail: row.reviewNumber,
    lastActivityAt: row.occurredAt, actions: ["review_phone"],
  }));
}

async function resolvePhoneReview(who, id, st = store) {
  if (!UUID.test(String(id || ""))) throw error("Choose a valid phone review.");
  const [row] = await reviewRows(who, st, id);
  if (!row) return { ok: true };
  const client = await st.contactActivityTable();
  await client.updateEntity({ partitionKey: row.partitionKey, rowKey: row.rowKey,
    reviewPending: false, reviewedAt: new Date().toISOString(), reviewedBy: who.name }, "Merge");
  return { ok: true };
}

const SYNC_REASONS = {
  "ambiguous-contact": "ACT! found a possible duplicate. Check the active primary email in ACT!.",
  "contact-details": "Check the advisor's name and primary email. A verified address is needed to link or create an ACT! contact.",
  "creation-unconfirmed": "Check whether ACT! created the contact before retrying.",
  "act-user-contact": "This contact is an ACT! user. Confirm the activity owner in ACT! before logging it there.",
  "no-act-user": "The salesperson's ACT! account could not be matched.",
  "result-unavailable": "ACT! did not provide the configured activity result.",
  "no-contact": "The contact could not be verified in ACT!.",
  "partial": "ACT! recorded the activity for only some attendees.",
  "unverified": "ACT! did not confirm the activity. Check ACT! history before retrying.",
  "needs-review": "ACT! returned a result or salesperson that needs review.",
  "unavailable": "ACT! is still unavailable after multiple attempts.",
  "scope": "ACT! activity sync is restricted for this advisor.",
};

async function syncReviews(who, st = store) {
  const client = await st.contactActivityTable();
  const filter = odata`PartitionKey eq ${who.id} and RowKey ge ${"activity-"} and RowKey lt ${"activity."} and syncStatus eq ${"needs-review"}`;
  const entries = [];
  for await (const row of client.listEntities({ queryOptions: { filter } })) {
    const activity = decode(row);
    const person = activity.primaryContact || activity.attendees.find(p => p.id === activity.key);
    entries.push({ kind: "activity", advisorCrd: activity.key, advisorName: person?.name || activity.key,
      reviewId: activity.id, reason: "act_activity_review", reasonLabel: "ACT! sync needs attention",
      detail: SYNC_REASONS[activity.syncReason] || SYNC_REASONS["needs-review"],
      lastActivityAt: activity.at, actions: ["retry_act_activity"] });
  }
  return entries;
}

async function retrySync(who, id, st = store) {
  if (!UUID.test(String(id || ""))) throw error("Choose a valid activity.");
  const client = await st.contactActivityTable();
  const row = await getOptional(client, who.id, "activity-" + id);
  if (row?.syncStatus !== "needs-review") return { ok: true };
  await client.updateEntity({ partitionKey: row.partitionKey, rowKey: row.rowKey,
    syncStatus: "pending", syncDue: new Date().toISOString(), syncAttempts: 0 }, "Merge", { etag: row.etag });
  return { ok: true };
}

module.exports = { syncReviews, retrySync, SYNC_REASONS, save, timeline, recentCalls, merge, validate, recentFieldActivity, recentColleagues, recentTeammates, phoneReviews, resolvePhoneReview };
