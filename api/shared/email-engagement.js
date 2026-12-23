"use strict";

/* What is happening with this advisor right now, and who should a rep work next.
 *
 * WHY A PROJECTION AND NOT A QUERY
 * --------------------------------
 * The activity log is the truth, and it is the wrong shape for a dashboard.
 * Answering "who needs attention" from raw events means reading every event for
 * every advisor a rep has ever touched, on every render, in a store with no
 * joins and no aggregation. So the events are folded into one row per
 * (rep, advisor) and the screens read that.
 *
 * It is a CACHE, not a second source of truth. Everything here is recomputed
 * from activity rows by fold(), and rebuild() throws a rep's whole projection
 * away and regenerates it -- which is both the repair path and how the audit
 * proves the cache has not drifted from the log.
 *
 * WHAT IT DELIBERATELY DOES NOT MEASURE
 * -------------------------------------
 * Not volume. "117 emails sent this week" is the number that makes a dashboard
 * look busy and makes a rep behave worse -- it rewards sending, which is the
 * behaviour the 25/day limits already exist to restrain. The queue is built
 * from explicit commitments and operational exceptions. Ordinary replies stay
 * in Outlook and on the advisor timeline; promoting each one here duplicates
 * the inbox and turns useful notices into noise.
 *
 * Reply state is still projected because it drives campaign follow-up
 * exclusions and the relationship timeline. It simply is not, by itself, a
 * notification.
 */

const store = require("./email-store");
const core = require("./email-core");

/* Ordered. `index` is what a caller compares -- a reply that has been reviewed
 * must never fall back to `new` because the sweep saw a later message on the
 * same thread. */
const REPLY_STATES = ["none", "new", "reviewed", "follow_up", "scheduled", "done"];
const stateIndex = (value) => Math.max(0, REPLY_STATES.indexOf(String(value || "none")));

/* What is allowed to become an in-app notification, most urgent first. */
const REASONS = [
  { key: "mailbox_reconnect", label: "Microsoft 365 reconnect required" },
  { key: "mailbox_sync_failed", label: "Mailbox activity tracking needs attention" },
  { key: "batch_delivery_warning", label: "Email batch paused — delivery problems" },
  { key: "batch_schedule_changed", label: "Scheduled email content or recipients changed" },
  { key: "batch_held",    label: "Email batch held — review required" },
  { key: "batch_followup_due", label: "Campaign follow-up due" },
  { key: "reply_followup", label: "Follow-up needed" },
  { key: "due",           label: "Follow-up due" },
];
const REASON_RANK = new Map(REASONS.map((r, i) => [r.key, i]));

/* The server owns the verbs as well as the reasons.  Clients keep a matching
 * fallback for a staggered static/API deployment, but once this field is
 * present they must render only these keys. In particular, `done` cannot
 * resolve a time-derived due row, and operational exceptions cannot acquire an
 * advisor action merely because an older client knows that verb. */
const ACTIONS_BY_REASON = Object.freeze({
  mailbox_reconnect: ["reconnect_mailbox"],
  mailbox_sync_failed: [],
  batch_delivery_warning: ["open_batch"],
  batch_schedule_changed: ["open_batch"],
  batch_held: ["open_batch"],
  batch_followup_due: ["review_follow_up"],
  reply_followup: ["follow_up", "done", "snooze"],
  due: ["follow_up", "snooze"],
});

const DAY = 24 * 3600 * 1000;
const QUIET_DAYS = Number(process.env.ENGAGEMENT_QUIET_DAYS || 30);

function newest(a, b) {
  return String(a || "") > String(b || "") ? String(a || "") : String(b || "");
}

/* Fold one advisor's activity into a single state.
 *
 * `previous` carries the rep's own decisions -- replyState, nextActionAt -- which
 * are NOT derivable from mail and must survive a rebuild. Everything else is
 * recomputed, so a projection can always be regenerated from the log.
 */
