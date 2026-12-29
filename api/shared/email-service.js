"use strict";

const { QueueClient } = require("@azure/storage-queue");
const core = require("./email-core");
const store = require("./email-store");
const auth = require("./email-auth");
const limitGuard = require("./email-limit-guard");
const suppress = require("./email-suppress");
const remaining = require("./email-remaining");
function remainingDeps() {
  return {store,auth,graph:require("./graph-mail"),mapMessagesBounded};
}
const fields = require("./email-fields");
const campaign = require("./email-campaign");
function heldRows(input, recipients, fresh) {
  if (!input.held?.length) return [];
  if (!Array.isArray(input.held) || !input.materialFamilyIds?.length || input.held.length+recipients.length>=core.ABSOLUTE_BATCH_STOP)
    throw httpError(400,"Invalid material hold.");
  const emails=new Set(recipients.map(r=>r.email));
  return input.held.map(raw=>{
    const row=recipientSnapshot(fresh ? fresh.remaining.find(x=>x.messageId===raw.messageId) || {} : raw);
    if(!row.contactId || !row.email || emails.has(row.email)) throw httpError(409,"Review the waiting recipients again.");
    emails.add(row.email);
    return {...row,teammates:[],teammatesFull:[],messageId:fresh?raw.messageId:""};
  });
}
const health = require("./email-health");
const recipientRegistry = require("./recipient-registry");
const materials = require("./email-materials");
const schedule = require("./email-schedule");
const review = require("./email-review");
const retryPreparation = require("./email-retry-preparation");
// The rep's own account settings live in the app store, not the email store --
// same table the map's default scope and call list come from.
const appStore = require("./store");
const ubs=require("./ubs-commentary");

const QUEUE_NAME = "email-work"; // must match the queueTrigger binding

function httpError(statusCode, message, code) {
  const e = new Error(message); e.statusCode = statusCode; if (code) e.code = code; return e;
}

function queueClient() {
  const conn = process.env.AZURE_STORAGE_CONNECTION_STRING || "";
  if (!conn) throw httpError(503, "Email queue storage is not configured.");
  // No messageEncoding option here: that is a .NET SDK setting. The JavaScript
  // Storage SDK silently ignores unknown options, so passing it looked correct
  // and did nothing -- messages went on as plain text while the Functions host
  // defaults to Base64. The host could not decode them, so it never invoked the
  // worker at all and moved each message straight to the poison queue: no
  // exception, no invocation, nothing in Application Insights. Encoding is done
  // explicitly in enqueue() below, where it is visible.
  return new QueueClient(conn, QUEUE_NAME);
}

async function enqueue(work, visibilityTimeout = 0) {
  const q = queueClient();
  await q.createIfNotExists();
  // Base64 to match the host's default queue MessageEncoding. email-worker
  // decodes base64 first and falls back to raw JSON, so both forms are read
  // correctly -- but everything written from here is encoded.
  const payload = Buffer.from(JSON.stringify(work), "utf8").toString("base64");
  await q.sendMessage(payload, { visibilityTimeout: Math.max(0, Math.min(visibilityTimeout, 7 * 86400)) });
}

// Message rows are independent Table entities. Bounded fan-out keeps a large
// batch responsive without flooding the storage account or relying on a
// single serial HTTP request per recipient.
async function mapMessagesBounded(rows, operation, width = 8) {
  const result = new Array(rows.length);
  for (let start = 0; start < rows.length; start += width) {
    const group = await Promise.all(rows.slice(start, start + width)
      .map((row, offset) => operation(row, start + offset)));
    group.forEach((value, offset) => { result[start + offset] = value; });
  }
  return result;
}


/* Sender health for every connected rep.
 *
 * Sends are counted from the MESSAGE records rather than from a running
 * counter: a counter would need incrementing at exactly the moment a send
 * succeeds, which is the moment most likely to be interrupted, and it could
 * drift silently for months. Recomputing is slower and always right, and this
 * is an occasional admin screen rather than a hot path.
 */
async function senderHealth(days = 90) {
  const since = new Date(Date.now() - Math.max(1, Number(days) || 90) * 86400000).toISOString();
  const connections = await store.listConnections();
  const sends = [];
  const events = [];

  for (const c of connections) {
    for (const batch of await store.listBatches(c.userId, 200)) {
      if (batch.createdUtc && batch.createdUtc < since) continue;
      for (const m of await store.listMessages(c.userId, batch.id)) {
        // Only what actually reached Exchange. A draft that was never approved
        // is not a delivery attempt and would flatter every rate here.
        if (!["submitted", "sent"].includes(m.state)) continue;
        const address = String(m.recipientEmail || "").toLowerCase();
        sends.push({ userId: c.userId, userName: batch.userName || c.mailbox,
                     address, domain: address.split("@")[1] || "",
                     sentUtc: m.submittedUtc || batch.approvedUtc || "" });
      }
    }
    for (const e of await store.deliveryEvents(c.userId, since)) {
      events.push({ ...e, userId: c.userId });
    }
  }

  // Unsubscribes are attributed through the message they came from, which is
  // the only honest link -- the suppression row itself records an address, not
  // a sender.
  // Attributed through whoever most recently mailed that address. An opt-out
  // with no matching send is left OUT rather than filed under a blank rep --
  // inventing a sender to keep a total tidy is how a dashboard starts lying.
  const lastSender = new Map();
  for (const s of sends) {
    const prev = lastSender.get(s.address);
    if (!prev || String(s.sentUtc) > String(prev.sentUtc)) lastSender.set(s.address, s);
  }
  const optOuts = [];
  for (const row of await suppress.list()) {
    if (row.source !== "unsubscribe-link") continue;
    if (since && row.addedUtc && row.addedUtc < since) continue;
    const hit = lastSender.get(String(row.address || "").toLowerCase());
    if (hit) optOuts.push({ userId: hit.userId, domain: hit.domain });
  }

  return { since, days: Number(days) || 90,
           reps: health.summarise(sends, events, optOuts),
           domains: health.summariseByDomain(sends, events, optOuts),
           totals: { sends: sends.length, events: events.length,
                     connections: connections.length } };
}

/* Held templates are REMOVED for a rep, not disabled.
 *
 * Grey-but-present invites the question "why can't I use that one", and a
 * half-approved template is not a thing a rep should have to reason about. It
 * is also why this filter is on the server: hiding a row in the client leaves
 * the wording sitting in the payload of anyone who opens developer tools, and
 * the whole point is that unapproved wording does not reach the sales team.
 */
function visibleTemplates(templates, admin) {
  return admin ? templates : templates.filter((t) => t.published !== false);
}

function recipientEvidence(record) {
  const metric = (value) => value === null || value === undefined || value === ""
    ? null : (Number.isFinite(Number(value)) ? Number(value) : null);
  return {
    recipientTier: String((record && record.tier) || ""),
    recipientSource: String((record && record.source) || ""),
    recipientMatchScore: metric(record && record.matchScore),
    recipientMatchGap: metric(record && record.matchGap),
    recipientPolicyVersion: recipientRegistry.policy().version,
  };
}

function recipientEvidenceSummary(records) {
  const tiers = {}, sources = {};
  for (const record of records || []) {
    const tier = String(record.recipientTier || record.tier || "unknown");
    const source = String(record.recipientSource || record.source || "unknown");
    tiers[tier] = (tiers[tier] || 0) + 1;
    sources[source] = (sources[source] || 0) + 1;
  }
  return {
    policyVersion: recipientRegistry.policy().version,
    tiers,
    sources,
  };
}

async function catalog(who, opts) {
  const cfg = core.config();
  cfg.dailyExternalLimit = await dailyLimitFor(who.id, cfg, store);
  cfg.mailboxIntervalSeconds = await mailboxIntervalFor(who.id, cfg, store);
  const capacityPromise = cfg.calendarCapacityEnabled
    ? limitGuard.capacitySnapshot(who.id, { limit: cfg.dailyExternalLimit, horizonDays: 7 })
        .catch(() => ({ available: false, timeZone: cfg.capacityTimeZone,
          dailyLimit: cfg.dailyExternalLimit, notice: "Daily email capacity could not be checked." }))
    : Promise.resolve({ available: false, timeZone: cfg.capacityTimeZone,
        dailyLimit: cfg.dailyExternalLimit,
        notice: "Daily calendar capacity is not enabled for this release." });
  const [connection, templates, documents, policy, capacity, materialRoutes] = await Promise.all([
    auth.status(who.id), store.listTemplates(), store.listDocuments(), store.policy(),
    // Fail closed for direct sending. Treating a ledger outage as zero usage
    // would advertise a full allowance precisely when the server cannot prove
    // that capacity is available. Draft creation remains available.
    capacityPromise,
    typeof store.materialRoutes === "function" ? store.materialRoutes() : Promise.resolve({ rules: [] }),
  ]);
  return { connection,
    templates: visibleTemplates(templates, !!(opts && opts.isAdmin)), documents, materialRoutes,
    materialSeries:documents.map(materials.seriesDocument),
    materialAvailability: materials.materialAvailability(documents),
    // Addresses a rep may copy, straight from the App Setting. Sent with the
    // catalog so the Settings picker cannot offer anything the server would
    // then refuse.
    internalRecipients: cfg.internalRecipients,
    recipientEligibility: recipientRegistry.policy(),
    signatureHtml: connection.profile ? core.corporateSignature(connection.profile, "", cfg, null,
      (await appStore.getSettings(who).catch(() => ({}))).signatureDesignation) : "",
    capacity,
    policy: { directSendAvailable: cfg.directSendEnvironmentEnabled && !policy.killed,
      killed: policy.killed, reason: policy.reason,
      directSendBlockedBy: core.directSendBlockedBy(cfg, policy.killed, policy.reason) }, limits: {
      directBatchMax: cfg.directBatchMax, dailyExternalLimit: cfg.dailyExternalLimit,
      // Cached pre-calendar clients still read these names. They receive the
      // same conservative calendar-day values during the transition.
      rollingExternalLimit: cfg.dailyExternalLimit,
      cancellationSeconds: cfg.cancellationSeconds, mailboxIntervalSeconds: cfg.mailboxIntervalSeconds,
      maxMessageBytes: cfg.maxMessageBytes, maxAttachmentBytes: cfg.maxAttachmentBytes,
      absoluteBatchStop: core.ABSOLUTE_BATCH_STOP,
      reviewSummaryOver: cfg.reviewSummaryOver, reviewLargeOver: cfg.reviewLargeOver,
      reviewElevatedOver: cfg.reviewElevatedOver, draftsOnlyOver: cfg.draftsOnlyOver,
      // The threshold only, never the code itself. The client needs to know
      // when to show the field; it has no business knowing what goes in it.
      passcodeOver: cfg.passcode ? cfg.passcodeOver : null,
      capacity,
      rollingUsed: Number(capacity.committedToday) || 0,
      rollingRemaining: capacity.available === false ? 0 : Math.max(0, Number(capacity.remainingToday) || 0),
    } };
}

async function dailyLimitFor(userId, cfg, st = store) {
  const override = typeof st.getDailyCap === "function"
    ? await st.getDailyCap(userId) : null;
  return core.effectiveMailboxSetting(cfg.dailyExternalLimit, override);
}

async function mailboxIntervalFor(userId, cfg, st = store) {
  const override = typeof st.getMailboxInterval === "function"
    ? await st.getMailboxInterval(userId) : null;
  return core.effectiveMailboxSetting(cfg.mailboxIntervalSeconds, override);
}

function capacityEntries(messages, cfg) {
  const exempt = require("./act-directory").assetAddresses();

  return core.interleaveByDomain(messages).map((message) => {
    // The individualized To address and explicitly selected advisor teammates
    // are the external audience governed by this allowance. Internal colleague
    // and compliance copies remain policy routing, not additional sales sends.
    const ids = [message.contactId, ...(message.teammateCcCrds || [])];
    const addresses = [message.recipientEmail, ...(message.teammateCc || [])]
      .map(value => String(value || "").trim().toLowerCase());
    return { key: message.id,
      units: new Set(addresses.filter((address, index) => address && core.isExternal(address, cfg)
        && exempt[ids[index]] !== require("node:crypto").createHash("sha256").update(address).digest("hex"))).size };
  });
}

function planOptions(scheduledForUtc, dailyStartTime, cfg, nowMs = Date.now()) {
  const scheduled = String(scheduledForUtc || "").trim();
  const startUtc = scheduled
    ? schedule.scheduledInstant(scheduled, nowMs, cfg.cancellationSeconds)
    : new Date(nowMs + cfg.cancellationSeconds * 1000).toISOString();
  return { limit: cfg.dailyExternalLimit, nowMs, startUtc,
    dailyStartTime: limitGuard.normalizeDailyStartTime(dailyStartTime),
    bindStart: !!scheduled, horizonDays: 7,
    mailboxIntervalSeconds: cfg.mailboxIntervalSeconds };
}

async function capacityPlan(who, input, deps = {}) {
  const st = deps.store || store, guard = deps.limitGuard || limitGuard;
  const cfg = (deps.core || core).config();
  cfg.dailyExternalLimit = await dailyLimitFor(who.id, cfg, st);
  cfg.mailboxIntervalSeconds = await mailboxIntervalFor(who.id, cfg, st);
  if (!cfg.calendarCapacityEnabled)
    throw httpError(503, "Daily calendar capacity is not enabled for this release.",
      "capacity_not_enabled");
  let batch = await st.getBatch(who.id, String(input.batchId || ""));
  if (!batch) throw httpError(404, "Email batch not found.");
  if (!["editing", "invalid"].includes(batch.status))
    throw httpError(409, "This batch already has a delivery plan.", "capacity_batch_locked");
  // A review transition is already safely complete before its old reservation
  // is released. If that final storage call was temporarily unavailable, keep
  // the identifiers on the editing batch and finish the release here before
  // authoring a new plan.
  if (batch.capacityReservationId) {
    try {
      const frozen = await guard.assertReservation(who.id,
        batch.capacityReservationId, batch.capacityPlanHash);
      await guard.releaseAllocations(who.id, batch.capacityReservationId,
        (frozen.assignments || []).map((assignment) => assignment.key));
    } catch (error) {
      if (error.code !== "capacity_reservation_missing") throw error;
    }
    batch = await st.patchBatch(who.id, batch.id, {
      capacityReservationId: "", capacityPlanHash: "", capacityTimeZone: "",
      capacityExternalCount: 0, capacityPlan: null,
    }, batch.etag);
  }
  const messages = await st.listMessages(who.id, batch.id);
  const snapshot = await guard.capacitySnapshot(who.id,
    { limit: cfg.dailyExternalLimit, horizonDays: 7, excludeReservationId: batch.id });
  const usage = Object.fromEntries((snapshot.days || []).map((day) => [day.day, day.committed]));
  const plan = guard.previewPlan(capacityEntries(messages, cfg), {
    ...planOptions(input.scheduledForUtc, input.dailyStartTime, cfg), usage,
  });
  fields.guard({},batch,plan.lastSendUtc || input.scheduledForUtc || Date.now());
  return { deliveryPlan: { ...plan, hash: plan.planHash, available: true,
    notice: plan.fit ? "" : `${plan.scheduledCount} of ${plan.recipientCount} emails fit within seven days. Remove at least ${plan.excessCount}, schedule a smaller batch, or use Outlook drafts.` } };
}

// The advisor's practice, as the CLIENT sees it: the teammate list lives in
// contacts.json, which is a static asset the API never loads. Accepted as a
// hint and nothing more -- every address is re-checked for shape, suppression
// and duplication before it reaches a draft. See teammateCc().
const MAX_TEAMMATE_CC = 8;

function recipientSnapshot(raw) {
  return { contactId: String(raw.contactId || raw.crd || "").slice(0, 80),
    name: String(raw.name || "").slice(0, 256), email: String(raw.email || "").trim().toLowerCase().slice(0, 320),
    firm: String(raw.companyName || raw.firm || "").slice(0, 256),
    firstName: String(raw.firstName || "").slice(0, 120), lastName: String(raw.lastName || "").slice(0, 120),
    ubsOverride: ubs.choice(raw.ubsOverride)?raw.ubsOverride:undefined,
    materialStrategies: [...new Set((Array.isArray(raw.materialStrategies) ? raw.materialStrategies : [])
      .map((value) => String(value || "").trim().toLowerCase())
      .filter((value) => value === "acv" || value === "lcv"))],
    teammates: (Array.isArray(raw.teammates) ? raw.teammates : [])
      .map((a) => String(a || "").trim().toLowerCase().slice(0, 320))
      .filter((a) => core.validEmail(a)).slice(0, MAX_TEAMMATE_CC),
    // Named, for the per-message picker. Same untrusted hint, same re-checks.
    teammatesFull: (Array.isArray(raw.teammatesFull) ? raw.teammatesFull : [])
      .map((t) => ({ name: String((t && t.name) || "").slice(0, 120),
                     email: String((t && t.email) || "").trim().toLowerCase().slice(0, 320) }))
      .filter((t) => core.validEmail(t.email)).slice(0, 25) };
}

