/* Dial — the call queue, the session, and the disposition log.
 *
 * Shared by index.html and field.html deliberately. The desktop panel and the
 * field sheet already duplicate phone-kind labels and owner warnings, and that
 * duplication is scheduled to drift; the dialer is not going to add a second
 * copy of "what counts as a valid outcome" on top of it.
 *
 * THE ONE THING THIS DOES NOT KNOW
 * --------------------------------
 * Whether a call happened. Clicking a tel: link hands off to GoTo or to the
 * phone's dialer and the browser gets NO callback -- not on connect, not on
 * hangup, not ever. So there is no "call in progress" state here and no timer,
 * because a timer counting up while the rep refills their coffee is a lie the
 * UI would be telling on our behalf. The rep says what happened; we record it.
 *
 * A real answer exists -- GoTo Connect publishes call events -- and it needs an
 * OAuth app, a webhook endpoint and admin consent on the GoTo tenant. Worth
 * doing once the manual version has proved it earns its keep.
 *
 * FAILURE IS LOUD, ALWAYS
 * -----------------------
 * The entire reason for /api/log is that dispositions in localStorage are one
 * browser's private scratchpad. So a failed write NEVER silently falls back to
 * local storage and NEVER advances the queue: log() rejects, the caller shows
 * the error, and the rep stays on the person they just called. Losing the
 * session's place is a much smaller harm than believing a call was recorded.
 */