function fold(entries, previous = {}) {
  const state = {
    lastOutboundAt: "", lastInboundAt: "", lastReplyAt: "", lastActivityAt: "",
    lastCurrentActivityAt: "",
    outbound30d: 0, inbound30d: 0,
    hasBounce: false, everReplied: false,
    replyState: String(previous.replyState || "none"),
    nextActionAt: String(previous.nextActionAt || ""),
    nextActionType: String(previous.nextActionType || ""),
    advisorEmail: String(previous.advisorEmail || ""),
    /* CARRIED FORWARD, and the omission was a real bug.
     *
     * fold() consulted previous.actedAt to decide whether a reply was already
     * dealt with, and then did not return it. putEngagement() replaced the
     * stored row with what fold() produced, so actedAt was deleted on every
     * refresh -- and the next sweep, finding no record that anybody had acted,
     * put a handled reply back at the top of the queue as new.
     *
     * It is the rep's decision, not a derived value, so it belongs with
     * replyState and nextActionAt in the set that survives a rebuild.
     */
    actedAt: String(previous.actedAt || ""),
    // Same class as actedAt: rep decisions the log cannot re-derive.
    snoozedUntilUtc: String(previous.snoozedUntilUtc || ""),
    bounceDismissed: !!previous.bounceDismissed,
    // Persist the legacy entity timestamp as a fixed boundary on its first
    // new-code fold. Otherwise every later projection refresh would move
    // updatedUtc and could hide a delayed bounce whose event time is older.
    bounceDismissedAt: String(previous.bounceDismissedAt
      || (previous.bounceDismissed ? previous.updatedUtc : "") || ""),
    // A fixed import boundary is a quiet-work baseline, not a fabricated rep
    // action. It prevents an eight-month-old imported relationship from
    // becoming quiet_warm on the morning it is first discovered.
    historySeedBeforeUtc: String(previous.historySeedBeforeUtc || ""),
  };
  const cutoff = new Date(Date.now() - 30 * DAY).toISOString();
  let newestEmailAt = "";
  let newestBounceAt = "";
  let newestActionableReplyAt = "";

  for (const e of entries) {
    const at = String(e.occurredAt || "");
    // Strictly before: mail exactly on the watermark belongs to the current
    // side. Both fields live on the event so a later backfill cannot reclassify
    // a previously-current duplicate.
    const historical = e.historicalImport === true && !!String(e.seedBeforeUtc || "")
      && at < String(e.seedBeforeUtc || "");
    if (historical) state.historySeedBeforeUtc = newest(
      state.historySeedBeforeUtc, e.seedBeforeUtc);
    else state.lastCurrentActivityAt = newest(state.lastCurrentActivityAt, at);
    state.lastActivityAt = newest(state.lastActivityAt, at);

    /* The address on the LATEST row, whichever direction it was.
     *
     * An unconditional overwrite left whichever row happened to come last in
     * the iteration -- and rows arrive newest-first, so that was the OLDEST
     * address. A follow-up would then have gone to an address the advisor may
     * have left years ago, which is a message that silently reaches nobody.
     */
    if (e.advisorEmail && at >= newestEmailAt) {
      newestEmailAt = at;
      state.advisorEmail = e.advisorEmail;
    }

    if (e.direction === "outbound") {
      state.lastOutboundAt = newest(state.lastOutboundAt, at);
      if (at >= cutoff) state.outbound30d++;
      continue;
    }
    state.lastInboundAt = newest(state.lastInboundAt, at);
    if (at >= cutoff) state.inbound30d++;

    if (e.classification === "bounce") {
      // Imported delivery failures describe history; acting on them now would
      // surface address work whose context may be years gone.
      if (!historical) {
        state.hasBounce = true;
        newestBounceAt = newest(newestBounceAt, at);
      }
      continue;
    }
    // An out-of-office is inbound mail and is NOT a reply. Counting it would
    // put an away message at the top of a rep's morning queue, and the first
    // time that happened they would stop trusting the queue.
    if (e.classification !== "reply") continue;

    state.everReplied = true;
    state.lastReplyAt = newest(state.lastReplyAt, at);
    if (!historical) newestActionableReplyAt = newest(newestActionableReplyAt, at);
  }

  /* A NEW reply only moves the state forward, never back.
   *
   * If a rep has already reviewed this conversation, a later message on it does
   * not undo that. But a genuinely newer reply than the one they reviewed does
   * deserve their attention again -- so the comparison is against when they
   * last acted, not against the state alone. */
  if (newestActionableReplyAt) {
    const actedAt = String(previous.actedAt || "");
    const unseen = !actedAt || newestActionableReplyAt > actedAt;
    if (unseen) {
      state.replyState = "new";
    } else if (stateIndex(state.replyState) === 0) {
      /* Seen, but never given a state. REVIEWED, not new.
       *
       * This used to say "new", which made actedAt unable to suppress anything
       * whose state was still `none` -- and that is precisely the shape a
       * BACKFILL produces: a real reply from eight months ago, stamped as
       * already accounted for, with no state because nobody ever touched it.
       * Every one of them would have arrived in the morning queue as work
       * somebody had failed to do.
       *
       * "There is a reply, so it must at least be new" was the intuition, and
       * it is wrong the moment something else has told us the reply is already
       * accounted for.
       */
      state.replyState = "reviewed";
    }
  } else if (state.lastReplyAt && stateIndex(state.replyState) === 0) {
    // Historical replies still establish that this is a warm relationship,
    // but they arrive accounted for rather than as unfinished work.
    state.replyState = "reviewed";
  }

  /* A dismissal acknowledges one observed bounce, not every future bounce.
   *
   * bounceDismissedAt is deliberately separate from actedAt: the latter means a
   * rep handled a REPLY, and reusing it here could make an unread reply look
   * reviewed. Existing boolean-only rows fall back to updatedUtc, which every
   * stored entity already has. A bounce newer than the decision reopens address
   * work on the next fold. */
  if (state.bounceDismissed && newestBounceAt) {
    const dismissedAt = state.bounceDismissedAt;
    if (dismissedAt && newestBounceAt > dismissedAt) state.bounceDismissed = false;
  }
  return state;
}