async function canonicalRecipient(raw, connection, includeTeammates = true) {
  const crd = String(raw.contactId || raw.crd || "").trim();
  if (!crd) {
    const mailbox = String(connection.mailbox || "").trim().toLowerCase();
    const email = String(raw.email || "").trim().toLowerCase();
    if (!mailbox || email !== mailbox) throw httpError(400,
      "Every external recipient needs an approved advisor CRD.", "recipient_crd_required");
    const profile = connection.profile || {}, split = core.splitName(profile.displayName || "");
    return { contactId: "", name: profile.displayName || connection.mailbox, email: mailbox,
      firm: "", firstName: profile.givenName || split.first, lastName: profile.surname || split.last,
      materialStrategies: [], teammates: [], teammatesFull: [], recipientKind: "self_test",
      registryHash: "", routingHash: "",
      recipientTier: "self_test",
      recipientSource: "connected_mailbox",
      recipientMatchScore: null,
      recipientMatchGap: null,
      recipientPolicyVersion: recipientRegistry.policy().version };
  }
  const approved = await recipientRegistry.resolve(crd);
  const mates = includeTeammates ? await recipientRegistry.allowedTeammates(crd) : [];
  return { contactId: crd, name: approved.name, email: approved.email, firm: approved.firm,
    firstName: approved.greetingName, lastName: approved.lastName,
    nameFallback: false,
    ubsOverride:raw.ubsOverride,
    materialStrategies: raw.materialStrategies || [],
    teammates: mates.map((m) => m.email),
    teammatesFull: mates.map((m) => ({ crd: m.crd, name: m.name, email: m.email })),
    registryHash: approved.registryHash, routingHash: approved.routingHash,
    ...recipientEvidence(approved) };
}

/* Which of an advisor's teammates may actually be copied.
 *
 * A CC is a real email to a real person, so it goes through the same gates the
 * To address does:
 *
 *   suppressed / unsubscribed   SKIPPED. Copying somebody who asked us to stop
 *                               is the same failure whichever header they are
 *                               in -- and the unsubscribe footer is signed for
 *                               the recipient, so a CC'd advisor could not opt
 *                               out of a message they never asked for.
 *   already the recipient       skipped, so nobody is on a message twice
 *   capped at MAX_TEAMMATE_CC   a 40-person practice is a mailing list, not a
 *                               copy, and would quietly multiply the batch
 */
async function teammateCc(recipients) {
  const wanted = new Set();
  for (const r of recipients) for (const a of r.teammates || []) wanted.add(a);
  if (!wanted.size) return new Map();
  const blocked = await suppress.blockedAmong([...wanted].map((email) => ({ email })));
  const out = new Map();
  for (const r of recipients) {
    const list = (r.teammates || []).filter((a) => !blocked.has(a) && a !== r.email);
    if (list.length) out.set(r.contactId || r.email, list);
  }
  return out;
}

/* Nobody receives the same batch twice.
 *
 * Two advisors on one practice, both in the recipient list, with teammate
 * copies on: her message copies him and his copies her, so each of them gets it
 * twice. Somebody has to go, and the choice here is to keep the COPY and drop
 * the DIRECT SEND -- one email per person, addressed to whoever came first in
 * the list.
 *
 * Worth being clear about the cost, because it is not nothing: the person
 * dropped loses their own name in the greeting, their own signed unsubscribe
 * link, an outreach logged against their CRD, and a place in the batch count.
 * The rep is warned before generating, and the review screen names everyone
 * removed.
 *
 * ORDER RESOLVES THE CYCLE. Walking the list once and only dropping people
 * copied by someone ALREADY KEPT means two mutual teammates settle as one
 * message rather than removing each other and leaving none.
 */
function dropCopiedRecipients(recipients, teamCc) {
  const kept = [], removed = [];
  const copied = new Set();
  for (const r of recipients) {
    if (r.email && copied.has(r.email)) { removed.push(r); continue; }
    kept.push(r);
    for (const a of teamCc.get(r.contactId || r.email) || []) copied.add(a);
  }
  return { kept, removed };
}

async function validateMessage(message, duplicateEmails, cfg, currentDocsById, commonRevision = 0,
                               knownImageIds = null, identityErrors = [], scheduled = false) {
  const errors = [...identityErrors], warnings = [];
  try { fields.guard(message); } catch(e) { errors.push({code:e.code,message:e.message}); }
  if (!core.validEmail(message.recipientEmail)) errors.push({ code: "invalid_recipient", message: "Recipient email is missing or invalid." });
  if ([message.recipientEmail,...(message.teammateCc||[])].some(a=>duplicateEmails.has(a))) errors.push({ code: "duplicate_recipient", message: "This recipient appears more than once in the batch." });
  if (!String(message.subject || "").trim()) errors.push({ code: "missing_subject", message: "Subject is required." });
  if (!String(message.bodyText || "").trim()) errors.push({ code: "missing_body", message: "Body is required." });
  // Image placeholders legitimately survive in bodyText -- they are resolved
  // into <img src="cid:..."> in bodyHtml rather than substituted out of the
  // text. Left in this list they would report every chart as an unresolved
  // merge field and block the batch.
  const tokens = [...`${message.subject}\n${message.bodyText}`.matchAll(/\{\{\s*([^}]+)\s*\}\}/g)]
    .map((m) => String(m[1]).trim());
  const unresolved = [], badImages = [];
  for (const token of tokens) {
    const isImage = /^image:/i.test(token);
    if (!isImage) { unresolved.push(token); continue; }
    // Exempt only ids that ACTUALLY EXIST on this template.
    //
    // This used to exempt anything beginning "image:", so a typo --
    // {{image:performace}} for {{image:performance}} -- passed every check and
    // was mailed as the literal text "{{image:performace}}". The token stays in
    // bodyText by design (it is resolved into bodyHtml rather than substituted
    // out), so nothing downstream noticed either.
    //
    // knownImageIds null means the caller could not load the template; exempting
    // every image then keeps the old lax behaviour rather than blocking a whole
    // batch over a lookup failure.
    const id = token.slice(6).trim().toLowerCase();
    if (knownImageIds && !knownImageIds.has(id)) badImages.push(id);
  }
  if (unresolved.length) errors.push({ code: "unresolved_merge_fields", message: `Resolve template fields: ${[...new Set(unresolved)].join(", ")}.` });
  if (badImages.length) errors.push({ code: "unknown_image",
    message: `No chart on this template is called ${[...new Set(badImages)].map((t) => `"${t}"`).join(", ")}. `
      + `It would be sent to the advisor as literal text. Check the spelling, or remove the placeholder.` });
  if (message.recipientEmail && await store.getSuppression(message.recipientEmail))
    errors.push({ code: "permanent_bounce_suppression", message: "This address has a known permanent bounce and is suppressed until corrected." });
  let attachmentBytes = 0;
  for (const doc of message.attachments || []) {
    const current = currentDocsById.get(doc.id);
    if (!doc.approved || !doc.blobName || (!scheduled && (!current || !materials.sendableDocument(current)
        || current.version !== doc.version || current.sha256 !== doc.sha256)))
      errors.push({ code: "attachment_unavailable", message: `${doc.name || "An attachment"} is no longer the currently approved version.` });
    if (Number(doc.size) > cfg.maxAttachmentBytes) errors.push({ code: "attachment_too_large", message: `${doc.name} exceeds the application attachment limit.` });
    attachmentBytes += Number(doc.size) || 0;
  }
  attachmentBytes += (message.inlineImages || []).reduce((sum, image) => sum + (Number(image.size) || 0), 0);
  const estimated = Buffer.byteLength(message.subject || "") + Buffer.byteLength(message.bodyHtml || "")
    + Buffer.byteLength(message.signatureHtml || "") + Math.ceil(attachmentBytes * 4 / 3) + 4096;
  if (estimated > cfg.maxMessageBytes) errors.push({ code: "message_too_large", message: "Estimated message size exceeds the configured application limit; the Exchange tenant may be lower still." });
  if (String(message.bodyText || "").length > cfg.maxBodyChars) errors.push({ code: "body_too_large", message: "Body exceeds the application limit." });
  /* No "not reviewed" warning. It said exactly what the tally row at the top of
   * the composer already says, and said it as a banner that appeared on open
   * and vanished a moment later once the message was marked read -- which
   * reflowed the whole panel under the rep's cursor. A duplicate of a permanent
   * counter is not worth a layout shift. The reviewed flag itself is untouched;
   * the count and the approval dialog both still use it. */
  // The quiet one. A rep edits three messages individually, later spots a typo
  // in the common text and fixes it -- and those three keep the typo, because
  // an override is never overwritten. Nothing used to say so at the point it
  // mattered. This does, per message and again at approval.
  if (commonRevision && Number(message.baseRevision || 0) < commonRevision)
    warnings.push({ code: "behind_common_text",
      message: "This message keeps its own wording and does NOT include your latest change to the common template." });
  return { errors, warnings, estimatedBytes: estimated };
}

function identityPresentationRefresh(message, approved, batch, sender, images) {
  const presentation = {
    recipientName: approved.name,
    greetingName: approved.greetingName,
    recipientLastName: approved.lastName,
    companyName: approved.firm,
  };
  const changed = Object.entries(presentation)
    .some(([key, value]) => String(message[key] || "") !== String(value || ""));
  if (!changed) return { changed: false, blocked: false, patch: presentation };
  if (message.subjectOverridden || message.bodyOverridden)
    return { changed: true, blocked: true, patch: {} };
  const recipient = {
    name: presentation.recipientName,
    firstName: presentation.greetingName,
    lastName: presentation.recipientLastName,
    firm: presentation.companyName,
    nameFallback: false,
  };
  const subject = batch.parentBatchId ? message.subject
    : core.renderTemplate(batch.commonSubject, recipient, sender).rendered;
  const renderedBody = core.renderBody(batch.commonBodyText, batch.commonBodyRichHtml, recipient, sender, images);
  const bodyText = renderedBody.bodyText;
  return { changed: true, blocked: false, patch: {
    ...presentation, subject, bodyText,
    bodyRichHtml: renderedBody.bodyRichHtml, bodyHtml: renderedBody.bodyHtml,
  } };
}

async function validateBatch(who, batchId, options = {}) {
  const batch = await store.getBatch(who.id, batchId);
  if (!batch) throw httpError(404, "Email batch not found.");
  const messages = await store.listMessages(who.id, batchId);
  const counts = new Map();
  for(const m of messages)for(const a of [m.recipientEmail,...(m.teammateCc||[])])
    counts.set(a,(counts.get(a)||0)+1);
  const duplicates = new Set([...counts].filter(([, n]) => n > 1).map(([email]) => email));
  const cfg = core.config();
  try {
    await recipientRegistry.load({ force: options.identityForce === true });
  } catch (error) {
    // Scheduled preflight needs to distinguish a cold registry failure from a
    // changed message. Preserve a coarse operational stage, never recipient
    // data or the raw exception text.
    if (options.preflight === true && !error.preflightStage)
      error.preflightStage = "recipient_registry";
    throw error;
  }
  const protectedRecipients=await remaining.previous(store,who.id,batch.remainingFrom);
  const currentDocsById = new Map((await store.getDocuments(batch.attachmentIds)).map((d) => [d.id, d]));
  const materialPolicy=currentDocsById.size ? await store.materialRoutes() : null;
  const tpl = await store.getTemplate(batch.templateId);
  const images = (tpl && tpl.images) || [];
  const knownImageIds = tpl ? new Set(images.map((i) => String(i.id).toLowerCase())) : null;
  const originals = await followUpOriginals(who, batch);
  const copyRetentionWarning = await legacyCopyWarning(who, batch, messages);
  const sender = (await auth.status(who.id).catch(() => null) || {}).profile || null;
  const updated = await mapMessagesBounded(messages, async (message) => {
    const identityErrors = copyRetentionWarning
      ? [{ code: "legacy_follow_up_copies", message: copyRetentionWarning }] : [];
    const identityPatch = {};
    let presentationChanged = false;
    try {
      if (message.contactId) {
        const approved = await recipientRegistry.verify(message.contactId, message.recipientEmail);
        const requestedMates = (message.teammateCc || []).map((email, index) => ({
          crd: (message.teammateCcCrds || [])[index] || "", email,
        }));
        const approvedMates = await recipientRegistry.verifyTeammates(
          message.contactId, requestedMates,{copyMode:"stored"});
        const blockedMates = approvedMates.length
          ? await suppress.blockedAmong(approvedMates.map((mate) => ({
              email: mate.email, contactId: mate.crd,
            }))) : new Map();
        if (blockedMates.size) throw httpError(409,
          "A copied teammate is now suppressed and must be removed before approval.",
          "teammate_suppressed");
        const available = (await recipientRegistry.allowedTeammates(message.contactId))
          .filter(m=>remaining.allowed(protectedRecipients,m.email,m.crd));
        if(!remaining.allowed(protectedRecipients,message.recipientEmail,message.contactId) ||
           approvedMates.some(m=>!remaining.allowed(protectedRecipients,m.email,m.crd)))
          throw httpError(409,"A recipient was already handled in the original batch.");
        identityPatch.recipientRegistryHash = approved.registryHash;
        identityPatch.recipientRoutingHash = approved.routingHash;
        Object.assign(identityPatch, recipientEvidence(approved));
        identityPatch.teammateCcJson = JSON.stringify(approvedMates.map((mate) => mate.email));
        identityPatch.teammateCcCrdsJson = JSON.stringify(approvedMates.map((mate) => mate.crd));
        identityPatch.teammatesAvailableJson = JSON.stringify(available.map((mate) => ({
          crd: mate.crd, name: mate.name, email: mate.email,
        })));
        const refresh = identityPresentationRefresh(
          message, approved, batch, sender, message.inlineImages || images);
        presentationChanged = refresh.changed;
        if (refresh.blocked) {
          identityErrors.push({
            code: "recipient_presentation_override_stale",
            message: "This advisor's approved name or greeting changed. Restore the "
              + "approved subject/body wording (or recreate the recipient) before approval.",
          });
        } else Object.assign(identityPatch, refresh.patch);
      } else if (String(message.recipientEmail).toLowerCase() !== String(batch.graphMailbox).toLowerCase()) {
        throw httpError(409, "A non-advisor recipient is not the connected mailbox.",
          "recipient_not_approved");
      }
    } catch (err) {
      identityErrors.push({ code: err.code || "recipient_identity_unavailable",
        message: err.message || "Recipient identity could not be verified." });
    }
    if (batch.parentBatchId) {
      try {
        identityPatch.subject = originalReplySubject(message, originals);
        identityPatch.subjectOverridden = false;
        presentationChanged = presentationChanged || identityPatch.subject !== message.subject;
      } catch (err) {
        identityErrors.push({ code: err.code || "original_unavailable", message: err.message });
      }
    }
    const reviewed = presentationChanged ? false
      : (options.reviewed === true ? true : message.reviewed);
    const candidate = { ...message, ...identityPatch, reviewed };
    const available = knownImageIds && message.inlineImages
      ? new Set(message.inlineImages.filter(i=>i.kind!=="signature-photo" && knownImageIds.has(i.id)).map(i=>i.id))
      : knownImageIds;
    if(materialPolicy && !options.preflight) {
      try { materials.checkMerrill(candidate,(candidate.attachments||[]).map(d=>currentDocsById.get(d.id)||d),materialPolicy); }
      catch(e) { if(e.code!=="material_variant_unavailable")throw e; identityErrors.push({code:e.code,message:e.message}); }
    }
    const validation = await validateMessage(candidate, duplicates, cfg, currentDocsById,
      Number(batch.commonRevision) || 0, available, identityErrors,options.preflight===true);
    return store.patchMessage(who.id, batchId, message.id, { ...identityPatch, reviewed, validation,
      state: validation.errors.length ? "invalid" : (message.state === "invalid" ? "editing" : message.state) }, message.etag);
  });
  const errors = updated.flatMap((m) => m.validation.errors.map((v) => ({ messageId: m.id,
    recipient: m.recipientEmail, ...v })));
  const warnings = updated.flatMap((m) => m.validation.warnings.map((v) => ({ messageId: m.id,
    recipient: m.recipientEmail, ...v })));
  // The blind copy is computed, never stored, so the preview can never drift
  // from what the worker will actually put on the draft -- both call the same
  // function on the same message.
  const b = await store.getBatch(who.id, batchId);
  const prefs = { copySelf: b.copySelf, copyInternal: b.copyInternal,
                  copyInternalTo: b.copyInternalTo, ccColleague: b.ccColleague };
  const withCopies = updated.map((m) => ({ ...m,
    ...core.extraRecipients(m, prefs, { mail: b.senderMail }, cfg) }));
  return { batch: b, messages: withCopies, originals, copyRetentionWarning,
    valid: errors.length === 0, errors, warnings,
    // What "Restore approved wording" restores TO. Sent from the server so the
    // client restores the template as published rather than whatever it happens
    // to be holding.
    approvedText: tpl ? { subject: tpl.subject, bodyText: tpl.bodyText, bodyRichHtml: tpl.bodyRichHtml || "" } : null,
    // The chart ids that are actually valid here, so the composer can name them
    // instead of leaving a rep to remember the spelling.
    templateImages: tpl ? (tpl.images || []).map(({ id, name }) => ({ id, name })) : [] };
}