(function (global) {
  "use strict";

  const API = {
    health: "/api/health",
    log: "/api/log",
    queue: "/api/queue",
    dnc: "/api/dnc",
    flags: "/api/flags",
    settings: "/api/settings",
    email: "/api/email",
  };

  // Must match MAX_QUEUE in api/shared/store.js. The server rejects overflow.
  const MAX_QUEUE = 1000;

  const AUTO_KEY = "advisorMap.autoDial.v1";

  const state = {
    ready: false,
    user: null,
    problem: "",            // non-empty means logging is unavailable, with why
    items: [],              // queue: [{crd,name,firm,phone,phoneKind,city,state,email}]
    cursor: 0,              // how far through the queue we are
    running: false,         // a session is under way (not "a call is happening")
    noEmail: new Set(),
    dnc: new Map(),         // crd -> {by, at, reason}
    flags: new Map(),       // crd -> {key, dd, scheduler, name, firmCrd, by, at}
    flagsReady: false,      // prevents a failed flag read from looking like zero labels
    flagsProblem: "",
    saving: false,
    auto: { on: false, delay: 4, announce: true },
    pending: null,          // an auto-dial counting down: {crd, name, left}
    lists: [],              // summaries: {id, name, count, cycle, updatedUtc}
    listId: "current",
    listName: "Call list",
    etag: "",               // version of the open list, for conflict detection
    cycle: 1,
    cycleStartedUtc: "",
    // crd -> {disposition, at} for THIS cycle, derived from the log. A Map
    // rather than a Set because going back to someone has to be able to say
    // what was recorded, not merely that something was.
    done: new Map(),
    trail: [],              // crds left behind this session, for Back
    defaultId: "current",
    // Per-rep preferences, read once at load. Server-side rather than
    // localStorage because a default that differs between the desk and the
    // phone is not a default -- it is two settings sharing a name.
    settings: {},
    settingsFeatures: {},
    // The immutable static-data build which authorized a saved telephone
    // route. Each view supplies its generated DATA_VERSION. Queue rows from a
    // different build (and pre-proof legacy rows) remain useful as lists, but
    // cannot produce a tel: link until the view reconciles them with current
    // contact data.
    contactRouteVersion: "",
  };

  const listeners = [];
  const emit = () => listeners.forEach((fn) => { try { fn(state); } catch {} });

  async function call(url, opts) {
    const r = await fetch(url, {
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      ...opts,
    });
    // An expired Entra session does NOT arrive as a 401 here. The site's
    // responseOverrides turn 401 into a 302 to the login page so that a browser
    // navigating to a stale tab is signed back in -- and fetch follows
    // redirects, so a dead session returns 200 with a page of HTML. Parsed
    // loosely that looks like a successful empty write, which would mean a rep
    // logging an afternoon of calls into a login screen.
    //
    // So the content type is the check, not the status code.
    const ctype = r.headers.get("Content-Type") || "";
    if (r.ok && !ctype.includes("json")) {
      const err = new Error("Your sign-in expired. Reload the page to sign in " +
                            "again — nothing was saved.");
      err.status = 401;
      throw err;
    }
    let body = null;
    try { body = await r.json(); } catch { /* empty or not JSON */ }
    if (!r.ok) {
      // 401 on this app means the Entra session expired mid-session, which is
      // worth naming precisely -- it is fixed by reloading, not by retrying.
      const msg = r.status === 401
        ? "Your sign-in expired. Reload the page to continue."
        : (body && body.error) || `Request failed (${r.status}).`;
      const err = new Error(msg);
      err.status = r.status;
      throw err;
    }
    return body || {};
  }

  /* ---------- start-up ---------------------------------------------------- */
  // Checked at load rather than at the moment a button is pressed. A rep who
  // works a list for an hour and then discovers nothing was saved has lost the
  // hour; one who is told at the top has lost nothing.
  /* ---------- preferences --------------------------------------------------
   * Never fatal. A failed read costs the rep an opening view, not a record, so
   * every path here degrades to "no preferences set" rather than to an error
   * the rep has to dismiss before they can work.
   */
  async function loadSettings() {
    try {
      const d = await call(API.settings);
      state.settings = d.settings || {};
      state.settingsFeatures = d.features || {};
    } catch { state.settings = {}; state.settingsFeatures = {}; }
    // Auto-dial moves from localStorage to the account when a stored value
    // exists. Per-device was never a decision anybody made; it was where the
    // first version happened to put it.
    const s = state.settings;
    if (s.autoDialOn !== undefined) {
      state.auto = {
        on: s.autoDialOn === "1",
        delay: Math.min(AUTO_MAX, Math.max(AUTO_MIN, Number(s.autoDialDelay) || 4)),
        announce: s.autoDialAnnounce !== "0",
      };
    }
    emit();
    return state.settings;
  }

  async function saveSettings(patch) {
    // Written through OPTIMISTICALLY so the UI reflects the choice at once,
    // then corrected from the server's own reply -- which is authoritative
    // about what it actually stored, including the keys it dropped.
    const previous = { ...state.settings };
    state.settings = { ...state.settings, ...patch };
    emit();
    let d;
    try {
      d = await call(API.settings, { method: "PUT", body: JSON.stringify(patch) });
    } catch (error) {
      state.settings = previous;
      emit();
      throw error;
    }
    state.settings = d.settings || {};
    state.settingsFeatures = d.features || {};
    emit();
    return state.settings;
  }

  const setting = (k, dflt) => {
    const v = state.settings[k];
    return v === undefined || v === "" ? (dflt === undefined ? "" : dflt) : v;
  };

  /* Four round trips, issued together rather than one after another.
   *
   * They used to be strictly sequential -- health, then settings, then dnc,
   * then the queue -- and each one waited for the last. On a cold Function App
   * the first request alone took 5s, and the other three queued behind it:
   * Dial.init() measured 7.5s. Nothing in the DATA required that order; only
   * two things do, and both are honoured below.
   *
   * ORDER THAT STILL MATTERS, and why:
   *
   *   settings BEFORE openList  -- preferredListId() reads settings.defaultListId,
   *                                so opening the list first would ignore the
   *                                rep's own choice and land on whatever was
   *                                most recently touched.
   *
   *   openList BEFORE prune     -- dropSuppressed() reads state.items. Pruning
   *                                an unopened list removes nobody and reports
   *                                success. See fetchDnc above.
   *
   * The do-not-call list still FAILS CLOSED. Its rejection is caught on its own
   * promise, never inside a Promise.all -- grouping them would let a queue
   * failure mask a dnc failure, or a dnc failure hide behind a queue error, and
   * an empty dnc Map means every suppression check silently passes. The app
   * would look healthy and block nobody.
   */
  async function init() {
    loadAuto();

    // Started NOW, all of them, so they share one cold start instead of paying
    // four in series. Each carries its own catch so a rejection can never
    // surface as an unhandled promise while we await the others in order.
    const healthP = call(API.health);
    const settingsP = loadSettings().catch(() => {});
    const dncP = fetchDnc();
    const listsP = loadLists();
    // Sales knowledge, not a compliance guard: a failure costs a star on a card,
    // so it is caught here and never allowed to block the dialer.
    const flagsP = fetchFlags().catch(() => {});
    // Parked so a failure that we reach later is not reported as unhandled in
    // the meantime. The real outcome is read from the same promise below.
    dncP.catch(() => {});
    listsP.catch(() => {});

    try {
      const h = await healthP;
      setEmailPolicy(h.recipientEligibility);
      state.user = h.user || null;
      state.problem = (h.configured && h.storageOk)
        ? "" : (h.detail || "Call logging is unavailable.");
    } catch (e) {
      state.problem = e.message;
    }

    if (!state.problem) {
      // Neither blocks: both swallow their own failure.
      await settingsP;
      await flagsP;
      try {
        await dncP;
      } catch (e) {
        state.problem = "The do-not-call list could not be loaded, so calling "
                      + "is disabled — nobody can be checked against it. "
                      + "Reload the page. (" + e.message + ")";
      }
      // The queue is a convenience by comparison: failing to load it costs the
      // rep their list, not a call to someone who asked us never to ring again.
      if (!state.problem) {
        try {
          await listsP;
          await openList(preferredListId());
          // Only now is there a list to prune.
          await dropSuppressed();
        } catch { /* the dock shows an empty list; nothing unsafe follows */ }
      }
    }
    state.ready = true;
    emit();
    return state;
  }

  /* ---------- saved lists --------------------------------------------------
   * A rep with a territory of 15,000 does not need "who have I not called in
   * 60 days" -- that returns the territory. What makes a territory workable is
   * curation: the 148 people in it who are ranked AND reachable. So a list is
   * a saved judgement about who matters, and a CYCLE is one pass through it.
   *
   * Progress within a cycle is DERIVED from the call log rather than counted
   * here. A stored counter would be a second record of the same fact, and the
   * hand-written one is the one that goes wrong when the list is reordered,
   * added to, or worked from two devices in the same afternoon.
   */
  const ACTIVE_KEY = "advisorMap.activeList.v1";
  const sessionKey = () => `advisorMap.callSession.${state.user?.id || state.user?.name || ""}`;

  function workspaceQueue(ownerId, id) {
    const query = new URLSearchParams();
    if (ownerId) query.set("owner", ownerId);
    if (id) query.set("id", id);
    return query.size ? `${API.queue}?${query}` : API.queue;
  }

  const readList = (id, ownerId) => call(workspaceQueue(ownerId, id));
  const readLists = ownerId => call(workspaceQueue(ownerId)).then(data => data.lists || []);
  const listOwners = () => call(`${API.queue}?delegated=1`).then(data => data.owners || []);
  const readListDelegates = () => call(`${API.settings}?listDelegates=1`).then(data => data.listDelegates || "");
  const saveListDelegates = value => call(API.settings, { method:"PUT", body:JSON.stringify({ listDelegates:value }) })
    .then(data => data.listDelegates || "");

  async function updateSavedList(saved, patch, ownerId) {
    const { id, name, items, cursor, cycle, cycleStartedUtc, etag } = saved;
    const q = await call(workspaceQueue(ownerId, id), {
      method:"PUT", body:JSON.stringify({ id, name, items, cursor, cycle, cycleStartedUtc, etag, ...patch }),
    });
    syncSavedList(q, ownerId);
    return q;
  }

  function deleteSavedList(id, ownerId) {
    return call(workspaceQueue(ownerId, id), { method:"DELETE" });
  }

  async function saveNewList(name, items, ownerId, refresh=true) {
    const id = "l" + crypto.randomUUID().replace(/-/g, "");
    const saved = await call(workspaceQueue(ownerId), {
      method: "PUT",
      body: JSON.stringify({ id, name, items, cursor: 0, cycle: 1 }),
    });
    if (!ownerId && refresh) await loadLists();
    return saved;
  }

  async function loadLists() {
    const d = await call(API.queue);
    state.lists = d.lists || [];
    state.defaultId = d.defaultId || "current";
    // The directory reads state on demand. Queue pickers render on change.
    if (state.ready) emit();
    return state.lists;
  }

  // A live or paused session on this browser takes precedence over the
  // account's starting list. Progress itself comes from the shared call log.
  function savedSessionId() {
    try { return state.user ? localStorage.getItem(sessionKey()) || "" : ""; }
    catch { return ""; }
  }

  function preferredListId() {
    const session = savedSessionId();
    if (session && state.lists.some(l => l.id === session)) return session;
    const pinned = setting("defaultListId");
    if (pinned && state.lists.some((l) => l.id === pinned)) return pinned;
    let saved = "";
    try { saved = localStorage.getItem(ACTIVE_KEY) || ""; } catch {}
    if (saved && state.lists.some((l) => l.id === saved)) return saved;
    return (state.lists[0] && state.lists[0].id) || state.defaultId;
  }

  // Map queues live only in this tab. They never replace the account's
  // saved list, its cursor, or the list restored on the next page load.
  const temporaryQueues = new Map();
  const temporaryLists = () => Array.from(temporaryQueues.values(), q =>
    ({ id:q.id, name:q.name, count:q.items.length }));

  function rememberTemporary(){
    const q = temporaryQueues.get(state.listId);
    if (!q) return;
    Object.assign(q, {items:state.items, cursor:state.cursor, cycle:state.cycle,
      cycleStartedUtc:state.cycleStartedUtc, done:state.done});
    return q;
  }

  async function startTemporaryQueue(items, name){
    if (!items.length || items.length > MAX_QUEUE || state.problem || state.saving)
      throw new Error(state.problem || "The call queue is unavailable. Try again.");
    if (items.some(item => !item.crd || isDnc(item.crd) || !routeStatus(item).ok))
      throw new Error("Contact details changed. Review this group again.");
    const id = "map-" + crypto.randomUUID();
    temporaryQueues.set(id, {id, name, items, cursor:0, done:new Map(),
      cycleStartedUtc:new Date().toISOString()});
    await openList(id, {resume:false});
    return start();
  }

  async function openList(id, { resume = state.running } = {}) {
    /* A rep who switches lists while working is still working.
     *
     * running was cleared unconditionally here, which ENDED the session: the
     * call card -- the person, the phone button, the outcome buttons -- folded
     * away on every list change, and carrying on meant pressing Start again.
     * Switching lists is choosing different work, not stopping.
     *
     * Resumed only when a session was ALREADY running. It never starts one
     * that was not, so opening a list from the dock, or at boot, still lands
     * paused; and start() itself returns false when the new list has nobody
     * left to call, which leaves the dock offering a new cycle as before.
     *
     * This cannot dial anyone by surprise: auto-dial is armed only after an
     * outcome is logged (armAutoDial in each view), never by start().
     */
    const temporary = temporaryQueues.get(id);
    const q = temporary || await call(`${API.queue}?id=${encodeURIComponent(id)}`);
    rememberTemporary();
    if (q.id !== state.listId) {
      cancelAuto();
      try { if (!temporary && state.user && savedSessionId() !== q.id) localStorage.removeItem(sessionKey()); } catch {}
    }
    state.listId = q.id;
    state.listName = q.name;
    state.cycle = q.cycle || 1;
    state.cycleStartedUtc = q.cycleStartedUtc || "";
    state.items = Array.isArray(q.items) ? q.items : [];
    state.etag = q.etag || "";
    state.cursor = Math.max(0, Math.min(Number(q.cursor) || 0, state.items.length));
    state.running = false;
    state.trail = [];
    if (!temporary) {
      try { localStorage.setItem(ACTIVE_KEY, state.listId); } catch {}
    } else state.done = q.done;
    await dropSuppressed();
    if (!temporary) await refreshProgress();
    // AFTER dropSuppressed(), so a session never resumes onto somebody who has
    // just been removed from the new list for being on do-not-call.
    if (resume) start();
    emit();
    return q;
  }

  // Suppression was enforced only at the moment of ADDING, which left every
  // list saved before the suppression happened still carrying that person --
  // and a colleague adding someone to do-not-call on another device does not
  // touch the list already open on this one. So the queue is re-checked
  // whenever it, or the do-not-call list, is loaded.
  async function dropSuppressed() {
    if (!state.items.length || !state.dnc.size) return 0;
    const anchor = state.items[state.cursor] && String(state.items[state.cursor].crd);
    const keep = state.items.filter((it) => !isDnc(it.crd));
    const removed = state.items.length - keep.length;
    if (!removed) return 0;
    state.items = keep;
    // Anchor on the person, not the index: dropping someone above the cursor
    // shifts everyone up, and a stale index would step over the next call.
    const at = anchor ? idx(anchor) : -1;
    state.cursor = at !== -1 ? at
      : Math.max(0, Math.min(state.cursor, state.items.length));
    await save();
    return removed;
  }

  // Who on this list has already been handled on this pass. One query, and it
  // stops as soon as it passes the cycle start because the log is stored
  // newest-first.
  async function refreshProgress() {
    state.done = new Map();
    if (!state.cycleStartedUtc) { emit(); return; }
    try {
      const d = await call(`${API.log}?since=${encodeURIComponent(state.cycleStartedUtc)}&limit=1000`);
      const onList = new Set(state.items.map((i) => String(i.crd)));
      // Newest first, so the FIRST entry seen for a person is their latest --
      // which is what a correction means: the most recent word wins, and the
      // earlier one stays in the log rather than being rewritten.
      for (const e of d.events || []) {
        const crd = String(e.crd);
        if (e.kind !== "outcome" || !onList.has(crd) || state.done.has(crd)) continue;
        state.done.set(crd, { disposition: e.disposition, at: e.at });
      }
    } catch { /* progress is a nicety; its absence must not block calling */ }
    emit();
  }

  async function createList(name) {
    const id = `l${Date.now().toString(36)}`;
    await call(API.queue, {
      method: "PUT",
      body: JSON.stringify({ id, name: name || "New list", items: [], cursor: 0,
                             cycle: 1, cycleStartedUtc: new Date().toISOString() }),
    });
    await loadLists();
    return openList(id);
  }

  async function renameList(name) {
    state.listName = name;
    await save();
    await loadLists();
  }

  async function deleteList(id) {
    await call(`${API.queue}?id=${encodeURIComponent(id)}`, { method: "DELETE" });
    await loadLists();
    const next = preferredListId();
    if (id === state.listId) {
      try { localStorage.removeItem(ACTIVE_KEY); } catch {}
      await openList(next);
    }
  }

  // A new pass over the same people. The list is untouched; only the clock
  // moves, which is what makes "31 of 148 done" reset without deleting the
  // history that produced it.
  async function startCycle() {
    state.cycle = (state.cycle || 1) + 1;
    state.cycleStartedUtc = new Date().toISOString();
    state.cursor = 0;
    state.trail = [];
    await save();
    await refreshProgress();
  }

  async function refreshQueue() {
    await loadLists();
    await openList(state.listId || preferredListId());
  }

  /* Split in two on purpose.
   *
   * The FETCH can happen as early as we like. The PRUNE cannot: dropSuppressed
   * reads state.items, so running it before the queue is open finds an empty
   * list, removes nobody, and returns 0 -- looking exactly like "there was
   * nothing to suppress". init() below fetches early and prunes after the list
   * is open, which is the only order that is both fast and correct.
   */
  async function fetchDnc() {
    const d = await call(API.dnc);
    state.noEmail = new Set(d.emailIds || []);
    state.dnc = new Map((d.entries || []).map((e) => [String(e.crd), e]));
  }

  async function refreshDnc() {
    await fetchDnc();
    await dropSuppressed();
    emit();
  }

  async function save() {
    const temporary = rememberTemporary();
    if (temporary) { emit(); return temporary; }
    state.saving = true;
    emit();
    try {
      // The etag is what we last READ or WROTE for this row. Sending it turns
      // the save into "replace this list only if it still looks the way I think
      // it does" -- the desk and the phone are the same rep, and whole-row
      // replacement means the loser of a race loses their additions in silence.
      const q = await call(API.queue, {
        method: "PUT",
        body: JSON.stringify({
          id: state.listId, name: state.listName,
          items: state.items, cursor: state.cursor,
          cycle: state.cycle, cycleStartedUtc: state.cycleStartedUtc,
          etag: state.etag || "",
        }),
      });
      state.etag = q.etag || "";
      state.items = q.items || state.items;
      state.cursor = Number(q.cursor) || 0;
      // The picker labels every list "<name> (<count>)" from these summaries,
      // and they were only refetched on open/create/rename/delete -- so bulk
      // adding forty people left the picker insisting the list held none.
      const row = state.lists.find((l) => l.id === state.listId);
      if (row) { row.count = state.items.length; row.name = state.listName; }
      return q;
    } catch (e) {
      // Somebody else -- almost always this same rep on their other device --
      // wrote this list after we read it. Re-read rather than leave the page
      // holding a version the server has already rejected, and let the error
      // reach the rep so the reload is a decision and not a surprise.
      if (e.status === 409) { try { await openList(state.listId); } catch {} }
      throw e;
    } finally {
      state.saving = false;
      emit();
    }
  }

  /* ---------- the queue ---------------------------------------------------- */
  const idx = (crd) => state.items.findIndex((i) => String(i.crd) === String(crd));
  const inQueue = (crd) => idx(crd) !== -1;
  const isDne = key => state.noEmail.has(String(key));
  // Shared desktop/field menu. No activity or ACT! write is implied.
  function contactRestrictions(anchor, key, name, email) {
    key=String(key);
    if(!/^(?:\d{3,12}|act-[a-f0-9]{26})$/.test(key))return;
    const options=document.createElement("details");
    options.className="map-contact-limits";
    options.open=true;
    const title=document.createElement("summary");
    const actions=document.createElement("div");
    const note=document.createElement("p");
    note.setAttribute("role","status");
    options.append(title,actions,note);
    anchor.after(options);
    function paint(){
      const phone=isDnc(key),mail=isDne(key);
      title.textContent=phone&&mail?"Do not contact":mail?"Do not email":phone?"Do not call":"Contact restrictions";
      title.classList.toggle("restricted",phone||mail);
      note.textContent="Applies to all EIC users in Advisor Map. No ACT! changes.";
      actions.replaceChildren();
      for(const [id,label] of [["email","Do not email"],["call","Do not call"],["both","Do not contact"]]){
        const btn=document.createElement("button");
        btn.type="button";
        const active=id==="email"?mail:id==="call"?phone:phone&&mail;
        btn.textContent=(active?"✓ ":"")+label;
        btn.disabled=active;
        btn.onclick=async()=>{
          const channels=id==="both"?"calls and emails":id==="call"?"calls":"emails";
          if(!confirm(label+" — "+name+(email&&id!=="call"?"\n"+email:"")+
            "\n\nBlock "+channels+" for all EIC users in Advisor Map? This will not change ACT! or Outlook. Removing a restriction requires administrator review."))return;
          actions.querySelectorAll("button").forEach(b=>b.disabled=true);
          note.textContent="Saving…";
          try{
            const result=await call(API.dnc,{method:"POST",body:JSON.stringify({
              crd:key,name,email:email||"",mode:id,confirmed:true})});
            if(result.emailBlocked)state.noEmail.add(key);
            if(result.dnc)state.dnc.set(key,result.dnc);
            if(!result.emailBlocked&&!result.dnc)throw Error("Could not verify the restriction. Refresh and check again.");
            paint();
            note.textContent=result.callFailed?"Email blocked. Call restriction failed. Retry Do not call.":result.idOnly?"Saved for this contact only. No verified address was available.":"Saved for all EIC users in Advisor Map.";
            emit();
          }catch(error){paint();note.textContent=error.message||"Could not save. Please retry.";}
        };
        actions.append(btn);
      }
    }
    paint();
  }

  const isDnc = (crd) => state.dnc.has(String(crd));

  /* KEY CONTACT and DUE DILIGENCE.
   *
   * Two independent flags, not one role: they are usually the same person and
   * sometimes not, so "both" has to be expressible without inventing a third
   * value. Held firm-wide -- see api/flags/index.js for why.
   */
  const flagsOf = (crd) => state.flags.get(String(crd)) || null;

  /* WHOSE flag, because "somebody marked this" and "I marked this" are
   * different questions and the card asks both.
   *
   * The control has to reflect MINE -- pressing a lit star that somebody else
   * lit used to clear THEIR mark rather than add mine, so one rep could delete
   * another's and nobody could join a flag already set. The fact that a
   * colleague also marked them is shown alongside, not merged into the
   * button's state.
   */
  const flagMembersOf = (crd, kind) => {
    const f = flagsOf(crd);
    if (!f) return [];
    const raw = kind === "key" ? f.keyBy : kind === "dd" ? f.ddBy : f.schedulerBy;
    if (Array.isArray(raw)) return raw;
    // A server that predates the set sends one name, or nothing but `by`.
    const one = String(raw || f.by || "").trim();
    return one ? [one] : [];
  };
  const meName = () => String((state.user && state.user.name) || "").trim().toLowerCase();
  const flaggedByMe = (crd, kind) => {
    const me = meName();
    // Nobody signed in: claim nothing is mine rather than claiming it all is.
    return !!me && flagMembersOf(crd, kind).some((n) => String(n).trim().toLowerCase() === me);
  };
  const flaggedByOthers = (crd, kind) => {
    const me = meName();
    return flagMembersOf(crd, kind).filter((n) => String(n).trim().toLowerCase() !== me);
  };
  // Anyone at all -- what the map pin and the read-only glyphs care about.
  const isKeyContact = (crd) => !!(flagsOf(crd) && flagsOf(crd).key);
  const isDueDiligence = (crd) => !!(flagsOf(crd) && flagsOf(crd).dd);
  const isScheduler = (crd) => !!(flagsOf(crd) && flagsOf(crd).scheduler);

  async function fetchFlags() {
    try {
      const d = await call(API.flags);
      state.flags = new Map((d.entries || []).map((e) => [String(e.crd), e]));
      state.flagsReady = true;
      state.flagsProblem = "";
      emit();
    } catch (error) {
      state.flagsReady = false;
      state.flagsProblem = error.message || "Role labels are unavailable.";
      emit();
      throw error;
    }
  }

  /* Optimistic, then reconciled.
   *
   * The star fills the instant it is clicked and rolls back if the write fails.
   * Waiting on a round trip to a cold Function App before the icon moves reads
   * as a broken button, and a rep clicks it again.
   */
  async function setFlag(crd, kind, on, name, firmCrd) {
    const id = String(crd);
    const before = state.flags.get(id) || null;
    // Optimism now has to model a SET: adding me must not drop a colleague,
    // and removing me must not drop the flag while they still hold it.
    const memberList = (k) => {
      const raw = before ? (k === "key" ? before.keyBy : k === "dd" ? before.ddBy : before.schedulerBy) : null;
      if (Array.isArray(raw)) return raw.slice();
      const one = String(raw || (before && before.by) || "").trim();
      const enabled = before && (k === "key" ? before.key : k === "dd" ? before.dd : before.scheduler);
      return enabled && one ? [one] : [];
    };
    const me = String((state.user && state.user.name) || "").trim();
    const next = { key: memberList("key"), dd: memberList("dd"), scheduler: memberList("scheduler") };
    const target = String(kind);
    next[target] = next[target].filter((n) => n.toLowerCase() !== me.toLowerCase());
    if (on && me) next[target].push(me);
    const optimistic = { crd: id, key: next.key.length > 0, dd: next.dd.length > 0,
                         scheduler: next.scheduler.length > 0,
                         keyBy: next.key, ddBy: next.dd, schedulerBy: next.scheduler,
                         name: name || (before && before.name) || "" };
    if (optimistic.key || optimistic.dd || optimistic.scheduler) state.flags.set(id, optimistic);
    else state.flags.delete(id);
    emit();
    try {
      const d = await call(API.flags, { method: "PUT",
        body: JSON.stringify({ crd: id, kind, on: !!on, name, firmCrd }) });
      const saved = d.saved || {};
      if (["review","unavailable"].includes(saved.actSync))
        globalThis.alert?.("Saved in Advisor Map. ACT! could not confirm the tag. Check the contact in ACT!.");
      if (saved.key || saved.dd || saved.scheduler) state.flags.set(id, saved); else state.flags.delete(id);
    } catch (e) {
      if (before) state.flags.set(id, before); else state.flags.delete(id);
      emit();
      throw e;
    }
    emit();
    return state.flags.get(id) || null;
  }

  // THE ONLY WAY TO BUILD A tel: HREF. Both views used to write `href="tel:..."`
  // inline -- five places across two files, of which the do-not-call check
  // reached zero. Every one of them looked fine on its own; the guard simply
  // was not where the link was.
  //
  // Returning "" for a suppressed advisor means a caller who forgets to check
  // still cannot produce a dialable link: the worst case is a broken-looking
  // button, not a call we promised never to place. audit.py enforces that no
  // literal tel: href exists anywhere else.
  function telHref(crd, phone) {
    const route = arguments.length > 2 ? arguments[2] : null;
    if (!phone || isDnc(crd) || (route && !routeStatus(route, phone).ok)) return "";
    return "tel:" + String(phone).replace(/[^0-9+,;*#]/g, "");
  }

  function setContactRouteVersion(version) {
    state.contactRouteVersion = String(version || "");
  }

  function routeStatus(item, phone) {
    if (!item) return { ok: true, reason: "live" };
    if (item.unconfirmed || item.identityApproved !== true)
      return { ok: false, reason: "identity" };
    if (!state.contactRouteVersion || item.contactRouteVersion !== state.contactRouteVersion)
      return { ok: false, reason: "stale" };
    if (!String(phone === undefined ? item.phone || "" : phone))
      return { ok: false, reason: "phone" };
    if (phone !== undefined && String(phone) !== String(item.phone || ""))
      return { ok: false, reason: "phone-changed" };
    return { ok: true, reason: "current" };
  }

  /* WHICH IDENTITY TIERS MAY BE EMAILED, defined once for both views.
   *
   * app.js and field.js each decided this for themselves -- `c.t ===
   * "confirmed"` in one, `r[COL.tier] === "confirmed"` in the other -- so the
   * rule lived in two places and the server's registry made it three. Widening
   * the server alone therefore changed nothing a rep could see: the desk view
   * still printed "Email unavailable" and the emailer list still excluded them,
   * because the client never asked.
   *
   * Mirrors APPROVED_RECIPIENT_TIERS on the server (default confirmed,high).
   * `review` and `none` mean the identity is unresolved and are never emailable
   * at either end.
   *
   * This is a judgement about acceptable misdirection, not a safety property.
   * `high` is a strong name match with no CRD asserted anywhere -- around 0.989
   * precision, so roughly one in ninety is not the person named. A misdialled
   * call is recovered in seconds; a misdirected email is written, forwardable,
   * and archived under the sender's name.
   */
  let EMAIL_TIERS = new Set(["confirmed", "high"]);
  let EMAIL_BLOCKED_HIGH_SOURCES = new Set();
  let EMAIL_POLICY_VERSION = "";
  const normPolicyValue = (value) => String(value || "").trim().toLowerCase();
  function setEmailPolicy(policy) {
    if (!policy || typeof policy !== "object") return;
    const tiers = Array.isArray(policy.tiers) ? policy.tiers.map(normPolicyValue).filter(Boolean) : [];
    const blocked = Array.isArray(policy.blockedHighSources)
      ? policy.blockedHighSources.map(normPolicyValue).filter(Boolean) : [];
    if (tiers.length) EMAIL_TIERS = new Set(tiers);
    EMAIL_BLOCKED_HIGH_SOURCES = new Set(blocked);
    EMAIL_POLICY_VERSION = String(policy.version || "");
  }
  const tierCanEmail = (tier, source) => {
    const t = normPolicyValue(tier);
    return EMAIL_TIERS.has(t)
      && !(t === "high" && EMAIL_BLOCKED_HIGH_SOURCES.has(normPolicyValue(source)));
  };
  const identityTierLabel = (tier, source) => {
    const t = normPolicyValue(tier), s = normPolicyValue(source);
    if (s === "act-only") return "ACT! contact";
    if (t === "confirmed") return s === "crm" || s === "act" ? "ACT-confirmed CRD" : "Firm-stated CRD";
    if (t === "high") return "High-confidence roster match";
    if (t === "review") return "Unconfirmed research match";
    return "Identity evidence unavailable";
  };

  /* The RULE's own version, stored on every saved route proof.
   *
   * contactRouteVersion versions the DATA a proof was taken from, which is why
   * widening the tier set reached only new lists: the eligibility rule lives in
   * code, so changing it moved no data build, no saved item looked stale, and
   * reconciliation never ran. A rep's existing lists kept a `false` decided by
   * a rule that no longer exists.
   *
   * Derived from the tier set rather than hand-maintained, so it cannot be
   * forgotten: change EMAIL_TIERS and every stored proof disagrees on the next
   * load and is re-decided exactly once.
   */
  const emailTierKey = () => EMAIL_POLICY_VERSION || [
    [...EMAIL_TIERS].sort().join("|"),
    [...EMAIL_BLOCKED_HIGH_SOURCES].sort().join("|")
  ].join(";");

  // Saved rows also need to match the current contact build: an old address is
  // not made safe merely because the person was resolved in a later build.
  function emailRouteStatus(item, address) {
    if (isDne(item?.crd)) return {ok:false,reason:"do-not-email"};
    if (!item || item.emailEligibilityKnown !== true || item.emailConfirmed !== true)
      return { ok: false, reason: 'identity' };
    if (!state.contactRouteVersion || item.contactRouteVersion !== state.contactRouteVersion)
      return { ok: false, reason: 'stale' };
    if (!String(address === undefined ? item.email || '' : address))
      return { ok: false, reason: 'email' };
    if (address !== undefined && String(address) !== String(item.email || ''))
      return { ok: false, reason: 'email-changed' };
    return { ok: true, reason: 'current' };
  }

  /* Replace a saved route only from a current contact record supplied by the
   * view. A missing/demoted record is explicitly non-dialable; a changed phone
   * replaces the old number before proof is renewed. save:false exists for
   * tests and batching -- reconcileRoutes writes the list once. */
  function currentRoute(before, current) {
    let after;
    if (!current || String(current.crd) !== String(before.crd)) {
      after = { ...before, identityApproved: false, emailConfirmed: false,
                emailEligibilityKnown: true,
                contactRouteVersion: state.contactRouteVersion,
                emailTierKey: emailTierKey(),
                routeIssue: "missing" };
    } else {
      const approved = current.identityApproved === true && !current.unconfirmed;
      const emailConfirmed = approved && current.emailConfirmed === true;
      after = {
        ...before,
        name: current.name || before.name || "",
        firm: current.firm || before.firm || "",
        phone: current.phone || "",
        phoneKind: current.phoneKind || "",
        city: current.city || before.city || "",
        state: current.state || before.state || "",
        email: current.email || "",
        unconfirmed: !approved,
        identityApproved: approved,
        emailConfirmed,
        contactTier: current.contactTier || before.contactTier || "",
        contactSource: current.contactSource || before.contactSource || "",
        emailEligibilityKnown: true,
        contactRouteVersion: state.contactRouteVersion,
        emailTierKey: emailTierKey(),
        routeIssue: approved ? "" : "identity",
      };
    }
    return after;
  }

  async function reconcileRoute(crd, current, opts) {
    const i = idx(crd);
    if (i === -1) return { changed: false, status: { ok: false, reason: "missing" } };
    const before = state.items[i];
    const after = currentRoute(before, current);
    const changed = JSON.stringify(before) !== JSON.stringify(after);
    if (changed) state.items[i] = after;
    if (changed && (!opts || opts.save !== false)) await save();
    return { changed, item: state.items[i], status: routeStatus(state.items[i]) };
  }

  async function reconcileRoutes(resolve) {
    let changed = false;
    for (const saved of state.items.slice()) {
      let current;
      try { current = await resolve(saved); }
      catch { continue; } // a load failure stays stale and therefore blocked
      const result = await reconcileRoute(saved.crd, current, { save: false });
      changed = result.changed || changed;
    }
    if (changed) await save();
    return changed;
  }

  // Suppression is enforced HERE, at the point of adding, so a name on the
  // firm-wide do-not-call list never reaches a queue at all -- rather than
  // being caught later by whichever view remembered to check.
  function capacity(count, always=false) {
    const n = Number(count) || 0;
    if (!always && n < MAX_QUEUE * .8) return "";
    return n >= MAX_QUEUE ? " · Full" : " · " + (MAX_QUEUE - n).toLocaleString() + " remaining";
  }

  // A saved list also has a UTF-16 storage budget. Include the fields that
  // the API fills in for sparse contacts, without changing the saved data.
  function snapshotBytes(item) {
    const row = {};
    for (const key of ["crd","name","firm","phone","phoneKind","city","state","email",
      "emailTierKey","contactTier","contactSource","contactRouteVersion","routeIssue"])
      row[key] = String(item[key] || "");
    for (const key of ["unconfirmed","identityApproved","emailConfirmed","emailEligibilityKnown"])
      row[key] = !!item[key];
    return 2 * (JSON.stringify(row).length + 1);
  }

  // Input is already eligible and deduplicated. Keep the source order and
  // never rename an existing list or move its members into a continuation.
  function listParts(name, additions, target=null) {
    const parts = [];
    let part, bytes;
    function begin(saved) {
      part = {name, target:saved, items:saved ? saved.items.slice() : [], added:0};
      bytes = part.items.reduce((sum,item)=>sum+snapshotBytes(item), 32);
      parts.push(part);
    }
    begin(target);
    for (const item of additions) {
      const size = snapshotBytes(item);
      if (part.items.length >= MAX_QUEUE || bytes + size > 850*1024) begin(null);
      part.items.push(item);
      part.added++;
      bytes += size;
    }
    if (parts.length > 1) {
      const numbered = target && name.match(/^(.*) \((\d+)\)$/);
      const base = numbered ? numbered[1] : name;
      parts.forEach((p,i)=>{
        if (p.target) return;
        const suffix = " (" + ((numbered ? Number(numbered[2]) : 1) + i) + ")";
        p.name = base.slice(0,60-suffix.length).trimEnd() + suffix;
      });
    }
    return parts;
  }

  function storageFull(error) {
    return error.status===413 && /list exceeds its storage budget/i.test(error.message);
  }

  async function continueFullList(id, item, ownerId) {
    const original = await readList(id,ownerId);
    if (original.items.some(row=>String(row.crd)===String(item.crd))) return {...original,added:false};
    const next = listParts(original.name,[item],original)[1];
    if (!next) throw Error("List changed. Refresh and try again.");
    const lists = await readLists(ownerId);
    const match = lists.filter(l=>l.name.toLowerCase()===next.name.toLowerCase());
    if (match.length>1 || match[0]?.count>=MAX_QUEUE)
      throw Error("List full. Choose another destination or create a new list.");
    const action = match.length ? "Add to" : "Create";
    if (!confirm("“"+original.name+"” is full ("+original.items.length.toLocaleString()+" contacts).\n\n"+
      action+" “"+next.name+"” for "+item.name+"? The active list will stay the same."))
      return {cancelled:true};
    const result = match.length ? await mutateListMember(match[0].id,"add",item,ownerId)
      : {...await saveNewList(next.name,[item],ownerId),added:true};
    if (!match.length && result.items?.length!==1) throw Error("Check the new list. The contact was not confirmed.");
    return {...result,continuation:true,message:(result.added?"Added to ":"Already in ")+result.name};
  }

  async function add(item) {
    if (!item || !item.crd) return { added: 0, blocked: 0 };
    const id=state.listId;
    let result;
    try { result = await addMany([item]); }
    catch (error) {
      if (id!==state.listId || !storageFull(error)) throw error;
      return continueFullList(id,item);
    }
    if (!result.overflow) return result;
    if (temporaryQueues.has(state.listId)) return {...result,message:"Temporary queue full. Choose a saved list."};
    return continueFullList(state.listId,item);
  }

  // Best number first. A third of the file is switchboards, shared lines and
  // toll-free numbers, and those calls mostly do not reach a person -- so the
  // productive ones should happen while the rep is fresh, and the low-yield
  // ones should be what falls off the end when the hour runs out.
  const REACHES = new Set(["direct", "extension"]);
  function insertRank(it) {
    return (REACHES.has(it.phoneKind) ? 0 : it.phone ? 1 : 2) * 10
         + (it.ranked ? 0 : 1);
  }

  async function addMany(items, opts) {
    const fresh = [];
    let blocked = 0, unconfirmed = 0, noPhone = 0, dupe = 0;
    for (const it of items || []) {
      if (!it || !it.crd) continue;
      if (isDnc(it.crd)) { blocked++; continue; }
      // A review match is allowed on screen as evidence, but it is not an
      // identity authorization. Keeping it out at this shared insertion point
      // covers desktop, field, bulk adds, and old UI entry paths alike.
      if (it.unconfirmed) { unconfirmed++; continue; }
      if (inQueue(it.crd)) { dupe++; continue; }
      if (fresh.some((f) => String(f.crd) === String(it.crd))) { dupe++; continue; }
      // A dial session has no use for someone with no number. Only enforced on
      // bulk adds: adding one person deliberately is a different intent.
      if (opts && opts.phoneOnly && !it.phone) { noPhone++; continue; }
      fresh.push(it);
    }
    // Only the incoming batch is sorted. Re-sorting the whole queue would
    // silently undo an order the rep arranged by hand.
    fresh.sort((a, b) => insertRank(a) - insertRank(b));

    const room = Math.max(0, MAX_QUEUE - state.items.length);
    const overflow = Math.max(0, fresh.length - room);
    const taken = fresh.slice(0, room);
    if (taken.length) {
      const prior = state.items;
      const pending = state.items = prior.concat(taken);
      try { await save(); }
      catch (error) {
        if (error.status===413 && state.items===pending) { state.items=prior; emit(); }
        throw error;
      }
    } else {
      emit();
    }
    return { added: taken.length, blocked, unconfirmed, noPhone, dupe, overflow,
             max: MAX_QUEUE };
  }

  async function mutateListMember(listId, operation, value, ownerId) {
    const id = String(listId || "");
    if (!id) throw new Error("Choose a call list first.");
    const body = operation === "add"
      ? { id, operation, item: value }
      : { id, operation, crd: String(value || "") };
    const q = await call(workspaceQueue(ownerId), { method: "PATCH", body: JSON.stringify(body) });
    syncSavedList(q, ownerId);
    return q;
  }

  function syncSavedList(q, ownerId) {
    if (ownerId) return;
    const summary = state.lists.find((l) => l.id === q.id);
    if (summary) {
      const { items, ...fields } = q;
      Object.assign(summary, fields);
    }
    if (q.id === state.listId) {
      state.listName = q.name || state.listName;
      state.items = Array.isArray(q.items) ? q.items : state.items;
      state.cursor = Math.max(0, Math.min(Number(q.cursor) || 0, state.items.length));
      state.etag = q.etag || state.etag;
      const members = new Set(state.items.map(item => String(item.crd)));
      for (const id of state.done.keys()) {
        if (!members.has(id)) state.done.delete(id);
      }
      if (state.pending && state.pending.crd !== state.items[state.cursor]?.crd) cancelAuto();
    }
    emit();
  }

  function queueInProgress() {
    return state.running || (state.done.size < state.items.length
      && (state.done.size > 0 || temporaryQueues.has(state.listId) || savedSessionId() === state.listId));
  }

  function confirmCallSwitch(id, {resumeCurrent=false} = {}) {
    if (id === state.listId || !queueInProgress()) return Promise.resolve(true);
    return new Promise(resolve => {
      const dialog = document.createElement("dialog");
      dialog.className = "queue-switch";
      dialog.setAttribute("aria-labelledby", "queueSwitchTitle");
      dialog.innerHTML = `<form method="dialog">
        <h3 id="queueSwitchTitle">Switch call queues?</h3>
        <p></p><div class="queue-switch-actions">
          <button value="continue" autofocus>Continue current queue</button>
          <button value="switch">Switch queue</button>
        </div></form>`;
      dialog.querySelector("p").textContent = temporaryQueues.has(state.listId)
      ? `Resume “${state.listName}” from the call queue picker while this tab stays open.`
      : `You can resume “${state.listName}” later from Lists.`;
      dialog.addEventListener("close", () => {
        const switchQueue = dialog.returnValue === "switch";
        if (resumeCurrent && dialog.returnValue === "continue" && !state.running) start();
        dialog.remove();
        resolve(switchQueue);
      }, { once:true });
      document.body.appendChild(dialog);
      dialog.showModal();
    });
  }

  /* Replace a derived role list in one shared path for desk and phone.
   * The list name is presentation; id is the persisted backing row. Refreshing
   * summaries before returning is what keeps every picker on the list actually
   * open instead of displaying whichever ordinary option happens to come first. */
  async function replaceList(id, name, items, opts) {
    await openList(id);
    state.listName = name;
    state.items = [];
    state.cursor = 0;
    state.running = false;
    state.trail = [];
    const result = await addMany(items, opts);
    if (!result.added && opts && opts.deleteIfEmpty) {
      await deleteList(state.listId);
      return { ...result, deleted: true };
    }
    if (!result.added) await save();
    await loadLists();
    return result;
  }

  async function addToList(listId, item, ownerId) {
    if (!item || !item.crd) return { added: false };
    try {
      return await mutateListMember(listId, "add", item, ownerId);
    } catch (error) {
      if (!storageFull(error) && (error.status!==409 || !/list can hold at most/i.test(error.message))) throw error;
      return continueFullList(listId,item,ownerId);
    }
  }

  async function removeFromList(listId, crd, ownerId) {
    if (!crd) return { removed: false };
    return mutateListMember(listId, "remove", crd, ownerId);
  }
  async function remove(crd) {
    const i = idx(crd);
    if (i === -1) return;
    state.items.splice(i, 1);
    // Keep the cursor pointing at the same PERSON, not the same slot: removing
    // someone already dialled must not silently re-serve the next one.
    if (i < state.cursor) state.cursor = Math.max(0, state.cursor - 1);
    await save();
  }

  async function clear() {
    cancelAuto();
    state.items = [];
    state.cursor = 0;
    state.running = false;
    await save();
  }

  // The cursor follows the PERSON, not the slot.
  //
  // Reordering used to move the array and leave the cursor where it was, so
  // promoting the person currently being called swapped them for whoever landed
  // on that index -- typically someone already dialled and greyed out. Same
  // failure as removing a row from under the cursor: the list is correct, the
  // position is wrong, and nothing errors.
  async function move(crd, delta) {
    const i = idx(crd);
    const j = i + delta;
    if (i === -1 || j < 0 || j >= state.items.length) return;
    const anchor = state.items[state.cursor] && state.items[state.cursor].crd;
    const [it] = state.items.splice(i, 1);
    state.items.splice(j, 0, it);
    if (anchor !== undefined) {
      const moved = idx(anchor);
      if (moved !== -1) state.cursor = moved;
    }
    await save();
  }

  /* ---------- the session -------------------------------------------------- */
  // "Running" means the rep is working the list, not that a call is connected.
  // Pausing and ending are the same state change with different words; ending
  // keeps everything logged so far, because throwing away a morning's work as
  // the price of stopping would be an absurd thing to build.
  // The first person on this pass who has not been handled yet -- which is not
  // the same as "where the cursor was". A rep who worked 30 of a saved list on
  // Monday should land on number 31 on Tuesday even if the list has since been
  // reordered or added to, and a finished list should offer a new cycle rather
  // than silently replaying people who were just called.
  // Suppressed people are skipped here as well as purged from the list. The
  // purge is the real fix; this is the backstop for the gap between a colleague
  // suppressing someone and this device hearing about it.
  const pending = (it) => it && !state.done.has(String(it.crd)) && !isDnc(it.crd);

  function firstPending(from) {
    for (let i = Math.max(0, from || 0); i < state.items.length; i++)
      if (pending(state.items[i])) return i;
    for (let i = 0; i < Math.max(0, from || 0); i++)
      if (pending(state.items[i])) return i;
    return -1;
  }

  function start() {
    if (!state.items.length || state.problem) return false;
    const next = firstPending(state.cursor);
    if (next === -1) return false;        // everyone done; the UI offers a cycle
    state.cursor = next;
    state.running = true;
    try { if (state.user && !temporaryQueues.has(state.listId)) localStorage.setItem(sessionKey(), state.listId); } catch {}
    emit();
    return true;
  }

  // Stopping cancels any armed auto-dial, and that belongs HERE rather than in
  // each view's pause handler. It was in the field view's and not the desktop's,
  // so pressing Pause there left a live timer: running went false and the phone
  // rang seven seconds later anyway. A rep who explicitly stops must not place a
  // call -- that is the exact accident this feature has to be safe against.
  function pause() { cancelAuto(); state.running = false; emit(); }
  function end() {
    cancelAuto();
    state.running = false;
    try { if (state.user && !temporaryQueues.has(state.listId)) localStorage.removeItem(sessionKey()); } catch {}
    emit();
  }

  const current = () => (state.running ? state.items[state.cursor] || null : null);
  const remaining = () => Math.max(0, state.items.length - state.cursor);

  // Remember who we are leaving, so Back can return to them. A trail of CRDs
  // rather than of indices: "call back" moves people to the end and
  // "do not call" removes them, so a stored position would point at a
  // stranger by the time it was used.
  function leaving() {
    const it = state.items[state.cursor];
    if (it) state.trail.push(String(it.crd));
    if (state.trail.length > 50) state.trail.shift();
  }

  async function advance({ persist = true } = {}) {
    leaving();
    // Skips anyone already handled this cycle, so re-running a partly-worked
    // list does not serve people the rep spoke to an hour ago.
    const next = firstPending(state.cursor + 1);
    if (next === -1) { state.cursor = state.items.length; state.running = false; }
    else state.cursor = next;
    if (persist) await save();
    else emit();
    return current();
  }

  // Back to the person just handled, so a mis-tapped outcome can be corrected
  // and a card can be re-read. It does NOT un-log anything: the log is
  // append-only, and logging again from here records a correction that leaves
  // the original in place. Rewriting history is how a call record stops being
  // a record.
  const canBack = () => state.trail.length > 0;

  async function back() {
    while (state.trail.length) {
      const crd = state.trail.pop();
      const i = idx(crd);
      // Gone from the list entirely -- a do-not-call removed them. Keep
      // walking back rather than landing on nobody.
      if (i === -1) continue;
      state.cursor = i;
      state.running = true;
      await save();
      return current();
    }
    emit();
    return current();
  }

  // "Call back": move this person to the END of the list and stay put, because
  // removing them shifts everyone up by one and the cursor is already pointing
  // at the next person. Advancing as well would step over somebody.
  //
  // The cursor is NOT decremented: the entry left the position the cursor is
  // on, so that position now holds the next person, which is exactly right.
  async function requeue(crd) {
    const i = idx(crd);
    if (i === -1) return current();
    leaving();
    const [it] = state.items.splice(i, 1);
    state.items.push(it);
    if (i < state.cursor) state.cursor = Math.max(0, state.cursor - 1);
    if (state.cursor >= state.items.length) state.running = false;
    await save();
    return current();
  }

  /* ---------- the log ------------------------------------------------------ */
  // `who` is never sent. The server takes it from x-ms-client-principal, which
  // Static Web Apps resolves at the edge from the session cookie -- so a call
  // is attributed to whoever is actually signed in, not to whatever the page
  // claims. That property is the reason this endpoint is worth having.
  function currentListRun() {
    if (temporaryQueues.has(state.listId)) return undefined;
    return { id:state.listId, started:state.cycleStartedUtc, members:state.items.map(item => String(item.crd)).sort() };
  }

  async function listRunSnapshot(run) {
    if (!run?.started || !global.crypto?.subtle) return undefined;
    const digest = await global.crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(run.members)));
    const membership = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    return { id:run.id, started:run.started, membership, total:run.members.length };
  }

  async function log(entry) {
    const saved = await logEntry(entry);
    if (entry.remindAt && entry.activityId) global.dispatchEvent(new Event("reminders-changed"));
    return saved;
  }
  async function logEntry(entry) {
    if (!entry || !entry.crd) throw new Error("Nothing to log.");
    if (state.problem) throw new Error(state.problem);
    const saved = await call(API.log, {
      method: "POST",
      body: JSON.stringify({
        crd: String(entry.crd),
        ...(entry.activityId ? { activityId:entry.activityId, products:entry.products ?? [],
          attendees:entry.attendees, materials:entry.materials, omitDefaultAttendees:entry.omitDefaultAttendees, remindAt:entry.remindAt || undefined } : {}),
        email: entry.email || '',
        name: entry.name || "",
        firm: entry.firm || "",
        phone: entry.phone || "",
        phoneKind: entry.phoneKind || "",
        kind: entry.kind || "outcome",
        disposition: entry.disposition || "",
        // Optional. Empty means "no purpose chosen", which is the state every
        // call logged before this existed is in -- so the CRM subject falls
        // back to what it has always been rather than to a guess.
        purpose: entry.purpose || "",
        note: entry.note || "",
        sessionId: entry.sessionId || "",
        listRun: await listRunSnapshot(entry.listRun).catch(() => undefined),
      }),
    });
    // Handled on this cycle. Recorded locally as well as derived from the log
    // so the count moves the instant the rep presses a button, rather than
    // after a round trip they would notice.
    if (entry.kind !== "call" && entry.kind !== "email" && entry.disposition)
      state.done.set(String(entry.crd),
                     { disposition: entry.disposition, at: saved.at || new Date().toISOString() });

    let removedCurrent = false;
    if (saved.dnc) {
      state.dnc.set(String(entry.crd), saved.dnc);
      // Anyone already queued gets pulled immediately, including later entries
      // in this same session.
      //
      // Removing rows from under the cursor is where this would quietly go
      // wrong: drop the person being called and the cursor is left pointing at
      // the NEXT one, so the caller's advance() would step over them and nobody
      // would ever notice a name had been skipped. So the cursor is corrected
      // for removals before it, and the caller is told whether the current
      // entry was the one removed.
      const curCrd = state.items[state.cursor] && state.items[state.cursor].crd;
      const kept = [];
      let removedBefore = 0;
      state.items.forEach((it, i) => {
        if (!isDnc(it.crd)) { kept.push(it); return; }
        if (i < state.cursor) removedBefore++;
        if (String(it.crd) === String(curCrd)) removedCurrent = true;
      });
      if (kept.length !== state.items.length) {
        state.items = kept;
        state.cursor = Math.max(0, Math.min(state.cursor - removedBefore, kept.length));
        if (state.cursor >= state.items.length) state.running = false;
        await save();
      }
    }
    emit();
    return { ...saved, removedCurrent };
  }

  // "Has anyone here already spoken to them?" -- across all users, which is
  // exactly what a per-browser log could never answer.
  async function history(crd, limit) {
    const d = await call(`${API.log}?crd=${encodeURIComponent(crd)}&limit=${limit || 10}`);
    return d.events || [];
  }

  /* ---------- auto-dial ------------------------------------------------------
   * Logs an outcome, waits, optionally says who is next, then places the call.
   *
   * OFF BY DEFAULT, and it should stay that way. Dialing without an explicit
   * press means dialing while the rep is still reading the card, or mid-sentence
   * with a colleague -- and an accidental call to a prospect costs far more than
   * the click it saved.
   *
   * THE ANNOUNCE IS THE POINT, not a flourish. Spoken aloud, the rep knows who
   * is being called without looking at the screen, which is the only version of
   * this that is defensible for someone between appointments.
   *
   * BROWSER CAVEAT: navigating to a tel: URL is subject to user-activation
   * rules, and activation from the outcome tap expires after a few seconds. The
   * delay is therefore capped low, and a blocked navigation is handled by
   * leaving the Call button armed rather than by pretending a call was placed.
   */
  const AUTO_MIN = 2, AUTO_MAX = 8;

  function loadAuto() {
    try {
      const v = JSON.parse(localStorage.getItem(AUTO_KEY)) || {};
      state.auto = {
        on: !!v.on,
        delay: Math.min(AUTO_MAX, Math.max(AUTO_MIN, Number(v.delay) || 4)),
        announce: v.announce !== false,
      };
    } catch { state.auto = { on: false, delay: 4, announce: true }; }
  }

  function setAuto(patch) {
    state.auto = { ...state.auto, ...patch };
    state.auto.delay = Math.min(AUTO_MAX, Math.max(AUTO_MIN, Number(state.auto.delay) || 4));
    try { localStorage.setItem(AUTO_KEY, JSON.stringify(state.auto)); } catch {}
    // Kept in localStorage as well as on the account: the local copy is what
    // makes the checkbox correct on the next load BEFORE the settings request
    // comes back, and the account copy is what makes the desk and the phone
    // agree. Best effort -- failing to remember a preference must not
    // interrupt anything.
    saveSettings({
      autoDialOn: state.auto.on ? "1" : "0",
      autoDialDelay: String(state.auto.delay),
      autoDialAnnounce: state.auto.announce ? "1" : "0",
    }).catch(() => {});
    if (!state.auto.on) cancelAuto();
    emit();
  }

  function say(text) {
    try {
      if (!("speechSynthesis" in window) || !text) return;
      // Cancel first: queued utterances would stack up over a long session and
      // start announcing people the rep has already moved past.
      speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.rate = 1.0;
      speechSynthesis.speak(u);
    } catch { /* speech is a convenience, never a dependency */ }
  }

  function cancelAuto() {
    if (state.pending && state.pending.timer) clearInterval(state.pending.timer);
    state.pending = null;
    try { if ("speechSynthesis" in window) speechSynthesis.cancel(); } catch {}
    emit();
  }

  // `fire` is supplied by the view, because placing the call means activating
  // that view's own tel: anchor -- this module has no DOM of its own.
  function armAuto(item, fire) {
    cancelAuto();
    if (!state.auto.on || !item || !item.phone || !routeStatus(item).ok) return;
    if (state.auto.announce)
      say(`Next, ${item.name}${item.firm ? `, ${item.firm}` : ""}`);
    state.pending = { crd: item.crd, name: item.name, left: state.auto.delay, timer: null };
    state.pending.timer = setInterval(() => {
      if (!state.pending) return;
      state.pending.left -= 1;
      if (state.pending.left > 0) { emit(); return; }
      const p = state.pending;
      if(!state.auto.on || current()?.crd!==p.crd || !routeStatus(current()).ok ||
          (typeof document!=="undefined" && document.hidden) ||
          (typeof navigator!=="undefined" && navigator.onLine===false)){
        cancelAuto();
        return;
      }
      clearInterval(p.timer);
      state.pending = null;
      emit();
      try { fire(); } catch { /* a blocked tel: leaves the button for the rep */ }
    }, 1000);
    emit();
  }

  /* ---------- vocabulary ----------------------------------------------------
   * One definition, both views. Order is the order the buttons appear in: the
   * ordinary outcomes first, then the two that carry consequences.
   *
   * `act` IS THE ACT! CRM RESULT ID, and it is here rather than in the sync
   * code on purpose. Eight buttons collapse onto Act!'s four Call results, and
   * a collapse that lives somewhere else is a collapse nobody reading this list
   * can see. Proven against the live CRM on 2026-08-14 by
   * `act_write_test.py --outcome-map`: all four results round-trip to the type
   * they were sent as, so the distinctions below are ones the CRM can hold.
   *
   *     0 Call Attempted   1 Call Completed   2 Call Received   17 Call Left Message
   *
   * `actNote` exists because three outcomes share result 0 or 1. Without it a
   * wrong number and an unanswered ring are the same row in every Act! report,
   * and the meaning would survive only in our own database -- so it is appended
   * to the history details, where the rest of the firm can actually read it.
   */
  const OUTCOMES = [
    { key: "connected",    label: "Connected",     act: 1 },
    // Replaced "No answer" and absorbed "Gatekeeper": both meant "tried, did
    // not reach them", both wrote Call Attempted, and a rep mid-session should
    // not have to decide which flavour of not-reaching-them this was.
    { key: "attempted",    label: "Attempted",     act: 0 },
    { key: "voicemail",    label: "Voicemail",     act: 17 },
    // Keeps the person in the list instead of dropping them. Voicemail and a
    // plain attempt usually mean "try again at four", and without this the rep
    // had to remember, find them again and re-queue by hand.
    { key: "callback",     label: "Call back",     act: 0, requeue: true,
      actNote: "Call back requested." },
    // Rare on an outbound list, and it earns its square anyway: without it a
    // returned call gets logged as Connected, which quietly inflates the
    // outbound connect rate with calls we did not place.
    { key: "received",     label: "Call received", act: 2 },
    // Feeds back into data quality: this is the only signal we have on whether
    // the 84,222 numbers labelled "Direct" actually reach the person.
    /* "Wrong #", not "Wrong number": at the grid's column width the full words
       wrapped to two lines on the desktop, making one cell of nine a different
       height from its neighbours. The note written back to the CRM below is
       still the full phrase -- that is read by people, not squeezed into a
       button. */
    { key: "wrong-number", label: "Wrong #",  act: 0,
      actNote: "Wrong number." },
    { key: "do-not-call",  label: "Do not call",   act: 1, grave: true,
      actNote: "Asked not to be called again." },
  ];

  /* WHY THE CALL WAS MADE -- four chips, and they are NOT a second note.
   *
   * A note is free text and lands in Act!'s details, where it is readable one
   * record at a time. This lands in the history SUBJECT, which is the Title
   * column of the Act! grid -- the thing a colleague scans when they open a
   * contact. Every call we write today reads "Call — Allen White", so six of
   * them are six identical rows and the purpose of each survives only in prose
   * nobody opens.
   *
   * FOUR, and no more. This is a chip row on a phone under the rep's thumb; a
   * taxonomy that needs scrolling is one reps stop choosing from, and a purpose
   * chosen at random is worse than none. Deliberately OPTIONAL -- nothing is
   * selected by default, and skipping it writes exactly what today writes.
   *
   * Act!'s own per-type "regarding" dropdown was the alternative source for
   * this list. Rejected for now: it is administered inside Act! by people who
   * have never seen this app, so the vocabulary could change under us with no
   * signal, and the four below are the four the sales team actually named.
   */
  const PURPOSES = [
    { key: "meeting",   label: "Meeting" },
    { key: "materials", label: "Materials" },
    { key: "check-in",  label: "Check-in" },
    { key: "cold",      label: "Cold call" },
  ];

  function purposeLabel(key) {
    const p = PURPOSES.find((x) => x.key === key);
    return (p && p.label) || "";
  }

  /* Email composition now lives in email.js and all message generation is
   * repeated and validated on the server. This module keeps only the shared
   * purpose vocabulary used by call history and the composer labels. */

  // Retired keys. Events logged under them are already in storage and must keep
  // rendering as words rather than as a raw key, so the label lookup outlives
  // the button. Nothing offers these; they are read-only history.
  const RETIRED = { "no-answer": "No answer", gatekeeper: "Gatekeeper",
                    skipped: "Skipped" };

  // The one place a stored disposition becomes something a human reads.
  function outcomeLabel(key) {
    const o = OUTCOMES.find((x) => x.key === key);
    return (o && o.label) || RETIRED[key] || String(key || "").replace(/-/g, " ");
  }

  /* Whether an outcome reached the CRM, in words a rep can act on.
   *
   * Returns "" for every case where nothing is wrong or nothing can be done --
   * which is most of them. A rep cannot fix a missing crosswalk match or an Act!
   * outage, and a line on every single call would train them to stop reading the
   * one that matters. So this stays silent except where the rep's own
   * understanding of what happened would otherwise be wrong.
   */
  function actNotice(status) {
    if (status === 'stale-email') {
      return 'Saved here, but ACT! now has a different email for this contact. '
        + 'It was not copied to ACT!; ask an administrator to refresh contact data.';
    }
    const s = String(status || "");
    if (s.startsWith("failed:")) {
      return "Saved here, but it did not reach Act!. Nothing is lost — the "
           + "outcome is recorded and can be pushed again.";
    }
    if (s.startsWith("not-attributable:")) {
      // Only happens on a colleague's own contact record, where Act! insists on
      // filing the history under them. Said plainly rather than apologetically:
      // the outcome is recorded, the CRM copy is not, and that is the correct
      // trade rather than a fault the rep should chase.
      return "Saved here. Act! would have recorded this call under your "
           + "colleague's name rather than yours, so it was not kept there. "
           + "Only happens on EIC's own people.";
    }
    if (s.startsWith("misattributed:")) {
      return "Saved here, but Act! recorded the call against the wrong person "
           + "— " + s.replace(/^misattributed:\s*/, "") + ". The outcome itself "
           + "is not lost.";
    }
    if (s === "no-act-user") {
      return "Saved here. It was not written to Act! because your sign-in does "
           + "not match an Act! user, and it must not be filed under anyone else.";
    }
    if (s === "not-in-test-allowlist") {
      return "Saved here. Act! sync is limited to the test advisor at present.";
    }
    return "";
  }
  const REQUEUE = new Set(OUTCOMES.filter((o) => o.requeue).map((o) => o.key));

  // A grave outcome is confirmed, and the rule lives with the vocabulary rather
  // than in each view's handler -- so a future irreversible outcome inherits the
  // confirmation instead of needing someone to remember it in two places.
  //
  // The prompt NAMES the person. "Are you sure?" is answered yes reflexively;
  // a name has to be read, and reading it is the entire point of asking.
  function confirmGrave(disposition, item) {
    const o = OUTCOMES.find((x) => x.key === disposition);
    if (!o || !o.grave) return true;

    /* An UNCONFIRMED contact match cannot be used to silence somebody.
     *
     * Do-not-call is firm-wide, permanent, and has no undo in the application.
     * On a review-tier match the person on the phone is quite possibly not the
     * person on the card -- so honouring "stop calling me" would block an
     * advisor who was never contacted, and the record explaining why would name
     * the wrong human being. That is the one outcome here that cannot be
     * corrected by noticing later.
     */
    if (item && item.unconfirmed) {
      global.alert(`This contact was matched to ${(item && item.name) || "this advisor"} `
        + `on a name similarity rather than a confirmed identifier, so the person you reached `
        + `may not be them.

A do-not-call is firm-wide and permanent, and cannot be added `
        + `from an unconfirmed record. Confirm who this is first, or ask an administrator to `
        + `add them directly.`);
      return false;
    }
    return confirm(
      `Add ${(item && item.name) || "this advisor"} to the firm-wide `
      + `do-not-call list?\n\nEvery rep is blocked from calling them, and there `
      + `is no undo in the app.`);
  }

  /* ---------- identity and log out --------------------------------------
   * Static Web Apps resolves /.auth/me at the edge from the session cookie, so
   * it is the signed-in user rather than anything this page asserts.
   *
   * Log out goes through Entra's end-session endpoint, NOT just /.auth/logout.
   * Clearing this site's cookie alone is useless in practice: the browser still
   * holds a live Entra SSO session, so the redirect back into the app signs the
   * user straight in again with no prompt. It reads as a broken button. The
   * site cookie is still cleared first, so an interrupted redirect cannot leave
   * a live local session behind.
   */
  const TENANT = "c1efc78d-a7d7-4998-98b6-08e90af5661f";
  let me = null;

  async function whoAmI() {
    if (me) return me;
    try {
      const r = await fetch("/.auth/me");
      const { clientPrincipal } = await r.json();
      me = clientPrincipal || null;
    } catch { me = null; }   // local dev, no auth in front
    return me;
  }

  async function signOut() {
    // redirect:"manual" is load-bearing, not tidiness. /.auth/logout answers 302
    // to "/", which is an authenticated route, so a following fetch walks 401 ->
    // our own responseOverrides redirect -> /.auth/login/aad -> Entra satisfies
    // it silently from the SSO cookie that is still alive at that instant, and
    // hands back a FRESH session cookie. The logout call re-authenticates. Not
    // following the redirect takes the Set-Cookie that clears the session and
    // stops there.
    try {
      await fetch("/.auth/logout", { credentials: "include", redirect: "manual",
                                     cache: "no-store" });
    } catch { /* going to Entra regardless -- a dead site cookie is not worth blocking on */ }
    me = null;
    // Order matters: site cookie first, Entra SSO second. Reversed, the app is
    // still reachable on the surviving site cookie without touching Entra at all.
    global.location.href = `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/logout`;
  }

  // Only light, disposable menus dismiss on outside input. Edit forms and
  // decisions use their own explicit cancellation and unsaved-change guards.
  if (global.document?.addEventListener) {
  const menuSelector=".list-options[open],.field-list-options[open]";
  document.addEventListener("pointerdown",event=>{
    for(const menu of document.querySelectorAll(menuSelector)) if(!menu.contains(event.target)) menu.open=false;
  },true);
  document.addEventListener("keydown",event=>{
    if(event.key!=="Escape" || event.defaultPrevented) return;
    const menu=event.target.closest?.(menuSelector);
    if(menu){event.preventDefault();event.stopPropagation();menu.open=false;menu.querySelector("summary")?.focus({preventScroll:true});}
  },true);
  document.addEventListener("click",event=>{
    const dialog=event.target;
    if(!dialog.matches?.("dialog.target-picker,dialog.campaign-inbox,dialog#activityDrawer"))return;
    const b=dialog.getBoundingClientRect();
    if(event.clientX<b.left || event.clientX>b.right || event.clientY<b.top || event.clientY>b.bottom)dialog.close();
  });

  }

  // A snapshot for one action. Never edit saved membership or change the call queue here.
function firmLabel(name){
  const clean=String(name||"").replace(/\s*\((?:[A-Z]{2},\s*)?CRD\s*#?\d+\)\s*$/i,"").replace(/,?\s+(?:llc|incorporated|inc|corp|corporation|l\.l\.c)\.?$/i,"");
  const brand={"morgan stanley smith barney":"Morgan Stanley","morgan stanley wealth management":"Morgan Stanley",
    "merrill lynch, pierce, fenner & smith":"Merrill Lynch","ubs financial services":"UBS",
    "raymond james & associates":"Raymond James","j.p. morgan securities":"J.P. Morgan",
    "edward d. jones & co., l.p.":"Edward Jones","ameriprise financial services":"Ameriprise"};
  return Object.hasOwn(brand,clean.toLowerCase())?brand[clean.toLowerCase()]:clean;
}
  function rosterName(team, title, city, members){
    function primary(values, mixed){
      const counts=new Map();
      for (const value of values) {
        const name=String(value||"").trim();
        if(name) counts.set(name,(counts.get(name)||0)+1);
      }
      const sorted=[...counts].sort((a,b)=>b[1]-a[1]);
      if(!sorted.length) return "";
      return sorted[0][1]===sorted[1]?.[1] ? mixed : sorted[0][0];
    }
    const state=primary(members.map(m=>m.state),"Multiple states");
    const firm=primary(members.map(m=>firmLabel(m.firm)),"Multiple firms");
    const place=[city,state].filter(Boolean).join(", ");
    return (team ? ["Team",title,firm,state] : ["Building",place,title,firm])
      .filter(Boolean).join(" · ").slice(0,160);
  }

  function chooseRoster(rows, name, action = "", destinations = null, icons = {}) {
    const people = [...new Map(rows.map(row => [String(row.crd),row])).values()];
    if (!people.length) return Promise.resolve(null);
    const dialog = document.createElement("dialog");
    dialog.className = "outreach-picker";
    dialog.setAttribute("aria-label","Choose advisors");
    dialog.innerHTML = '<header><strong></strong><button type="button" data-cancel>Cancel</button></header>' +
      '<div data-actions></div><section hidden><div><span role="status"></span><button type="button" data-all></button></div>' +
      '<input type="search" placeholder="Search advisors, teams or firms" aria-label="Search advisors, teams or firms">' +
      '<select data-firm aria-label="Filter by firm"><option value="">All firms</option></select>' +
      '<div data-people></div><select hidden aria-label="Destination list"></select>' +
      '<input hidden maxlength="70" placeholder="New list name" aria-label="New list name"><button type="button" data-go></button></section>';
    const find = q => dialog.querySelector(q);
    find("strong").textContent = name;
    const selected = new Set(people);
    const go = find("[data-go]"), search = find("[type=search]"), target = find("select:not([data-firm])"), title = find("[maxlength]");
    const actions = find("[data-actions]"), all = find("[data-all]");
    const firm=find("[data-firm]");
    const firms=new Map();
    const byFirm=new Map();
    for(const row of people){
      const label=firmLabel(row.firm)||"Unknown firm";
      const key=label.toLowerCase();
      const group=firms.get(key)||{label,count:0};
      group.count++;
      firms.set(key,group);
      byFirm.set(row,key);
    }
    firm.hidden=firms.size<2;
    for(const [key,g] of [...firms].sort((a,b)=>a[1].label.localeCompare(b[1].label)))
      firm.add(new Option(g.label+" ("+g.count+")",key));
    firm.onchange=()=>{search.value="";draw();};
    let visible=people;
    const labels = {call:"Call",email:"Email",list:"Add to list"};
    function update(){
      find("[role=status]").textContent = selected.size+" of "+people.length+" selected";
      all.disabled=!visible.length;
      const filtered=search.value.trim() || firm.value;
      all.textContent = filtered
        ? (visible.some(row=>selected.has(row)) ? "Exclude " : "Include ")+(search.value.trim()?"matches":"firm")+" ("+visible.length+")"
        : selected.size === people.length ? "Clear all" : "Select all";
      go.textContent = ({call:"Review calls",email:"Review email",list:"Add to list"})[action]+" ("+selected.size+")";
      go.disabled = !selected.size || (!title.hidden && !title.value.trim());
    }
    function draw(){
      const fragment = document.createDocumentFragment();
      const query = search.value.trim().toLowerCase();
      visible=people.filter(row=>(!firm.value || byFirm.get(row)===firm.value) &&
        [row.name,row.team,row.firm,byFirm.get(row)].some(value=>String(value||"").toLowerCase().includes(query)));
      for (const row of visible) {
        const label=document.createElement("label"), box=document.createElement("input");
        box.type="checkbox";
        box.checked=selected.has(row);
        box.onchange=()=>{ if (box.checked) selected.add(row); else selected.delete(row); update(); };
        const person=document.createElement("span");
        person.textContent=row.name || String(row.crd);
        if(row.team || firms.size>1){
          const detail=document.createElement("small");
          detail.textContent=[row.team,firms.size>1 && firms.get(byFirm.get(row)).label].filter(Boolean).join(" · ");
          person.append(detail);
        }
        label.append(box,person);
        fragment.append(label);
      }
      find("[data-people]").replaceChildren(fragment.childNodes.length ? fragment : "No matching advisors");
      update();
    }
    function begin(kind){
      action=kind;
      actions.hidden=true;
      find("section").hidden=false;
      if (kind==="list" && destinations) {
        target.hidden=false;
        target.add(new Option("Create a new list",""));
        for (const dest of destinations) target.add(new Option(dest.name,dest.id));
        target.onchange=()=>{title.hidden=!!target.value;update();};
        title.hidden=false;
        title.oninput=update;
      }
      draw();
      all.focus({preventScroll:true});
    }
    let selection=null;
    go.onclick=()=>{selection={action,rows:people.filter(row=>selected.has(row)),excludedIds:people.filter(row=>!selected.has(row)).map(r=>r.crd),listId:target.value,name:title.value.trim()};dialog.close();};
    find("[data-cancel]").onclick=()=>dialog.close();
    search.oninput=draw;
    all.onclick=()=>{
      const remove=(search.value.trim() || firm.value) ? visible.some(row=>selected.has(row)) : selected.size===people.length;
      visible.forEach(row=>remove ? selected.delete(row) : selected.add(row));
      draw();
    };
    for (const [key,label] of Object.entries(labels)) {
      const button=document.createElement("button");
      if(icons[key]) button.innerHTML=icons[key];
      button.append(document.createTextNode(label+" ("+people.length+")"));
      button.onclick=()=>begin(key);
      actions.append(button);
    }
    document.body.append(dialog);
    return new Promise(resolve=>{
      dialog.onclose=()=>{dialog.remove();resolve(selection);};
      dialog.showModal();
      if (action) begin(action);
    });
  }

  // Outreach guidance only. The signed-in sender, list rights and eligibility never change.
  function territoryGuide(data, user, grants=[], changed=()=>{}) {
    const norm=s=>String(s||"").trim().toLowerCase();
    const states=data?.states||{};
    const reps=new Map(Object.values(states).filter(t=>t.e).map(t=>[norm(t.e),t]));
    const email=norm(user?.userDetails);
    const own=reps.get(email);
    const choices=own||!email ? [] : [...new Set(grants.map(g=>reps.get(norm(g.email))).filter(Boolean))];
    const key="field-territory:"+email;
    let active=own || (choices.length===1?choices[0]:null);
    if(!active)try{active=choices.find(t=>t.c===sessionStorage.getItem(key))||null;}catch{}
    function select(code){
      if(own||choices.length<2)return;
      active=choices.find(t=>t.c===code)||null;
      try{sessionStorage.setItem(key,active?.c||"");}catch{}
      changed();
    }
    function assigned(owner,state){
      if(!owner)return states[String(state||"").trim().toUpperCase()];
      return [...reps.values()].find(t=>[t.c,t.n,t.e].some(v=>norm(v)===norm(owner)));
    }
    function badge(owner,state){
      const rep=assigned(owner,state);
      if(!rep||rep===active)return null;
      if(!active&&owner)return null;
      const label=active?(own?"Outside territory":"Outside "+active.c):"Territory";
      return {text:label+" · "+rep.c,outside:!!active,
        title:(owner?"ACT! owner":"Territory")+" · "+rep.n+(active&&!own?" · Supporting "+active.n:"")};
    }
    function selector(){
      const pick=document.createElement("select");
      pick.setAttribute("aria-label","Territory reference");
      pick.add(new Option("Show assignments",""));
      for(const t of choices)pick.add(new Option(t.n,t.c));
      pick.value=active?.c||"";
      pick.onchange=()=>select(pick.value);
      return pick;
    }
    async function review(items,action,info){
      if(items.length<2||(!active&&!choices.length))return items;
      const rows=items.map(item=>{
        const {owner,state}=info(item);
        return {item,rep:assigned(owner,state),owner};
      });
      if(!rows.some(r=>r.rep&&r.rep!==active))return items;
      const dialog=document.createElement("dialog");
      dialog.className="territory-review";
      dialog.setAttribute("aria-labelledby","territory-heading");
      dialog.innerHTML='<form method="dialog"><header><div><small></small><h2 id="territory-heading"></h2></div><button value="cancel" aria-label="Cancel" autofocus>×</button></header><div class="territory-select"></div><p></p><ul></ul><section><button value="exclude"></button><button value="all"></button><button value="cancel">Cancel</button></section></form>';
      const el=s=>dialog.querySelector(s),list=el("ul"),exclude=el('[value="exclude"]');
      let keep=items;
      function paint(){
        const outside=rows.filter(r=>active&&r.rep&&r.rep!==active);
        const skip=new Set(outside.map(r=>r.item));
        keep=items.filter(i=>!skip.has(i));
        const unknown=rows.filter(r=>!r.rep).length;
        el("small").textContent=(action==="call"?"Call list":"Email review")+(active?" · "+active.n:"");
        el("h2").textContent=active?outside.length+" of "+items.length+" outside territory":"Whose territory are you supporting?";
        el("p").textContent=active?"ACT! ownership takes priority over state."+(own?"":" You’re signed in as "+email+".")+(unknown?" "+unknown+" unassigned will stay included.":""):"Select a salesperson to check this group. Your account stays the same.";
        list.replaceChildren();
        for(const t of new Set(outside.map(r=>r.rep))){
          const group=document.createElement("li"),label=document.createElement("strong");
          const members=outside.filter(r=>r.rep===t);
          label.textContent=t.n+" · "+members.length;
          group.append(label,document.createTextNode(members.slice(0,3).map(r=>r.item.name||r.item.recipientName||r.item.crd).join(", ")+(members.length>3?" +"+(members.length-3)+" more":"")));
          list.append(group);
        }
        exclude.hidden=!outside.length||!keep.length;
        exclude.textContent="Exclude "+outside.length+" · Keep "+keep.length;
        el('[value="all"]').textContent="Continue with all "+items.length;
      }
      if(choices.length>1){
        const pick=selector();
        pick.addEventListener("change",paint);
        el(".territory-select").append(pick);
      }
      paint();
      document.body.append(dialog);
      return new Promise(resolve=>{
        dialog.onclose=()=>{
          dialog.remove();
          resolve(dialog.returnValue==="all"?items:dialog.returnValue==="exclude"&&keep.length?keep:null);
        };
        dialog.showModal();
      });
    }
    return {choices,select,selector,badge,review,get active(){return active;},own};
  }

  // Preserve review metadata on the array. Prevent omitted advisors returning via saved CCs.
  function territoryRecipients(original,kept){
    if(!kept||kept===original)return kept;
    const selected=new Set(kept);
    const removed=original.filter(item=>!selected.has(item));
    const source=original.sourceList||{name:"Selected advisors",size:original.length};
    kept.sourceList={...source,excludedIds:[...new Set([...(source.excludedIds||[]),...removed.map(i=>String(i.contactId||i.crd))])]};
    const summary=original.eligibilitySummary;
    if(summary)kept.eligibilitySummary={...summary,selected:summary.selected-removed.length,included:kept.length};
    return kept;
  }

  global.Dial = {
    territoryGuide, territoryRecipients,
    chooseRoster, rosterName, firmLabel,
    init, state, OUTCOMES, outcomeLabel, actNotice, PURPOSES, purposeLabel,
    onChange: (fn) => { listeners.push(fn); return () => {
      const i = listeners.indexOf(fn); if (i !== -1) listeners.splice(i, 1); }; },
    add, addMany, addToList, removeFromList, remove, clear, move, inQueue, isDnc, isDne, contactRestrictions, telHref,
    setContactRouteVersion, routeStatus, emailRouteStatus, setEmailPolicy,
    tierCanEmail, emailTierKey, identityTierLabel, currentRoute, reconcileRoute, reconcileRoutes,
    startTemporaryQueue, temporaryLists, isTemporaryQueue: () => temporaryQueues.has(state.listId),
    start, pause, end, current, remaining, advance, requeue, back, canBack, queueInProgress, confirmCallSwitch,
    // What was recorded for this person on this pass, if anything. Drives the
    // "you logged X" line, so a correction is made knowingly.
    lastOutcome: (crd) => state.done.get(String(crd)) || null,
    log, history, currentListRun,
    refreshQueue, refreshDnc, dropSuppressed,
    isKeyContact, isDueDiligence, isScheduler, flagsOf, setFlag, fetchFlags,
    flagMembersOf, flaggedByMe, flaggedByOthers,
    loadSettings, saveSettings, setting, readListDelegates, saveListDelegates,
    loadLists, readList, readLists, listOwners, updateSavedList, deleteSavedList, saveNewList, openList, createList, replaceList, renameList, deleteList, startCycle,
    refreshProgress, preferredListId,
    // How far through this pass the rep is. Derived, never stored.
    progress: () => ({ done: state.done.size, total: state.items.length,
                       left: Math.max(0, state.items.length - state.done.size) }),
    isDone: (crd) => state.done.has(String(crd)),
    setAuto, armAuto, cancelAuto, say, REQUEUE, confirmGrave,
    whoAmI, signOut,
    AUTO_MIN, AUTO_MAX, MAX_QUEUE, capacity, listParts,
  };
})(window);