/* Why this advisor is worth a rep's time, or null.
 *
 * Returns ONE reason -- the most urgent -- rather than a list. A queue that
 * shows a person three times is a queue a rep stops reading. */
function reason(state, now = Date.now()) {
  /* A snooze silences everything until it expires.
   *
   * Checked FIRST, and it has to be: a rep who says "not now" about a reply
   * means about the reply, and a snooze that only suppressed the weaker reasons
   * would leave the row exactly where it was. When it expires the row returns
   * as `due`, which is the point -- "not now" is not "never".
   */
  const snoozed = state.snoozedUntilUtc && new Date(state.snoozedUntilUtc).getTime() > now;
  if (snoozed) return null;

  if (state.replyState === "new" && state.lastReplyAt) return "reply_new";
  if (state.replyState === "follow_up") return "reply_followup";
  /* A bounce stays in the queue until somebody FIXES the address, because that
   * is the only thing that resolves it -- and `Done` must not clear it, or the
   * row would vanish with a dead address still on file. Dismissing it is what
   * `dismissed` is for: an explicit statement that the address is as good as it
   * is going to get.
   *
   * It also precedes `due`. Snoozing a bounce temporarily hides address work;
   * when the snooze expires it is still address work, not permission to offer a
   * follow-up to an address known to be bad.
   */
  if (state.hasBounce && !state.bounceDismissed) return "bounced";
  if (state.nextActionAt && new Date(state.nextActionAt).getTime() <= now) return "due";
  /* Warm means they have answered us at some point. Somebody who has NEVER
   * replied going quiet is not a lapse -- it is the ordinary state of cold
   * outreach, and putting it in the queue would bury the real signals under
   * every advisor who ever ignored an email.
   *
   * `done` is deliberately NOT excluded. A conversation a rep finished three
   * months ago is exactly the warm relationship worth reviving; excluding it
   * would mean every advisor we ever successfully spoke to silently left the
   * queue forever, which is the opposite of what a book of relationships needs.
   * Recent activity of any kind resets the clock, so acting on it removes it.
   */
  const quietBaseline = newest(state.lastActivityAt, state.historySeedBeforeUtc);
  if (state.everReplied && quietBaseline
      && now - new Date(quietBaseline).getTime() > QUIET_DAYS * DAY) return "quiet_warm";
  return null;
}