/* WHO STILL NEEDS FOLLOWING UP, and who must not be.
 *
 * The rep's rule is "everyone who did not reply". That is right, and it is not
 * sufficient -- three other groups have to come off the list, and each of them
 * is a different kind of mistake if it does not:
 *
 *   replied      the point of the exercise. An OUT-OF-OFFICE is NOT a reply:
 *                classify() separates them, and an auto-responder tells you
 *                nothing about whether the person read it.
 *   bounced      the address is dead. A second send guarantees a second bounce
 *                and spends sender reputation to learn what we already know.
 *   suppressed   they opted out between the send and now. Compliance, not
 *                preference, and the one exclusion that is not a judgement call.
 *   not sent     a message that failed or is still queued was never a first
 *                touch, so there is nothing to follow up ON.
 *
 * Computed fresh every time this is asked, never cached: it is asked once when
 * the follow-up is drafted and AGAIN immediately before the drafts are built,
 * because a rep may sit on the review screen while somebody replies.
 */
async function followUpCandidates(who, batchId, deps = {}) {
  const st = deps.store || store;
  const batch = await st.getBatch(who.id, batchId);
  if (!batch) throw httpError(404, "Email batch not found.");
  if (batch.parentBatchId)
    throw httpError(409, "This batch is already a follow-up. Follow up on the original instead.", "already_follow_up");
  if (batch.status !== "completed" || batch.mode !== "send")
    throw httpError(409, "Follow-up is available after the original batch has finished sending.", "batch_not_completed");

  const messages = await st.listMessages(who.id, batchId);
  const sent = messages.filter((m) => ["sent", "submitted"].includes(m.state));
  const notSent = messages.length - sent.length;

  const replied = [], bounced = [], unthreadable = [], pending = [];
  for (const m of sent) {
    if (m.bounceKind === "hard") { bounced.push(m); continue; }
    // A reply is an INBOUND row on the conversation this message started.
    // Keyed on conversationId rather than on the advisor, so a reply to a
    // different campaign does not silence this one.
    let answered = false;
    if (m.contactId) {
      // An unavailable activity table is not evidence that nobody replied.
      // Fail closed so the rep can retry once reply history is readable.
      const rows = await st.listActivity(String(m.contactId), 200);
      /* Matched on the CONVERSATION this message started, falling back to the
       * batch it belongs to. Either is specific enough that a reply to a
       * different campaign cannot silence this one -- which matching on the
       * advisor alone would do. */
      answered = rows.some((a) =>
        String(a.direction) === "inbound"
        && String(a.classification) === "reply"          // not auto_reply, not bounce
        && ((m.graphConversationId && String(a.conversationId || "") === m.graphConversationId)
            || String(a.batchId || "") === batchId));
    }
    if (answered) replied.push(m);
    else if (!m.graphMessageId) unthreadable.push(m);
    else pending.push(m);
  }

  // Opt-outs since the send. Checked by address AND contact id, as everywhere.
  const blocked = pending.length
    ? await suppress.blockedAmong(pending.map((m) => ({ email: m.recipientEmail, contactId: m.contactId })))
    : new Set();
  const suppressed = pending.filter((m) => blocked.has(m.recipientEmail));
  const remaining = pending.filter((m) => !blocked.has(m.recipientEmail));

  const brief = (m) => ({ messageId: m.id, crd: m.contactId || "",
    name: m.recipientName || "", email: m.recipientEmail || "",
    graphMessageId: m.graphMessageId || "", subject: m.subject || "",
    bodyText: m.bodyText || "", sentUtc: m.sentUtc || "", state: m.state || "",
    teammateCc: m.teammateCc || [], teammateCcCrds: m.teammateCcCrds || [],
    materialStrategies: m.materialStrategies || [],
    attachments: (m.attachments || []).map((d) => ({ id: d.id, name: d.name || "Document", version: d.version, sha256: d.sha256,
      strategy: d.strategy || "" })) });

  return {
    batchId, batchName: batch.name || "", followUpDays: batch.followUpDays || 0,
    templateName: batch.templateName || "", sourceListName: batch.sourceListName || "",
    sourceRecipientName: batch.sourceRecipientName || "",
    originalMessages: messages.map(brief),
    followUpBatchId: batch.followUpBatchId || "",
    followUpSentUtc: batch.followUpSentUtc || "",
    counts: { sent: sent.length, replied: replied.length, bounced: bounced.length,
              suppressed: suppressed.length, unthreadable: unthreadable.length,
              notSent, remaining: remaining.length },
    replied: replied.map(brief), bounced: bounced.map(brief),
    suppressed: suppressed.map(brief), unthreadable: unthreadable.map(brief),
    remaining: remaining.map(brief),
  };
}

/* Build the follow-up as a REAL BATCH, derived from the parent.
 *
 * Not a bespoke bulk-send path. A batch inherits everything already built and
 * tested around one: the per-recipient preview on the review step, the
 * suppression checks, the firm-domain pacing that stops 22 messages hitting one
 * gateway in a row, teammate copies, the compliance blind copy, activity
 * logging and retry idempotency. A second send path would re-implement all of
 * that slightly differently, and the differences are where the bugs live.
 *
 * THE FOOTER IS THE CAMPAIGN FOOTER. A follow-up is outreach we initiated, not
 * an answer to something they sent, so it carries its own per-recipient
 * unsubscribe link exactly as the original did.
 *
 * ATTACHMENTS DEFAULT OFF. Re-sending the same PDF to people who already have
 * it is how a thread ends up in a spam folder, and it re-triggers the forced
 * compliance blind copy on every message. On when the document IS the point.
 */
const FOLLOW_UP_DEFAULT_TEXT = "Just following up on the note below in case it "
  + "reached you at a busy moment.";

async function createFollowUp(who, input, deps = {}, continuation) {
  const st = deps.store || store;
  const registry = deps.recipientRegistry || recipientRegistry;
  const emailAuth = deps.auth || auth;
  const cfg = core.config();
  const parentId = String(input.batchId || "").trim();
  let parent = await st.getBatch(who.id, parentId);
  if (!parent) throw httpError(404, "Email batch not found.");
  // One follow-up per campaign. Without this, running it twice puts a THIRD
  // touch on people who have now had two and answered neither.
  if (parent.followUpSentUtc && !continuation) {
    const claimedAt = Date.parse(String(parent.followUpSentUtc || ""));
    const stale = Number.isFinite(claimedAt) && Date.now() - claimedAt > 15 * 60 * 1000;
    const claimedChild = parent.followUpBatchId
      ? await st.getBatch(who.id, parent.followUpBatchId) : null;
    const discarded = claimedChild && claimedChild.status === "canceled"
      && safeUnapprovedDraft(claimedChild, await st.listMessages(who.id, claimedChild.id));
    if (discarded || (stale && parent.followUpBatchId
        && (!claimedChild || claimedChild.status === "building"))) {
      // Recovery for a Function host stopping between the parent claim and the
      // final child transition. Only a stale, never-sendable `building` child
      // is retired; an editing/sent child is evidence of a real follow-up.
      if (claimedChild && !discarded) await st.patchBatch(who.id, claimedChild.id, {
        status: "canceled", canceledUtc: new Date().toISOString(),
        warningMessage: "Incomplete follow-up preparation was retired." }, claimedChild.etag);
      parent = await st.patchBatch(who.id, parentId,
        { followUpSentUtc: "", followUpBatchId: "" }, parent.etag);
    } else {
      throw httpError(409, "A follow-up has already been created for this batch.", "follow_up_exists");
    }
  }

  const connection = await emailAuth.status(who.id);
  if (!connection.connected || !connection.profile)
    throw httpError(409, "Connect your Microsoft 365 mailbox first.", "graph_not_connected");
  const profile = connection.profile;

  // Never silently drop an original colleague when an admin changes the allowlist.
  const originalColleagues = [parent.ccColleague,
    parent.copyInternal ? parent.copyInternalTo : ""].filter(Boolean);
  if (originalColleagues.some((email) => !(cfg.internalRecipients || []).some((r) =>
      String(r.address).toLowerCase() === String(email).toLowerCase())))
    throw httpError(409, "An original copied colleague is no longer approved for copying. Ask an administrator to review the colleague configuration.", "original_copy_unavailable");

  // Recomputed HERE, not taken from the client. The rep may have been looking
  // at the review screen for an hour while somebody replied.
  const fresh = await followUpCandidates(who, parentId, deps);
  if (!fresh.remaining.length)
    throw httpError(409, "Everybody has replied, bounced or opted out \u2014 there is nobody to follow up.", "nobody_to_follow_up");

  if (fresh.remaining.some((row) => row.crd)) await registry.load({ force: true });
  if (input.messageIds != null && (!Array.isArray(input.messageIds)
      || input.messageIds.some((id) => typeof id !== "string")))
    throw httpError(400, "Selected recipients must be a list of message identifiers.");
  if (input.personalized != null && (typeof input.personalized !== "object" || Array.isArray(input.personalized)))
    throw httpError(400, "Personalized follow-ups must be keyed by message identifier.");
  const selectedIds = input.messageIds == null ? null : new Set(input.messageIds);
  const selected = fresh.remaining.filter((row) => !selectedIds || selectedIds.has(row.messageId));
  if (!selected.length) throw httpError(409, "No selected recipients remain eligible.", "nobody_to_follow_up");
  const overrides = input.personalized || {};
  const verifiedRemaining = [];
  for (const row of selected) {
    let approved;
    if (!row.crd) {
      // The connected-mailbox self-test is the sole allowed CRD-less recipient
      // in an original batch. Preserve that narrow exception for its follow-up.
      if (String(row.email).toLowerCase() !== String(connection.mailbox).toLowerCase())
        throw httpError(409, "A follow-up recipient without an advisor CRD is not the connected mailbox.",
          "recipient_not_approved");
      const split = core.splitName(profile.displayName || "");
      approved = { email: String(connection.mailbox).toLowerCase(),
        name: profile.displayName || connection.mailbox,
        greetingName: profile.givenName || split.first,
        lastName: profile.surname || split.last, firm: "", tier: "self_test",
        source: "connected_mailbox", registryHash: "", routingHash: "",
        matchScore: null, matchGap: null };
    } else approved = await registry.verify(row.crd, row.email);
    const requestedCopies = (row.teammateCc || []).map((email, i) => ({
      email, crd: (row.teammateCcCrds || [])[i] || "",
    }));
    const copies = requestedCopies.length ? await registry.verifyTeammates(row.crd, requestedCopies,{copyMode:"default"}) : [];
    if (copies.length !== requestedCopies.length)
      throw httpError(409, "An original copied teammate is no longer eligible. Review the copied recipients.", "original_copy_unavailable");
    if (copies.length && (await suppress.blockedAmong(copies.map((m) => ({ email: m.email, contactId: m.crd })))).size)
      throw httpError(409, "An original copied teammate is now suppressed. Review the copied recipients before preparing this follow-up.", "copied_recipient_suppressed");
    verifiedRemaining.push({ row, approved, copies });
  }
  const note = String(input.text == null ? FOLLOW_UP_DEFAULT_TEXT : input.text).slice(0, cfg.maxBodyChars);
  if (!note.trim()) throw httpError(400, "The follow-up needs something to say.");
  for (const row of selected) {
    if (Object.prototype.hasOwnProperty.call(overrides, row.messageId)
        && !String(overrides[row.messageId] || "").trim())
      throw httpError(400, "A personalized follow-up is empty.");
    replySubject(row.subject);
  }
  const withAttachments = input.includeAttachments === true;
  if (input.attachmentIds != null && (!Array.isArray(input.attachmentIds)
      || input.attachmentIds.length > 20 || input.attachmentIds.some((id) => typeof id !== "string")))
    throw httpError(400, "Select up to 20 approved attachments.");
  if (input.materialFamilyIds != null && (!Array.isArray(input.materialFamilyIds)
      || input.materialFamilyIds.length > 20 || input.materialFamilyIds.some((id) => typeof id !== "string")))
    throw httpError(400, "Select up to 20 approved material series.");
  const requestedDocuments = withAttachments ? selected.flatMap((r) => r.attachments || []) : [];
  const requestedIds = [...new Set(requestedDocuments.map((d) => d.id))];
  const originalDocuments = requestedIds.length ? await st.getDocuments(requestedIds) : [];
  if (requestedDocuments.some((old) => !originalDocuments.some((doc) => doc.id === old.id
      && doc.version === old.version && doc.sha256 === old.sha256)))
    throw httpError(409, "An original document changed or is unavailable. Continue without reattaching it, or start a new batch.", "attachment_unavailable");
  const addedDocumentIds = [...new Set(input.attachmentIds || [])];
  const familyIds = [...new Set((input.materialFamilyIds || []).map((id) => String(id).trim()).filter(Boolean))];
  const catalogDocuments = addedDocumentIds.length || familyIds.length ? await st.listDocuments() : [];
  const exactDocuments = addedDocumentIds.map((id) => catalogDocuments.find((doc) => doc.id === id));
  if (exactDocuments.some((doc) => !doc || doc.familyId))
    throw httpError(409, "An added attachment is unavailable or belongs to a material series. Select its series instead.", "attachment_unavailable");
  const unavailableDocuments = [...originalDocuments, ...exactDocuments]
    .filter((doc) => !materials.sendableDocument(doc));
  if (unavailableDocuments.length) throw httpError(409,
    `${unavailableDocuments[0].name || "An attachment"} is not current approved material.`, "attachment_unavailable");
  const routedDocuments = new Map();
  if(familyIds.length || originalDocuments.length || exactDocuments.length){
    const policy = await st.materialRoutes();
    for(const {row,approved} of verifiedRemaining){
      row.routing={limit:materials.platformLimit(approved.email,approved.firm,policy)};
      const retained=originalDocuments.filter(d=>(row.attachments||[]).some(a=>a.id===d.id));
      materials.checkStrategy(row.routing.limit,[...retained,...exactDocuments]);
    }
    if(familyIds.length){
      const followRows=verifiedRemaining.map(({row,approved})=>({contactId:row.crd,email:approved.email,firm:approved.firm}));
      const choices=await ubs.routes(followRows,familyIds,catalogDocuments,policy,"auto",deps);
      for (const { row, approved } of verifiedRemaining) {
        if(choices.has(approved.email))row.materialStrategies=choices.get(approved.email).strategies;
        const strategies = row.materialStrategies && row.materialStrategies.length
          ? row.materialStrategies : (row.attachments || []).map((doc) => doc.strategy)
            .filter((value) => value === "acv" || value === "lcv");
        const routed = materials.resolveFamilies(catalogDocuments, familyIds, approved.email, policy,
          { strategies });
        materials.checkStrategy(row.routing.limit,routed.documents);
        routedDocuments.set(row.messageId, routed.documents);
      }
    }
  }
  if (input.expectedMaterialSignatures) {
    const expected = input.expectedMaterialSignatures;
    if (!expected || typeof expected !== "object" || Array.isArray(expected))
      throw httpError(400, "Material review is invalid. Review materials again.");
    for (const { row, approved } of verifiedRemaining) {
      if (expected[approved.email] !== materialSignature(routedDocuments.get(row.messageId) || []))
        throw httpError(409, "Material routing changed since your review. Review the periods again before preparing a follow-up.",
          "material_review_changed");
    }
  }
  const documents = [...new Map([...originalDocuments, ...exactDocuments,
    ...[...routedDocuments.values()].flat()].map((doc) => [doc.id, doc])).values()];

  const waiting=heldRows(input,selected,fresh);
  const batchId = continuation?.id || st.id();
  const claimedUtc = new Date().toISOString();
  let claimedParent;
  try {
    // Claim the parent BEFORE exposing a sendable child.  The ETag makes two
    // tabs racing to prepare a follow-up choose one winner instead of creating
    // two campaigns.  Unlike the previous best-effort write, failure is never
    // swallowed: duplicate follow-ups are a recipient-safety issue.
    if(!continuation) claimedParent = await st.patchBatch(who.id, parentId,
      { followUpSentUtc: claimedUtc, followUpBatchId: batchId }, parent.etag);
  } catch (err) {
    if ([409, 412].includes(Number(err && err.statusCode)))
      throw httpError(409, "A follow-up was already prepared in another tab. Open Email activity to review it.", "follow_up_exists");
    throw err;
  }

  try {
  await st.createBatch(who, { id: batchId, status: "building", heldCount:waiting.length, campaignId:continuation?.parent.id,
    name: `Follow-up \u2014 ${parent.name || "campaign"}`,
    templateId: parent.templateId, templateName: parent.templateName,
    sourceListId: parent.sourceListId || "", sourceListName: parent.sourceListName || "",
    sourceRecipientName: verifiedRemaining.length === 1 ? verifiedRemaining[0].approved.name : "",
    commonSubject: "", commonBodyText: note, commonRevision: 1,
    attachmentIds: documents.map((d) => d.id),
    attachmentSummary: documents.map((d) => ({ id: d.id, name: d.name, bytes: d.bytes })),
    recipientCount: verifiedRemaining.length, externalCount: verifiedRemaining.length,
    parentBatchId: parentId,
    followUpCopiesVersion: 1,
    graphMailboxId: profile.id, graphMailbox: connection.mailbox,
    ccTeammates: parent.ccTeammates ? "1" : "", ccColleague: parent.ccColleague || "",
    copySelf: String(parent.copySelf || ""), copyInternal: String(parent.copyInternal || ""),
    copyInternalTo: String(parent.copyInternalTo || ""),
    senderMail: String(profile.mail || profile.userPrincipalName || ""),
    recipientRegistryHash: (verifiedRemaining[0] && verifiedRemaining[0].approved.registryHash) || "" });

  for (let i = 0; i < verifiedRemaining.length; i++) {
    const { row: r, approved, copies } = verifiedRemaining[i];
    // "RE:" and the threading both come from Graph's createReply in the worker.
    // The subject here is what the REVIEW SCREEN shows, so it has to read the
    // way the advisor will see it.
    const subject = replySubject(r.subject);
    const personalized = Object.prototype.hasOwnProperty.call(overrides, r.messageId);
    const bodyText = personalized ? String(overrides[r.messageId]).slice(0, cfg.maxBodyChars) : note;
    await st.createMessage(who.id, batchId, { id: st.id(), ordinal: i,
      contactId: r.crd, recipientName: approved.name, recipientEmail: approved.email,
      companyName: approved.firm, routing:r.routing,
      greetingName: approved.greetingName,
      recipientLastName: approved.lastName,
      recipientRegistryHash: approved.registryHash,
      recipientRoutingHash: approved.routingHash,
      teammateCcJson: JSON.stringify(copies.map((m) => m.email)),
      teammateCcCrdsJson: JSON.stringify(copies.map((m) => m.crd)),
      recipientTier: approved.tier,
      recipientSource: approved.source,
      recipientMatchScore: approved.matchScore,
      recipientMatchGap: approved.matchGap,
      recipientPolicyVersion: recipientRegistry.policy().version,
      materialStrategies: r.materialStrategies || [],
      teammatesAvailableJson: JSON.stringify(r.crd
        ? (await registry.allowedTeammates(r.crd))
          .map((mate) => ({ crd: mate.crd, name: mate.name, email: mate.email })) : []),
      // The sent message this replies to. The worker needs the Graph id, not
      // the conversation id, because it replies to a MESSAGE.
      followUpOfGraphId: r.graphMessageId,
      originalAttachmentCount: (r.attachments || []).length,
      subject, bodyText, bodyOverridden: personalized,
      bodyHtml: core.plainTextToSafeHtml(bodyText, []),
      inlineImages: [],
      // Threaded follow-ups add only the rep's note. Outlook retains the
      // original message, including its signature and footer, in the quote.
      signatureHtml: "",
      baseRevision: 1, attachments: [...new Map([
        ...originalDocuments.filter((doc) => (r.attachments || []).some((old) => old.id === doc.id)),
        ...exactDocuments, ...(routedDocuments.get(r.messageId) || []),
      ].map((doc) => [doc.id, doc])).values()],
      validation: { errors: r.graphMessageId ? [] : [{ code: "no_original",
        message: "The original message is no longer in the mailbox, so this cannot be threaded." }],
        warnings: [] } });
  }

  await campaign.hold(who.id,batchId,input,waiting);
  await st.patchBatch(who.id, batchId, { status: "editing" });
  } catch (err) {
    // A partially-built child must never be approvable. Release only the claim
    // made by this request (using its ETag), so a later retry can start cleanly.
    await st.patchBatch(who.id, batchId, { status: "canceled", canceledUtc: new Date().toISOString(),
      warningMessage: "Follow-up preparation did not complete." }).catch(() => {});
    if(!continuation) await st.patchBatch(who.id, parentId, { followUpSentUtc: "", followUpBatchId: "" },
      claimedParent && claimedParent.etag).catch(() => {});
    throw err;
  }
  await st.audit(who.id, batchId, "follow_up_created",
    { parentBatchId: parentId, recipients: verifiedRemaining.length,
      replied: fresh.counts.replied, bounced: fresh.counts.bounced,
      suppressed: fresh.counts.suppressed, attachments: documents.length,
      recipientIdentity: recipientEvidenceSummary(verifiedRemaining.map(({ approved }) => approved)) });
  return getBatchDetail(who, batchId, { store: st });
}

async function checkRecipients(who, input) {
  const rows = (Array.isArray(input.recipients) ? input.recipients : []).map(recipientSnapshot);
  if (!rows.length || rows.length >= core.ABSOLUTE_BATCH_STOP)
    throw httpError(400, "Choose a nonempty recipient list below the campaign limit.");
  const connection = await auth.status(who.id);
  if (!connection.connected || !connection.profile)
    throw httpError(409, "Connect your Microsoft 365 mailbox first.", "graph_not_connected");
  await recipientRegistry.load();
  const blocked=await suppress.blockedAmong(rows);
  const corrections=suppress.effectiveCode?await require("./act-directory").corrections():new Map();
  const decisions = await mapMessagesBounded(rows, async (raw) => {
    if(suppress.MAP_BLOCK && blocked.get(raw.email)===suppress.MAP_BLOCK)
      return {crd:raw.contactId,email:raw.email,name:raw.name,reasonCode:"do_not_email",
        reason:suppress.MAP_BLOCK,nextStep:"Automatically excluded from this batch."};
    try {
      const code = suppress.effectiveCode ? suppress.effectiveCode(raw,corrections.get(raw.contactId)) : suppress.floorCodeFor(raw);
      if(blocked.get(raw.email)==="asked to unsubscribe")
        return {crd:raw.contactId,email:raw.email,name:raw.name,reasonCode:"do_not_email",reason:"This address has a separate email restriction."};
      if (code) return {crd:raw.contactId,email:raw.email,name:raw.name,reasonCode:"act_mail_code",canRecheck:code==="N",
        reason:({U:"Unsubscribed in ACT!",NC:"Do not email in ACT!",N:"Unreachable address in ACT!",
          BB:"Previously bounced in ACT!"})[code] || "Email blocked in ACT!",
        nextStep:"Leave this person out of the batch. Verify the mail code in ACT!."};
      const resolved=await canonicalRecipient(raw, connection, false);
      if (input.requireSameAddress && resolved.email.toLowerCase()!==raw.email)
        return {crd:raw.contactId,email:raw.email,name:raw.name,reasonCode:"email_changed",
          reason:"The verified email has changed.",suggestedEmail:resolved.email,nextStep:"Review the new address before including this person."};
      return null;
    }
    catch (error) {
      // Infrastructure and unknown failures are not permission to skip people.
      if(error.code==="recipient_identity_changed")return {crd:raw.contactId,email:raw.email,name:raw.name,
        reason:"The new email needs an identity or mail permission check.",reasonCode:"act_change",canRecheck:true};
      if (error.code !== "recipient_not_approved") throw error;
      const reasons = {
        contact_presentation_not_approved: ["A usable greeting or surname is missing.", "Check the person's salutation and name in ACT! or the firm roster; ask the Map team to review the presentation."],
        roster_current_firm_conflict: ["The roster firm conflicts with current SEC registration.", "Check whether the advisor moved firms and ask the Map team to verify the current roster. Changing an ACT! label will not resolve this."],
        duplicate_email: ["This email is linked to more than one advisor.", "Verify each person's own primary email in ACT!; a shared or assistant address needs review."],
        approved_email_not_unique: ["This email is linked to more than one advisor.", "Verify each person's own primary email in ACT!; a shared or assistant address needs review."],
        missing_or_invalid_email: ["No valid email is available for this advisor.", "Check the person's primary email in ACT! or the firm roster. Correct ACT! data is picked up by the next published refresh."],
        contact_identity_not_approved: ["The contact has not passed identity matching.", "Verify the ACT! CRD, full name and current firm against this person. Send the Map team the contact and code for review."],
        act_identity_not_approved: ["No approved ACT! primary email matches this advisor.", "Verify the ACT! CRD, full name and current firm. Client or prospect status alone does not establish an advisor identity."],
        act_email_does_not_match_approved_identity: ["The ACT! email differs from the approved identity's email.", "Verify the exact person's primary email and CRD in ACT!, then ask the Map team to review the link."],
        high_match_evidence_missing: ["The contact match is missing required evidence.", "Ask the Map team to review the source record; changing an ACT! relationship label will not supply this evidence."],
        roster_firm_evidence_missing: ["The roster does not establish the advisor's firm.", "Ask the Map team to verify the roster profile and current firm."],
        not_in_approved_registry: ["No approved email route is available.", "Send the Map team the ACT! contact, CRD and email. Some analysts or other contacts may not be registered advisors; they need a separate review."],
      };
      const [reason, nextStep] = reasons[error.detail] || [
        "This contact has not passed the approved-recipient checks.",
        "Send the Map team this contact and review code. Do not change ACT! data without checking the underlying record.",
      ];
      return { crd: raw.contactId, name: raw.name, email: raw.email,
        reasonCode: error.detail || "recipient_not_approved", reason, nextStep,
        canRecheck:["act_identity_not_approved","act_email_does_not_match_approved_identity"].includes(error.detail) };
    }
  }, 4);
  const excluded = decisions.filter(Boolean);
  // Only recheck server-classified exclusions. Never trust a browser-supplied ACT! id or reason.
  if(input.recheckAct===true && rows.length<=8 && excluded.some(x=>x.canRecheck)){
    const results=new Map();
    await mapMessagesBounded(excluded.filter(x=>x.canRecheck),async item=>{
      try{results.set(item.crd,await require("./act-email-recheck").recheck(who,item.crd,item.reasonCode));}
      catch{results.set(item.crd,{reason:"ACT! could not be reached or verified.",nextStep:"Try Recheck ACT! again later."});}
    },2);
    const next=await checkRecipients(who,{...input,recheckAct:false,requireSameAddress:true});
    for(const item of next.excluded){
      const outcome=results.get(item.crd);
      if(item.canRecheck && outcome?.reason)Object.assign(item,outcome);
    }
    return next;
  }
  return { checkedCount: rows.length, eligibleCount: rows.length - excluded.length, excluded };
}

function materialSignature(documents) {
  return materials.hash((documents || []).map((doc) => ({
    id: doc.id, version: doc.version, sha256: doc.sha256,
  })).sort((a, b) => a.id.localeCompare(b.id)));
}

// Read-only routing review. An unavailable client-group variant is held, not
// silently replaced with a generic PDF. The same resolver is used at creation.
function selectionMode(input,tpl) {
  const mode=input.materialMode??tpl?.ubsMode??"auto";
  if(mode!=="auto"&&!ubs.choice(mode))throw httpError(400,"Choose a valid material selection.");
  return mode;
}
function routingFor(r,choices,policy) {
  const decision=choices.get(r.email);
  return {limit:materials.platformLimit(r.email,r.firm,policy),defaultChoice:decision?.defaultChoice,defaultReason:decision?.defaultReason};
}
async function previewMaterials(who, input, deps = {}) {
  const st = deps.store || store;
  const recipients = (Array.isArray(input.recipients) ? input.recipients : []).map(recipientSnapshot);
  if (!recipients.length || recipients.length >= core.ABSOLUTE_BATCH_STOP)
    throw httpError(400, "Choose a nonempty recipient list below the campaign limit.");
  const familyIds = [...new Set((Array.isArray(input.materialFamilyIds) ? input.materialFamilyIds : [])
    .map((id) => String(id || "").trim()).filter(Boolean))];
  if (familyIds.length > 20) throw httpError(400, "Select up to 20 material series.");
  const all = familyIds.length ? await st.listDocuments() : [];
  const policy = await st.materialRoutes();
  const tpl=input.templateId && familyIds.some(f=>materials.quarterly(f,all)||materials.paired(f)) ? await st.getTemplate(input.templateId):null;
  const choices=await ubs.routes(recipients,familyIds,all,policy,selectionMode(input,tpl),deps);
  const rows = recipients.map((recipient) => {
    const documents = [], unavailable = [];
    let channel = "";
    for (const familyId of familyIds) {
      try {
        const resolved = materials.resolveFamilies(all, [familyId], recipient.email, policy,
          { strategies: recipient.materialStrategies });
        materials.checkMerrill({routing:routingFor(recipient,choices,policy),recipientEmail:recipient.email,companyName:recipient.firm,teammateCc:recipient.teammateCc},resolved.documents,policy);
        channel = resolved.channel;
        documents.push(...resolved.documents);
      } catch (error) {
        if (error.code !== "material_variant_unavailable") throw error;
        unavailable.push({ familyId, reason: error.message });
      }
    }
    return { contactId: recipient.contactId, name: recipient.name, email: recipient.email,
      ...(choices.has(recipient.email)?{commentary:choices.get(recipient.email)}:{}),
      // No successful variant (or a standalone attachment) still has a destination platform.
      channel: channel || materials.resolveChannel(recipient.email, policy),
      documents: documents.map((doc) => ({ id: doc.id, name: doc.name, asOfDate: doc.asOfDate || "",
        familyId: doc.familyId, periodKey: doc.periodKey || doc.asOfDate || "",
        strategy: doc.strategy || "general", freshness: materials.freshnessOf(doc) })),
      signature: materialSignature(documents), unavailable, older: false };
  });
  // The selected audience may all route to the same older edition.
  // Keep the original batch-relative comparison for existing follow-up flows.
  const availability = materials.materialAvailability(all.filter(doc => familyIds.includes(doc.familyId) || familyIds.includes(materials.seriesDocument(doc).familyId)));
  const olderIds = new Set(Object.values(availability).flatMap(routes =>
    Object.values(routes).flatMap(route => route.documents.filter(d => d.older).map(d => d.id))));
  for (const row of rows) row.behindCurrent = row.documents.some(d => olderIds.has(d.id) || d.freshness === "stale");
  const newest = new Map();
  for (const row of rows) for (const doc of row.documents) {
    if (!doc.periodKey) continue;
    if (!newest.has(doc.familyId) || doc.periodKey > newest.get(doc.familyId))
      newest.set(doc.familyId, doc.periodKey);
  }
  for (const row of rows) row.older = row.documents.some((doc) =>
    doc.periodKey && newest.has(doc.familyId) && doc.periodKey < newest.get(doc.familyId));
  const groups = new Map();
  for (const row of rows) for (const doc of row.documents) {
    const key = [doc.familyId, row.channel, doc.periodKey || "Unspecified"].join("|");
    const group = groups.get(key) || { familyId: doc.familyId, channel: row.channel,
      periodKey: doc.periodKey || "Unspecified", count: 0, freshness: doc.freshness };
    group.count++;
    groups.set(key, group);
  }
  return { rows, groups: [...groups.values()].sort((a, b) =>
    a.familyId.localeCompare(b.familyId) || a.channel.localeCompare(b.channel)
      || b.periodKey.localeCompare(a.periodKey)),
    newestPeriods: Object.fromEntries(newest),
    olderCount: rows.filter((row) => (row.older || row.behindCurrent) && !row.unavailable.length).length,
    unavailableCount: rows.filter((row) => row.unavailable.length).length };
}

// The ordinary create_batch endpoint cannot opt into an unpublished test.
// Build a fresh input so the browser cannot supply copies, lists or follow-ups.
const ADMIN_TEST = Symbol("template test");
function canTestTemplate(who) {
  return (who.roles || []).some(role => /^(emailadministrator|administrator)$/i.test(role));
}
async function createTemplateTest(who, input) {
  if (!canTestTemplate(who)) throw httpError(403, "EmailAdministrator role is required.");
  const connection = await auth.status(who.id);
  if (!connection.connected || !connection.mailbox)
    throw httpError(409, "Connect your own Microsoft 365 mailbox first.");
  if (String(input.mailbox || "").toLowerCase() !== connection.mailbox.toLowerCase())
    throw httpError(409, "Your mailbox changed. Reopen the template before testing.");
  return createBatch(who, {
    templateId: input.templateId, version: input.version, fieldValues: input.fieldValues,
    recipients: [{ email: connection.mailbox }], attachmentIds: [],
  }, null, ADMIN_TEST);
}