/* Sort key. LOWER is more urgent, and the list is sorted ascending.
 *
 * Reason dominates: a reply outranks a quiet contact however long that contact
 * has been quiet, because answering somebody who answered you is always the
 * better use of the next ten minutes. Within one reason, subtracting age puts
 * the longest-waiting first -- that is the one most at risk of being forgotten.
 *
 * The 1e15 multiplier is larger than any plausible age in milliseconds
 * (~31,700 years), so age can never promote an entry past a more urgent reason.
 */
function rank(entry, now = Date.now()) {
  const byReason = REASON_RANK.has(entry.reason) ? REASON_RANK.get(entry.reason) : 99;
  const age = entry.lastActivityAt ? now - new Date(entry.lastActivityAt).getTime() : 0;
  return byReason * 1e15 - age;
}

const PROJECTION_WRITE_ATTEMPTS = 5;

/* Recompute one advisor's state for one rep, from the log.
 *
 * A projection write contains the rep's decisions as well as fields derived
 * from mail.  It therefore cannot be an unconditional Merge: a refresh that
 * read `new` just before the rep marked the reply reviewed would otherwise put
 * `new` back after their click.  putEngagementProjection() creates when the row
 * is absent and conditionally updates the ETag it was folded from when present.
 * A conflict means somebody changed either the decision or the projection, so
 * reread BOTH inputs and fold again rather than replaying the stale result.
 */
async function refresh(userId, advisorCrd, deps = {}) {
  const st = deps.store || store;
  let conflict = null;

  for (let attempt = 0; attempt < PROJECTION_WRITE_ATTEMPTS; attempt++) {
    const rows = st.listActivityForUser
      ? await st.listActivityForUser(advisorCrd, userId)
      : await st.listActivity(advisorCrd);
    const mine = rows.filter((r) => String(r.userId || "") === String(userId));
    const current = await st.getEngagement(userId, advisorCrd);
    const previous = current || {};
    const folded = fold(mine, previous);

    try {
      return await st.putEngagementProjection(userId, advisorCrd, folded,
        current ? current.etag : undefined);
    } catch (err) {
      if (![409, 412].includes(Number(err && err.statusCode))) throw err;
      conflict = err;
    }
  }

  // The durable repair path will retry this refresh later.  Returning a stale
  // fold would be worse than reporting the conflict because it could silently
  // undo a rep's work.
  throw conflict;
}

/* Inline callers and the timer share the same acknowledgement protocol. The
 * projection may be safely written even when the marker goes stale; the stale
 * ETag then refuses deletion and guarantees a second fold sees the new event. */
async function refreshDirty(marker, deps = {}) {
  const st = deps.store || store;
  if (!marker || !marker.userId || !marker.advisorCrd || !marker.etag) {
    const err = new Error("A dirty engagement marker with an ETag is required.");
    err.statusCode = 400;
    err.code = "engagement_marker_required";
    throw err;
  }
  const projection = await refresh(marker.userId, marker.advisorCrd, { ...deps, store: st });
  const acknowledged = await st.ackEngagementDirty(marker);
  return { projection, acknowledged };
}

/* One definition of mailbox health for the status screen AND the badge.
 * Keeping this on the server prevents the desk and Field clients from deciding
 * differently whether a stalled watermark is important. A declared backfill
 * may be hours behind and still healthy; a failed or stalled live sweep is an
 * operational exception a rep needs to know about. */