async function createBatch(who, input, continuation, intent) {
  const selfTest = intent === ADMIN_TEST;
  const requestedRecipients = (Array.isArray(input.recipients) ? input.recipients : []).map(recipientSnapshot);
  if (!requestedRecipients.length) throw httpError(400, "Select at least one recipient.");
  if (requestedRecipients.length >= core.ABSOLUTE_BATCH_STOP) throw httpError(400, "15,000 recipients is a campaign-sized use case and is blocked.");
  const connection = await auth.status(who.id);
  if (!connection.connected || !connection.profile) throw httpError(409, "Connect your Microsoft 365 mailbox first.", "graph_not_connected");
  await recipientRegistry.load();
  const recipients = [];
  for (const raw of requestedRecipients) recipients.push(await canonicalRecipient(raw, connection));
  let template = await store.getTemplate(String(input.templateId || ""));
  if (!template) throw httpError(400, "Choose an approved email template.");
  // Hiding it from the picker is presentation; this is the rule. A stale
  // catalog in an open tab, or a request built by hand, must not be able to
  // send wording nobody has cleared.
  if (selfTest) {
    if (recipients.length !== 1 || recipients[0].recipientKind !== "self_test")
      throw httpError(403, "A template test can only go to your connected mailbox.");
    if (Number(input.version) !== Number(template.version || 1))
      throw httpError(409, "The saved template changed. Reopen it before testing.");
    input.name = "Test — " + template.name;
  }
  if (template.published === false && !selfTest)
    throw httpError(403, `"${template.name}" is not yet approved for sending. `
      + "An email administrator has to publish it first.", "template_not_published");
  if (continuation && template.version !== continuation.parent.templateVersion)
    throw httpError(409,"The template changed. Review the new approved wording first.");
  template = fields.resolve(template,input,core);
  // A template requires a SERIES, not a client-group PDF. The resolver chooses
  // UBS/MSWM/ML/RJ/generic independently for each recipient. Older templates
  // still carry a PDF id; templateRequirements translates it to its family at
  // runtime, while preserving exact requirements for standalone documents.
  const catalogDocuments = await store.listDocuments();
  const selected = materials.templateRequirements({
    requiredDocumentIds: (input.attachmentIds || []).map(String),
  }, catalogDocuments);
  if (selected.missingDocumentIds.length) throw httpError(400,
    `Approved attachments are unavailable: ${selected.missingDocumentIds.join(", ")}.`);
  const requested = selected.documentIds;
  const documents = catalogDocuments.filter((doc) => requested.includes(doc.id));
  const materialFamilyIds = [...new Set([
    ...selected.familyIds,
    ...(Array.isArray(input.materialFamilyIds) ? input.materialFamilyIds : [])
      .map((x) => String(x || "").trim()).filter(Boolean),
  ])];
  const allDocuments = materialFamilyIds.length ? catalogDocuments : documents;
  const routePolicy = materialFamilyIds.length || documents.length ? await store.materialRoutes() : { rules: [] };
  const noncurrentDocs = documents.filter((doc) => !materials.sendableDocument(doc));
  if (noncurrentDocs.length) throw httpError(409,
    `${noncurrentDocs[0].name || "An attachment"} is not current approved material.`, "attachment_unavailable");
  // Anyone who has opted out is removed HERE, before the batch exists, rather
  // than being filtered at send time. A rep who sees 60 recipients and gets 57
  // sent has no idea who the other three were; a rep told up front that three
  // were dropped for opting out has an accurate picture of what they are about
  // to send, which is the whole premise of the review step.
  // Checked by address AND by CRM contact id -- see email-suppress.js for why the
  // second one is not redundant.
  const blocked = await suppress.blockedAmong(recipients);
  const dropped = recipients.filter((r) => blocked.has(r.email));
  const notBlocked = recipients.filter((r) => !blocked.has(r.email));
  /* Resolved BEFORE the batch is created, not after.
   *
   * Everything the batch records -- recipientCount, externalCount, the daily
   * external allowance -- is computed from this list, so somebody removed here
   * has to be gone before any of that is counted. Doing it afterwards would
   * have the batch claim more recipients than it has messages.
   */
  const routedMaterials = new Map();
  const commentary=await ubs.routes(notBlocked,materialFamilyIds,allDocuments,routePolicy,selectionMode(input,template));
  for (const recipient of notBlocked) {
    recipient.routing=routingFor(recipient,commentary,routePolicy);
    materials.checkStrategy(recipient.routing.limit,documents);
    if (!materialFamilyIds.length) { routedMaterials.set(recipient.email, { channel: "", documents: [] }); continue; }
    routedMaterials.set(recipient.email,
      materials.resolveFamilies(allDocuments, materialFamilyIds, recipient.email, routePolicy,
        { strategies: recipient.materialStrategies }));
    materials.checkStrategy(recipient.routing.limit,routedMaterials.get(recipient.email).documents);
  }
  if (input.expectedMaterialSignatures) {
    const expected = input.expectedMaterialSignatures;
    if (!expected || typeof expected !== "object" || Array.isArray(expected))
      throw httpError(400, "Material review is invalid. Review materials again.");
    for (const recipient of notBlocked) {
      const actual = materialSignature((routedMaterials.get(recipient.email) || {}).documents || []);
      if (expected[recipient.email] !== actual)
        throw httpError(409, "Material routing changed since your review. Review the periods again before generating emails.",
          "material_review_changed");
    }
  }
  const {teamCc,ids:copyIds,kept,removed:copiedInstead} =
    await rememberedCopies(who,notBlocked,[...(input.held || []),
      ...(Array.isArray(input.excludeCopies)?input.excludeCopies:[]).map(crd=>({crd}))],selfTest || !!continuation || !!input.remainingFrom,
      (r,mate)=>materials.checkMerrill({routing:r.routing,recipientEmail:r.email,teammateCc:[mate.email]},
        [...documents,...(routedMaterials.get(r.email)?.documents||[])],routePolicy));
  if (!kept.length) throw httpError(400, dropped.length
    ? "Every recipient selected has asked not to receive email from us."
    : "Select at least one recipient.");

  const cfg = core.config(), batchId = continuation?.id || store.id();
  if(continuation && recipients.some((r,i)=>r.email.toLowerCase()!==requestedRecipients[i].email))
    throw httpError(409,"A waiting recipient changed address. Refresh notifications.");
  const waiting = heldRows(input,requestedRecipients);
  let scope,prior;
  if(input.remainingFrom) {
    if(selfTest || continuation) throw httpError(409,"Open the original batch in History.");
    scope=await remaining.inspect(who,await store.getBatch(who.id,input.remainingFrom),remainingDeps());
    prior=remaining.check(scope,[...kept,...waiting],connection.profile.id);
    input.sourceListId="";
    input.sourceListName="Remaining · "+(scope.parent.sourceListName||scope.parent.name);
  }
  const warning = core.guardrail(kept.length, "drafts", cfg);
  // Batch-level signature is the preview copy and carries no preference link --
  // a link is only meaningful bound to one address, and each message gets its
  // own below.
  // Refreshed rather than taken from the connection row: that row's profile was
  // captured when the mailbox was first connected and may predate fields the
  // signature now uses. Falls back to the stored copy if Microsoft is unhappy.
  const profile = (await auth.refreshProfile(who.id)) || connection.profile;
  // Read ONCE, here, so every message in the batch is copied the same way even
  // if the rep edits the setting while the batch is being built.
  const prefs = await appStore.getSettings(who).catch(() => ({}));
  const signature = await require("./email-signature").bundle(who, profile, { prefs, cfg });
  const signatureHtml = signature.signatureHtml;
  const unionDocuments = new Map(documents.map((doc) => [doc.id, doc]));
  for (const routed of routedMaterials.values()) for (const doc of routed.documents)
    unionDocuments.set(doc.id, doc);
  const batchDocuments = [...unionDocuments.values()];
  const batchAttachmentIds = batchDocuments.map((doc) => doc.id);
  const batch = await store.createBatch(who, { id: batchId,
    remainingFrom:scope?.parent.id, status:waiting.length || continuation || scope ? "building":"editing",
    heldCount:waiting.length, campaignId:continuation?.parent.id, visitDate:template.visitDate,
    // Display provenance only, never an authorization input. Stored once so
    // deleting or renaming the active list cannot rewrite campaign history.
    sourceListId: String(input.sourceListId || "").slice(0, 80),
    sourceListSize: Number.isInteger(input.sourceListSize) && input.sourceListSize >= kept.length
      && input.sourceListSize <= 1000 ? input.sourceListSize : 0,
    sourceListName: String(input.sourceListName || "").slice(0, 160),
    sourceRecipientName: kept.length === 1 ? (kept[0].name || kept[0].email) : "",
    name: input.name || `${template.name} \u2014 ${new Date().toLocaleDateString("en-US")}`,
    templateId: template.id, templateName: template.name, templateVersion: template.version, commonSubject: template.subject,
    commonBodyText: template.bodyText, commonBodyRichHtml: template.bodyRichHtml || "", attachmentIds: batchAttachmentIds,
    attachmentSummary: batchDocuments.map(({ id, name, size, contentType, version }) => ({ id, name, size, contentType, version })),
    recipientCount: kept.length, externalCount: kept.filter((r) => core.isExternal(r.email, cfg)).length,
    warningLevel: warning.level, warningMessage: warning.message, signatureHtml,
    suppressedCount: dropped.length,
    // Named, with the reason. "3 removed" teaches a rep nothing; "two asked to
    // unsubscribe, one is bouncing" tells them whether to chase it.
    copiedInsteadNote: (copyIds.size ? "Saved Cc preferences applied to "+copyIds.size+" messages. Review copies before approval. " : "") + (copiedInstead.length
      ? `${copiedInstead.length} recipient${copiedInstead.length === 1 ? " is" : "s are"} `
        + `copied on a teammate's message instead of receiving their own: `
        + `${copiedInstead.slice(0, 6).map((r) => r.name || r.email).join("; ")}`
        + `${copiedInstead.length > 6 ? `; and ${copiedInstead.length - 6} more` : ""}.`
      : ""),
    suppressedNote: dropped.length
      ? `${dropped.length} recipient${dropped.length === 1 ? " was" : "s were"} removed: `
        + `${dropped.slice(0, 4).map((r) => `${r.name || r.email} (${blocked.get(r.email)})`).join("; ")}`
        + `${dropped.length > 4 ? `; and ${dropped.length - 4} more` : ""}.`
      : "",
    graphMailboxId: connection.profile.id, graphMailbox: connection.mailbox,
    // Whoever the rep asked to be copied, frozen at this moment. See the
    // comment on these fields in email-store.createBatch().
    /* Per-batch copies, distinct from the standing preferences above.
     *
     * ccColleague is re-checked against the allowlist HERE as well as in
     * extraRecipients: a batch should not be created carrying an address the
     * server would refuse to send to, or a rep would see it on the review
     * screen and then watch it silently vanish. */
    // Retained on the row for batches created before the per-message picker.
    ccTeammates: "",
    ccColleague: cfg.internalRecipients.some((r) => r.address ===
        String(input.ccColleague || "").trim().toLowerCase())
      ? String(input.ccColleague).trim().toLowerCase() : "",
    templateTest: selfTest,
    copySelf: selfTest ? "" : String(prefs.copySelf || ""),
    copyInternal: selfTest ? "" : String(prefs.copyInternal || ""),
    copyInternalTo: selfTest ? "" : String(prefs.copyInternalTo || ""),
    senderMail: String(profile.mail || profile.userPrincipalName || ""),
    followUpDays: Number.isInteger(Number(input.followUpDays)) && Number(input.followUpDays)>=0 && Number(input.followUpDays)<=365
      ? Number(input.followUpDays) : 0,
    recipientRegistryHash: (kept.find((r) => r.registryHash) || {}).registryHash || "" });
  await mapMessagesBounded(kept, async (r, i) => {
    const priorMessage=prior?.get(r.email.toLowerCase());
    const preserve=priorMessage && scope.parent.templateId===template.id &&
      Number(scope.parent.templateVersion)===Number(template.version);
    const subject = core.renderTemplate(template.subject, r, profile),
      body = core.renderTemplate(template.bodyText, r, profile);
    await store.createMessage(who.id, batchId, { id: store.id(), ordinal: i, contactId: r.contactId,
      recipientName: r.name, recipientEmail: r.email, companyName: r.firm,
      greetingName: r.firstName, recipientLastName: r.lastName,
      recipientRegistryHash: r.registryHash, recipientRoutingHash: r.routingHash,
      // Stored per message: each advisor has their own practice, so this is the
      // one copy decision that cannot be a batch-level field.
      recipientTier: r.recipientTier,
      recipientSource: r.recipientSource,
      recipientMatchScore: r.recipientMatchScore,
      recipientMatchGap: r.recipientMatchGap,
      recipientPolicyVersion: r.recipientPolicyVersion,
      routing:r.routing,
      commentaryReason:commentary.get(r.email)?.reason || "",
      materialStrategies: r.materialStrategies || [],
      teammateCcJson: JSON.stringify(teamCc.get(r.contactId || r.email) || []),
      // The whole practice, so the review screen can offer them one at a time.
      // Stored rather than recomputed: contacts.json is a client asset, and a
      // rep three screens into a batch should not need it reloaded to pick a
      // teammate. Suppression is re-checked on every actual copy.
      teammatesAvailableJson: JSON.stringify((r.teammatesFull || []).slice(0, 25)),
      teammateCcCrdsJson: JSON.stringify(copyIds.get(r.contactId) || []),
      subject: subject.rendered, ...core.renderBody(template.bodyText, template.bodyRichHtml, r, profile, template.images || []),
      ...(preserve && priorMessage.subjectOverridden ? {subjectOverridden:true,subject:priorMessage.subject}:{}),
      ...(preserve && priorMessage.bodyOverridden ? {bodyOverridden:true,
        ...core.renderBody(priorMessage.bodyText,priorMessage.bodyRichHtml,null,null,template.images||[])}:{}),
      inlineImages: [...(template.images || []), ...signature.images],
      // Per-recipient: the footer's preference link is signed for THIS address.
      signatureHtml: core.corporateSignature(profile,
        suppress.manageUrl(r.email, r.contactId), cfg, signature.photo, signature.designation),
      baseRevision: 1, attachments: [...new Map([...documents, ...(routedMaterials.get(r.email) || { documents: [] }).documents].map((doc) => [doc.id, doc])).values()], validation: { errors: [
        ...subject.missing.map((f) => ({ code: "missing_merge_value", message: `Missing ${f}.` })),
        ...body.missing.map((f) => ({ code: "missing_merge_value", message: `Missing ${f}.` })),
      ], warnings: [] } });
  });
  await campaign.hold(who.id,batchId,input,waiting);
  if(scope) {
    await remaining.transfer(store,who.id,scope.parent,batchId);
    await releaseCapacity(scope.parent,scope.rows,false).catch(()=>null);
    await store.audit(who.id,scope.parent.id,"remaining_replaced",{batchId,count:kept.length});
  } else if(waiting.length || continuation) await store.patchBatch(who.id,batchId,{status:"editing"});
  await store.audit(who.id, batchId, "batch_created", { recipientCount: kept.length,
    suppressedCount: dropped.length,
    templateId: template.id, attachmentIds: batchAttachmentIds, materialFamilyIds,
    recipientIdentity: recipientEvidenceSummary(kept) });
  return validateBatch(who, batchId);
}

async function updateCommon(who, input) {
  const batch = await store.getBatch(who.id, input.batchId);
  if (!batch) throw httpError(404, "Email batch not found.");
  if (!["editing", "invalid"].includes(batch.status)) throw httpError(409, "This batch can no longer be edited.");
  const originals = await followUpOriginals(who, batch);
  const subjectTemplate = batch.parentBatchId ? ""
    : String(input.subject == null ? batch.commonSubject : input.subject).slice(0, 500);
  const richInput = Object.prototype.hasOwnProperty.call(input, "bodyRichHtml")
    ? input.bodyRichHtml : (input.bodyText == null ? batch.commonBodyRichHtml : "");
  const richBody = richInput ? core.normalizeRichBody(richInput) : null;
  const bodyRichHtml = richBody ? richBody.bodyRichHtml : "";
  const bodyTemplate = richBody ? richBody.bodyText
    : String(input.bodyText == null ? batch.commonBodyText : input.bodyText).slice(0, core.config().maxBodyChars);
  const template = await store.getTemplate(batch.templateId);
  const images = (template && template.images) || [];
  /* The sender's own profile, for {{sender_name}} and {{sender_title}}.
   * Without it a rep editing the common body would re-render every message
   * with those two fields blank -- the batch would have been built correctly
   * and then quietly emptied by an unrelated edit. */
  const sender = (await auth.status(who.id).catch(() => null) || {}).profile || null;

  /* Rep edits pass the SAME lint the approved template had to pass.
   *
   * lintTemplate ran only when an administrator published a template, so the
   * wording that cleared compliance was protected and the moment a rep touched
   * it every one of those rules stopped applying. The costly case is a single
   * brace: {first_name} is not a token, so it renders as literal text and the
   * unresolved-field check never sees it. "Hi {first_name}," goes out.
   */
  const lint = core.lintTemplate({ subject: batch.parentBatchId ? "Inherited thread subject" : subjectTemplate, bodyText: bodyTemplate,
    maxBodyChars: core.config().maxBodyChars });
  const knownIds = new Set(images.map((i) => String(i.id).toLowerCase()));
  for (const m of `${subjectTemplate}
${bodyTemplate}`.matchAll(core.IMAGE_TOKEN)) {
    const id = String(m[1]).toLowerCase();
    if (!knownIds.has(id)) lint.errors.push({ code: "unknown_image",
      message: `No chart on this template is called "${id}". It would be sent as literal text.` });
  }
  if (lint.errors.length) {
    const err = new Error(lint.errors.map((e) => e.message).join(" "));
    err.statusCode = 400; err.code = "common_text_invalid"; err.errors = lint.errors;
    throw err;
  }

  /* What the edit REMOVED.
   *
   * A typo checker cannot see a deletion, and deletion is the likelier mistake:
   * a rep tidying the opening line drops {{first_name}} and every email in the
   * batch now begins "Hi ,". Reported as a warning rather than blocked, because
   * removing a field is sometimes exactly what was intended.
   */
  const tokensIn = (text) => new Set([...String(text || "")
    .matchAll(/\{\{\s*([^}]+)\s*\}\}/g)].map((m) => String(m[1]).trim().toLowerCase()));
  const wasThere = new Set([...tokensIn(template && template.subject),
                            ...tokensIn(template && template.bodyText)]);
  const stillThere = new Set([...tokensIn(subjectTemplate), ...tokensIn(bodyTemplate)]);
  const removed = [...wasThere].filter((t) => !stillThere.has(t));

  const revision = batch.commonRevision + 1;
  const behind = [];
  await mapMessagesBounded(await store.listMessages(who.id, batch.id), async (m) => {
    const recipient = { name: m.recipientName, firstName: m.greetingName,
      lastName: m.recipientLastName, firm: m.companyName, nameFallback: false };
    /* `overwriteAll` replaces individually edited messages too.
     *
     * Normally an override is sacred -- a rep wrote those words on purpose and
     * a later common edit must not silently eat them. But that leaves no way
     * back: a rep who personalised six messages and then rewrote the template
     * had six emails permanently carrying the old wording, and the only remedy
     * was to open each one. This is the deliberate, asked-for exception, and it
     * is destructive, so nothing reaches it without an explicit confirmation
     * naming how many messages it will overwrite.
     */
    const overwrite = input.overwriteAll === true;
    const took = batch.parentBatchId ? overwrite || !m.bodyOverridden
      : overwrite || !m.subjectOverridden || !m.bodyOverridden;
    // baseRevision was previously stamped onto EVERY message, including the
    // individually edited ones -- which erased the only evidence that they had
    // not received the change. A message whose baseRevision trails the batch's
    // commonRevision is now precisely "did not get the latest common edit",
    // which is what makes the divergence reportable instead of silent.
    const patch = { reviewed: false, state: "editing" };
    if (took) patch.baseRevision = revision;
    else behind.push({ id: m.id, name: m.recipientName || m.recipientEmail });
    if (batch.parentBatchId) {
      patch.subject = originalReplySubject(m, originals);
      patch.subjectOverridden = false;
    } else if (overwrite || !m.subjectOverridden) {
      patch.subject = core.renderTemplate(subjectTemplate, recipient, sender).rendered;
      if (overwrite) patch.subjectOverridden = false;
    }
    if (overwrite || !m.bodyOverridden) {
      Object.assign(patch, core.renderBody(bodyTemplate, bodyRichHtml, recipient, sender, m.inlineImages || images));
      if (overwrite) patch.bodyOverridden = false;
    }
    await store.patchMessage(who.id, batch.id, m.id, patch, m.etag);
  });
  await store.patchBatch(who.id, batch.id, { commonSubject: subjectTemplate, commonBodyText: bodyTemplate, commonBodyRichHtml: bodyRichHtml,
    commonRevision: revision, status: "editing", reviewedUtc: "" }, batch.etag);
  await store.audit(who.id, batch.id, "common_content_updated",
    { revision, keptOwnText: behind.length, removedTokens: removed,
      overwroteIndividualEdits: input.overwriteAll === true });
  return { ...await validateBatch(who, batch.id), keptOwnText: behind, removedTokens: removed,
    lintWarnings: lint.warnings || [] };
}