function replySweepHealth(connection = {}, state = {}, now = Date.now()) {
  const st = state || {};
  const lastError = String(st.lastError || "");
  const legacyBacklog = lastError === "more waiting" || lastError === "window truncated";
  const consecutiveFailures = Number(st.consecutiveFailures || 0);
  const catchingUp = !!st.backfillUntilUtc || Number(st.truncatedRuns || 0) > 0 || legacyBacklog;
  const needsReconnect = !!connection.needsReconnect;
  const failed = !needsReconnect && (consecutiveFailures > 0 || (!!lastError && !legacyBacklog));
  const lastOkMs = Date.parse(String(st.lastOkUtc || ""));
  const watermarkMs = Date.parse(String(st.watermarkUtc || ""));
  const neverRun = !Number.isFinite(lastOkMs) || !Number.isFinite(watermarkMs);
  // The cursor is the last message handled, even after a complete scan.
  // A quiet mailbox can return the same message on every overlapping read.
  const stale = !neverRun && now - lastOkMs > 60 * 60 * 1000;

  let ingestionStatus = "healthy";
  if (needsReconnect) ingestionStatus = "reconnect_required";
  else if (failed) ingestionStatus = "failed";
  else if (neverRun) ingestionStatus = "never_run";
  else if (catchingUp) ingestionStatus = "catching_up";
  else if (stale) ingestionStatus = "stale";
  return { ingestionStatus,
    ingestionHealthy: !needsReconnect && !failed && !neverRun && (!stale || catchingUp),
    catchingUp, hasError: needsReconnect || failed };
}

async function mailboxAttention(userId, deps = {}) {
  const st = deps.store || store;
  if ((typeof st.getConnection !== "function" && typeof st.listConnections !== "function")
      || typeof st.getSweepState !== "function") return [];
  try {
    if(deps.adminOverview && typeof st.listConnections==="function"){
      const rows=await st.listConnections();
      const alerts=await Promise.all(rows.map(connection=>mailboxAttention(userId,
        {...deps,adminOverview:false,connection})));
      return alerts.flat();
    }
    const connection = deps.connection || (typeof st.getConnection === "function"
      ? await st.getConnection(userId)
      : (await st.listConnections()).find((row) => String(row.userId) === String(userId)));
    if (!connection) return [];
    const state = await st.getSweepState(connection.userId || userId, "reply") || {};
    const health = replySweepHealth(connection, state, deps.now || Date.now());
    if (!["reconnect_required", "failed", "stale"].includes(health.ingestionStatus)) return [];
    const reconnect = health.ingestionStatus === "reconnect_required";
    // Only the mailbox owner can reconnect. Operational failures get another
    // scheduled attempt before appearing in the administrators' notifications.
    if(reconnect && connection.userId && String(connection.userId)!==String(userId))return [];
    const failures=Number(state.consecutiveFailures||0);
    const delayed=(deps.now||Date.now())-Date.parse(state.lastOkUtc)>3600000;
    if(!reconnect && (!deps.isAdmin || (failures<2 && !delayed)))return [];
    return [{ kind: "account", mailbox: connection.mailbox || "Microsoft 365",
      reason: reconnect ? "mailbox_reconnect" : "mailbox_sync_failed",
      reasonLabel: reconnect ? "Microsoft 365 reconnect required"
        : health.ingestionStatus === "stale" ? "Mailbox activity tracking is behind"
          : "Mailbox activity tracking failed",
      detail: reconnect
        ? "Reconnect to restore reply tracking and scheduled email safety checks."
        : (failures>=2 ? failures+" consecutive mailbox checks failed." : "No successful mailbox check in over an hour.")
          +" Checks run every 15 minutes. Check the email-reply-sweep function if this continues.",
      actions: [...ACTIONS_BY_REASON[reconnect ? "mailbox_reconnect" : "mailbox_sync_failed"]],
      lastActivityAt: state.lastOkUtc || state.updatedUtc || "" }];
  } catch (_) {
    // The queue still contains durable campaign/follow-up work when this
    // separate diagnostic read is unavailable. The status readout will say it
    // is unavailable instead of turning the whole queue into a 500 response.
    return [];
  }
}