async function updateMessage(who, input) {
  const batch = await store.getBatch(who.id, input.batchId);
  const message = batch && await store.getMessage(who.id, batch.id, input.messageId);
  if (!batch || !message) throw httpError(404, "Email message not found.");
  if (!["editing", "invalid"].includes(batch.status)) throw httpError(409, "This batch can no longer be edited.");
  const patch = { reviewed: !!input.reviewed, state: "editing" };
  if (input.ubsChoice!==undefined) {
    const reset=input.ubsChoice==="default";
    const strategies=ubs.choice(reset?message.routing?.defaultChoice:input.ubsChoice);
    const old=message.attachments||[];
    const families=[...new Set(old.filter(d=>d.familyId&&(materials.paired(d.familyId)||materials.quarterly(d.familyId,old))).map(d=>d.familyId))];
    if(!strategies||!message.commentaryReason||batch.parentBatchId||!families.length)
      throw httpError(400,"Choose an available strategy for these materials.");
    const policy=await store.materialRoutes();
    const channel=materials.resolveChannel(message.recipientEmail,policy);
    if(channel==="ml"||(!families.some(materials.paired)&&channel!=="ubs"))throw httpError(409,"The recipient platform changed. Review materials again.");
    const resolved=materials.resolveFamilies(await store.listDocuments(),families,message.recipientEmail,policy,{strategies});
    patch.attachments=[...old.filter(d=>!families.includes(d.familyId)),...resolved.documents];
    materials.checkMerrill(message,patch.attachments,policy);
    patch.materialStrategies=strategies;
    patch.commentaryReason=reset?message.routing.defaultReason:"Selected for this recipient";
    patch.reviewed=false;
  }
  if (batch.parentBatchId) {
    patch.subject = originalReplySubject(message, await followUpOriginals(who, batch));
    patch.subjectOverridden = false;
  } else if ("subject" in input) { patch.subject = String(input.subject || "").slice(0, 500); patch.subjectOverridden = true; }
  const tpl = await store.getTemplate(batch.templateId);
  const tplImages = message.inlineImages || (tpl && tpl.images) || [];
  const sender = (await auth.status(who.id).catch(() => null) || {}).profile || null;
  if ("bodyText" in input || "bodyRichHtml" in input) {
    Object.assign(patch, core.renderBody(String(input.bodyText || "").slice(0, core.config().maxBodyChars),
      input.bodyRichHtml || "", null, null, tplImages));
    patch.bodyOverridden = true;
  }
  const mergeRecipient = { name: message.recipientName, firstName: message.greetingName,
    lastName: message.recipientLastName, firm: message.companyName,
    nameFallback: false };
  if (input.resetSubject && !batch.parentBatchId) { patch.subject = core.renderTemplate(batch.commonSubject, mergeRecipient, sender).rendered; patch.subjectOverridden = false; }
  if (input.resetBody) {
    Object.assign(patch, core.renderBody(batch.commonBodyText, batch.commonBodyRichHtml, mergeRecipient, sender, tplImages));
    patch.bodyOverridden = false;
  }
  await store.patchMessage(who.id, batch.id, message.id, patch, message.etag);
  if(patch.attachments){
    const messages=await store.listMessages(who.id,batch.id);
    const docs=[...new Map(messages.flatMap(m=>m.id===message.id?patch.attachments:m.attachments||[]).map(d=>[d.id,d])).values()];
    await store.patchBatch(who.id,batch.id,{attachmentIds:docs.map(d=>d.id),
      attachmentSummary:docs.map(({id,name,size,contentType,version})=>({id,name,size,contentType,version}))},batch.etag);
  }
  await store.audit(who.id, batch.id, "individual_message_updated", { messageId: message.id, ubsChoice:input.ubsChoice,
    subjectOverridden: patch.subjectOverridden, bodyOverridden: patch.bodyOverridden });
  return validateBatch(who, batch.id);
}

/* Copy specific teammates on ONE message.
 *
 * The batch-level switch copies every teammate of every recipient, which is the
 * right default and the wrong tool for "put Kelly on this one". Chosen here,
 * per message, at the point the rep is reading that message.
 *
 * A TEAMMATE COPIED HERE STOPS RECEIVING THEIR OWN EMAIL. If they are also a
 * recipient of this batch, their message is deleted -- otherwise they get the
 * batch twice, once addressed and once copied. That is the rep's explicit
 * instruction, and the message it removes is named in the response so the
 * screen can say what happened rather than a number quietly changing.
 */
async function rememberedCopies(who, recipients, held, skip, checkMaterials) {
  const teamCc=new Map(), ids=new Map(), prefs=new Map();
  const result={teamCc,ids,kept:recipients,removed:[]};
  if (skip || !recipients.some(r=>r.contactId)) return result;
  const db=await store.table("campaigns");
  const {odata}=require("@azure/data-tables");
  const partition="copy-"+who.id;
  for await (const pref of db.listEntities({queryOptions:{filter:odata`PartitionKey eq ${partition}`}})){
    if(pref.people) prefs.set(pref.rowKey,JSON.parse(pref.people));
  }
  const excluded=new Set(held.map(r=>String(r.email||"").trim().toLowerCase()));
  const heldIds=new Set(held.map(r=>String(r.contactId||r.crd||"")));
  const copied=new Set(), primaries=new Set();
  for(const r of recipients){
    if(!prefs.has(r.contactId) || copied.has(r.email)) continue;
    const requested=prefs.get(r.contactId);
    const eligible=[];
    for(const item of requested.slice(0,MAX_TEAMMATE_CC)){
      if(r.teammatesFull?.some(m=>m.email===item.email&&m.crd!==item.crd))continue;
      try{
        const [mate]=await recipientRegistry.verifyTeammates(r.contactId,[item],{copyMode:"default"});
        if(mate && mate.email===item.email && mate.crd===item.crd){
          if(checkMaterials)checkMaterials(r,mate);
          eligible.push(mate);
        }
      }catch(e){if(e.statusCode!==409&&e.code!=="material_variant_unavailable")throw e;}
    }
    const current=eligible.filter(m=>m.email
      && !excluded.has(m.email) && !heldIds.has(m.crd) && !primaries.has(m.email) && !copied.has(m.email)
      && m.email!==r.email).slice(0,MAX_TEAMMATE_CC);
    if(!current.length)continue;
    const blocked=await suppress.blockedAmong(current.map(m=>({contactId:m.crd,email:m.email})));
    const approved=current.filter(m=>!blocked.has(m.email));
    if(!approved.length)continue;
    primaries.add(r.email);
    teamCc.set(r.contactId,approved.map(m=>m.email));
    ids.set(r.contactId,approved.map(m=>m.crd));
    for(const mate of approved)copied.add(mate.email);
  }
  return {...result,kept:recipients.filter(r=>!copied.has(r.email)),removed:recipients.filter(r=>copied.has(r.email))};
}

async function updateMessageCc(who, input) {
  const batch = await store.getBatch(who.id, input.batchId);
  const message = batch && await store.getMessage(who.id, batch.id, input.messageId);
  if (!batch || !message) throw httpError(404, "Email message not found.");
  if (!["editing", "invalid"].includes(batch.status))
    throw httpError(409, "This batch can no longer be edited.");

  if(input.teammates?.length>MAX_TEAMMATE_CC)throw httpError(400,"Choose up to eight advisors to copy.");
  const wanted = (Array.isArray(input.teammates) ? input.teammates : [])
    .slice(0, MAX_TEAMMATE_CC)
    .map((item) => typeof item === "object"
      ? { crd: String(item.crd || "").trim(),
          email: String(item.email || "").trim().toLowerCase() }
      : { crd: "", email: String(item || "").trim().toLowerCase() })
    .filter((item) => (item.crd || core.validEmail(item.email))
      && item.email !== message.recipientEmail);
  // Suppression applies to a copy exactly as it does to the To line: the
  // unsubscribe footer is signed for the recipient, so somebody copied here
  // could not opt out of a message they never asked for.
  if (!message.contactId && wanted.length) throw httpError(409,
    "A self-test message cannot copy advisor teammates.", "teammate_not_approved");
  const approved = message.contactId
    ? await recipientRegistry.verifyTeammates(message.contactId, wanted, { force:true, copyMode:input.saveDefault?"default":"edit",
      confirmed:[...(Array.isArray(input.confirmedOtherFirms)?input.confirmedOtherFirms:[]),
        ...(message.teammateCcCrds||[])] }) : [];
  if (wanted.length && approved.length !== wanted.length) throw httpError(409,
    "A requested teammate is no longer approved for this advisor.", "teammate_not_approved");
  const blocked = approved.length
    ? await suppress.blockedAmong(approved.map((mate) => ({ email: mate.email, contactId: mate.crd }))) : new Map();
  const selected = approved.filter((mate) => !blocked.has(mate.email));
  if(batch.remainingFrom) {
    const protectedRecipients=await remaining.previous(store,who.id,batch.remainingFrom);
    if(selected.some(m=>!remaining.allowed(protectedRecipients,m.email,m.crd)))
      throw httpError(409,"That teammate was already handled in an earlier batch.");
  }
  const cc = selected.map((mate) => mate.email);
  if(cc.length && message.attachments?.length){
    const docs=await store.getDocuments(message.attachments.map(d=>d.id));
    if(message.attachments.some(d=>!docs.some(doc=>doc.id===d.id&&doc.approved&&doc.version===d.version&&doc.sha256===d.sha256)))throw httpError(409,"Recheck the attachments before copying an advisor.");
    materials.checkMerrill({...message,teammateCc:cc},docs,await store.materialRoutes());
  }
  if(cc.length && !input.saveDefault && (await store.listMessages(who.id,batch.id)).some(other=>
    other.id!==message.id && other.teammateCc?.some(a=>cc.includes(a.toLowerCase()))))
    throw httpError(409,"An advisor is already copied on another message in this batch.");
  if (input.saveDefault === true) {
    if (!message.contactId || !/^\d{3,12}$/.test(message.contactId) || selected.length!==wanted.length)
      throw httpError(409,"Recheck the selected teammates before saving a default.");
    if (selected.some(m=>m.sameFirm===false))
      throw httpError(409,"Only advisors at the same firm can be copied automatically.");
    if (cc.some(a=>!message.teammateCc.includes(a))) throw httpError(409,"Finish saving your selections first.");
    await (await store.table("campaigns")).upsertEntity({partitionKey:"copy-"+who.id,rowKey:message.contactId,
      people:JSON.stringify(selected.map(({crd,email})=>({crd,email})))}, "Replace");
    return {saved:cc.length};
  }

  await store.patchMessage(who.id, batch.id, message.id,
    { teammateCcJson: JSON.stringify(cc),
      teammateCcCrdsJson: JSON.stringify(selected.map((mate) => mate.crd)) }, message.etag);

  // Anyone now copied who was also being written to loses their own message.
  const removed = [];
  for (const other of await store.listMessages(who.id, batch.id)) {
    if (other.id === message.id) continue;
    if (!cc.includes(String(other.recipientEmail || "").toLowerCase())) continue;
    await store.deleteMessage(who.id, batch.id, other.id);
    removed.push(other.recipientName || other.recipientEmail);
  }
  if (removed.length) {
    const left = (await store.listMessages(who.id, batch.id)).length;
    await store.patchBatch(who.id, batch.id, { recipientCount: left },
      (await store.getBatch(who.id, batch.id)).etag);
  }
  const detail = await getBatchDetail(who, batch.id);
  return { ...detail, ccApplied: cc, ccRemovedRecipients: removed,
           ccSuppressed: approved.filter((mate) => blocked.has(mate.email))
             .map((mate) => mate.email) };
}

async function removeRecipient(who, input) {
  const batch = await store.getBatch(who.id, input.batchId);
  const message = batch && await store.getMessage(who.id, batch.id, input.messageId);
  if (!batch || !message) throw httpError(404, "Email message not found.");
  // Only before approval. After that a message may already have a draft in the
  // mailbox, and deleting our record would orphan it rather than remove it.
  if (!["editing", "invalid"].includes(batch.status))
    throw httpError(409, "This batch has been approved; cancel it instead of editing the recipients.");
  if (batch.recipientCount <= 1) throw httpError(400, "A batch needs at least one recipient. Cancel it instead.");
  await store.deleteMessage(who.id, batch.id, message.id);
  const remaining = await store.listMessages(who.id, batch.id);
  const cfg = core.config();
  await store.patchBatch(who.id, batch.id, { recipientCount: remaining.length,
    externalCount: remaining.filter((m) => core.isExternal(m.recipientEmail, cfg)).length }, undefined);
  await store.audit(who.id, batch.id, "recipient_removed",
    { messageId: message.id, recipient: message.recipientEmail });
  return validateBatch(who, batch.id);
}

async function approve(who, input) {
  const mode = input.mode === "send" ? "send" : "drafts";
  const existingBatch = await store.getBatch(who.id, input.batchId);
  if (!existingBatch) throw httpError(404, "Email batch not found.");
  // Approval is itself idempotent. If an HTTP response was lost or queue
  // publishing stopped halfway, repeat only the missing draft work; workers
  // reconcile the application property before any Graph create call.
  if (!["editing", "invalid"].includes(existingBatch.status)) {
    if (existingBatch.mode !== mode) throw httpError(409, "This batch was already approved in a different mode.");
    if (["drafting", "sending", "paused", "scheduled"].includes(existingBatch.status)) {
      // Re-approving an in-flight batch re-queues whatever has not drafted yet,
      // and it has to be paced for the same reason the first approval is: this
      // is the path a rep takes after a throttled batch, so queueing the
      // survivors all at once would re-create the pile-up that stranded them.
      // Position within THIS retry, since the remaining messages are a subset.
      //
      // core.config() locally: this branch returns before the `const cfg` that
      // the main approval path declares further down, so reading that binding
      // here is a temporal dead zone -- a ReferenceError at runtime that
      // node --check cannot see.
      const paceSeconds = core.config().mailboxIntervalSeconds;
      const recoveryPlan = existingBatch.capacityReservationId
        ? await limitGuard.assertReservation(who.id, existingBatch.capacityReservationId,
            existingBatch.capacityPlanHash) : null;
      const assignments = new Map((recoveryPlan && recoveryPlan.assignments || [])
        .map((assignment) => [assignment.key, assignment]));
      let slot = 0;
      for (const message of await store.listMessages(who.id, existingBatch.id)) {
        if (message.handledManuallyUtc || message.retryBatchId) continue;
        const assignment = assignments.get(message.id);
        if (message.state === "editing") {
          if (existingBatch.capacityPlanHash && !assignment) continue;
          await store.patchMessage(who.id, existingBatch.id, message.id, {
            state: existingBatch.status === "scheduled" ? "scheduled_pending" : "draft_pending",
            queuedUtc: message.queuedUtc || new Date().toISOString(),
            ...(existingBatch.status === "scheduled"
              ? { scheduleRevision: Number(existingBatch.scheduleRevision) }
              : {}),
            ...(assignment ? { sendPosition: assignment.tranchePosition,
              capacityDay: assignment.day, capacityUnits: assignment.units,
              plannedSendUtc: assignment.plannedSendUtc,
              capacityPlanHash: existingBatch.capacityPlanHash,
              trancheIndex: assignment.trancheIndex,
              tranchePosition: assignment.tranchePosition } : {}),
          }, message.etag);
        }
        if (existingBatch.status === "scheduled"
            || !["editing", "draft_pending", "draft_ambiguous", "draft_creating"].includes(message.state)) continue;
        await enqueue({ kind: "draft", userId: who.id, batchId: existingBatch.id, messageId: message.id },
          assignment ? Math.max(0, Math.ceil((Date.parse(assignment.plannedSendUtc) - Date.now()) / 1000))
            : slot * paceSeconds);
        slot += 1;
      }
      if (existingBatch.status === "scheduled") {
        await enqueue({ kind: "preflight", userId: who.id, batchId: existingBatch.id,
          scheduleRevision: Number(existingBatch.scheduleRevision) },
        Math.max(0, Math.ceil((Date.parse(existingBatch.scheduledForUtc) - Date.now()) / 1000)));
      }
    }
    return getBatchDetail(who, existingBatch.id);
  }
  const validation = await validateBatch(who, input.batchId,
    { reviewed: input.reviewed === true, identityForce: true });
  const batch = validation.batch;
  await remaining.recheck(who,batch,validation.messages,remainingDeps());
  if (batch.templateTest) {
    const message = validation.messages[0];
    const connection = await auth.status(who.id);
    if (!canTestTemplate(who) || message?.cc?.length || message?.bcc?.length
        || !connection.connected || !connection.mailbox || input.scheduledForUtc
        || validation.messages.length !== 1 || message.contactId || message.teammateCc?.length
        || batch.copySelf || batch.copyInternal || batch.ccColleague
        || connection.mailbox.toLowerCase() !== message.recipientEmail.toLowerCase())
      throw httpError(403, "An administrator can only test immediately to their own connected mailbox.");
  }
  const cfg = core.config(), approvalNow = Date.now();
  cfg.dailyExternalLimit = await dailyLimitFor(who.id, cfg, store);
  cfg.mailboxIntervalSeconds = await mailboxIntervalFor(who.id, cfg, store);
  cfg.rollingExternalLimit = cfg.dailyExternalLimit;
  const scheduledForUtc = mode === "send" && input.scheduledForUtc
    ? schedule.scheduledInstant(input.scheduledForUtc, approvalNow, cfg.cancellationSeconds) : "";
  const dailyStartTime = mode === "send" && cfg.calendarCapacityEnabled
    ? limitGuard.normalizeDailyStartTime(input.dailyStartTime) : "07:30";
  if (!input.confirmation || Number(input.confirmation.recipientCount) !== batch.recipientCount)
    throw httpError(400, "Confirm the exact recipient count before approval.");
  const confirmedAttachments = [...new Set(input.confirmation.attachmentIds || [])].map(String).sort();
  const actualAttachments = [...batch.attachmentIds].map(String).sort();
  if (JSON.stringify(confirmedAttachments) !== JSON.stringify(actualAttachments))
    throw httpError(400, "Confirm the exact approved attachment set before approval.");
  if (scheduledForUtc) {
    const confirmedSchedule = schedule.scheduledInstant(input.confirmation.scheduledForUtc, approvalNow, cfg.cancellationSeconds);
    if (confirmedSchedule !== scheduledForUtc)
      throw httpError(400, "Confirm the exact scheduled send time before approval.", "schedule_confirmation_mismatch");
  }
  if (mode === "send" && cfg.calendarCapacityEnabled) {
    const suppliedHash = String(input.capacityPlanHash || "");
    if (!suppliedHash || suppliedHash !== String(input.confirmation.capacityPlanHash || ""))
      throw httpError(409, "Review the current daily delivery plan before approving.",
        "capacity_plan_required");
    const confirmedDailyStart = limitGuard.normalizeDailyStartTime(
      input.confirmation.dailyStartTime);
    if (confirmedDailyStart !== dailyStartTime)
      throw httpError(400, "Confirm the exact daily delivery time before approval.",
        "capacity_daily_time_confirmation_mismatch");
  }
  if (validation.errors.length) throw httpError(400, `The batch has ${validation.errors.length} validation problem(s).`);
  if (validation.messages.some((m) => !m.reviewed)) throw httpError(400, "Approve the final previews before continuing.");
  const warning = core.guardrail(batch.recipientCount, mode, cfg);
  if (warning.blocked) throw httpError(400, warning.message);

  // The passcode. Its job is to interrupt a reflex, not to withstand an
  // attacker: the person typing it is already signed in and already authorized
  // to send. What it stops is the muscle-memory approval of a 400-person batch
  // that was meant to be a test of three. It is checked AFTER validation so a
  // rep is not asked for a code to approve something that was going to fail
  // anyway, and the attempt counter is per user.
  if (core.passcodeRequired(batch.recipientCount, cfg)) {
    const attempt = await store.passcodeAttempts(who.id);
    if (attempt.lockedOut) throw httpError(429,
      `Too many incorrect passcodes. Approval is locked for ${attempt.minutesRemaining} more minute(s).`,
      "passcode_locked");
    if (!input.passcode) throw httpError(428,
      `Batches over ${cfg.passcodeOver} recipients need the approval passcode.`, "passcode_required");
    if (!core.passcodeMatches(input.passcode, cfg)) {
      const after = await store.recordPasscodeFailure(who.id);
      throw httpError(403, after.lockedOut
        ? "That passcode was incorrect. Approval is now locked for 15 minutes."
        : `That passcode was incorrect. ${after.remaining} attempt(s) left before approval locks.`,
        "passcode_wrong");
    }
    await store.clearPasscodeFailures(who.id);
  }

  // Re-checked at the moment of approval, not just at batch creation. A batch
  // can sit half-edited for an hour, and an opt-out that arrives in that window
  // must still be honoured -- mailing someone who unsubscribed 20 minutes ago is
  // exactly as wrong as mailing someone who unsubscribed last week.
  const nowBlocked = await suppress.blockedAmong(validation.messages
    .map((m) => ({ email: m.recipientEmail, contactId: m.contactId })));
  if (nowBlocked.size) {
    const names = validation.messages.filter((m) => nowBlocked.has(m.recipientEmail))
      .map((m) => `${m.recipientName || m.recipientEmail} (${nowBlocked.get(m.recipientEmail)})`);
    throw httpError(409, `${names.length} recipient(s) must not be emailed `
      + `(${names.slice(0, 4).join("; ")}${names.length > 4 ? "; and more" : ""}). `
      + `Remove them from the batch and approve again.`, "recipient_opted_out");
  }
  fields.guard({},batch,scheduledForUtc || Date.now());
  if(batch.visitDate && mode==="send" && cfg.calendarCapacityEnabled) await capacityPlan(who,input);
  const currentPolicy = await store.policy();
  let reservedPlan = null;
  const nextCapacityPlanVersion = (Number(batch.capacityPlanVersion) || 0) + 1;
  const capacityReservationId = `${batch.id}-p${nextCapacityPlanVersion}`;
  if (mode === "send") {
    if (!cfg.directSendEnvironmentEnabled || currentPolicy.killed) throw httpError(403,
      currentPolicy.reason || "Direct sending is disabled by environment policy or the administrator kill switch.");
    if (cfg.testAllowlist.size && validation.messages.some((m) => !cfg.testAllowlist.has(m.recipientEmail)))
      throw httpError(403, "At least one recipient is outside the configured production test allowlist.");
    if (cfg.calendarCapacityEnabled) {
      const entries = capacityEntries(validation.messages, cfg);
      reservedPlan = await limitGuard.reservePlan(who.id, capacityReservationId, entries, {
        ...planOptions(scheduledForUtc, dailyStartTime, cfg, approvalNow),
        expectedPlanHash: String(input.capacityPlanHash || ""), kind: "campaign",
      });
    } else if (!scheduledForUtc) {
      await limitGuard.reserve(who.id, batch.id, batch.externalCount, cfg.rollingExternalLimit);
    }
  }
  const approvedUtc = new Date().toISOString();
  const sendNotBeforeUtc = mode === "send" ? (reservedPlan && reservedPlan.firstSendUtc || scheduledForUtc
    || new Date(Date.now() + cfg.cancellationSeconds * 1000).toISOString()) : "";
  const scheduleRevision = scheduledForUtc ? (Number(batch.scheduleRevision) || 0) + 1 : 0;
  const publicPlan = reservedPlan ? { ...reservedPlan, assignments: undefined,
    hash: reservedPlan.planHash, available: true } : null;
  await store.patchBatch(who.id, batch.id, { status: scheduledForUtc ? "scheduled" : "drafting", mode, approvedUtc,
    reviewedUtc: approvedUtc, sendNotBeforeUtc,
    scheduledForUtc: scheduledForUtc && reservedPlan ? reservedPlan.firstSendUtc : scheduledForUtc,
    ...(reservedPlan ? { capacityReservationId,
      capacityPlanHash: reservedPlan.planHash, capacityTimeZone: reservedPlan.timeZone,
      capacityPlanVersion: nextCapacityPlanVersion, capacityExternalCount: reservedPlan.externalUnits,
      capacityPlan: publicPlan, externalCount: reservedPlan.externalUnits } : {}),
    scheduleState: scheduledForUtc ? "pending" : "", scheduleRevision,
    schedulePreflightAttempts: 0, scheduleRetryAfterUtc: "",
    scheduleLastErrorCode: "", scheduleLastErrorStage: "", scheduleLastErrorId: "",
    scheduleLeaseUntilUtc: "", schedulePassedUtc: "", scheduleHeldUtc: "",
    scheduleHoldCode: "", scheduleHoldMessage: "", scheduleNotificationState: "",
    scheduleNotificationId: "", scheduleNotificationGraphId: "", scheduleNotificationCreatedUtc: "",
    scheduleNotificationSubmittedUtc: "", scheduleNotificationReconcileUntilUtc: "",
    scheduleNotificationSentUtc: "",
    warningLevel: warning.level, warningMessage: warning.message }, batch.etag);
  if (scheduledForUtc) {
    const order = new Map(core.interleaveByDomain(validation.messages).map((m, i) => [m.id, i]));
    const assignments = new Map((reservedPlan && reservedPlan.assignments || [])
      .map((assignment) => [assignment.key, assignment]));
    for (const m of validation.messages) await store.patchMessage(who.id, batch.id, m.id, {
      state: "scheduled_pending", queuedUtc: approvedUtc,
      sendPosition: assignments.has(m.id) ? assignments.get(m.id).tranchePosition : order.get(m.id),
      scheduleRevision, leaseUntilUtc: "",
      ...(assignments.has(m.id) ? { capacityDay: assignments.get(m.id).day,
        capacityUnits: assignments.get(m.id).units,
        plannedSendUtc: assignments.get(m.id).plannedSendUtc,
        capacityPlanHash: reservedPlan.planHash,
        trancheIndex: assignments.get(m.id).trancheIndex,
        tranchePosition: assignments.get(m.id).tranchePosition } : {}),
    }, m.etag);
    await store.audit(who.id, batch.id, "direct_send_scheduled", {
      recipientCount: batch.recipientCount, attachmentIds: batch.attachmentIds,
      scheduledForUtc: reservedPlan && reservedPlan.firstSendUtc || scheduledForUtc,
      dailyStartTime,
      scheduleRevision, capacityPlanHash: reservedPlan && reservedPlan.planHash || "",
    });
    // Publish the normal path now, with Azure Queue holding it until the exact
    // scheduled instant. The five-minute repair timer remains the durable
    // fallback if this independent queue write is interrupted.
    const delay = Math.max(0, Math.ceil((Date.parse(reservedPlan && reservedPlan.firstSendUtc
      || scheduledForUtc) - Date.now()) / 1000));
    try {
      await enqueue({ kind: "preflight", userId: who.id, batchId: batch.id,
        scheduleRevision }, delay);
    } catch (error) {
      await store.audit(who.id, batch.id, "scheduled_preflight_enqueue_deferred", {
        scheduleRevision, code: String(error && error.code || "queue_unavailable").slice(0, 80),
      });
    }
    return getBatchDetail(who, batch.id);
  }
  // Send order is decided HERE, once, and stored. Deciding it in the worker
  // would need global knowledge of the batch on every message, and a retry could
  // reshuffle the queue underneath a send already scheduled.
  const order = new Map(core.interleaveByDomain(validation.messages).map((m, i) => [m.id, i]));
  const assignments = new Map((reservedPlan && reservedPlan.assignments || [])
    .map((assignment) => [assignment.key, assignment]));
  for (const m of validation.messages) {
    const assignment = assignments.get(m.id);
    const slot = assignment ? assignment.tranchePosition : order.get(m.id);
    await store.patchMessage(who.id, batch.id, m.id, { state: "draft_pending", queuedUtc: approvedUtc,
      sendPosition: slot, leaseUntilUtc: "",
      ...(assignment ? { capacityDay: assignment.day, capacityUnits: assignment.units,
        plannedSendUtc: assignment.plannedSendUtc, capacityPlanHash: reservedPlan.planHash,
        trancheIndex: assignment.trancheIndex, tranchePosition: assignment.tranchePosition } : {}) }, m.etag);
    /* PACED, on the same clock as the send that follows it.
     *
     * Every draft used to be enqueued with no delay, so a batch fanned out to
     * as many simultaneous Graph calls as the platform had instances -- and the
     * DRAFT phase is where the attachment is uploaded. Graph allows roughly four
     * concurrent operations per mailbox: an eleven-recipient batch carrying a
     * PDF sent four and failed seven, some refused outright as
     * ApplicationThrottled / MailboxConcurrency and the rest timing out behind
     * the same wall.
     *
     * mailboxIntervalSeconds already spaced the SENDS; it simply never reached
     * the step doing the expensive work. Reusing the same slot puts both phases
     * on one timeline, which also removes a second pile-up: the send schedule is
     * absolute (sendNotBeforeUtc + slot * interval), so a batch whose drafting
     * ran long had every send slot fall due at once.
     */
    const delay = assignment
      ? Math.max(0, Math.ceil((Date.parse(assignment.plannedSendUtc) - Date.now()) / 1000))
      : slot * cfg.mailboxIntervalSeconds;
    await enqueue({ kind: "draft", userId: who.id, batchId: batch.id, messageId: m.id }, delay);
  }
  await store.audit(who.id, batch.id, mode === "send" ? "direct_send_approved" : "draft_creation_approved",
    { recipientCount: batch.recipientCount, attachmentIds: batch.attachmentIds, sendNotBeforeUtc,
      dailyStartTime: mode === "send" ? dailyStartTime : "",
      capacityPlanHash: reservedPlan && reservedPlan.planHash || "",
      deliveryDays: reservedPlan ? reservedPlan.days.map((day) => ({ day: day.day,
        messageCount: day.messageCount, units: day.units })) : [] });
  return getBatchDetail(who, batch.id);
}