async function batchAttention(userId, deps = {}) {
  const st = deps.store || store;
  const policy = deps.core || core;
  const now = deps.now || Date.now();
  if (typeof st.listBatches !== "function") return [];
  const batches = await st.listBatches(userId, 200, true);
  const out = [];

  for (const batch of batches) {
    const status = String(batch.status || "");
    const health = policy.campaignHealth(Number(batch.sentCount) || 0,
      Number(batch.hardBounceCount) || 0);
    if(batch.materialHoldUtc && batch.mode==="send") out.push({kind:"batch",batchId:batch.id,
      batchName:batch.name||"Email batch",reason:"attachment_unavailable",reasonLabel:"Attachment unavailable",
      detail:"Affected emails were stopped. Review recipients in History before preparing another send.",
      actions:["review"],lastActivityAt:batch.materialHoldUtc});
    if (status === "paused") {
      out.push({ kind: "batch", batchId: batch.id, batchName: batch.name || "Email batch",
        reason: "batch_delivery_warning", reasonLabel: "Email batch paused",
        detail: batch.pauseReason==="manual" ? "Paused manually. Review remaining recipients before resuming."
          : batch.warningMessage || health.reason || "Review the batch before resuming.",
        actions: [...ACTIONS_BY_REASON.batch_delivery_warning],
        lastActivityAt: batch.pausedUtc || batch.updatedUtc || batch.createdUtc || "" });
      continue;
    }
    if (["held", "needs_review", "schedule_held", "action_required"].includes(status)) {
      const scheduleChanged = status === "schedule_held" && ["schedule_template_changed",
        "schedule_validation_changed", "schedule_recipient_suppressed",
        "schedule_allowlist_changed"].includes(String(batch.scheduleHoldCode || ""));
      const reasonKey = scheduleChanged ? "batch_schedule_changed" : "batch_held";
      out.push({ kind: "batch", batchId: batch.id, batchName: batch.name || "Email batch",
        reason: reasonKey, reasonLabel: scheduleChanged
          ? "Scheduled email content or recipients changed — review required"
          : status === "action_required" ? "Email batch stopped — reconnect required"
            : "Email batch held — review required",
        detail: batch.scheduleHoldMessage || batch.warningMessage || "",
        actions: [...ACTIONS_BY_REASON[reasonKey]],
        lastActivityAt: batch.scheduleHeldUtc || batch.updatedUtc || batch.createdUtc || "" });
      continue;
    }

    const days = Number(batch.followUpDays) || 0;
    if (status !== "completed" || batch.mode !== "send" || batch.parentBatchId
        || batch.followUpSentUtc || days < 1) continue;

    let messages;
    try { messages = await st.listMessages(userId, batch.id); } catch (_) { continue; }
    const sentTimes = messages
      .filter((message) => ["sent", "submitted"].includes(String(message.state || "")))
      .map((message) => Date.parse(String(message.submittedUtc || "")))
      .filter(Number.isFinite);
    if (!sentTimes.length) continue;
    // A multi-day campaign becomes due after its LAST delivery, not its first.
    // Otherwise the reminder can appear while the tail of the original batch
    // is still reaching advisors.
    const dueMs = Math.max(...sentTimes) + days * DAY;
    if (dueMs > now) continue;
    out.push({ kind: "batch", batchId: batch.id, batchName: batch.name || "Email batch",
      reason: "batch_followup_due", reasonLabel: "Campaign follow-up due",
      actions: [...ACTIONS_BY_REASON.batch_followup_due],
      dueAt: new Date(dueMs).toISOString(), lastActivityAt: new Date(dueMs).toISOString() });
  }
  return out;
}

/* The attention queue: explicit follow-ups, delivery problems and campaign
 * commitments. Ordinary replies and automatically inferred quiet contacts are
 * intentionally absent; Outlook and relationship filters own those jobs. */