async function preflightScheduled(userId, batchId, revision, deps = {}) {
  const st = deps.store || store, au = deps.auth || auth,
    sup = deps.suppress || suppress;
  let currentStage = "initialization";
  const stage = async (name, action) => {
    currentStage = name;
    try { return await action(); }
    catch (error) { if (!error.preflightStage) error.preflightStage = name; throw error; }
  };
  try {
  const batch = await stage("batch", () => st.getBatch(userId, batchId));
  if (!batch || batch.status !== "scheduled" || batch.scheduleState !== "checking"
      || Number(batch.scheduleRevision) !== Number(revision))
    throw httpError(409, "This schedule is no longer awaiting that preflight.", "schedule_stale");
  fields.guard({},batch);
  const template = await stage("template", () => st.getTemplate(batch.templateId));
  if (!template || template.published === false || Number(template.version || 1) !== Number(batch.templateVersion || 1))
    throw httpError(409, "The approved template changed after this batch was scheduled.", "schedule_template_changed");
  const connection = await stage("mailbox_status", () => au.status(userId));
  const connectedMail = String(connection.profile && (connection.profile.mail || connection.profile.userPrincipalName)
    || connection.mailbox || "").toLowerCase();
  const token = await stage("mailbox_token", () => au.tokenFor(userId));
  currentStage = "mailbox_identity";
  if (!connection.connected || !connection.profile || !connectedMail
      || connectedMail !== String(batch.senderMail || batch.graphMailbox || "").toLowerCase()
      || String(connection.profile.id || "").toLowerCase() !== String(batch.graphMailboxId || "").toLowerCase()
      || String(token.mailboxId || "").toLowerCase() !== String(batch.graphMailboxId || "").toLowerCase())
    throw httpError(409, "Reconnect the scheduled batch mailbox before sending.", "schedule_mailbox_changed");
  const frozenMessages = await stage("messages", () => st.listMessages(userId, batchId));
  // Do not reselect a newer edition during preflight.
  // Check each recipient at draft creation and submission so a withdrawal
  // affects only that recipient, not the entire delivery plan.
  currentStage = "message_snapshot";
  const frozenById = new Map(frozenMessages.map((message) => [message.id, message]));
  const validation = await stage("validation", () => validateBatch(
    { id: userId, name: batch.userName || "" }, batchId,
    { reviewed: true, identityForce: true, preflight: true }));
  currentStage = "identity_comparison";
  const identityChanged = validation.messages.some((message) => {
    const frozen = frozenById.get(message.id);
    if (!frozen) return true;
    return ["recipientEmail", "recipientName", "greetingName", "recipientLastName",
      "companyName", "recipientRoutingHash"].some((field) => String(frozen[field] || "") !== String(message[field] || ""))
      || JSON.stringify(frozen.teammateCc || []) !== JSON.stringify(message.teammateCc || [])
      || JSON.stringify(frozen.teammateCcCrds || []) !== JSON.stringify(message.teammateCcCrds || []);
  });
  if (identityChanged)
    throw httpError(409, "A scheduled recipient identity or routing changed.", "schedule_validation_changed");
  if (validation.errors.length)
    throw httpError(409, "One or more recipients, attachments, or rendered messages changed.", "schedule_validation_changed");
  currentStage = "suppression_input";
  const cfg = core.config();
  const identities = validation.messages.flatMap((message) => [
    { email: message.recipientEmail, contactId: message.contactId },
    ...(message.teammateCc || []).map((email, index) => ({ email,
      contactId: (message.teammateCcCrds || [])[index] || "" })),
  ]);
  const blocked = await stage("suppression", () => sup.blockedAmong(identities));
  if (blocked.size) throw httpError(409, "A scheduled recipient is now suppressed.", "schedule_recipient_suppressed");
  const policy = await stage("policy", () => st.policy());
  currentStage = "sending_policy";
  if (!cfg.directSendEnvironmentEnabled || policy.killed)
    throw httpError(403, policy.reason || "Direct sending is disabled.", "schedule_sending_disabled");
  if (cfg.testAllowlist.size && validation.messages.some((message) =>
      !cfg.testAllowlist.has(String(message.recipientEmail || "").toLowerCase())))
    throw httpError(403, "A scheduled recipient is outside the production allowlist.", "schedule_allowlist_changed");
  // validateBatch already forced the registry and every selected CRD through
  // the release-bound identity check. A second forced blob refresh added a
  // dependency without adding a safety property.
  await stage("capacity", () => batch.capacityReservationId
    ? (deps.limitGuard || limitGuard).assertReservation(userId,
        batch.capacityReservationId, batch.capacityPlanHash)
    : (deps.limitGuard || limitGuard)
        .reserve(userId, batch.id, batch.externalCount, cfg.rollingExternalLimit));
  return { batch: validation.batch, messages: validation.messages, connection };
  } catch (error) {
    if (!error.preflightStage) error.preflightStage = currentStage;
    throw error;
  }
}
function replySubject(subject) {
  const value = String(subject || "").trim();
  if (!value.replace(/^(re:\s*)+/i, "").trim())
    throw httpError(409, "The original email subject is unavailable. Review the original batch.", "original_subject_unavailable");
  return /^re:/i.test(value) ? value : `RE: ${value}`;
}

function originalReplySubject(message, originals) {
  const original = originals.find((m) => m.graphMessageId === message.followUpOfGraphId);
  if (!original) throw httpError(409, "The original email is unavailable. Review the original batch.", "original_unavailable");
  return replySubject(original.subject);
}

async function followUpOriginals(who, batch, st = store) {
  if (!batch.parentBatchId) return [];
  // Always scoped to the same mailbox owner; never use today's template.
  const parent = await st.getBatch(who.id, batch.parentBatchId);
  if (!parent) return [];
  return (await st.listMessages(who.id, parent.id)).filter((m) => m.state === "sent").map((m) => ({
    graphMessageId: m.graphMessageId, subject: m.subject || "", bodyText: m.bodyText || "",
    bodyHtml: m.bodyHtml || "", signatureHtml: m.signatureHtml || "",
    inlineImages: m.inlineImages || [], templateId: parent.templateId || "", batchId:parent.id, messageId:m.id,
    senderMail: parent.senderMail || parent.graphMailbox || "",
    sentUtc: m.sentUtc || "", name: m.recipientName || "", email: m.recipientEmail || "",
    attachments: (m.attachments || []).map((d) => ({ name: d.name || "Document" })),
  }));
}

async function legacyCopyWarning(who, batch, messages, st = store) {
  if (!batch.parentBatchId || batch.followUpCopiesVersion
      || !["editing", "invalid"].includes(batch.status)) return "";
  const parent = await st.getBatch(who.id, batch.parentBatchId);
  if (!parent) return "";
  const originals = await st.listMessages(who.id, parent.id);
  const missingPrefs = ["ccColleague", "copySelf", "copyInternal", "copyInternalTo"]
    .some((key) => parent[key] && parent[key] !== batch[key]);
  const missingTeam = messages.some((m) => {
    const original = originals.find((o) => o.graphMessageId === m.followUpOfGraphId);
    return original && (original.teammateCc || []).some((email) => !(m.teammateCc || []).includes(email));
  });
  return missingPrefs || missingTeam
    ? "This older follow-up draft is missing original copied recipients. Discard it in Email history and prepare a replacement to retain those copies."
    : "";
}

async function getBatchDetail(who, batchId, deps = {}) {
  const st = deps.store || store;
  const batch = await st.getBatch(who.id, batchId);
  if (!batch) throw httpError(404, "Email batch not found.");
  // Recover after a lost acknowledgment between the linked parent and child writes.
  if(batch.status==="building" && batch.remainingFrom && !deps.store) {
    const parent=await st.getBatch(who.id,batch.remainingFrom);
    if(parent?.replacementBatchId===batch.id && parent.status==="canceled")
      return getBatchDetail(who,(await st.patchBatch(who.id,batch.id,{status:"editing"},batch.etag)).id);
  }
  // Rollover updates the capacity ledger first, so the stored approval
  // snapshot may show yesterday's slots. Return the current plan when
  // available without changing the immutable approval hash.
  if (batch.capacityReservationId && batch.capacityPlanHash) {
    try {
      const live = await (deps.limitGuard || limitGuard).assertReservation(
        who.id, batch.capacityReservationId, batch.capacityPlanHash);
      batch.capacityPlan = { ...live, assignments: undefined,
        hash: live.planHash, available: true };
    } catch { /* Keep the stored snapshot if capacity storage is unavailable. */ }
  }
  const messages = await st.listMessages(who.id, batchId), counts = {};
  if(batch.replacementBatchId) {
    for(const m of messages) if(["draft_pending","draft_ready","send_scheduled"].includes(m.state)) m.state="canceled";
  }
  for (const m of messages) counts[m.state] = (counts[m.state] || 0) + 1;
  /* The envelope, on EVERY read of a batch -- not only after a review pass.
   *
   * This returned the stored rows untouched, and stored rows carry no cc/bcc:
   * both are COMPUTED. So ticking a teammate saved the address, re-rendered
   * from this function, and Step 3 -- the step whose entire job is "exactly
   * what they receive" -- showed no Cc line at all. The copy was real and
   * invisible, which is the worse of the two ways this can be wrong.
   *
   * Same call, same arguments as the review path, because those two disagreeing
   * about who is on a message is the exact failure extraRecipients exists to
   * prevent. */
  const cfg = core.config();
  const prefs = { copySelf: batch.copySelf, copyInternal: batch.copyInternal,
                  copyInternalTo: batch.copyInternalTo, ccColleague: batch.ccColleague };
  const withCopies = messages.map((m) => ({ ...m,
    retryEligibility: review.eligibility(batch, m),
    prepareRetryEligibility: review.prepareEligibility(batch, m),
    ...core.extraRecipients(m, prefs, { mail: batch.senderMail }, cfg) }));
  return { batch, messages: withCopies, counts, originals: await followUpOriginals(who, batch, st),
    copyRetentionWarning: await legacyCopyWarning(who, batch, messages, st) };
}

async function releaseCapacity(batch, messages, all = false) {
  if (!batch.capacityReservationId) return { released: 0 };
  const today = limitGuard.easternDay();
  const consumed = new Set(["sending", "submitted", "sent", "send_ambiguous"]);
  const now = Date.now();
  const keys = (messages || []).filter((message) => message.capacityPlanHash === batch.capacityPlanHash
      && !consumed.has(message.state)
      && (!message.leaseUntilUtc || Date.parse(message.leaseUntilUtc) <= now)
      && (all || message.capacityDay > today))
    .map((message) => message.id);
  return limitGuard.releaseAllocations(batch.userId, batch.capacityReservationId, keys);
}

function safeUnapprovedDraft(batch, messages) {
  return !batch.mode && !batch.approvedUtc && !batch.capacityReservationId
    && messages.every((m) => !m.graphMessageId && !m.sentUtc && !m.submittedUtc && !m.sendIntentUtc
      && ["editing", "invalid", "canceled"].includes(m.state));
}

async function listBatchSummaries(who) {
  const batches = await store.listBatches(who.id, 200, true);
  // Older one-person batches can recover the actual saved recipient, but we
  // never guess the source list of an older multi-person batch.
  return mapMessagesBounded(batches, async (b) => {
    if (b.recipientCount !== 1 || b.sourceRecipientName) return b;
    try {
      const rows = await store.listMessages(who.id, b.id);
      return { ...b, sourceRecipientName: rows[0]?.recipientName || rows[0]?.recipientEmail || "" };
    } catch { return b; }
  }, 4);
}

async function control(who, input) {
  const batch = await store.getBatch(who.id, input.batchId);
  if (!batch) throw httpError(404, "Email batch not found.");
  if (input.action === "edit_remaining")
    return remaining.preview(await remaining.inspect(who,batch,remainingDeps(),true));
  if (batch.replacementBatchId && input.action!=="check_status")
    throw httpError(409,"Open the linked remaining review in History.");
  if (batch.status==="building") throw httpError(409,"The review is still being prepared.");
  if (input.action === "discard_draft") {
    const messages = await store.listMessages(who.id, batch.id);
    if (batch.sentCount || !["editing", "invalid"].includes(batch.status) || !safeUnapprovedDraft(batch, messages))
      throw httpError(409, "Only an unapproved draft can be discarded. Use the sending controls for an approved batch.", "not_unapproved_draft");
    // The batch ETag prevents an approval racing this discard from winning too.
    await store.patchBatch(who.id, batch.id, { status: "canceled", canceledUtc: new Date().toISOString(),
      discardedUtc: new Date().toISOString(), followUpDays: 0 }, batch.etag);
    if (batch.parentBatchId) {
      const parent = await store.getBatch(who.id, batch.parentBatchId);
      if (parent && parent.followUpBatchId === batch.id)
        await store.patchBatch(who.id, parent.id, { followUpBatchId: "", followUpSentUtc: "" }, parent.etag);
    }
    await store.audit(who.id, batch.id, "draft_discarded", { parentBatchId: batch.parentBatchId || "" });
    return getBatchDetail(who, batch.id);
  }
  if (input.action === "prepare_retry") {
    const result = await retryPreparation.prepare(who, input);
    await require("../email-worker/index").refreshBatch(who.id, batch.id, { store, core });
    return { ...await getBatchDetail(who, result.batchId), retryPrepared: true };
  }
  if (["check_status", "handled_manually", "retry_selected", "retry"].includes(input.action)) {
    let results;
    if (input.action === "check_status") await review.check(who, input, { store, auth });
    else if (input.action === "handled_manually") await review.markManual(who, input, { store });
    else results = await review.retry(who, input, { store, auth, suppress, enqueue });
    await require("../email-worker/index").refreshBatch(who.id, batch.id, { store, core });
    return { ...await getBatchDetail(who, batch.id), ...(results ? { retryResults: results } : {}) };
  }
  if (input.action === "pause") {
    if (batch.mode !== "send" || !["sending","drafting"].includes(batch.status))
      throw httpError(409, "Only an active direct-send batch can be paused.");
    await store.patchBatch(who.id, batch.id, { status: "paused", pauseReason:"manual", pausedUtc: new Date().toISOString() }, batch.etag);
    await store.audit(who.id, batch.id, "remaining_paused", {});
  } else if (input.action === "review_schedule") {
    if (!['scheduled', 'schedule_held'].includes(batch.status))
      throw httpError(409, "This batch is not a scheduled batch awaiting review.");
    const messages = await store.listMessages(who.id, batch.id);
    if (messages.some((message) => message.graphMessageId || ["submitted", "sent"].includes(message.state)))
      throw httpError(409, "A scheduled batch with Outlook activity cannot return to editing.");
    const revision = (Number(batch.scheduleRevision) || 0) + 1;
    let editingBatch = await store.patchBatch(who.id, batch.id, { status: "editing", mode: "", scheduledForUtc: "",
      sendNotBeforeUtc: "", scheduleState: "", scheduleRevision: revision,
      schedulePreflightAttempts: 0, scheduleRetryAfterUtc: "",
      scheduleLastErrorCode: "", scheduleLastErrorStage: "", scheduleLastErrorId: "",
      scheduleLeaseUntilUtc: "", schedulePassedUtc: "", scheduleHeldUtc: "",
      scheduleHoldCode: "", scheduleHoldMessage: "", warningLevel: "normal", warningMessage: "" }, batch.etag);
    for (const message of messages) await store.patchMessage(who.id, batch.id, message.id, {
      state: "editing", scheduleRevision: revision, leaseUntilUtc: "",
      failureCode: "", failureMessage: "",
      capacityDay: "", capacityUnits: 0, plannedSendUtc: "", capacityPlanHash: "",
      trancheIndex: 0, tranchePosition: 0,
    }, message.etag);
    try {
      await releaseCapacity(batch, messages, true);
      editingBatch = await store.patchBatch(who.id, batch.id, {
        capacityReservationId: "", capacityPlanHash: "", capacityTimeZone: "",
        capacityExternalCount: 0, capacityPlan: null,
      }, editingBatch.etag);
    } catch (error) {
      await store.audit(who.id, batch.id, "capacity_release_deferred", {
        code: String(error && error.code || "capacity_store_unavailable").slice(0, 80),
      });
    }
    await store.audit(who.id, batch.id, "scheduled_batch_returned_to_review", { scheduleRevision: revision });
  } else if (input.action === "cancel") {
    if (["completed", "partial_failure", "drafts_ready", "canceled"].includes(batch.status))
      throw httpError(409, "This batch is already finished and cannot be discarded.",
        "batch_already_finished");
    const discard = input.discardScheduled === true;
    if (discard) {
      const untouched = ["scheduled", "schedule_held"].includes(batch.status) && !batch.sentCount
        && (await store.listMessages(who.id, batch.id)).every(m =>
          ["scheduled_pending", "schedule_held"].includes(m.state) && !m.graphMessageId &&
          !m.sentUtc && !m.submittedUtc && !m.sendIntentUtc);
      if (!untouched) throw httpError(409, "Batch activity changed. Refresh History and check recipients before canceling.");
    }
    const now = new Date().toISOString();
    await store.patchBatch(who.id, batch.id, { status: "canceled", canceledUtc: now,
      ...(discard ? { discardedUtc: now, followUpDays: 0 } : {}) }, batch.etag);
    const messages = await store.listMessages(who.id, batch.id);
    for (const m of messages.filter((x) => !["sent", "submitted"].includes(x.state)))
      await store.patchMessage(who.id, batch.id, m.id, { state: "canceled", leaseUntilUtc: "" }, m.etag);
    // Future untouched days are safe to return immediately. Today's allocation
    // stays conservative because a worker may already have crossed the final
    // pre-send boundary when cancellation won the batch ETag race.
    await releaseCapacity(batch, messages, false).catch(() => ({ released: 0 }));
    await store.audit(who.id, batch.id, "remaining_canceled", { discarded: discard });
  } else if (input.action === "resume") {
    if (batch.status !== "paused") throw httpError(409, "This batch is not paused.");
    if (batch.mode !== "send") throw httpError(409, "Only a direct-send batch can resume.");
    const messages = await store.listMessages(who.id, batch.id);
    const {hardBounceCount,domainWarning}=core.bounceSummary(messages);
    if (hardBounceCount && input.reviewedHardBounces !== hardBounceCount)
      throw httpError(409, "The bounce count changed. Reopen the batch and review the latest addresses before resuming.");
    await store.patchBatch(who.id, batch.id, { status:"sending", pausedUtc:"", pauseReason:"",
      warningMessage:"", warningLevel:"normal", reviewedHardBounces:hardBounceCount, hardBounceCount, domainWarning }, batch.etag);
    for (const m of messages) {
      if (m.handledManuallyUtc || m.retryBatchId) continue;
      if (!["draft_ready", "send_scheduled"].includes(m.state)) continue;
      if (m.state === "draft_ready") await store.patchMessage(who.id, batch.id, m.id, { state: "send_scheduled" }, m.etag);
      await enqueue({ kind: "send", userId: who.id, batchId: batch.id, messageId: m.id });
    }
    await store.audit(who.id, batch.id, "remaining_resumed", {reviewedHardBounces:hardBounceCount});
    await require("../email-worker/index").refreshBatch(who.id,batch.id,{store,core});
  } else throw httpError(400, "Unknown batch control action.");
  return getBatchDetail(who, batch.id);
}

// One place decides how large an attachment may be, so the upload screen and
// the send-time validator cannot disagree about it.
const attachmentLimit = () => core.config().maxAttachmentBytes;

module.exports = {
  checkRecipients, previewMaterials, rememberedCopies,
  listBatchSummaries,
  senderHealth, catalog, capacityPlan, createTemplateTest, createBatch, updateCommon, updateMessage, updateMessageCc,
  validateBatch, removeRecipient,
  approve, preflightScheduled, getBatchDetail, control, enqueue, httpError, attachmentLimit,
  followUpCandidates, createFollowUp, identityPresentationRefresh };