async function queue(userId, deps = {}) {
  const st = deps.store || store;
  const now = deps.now || Date.now();
  const rows = await st.listEngagement(userId);
  const out = [];
  for (const row of rows) {
    let why = reason(row, now);
    // Snooze is an explicit promise to revisit.  Once its date arrives it is a
    // due follow-up even if the underlying reply remains unread in Outlook.
    if (why === "reply_new" && row.nextActionAt
        && new Date(row.nextActionAt).getTime() <= now) why = "due";
    if (!why || ["reply_new", "quiet_warm", "bounced"].includes(why)) continue;
    out.push({
      advisorCrd: row.advisorCrd || row.rowKey,
      advisorEmail: row.advisorEmail || "",
      reason: why,
      reasonLabel: (REASONS.find((r) => r.key === why) || {}).label || why,
      actions: [...(ACTIONS_BY_REASON[why] || [])],
      replyState: row.replyState || "none",
      lastReplyAt: row.lastReplyAt || "",
      lastActivityAt: row.lastActivityAt || "",
      lastOutboundAt: row.lastOutboundAt || "",
      nextActionAt: row.nextActionAt || "",
    });
  }
  out.push(...await mailboxAttention(userId, { ...deps, store: st, now }));
  out.push(...await batchAttention(userId, { ...deps, store: st, now }));
  out.sort((a, b) => rank(a, now) - rank(b, now));

  const counts = {};
  for (const r of REASONS) counts[r.key] = out.filter((x) => x.reason === r.key).length;
  return { entries: out, count: out.length, counts, reasons: REASONS };
}

/* Return only per-advisor dates from the signed-in rep's projection.
 * The reply timestamp excludes automated responses and delivery failures. */
async function activitySummary(userId, deps = {}) {
  const st = deps.store || store;
  const rows = await st.listEngagement(userId);
  const timestamps = field => rows
    .map(row => [String(row.advisorCrd || row.rowKey || ""), String(row[field] || "")])
    .filter(([crd, at]) => crd && at);
  return {
    generatedUtc: new Date().toISOString(),
    entries: timestamps("lastOutboundAt"),
    replyEntries: timestamps("lastReplyAt"),
  };
}

/* The same overlay across every rep: each advisor's latest outbound email from
 * anyone on the team, and whose mailbox it came from.
 *
 * Dates and rep addresses only -- never subject, content or advisor address. That is
 * no more than the shared timeline already shows about a colleague's mail.
 * Advisors who are our own people are left out, as they are on the timeline:
 * when reps email each other is nobody else's business. */
async function teamActivitySummary(deps = {}) {
  const st = deps.store || store;
  const ad = deps.advisors || require("./advisor-lookup");
  const [rows, connections] = await Promise.all([st.listTeamLastOutbound(), st.listConnections()]);
  // The rep's mailbox address, which is also what the call log records.
  const names = new Map(connections.map((c) => [String(c.userId), String(c.mailbox || "")]));
  const latest = new Map();
  for (const row of rows) {
    const crd = String(row.advisorCrd || row.rowKey || "");
    const at = String(row.lastOutboundAt || "");
    if (!crd || !at) continue;
    const seen = latest.get(crd);
    if (!seen || at > seen.at) latest.set(crd, { at, userId: String(row.partitionKey || "") });
  }
  // Loaded once for the whole summary. An unavailable lookup keeps every row,
  // as the timeline does, rather than retrying the download per advisor.
  let internal = new Set();
  try { internal = (await ad.load()).internalCrds || internal; } catch { /* keep all */ }
  const entries = [];
  for (const [crd, { at, userId }] of latest)
    if (!internal.has(crd)) entries.push([crd, at, names.get(userId) || ""]);
  return { generatedUtc: new Date().toISOString(), entries };
}

/* Throw a rep's whole projection away and regenerate it from the log.
 *
 * The repair path, and the proof that this really is a cache. Anything the log
 * can explain is recomputed; the rep's own decisions -- replyState, actedAt,
 * nextActionAt -- are carried across, because no amount of mail can tell you
 * that somebody decided they had dealt with something.
 *
 * Returns what changed, so a caller (or the audit) can see drift rather than
 * merely fixing it silently.
 */
async function rebuild(userId, deps = {}) {
  const st = deps.store || store;
  const rows = await st.listEngagement(userId);
  const changed = [];
  for (const row of rows) {
    const crd = String(row.advisorCrd || row.rowKey || "");
    if (!crd) continue;
    const before = { ...row };
    const after = await refresh(userId, crd, deps);
    for (const key of ["lastOutboundAt", "lastInboundAt", "lastReplyAt", "lastActivityAt",
                       "hasBounce", "everReplied", "advisorEmail"]) {
      if (String(before[key] ?? "") !== String(after[key] ?? "")) {
        changed.push({ crd, key, before: before[key], after: after[key] });
        break;
      }
    }
  }
  return { advisors: rows.length, changed };
}

/* Put somebody out of the queue until a date, without pretending they are done.
 *
 * THE GAP THIS FILLS: `nextActionAt`, `scheduled` and the "Follow-up due"
 * reason all existed in the model with no way to set any of them, so that
 * reason could never fire and a `quiet_warm` row could not be dismissed at all
 * -- `Done` does not clear it, by design, because a finished conversation is
 * exactly what should resurface later.
 *
 * Snoozing is the missing verb. It answers "not now" without asserting "never",
 * which is the honest thing a rep usually means.
 */
async function snooze(userId, advisorCrd, days, deps = {}) {
  const st = deps.store || store;
  const span = Number(days);
  if (!Number.isFinite(span) || span < 1 || span > 365) {
    const err = new Error("Snooze must be between 1 and 365 days.");
    err.statusCode = 400;
    throw err;
  }
  return st.putEngagement(userId, advisorCrd, {
    nextActionAt: new Date(Date.now() + span * DAY).toISOString(),
    nextActionType: "follow_up",
    // Stamped so a reply already seen does not immediately re-open the row the
    // moment it is snoozed.
    actedAt: new Date().toISOString(),
    snoozedUntilUtc: new Date(Date.now() + span * DAY).toISOString(),
  });
}

/* A rep marking where they have got to.
 *
 * `actedAt` is stamped here rather than derived, and it is what stops a
 * reviewed conversation reappearing as new on the next sweep. */
async function setReplyState(userId, advisorCrd, next, deps = {}) {
  const st = deps.store || store;
  if (!REPLY_STATES.includes(String(next))) {
    const err = new Error(`Unknown reply state "${next}".`);
    err.statusCode = 400;
    throw err;
  }
  return st.putEngagement(userId, advisorCrd, {
    replyState: String(next), actedAt: new Date().toISOString(),
  });
}

async function dismissBounce(userId, advisorCrd, deps = {}) {
  const st = deps.store || store;
  return st.putEngagement(userId, advisorCrd, {
    bounceDismissed: true,
    bounceDismissedAt: new Date().toISOString(),
  });
}

/* A successful reply/follow-up completes the action the queue asked for.
 * These are deliberately partial Merge fields: carrying a previously-read
 * projection through this write could restore stale derived mail state. */
async function completeOutbound(userId, advisorCrd, deps = {}) {
  const st = deps.store || store;
  if (!String(advisorCrd || "")) {
    const err = new Error("advisor CRD is required.");
    err.statusCode = 400;
    throw err;
  }
  return st.putEngagement(userId, advisorCrd, {
    replyState: "done",
    // A durable finalizer may run more than once. Reuse the canonical Graph
    // sent time so a bookkeeping retry cannot keep moving the business clock.
    actedAt: deps.actedAt || new Date().toISOString(),
    nextActionAt: "",
    nextActionType: "",
    snoozedUntilUtc: "",
  });
}

module.exports = { fold, reason, rank, refresh, refreshDirty, rebuild, queue, activitySummary, teamActivitySummary, setReplyState,
                   snooze, dismissBounce, completeOutbound, batchAttention,
                   mailboxAttention, replySweepHealth,
                   REPLY_STATES, REASONS, ACTIONS_BY_REASON, stateIndex };
