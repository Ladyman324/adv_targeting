/* Field view — "who is worth seeing near me, and can I reach them".
 *
 * Loads geographic tiles rather than the national contacts file. A rep in
 * Washington DC pulls ~430 KB of the cells around them instead of 7.6 MB of the
 * whole country, and gets everyone within range regardless of which side of a
 * state line they sit on -- which state sharding would have got wrong for 77%
 * of them.
 *
 * Deliberately not a responsive version of index.html. Same data, different
 * question: that page is for exploring a universe, this one is for the next
 * ninety minutes.
 */

const CELL = 0.25;                 // degrees; a cell is ~17 miles across
const RADII = [25, 50, 100];       // miles, in the order "Search wider" walks
const THIN = 20;                   // below this, widen without being asked
const PAGE = 200;                  // rows added per "Show more"

// Stamped by src/web_assets.py from metadata time plus every deployed JSON
// byte. Field data still revalidates, but the shared build ID prevents stale
// same-day rebuilds and keeps every first-party data request explicit.
const DATA_VERSION = "20261219T103004Z-0ffaf9e46e1a6eb6";
const dataUrl = file => {
  const path = file.startsWith("data/") ? file : `data/${file}`;
  return `${path}${path.includes("?") ? "&" : "?"}v=${encodeURIComponent(DATA_VERSION)}`;
};
Dial.setContactRouteVersion(DATA_VERSION);


let INDEX = null;
let COL = {};
const TILE_CACHE = new Map();
const TILE_REQUESTS = new Map();

/* ---- TEMPORARY: field-view timing ----------------------------------------
 * The same instrument the desktop carries, so the two can be compared on the
 * same axes. Remove once the performance questions are settled.
 *
 * Measures the three things that are separately fixable and that file sizes
 * cannot tell apart: NETWORK (tile and shard fetches), CPU (the TILE_CACHE
 * flatten every sheet open does, and the distance sort), and the dialer's boot.
 *
 * `PERF.report()` in the console prints the table.
 */
const PERF = window.PERF = {
  t0: performance.now(),
  spans: [],
  usableAt: null,
  mark(name){ performance.mark(name); },
  add(name, ms){ this.spans.push([name, ms]); },
  async time(name, fn){
    const start = performance.now();
    try { return await fn(); }
    finally {
      const ms = performance.now() - start;
      this.spans.push([name, ms]);
      performance.measure(name, { start, duration: ms });
    }
  },
  report(){
    const rows = this.spans.map(([n, ms]) => ({ phase: n, ms: +ms.toFixed(1) }));
    if (this.usableAt != null)
      rows.push({ phase: "→ list usable after", ms: +(this.usableAt - this.t0).toFixed(1) });
    rows.push({ phase: "tiles cached", ms: TILE_CACHE.size });
    rows.push({ phase: "rows cached",
                ms: [...TILE_CACHE.values()].reduce((n, t) => n + t.length, 0) });
    if (performance.memory)
      rows.push({ phase: "JS heap MB", ms: +(performance.memory.usedJSHeapSize / 1e6).toFixed(1) });
    console.table(rows);
    return rows;
  },
};
let ROWS = [];                     // the current result set
let expandedAdvisorCrd = "";
let NOTE = "";                     // status headline, kept apart from the
                                   // suffixes render() appends
let limit = PAGE;
let HERE = null;                   // {lat, lon}
let radiusIdx = 0;                 // index into RADII
let ME = null;
let NAMES = null;                  // {shards:Set, split:Set, unplaced:n}
const NAME_CACHE = new Map();      // shard key -> rows
let searchSeq = 0;                 // guards against out-of-order responses
let searchDetailsObserver = null;

const CHIPS = { direct: false, crm: false, assets: false, ranked: false };

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function money(v){
  if (!(v > 0)) return "";
  if (v >= 1e9) return "$" + (v / 1e9).toFixed(1) + "B";
  if (v >= 1e6) return "$" + (v / 1e6).toFixed(v >= 1e7 ? 0 : 1) + "M";
  if (v >= 1e3) return "$" + Math.round(v / 1e3) + "K";
  return "$" + Math.round(v);
}

/* ---------- identity --------------------------------------------------- */
// Static Web Apps resolves this at the edge from the session cookie, so it is
// the signed-in user rather than anything this page asserts.
async function whoAmI(){
  const p = await Dial.whoAmI();
  if (p) $("who").textContent = p.userDetails || "";
  return p;
}

/* ---------- tiles ------------------------------------------------------- */
// EIC's book by product, and the territory map. Both are small, whole-file
// lookups rather than tile columns -- act_assets is 70 KB gzipped and
// territories under 4 KB, against a tile rebuild and a bigger payload on every
// pan. Neither blocks the map: a rep who cannot reach them still gets names,
// numbers and the call list, which is what the field view is for.
let BOOK = null;      // Shared book indexed by CRD and ACT! contact key
ActAddresses.setAssetBook(() => BOOK);
let BOOK_STATE = "idle"; // idle | loading | ready | failed
let TERR = null;      // {states:{XX:{c,n,e}}, national:{...}}

function syncAssetChip(){
  const ready = BOOK_STATE === "ready";
  const chip = $("assetChip");
  chip.disabled = !ready;
  chip.setAttribute("aria-pressed", String(ready && CHIPS.assets));
  chip.classList.toggle("on", ready && CHIPS.assets);
  chip.title = ready ? "Show contacts with an approved EIC account book"
    : BOOK_STATE === "failed" ? "EIC account-book data is unavailable"
    : "Loading EIC account-book data";
}

async function loadExtras(){
  const grab = async (url) => {
    try { const r = await fetch(url); return r.ok ? await r.json() : null; }
    catch { return null; }
  };
  BOOK_STATE = "loading";
  const [book, territories] = await Promise.all([grab(dataUrl("act_assets.json")),
                                                  grab(dataUrl("territories.json"))]);
  BOOK = book && book.advisors ? book : null;
  BOOK_STATE = BOOK ? "ready" : "failed";
  ActAddresses.refreshAssetDisplay();
  TERR = territories;
  fieldGuide=Dial.territoryGuide(TERR,ME,[],refreshTerritoryBadges);
  if(!fieldGuide.own && ME?.userDetails && Object.keys(TERR?.states||{}).length){
    const grants=await Dial.listOwners().catch(()=>[]);
    fieldGuide=Dial.territoryGuide(TERR,ME,grants,refreshTerritoryBadges);
  }
  territorySetting();
  refreshTerritoryBadges();
  const clearedAssets = BOOK_STATE === "failed" && CHIPS.assets;
  if (BOOK_STATE === "failed") CHIPS.assets = false;
  syncAssetChip();
  // This lookup is intentionally off the first-paint path. Reconcile an
  // already-visible list once it arrives so its filter and badge switch to the
  // same current book without requiring another search.
  if (ROWS.length) render(ROWS);
  if (clearedAssets) {
    const status = $("status");
    status.classList?.remove("field-status-quiet");
    status.textContent += " · EIC account-book data is unavailable; the EIC Assets filter was turned off.";
  }
}

const bookFor = (crd) => (BOOK && BOOK.advisors[String(crd)]) || null;
syncAssetChip();
// Territory is a function of STATE, not of any CRM field -- see
// src/build_territories.py for why that is more accurate than the field it
// replaces, not merely a substitute for it.
const territoryFor = (state) => (TERR && TERR.states[String(state || "").toUpperCase()]) || null;

async function loadIndex(){
  if (INDEX) return INDEX;
  const start = performance.now();
  INDEX = await (await fetch(dataUrl("tile_index.json"))).json();
  PERF.add("tile_index:fetch", performance.now() - start);
  INDEX.columns.forEach((c, i) => { COL[c] = i; });
  // Built here rather than by the caller: neighbourhood() depends on it, and a
  // Set assembled later in an unrelated async block is exactly the ordering
  // that works on a fast connection and fails on a slow one.
  INDEX.cellSet = new Set(INDEX.cells);
  return INDEX;
}

// Every populated cell that could hold an advisor within `miles`.
function neighbourhood(lat, lon, miles){
  const span = Math.ceil(miles / 17) + 1;
  const ci = Math.round(lat / CELL), cj = Math.round(lon / CELL);
  const keys = [];
  for (let di = -span; di <= span; di++)
    for (let dj = -span; dj <= span; dj++)
      keys.push(`${ci + di}_${cj + dj}`);
  // Only cells the builder wrote. In sparse country most of the square is
  // empty, and a screenful of 404s is a slow answer for no reason.
  return keys.filter((k) => INDEX.cellSet.has(k));
}

async function loadTiles(keys){
  const out = [];
  const fresh = keys.filter((k) => !TILE_CACHE.has(k));
  const start = performance.now();
  await Promise.all(keys.map(async (k) => {
    if (!TILE_CACHE.has(k) && !TILE_REQUESTS.has(k)) {
      const request = (async () => {
        const response = await fetch(dataUrl(`tiles/${k}.json`));
        if (!response.ok) return [];
        const { rows } = await response.json();
        TILE_CACHE.set(k, rows);
        return rows;
      })().finally(() => TILE_REQUESTS.delete(k));
      TILE_REQUESTS.set(k, request);
    }
    out.push(...(TILE_CACHE.get(k) || await TILE_REQUESTS.get(k)));
  }));
  // Cached calls cost nothing and would drown the useful ones in noise.
  if (fresh.length)
    PERF.add(`tiles:fetch (${fresh.length} new of ${keys.length}, `
             + `${out.length.toLocaleString()} rows)`, performance.now() - start);
  return out;
}

function milesBetween(lat, lon, r){
  const dy = (r[COL.lat] - lat) * 69.0;
  const dx = (r[COL.lon] - lon) * 69.0 * Math.cos(lat * Math.PI / 180);
  return Math.hypot(dx, dy);
}

/* ---------- filtering --------------------------------------------------- */
const REACHES_PERSON = new Set(["direct", "extension"]);
const isDirect = (r) => REACHES_PERSON.has(r[COL.phone_kind]);
// Two questions, not one. "EIC relationship" used to mean owner-recorded OR
// assets>0, which sounded like "they are a client" and overwhelmingly was not:
// across the map 25,775 advisors have an owner in Act! and only 2,926 have any
// assets -- and all but TWO of those already had an owner. So the union was
// 89% CRM entries wearing a label that implied money.
//
// A rep looking for existing clients and a rep avoiding a colleague's contact
// are doing different jobs, and the second list is nine times the size of the
// first. Splitting them makes the 2,926 reachable at all.
const isCRM = (r) => !!(r.actContact || r[COL.owner] || /^(ACT!|CRM)$/i.test(r[COL.source]));
function hasAssets(r){
  return BOOK_STATE === "ready" && AssetProductFilters.matches(bookFor(r[COL.crd]));
}
const isRanked = (r) => r[COL.ranked] === 1;
const rankedYear = (r) => COL.ranked_year == null ? null : (r[COL.ranked_year] || null);

function passes(r, filters = CHIPS){
  if (filters.direct && !isDirect(r)) return false;
  if (filters.crm && !isCRM(r)) return false;
  if (filters.assets && !hasAssets(r)) return false;
  if (filters.ranked && !isRanked(r)) return false;
  return true;
}

/* ---------- rendering --------------------------------------------------- */
const FIELD_PHONE_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none"
    stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
  <path d="M22 16.9v3a2 2 0 0 1-2.2 2 18.5 18.5 0 0 1-8.1-2.9
    18 18 0 0 1-5.5-5.5 18.5 18.5 0 0 1-2.9-8.1A2 2 0 0 1 5.3 3h3
    a2 2 0 0 1 2 1.7l.5 3a2 2 0 0 1-.5 2.1L9 11a14.5 14.5 0 0 0 5.5 5.5l1.2-1.2
    a2 2 0 0 1 2.1-.5l2.5.5a2 2 0 0 1 1.7 1.6Z"/>
</svg>`;
const FIELD_MAIL_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none"
    stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
  <rect x="3" y="5" width="18" height="14" rx="2"/>
  <path d="m4 7 8 6 8-6"/>
</svg>`;

function setFinderStatus(message) {
  const status = $("status");
  status.classList.remove("field-status-quiet");
  status.textContent = message;
}

function fieldResultsInOrder(rows) {
  const sort = $("fieldSort").value;
  if (sort === "name") return rows.sort((a,b) => String(a[COL.name] || "").localeCompare(
    String(b[COL.name] || ""), undefined, { sensitivity:"base" }));
  if (!HERE) return rows;
  const distance = new Map(rows.map(r => [r, Number.isFinite(r[COL.lat]) && Number.isFinite(r[COL.lon])
    ? milesBetween(HERE.lat, HERE.lon, r) : Infinity]));
  return rows.sort((a,b) => distance.get(a) - distance.get(b));
}

function updateFromAct(row,u){
  if(!u)return;
  if("businessPhone" in u && (u.direct || !isDirect(row))){
    row[COL.phone]=u.businessPhone;row[COL.phone_pretty]=u.businessPhone;row[COL.phone_kind]=u.direct?"direct":"office";
  }
  if("mobilePhone" in u)row[COL.mobile]=u.mobilePhone;
  if(u.emailAddress)row[COL.email]=u.emailAddress;
  if("jobTitle" in u && COL.title!==undefined)row[COL.title]=u.jobTitle;
  if("liveTeam" in u){
    row[COL.team_key]=u.liveTeam?.key||"";
    row[COL.team]=u.liveTeam?.n||u.department||"";
    row[COL.team_size]=u.liveTeam?.m.length||0;
  }
  if(row.actContact)window.ActQuality.patchContact(row.actContact);
}
window.addEventListener("act-updated",({detail:{key,fields}})=>{
  const row=ROWS.find(r=>String(r[COL.crd])===key);
  if(row){updateFromAct(row,fields);if(expandedAdvisorCrd===key)render(ROWS);}
});
function render(rows, note){
  if(window.ActQuality?.updates.size)for(const r of rows)updateFromAct(r,window.ActQuality.updates.get(String(r[COL.crd])));
  ROWS = rows;
  if (note !== undefined) { NOTE = note; limit = PAGE; }

  const matched = fieldResultsInOrder(rows.filter(r => passes(r) && Outreach.matchesOutreach(fieldRules.find,r[COL.crd])));
  const shown = matched.slice(0, limit);
  if (!shown.some(row => String(row[COL.crd]) === expandedAdvisorCrd)) expandedAdvisorCrd = "";
  const count = $("fieldResultCount");
  count.hidden = false;
  count.textContent = `${matched.length.toLocaleString()} ${matched.length === 1 ? "advisor" : "advisors"}`;
  const status = $("status");
  status.classList.toggle("field-status-quiet", matched.length > 0);
  status.innerHTML = NOTE
    + (matched.length !== rows.length
        ? ` &middot; ${matched.length.toLocaleString()} after filters` : "")
    + (shown.length < matched.length
        ? ` &middot; showing ${shown.length.toLocaleString()}` : "");

  const list = $("list");
  const current = list.querySelector(".field-advisor-detail:not([hidden])");
  const keep = current?.dataset.crd === expandedAdvisorCrd ? current : null;
  const focused = keep?.contains(document.activeElement) ? document.activeElement : null;
  list.innerHTML = shown.map((r, i) => `<li>${contactRowHtml(r, i)}</li>`).join("");
  list._shown = shown;
  const expanded = list.querySelector(".field-advisor-detail:not([hidden])");
  if (keep && expanded) {
    keep.id = expanded.id;
    keep.dataset.slot = expanded.dataset.slot;
    expanded.replaceWith(keep);
    focused?.focus({ preventScroll:true });
    updateInlineAssets(keep, shown[expanded.dataset.slot], keep._practice);
  } else if (expanded) {
    mountInlineAdvisor(expanded, shown[expanded.dataset.slot]);
  } else {
  }
  watchSearchDetails(shown);
  if (shown.length) loadTouches();

  $("more").hidden = shown.length >= matched.length;
  if (!$("more").hidden) {
    const left = matched.length - shown.length;
    $("more").textContent = `Show ${Math.min(PAGE, left).toLocaleString()} more `
      + `(${left.toLocaleString()} left)`;
  }
  // Widening is how a filtered list gets refilled rather than abandoned: with
  // "EIC relationship" on, Memphis returns 7 people inside 25 miles.
  const next = RADII[radiusIdx + 1];
  $("wider").hidden = !HERE || !next;
  if (!$("wider").hidden) $("wider").textContent = `Search wider (${next} miles)`;
}

const touches = new Map();
let requestedTouches = false;
function rememberTouch(id, at, kind) {
  const time = Date.parse(at);
  if (!Number.isFinite(time) || time > Date.now() || touches.get(String(id))?.time >= time) return;
  touches.set(String(id), {time, kind});
}
function touchBadge(id) {
  const touch = touches.get(String(id));
  if (!touch) return "";
  const age = Outreach.interactionAge(touch.time);
  const title = ({call:"Connected call",meeting:"Meeting",email:"Inbound email"})[touch.kind] + " · " + new Date(touch.time).toLocaleDateString();
  const symbol = touch.kind === "call" ? FIELD_PHONE_ICON : touch.kind === "meeting" ? fieldCalendarIcon :
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 5 5 19M5 6v13h13"/></svg>';
  return `<span class="field-touch" role="img" aria-label="${esc(title)}" title="${esc(title)}">${symbol}${age}</span>`;
}
function loadTouches() {
  if (requestedTouches) return;
  requestedTouches = true;
  // Use existing bulk reads. Never request one ACT! timeline per visible row.
  function drawTouches() {
    for (const detail of document.querySelectorAll(".advisor-rows .field-advisor-detail"))
      detail.parentElement.querySelector("[data-touch]").innerHTML = touchBadge(detail.dataset.crd);
  }
  Outreach.relationships().then(data => {
    for (const [kind,source] of [["meeting",data.meeting],["call",data.connected]])
      for (const [id,time] of source) rememberTouch(id,new Date(time).toISOString(),kind);
    drawTouches();
    if (listsOpen && fieldList && memberSort === "touch") renderFieldMemberRows();
  }).catch(()=>{});
  fetch("/api/log?mine=1&limit=100", {cache:"no-store"}).then(response => response.ok ? response.json() : {}).then(data => {
    for (const row of data.events || []) {
      if (row.disposition === "connected") rememberTouch(row.crd, row.at, "call");
    }
    drawTouches();
  }).catch(() => {});
  fetch("/api/email?op=activity_filter_summary", {cache:"no-store"}).then(response => {
    if (!response.ok) throw Error();
    return response.json();
  }).then(data => {
    for (const [id, at] of data.replyEntries || []) rememberTouch(id, at, "email");
    drawTouches();
  }).catch(() => { requestedTouches = false; });
}

function actAddress(primary) {
  if (!primary) return "";
  return [primary.line1,primary.line2,primary.line3,primary.city,
    [primary.state,primary.postalCode].filter(Boolean).join(" ")].filter(Boolean).join(", ");
}

function memberSnapshotRow(item, contact) {
  const row = [];
  const snapshot = contact ? ActAddresses.snapshot(contact) : item;
  for (const field of ["crd","name","firm","city","state"]) row[COL[field]] = snapshot[field] || "";
  if (contact) {
    row.actContact = contact;
    row[COL.title] = contact.title;
    row[COL.owner] = contact.owner;
    row[COL.phone] = snapshot.phone;
    row[COL.phone_kind] = snapshot.phoneKind;
    row[COL.email] = snapshot.email;
    row[COL.sal] = contact.greeting;
    row[COL.source] = snapshot.contactSource;
    row[COL.tier] = snapshot.contactTier;
    row[COL.working_address] = actAddress(contact.primary);
    const p=contact.primary;
    if (p?.line1) row[COL.office]=[p.line1,p.city,p.postalCode].join("|");
  } else row.pendingMember = true;
  return row;
}

async function resolveFieldRow(item) {
  await loadIndex();
  const id = String(item.crd);
  if (ActAddresses.isContactKey(id)) {
    const [contact] = await ActAddresses.loadListContacts([item]);
    return contact && memberSnapshotRow(item,contact);
  }
  return item.row || rowByCrd(id) || locateFlagged(id,item.name);
}

function showOffice(detail,row) {
  const box = detail.querySelector("[data-location]");
  function display(address, alternates = []) {
    const location = encodeURIComponent(address);
    const url = /iPhone|iPad|iPod/.test(navigator.userAgent) ?
      "https://maps.apple.com/?daddr=" + location : "https://www.google.com/maps/dir/?api=1&destination=" + location;
    box.innerHTML = (address ? `<a href="${url}" target="_blank" rel="noopener noreferrer" aria-label="Directions to ${esc(address)}">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 10c0 5-7 12-7 12S5 15 5 10a7 7 0 1 1 14 0Z"/><circle cx="12" cy="10" r="2"/></svg>
      <span>${esc(address)}</span><span aria-hidden="true">↗</span></a>` : "") +
      alternates.map(candidate => `<small>${esc(candidate.source)} lists ${esc(actAddress(candidate.address))}</small>`).join("");
    box.hidden = !box.textContent.trim();
  }
  const fallback = row[COL.working_address] || (String(row[COL.office] || "").split("|")[0].trim() ? fieldWorkingAddress(row) : "");
  display(fallback);
  const id = String(row[COL.crd]);
  if (!/^\d+$/.test(id)) return;
  fetch("/api/contact-address?crd=" + encodeURIComponent(id),{cache:"no-store"})
    .then(response => response.ok ? response.json() : null).then(data => {
      if (box.isConnected && data?.status === "linked")
        display(data.primary?.line1 ? actAddress(data.primary) : fallback, data.candidates);
    }).catch(() => {}); // The published working office remains usable offline.
}

function contactRowHtml(r, i, depth = 0){
  const distance = HERE && !r.remoteCell ? milesBetween(HERE.lat,HERE.lon,r) : NaN;
  const dist = Number.isFinite(distance) ? `${distance.toFixed(1)} mi` : "";
  const badges = advisorBadges(r,depth === "member" && isActiveMemberList());
  const sub = esc(r[COL.firm] || "");
  const location = [r[COL.city], r[COL.state]].filter(Boolean).join(", ");
  const where = [location, dist].filter(Boolean).map(esc).join(" &middot; ");
  const title = esc(r[COL.title] || "");
  const name = esc(r[COL.name]);
  const telUrl = Dial.telHref(r[COL.crd], r[COL.phone]);
  const tel = !r[COL.phone] ? ""
    : !telUrl
      ? `<span class="blocked" title="Do not call" aria-label="${name} &mdash; do not call">&#9940;</span>`
      : `<a class="call${isDirect(r) ? "" : " office"}" href="${esc(telUrl)}"
         data-call="${esc(r[COL.crd])}" aria-label="Call ${name}">${FIELD_PHONE_ICON}</a>`;
  const controlledEmail = r.actContact ? !!ActAddresses.emailRecipient(r.actContact) : r[COL.email]
    && Dial.tierCanEmail(r[COL.tier], r[COL.source] || "");
  const mail = Dial.isDne(r[COL.crd]) || !r[COL.email] || (r.actContact && !controlledEmail) ? "" : controlledEmail
    ? `<a class="mail" href="#" data-mail="${esc(r[COL.crd])}"
         aria-label="Email ${name}">${FIELD_MAIL_ICON}</a>`
    : `<a class="mail" href="mailto:${esc(r[COL.email])}"
         title="Opens outside the app; nothing is logged and app suppression controls do not apply"
         aria-label="Open a raw email to ${name}">${FIELD_MAIL_ICON}</a>`;
  const expanded = !depth && expandedAdvisorCrd === String(r[COL.crd]);
  const detailId = `fieldAdvisorDetail-${depth}-${i}`;
  return `
    <div class="field-advisor-summary">
      <div class="field-advisor-header">
        <button type="button" class="who" data-open="${i}" aria-expanded="${expanded}" aria-controls="${detailId}">
          <span class="nm" title="${name}">${name}</span>
          ${sub ? `<span class="sub" title="${sub}">${sub}</span>` : ""}
          ${where || title ? `<span class="dist" title="${title}"><span>${title}</span>${title && where ? " · " : ""}${where}</span>` : ""}
        </button>
        <div class="field-row-actions">
          <button type="button" class="field-row-chevron" data-expand-advisor="${i}"
            aria-label="${expanded ? "Collapse" : "Expand"} ${name}" aria-expanded="${expanded}" aria-controls="${detailId}">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 10 5 5 5-5"/></svg>
          </button>
          ${fieldPersonActionButton(r[COL.crd], r[COL.name])}
        </div>
      </div>
      <div class="contact-bottom">
        <div class="contact-badges">${badges}</div>
        <div class="acts"${r.directoryOnly && !r[COL.phone] && !r[COL.email]?" hidden":""}>${tel || '<span aria-label="Phone unavailable">'+FIELD_PHONE_ICON+'</span>'}${mail || '<span aria-label="Email unavailable">'+FIELD_MAIL_ICON+'</span>'}</div>
      </div>
    </div>
    <div class="field-advisor-detail" id="${detailId}" data-slot="${i}" data-crd="${esc(r[COL.crd])}"${expanded ? "" : " hidden"}></div>
  `;
}

function isActiveMemberList() {
  return fieldList?.smart ? standingKindOf(Dial.state.listId) === fieldList.smart : fieldList?.id === Dial.state.listId;
}

let fieldGuide, territoryReady;
function fieldAssignment(item){
  const id=String(item.crd||item.contactId);
  const row=item.row;
  const act=ActAddresses.isContactKey(id) && ActAddresses.current(id);
  return {owner:act?.owner || (row && row[COL.owner]) || INDEX?.owners?.[id] || item.owner,
    state:act?.primary?.state || (row && row[COL.state]) || item.state};
}
function refreshTerritoryBadges(){
  for(const node of document.querySelectorAll("[data-territory-id]")){
    const badge=fieldGuide?.badge(node.dataset.owner||INDEX?.owners?.[node.dataset.territoryId],node.dataset.state);
    const owner=node.dataset.owner||INDEX?.owners?.[node.dataset.territoryId]||"";
    node.hidden=!badge&&!owner;
    node.textContent=badge?.text||owner;
    node.title=badge?.title||"EIC relationship owner";
    node.className=badge?"badge territory-tag"+(badge.outside?" outside":""):owner?"badge owned":"territory-tag";
  }
}
function territoryBadge(r){
  const id=r[COL.crd],owner=r[COL.owner]||INDEX?.owners?.[id],state=r[COL.state];
  const badge=fieldGuide?.badge(owner,state);
  return `<span class="${badge?"badge territory-tag"+(badge.outside?" outside":""):owner?"badge owned":"territory-tag"}" data-territory-id="${esc(id)}" data-owner="${esc(owner||"")}" data-state="${esc(state||"")}" title="${esc(badge?.title||"EIC relationship owner")}" ${badge||owner?"":"hidden"}>${esc(badge?.text||owner||"")}</span>`;
}
function territorySetting(){
  const slot=$("fieldTerritorySetting");
  if(!slot||!fieldGuide?.choices.length)return;
  slot.hidden=false;
  slot.replaceChildren("Supporting");
  if(fieldGuide.choices.length>1)slot.append(fieldGuide.selector());
  else slot.append(" · "+fieldGuide.active.n);
  const note=document.createElement("small");
  note.className="set-sub";
  note.textContent="Territory guidance only. Calls and emails stay under your account.";
  slot.append(note);
}
async function fieldReview(items,action){
  if(items.length<2)return items;
  await territoryReady;
  if(!fieldGuide)return items;
  await loadIndex();
  if(items.some(i=>ActAddresses.isContactKey(i.crd)&&!ActAddresses.current(i.crd)))await ActAddresses.loadListContacts(items);
  return fieldGuide.review(items,action,fieldAssignment);
}
async function fieldEmailReview(recipients){
  return Dial.territoryRecipients(recipients,await fieldReview(recipients,"email"));
}
async function reviewFieldQueue(items,name){
  const eligible=items.filter(it=>it.phone&&!it.unconfirmed&&!Dial.isDnc(it.crd));
  const keep=await fieldReview(eligible,"call");
  if(!keep)return false;
  if(keep===eligible)return true;
  // Refresh stale numbers only for a new, reduced queue. Never bypass the dialer's checks.
  const callable=[];
  for(let i=0;i<keep.length;i+=8){
    const chunk=await Promise.all(keep.slice(i,i+8).map(async item=>{
      if(Dial.routeStatus(item).ok)return item;
      const row=await resolveFieldRow(item);
      return row && Dial.currentRoute(item,snapshotOf(row));
    }));
    callable.push(...chunk.filter(it=>it&&Dial.routeStatus(it).ok&&!Dial.isDnc(it.crd)));
  }
  if(!callable.length)throw Error("No verified phone numbers remain.");
  if(!await Dial.confirmCallSwitch(undefined,{resumeCurrent:true}))return false;
  Dial.cancelAuto();
  await Dial.startTemporaryQueue(callable,name.slice(0,55)+" · "+callable.length+" selected");
  sessCollapsed=false;
  selectFieldSection("advisors");
  renderDial();
  return false;
}

function advisorBadges(r, suppressMembership = false) {
  const assetBook = bookFor(r[COL.crd]);
  const total = assetBook && ["acv","lcv","mf","midcap"].reduce((sum,key) => sum + (assetBook[key] || 0),0);
  return [
    territoryBadge(r),
    assetBook ? `<span class="badge money" title="${assetBook.t === "high" ? "Inferred ACT economic link; contact identity is evaluated separately" : "EIC account book on file"}">${total > 0 ? esc(money(total)) : "EIC book"}</span>` : "",
    isRanked(r) ? `<span class="badge rank" title="Barron's or Forbes ranked">★ ${esc(rankedYear(r) || "")}</span>` : "",
    r.actContact ? '<span class="badge owned">ACT! · No CRD</span>' : "",
    `<span data-touch>${touchBadge(r[COL.crd])}</span>`,
    suppressMembership ? "" : activeListBadge(r[COL.crd]),
  ].join("");
}

function activeListBadge(crd) {
  if (!Dial.inQueue(crd)) return "";
  const name = esc(Dial.state.listName || "Call list");
  return `<span class="badge queued" title="In ${name}" role="img" aria-label="In ${name}">
    <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m3 8 3 3 7-7"/></svg><span>${name}</span></span>`;
}

function refreshFinderMembership() {
  for (const list of document.querySelectorAll(".advisor-rows")) refreshRowBadges(list);
}

function refreshRowBadges(list) {
  for (const [i,row] of (list._shown || []).entries()) {
    const badges = list.children[i]?.querySelector(".contact-badges");
    if (!badges) continue;
    const badge = badges.querySelector(".queued");
    const next = list.closest("#fieldMemberRows") && isActiveMemberList() ? "" : activeListBadge(row[COL.crd]);
    if (badge?.getAttribute("aria-label") === (next ? "In " + (Dial.state.listName || "Call list") : undefined)) continue;
    badge?.remove();
    if (next) badges.insertAdjacentHTML("beforeend", next);
  }
}

function updateInlineAssets(detail, row, practice) {
  const slot = detail.querySelector("[data-inline-assets]");
  if (slot) {
    const assets = withEic(row, practice, true);
    slot.innerHTML = assets;
    slot.hidden = !assets;
  }
}

// Retain the underlying rows, expanded activity and scroll position while browsing a roster.
const rosterStack = [];
function closeRoster(back = false) {
  if (!rosterStack.length) return;
  let pane;
  do {
    pane = rosterStack.pop();
    pane.remove();
  } while (!back && rosterStack.length);
  const previous = rosterStack.at(-1);
  if (previous) {
    previous.hidden = false;
    previous.scrollTop = previous._offset;
  } else {
    for (const el of document.querySelectorAll("[data-roster-inert]")) {
      el.inert = false;
      delete el.dataset.rosterInert;
    }
  }
  pane._opener?.focus({preventScroll:true});
}

async function openRoster(trigger, row, neighbors = null, single = false) {
  const team = !neighbors && !single;
  const key = single ? "advisor:" + row[COL.crd] : team ? "team:" + (row[COL.team_key] || row[COL.team]) : "office:" + row[COL.office] + ":" + row[COL.crd];
  const previous = rosterStack.at(-1);
  if (rosterStack.some(view => view._key === key)) {
    while (rosterStack.at(-1)._key !== key) closeRoster(true);
    return;
  }
  if (previous) {
    previous._offset = previous.scrollTop;
    previous.hidden = true;
  } else {
    for (const el of [...$("fieldAdvisors").children, $("lists"), $("fieldHistory")]) {
      if (el.id === "fieldListDock" || el.inert) continue;
      el.dataset.rosterInert = "";
      el.inert = true;
    }
  }
  const pane = document.createElement("section");
  pane._opener = trigger;
  pane._key = key;
  pane.className = "field-roster";
  pane.setAttribute("role","dialog");
  const title = single ? "Advisor" : team ? row[COL.team] : "Other advisors in this building";
  pane.setAttribute("aria-label",title);
  pane.innerHTML = `<header>
    ${previous ? '<button type="button" data-back>‹ Back</button>' : ""}
    <h2>${esc(title)}</h2><button type="button" data-close>Close</button></header>
    <div class="roster-tools">
      <p>${esc(team ? row[COL.firm] || "" : fieldWorkingAddress(row))}</p>
      <div data-team-book></div>
      <div class="field-search">${fieldSearchIcon}<input type="search" aria-label="Search this roster" placeholder="Search advisors or firms"></div>
      <div class="roster-chips" role="group" aria-label="Roster filters"></div>
      <div class="roster-action-line"><p role="status">Loading advisors…</p><button type="button" data-outreach disabled>Actions ▴</button></div>
    </div><ul class="roster-rows advisor-rows"></ul><div class="roster-missing"></div>`;
  document.body.append(pane);
  rosterStack.push(pane);
  pane.querySelector("[data-close]").onclick = () => closeRoster();
  pane.querySelector("[data-close]").focus({preventScroll:true});
  if (previous) pane.querySelector("[data-back]").onclick = () => closeRoster(true);
  pane.addEventListener("keydown",event => {
    if (event.key !== "Escape" || event.defaultPrevented || pane.querySelector("dialog[open]")) return;
    if (event.target.matches("input") && event.target.value) return;
    event.preventDefault();
    closeRoster(true);
  });
  const search = pane.querySelector("input");
  const list = pane.querySelector("ul");
  const status = pane.querySelector('[role="status"]');
  if (single) {
    pane.querySelector(".roster-tools").remove();
    list._shown = [row];
    list.innerHTML = `<li>${contactRowHtml(row,0,rosterStack.length)}</li>`;
    setAdvisorExpanded(list.firstElementChild,row,true);
    return;
  }
  const filters = {};
  const chips = pane.querySelector(".roster-chips");
  for (const original of $("chips").children) {
    const button = original.cloneNode(true);
    const filter = button.dataset.chip;
    button.removeAttribute("id");
    delete button.dataset.chip;
    button.classList.remove("on");
    button.setAttribute("aria-pressed","false");
    button.onclick = () => {
      filters[filter] = !filters[filter];
      button.classList.toggle("on",filters[filter]);
      button.setAttribute("aria-pressed",String(filters[filter]));
      draw();
    };
    chips.append(button);
  }
  const rows = [], missing = [];
  const depth = rosterStack.length;
  const outreach = pane.querySelector("[data-outreach]");
  let loading = true, busy = false;
  outreach.onclick = async () => {
    if (loading || busy || !list._shown.length) return;
    busy = outreach.disabled = true;
    try {
      const name = team ? title : fieldWorkingAddress(row) || title;
      const street=String(row[COL.office]||"").split("|")[0].trim();
      const audience=members=>Dial.rosterName(team,team ? title : street || name,street ? row[COL.city] : "",members);
      const destinations = (Dial.state.lists || []).filter(l => !standingKindOf(l.id));
      const selection = await Dial.chooseRoster(list._shown.map(person => ({
        crd:String(person[COL.crd]),name:person[COL.name],firm:person[COL.firm],state:person[COL.state],team:person[COL.team] || (team ? title : ""),person
      })),name,"",destinations,{
        call:FIELD_PHONE_ICON,email:FIELD_MAIL_ICON,
        list:'<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h16M4 11h11M4 16h7m6-3v8m-4-4h8"/></svg>'
      });
      if (!selection || !pane.isConnected) return;
      const items = await Promise.all(selection.rows.map(r => snapshotForQueue(r.person)));
      if (pane !== rosterStack.at(-1)) return;
      if (selection.action === "email") {
        const recipients = await AdvisorEmailData.list({items});
        if (pane !== rosterStack.at(-1)) return;
        recipients.sourceList = {name:audience(selection.rows),size:items.length,excludedIds:selection.excludedIds};
        const reviewed=await fieldEmailReview(recipients);
        if(!reviewed||pane!==rosterStack.at(-1))return;
        closeRoster();
        return await EmailComposer.open(reviewed);
      }
      if (!Dial.state.ready || Dial.state.problem || Dial.state.saving) throw Error(Dial.state.problem || "Wait for the call queue to finish loading or saving.");
      if (selection.action === "call") {
        const eligible=items.filter(it => it.phone && !it.unconfirmed && !Dial.isDnc(it.crd) && Dial.routeStatus(it).ok);
        const callable=await fieldReview(eligible,"call");
        if(!callable||pane!==rosterStack.at(-1))return;
        if (!callable.length || callable.length > Dial.MAX_QUEUE) throw Error("Choose 1 to "+Dial.MAX_QUEUE+" contacts with verified phone numbers.");
        if (!confirm("Start a temporary queue for "+callable.length+" of "+items.length+" selected advisors?")) return;
        if (!await Dial.confirmCallSwitch(undefined,{resumeCurrent:true})) return;
        Dial.cancelAuto();
        const queued=new Set(callable.map(item=>String(item.crd)));
        await Dial.startTemporaryQueue(callable,audience(selection.rows.filter(r=>queued.has(r.crd))));
        closeRoster();
        sessCollapsed = false;
        selectFieldSection("advisors");
        renderDial();
        return;
      }
      const saved = selection.listId ? await Dial.readList(selection.listId) : null;
      const prior = saved?.items || [];
      const seen = new Set(prior.map(it => String(it.crd)));
      const additions = items.filter(it => !seen.has(String(it.crd)) && !it.unconfirmed && !Dial.isDnc(it.crd));
      if (!additions.length) throw Error("All selected advisors are already listed or unavailable.");
      if (prior.length + additions.length > Dial.MAX_QUEUE) throw Error("Choose fewer advisors. List limit is "+Dial.MAX_QUEUE+".");
      if (saved) await Dial.updateSavedList(saved,{items:prior.concat(additions)});
      else {
        const created=await Dial.saveNewList(selection.name,additions);
        closeRoster();
        await openLists();
        await selectFieldList(created.id);
        if (!Dial.state.saving && await Dial.confirmCallSwitch(created.id)) {
          await Dial.openList(created.id,{resume:false});
          renderDial();
          renderListEdit();
        }
        return;
      }
      status.textContent = "Added "+additions.length+" of "+items.length+" to "+(saved?.name || selection.name);
    } catch (err) {
      if (pane.isConnected) status.textContent = err.message;
      else alert(err.message);
    } finally {
      busy = false;
      outreach.disabled = loading || !list._shown.length;
    }
  };
  function draw() {
    const terms = search.value.toLowerCase().trim().split(/\s+/);
    const matches = text => terms.every(term => text.toLowerCase().includes(term));
    const shown = rows.filter(r => passes(r, filters) && matches(
      [r[COL.name],r[COL.firm],r[COL.city],r[COL.state]].join(" ")));
    const unplaced = Object.values(filters).some(Boolean) ? [] : missing.filter(name => matches(name));
    const n = shown.length + unplaced.length;
    status.textContent = loading ? "Loading advisors…" : n ? n + (n === 1 ? " advisor" : " advisors") : "No matching advisors";
    list._shown = shown;
    outreach.disabled = loading || busy || !shown.length;
    list.innerHTML = shown.map((person,i) => `<li>${contactRowHtml(person,i,depth)}</li>`).join("");
    pane.querySelector(".roster-missing").innerHTML = unplaced.map(name =>
      `<p>${esc(name)}<br><small>Contact details unavailable</small></p>`).join("");
  }
  search.oninput = draw;
  if (team) {
    const practice = trigger.closest(".field-advisor-detail")._practice ||
      (await practicesFor(row[COL.state]))[row[COL.team_key]];
    if (!pane.isConnected) return;
    if (!practice?.m?.length) {
      search.disabled = true;
      chips.hidden = true;
      status.textContent = "Team roster unavailable.";
      return;
    }
    const members = new Map(practice.m.map(([id,name]) => [String(id),name]));
    members.set(String(row[COL.crd]),row[COL.name]);
    if (BOOK) {
      const book = AssetProductFilters.totals(BOOK,[...members.keys()]);
      if (book) pane.querySelector("[data-team-book]").innerHTML = ContactActivityView.assets([{
        label:"TEAM",book,total:book.total,detail:book.accounts + " accounts · shared accounts counted once"
      }], money, true);
    }
    const loaded = new Map();
    for (const tile of TILE_CACHE.values()) for (const r of tile) {
      const id = String(r[COL.crd]);
      if (members.has(id)) loaded.set(id,r);
    }
    loaded.set(String(row[COL.crd]),row);
    const pending = [...members].filter(([id]) => !loaded.has(id));
    for (let i = 0; i < pending.length; i += 4) {
      if (!pane.isConnected) return;
      await Promise.all(pending.slice(i,i+4).map(async ([id,name]) => {
        const person = await locateFlagged(id,name).catch(() => null);
        if (person) loaded.set(id,person);
        else missing.push(name || "CRD " + id);
      }));
    }
    rows.push(...loaded.values());
  } else rows.push(...neighbors);
  if (!pane.isConnected) return;
  rows.sort((a,b) => (!team && Number(hasAssets(b)) - Number(hasAssets(a))) ||
    a[COL.name].localeCompare(b[COL.name]));
  loading = false;
  draw();
}

function mountInlineAdvisor(detail, row) {
  if (row.pendingMember) {
    detail.textContent = row.unavailable ? "Current contact details unavailable." : "Loading advisor details…";
    return;
  }
  if (row.remoteCell) {
    detail.innerHTML = '<p class="field-detail-status" role="status">Loading advisor details…</p>';
    return;
  }
  if(row.directoryOnly && !row.officeChecked){
    detail.innerHTML='<p class="field-detail-status" role="status">Loading office…</p>';
    const placeholder=detail.firstChild;
    const pendingContact=legacyDirectory && !row.contactChecked;
    Promise.allSettled([directoryOffice(row),loadLegacyContact(row)]).then(()=>{
      if (!placeholder.isConnected) return;
      if(pendingContact && row.contactChecked && detail.previousElementSibling?.matches(".field-advisor-summary")){
        const template=document.createElement("template");
        template.innerHTML=contactRowHtml(row,Number(detail.dataset.slot));
        const summary=template.content.querySelector(".field-advisor-summary");
        for(const button of summary.querySelectorAll("[aria-expanded]")) button.setAttribute("aria-expanded","true");
        summary.querySelector(".field-row-chevron").setAttribute("aria-label","Collapse "+row[COL.name]);
        detail.previousElementSibling.replaceWith(summary);
      }
      row.officeChecked=true;
      mountInlineAdvisor(detail,row);
      if (!row[COL.office]) delete row.officeChecked;
    });
    return;
  }
  const scope = detail.closest(".field-roster")?._key;
  const teamName = row[COL.team];
  const showTeam = teamName && scope !== "team:" + (row[COL.team_key] || teamName);
  const phone = row[COL.phone] || row[COL.mobile];
  const number = esc(fieldPhoneDisplay(row[COL.phone_pretty] || phone));
  const href = row[COL.tier] === "review" ? "" : Dial.telHref(row[COL.crd], phone);
  const email = row.actContact && !row.actContact.emailApproved ? "" : esc(row[COL.email] || "");
  const label = row[COL.phone] ? (isDirect(row) ? "Direct" : "Office") : "Mobile";
  const phoneRow = FIELD_PHONE_ICON + '<span>' + number + '</span><small>' + label + '</small>';
  const contactLine = (number ? href ? `<a aria-label="${number}" href="${esc(href)}" data-call="${esc(row[COL.crd])}">${phoneRow}</a>`
    : `<div>${phoneRow}</div>` : "") + (Dial.isDne(row[COL.crd]) ? "<span>Do not email</span>" : email ? `<a href="mailto:${email}" title="Opens your mail app">${FIELD_MAIL_ICON}<span>${email}</span></a>` : "");
  const inBuilding=scope?.startsWith("office:");
  let neighbors=inBuilding ? [] : sameBuilding(row);
  detail.innerHTML = `${row.actContact ? '<button type="button" class="dq-edit" data-dq="'+esc(row[COL.crd])+'">Edit ACT! contact</button>' : ActAddresses.slot(row[COL.crd])}<div class="field-inline-contact">${contactLine}
    ${row.directoryOnly && !phone && !email?`<small class="field-detail-status">CRD ${esc(row[COL.crd])} · No phone or email available</small>`:""}
    ${showTeam ? `<button type="button" class="field-inline-team" data-inline-team>
      <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="7" r="4"/><path d="M2 21v-2q0-5 7-5t7 5v2M16 4q6 3 0 7m2 4q4 1 4 6"/></svg>
      <span>${esc(teamName)} ›</span></button>` : ""}</div>
    ${row.actContact && row[COL.email] && !email ? '<small>Email needs review</small>' : ""}
    <div data-inline-assets></div>${ContactActivityView.slot}
    <div class="field-office" data-location hidden></div>
    ${!inBuilding ? `<button type="button" ${neighbors.length ? "" : "hidden"} class="field-inline-building" aria-haspopup="dialog">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M1 22h22M5 22V2h12v20m0-14h5v14M8 6h1m4 0h1M8 10h1m4 0h1M8 14h1m4 0h1M10 22v-4h2v4"/></svg>
      <span data-neighbor-count>Checking this building…</span> <span aria-hidden="true">›</span>
    </button>` : ""}`;
  showOffice(detail,row);
  const building = detail.querySelector(".field-inline-building");
  if (building) {
    const ready=buildingRoster(row,neighbors).catch(()=>{
      building.title="Only downloaded contacts available";
      return neighbors;
    }).then(result=>{
      neighbors=result;
      building.hidden=!result.length;
      building.querySelector("[data-neighbor-count]").textContent=result.length+" other advisor"+(result.length===1?"":"s")+" in this building";
    });
    building.onclick=async()=>{
      building.disabled=true;
      await ready;
      building.disabled=false;
      if (building.isConnected && neighbors.length) openRoster(building,row,neighbors);
    };
  }
  const team = detail.querySelector("[data-inline-team]");
  team?.addEventListener("click", () => openRoster(team,row));
  updateInlineAssets(detail,row);
  const host = detail.querySelector("[data-contact-activity]");
  const crd = row[COL.crd];
  ContactActivityView.mount(host, { inline:true, crd, onTimeline(rows) {
    for (const event of rows) {
      if (event.automated) continue;
      if ((event.kind === "meeting" && !/cancel|schedul/i.test(event.label)) ||
          (event.kind === "call" && /^(connected|complete)$/i.test(ContactActivityView.callOutcome(event.label))) ||
          (event.kind === "email" && event.direction === "inbound")) rememberTouch(crd,event.at,event.kind);
    }
    const badge = detail.parentElement?.querySelector("[data-touch]");
    if (badge) badge.innerHTML = touchBadge(crd);
  }, name:row[COL.name], email:row[COL.email],
    usedName:row[COL.sal], phone:row[COL.phone] || row[COL.mobile],
    reviewOwner:ContactActivityView.ownerEmail(row[COL.owner],TERR), teamName,
    confirmDnc: card => Dial.confirmGrave("do-not-call",{ name:card.name, unconfirmed:row[COL.tier] === "review" }),
  });
  if (row[COL.team_key]) practicesFor(row[COL.state]).then(all => {
    const practice = all[row[COL.team_key]];
    if (!practice || !host.isConnected) return;
    detail._practice = practice;
    updateInlineAssets(detail,row,practice);
    ContactActivityView.setTeam(host, (practice.m || [])
      .filter(([id]) => String(id) !== String(crd)).map(([id,name]) => ({
        kind:"contact", id:String(id), name:name || "CRD " + id, email:rowByCrd(id)?.[COL.email] || "",
        subtitle:rowByCrd(id)?.[COL.title] || rowByCrd(id)?.[COL.firm] || row[COL.firm],
      })));
  });
}

function setAdvisorExpanded(item, row, expand) {
  const top = item.getBoundingClientRect().top;
  const list = item.parentElement;
  const previous = list.querySelector(".field-advisor-detail:not([hidden])");
  if (previous) {
    const header = previous.parentElement;
    header.querySelector(".who").setAttribute("aria-expanded","false");
    const chevron = header.querySelector(".field-row-chevron");
    const old = list._shown[Number(header.querySelector(".who").dataset.open)];
    chevron.setAttribute("aria-expanded","false");
    chevron.setAttribute("aria-label","Expand " + old[COL.name]);
    previous.hidden = true;
    previous.replaceChildren();
    delete previous._practice;
  }
  if (list === $("list")) expandedAdvisorCrd = expand ? String(row[COL.crd]) : "";
  if (!expand) return;
  const detail = item.querySelector(".field-advisor-detail");
  detail.hidden = false;
  item.querySelector(".who").setAttribute("aria-expanded","true");
  const chevron = item.querySelector(".field-row-chevron");
  chevron.setAttribute("aria-expanded","true");
  chevron.setAttribute("aria-label","Collapse " + row[COL.name]);
  mountInlineAdvisor(detail,row);
  // Closing a row above this one can move the tapped row before it expands.
  const shift = item.getBoundingClientRect().top - top;
  if (Math.abs(shift) >= 1) {
    (list.closest(".field-roster,.field-tab-screen") || window).scrollBy({ top:shift, behavior:"instant" });
    finderScrollReference = Math.max(0, window.scrollY);
  }
}

function watchSearchDetails(shown){
  searchDetailsObserver?.disconnect();
  searchDetailsObserver = null;
  if (!shown.some(row => row.remoteCell)) return;
  const list = $("list");
  const seq = searchSeq;
  const observer = new IntersectionObserver((entries) => {
    for (const { isIntersecting, target } of entries) {
      if (!isIntersecting || !target.isConnected || seq !== searchSeq) continue;
      observer.unobserve(target);
      const index = Number(target.querySelector("[data-open]").dataset.open);
      const row = shown[index];
      hydrate(row[COL.crd], row.remoteCell).then(full => {
        if (!full || !target.isConnected || seq !== searchSeq || list._shown !== shown) return;
        const rawIndex = ROWS.indexOf(row);
        if (rawIndex < 0) return;
        ROWS[rawIndex] = shown[index] = full;
        const fresh = document.createElement("li");
        fresh.innerHTML = contactRowHtml(full, index);
        // Retain the row and its two buttons so loading does not steal focus
        // or replace a list picker's trigger while the picker is open.
        target.querySelector(".who").replaceChildren(...fresh.querySelector(".who").children);
        target.querySelector(".contact-bottom").replaceWith(fresh.querySelector(".contact-bottom"));
        if (expandedAdvisorCrd === String(full[COL.crd])) {
          mountInlineAdvisor(target.querySelector(".field-advisor-detail"), full);
        }
      }).catch(() => {
        if (target.isConnected && expandedAdvisorCrd === String(row[COL.crd]))
          target.querySelector(".field-advisor-detail").textContent = "Advisor details are unavailable.";
      });
    }
  }, { rootMargin: "200px 0px" });
  searchDetailsObserver = observer;
  shown.forEach((row, index) => {
    if (row.remoteCell) observer.observe(list.children[index]);
  });
}

/* ---------- detail sheet ------------------------------------------------- */
function officeParts(r){
  const [street,city]=String(r[COL.office]||"").split("|");
  return [street,city||r[COL.city],r[COL.state]];
}
function sameBuilding(r){
  const key=OfficeIndex.key(...officeParts(r));
  const raw=r[COL.office];
  if (!raw?.split("|")[0].trim()) return [];
  const found=new Map();
  for (const tile of TILE_CACHE.values()) for (const o of tile){
    if (String(o[COL.crd])===String(r[COL.crd]) || o[COL.state]!==r[COL.state]) continue;
    if (o[COL.office]===raw || key && OfficeIndex.key(...officeParts(o))===key)
      found.set(String(o[COL.crd]),o);
  }
  return [...found.values()];
}

// Only retain one state's street index. Resolve tiles for matching pins on demand.
let officeState, officeRequest;
function stateOffices(state){
  if (officeState!==state || !officeRequest){
    officeState=state;
    officeRequest=fetch(dataUrl("pins_"+state+".json")).then(async response=>{
      if (!response.ok) throw Error("Building data unavailable");
      const {pins,addrs,cities,firms}=await response.json();
      const byStreet=new Map(),byId=new Map();
      for (const pin of pins){
        const id=String(pin[6]);
        if (!byId.has(id)) byId.set(id,[]);
        byId.get(id).push(pin);
        const key=OfficeIndex.key(addrs[pin[3]],cities[pin[4]],state);
        if (!key) continue;
        if (!byStreet.has(key)) byStreet.set(key,[]);
        byStreet.get(key).push({streetKey:key,lon:pin[0],lat:pin[1],pin});
      }
      return {byStreet,byId,firms,addrs,cities};
    }).catch(error=>{ if (officeState===state) officeRequest=null; throw error; });
  }
  return officeRequest;
}
async function buildingRoster(r,initial){
  const parts=officeParts(r), key=OfficeIndex.key(...parts), state=parts[2];
  if (!key || !/^[A-Z]{2}$/.test(state)) return initial;
  await loadIndex();
  const id=String(r[COL.crd]);
  const [data,extra]=await Promise.all([stateOffices(state).catch(()=>null),
    ActAddresses.buildingContacts(...parts).catch(()=>[])]);
  const rows=new Map(initial.map(o=>[String(o[COL.crd]),o]));
  let exactOnly=false;
  if (data){
    let pins=OfficeIndex.resolve(data.byStreet.get(key)||[]);
    const self=pins.find(o=>String(o.pin[6])===id);
    // Mirror desktop's exact office fallback for pins far from the street's modal geocode.
    if (self && !self.key) {
      const exact=pins.filter(o=>o.lon===self.lon && o.lat===self.lat &&
        o.pin[3]===self.pin[3] && o.pin[4]===self.pin[4] && o.pin[5]===self.pin[5]);
      const ids=new Set(exact.map(o=>String(o.pin[6])));
      for (const other of rows.keys()) if (!ids.has(other)) rows.delete(other);
      exactOnly=true;
      pins=exact.map(o=>({...o,key:"exact"}));
    }
    for (const o of pins) if (!o.key) rows.delete(String(o.pin[6]));
    const matches=pins.filter(o=>o.key && String(o.pin[6])!==id);
    const cells=new Set(matches.map(o=>Math.round(o.lat/CELL)+"_"+Math.round(o.lon/CELL)));
    const tiles=await loadTiles([...cells].filter(k=>INDEX.cellSet.has(k))).catch(()=>[]);
    const byId=new Map(tiles.filter(o=>OfficeIndex.key(...officeParts(o))===key).map(o=>[String(o[COL.crd]),o]));
    for (const {pin:p} of matches){
      const other=String(p[6]);
      if (byId.has(other)) rows.set(other,byId.get(other));
      if (rows.has(other)) continue;
      const item=[];
      for (const [field,value] of Object.entries({crd:other,name:p[7],firm:data.firms[p[2]][0],state,
        city:data.cities[p[4]],lon:p[0],lat:p[1],office:[data.addrs[p[3]],data.cities[p[4]],p[5]].join("|")}))
        item[COL[field]]=value;
      rows.set(other,item);
    }
  }
  if (!exactOnly) for (const contact of extra) if (contact.contactKey!==id)
    rows.set(contact.contactKey,memberSnapshotRow(null,contact));
  return [...rows.values()];
}

/* THE REST OF THE TEAM.
 *
 * Loaded per state on demand rather than shipped with the app: the whole set is
 * 668 KB gzipped, and a rep opening one sheet should not pay for the other 52
 * states. Cached after the first fetch, so the second sheet in the same state
 * is free.
 *
 * A teammate already in a loaded tile is CLICKABLE -- the sheet can switch to
 * them. One who is not, because they work out of a different city, is shown as
 * plain text with their state. Saying the name and admitting we cannot jump to
 * it is more useful than hiding the person.
 */
const PRACTICE_CACHE = new Map();

async function practicesFor(state){
  const key = String(state || "").toUpperCase();
  if (!key) return {};
  if (!PRACTICE_CACHE.has(key)) {
    const start = performance.now();
    PRACTICE_CACHE.set(key, fetch(dataUrl(`practices/${key}.json`))
      .then((r) => { PERF.add(`practices:${key} fetch`, performance.now() - start); return r; })
      .then((r) => (r.ok ? r.json() : {}))
      .catch(() => ({})));
  }
  const book=await PRACTICE_CACHE.get(key);
  for(const update of window.ActQuality?.updates.values()||[]){
    if(update.liveTeam)book[update.liveTeam.key]=update.liveTeam;
  }
  return book;
}

function teammateHtml(rec, selfCrd){
  const others = (rec.m || []).filter((m) => String(m[0]) !== String(selfCrd));
  if (!others.length) return "";
  // The fifth place in this file that flattens TILE_CACHE. Timed because the
  // aggregate of those five, not any one of them, is what would eventually
  // make opening a sheet feel slow.
  const start = performance.now();
  const loaded = new Set([...TILE_CACHE.values()].flat().map((o) => String(o[COL.crd])));
  PERF.add(`sheet:teammate scan (${TILE_CACHE.size} tiles)`, performance.now() - start);
  const items = others.map(([crd, name, st]) => {
    const label = esc(name || crd);
    return loaded.has(String(crd))
      ? `<li><button type="button" class="mate" data-mate="${esc(crd)}">${label}</button></li>`
      : `<li><span class="mate-far">${label}</span>
           <span class="mate-sub">${esc(st || "")}</span></li>`;
  }).join("");
  const website = rec.u ? `<li><a class="team-website" href="${esc(rec.u)}" target="_blank" rel="noopener">Team website</a></li>` : "";
  return `<details class="mates"><summary>${esc(rec.n || "Team")} (${rec.sz || others.length+1}) <span aria-hidden="true">&#8250;</span></summary>
      <ul>${website}${items}</ul></details>`;
}

function withEic(r, practice, compact = false) {
  const b = bookFor(r[COL.crd]);
  const ids = (practice?.m || []).map(([id])=>String(id));
  const team = ids.length > 1 ? AssetProductFilters.totals(BOOK, [...ids,r[COL.crd]]) : null;
  const own = b ? AssetProductFilters.totals(BOOK,[r[COL.crd]]) : null;
  const total = own?.total ?? ((b?.acv || 0) + (b?.lcv || 0) + (b?.mf || 0) + (b?.midcap || 0));
  const detail = b ? "Individual ? " + (b.n || 0) + " accounts"
    + (b.sh ? " ? " + b.sh + " shared with teammates" : "")
    + (b.t === "high" ? " ? inferred ACT economic link" : b.t === "review" ? " ? Unconfirmed identity match" : "")
    : "No linked EIC accounts";
  if (!compact && !b && !team) return "";
  const rows = team && (!compact || team.total > 0) ? [{ label:"TEAM", book:team, total:team.total,
    detail:team.accounts + " accounts across " + team.holders + " members · shared accounts counted once" }] : [];
  rows.push({ label:"INDIV.", book:b || {}, total, detail });
  return ContactActivityView.assets(rows, money, compact);
}

// Whose patch this advisor sits in. NOT a claim that a relationship exists --
// that is what the "With EIC" row above says. This one exists to tell a rep
// they are looking outside their own territory.
function territoryRow(r){
  // Silent where the CRM already names somebody: that record is a stated fact
  // and this is a derived one, so showing both would say the same thing twice
  // and invite the reader to wonder which is right.
  if (r[COL.owner]) return "";
  const t = territoryFor(r[COL.state]);
  if (!t) return "";
  const mine = fieldGuide?.active?.c===t.c || (ME && String(ME.userDetails || "").toLowerCase() === String(t.e).toLowerCase());
  if (mine) return "";        // silent in your own patch, which is most of what you look at
  return `<p class="sheet-row"><span class="sheet-lab">Territory</span>
      ${esc(r[COL.state])} &mdash; ${esc(t.n)}</p>`;
}

function fieldPhoneDisplay(value) {
  const phone = String(value || "").trim();
  const local = /^(?:\+?1[\s.-]*)?\(?(\d{3})\)?[\s.-]*(\d{3})[\s.-]*(\d{4})(?:\s*(?:ext\.?|x|#)\s*(\d+))?$/i.exec(phone);
  return local ? `(${local[1]}) ${local[2]}-${local[3]}${local[4] ? " ext. " + local[4] : ""}` : phone;
}

function fieldContactLine(r) {
  const phone = r[COL.phone] || r[COL.mobile];
  const phoneDisplay = esc(fieldPhoneDisplay(r[COL.phone_pretty] || phone));
  const tel = r[COL.tier] === "review" ? "" : Dial.telHref(r[COL.crd], phone);
  const number = tel ? `<a class="sheet-tel" href="${esc(tel)}" data-call="${esc(r[COL.crd])}">${phoneDisplay}</a>`
    : phoneDisplay;
  const phoneLabel = r[COL.phone] ? (isDirect(r) ? "direct line" : "office") : "mobile";
  return [phoneDisplay ? `<span class="field-sheet-phone">${number}
    <span>${phoneLabel}</span></span>` : "",
    Dial.isDne(r[COL.crd]) ? "<span>Do not email</span>" : r[COL.email] ? `<a class="sheet-mailto" href="mailto:${esc(r[COL.email])}"
      title="Opens outside the app; nothing is logged and app suppression controls do not apply">${esc(r[COL.email])}</a>` : ""].join("");
}

function fieldWorkingAddress(r) {
  const cityState = [r[COL.city], r[COL.state]].filter(Boolean).join(", ");
  const [street, , zip] = String(r[COL.office] || "").split("|");
  return r[COL.working_address] || [street, [cityState, zip].filter(Boolean).join(" ")].filter(Boolean).join(", ");
}

function openSheet(r){
  const dist = HERE ? `${milesBetween(HERE.lat, HERE.lon, r).toFixed(1)} mi` : "";
  const cityState = [r[COL.city], r[COL.state]].filter(Boolean).join(", ");
  const address = fieldWorkingAddress(r);
  const row = (lab, val) => val
    ? `<p class="sheet-row"><span class="sheet-lab">${lab}</span> ${esc(val)}</p>` : "";
  const owned = r[COL.owner] ? `<p class="ca-owner">&#9679; EIC relationship &mdash; owned by ${esc(r[COL.owner])}</p>` : "";
  // Firm-wide suppression, surfaced before the buttons rather than after: a
  // rep should see it in the same glance as the phone number.
  const dnc = Dial.state.dnc.get(String(r[COL.crd]));
  const unconfirmed = r[COL.tier] === "review";
  const contactSource = COL.source == null ? "" : r[COL.source];
  const emailConfirmed = Dial.tierCanEmail(r[COL.tier], contactSource);

  // Suppression used to hide the "+ Call list" button and leave the tel: links
  // working, which is the wrong half: the list is a convenience, the call is
  // the thing we promised not to make. A blocked number still shows -- so an
  // inbound call can be recognised -- but it is not a link.
  const blocked = (label, ghost) =>
    `<span class="${ghost ? "ghost " : ""}blocked">&#9742; ${label}</span>`;
  const work = unconfirmed ? "" : Dial.telHref(r[COL.crd], r[COL.phone]);
  const mob = unconfirmed ? "" : Dial.telHref(r[COL.crd], r[COL.mobile]);
  const workLabel = isDirect(r) ? "Direct line" : "Office";
  const numbers = [[work,workLabel], [mob,"Mobile"]].filter(([href]) => href);
  const callLink = (href, label, menu) => `<a href="${esc(href)}" data-call="${esc(r[COL.crd])}"
    ${menu ? "" : `aria-label="Call ${esc(label.toLowerCase())}"`}>${FIELD_PHONE_ICON} ${menu ? label : "Call"}</a>`;
  const call = numbers.length > 1 ? `<details class="field-call-menu">
    <summary>${FIELD_PHONE_ICON} Call <span aria-hidden="true">▾</span></summary>
    <div>${numbers.map(([href,label]) => callLink(href,label,true)).join("")}</div></details>`
    : numbers.length ? callLink(...numbers[0],false)
    : (r[COL.phone] || r[COL.mobile]) ? blocked("Call", false) : "";
  const mail = r[COL.email] && emailConfirmed && !Dial.isDne(r[COL.crd]) ? `<a class="ghost" href="#"
      data-mail="${esc(r[COL.crd])}">${FIELD_MAIL_ICON} Email</a>` : "";
  const profile = String(r[COL.linkedin] || "");
  const linkedIn = /^https:\/\/(?:[a-z]{2,3}\.)?linkedin\.com\/in\/[a-z0-9_%.-]+(?:[/?#]|$)/i.test(profile)
    ? `<a class="sheet-linkedin" href="${esc(profile)}" target="_blank" rel="noopener noreferrer">LinkedIn</a>` : "";
  const contactLine = fieldContactLine(r) + linkedIn;
  const queued = Dial.inQueue(r[COL.crd]);
  const queueBtn = dnc || unconfirmed ? "" : `<button class="ghost" data-queue="${esc(r[COL.crd])}">`
      + `${queued ? "&#10003; On call list" : "&#43; Call list"}</button>`;

  // The cheapest meetings a rep will ever get: they are already going to the
  // building. Only lists people we can name -- an office with nobody else on
  // file says nothing worth a disclosure.
  const mates = sameBuilding(r);
  const building = mates.length ? `
    <details class="mates field-sheet-building"><summary>${mates.length} other${mates.length === 1 ? "" : "s"} in building ›</summary>
      <ul>${mates.slice(0, 25).map((o) => `<li>
        <button type="button" class="mate" data-mate="${esc(o[COL.crd])}">${esc(o[COL.name])}</button>
        ${fieldPersonActionButton(o[COL.crd], o[COL.name])}
        <span class="mate-sub">${esc(o[COL.title] || o[COL.firm] || "")}</span>
        ${o[COL.owner] ? `<span class="badge owned">${esc(o[COL.owner])}</span>` : ""}
      </li>`).join("")}</ul>
    </details>` : "";

  $("sheetInner").innerHTML = `
    <div class="field-sheet-heading">
      <div class="field-sheet-identity">
        <h2>${esc(r[COL.name])}</h2>
        ${r[COL.firm] ? `<p class="field-sheet-firm">${esc(r[COL.firm])}</p>` : ""}
      </div>
      <button type="button" id="sheetClose" class="field-sheet-close" aria-label="Close contact">&times;</button>
    </div>
    <div class="field-sheet-location">${[cityState,dist].filter(Boolean).join(" · ") ? `<span>${esc([cityState,dist].filter(Boolean).join(" · "))}</span>` : ""}
      ${building}
    </div>
    ${owned}
    ${r[COL.title] ? `<div class="field-sheet-title">${esc(r[COL.title])}</div>` : ""}
    <div class="field-sheet-tools">${flagMarksField(r[COL.crd])}${ActAddresses.badgeSlot(r[COL.crd])}
      ${ActAddresses.slot(r[COL.crd])}</div>
    ${r[COL.tier] === "review" ? `<p class="warn-box">&#9888; Unconfirmed match —
       we believe this is them, but it is not certain.</p>` : ""}
    ${dnc ? `<p class="warn-box">&#9940; <b>Do not call.</b> Added by
        ${esc(dnc.by || "a colleague")}${dnc.at ? " on " + esc(String(dnc.at).slice(0, 10)) : ""}.
        ${dnc.reason ? esc(dnc.reason) : ""}</p>` : ""}
    <div class="sheet-acts">${call}${mail}${queueBtn}
      ${fieldPersonActionButton(r[COL.crd], r[COL.name])}</div>
    ${contactLine ? `<div class="field-sheet-contact">${contactLine}</div>` : ""}
    <div id="sheetTeam">${row("Team", r[COL.team])}</div>
    <div id="sheetAssets">${withEic(r)}</div>
    ${ContactActivityView.slot}
    ${territoryRow(r)}
    ${isRanked(r) ? `<p class="sheet-row"><span class="sheet-lab">Ranked</span>
        &#9733; Barron's or Forbes${rankedYear(r) ? `; latest recognition ${esc(rankedYear(r))}` : ""}</p>` : ""}
    <section class="field-sheet-address" aria-label="Office address"${address ? "" : " hidden"}>
      <h3>Office address</h3><p data-field-working-address>${esc(address)}</p>
    </section>
    ${ActAddresses.officeSlot(r[COL.crd])}`;
  // Stamped so an in-flight fetch can tell whether the sheet it was started
  // for is still the one on screen.
  $("sheet").dataset.crd = String(r[COL.crd]);
  $("sheet").hidden = false;
  $("sheet").scrollTop = 0;
  const activityHost = $("sheetInner").querySelector("[data-contact-activity]");
  ContactActivityView.mount(activityHost, { crd:r[COL.crd], name:r[COL.name], email:r[COL.email],
    usedName:r[COL.sal], phone:r[COL.phone] || r[COL.mobile],
    reviewOwner:ContactActivityView.ownerEmail(r[COL.owner],TERR), teamName:r[COL.team],
    confirmDnc: card => Dial.confirmGrave("do-not-call",{ name:card.name, unconfirmed }),
  });

  // After paint, like the history block below: a team roster is worth waiting
  // a moment for and is not worth delaying the phone number by.
  const teamKey = r[COL.team_key];
  if (teamKey && Number(r[COL.team_size]) > 1) {
    practicesFor(r[COL.state]).then((all) => {
      const rec = all && all[teamKey];
      const host = $("sheetTeam");
      // The sheet may have moved on to somebody else while this was in flight.
      if (rec && host && $("sheet").dataset.crd === String(r[COL.crd])) {
        host.innerHTML = teammateHtml(rec, r[COL.crd]) || row("Team", r[COL.team]);
        $("sheetAssets").innerHTML = withEic(r, rec);
        ContactActivityView.setTeam(activityHost, (rec.m || [])
          .filter(([id]) => String(id) !== String(r[COL.crd])).map(([id,name]) => ({
            kind:"contact", id:String(id), name:name || "CRD " + id, email:rowByCrd(id)?.[COL.email] || "",
            subtitle:rowByCrd(id)?.[COL.title] || rowByCrd(id)?.[COL.firm] || r[COL.firm],
          })));
      }
    });
  }

}

/* ---------- the log ------------------------------------------------------
 * Was localStorage, which meant a rep with a phone and a laptop had two half
 * logs and no way to reconcile them -- and a cache clear threw both away. Now
 * /api/log, attributed server-side from the Entra session.
 *
 * Tapping a number is INCIDENTAL: it records intent, not an outcome, and a
 * failure to record it must not interrupt the call the rep is making. Failing
 * loudly is reserved for dispositions, which are the part that cannot be
 * reconstructed from anything. */
function logTouch(crd, kind, row, purpose){
  // Identify the person from whatever source actually knows them. A tile row is
  // richest, but a national search hit has no tile loaded and a session works
  // from queue snapshots -- and the first version passed null in that case, so
  // every call placed from a session logged a bare CRD. The log read back as an
  // anonymous number where it should have read as a name.
  const q = (Dial.state.items || []).find((i) => String(i.crd) === String(crd));
  const who = row
    ? { name: row[COL.name], firm: row[COL.firm], phone: row[COL.phone],
        phoneKind: row[COL.phone_kind] }
    : q
      ? { name: q.name, firm: q.firm, phone: q.phone, phoneKind: q.phoneKind }
      : { name: "", firm: "", phone: "", phoneKind: "" };
  Dial.log({ crd, kind, ...who, purpose: purpose || "" }).catch(() => {});
}

const rowByCrd = (crd) =>
  [...TILE_CACHE.values()].flat().find((r) => r[COL.crd] === crd) || null;

// What travels to the server as a queue entry. Enough to dial the person on a
// device that has never loaded their tile -- which is the whole point of
// building a list at a desk and working it from a car.
function snapshotOf(r){
  return { crd: r[COL.crd], name: r[COL.name], firm: r[COL.firm],
           phone: r[COL.phone] || "", phoneKind: r[COL.phone_kind] || "",
           city: r[COL.city] || "", state: r[COL.state] || "",
           email: r[COL.email] || "",
           // Travels WITH the queue entry rather than being looked up later:
           // a phone working a list in a car has no tile to consult, and this
           // is what stops an unconfirmed match being used to silence somebody
           // firm-wide from a screen that shows only a name and a number.
           unconfirmed: r[COL.tier] === "review",
           identityApproved: r[COL.tier] === "confirmed" || r[COL.tier] === "high",
           contactTier: r[COL.tier] || "",
           contactSource: COL.source == null ? "" : (r[COL.source] || ""),
           emailConfirmed: Dial.tierCanEmail(r[COL.tier],
             COL.source == null ? "" : r[COL.source]),
           emailEligibilityKnown: true,
           emailTierKey: Dial.emailTierKey(),
           contactRouteVersion: DATA_VERSION };

}

/* An advisor's teammates, with addresses, for the emailer's per-message picker.
 *
 * The practice shard carries [crd, name, state, email, tier]. The email and
 * tier must travel together: a teammate may be in another city and therefore
 * absent from TILE_CACHE, but an unconfirmed identity must still never be
 * offered as a recipient. The API re-checks the approved-recipient registry;
 * this client-side filter keeps the UI from offering a choice it will refuse.
 */
async function teammatesWithEmail(crd, state, teamKey){
  if (!state) return [];
  let practices;
  try { practices = await practicesFor(state); } catch { return []; }
  if (!practices) return [];
  /* NO TEAM KEY IS NORMAL, and it used to mean no teammates.
   *
   * An advisor opened from the queue is a stored snapshot, and snapshotOf()
   * carries no team key -- there is no room in a queue entry for a field only
   * the emailer wants. The old guard returned [] the moment the key was
   * missing, so working a list built at the desk -- the most common way this
   * screen is reached -- could never offer a teammate.
   *
   * The practice file already knows which team somebody is on. Ask it. */
  let rec = teamKey ? practices[teamKey] : null;
  if (!rec) {
    for (const candidate of Object.values(practices)) {
      if ((candidate.m || []).some((m) => String(m[0]) === String(crd))) { rec = candidate; break; }
    }
  }
  if (!rec || !rec.m) return [];
  const out = [];
  for (const m of rec.m) {
    const mateCrd = String(m[0]);
    if (mateCrd === String(crd)) continue;
    if (!Dial.tierCanEmail(m[4], m[5] || "")) continue;
    /* The address now ships WITH the practice record, as a fourth column.
     *
     * It used to be looked up in TILE_CACHE, which holds only the tiles near
     * where the rep is STANDING -- so a teammate one city over had no address
     * and was silently dropped. The tile is still consulted as a fallback, for
     * a shard built before the column existed. */
    let email = String(m[3] || "");
    if (!email) {
      const row = rowByCrd(mateCrd);
      email = row ? String(row[COL.email] || "") : "";
    }
    if (email) out.push({ crd: mateCrd, name: m[1] || mateCrd, email });
  }
  return out;
}

/* ASYNC, and email.js awaits both.
 *
 * The desk resolves teammates from contacts.json, which is already in memory.
 * Here the practice file may still need fetching, so the contract had to
 * become a promise -- awaiting a plain value is harmless, so the desk's
 * synchronous version keeps working unchanged.
 *
 * Without this the phone's emailer sent recipients carrying no teammates at
 * all, and the per-message "copy someone on their team" picker hid itself --
 * silently, because an empty list and no teammates look identical to it.
 */
// EICIX follows All-Cap. These bounded flags only affect Raymond James
// quarterly-commentary routing; Mid-Cap and every other firm remain unchanged.
function materialStrategiesFor(crd) {
  const book = bookFor(crd), out = [];
  if (!book) return out;
  if (Number(book.acv || 0) > 0 || Number(book.mf || 0) > 0) out.push("acv");
  if (Number(book.lcv || 0) > 0) out.push("lcv");
  return out;
}
window.AdvisorEmailData = {
  /* A LOADED TILE IS NOT REQUIRED, and demanding one broke this on the phone.
   *
   * Both of these used to skip the lookup entirely unless a tile row was in
   * hand, so an advisor whose tile was not in memory had no teammates -- and an
   * advisor reached from a queue never has one, because the queue is a stored
   * snapshot rather than a tile row. The queue is how a rep works a list in the
   * field, so the picker was empty in exactly the case it was built for.
   *
   * The snapshot already carries the state, which is all the practice file
   * needs. Where a row IS loaded its team key is passed as a shortcut, and the
   * lookup falls back to searching the state's practices when it is not. */
  /* The CRM's Dear field, when the tile carries one.
   *
   * COL.sal is absent from tiles built before the column existed, and a stale
   * cached tile is the normal state of a phone -- so this reads through COL
   * defensively rather than assuming the column is there. Empty means "the
   * name already says it", which is true for all but ~2,550 advisors.
   */
  recipientFor: async (crd) => {
    if (ActAddresses.isContactKey(crd)) {
      const contact = ActAddresses.current(crd);
      return ActAddresses.emailRecipient(contact);
    }
    const row = rowByCrd(String(crd));
    const greeting = (row && COL.sal != null && row[COL.sal]) || "";
    const base = row ? snapshotOf(row)
      : Dial.state.items.find((it) => String(it.crd) === String(crd));
    if (!base || base.emailConfirmed !== true) return null;
    const mates = await teammatesWithEmail(
      String(crd), row ? row[COL.state] : base.state, row ? row[COL.team_key] : "");
    return { ...base, firstName: greeting,
             materialStrategies: materialStrategiesFor(crd),
             teammates: mates.map((m) => m.email), teammatesFull: mates };
  },
  reviewTerritory:fieldEmailReview,
  list: async (savedList = { id:Dial.state.listId, name:Dial.state.listName, items:Dial.state.items }) => {
    const actContacts = await ActAddresses.loadListContacts(savedList.items);
    const currentAct = new Map(actContacts.map(contact => [contact.contactKey, contact]));
    const out = [];
    const {rows, excludedContacts} = ActAddresses.emailSelection(savedList.items, currentAct);
    for (const saved of rows) {
      const contact = currentAct.get(saved.crd);
      const it = ActAddresses.isContactKey(saved.crd)
        ? contact ? ActAddresses.snapshot(contact) : { ...saved, emailConfirmed:false }
        : saved;
      if (it.emailConfirmed !== true) {
        excludedContacts.push({ crd: it.crd, name: it.name, email: it.email,
          reason:contact?.emailIssue, reasonCode: it.email ? "identity" : "email" });
        continue;
      }
      const row = rowByCrd(String(it.crd));
      const mates = await teammatesWithEmail(
        String(it.crd), row ? row[COL.state] : it.state, row ? row[COL.team_key] : "");
      out.push({ ...it, firstName: it.firstName || (row && COL.sal != null && row[COL.sal]) || "",
                 materialStrategies: materialStrategiesFor(it.crd),
                 teammates: mates.map((m) => m.email), teammatesFull: mates });
    }
    out.eligibilitySummary = { selected:savedList.items.length, included:out.length,
      excluded:excludedContacts.length, excludedContacts };
    if (savedList.id) out.sourceList = { id:savedList.id, name:savedList.name, size:savedList.items.length };
    return out;
  },
};

// A national search hit is a PADDED row: name, city and state, and nothing
// else -- its phone and email live in a tile that has not been fetched. Queuing
// one straight off the list stored a snapshot with no number, and the session
// card then rendered a person with no Call button and no explanation. The queue
// looked full and was partly undialable.
//
// So the tile is fetched before queueing rather than on tap. It costs one
// request at the moment someone commits to calling this person, which is
// exactly when it is worth paying.
async function snapshotForQueue(r){
  if (r.actContact) return ActAddresses.snapshot(r.actContact);
  if (r.remoteCell && !r[COL.phone]) {
    const full = await hydrate(r[COL.crd], r.remoteCell).catch(() => null);
    if (full) return snapshotOf(full);
  }
  return snapshotOf(r);
}

/* ---------- the dialer ---------------------------------------------------- */
let dialErr = "";                  // last save failure, shown until it clears
let standingCleanup = null;

// The same net as the desktop view. Swipe-to-queue, the sheet buttons and the
// outcome grid all run inside async handlers, and a rejection in one of those
// is invisible: the swipe simply does not stick. A rep in a car will not open a
// console to find out why.
addEventListener("unhandledrejection", (e) => {
  const msg = (e.reason && e.reason.message) || String(e.reason || "");
  if (msg) { dialErr = msg; renderDial(); }
});
let sessCollapsed = false;         // session card shrunk while searching
let sessSaving = false;
let listMenuOpen = false;          // the ⋮ list menu
let activeListActionsOpen = false;
let listsOpen = false;             // the full list-management sheet
let fieldList = null;
let fieldListQuery = "";
let fieldListType = "all";
function viewPreference(key,choices) {
  try{
    const value=localStorage.getItem("field.view."+key);
    if(choices.includes(value))return value;
  }catch{}
  return choices[0];
}
function rememberView(key,value){
  try{localStorage.setItem("field.view."+key,value);}catch{}
}
let visitedFieldLists=[];
function visitFieldList(id){
  visitedFieldLists=[id,...visitedFieldLists.filter(x=>x!==id)].slice(0,8);
}
const fieldListPriority=id=>visitedFieldLists.indexOf(id)+1||100;
let fieldListSort = viewPreference("lists",["recent","name","count"]);
let directoryOffset=0;
$("fieldSort").value=viewPreference("advisors",["distance","name"]);
let fieldListOutreach = {};
let fieldListOutreachRequest = 0;
let fieldMemberQuery = "";
let fieldListScroll = 0;


let fieldListRequest = 0;
let fieldListsError = "";
let fieldSection = "advisors";
let fieldHistoryFilter = "all";
let fieldHistoryShowDiscarded = false;
const fieldBatchStatus = {
  editing:"In review", reviewed:"In review", drafts_ready:"Outlook drafts", scheduled:"Scheduled",
  schedule_held:"On hold", sending:"Sending", completed:"None sent", partial_failure:"Partial failure",
  paused:"Paused", canceled:"Discarded", action_required:"Needs attention",
};
let fieldHistoryEvents = [];
let fieldHistoryDays = Number(viewPreference("days",["30","7","90"]));
let fieldHistoryEmailUnavailable = false;
let fieldHistoryActivityUnavailable = false;
let fieldHistoryStatus = "";

function selectFieldSection(section) {
  if(section!==fieldSection && Dial.state.pending)Dial.cancelAuto();
  if(listsOpen){
    if(fieldList)fieldListScroll=$("lists").scrollTop;
    else directoryOffset=$("lists").scrollTop;
  }
  closeRoster();
  fieldSection = section;
  listsOpen = section === "lists";
  $("lists").hidden = !listsOpen;
  $("fieldHistory").hidden = section !== "history";
  $("fieldAdvisors").inert = section !== "advisors";
  document.body.dataset.fieldSection = section;
  document.querySelectorAll("[data-field-tab]").forEach(tab => {
    if (tab.dataset.fieldTab === section) tab.setAttribute("aria-current","page");
    else tab.removeAttribute("aria-current");
  });
}

const historyTypes = { all:"All", call:"Calls", meeting:"Meetings", email:"Emails" };
const historyTypeNames = { call:"Call", meeting:"Meeting", email:"Email" };
const historyDateWithYear = new Intl.DateTimeFormat(undefined,{month:"short",day:"numeric",year:"numeric"});
const fieldCalendarIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 10h18"/></svg>';
const fieldSearchIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="5.5"/><path d="m15 15 4 4"/></svg>';
const fieldActiveIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4 10-10"/></svg>';
const fieldBookmarkIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 4h12v16l-6-4-6 4z"/></svg>';
const fieldFilterIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16l-6 7v5l-4 2v-7z"/></svg>';

// Older history responses omit contact IDs. Never open a record on name alone.
window.openReminderContact = async x => {
  const row=await resolveFieldRow({crd:x.crd,name:x.advisorName});
  if (!row) throw Error();
  openRoster($("workBtn"),row,null,true);
};
async function openHistoryAdvisor(button) {
  const event = fieldHistoryEvents[Number(button.dataset.historyAdvisor)];
  if (!event) return;
  button.disabled = true;
  button.textContent = "Checking contact…";
  try {
    const key = event.contactKey || event.crd;
    let row = key && await resolveFieldRow({crd:key,name:event.name});
    if (!row && event.id && event.name) {
      const candidates = new Map();
      const name = event.name.trim().toLowerCase();
      const people = await searchFieldAttendees(name).catch(() => []);
      for (const person of people) candidates.set(person.id,{crd:person.id,name:person.name});
      const response = await fetch("/api/contact-address?mode=person&search=" + encodeURIComponent(name));
      if (response.ok) for (const person of (await response.json()).contacts || []) {
        if (person.contactKey && person.name.toLowerCase() === name)
          candidates.set(person.contactKey,{crd:person.contactKey,name:person.name});
      }
      for (const item of candidates.values()) {
        if (!button.isConnected || item.name.toLowerCase() !== name) continue;
        const timeline = await fetch("/api/log?timeline=1&full=1&crd=" + encodeURIComponent(item.crd));
        if (timeline.ok && (await timeline.json()).rows?.some(entry => entry.id === event.id)) {
          row = await resolveFieldRow(item);
          if (row) break;
        }
      }
    }
    if (!row) throw Error();
    if (button.isConnected && fieldSection === "history") openRoster(button,row,null,true);
    button.textContent = "View advisor ›";
  } catch {
    button.textContent = "Couldn’t verify contact · Retry";
  } finally { button.disabled = false; }
}

function drawFieldHistory() {
  const host = $("fieldHistoryEvents");
  $("historyStale")?.remove();
  if(historyStale)host.insertAdjacentHTML("beforebegin",'<p role="status" id="historyStale">Showing last loaded activity. <button class="field-tab-link" id="fieldHistoryRetry">Retry</button></p>');
  host.batchRows=new Map();
  host.refreshBatches=loadFieldActivity;
  const today = new Date();
  today.setHours(0,0,0,0);
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const since = new Date(today);
  since.setDate(today.getDate() - fieldHistoryDays + 1);
  const query = $("fieldHistorySearch").value.trim().toLowerCase();
  const counts = { all:0, call:0, meeting:0, email:0 };
  const groups = new Map();
  for (const row of fieldHistoryEvents) {
    const date = new Date(row.at);
    const type = historyTypeNames[row.kind];
    const outcome = row.kind === "call" ? ContactActivityView.callOutcome(row.label) : "";
    const activityLabel = outcome ? type + " · " + outcome : type;
    const sent = Number(row.sent) || 0;
    const recipients = Number(row.recipients) || 0;
    const delivery = sent > 0 && sent < recipients ? "partial"
      : row.status === "completed" && recipients > 0 && sent >= recipients ? "full" : "";
    const batchState = row.status==="canceled" && !row.discarded ? "Canceled" : fieldBatchStatus[row.status] || "Email batch";
    const followUp = row.followUp;
    const followLabel = followUp?.status === "sent" ? (followUp.count ? "Follow-up sent to " + followUp.count : "Follow-up sent")
      : { review:"Follow-up in review", scheduled:"Follow-up scheduled", canceled:"Follow-up canceled" }[followUp?.status];
    const batchStatus = delivery === "partial" ? "Partially sent" : delivery === "full" ? "Fully sent" : batchState;
    if (!type || !Number.isFinite(+date) || date < since || (row.discarded && !sent && !fieldHistoryShowDiscarded) ||
        (query && ![row.name,row.sourceListName,followLabel,type,row.note,row.label,row.batchId ? batchStatus : "", row.batchId ? batchState : ""].some(value => String(value || "").toLowerCase().includes(query)))) continue;
    counts.all++;
    counts[row.kind]++;
    if (fieldHistoryFilter !== "all" && fieldHistoryFilter !== row.kind) continue;
    const stamp = historyDateWithYear.format(date);
    const heading = date >= today ? "Today" : date >= yesterday ? "Yesterday" : stamp;
    if (!groups.has(heading)) groups.set(heading,[]);
    const icon = row.kind === "call" ? FIELD_PHONE_ICON : row.kind === "email" ? FIELD_MAIL_ICON : fieldCalendarIcon;
    if (row.batchId) {
      const batch={...row,id:row.batchId,sentCount:sent,recipientCount:recipients,mode:row.unapproved?"":"approved"};
      host.batchRows.set(row.batchId,batch);
      groups.get(heading).push(`<li class="lists-row field-batch-row"><button type="button" class="field-history-batch"
        data-email="open-batch" data-id="${esc(row.batchId)}">
        <span class="field-history-icon is-mail">${icon}</span>
        <span class="field-history-copy"><b>${esc(row.name)}</b>
          ${row.sourceListName && row.sourceListName !== row.name ? `<small>${esc(row.sourceListName)}</small>` : ""}
          <span class="field-batch-meta">
            <span class="field-batch-status" data-status="${esc(row.status || "")}" data-delivery="${delivery}">${esc(batchStatus)}</span>
            <small>${sent}/${recipients} sent${delivery === "partial" && !["completed","partial_failure"].includes(row.status)
              ? ` &middot; ${esc(batchState)}` : ""}</small>
            ${followLabel ? `<span class="field-batch-status" data-delivery="${followUp.status === "sent" ? "full" : ""}">${followUp.status === "sent" ? "&#10003; " : ""}${esc(followLabel)}</span>` : ""}
          </span></span>
        <time datetime="${esc(row.at)}">${esc(stamp)}</time></button>${window.EmailComposer?.batchMenu?.(batch)||""}</li>`);
      continue;
    }
    const sync = row.status === "needs-review" ? "Needs attention" : row.status === "pending" ? "ACT! sync pending" : "";
    groups.get(heading).push(`<li class="lists-row"><details class="field-history-entry">
      <summary><span class="field-history-icon${row.kind === "email" ? " is-mail" : ""}">${icon}</span>
        <div class="field-history-copy"><div><b>${esc(row.name || type)}</b> <span>· ${esc(activityLabel)}</span></div>
          ${row.note ? `<small>${esc(row.note)}</small>` : ""}
          ${sync ? `<span class="ca-sync-chip" data-status="${esc(row.status)}">${sync}</span>` : ""}</div>
        <time datetime="${esc(row.at)}">${esc(stamp)}</time></summary>
      <p>${esc(row.note || "No note recorded.")}</p>
      ${row.crd || row.contactKey || row.id ? `<button type="button" data-history-advisor="${fieldHistoryEvents.indexOf(row)}">View advisor ›</button>` : ""}
      ${row.status === "written" ? '<p>Synced to ACT!</p>' : ""}
      ${row.status === "needs-review" ? `<p>${esc(row.syncReason)}</p>
        <button type="button" class="ca-text" data-act-history-retry="${esc(row.id.replace(/^activity:/, ""))}">Retry ACT! sync</button>` : ""}
      </details></li>`);
  }
  for (const button of $("fieldHistory").querySelectorAll("[data-history-filter]")) {
    const kind = button.dataset.historyFilter;
    button.setAttribute("aria-pressed", String(kind === fieldHistoryFilter));
    button.innerHTML = `${historyTypes[kind]} <span>${counts[kind]}</span>`;
  }
  const count = counts[fieldHistoryFilter];
  const noun = fieldHistoryFilter === "email" ? "email batch" : "item";
  let browse=$("fieldBrowseTemplates");
  if(!browse){
    browse=document.createElement("button");
    browse.id="fieldBrowseTemplates";browse.className="field-tab-link";
    browse.textContent="Browse templates";
    browse.onclick=()=>window.EmailComposer.browseTemplates();
    $("fieldHistoryDiscarded").after(browse);
  }
  browse.hidden=fieldHistoryFilter!=="email";
  $("fieldHistoryDiscarded").hidden = !["all", "email"].includes(fieldHistoryFilter);
  $("fieldHistoryContext").innerHTML = `<b>Last ${fieldHistoryDays} days</b> · ${count} ${noun}${count === 1 ? "" : "s"}`;
  const unavailable = fieldHistoryFilter === "all" ? fieldHistoryActivityUnavailable || fieldHistoryEmailUnavailable
    : fieldHistoryFilter === "email" ? fieldHistoryEmailUnavailable : fieldHistoryActivityUnavailable;
  if (fieldHistoryStatus || (unavailable && !count)) {
    const error = fieldHistoryStatus.startsWith("Could") || unavailable;
    host.innerHTML = `<p class="field-screen-status">${esc(fieldHistoryStatus || "Couldn’t load activity.")} ${error ?
      '<button type="button" id="fieldHistoryRetry">Try again</button>' : ""}</p>`;
  } else if (count) {
    host.innerHTML = Array.from(groups, ([day,rows]) =>
      `<section class="field-history-day"><h3>${esc(day)}</h3><ul class="lists-ul">${rows.join("")}</ul></section>`).join("")
      + (fieldHistoryFilter === "all" && (fieldHistoryEmailUnavailable || fieldHistoryActivityUnavailable)
        ? '<p class="field-screen-status">Some activity is unavailable. <button type="button" id="fieldHistoryRetry">Try again</button></p>' : "");
  } else {
    const empty = query ? "No matching activity" : `No ${fieldHistoryFilter === "email" ? "email batches" : "activity"} in the last ${fieldHistoryDays} days`;
    host.innerHTML = `<div class="field-history-empty">${fieldHistoryFilter === "email" ? FIELD_MAIL_ICON : fieldCalendarIcon}
      <p>${esc(empty)}</p><button class="field-tab-link" type="button" data-field-show-dates>Change date range</button></div>`;
  }
}

let historyRequest=0,historyStale=false;
async function loadFieldActivity() {
  const token=++historyRequest;
  const screen=$("fieldHistory");
  screen.setAttribute("aria-busy","true");
  if(!fieldHistoryEvents.length){
    fieldHistoryStatus = "Loading activity…";
    drawFieldHistory();
  }
  try {
    const since = new Date();
    since.setHours(0,0,0,0);
    since.setDate(since.getDate() - fieldHistoryDays + 1);
    const response = await fetch("/api/log?field_history=1&batch_emails=1&since=" + encodeURIComponent(since.toISOString()), { cache:"no-store" });
    if (!response.ok) throw new Error("Activity unavailable");
    const data = await response.json();
    if(token!==historyRequest)return;
    historyStale=false;
    fieldHistoryEvents = (data.events || []).sort((a,b) => Date.parse(b.at) - Date.parse(a.at));
    fieldHistoryEmailUnavailable = !!data.emailUnavailable;
    fieldHistoryActivityUnavailable = !!data.activityUnavailable;
    fieldHistoryStatus = "";
  } catch {
    if(token!==historyRequest)return;
    historyStale=fieldHistoryEvents.length>0;
    fieldHistoryStatus = historyStale?"":"Couldn’t load activity. Check your connection.";
  }
  screen.setAttribute("aria-busy","false");
  const top=screen.scrollTop;
  drawFieldHistory();
  screen.scrollTop=top;
}

function openFieldHistory() {
  selectFieldSection("history");
  $("fieldHistoryTitle").focus({preventScroll:true});
  loadFieldActivity();
}
let savedAudiences = [];           // summaries only; fetched when Lists is opened
let audiencesLoading = false;      // never part of field startup or nearby search
let audiencesLoaded = false;
let audiencesError = "";
let placesOpen = false;            // the "work from somewhere else" sheet
let placeTerm = "";                // what is typed in it
let settingsOpen = false;          // the preferences sheet

// "4 minutes ago" — enough to judge whether an outcome is worth correcting
// without putting a clock on the card.
function sinceText(iso){
  const ms = Date.now() - new Date(iso).getTime();
  if (!(ms >= 0)) return "just now";
  const m = Math.round(ms / 60000);
  if (m < 1) return "moments ago";
  if (m < 60) return `${m} minute${m === 1 ? "" : "s"} ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} hour${h === 1 ? "" : "s"} ago`;
  return `on ${String(iso).slice(0, 10)}`;
}

/* ---------- list management ---------------------------------------------- */
function fieldListHeader(title){
  return `<h2 id="listsTitle" tabindex="-1">${esc(title)}</h2>`;
}
function fieldListNotice(){
  return `<p id="fieldListNotice" class="lists-error" role="status"${fieldListsError ? "" : " hidden"}>${esc(fieldListsError)}</p>`;
}
function reportFieldListError(error){
  fieldListsError = error.message || "That action could not be completed.";
  const notice = $("fieldListNotice");
  if (notice) { notice.hidden = false; notice.textContent = fieldListsError; }
}
let memberSort = "list", memberFilter = "all";
let memberObserver;
let memberVisits = {}, memberDays = 30, memberScope = "me", memberRequest = 0;
const fieldRules={find:null,members:null};
function fieldRuleControls(key,options){
  const n=Object.keys(options?.interactions||{}).length;
  return `<details class="field-activity-rules" data-rules="${key}">
    <summary>Sales activity${n?" ("+n+")":""}</summary>
    ${Outreach.interactionControls(options||{})}
    <small>Your recorded meetings and email replies. Known automatic replies and bounces excluded.</small>
    <small role="status"></small></details>`;
}
$("status").insertAdjacentHTML("beforebegin",fieldRuleControls("find"));
document.addEventListener("change",async event=>{
  const parent=event.target.closest(".field-activity-rules");
  if (!parent) return;
  const list=parent.dataset.rules==="members"?fieldList:null;
  const target=fieldRules, key=parent.dataset.rules;
  const options={kind:"all",now:Date.now()};
  for(const row of parent.querySelectorAll("[data-interaction]")){
    const [mode,days]=row.querySelectorAll("select");
    days.disabled=!mode.value;
    if(mode.value) (options.interactions??={})[row.dataset.interaction]={mode:mode.value,days:Number(days.value)};
  }
  target[key]=options;
  const count=Object.keys(options.interactions||{}).length;
  parent.querySelector("summary").textContent="Sales activity"+(count?" ("+count+")":"");
  const status=parent.querySelector("[role=status]");
  status.textContent=count?"Checking activity…":"";
  if(list) {fieldListScroll=0;renderFieldMemberRows();}
  try {
    await Outreach.loadOutreachRules(options);
    if(target[key]!==options)return;
    status.textContent="";
  } catch {
    if(target[key]!==options)return;
    options.failed=true;
    status.textContent="History unavailable. Change the filter to retry.";
  }
  if(list) {if(fieldList===list)renderFieldMemberRows();}
  else {limit=PAGE;render(ROWS);}
});
let shownMembers = [];
function fieldSubset() { return !!fieldRules.members?.interactions || memberFilter !== "all" || !!fieldMemberQuery.trim(); }
function setShownMembers(items) {
  shownMembers = items;
  const group = $("listsInner").querySelector(".field-directory-actions");
  if (!group) return;
  group.setAttribute("aria-label",fieldSubset() ? "Shown contacts" : "Entire list");
  for (const button of group.querySelectorAll('[data-lists="call"],[data-lists="flag-call"],[data-lists="email"]')) {
    const label = button.dataset.lists === "email" ? "Email" : "Call";
    button.lastChild.textContent = " " + label + (fieldSubset() ? " "+items.length : "");
    button.disabled = !items.length;
  }
}
const memberCache = new WeakMap();
function memberActions(list) {
  const active = list.smart ? standingKindOf(Dial.state.listId) === list.smart : Dial.state.listId === list.id;
  const target = `data-id="${esc(list.id || "")}" data-kind="${esc(list.smart || "")}"`;
  return `<div class="field-directory-actions" aria-label="Entire list" role="group">
    <button type="button" data-lists="${list.smart ? "flag-call" : "call"}" ${target}${list.items.length ? "" : " disabled"}>${FIELD_PHONE_ICON} Call</button>
    <button type="button" data-lists="email"${list.items.length ? "" : " disabled"}>${FIELD_MAIL_ICON} Email</button>
    <button type="button" data-lists="activate"${active ? ' disabled aria-pressed="true"' : ""}>${active ? fieldActiveIcon + " Active" : fieldBookmarkIcon + " Activate"}</button></div>`;
}
function renderListEdit(){
  const list = fieldList;
  const n = list.items.length;
  const disabled = n ? "" : " disabled";
  $("listsInner").innerHTML = `<header class="member-head">
    <button type="button" data-ledit="back">‹ Lists</button>
    <div>${fieldListHeader(list.name)}<small>${n.toLocaleString()} ${n === 1 ? "contact" : "contacts"}${list.smart ? " · Smart view" : Dial.capacity(n)}</small></div>
    ${list.smart ? "" : `<details class="field-list-options"><summary aria-label="List actions">⋯</summary>
      <div class="field-list-toolbar">
        <button type="button" data-lists="rename">Rename</button>
        <button type="button" data-lists="empty"${disabled}>Clear contacts</button>
        <button type="button" class="grave" data-lists="drop">Delete list</button>
      </div></details>`}
    </header>
    ${memberActions(list)}
    <div class="field-list-member-tools">
      <input type="search" id="fieldMemberSearch" value="${esc(fieldMemberQuery)}" placeholder="Search members" aria-label="Search members">
      ${list.smart ? "" : '<button type="button" data-ledit="add" aria-label="Add people">+</button>'}
    </div>
    <div class="member-tabs" role="group" aria-label="Outreach filter">
      ${[["all","All"],["call","Not called"],["email","Not emailed"],["both","Not contacted"]].map(([value,label]) =>
        `<button type="button" data-member-filter="${value}" aria-pressed="${memberFilter === value}">${label}</button>`).join("")}
    </div>
    <div class="member-sort">
      <select id="memberScope" aria-label="Whose outreach"><option value="me">Me</option><option value="team"${memberScope === "team" ? " selected" : ""}>Team</option></select>
      <select id="memberDays" aria-label="Outreach period">${Outreach.ranges(memberDays)}</select>
      <select id="memberSort" aria-label="Sort members">${[["list","List order"],["name","Name"],["distance","Distance"],["assets","EIC assets"],["touch","Last interaction"]].map(([value,label]) =>
        `<option value="${value}"${memberSort === value ? " selected" : ""}>${label}</option>`).join("")}</select></div>
    ${fieldRuleControls("members",fieldRules.members)}
    <small id="memberStatus" role="status"></small>${fieldListNotice()}
    <div id="fieldMemberRows"></div>`;
  loadIndex().then(() => {
    if (fieldList !== list || !listsOpen) return;
    loadTouches();
    renderFieldMemberRows();
  }).catch(reportFieldListError);
}

async function filterMembers(kind) {
  const list = fieldList;
  const request = ++memberRequest;
  memberFilter = kind;
  for (const tab of document.querySelectorAll("[data-member-filter]"))
    tab.setAttribute("aria-pressed",String(tab.dataset.memberFilter === kind));
  fieldListScroll = 0;
  if (kind === "all") return renderFieldMemberRows();
  memberVisits[kind] = null;
  renderFieldMemberRows();
  try {
    const dates = await Outreach.load(kind,memberScope);
    if (fieldList !== list || request !== memberRequest) return;
    memberVisits[kind] = dates;
  } catch {
    if (fieldList !== list || request !== memberRequest) return;
    memberVisits[kind] = false;
  }
  renderFieldMemberRows();
}

function renderFieldMemberRows(){
  const host = $("fieldMemberRows");
  if (!host || !INDEX || !fieldList) return;
  memberObserver?.disconnect();
  const q = fieldMemberQuery.trim().toLowerCase();
  const visited = memberVisits[memberFilter];
  if ((fieldRules.members?.interactions && !fieldRules.members.checks) || memberFilter !== "all" && !visited) {
    setShownMembers([]);
    host.replaceChildren();
    $("memberStatus").textContent = fieldRules.members?.failed || visited === false ? "Outreach unavailable. Tap the filter to retry." : "Checking outreach…";
    return;
  }
  const itemRow = item => memberCache.get(item) || item.row || memberSnapshotRow(item);
  const distance = row => {
    if (!HERE) return Infinity;
    const value = milesBetween(HERE.lat,HERE.lon,row);
    return Number.isFinite(value) ? value : Infinity;
  };
  const entries = fieldList.items.filter(it => Outreach.matchesOutreach(fieldRules.members,it.crd) && (!visited || !Outreach.recent(visited,it.crd,memberDays)) &&
    [it.name,it.firm,it.city,it.state].some(value => String(value || "").toLowerCase().includes(q)))
    .map(item => ({item,row:itemRow(item)}));
  const score = ({item,row}) => {
    if (memberSort === "distance") return distance(row);
    if (memberSort === "touch") return -(touches.get(String(item.crd))?.time || 0);
    if (memberSort === "assets") {
      const book = bookFor(item.crd);
      return -["acv","lcv","mf","midcap"].reduce((n,k) => n + (book?.[k] || 0),0);
    }
    return 0;
  };
  if (memberSort === "name") entries.sort((a,b) => a.item.name.localeCompare(b.item.name));
  else if (memberSort !== "list") entries.sort((a,b) => score(a) - score(b));
  setShownMembers(entries.map(e=>e.item));
  const status = $("memberStatus");
  status.textContent = (memberSort === "distance" && !HERE ? "Choose Near me on Advisors for distance. " : "") +
    (memberSort === "touch" ? "Latest known interactions first. " : "") +
    (q || memberFilter !== "all" ? entries.length + " shown · Call and Email use these contacts only." : "");
  host.innerHTML = entries.length ? '<ul class="advisor-rows"></ul>' :
    `<p class="lists-none">${fieldList.items.length ? "No matching members." : "This list has no members yet."}</p>`;
  const list = host.firstElementChild;
  if (!entries.length) return;
  list._shown = entries.map(entry => entry.row);
  list.innerHTML = entries.map(({row},i) => `<li>${contactRowHtml(row,i,"member")}</li>`).join("");
  $("lists").scrollTop = fieldListScroll;
  // Load the visible rows first. Distance is the only order requiring every tile.
  const observer = memberObserver = new IntersectionObserver(events => {
    for (const event of events) if (event.isIntersecting) {
      observer.unobserve(event.target);
      loadMember(Number(event.target.querySelector(".who").dataset.open));
    }
  }, {root:$("lists"),rootMargin:"250px"});
  async function loadMember(i) {
    const {item,row} = entries[i];
    if (!row.pendingMember || !list.isConnected) return;
    const full = await resolveFieldRow(item).catch(() => null);
    if (!list.isConnected) return;
    const li = list.children[i];
    const detail = li.querySelector(".field-advisor-detail");
    if (!full) {
      row.unavailable = true;
      detail.textContent = "Current contact details unavailable.";
      return;
    }
    memberCache.set(item,full);
    list._shown[i] = full;
    const fresh = document.createElement("li");
    fresh.innerHTML = contactRowHtml(full,i,"member");
    const top = li.querySelector(".field-advisor-summary");
    top.querySelector(".who").innerHTML = fresh.querySelector(".who").innerHTML;
    top.querySelector(".contact-bottom").replaceWith(fresh.querySelector(".contact-bottom"));
    if (!detail.hidden) mountInlineAdvisor(detail,full);
  }
  if (memberSort === "distance" && HERE && entries.some(e => e.row.pendingMember)) {
    (async () => {
      status.textContent = "Checking distances…";
      for (let i=0; i<entries.length && list.isConnected; i+=6)
        await Promise.all(entries.slice(i,i+6).map((_,j) => loadMember(i+j)));
      if (!list.isConnected) return;
      const nodes = Array.from(list.children);
      const ordered = list._shown.map((row,i) => ({row,node:nodes[i]})).sort((a,b)=>distance(a.row)-distance(b.row));
      list._shown = ordered.map(({row})=>row);
      for (const [i,{node}] of ordered.entries()) {
        node.querySelector(".who").dataset.open = i;
        node.querySelector(".field-row-chevron").dataset.expandAdvisor = i;
        node.querySelector(".field-advisor-detail").dataset.slot = i;
        list.append(node);
      }
      status.textContent = "Nearest first · Unavailable distances last";
    })();
  } else entries.forEach(({row},i) => { if (row.pendingMember) observer.observe(list.children[i]); });
}

async function selectFieldList(id){
  const request = ++fieldListRequest;
  const saved = await Dial.readList(id);
  if (!listsOpen || request !== fieldListRequest) return;
  fieldList = saved;
  fieldRules.members=null;
  visitFieldList(id);
  memberFilter = "all"; memberSort = "list";
  fieldMemberQuery = "";
  fieldListScroll = 0;
  fieldListsError = "";
  renderLists();
  $("listsTitle")?.focus();
}
function relativeAudienceUpdated(iso){
  if (!iso) return "";
  const at = new Date(iso).getTime();
  if (!Number.isFinite(at)) return "";
  const minutes = Math.max(0, Math.round((Date.now() - at) / 60000));
  if (minutes < 2) return "updated just now";
  if (minutes < 60) return `updated ${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `updated ${hours}h ago`;
  return `updated ${Math.round(hours / 24)}d ago`;
}

function audienceSummaries(payload){
  const rows = Array.isArray(payload) ? payload
    : (payload && (payload.audiences || payload.items || payload.results)) || [];
  return rows.filter((a) => a && a.id).map((a) => {
    const rawCount = a.eligibleCount ?? a.count ?? a.memberCount;
    return {
      id: String(a.id),
      name: String(a.name || "Saved audience"),
      count: Number.isFinite(Number(rawCount)) ? Number(rawCount) : null,
      updatedUtc: a.updatedUtc || a.lastRefreshedUtc || a.refreshedUtc || "",
      scope: String(a.scopeLabel || a.scope || a.territory || "My territory"),
      criteria: String(a.criteriaSummary || a.summary || a.description || "Saved filters"),
    };
  });
}

async function loadAudienceSummaries(force = false){
  if (audiencesLoading || (audiencesLoaded && !force)) return;
  audiencesLoading = true;
  audiencesError = "";
  renderFieldDirectoryRows();
  try {
    const response = await fetch("/api/audiences", { headers: { Accept: "application/json" } });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
    savedAudiences = audienceSummaries(body);
    audiencesLoaded = true;
  } catch (err) {
    audiencesError = err && err.message ? err.message : "Saved audiences could not be loaded.";
  } finally {
    audiencesLoading = false;
    renderFieldDirectoryRows();
  }
}

function renderLists(){
  const el = $("lists");
  el.hidden = !listsOpen;
  if (!listsOpen) return;
  if (fieldList) return renderListEdit();
  $("listsInner").innerHTML = `
    <h2 id="listsTitle" class="field-sr" tabindex="-1">Lists</h2>
    <div class="field-tab-top">
      <div class="field-search">${fieldSearchIcon}
        <input type="search" id="fieldListsSearch" value="${esc(fieldListQuery)}" placeholder="Search lists" aria-label="Search lists" autocomplete="off">
      </div>
      <button type="button" class="field-tab-icon" data-lists="new" aria-label="New list">+</button>
    </div>
    <div id="fieldListsType" class="field-joined" role="group" aria-label="List type">
      ${[["all","All"],["list","Lists"],["smart","Smart views"]].map(([key,label]) =>
        `<button type="button" data-field-list-type="${key}" aria-pressed="${key === fieldListType}">${label}</button>`).join("")}
    </div>
    <div class="field-tab-context"><b id="fieldListCount"></b>
      <label class="field-sort"><span>Sort:</span>
        <select id="fieldListSort" aria-label="Sort lists">${[["recent","Recent"],["name","Name"],["count","Contacts"]].map(([key,label]) =>
          `<option value="${key}"${key === fieldListSort ? " selected" : ""}>${label}</option>`).join("")}</select><span aria-hidden="true">▾</span></label>
    </div>
    ${fieldListNotice()}<div id="fieldDirectoryRows"></div>`;
  renderFieldDirectoryRows();
}
function renderFieldDirectoryRows(){
  const host = $("fieldDirectoryRows");
  if (!host || !listsOpen || fieldList) return;
  const entries = (Dial.state.lists || []).filter(list => !standingKindOf(list.id)).map(list => ({
    id:list.id, name:list.name, type:"list", action:"view", subtitle:"List", count:list.count,
    at:list.updatedUtc, active:list.id === Dial.state.listId,
  }));
  for (const [kind, {label}] of Object.entries(FIELD_ROLE_META))
    entries.push({ id:kind, name:label, type:"smart", action:"smart", subtitle:'<span title="Updates automatically">Smart view</span>',
      count:flaggedField(kind).length, active:standingKindOf(Dial.state.listId) === kind });
  for (const a of savedAudiences)
    entries.push({ id:a.id, name:a.name, type:"filter", subtitle:"Saved filter", count:a.count, at:a.updatedUtc });
  const q = fieldListQuery.trim().toLowerCase();
  const compare = {
    recent:(a,b) => fieldListPriority(a.id)-fieldListPriority(b.id)||String(b.at || "").localeCompare(String(a.at || "")),
    name:(a,b) => a.name.localeCompare(b.name,undefined,{sensitivity:"base"}),
    count:(a,b) => (b.count ?? -1) - (a.count ?? -1),
  }[fieldListSort];
  const rows = entries.filter(row => (fieldListType === "all" || row.type === fieldListType)
    && row.name.toLowerCase().includes(q))
    .sort((a,b) => Number(Boolean(b.active)) - Number(Boolean(a.active)) || compare(a,b));
  $("fieldListCount").textContent = rows.length + (rows.length === 1 ? " list" : " lists");
  for (const button of $("fieldListsType").querySelectorAll("button"))
    button.setAttribute("aria-pressed", String(button.dataset.fieldListType === fieldListType));
  host.innerHTML = (rows.length ? `<ul class="lists-ul">${rows.map(row => {
    const icon = row.type === "list" ? fieldBookmarkIcon : row.type === "smart"
      ? `<svg viewBox="0 0 24 24" aria-hidden="true">${FIELD_ROLE_META[row.id].icon}</svg>`
      : fieldFilterIcon;
    const content = `<span class="field-list-icon ${row.type === "list" ? "is-bookmark" : ""}">${icon}</span>
      <span class="field-list-copy"><span><b>${esc(row.name)}</b></span>
      <small>${row.subtitle} · ${row.count ?? "—"} ${row.count === 1 ? "contact" : "contacts"}${row.type==="list"?Dial.capacity(row.count):""}</small></span>
      <span class="field-list-arrow" aria-hidden="true">›</span>`;
    if (row.type === "filter") return `<li class="lists-row">
      <a class="field-list-open field-directory-row" href="index.html?audience=${encodeURIComponent(row.id)}#audience">${content}</a></li>`;
    const kind = row.type === "smart" ? esc(row.id) : "";
    const target = `data-directory-action data-id="${esc(row.id)}" data-kind="${kind}"`;
    const noContacts = row.count ? "" : " disabled";
    return `<li class="lists-row">
      <button type="button" class="field-list-open field-directory-row" data-lists="${row.action}"
        data-id="${esc(row.id)}">${content}</button>
      ${row.type === "list" ? fieldOutreachPreview(row.id) : ""}
      <div class="field-directory-actions" role="group" aria-label="Actions for ${esc(row.name)}">
        <button type="button" data-lists="${kind ? "flag-call" : "call"}" ${target}${noContacts}>${FIELD_PHONE_ICON} Call</button>
        <button type="button" data-lists="email" ${target}${noContacts}>${FIELD_MAIL_ICON} Email</button>
        <button type="button" data-lists="activate" ${target}${row.active ? ' disabled aria-pressed="true"' : ' aria-label="Make active"'}>
          ${row.active ? fieldActiveIcon : fieldBookmarkIcon} ${row.active ? "Active" : "Activate"}</button>
      </div></li>`;
  }).join("")}</ul>` : `<p class="field-screen-status">${q ? "No lists match your search." : "No lists in this view."}</p>`)
    + (fieldListType === "all" && audiencesError
      ? `<p class="lists-error" role="status">${esc(audiencesError)} <button type="button" data-audiences-retry>Try again</button></p>` : "");
}

async function activateFieldList(id, smart) {
  try {
    if (!await Dial.confirmCallSwitch(smart ? (Dial.state.lists.find(list => standingKindOf(list.id) === id)?.id || ROLE_LIST_IDS[id]) : id)) return;
    if (smart) await openFlagListField(id);
    else if (id !== Dial.state.listId) await Dial.openList(id);
    renderDial();
    if (fieldList) renderListEdit(); else renderFieldDirectoryRows();
  } catch (error) { reportFieldListError(error); }
}

document.addEventListener("input", event => {
  if (event.target.id === "fieldHistorySearch") drawFieldHistory();
  if (event.target.id === "fieldListsSearch") {
    fieldListQuery = event.target.value;
    renderFieldDirectoryRows();
  } else if (event.target.id === "fieldMemberSearch" && fieldList) {
    fieldMemberQuery = event.target.value;
    fieldListScroll = 0;
    renderFieldMemberRows();
  }
});
document.addEventListener("change", event => {
  if (["memberScope","memberDays"].includes(event.target.id)) {
    memberScope = $("memberScope").value;
    memberDays = Number($("memberDays").value);
    filterMembers(memberFilter);
    return;
  }
  if (event.target.id === "memberSort") {
    memberSort = event.target.value;
    fieldListScroll = 0;
    renderFieldMemberRows();
    return;
  }
  if (event.target.id !== "fieldListSort") return;
  fieldListSort = event.target.value;
  rememberView("lists",fieldListSort);
  renderFieldDirectoryRows();
});

/* KEY CONTACTS and DUE DILIGENCE, as two standing lists on the phone.
 *
 * The desk has had these since the flags shipped; the field view had neither
 * the lists nor any sign the flags exist, so a rep who starred somebody at
 * their desk could not find them again from a car. Both views read the same
 * Dial.state.flags, which dial.js already fetches on boot here -- the data was
 * present the whole time and nothing consumed it.
 *
 * Named exactly as the desk names them ("Key contacts", "Due diligence") so
 * calling from either device opens the SAME list rather than making a second
 * one that looks identical.
 */
/* THE STAR AND THE SHIELD, as controls rather than only as lists.
 *
 * Reading them shipped first; setting them was still desk-only, which is the
 * wrong half. The rep who learns that this is the person who runs manager due
 * diligence is the rep standing in their lobby, and making them remember it
 * until they are back at a desk means it does not get recorded.
 *
 * SAME GEOMETRY AS THE DESK, deliberately duplicated rather than shared: the
 * two views load different files and share only dial.js, and putting these in
 * dial.js would give a module with no DOM of its own an opinion about markup.
 * The paths are the thing that must not drift, so they are named constants in
 * both places and the audit compares them.
 *
 * SVG, not emoji, for the reason the desk found the hard way: the shield at
 * U+1F6E1 U+FE0F carries a variation selector that forces emoji presentation,
 * so the browser paints its own colour and CSS `color` does nothing. It looked
 * permanently set while the star changed colour correctly -- two controls, one
 * of them lying about its state.
 */
const KEY_PATH = "M15.75 3a5.25 5.25 0 0 0-4.94 7.03L3 17.84V21h3.16l1.59-1.59V17.5"
               + "h1.91v-1.91h1.91l1.4-1.4A5.25 5.25 0 1 0 15.75 3z M17 7.75h.01";
const SEARCH_PATH = "M10.5 3.5a7 7 0 1 1 0 14 7 7 0 0 1 0-14z";
const SEARCH_HANDLE_PATH = "M15.5 15.5L21 21";
const CALENDAR_PATH = "M5 5.5h14v14H5z M5 9h14 M8 3v5 M16 3v5";
const CLOCK_PATH = "M16.5 13.2a4.2 4.2 0 1 1 0 8.4 4.2 4.2 0 0 1 0-8.4z M16.5 15.2v2.4l1.7 1";

function flagMarkField(crd, kind, on, label, path, extra, others = []){
  // PRESSED MEANS MINE -- see the desk's flagMark() for why a shared boolean
  // let one rep clear another's mark. Same model, same colours.
  const also = others.length ? ` — also marked by ${others.join(", ")}` : "";
  return `<button type="button" class="flag-mark${on ? " on" : ""}${others.length ? " shared" : ""}"
      data-flag="${kind}" data-advisor="${esc(crd)}"
      title="${esc(label)}${on ? " — tap to unmark" : " — tap to mark"}${esc(also)}"
      aria-label="${esc(label)}${esc(also)}" aria-pressed="${on}">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="${path}" fill="${on ? "currentColor" : "none"}"
              stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>
        ${extra || ""}
      </svg>${others.length ? `<i class="flag-also" aria-hidden="true"></i>` : ""}</button>`;
}

function flagMarksField(crd){
  const mine = { key: Dial.flaggedByMe(crd, "key"), dd: Dial.flaggedByMe(crd, "dd"),
                 scheduler: Dial.flaggedByMe(crd, "scheduler") };
  const others = { key: Dial.flaggedByOthers(crd, "key"), dd: Dial.flaggedByOthers(crd, "dd"),
                   scheduler: Dial.flaggedByOthers(crd, "scheduler") };
  return `<span class="contact-flags">`
    + flagMarkField(crd, "key", mine.key, "Key Person", KEY_PATH, "", others.key)
    + flagMarkField(crd, "dd", mine.dd, "Research", SEARCH_PATH,
        `<path d="${SEARCH_HANDLE_PATH}" fill="none" stroke="currentColor"
          stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`, others.dd)
    + flagMarkField(crd, "scheduler", mine.scheduler, "Scheduler", CALENDAR_PATH,
        `<path d="${CLOCK_PATH}" fill="var(--panel, #fff)" stroke="currentColor"
          stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`, others.scheduler)
    + `</span>`;
}

function fieldPersonActionButton(crd, name, text = "&hellip;"){
  return `<button type="button" class="person-action-trigger" data-person-actions="${esc(crd)}"
    data-person-name="${esc(name || "")}" aria-haspopup="dialog" aria-expanded="false"
    aria-label="Label or add ${esc(name || "this person")} to a list">${text}</button>`;
}

function openFieldAddPeople(list, opener) {
  const dialog = fieldContactDialog("Add people to " + list.name, opener);
  dialog.classList.add("field-add-dialog");
  const body = dialog.querySelector(".act-dialog-body");
  body.innerHTML = `<div class="field-tab-top"><div class="field-search">${fieldSearchIcon}
      <input type="search" placeholder="Search advisors or ACT! contacts"
        aria-label="Search advisors or ACT! contacts" autocomplete="off">
    </div></div>
    <p class="field-add-status" role="status">Type at least two letters to search.</p>
    <div class="field-add-scroll"><div class="field-add-results" hidden>
      <h4>Advisors</h4><div class="field-add-advisors"></div>
    </div><div class="field-add-act" hidden></div></div>`;
  const input = body.querySelector("input");
  const status = body.querySelector("[role=status]");
  const group = body.querySelector(".field-add-results");
  const results = body.querySelector(".field-add-advisors");
  const actResults = body.querySelector(".field-add-act");
  let request = 0, timer, adding = false;
  const members = new Set(list.items.map(item => String(item.crd)));
  const add = async (item, button) => {
    if (adding || members.has(String(item?.crd))) return;
    if (!item || item.unconfirmed || Dial.isDnc(item.crd)) {
      status.textContent = "This person can’t be added to the list.";
      return;
    }
    adding = button.disabled = true;
    try {
      const saved = await Dial.addToList(list.id, item);
      if (saved.cancelled || saved.continuation) {
        button.disabled=false;
        status.textContent=saved.message || "List full. No changes.";
        return;
      }
      members.add(String(item.crd));
      button.querySelector(".field-add-action").textContent = "Added";
      status.textContent = `${item.name} is on ${list.name}.`;
      if (fieldList?.id === list.id) {
        fieldListScroll = $("lists").scrollTop;
        fieldList = saved;
        renderListEdit();
      }
      renderDial();
    } catch (error) { button.disabled = false; status.textContent = error.message; }
    finally { adding = false; }
  };
  input.addEventListener("input", () => {
    const query = input.value.trim();
    const current = ++request;
    clearTimeout(timer);
    group.hidden = true;
    results.replaceChildren();
    ActAddresses.searchInto(actResults, "");
    if (query.length < 2) { status.textContent = "Type at least two letters to search."; return; }
    status.textContent = "Searching…";
    timer = setTimeout(async () => {
      ActAddresses.searchInto(actResults, query, () => {
        if (!actResults.hidden && status.textContent === "No matching advisors to add.") status.textContent = "";
      }, () => {}, (contact, button) => {
        add(ActAddresses.snapshot(contact), button);
      }, contact => !members.has(String(contact.contactKey)));
      try {
        const people = (await searchFieldAttendees(query,true)).filter(person => !members.has(person.id));
        if (!dialog.open || current !== request) return;
        group.hidden = !people.length;
        status.textContent = people.length || !actResults.hidden ? "" : "No matching advisors to add.";
        for (const person of people) {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "act-search-result";
          button.innerHTML = `<span class="field-add-person"><b>${esc(person.name)}</b>
            <small>${esc(person.subtitle)}</small></span><span class="field-add-action">Add</span>`;
          button.addEventListener("click", async () => {
            try {
              const row = rowByCrd(person.id) || await locateFlagged(person.id, person.name);
              await add(row && await snapshotForQueue(row), button);
            } catch (error) { status.textContent = error.message; }
          });
          results.append(button);
        }
      } catch {
        if (dialog.open && current === request) status.textContent = "Advisor search is unavailable. Try again.";
      }
    }, 180);
  });
  dialog.addEventListener("close", () => {
    clearTimeout(timer);
    ActAddresses.searchInto(actResults, "");
    if (fieldList?.id === list.id) $("lists").querySelector('[data-ledit="add"]')?.focus();
  }, {once:true});
  input.focus();
}

function fieldContactDialog(name, opener) {
  const dialog = document.createElement("dialog");
  dialog.className = "act-dialog";
  dialog.setAttribute("aria-label",name);
  dialog.innerHTML = `<header><h3>${esc(name)}</h3><form method="dialog">
    <button type="submit" class="ask-btn">Close</button></form></header><div class="act-dialog-body"></div>`;
  document.body.append(dialog);
  dialog.addEventListener("close", () => {
    dialog.remove();
    opener?.focus({ preventScroll:true });
  }, { once:true });
  dialog.showModal();
  return dialog;
}

let personActionBack = null;
function closePersonActionsField(){
  if (!personActionBack) return;
  const trigger = personActionBack._trigger;
  personActionBack.remove();
  personActionBack = null;
  if (trigger && trigger.isConnected) {
    trigger.setAttribute("aria-expanded", "false");
    trigger.focus({ preventScroll:true });
  }
}

function openPersonActionsField(trigger){
  closePersonActionsField();
  const crd = String(trigger.dataset.personActions || "");
  const queryRow = trigger.closest(".advisor-rows > li");
  const row = queryRow ? queryRow.parentElement._shown[Number(queryRow.querySelector(".who").dataset.open)] : rowByCrd(crd);
  const name = trigger.dataset.personName || row?.[COL.name] || `CRD ${crd}`;
  const lists = (Dial.state.lists || []).filter(list => !standingKindOf(list.id));
  const choices = lists.length ? lists.map(list => `<button type="button" data-person-list="${esc(list.id)}"
    data-person-crd="${esc(crd)}"><span>${esc(list.name)}</span><small>${Number(list.count) || 0}${Dial.capacity(list.count,true)}</small></button>`).join("")
    : '<p class="lists-none">Create a call list first.</p>';
  const back = document.createElement("div");
  back.className = "person-action-back";
  back._trigger = trigger;
  back._row = row;
  const member = !!trigger.closest("#fieldMemberRows");
  const actions = `<div class="person-action-lists field-overflow">
    ${member && fieldList?.id === Dial.state.listId ? "" : `<button type="button" data-person-member${row?.pendingMember || !Dial.state.ready || standingKindOf(Dial.state.listId) ? " disabled" : ""}>
      <span>${Dial.inQueue(crd) ? "Remove from " : "Add to "}${esc(Dial.state.listName || "Call list")}</span></button>`}
    <button type="button" data-person-choose aria-expanded="false">Choose list…</button>
    <div class="person-action-lists" data-person-list-choices hidden>${choices}</div>
    <button type="button" data-person-act>${row?.directoryOnly && !isCRM(row)?"ACT! contact options":"Open in ACT!"}</button>
    <button type="button" data-flag="dd" data-advisor="${esc(crd)}" aria-pressed="${Dial.flaggedByMe(crd,"dd")}">Research</button>
    ${ActAddresses.isContactKey(crd) ? "" : `<a href="https://adviserinfo.sec.gov/individual/summary/${encodeURIComponent(crd)}" target="_blank" rel="noopener noreferrer">Credentials</a>`}
    <button type="button" data-flag="scheduler" data-advisor="${esc(crd)}" aria-pressed="${Dial.flaggedByMe(crd,"scheduler")}">Schedule</button>
    <button type="button" data-person-copy="phone"${row?.[COL.phone] || row?.[COL.mobile] ? "" : " disabled"}>Copy phone</button>
    ${member && !fieldList.smart ? `<button type="button" class="grave" data-ledit="drop" data-crd="${esc(crd)}">Remove from this list</button>` : ""}
    <button type="button" data-person-copy="email"${row?.[COL.email] ? "" : " disabled"}>Copy email</button>
  </div>`;
  back.innerHTML = `<div class="person-action-dialog" role="dialog" aria-modal="true" aria-labelledby="personActionTitle">
    <div class="field-sheet-heading"><h3 id="personActionTitle">${esc(name)}</h3>
      <button type="button" class="field-sheet-close" data-person-close aria-label="Close list picker">&times;</button></div>
    ${queryRow ? actions : `<p class="person-action-label">Sales roles</p>
      <div class="person-action-roles">${flagMarksField(crd)}</div>
      <p class="person-action-label">Add to a call list</p>
      <div class="person-action-lists">${choices}</div>`}
    <p class="person-action-status" role="status"></p></div>`;
  const report=document.createElement("button");
  report.type="button";report.className="field-tab-link";report.textContent="Flag for review";
  report.onclick=()=>{closePersonActionsField();window.ActQuality.flag(crd,name);};
  back.querySelector(".field-sheet-heading").after(report);
  Dial.contactRestrictions(report,crd,name,row?.[COL.email]);
  personActionBack = back;
  trigger.setAttribute("aria-expanded", "true");
  document.body.appendChild(back);
  back.querySelector("[data-person-close]")?.focus();
}

document.addEventListener("keydown", (event) => {
  if (!personActionBack) return;
  if (event.key === "Escape") return closePersonActionsField();
  if (event.key !== "Tab") return;
  const focusable = [...personActionBack.querySelectorAll(
    'button:not([disabled]),[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled])')]
    .filter(element => !element.closest("[hidden]"));
  if (!focusable.length) return;
  const first = focusable[0], last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault(); last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault(); first.focus();
  }
});
document.addEventListener("click", async (event) => {
  const trigger = event.target.closest("[data-person-actions]");
  if (trigger) {
    event.preventDefault();
    event.stopImmediatePropagation();
    openPersonActionsField(trigger);
    return;
  }
  if (!personActionBack) return;
  if (event.target === personActionBack || event.target.closest("[data-person-close]")) {
    event.preventDefault();
    event.stopImmediatePropagation();
    closePersonActionsField();
    return;
  }
  const back = personActionBack;
  const row = back._row;
  const opener = back._trigger;
  const status = back.querySelector(".person-action-status");
  const command = event.target.closest("[data-person-member],[data-person-choose],[data-person-act],[data-person-copy]");
  if (command) {
    event.preventDefault();
    event.stopImmediatePropagation();
    if (command.hasAttribute("data-person-choose")) {
      const choices = back.querySelector("[data-person-list-choices]");
      choices.hidden = !choices.hidden;
      command.setAttribute("aria-expanded", String(!choices.hidden));
      return;
    }
    if (command.hasAttribute("data-person-act")) {
      closePersonActionsField();
      if (ActAddresses.isContactKey(opener.dataset.personActions)) return ActAddresses.openByKey(opener.dataset.personActions);
      const dialog = fieldContactDialog("ACT! contact · " + opener.dataset.personName, opener);
      const id = opener.dataset.personActions;
      const address = row ? fieldWorkingAddress(row) : "";
      dialog.querySelector(".act-dialog-body").innerHTML = `${ActAddresses.badgeSlot(id)}${ActAddresses.slot(id)}
        <section${address ? "" : " hidden"}><h4>Office address</h4><p data-field-working-address>${esc(address)}</p></section>
        ${ActAddresses.officeSlot(id)}`;
      return;
    }
    command.disabled = true;
    try {
      if (command.dataset.personCopy) {
        const email = command.dataset.personCopy === "email";
        const value = email ? row[COL.email] : fieldPhoneDisplay(row[COL.phone_pretty] || row[COL.phone] || row[COL.mobile]);
        await navigator.clipboard.writeText(value);
        status.textContent = email ? "Email copied." : "Phone copied.";
      } else {
        const id = opener.dataset.personActions;
        const list = Dial.state.listId;
        const onList = Dial.inQueue(id);
        if (onList) await Dial.removeFromList(list,id);
        else {
          const item = row && await snapshotForQueue(row);
          if (!item || item.unconfirmed || Dial.isDnc(id)) throw new Error("This advisor can’t be added to a call list.");
          const saved=await Dial.addToList(list,item);
          if (saved.cancelled || saved.continuation) {
            status.textContent=saved.message || "List full. No changes.";
            return;
          }
        }
        command.textContent = (Dial.inQueue(id) ? "Remove from " : "Add to ") + Dial.state.listName;
        status.textContent = onList ? "Removed." : "Added.";
        renderDial();
      }
    } catch (error) { status.textContent = error.message || "That action couldn’t be completed."; }
    finally { command.disabled = false; }
    return;
  }
  const listButton = event.target.closest("[data-person-list]");
  if (!listButton) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  listButton.disabled = true;
  if (status) status.textContent = "Adding...";
  try {
    const crd = listButton.dataset.personCrd;
    const row = await resolveFieldRow({crd,name:back.querySelector("h3")?.textContent}).catch(() => null);
    if (!row) throw new Error("Load this person's details before adding them to a list.");
    const result = await Dial.addToList(listButton.dataset.personList, await snapshotForQueue(row));
    if (status) status.textContent = result.cancelled ? "List full. No changes." : result.message || (result.added === false ? "Already on that list." : "Added.");
    await Dial.loadLists();
    const current = (Dial.state.lists || []).find((list) => list.id === listButton.dataset.personList);
    const count = listButton.querySelector("small");
    if (count && current) count.textContent = (Number(current.count)||0)+Dial.capacity(current.count,true);
    renderDial();
  } catch (err) {
    if (status) status.textContent = err.message || "That could not be saved.";
  } finally { listButton.disabled = false; }
}, true);

// Which standing flag a REAL list corresponds to, by name. Mirrors the desk;
// the two must agree or the same list means different things per device.
const FIELD_ROLE_META = {
  key: { label: "Key People", icon: `<path d="${KEY_PATH}"/>` },
  dd: { label: "Research", icon: `<path d="${SEARCH_PATH}"/><path d="${SEARCH_HANDLE_PATH}"/>` },
  scheduler: { label: "Schedulers", icon: `<path d="${CALENDAR_PATH}"/><path d="${CLOCK_PATH}" fill="var(--panel-2)"/>` },
};
const ROLE_LIST_IDS = { key: "role-key", dd: "role-analyst", scheduler: "role-scheduler" };
const LEGACY_ROLE_IDS = {
  keypeople: "key", keycontacts: "key", analyst: "dd", analysts: "dd", research: "dd",
  duediligence: "dd", scheduler: "scheduler", schedulers: "scheduler",
};
const STANDING_NAMES = {
  "key contacts": "key", "key people": "key",
  "due diligence": "dd", "analyst": "dd", "analysts": "dd", "research": "dd",
  "scheduler": "scheduler", "schedulers": "scheduler",
};
function standingKindOf(listId){
  const id = String(listId || "").toLowerCase();
  const canonical = Object.entries(ROLE_LIST_IDS).find(([, roleId]) => roleId === id);
  if (canonical) return canonical[0];
  const legacy = LEGACY_ROLE_IDS[id];
  if (!legacy) return "";
  const l = (Dial.state.lists || []).find((x) => String(x.id).toLowerCase() === id);
  return l && STANDING_NAMES[String(l.name || "").trim().toLowerCase()] === legacy ? legacy : "";
}

/* Unmarking must also take them OFF the standing list.
 *
 * The list is materialised, not a live view, so clearing the star left the
 * person sitting in the open queue with a Call button beside them. A rep who
 * unstars somebody has just said "not this person".
 *
 * Only when the OPEN list is the matching standing list -- pulling them out of
 * a list the rep built by hand would undo work they never asked to undo.
 */
async function dropFromStandingList(crd, kind, stillMine){
  if (stillMine) return false;
  if (standingKindOf(Dial.state.listId) !== kind) return false;
  if (!flaggedField(kind).length) {
    await Dial.deleteList(Dial.state.listId);
    return true;
  }
  if (!Dial.inQueue(crd)) return false;
  await Dial.remove(String(crd));
  return true;
}

function flaggedField(kind){
  const out = [];
  for (const [crd, f] of (Dial.state.flags || new Map())) {
    if (!f[kind]) continue;
    // Mine only. dial.js owns the membership test, so the two views and
    // the card control cannot disagree about whose flag this is.
    if (!Dial.flaggedByMe(crd, kind)) continue;
    // The tile row when we happen to hold it, for a firm name and a number.
    // The flag entry always carries the name it was saved under, so a flagged
    // advisor is never listed as a bare CRD just because the rep is standing
    // somewhere else.
    const row = rowByCrd(String(crd));
    out.push({ crd: String(crd),
               name: (row && row[COL.name]) || f.name || `CRD ${crd}`,
               firm: (row && row[COL.firm]) || "",
               row });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/* Find a flagged advisor the rep is nowhere near.
 *
 * Same route the national search already uses: the name index is sharded on
 * every token of a name, so any word of the one stored with the flag reaches
 * the record, and the record carries the cell to hydrate from.
 *
 * This is why numbers are resolved when the rep taps CALL rather than while the
 * list is drawn -- it is one fetch per person who is not already in a loaded
 * tile, and drawing a list should not cost that.
 */
async function contactTileFor(crd, name){
  await loadNameIndex();
  const words = String(name || "").toLowerCase()
    .replace(/[^a-z ]/g, " ").split(/\s+/).filter((w) => w.length > 1);
  for (const word of words) {
    const key = shardFor(word);
    if (!key) continue;
    const rows = await loadShard(key);
    const hit = rows.find((r) => String(r[NAMES.C.crd]) === String(crd));
    if (hit) return await hydrate(String(crd), hit[NAMES.C.cell]);
  }
  return null;
}

async function locateFlagged(crd,name){
  const contact=await contactTileFor(crd,name);
  if(contact) return contact;
  const row=(await directorySearch(String(crd))).find(r=>r[COL.crd]===String(crd));
  if(row) await Promise.allSettled([directoryRanks([row]),loadLegacyContact(row)]);
  return row||null;
}

// Old saved lists are reconciled only when a rep reaches the row. This keeps
// field startup fast: one name shard and one tile are fetched for the current
// stale row, never the national contact file or all 500 saved rows.
const routeChecks = new Set();
async function ensureCurrentQueueRoute(item){
  if (!item || (item.contactRouteVersion === DATA_VERSION
      && item.emailTierKey === Dial.emailTierKey()
      && item.emailEligibilityKnown === true
      && (item.identityApproved === true || item.routeIssue))) return;
  const key = String(item.crd);
  if (routeChecks.has(key)) return;
  routeChecks.add(key);
  try {
    if (ActAddresses.isContactKey(key)) {
      const [contact] = await ActAddresses.loadListContacts([item]);
      await Dial.reconcileRoute(key, contact ? ActAddresses.snapshot(contact) : null);
      return;
    }
    const current = rowByCrd(key)
      || await locateFlagged(key, item.name).catch(() => null);
    // A failed lookup remains stale and therefore non-dialable. Do not persist
    // "missing" from a transient mobile-network failure.
    if (current) await Dial.reconcileRoute(key, snapshotOf(current));
  } catch {
    // Fail closed; reloading permits another reconciliation attempt.
  }
}

async function dialableFlagged(kind, people = flaggedField(kind)){
  const out = [];
  for (const person of people) {
    if (person.row && person.row[COL.phone]) { out.push(snapshotOf(person.row)); continue; }
    const full = await locateFlagged(person.crd, person.name).catch(() => null);
    if (full && full[COL.phone]) out.push(snapshotOf(full));
  }
  return out;
}

async function openFlagListField(kind, { start = false } = {}){
  const label = (FIELD_ROLE_META[kind] || FIELD_ROLE_META.key).label;
  const people = await dialableFlagged(kind);
  if (!people.length) throw new Error(`Nobody on ${label} has a number on file.`);
  const existing = (Dial.state.lists || []).find((list) => standingKindOf(list.id) === kind);
  const result = await Dial.replaceList(existing ? existing.id : ROLE_LIST_IDS[kind], label,
    people, { phoneOnly: true, deleteIfEmpty: true });
  if (!result.added) throw new Error(`Nobody on ${label} is currently eligible for the calling queue.`);
  if (start) Dial.start();
  return true;
}

function defaultListName(){
  return `List ${new Date().toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;
}

function fieldOutreachPreview(id) {
  const summary = fieldListOutreach[id];
  const date = at => new Date(at).toLocaleDateString(undefined, { month:"short", day:"numeric",
    ...(new Date(at).getFullYear() !== new Date().getFullYear() ? {year:"numeric"} : {}) });
  return `<div class="field-list-outreach">${[["Call",summary?.call],["Email",summary?.email]].map(([label,run]) => {
    const icon = label === "Call" ? FIELD_PHONE_ICON : FIELD_MAIL_ICON;
    if (!run) return `<small aria-label="${label} history unavailable">${icon} —</small>`;
    const full = run.total > 0 && run.count === run.total;
    return `<small class="${full ? "full" : "partial"}" aria-label="${label} ${esc(date(run.at))} · ${full ? "Full" : "Partial"} (${run.count}/${run.total})">
      ${icon} ${esc(date(run.at))} <b>${full ? "✓" : "◐"} ${run.count}/${run.total}</b></small>`;
  }).join("")}</div>`;
}

async function loadFieldListOutreach() {
  const request = ++fieldListOutreachRequest;
  try {
    const response = await fetch("/api/log?list_outreach=1", {cache:"no-store"});
    if (!response.ok) return;
    const data = await response.json();
    if (request !== fieldListOutreachRequest) return;
    fieldListOutreach = data.lists || {};
    renderFieldDirectoryRows();
  } catch { /* Directory actions remain available offline. */ }
}

async function openLists(){
  selectFieldSection("lists");
  renderLists();
  // Refreshed rather than trusted. The counts in Dial.state.lists were last
  // fetched at some point in the past, and a screen whose whole job is to say
  // how big each list is has to be believable.
  $("listsTitle")?.focus({preventScroll:true});
  $("lists").scrollTop=fieldList?fieldListScroll:directoryOffset;
  try { await Dial.loadLists(); } catch (error) { reportFieldListError(error); }
  renderFieldDirectoryRows();
  // Summary fetch is triggered by opening this sheet, never by field startup.
  // The phone keeps its nearby-search first paint and never downloads audience
  // membership or evaluates dynamic filters.
  loadAudienceSummaries().catch(() => {});
  loadFieldListOutreach();
}

async function handleFieldListAction(button){
  const { lists:action, id, kind } = button.dataset;
  const directory = button.hasAttribute("data-directory-action");
  const list = directory
    ? kind ? { smart:kind, name:FIELD_ROLE_META[kind].label, items:flaggedField(kind) } : { id }
    : fieldList;
  button.disabled = true;
  try {
    if (!fieldList)directoryOffset=$("lists").scrollTop;
    if (action === "view") return await selectFieldList(id);
    if (action === "activate" && list) return await activateFieldList(list.smart || list.id, !!list.smart);
    if (action === "new") {
      const name = prompt("Name for the new list", defaultListName())?.trim();
      if (name) {
        const saved=await Dial.saveNewList(name, []);
        await selectFieldList(saved.id);
        if (!Dial.state.saving && await Dial.confirmCallSwitch(saved.id)) {
          await Dial.openList(saved.id,{resume:false});
          renderDial();
          renderListEdit();
        }
      }
      return;
    }
    if (action === "smart") {
      memberFilter = "all"; memberSort = "list";
      fieldRules.members=null;
      fieldList = { name:FIELD_ROLE_META[id].label, smart:id, items:flaggedField(id) };
      fieldMemberQuery = "";
      fieldListScroll = 0;
      renderLists();
      $("listsTitle")?.focus();
      return;
    }
    if (!list) return;
    if (!directory && fieldSubset() && ["call","flag-call","email"].includes(action)) {
      const ids = new Set(shownMembers.map(item=>String(item.crd)));
      if (!ids.size) return;
      const saved = list.smart ? list : await Dial.readList(list.id);
      const items = saved.items.filter(item=>ids.has(String(item.crd)));
      if (items.length !== ids.size || list !== fieldList) throw Error("List changed. Check your selection again.");
      if (action === "email") {
        const subset = list.smart ? {items:await Promise.all(items.map(async it=>{
          const row = await resolveFieldRow(it);
          return row ? snapshotOf(row) : it;
        }))} : {...saved,items};
        const recipients = await AdvisorEmailData.list(subset);
        if (recipients.sourceList) recipients.sourceList.size = saved.items.length;
        const reviewed=await fieldEmailReview(recipients);
        if(reviewed)return await EmailComposer.open(reviewed);
        return;
      }
      if (!Dial.state.ready || Dial.state.problem) throw Error(Dial.state.problem || "Queue is loading.");
      const contacts = list.smart ? await dialableFlagged(list.smart,items) : items;
      const callable = await fieldReview(contacts.filter(it => it.phone && !it.unconfirmed && !Dial.isDnc(it.crd) && Dial.routeStatus(it).ok),"call");
      if(!callable)return;
      if (!callable.length) throw Error("No verified phone numbers in this selection.");
      if (callable.length > Dial.MAX_QUEUE) throw Error("Select at most "+Dial.MAX_QUEUE.toLocaleString()+" callable contacts. Narrow the list using filters.");
      if (!confirm(`Start a new call list for ${callable.length} of ${items.length} shown contacts with verified numbers? The original list stays unchanged.`)) return;
      if (!await Dial.confirmCallSwitch()) return;
      Dial.cancelAuto();
      const queue = await Dial.saveNewList(saved.name.slice(0,55)+" · "+callable.length+" selected",callable);
      await Dial.openList(queue.id,{resume:false});
      sessCollapsed = false;
      Dial.start();
      selectFieldSection("advisors");
      return;
    }
    if (action === "call" || action === "flag-call") {
      if (!Dial.state.ready) throw new Error("The call queue is loading. Try again in a moment.");
      if (Dial.state.problem) throw new Error(Dial.state.problem);
      const target=action==="flag-call"?list:id===Dial.state.listId?{name:Dial.state.listName,items:Dial.state.items}:await Dial.readList(id);
      const smartCalls=action==="flag-call"?(await dialableFlagged(kind,list.items)).filter(item=>!item.unconfirmed&&!Dial.isDnc(item.crd)):null;
      const pending=action==="call"&&id===Dial.state.listId?target.items.filter(i=>!Dial.isDone(i.crd)):target.items;
      if(!await reviewFieldQueue(smartCalls||pending,target.name||"List"))return;
      if (!await Dial.confirmCallSwitch(action === "call" ? id : undefined)) return;
      if (action === "flag-call" || id !== Dial.state.listId) Dial.cancelAuto();
      if (action === "flag-call") {
        const contacts = smartCalls;
        if (!contacts.length || contacts.length > Dial.MAX_QUEUE)
          throw new Error(`This view has ${contacts.length} callable contacts. A queue needs 1 to ${Dial.MAX_QUEUE}.`);
        const saved = await Dial.saveNewList(list.name, contacts);
        await Dial.openList(saved.id, { resume:false });
      } else if (id !== Dial.state.listId) {
        await Dial.openList(id, { resume:false });
      }
      sessCollapsed = false;
      Dial.start();
      selectFieldSection("advisors");
    } else if (action === "email") {
      const saved = list.smart ? { items:await Promise.all(list.items.map(async item => {
        const row = item.row || rowByCrd(item.crd) || await locateFlagged(item.crd, item.name);
        return row ? snapshotOf(row) : item;
      })) } : await Dial.readList(list.id);
      const recipients = await fieldEmailReview(await window.AdvisorEmailData.list(saved));
      if(recipients)return await EmailComposer.open(recipients);
      return;
    } else {
      const saved = await Dial.readList(list.id);
      if (action === "rename") {
        const name = prompt("Name for this list", saved.name)?.trim();
        if (!name || name === saved.name) return;
        fieldList = await Dial.updateSavedList(saved, { name });
      }
      if (action === "empty") {
        if (!confirm(`Clear all ${saved.count} contacts from "${saved.name}"?`)) return;
        if (Dial.state.listId === list.id) Dial.pause();
        fieldList = await Dial.updateSavedList(saved, { items:[], cursor:0 });
      }
      if (action === "drop") {
        if (!confirm(`Delete "${saved.name}"? ${saved.count} contacts.`)) return;
        if (Dial.state.listId === list.id) Dial.pause();
        await Dial.deleteList(list.id);
        fieldList = null;
      }
    }
    renderLists();
    renderDial();
  } catch (error) { reportFieldListError(error); }
  finally { button.disabled = false; }
}

/* ---------- needs attention -----------------------------------------------
 * The desk's work queue on a phone, from the same endpoint. Who to pick up now
 * and why -- never a count of what has been sent and never a duplicate of each
 * ordinary Outlook reply. It carries explicit follow-up commitments and email
 * exceptions that need action.
 *
 * The reasons, their order and their wording all arrive from the server. This
 * file decides layout and nothing else.
 */
let workOpen = false;
let workData = null;
let workStatus = { kind: "loading", trusted: false, text: "Checking mailbox activity…" };
let workReturnFocus = null;
let workLoadGeneration = 0;

const WORK_ACTIONS = {
  act_activity_review: ["retry_act_activity"],
  mailbox_reconnect: ["reconnect_mailbox"],
  mailbox_sync_failed: [],
  batch_delivery_warning: ["open_batch"],
  batch_schedule_changed: ["open_batch"],
  batch_held: ["open_batch"],
  batch_followup_due: ["review_follow_up"],
  reply_followup: ["follow_up", "done", "snooze"],
  due: ["follow_up", "snooze"],
};

function workActionKey(value){
  const raw = typeof value === "string" ? value
    : String((value && (value.key || value.action || value.op)) || "");
  return ({ reviewed: "mark_reviewed", queue_snooze: "snooze",
    snooze_30d: "snooze", queue_dismiss_bounce: "dismiss_bounce",
    address_ok: "dismiss_bounce", follow: "follow_up", followup: "follow_up" })[raw] || raw;
}

function workActions(entry){
  const allowed = entry.reason === "phone_review" ? ["review_phone"] : WORK_ACTIONS[entry.reason] || [];
  if (!Array.isArray(entry.actions)) return allowed;
  return [...new Set(entry.actions.map(workActionKey).filter(a => allowed.includes(a)))];
}

function workActionHtml(action, entry, label){
  if (action === "retry_act_activity") return `<button type="button" data-work-action="retry_act_activity" data-review="${esc(entry.reviewId)}">Retry ACT! sync</button>`;
  if (action === "review_phone") return `<button type="button" data-work-action="review_phone"
    data-crd="${esc(entry.advisorCrd)}" data-review="${esc(entry.reviewId)}">Mark number reviewed</button>`;
  if (action === "reconnect_mailbox") return `<button type="button" data-work-action="reconnect_mailbox"
      aria-label="Reconnect ${esc(label)}">Reconnect</button>`;
  if (action === "review_follow_up") return `<button type="button" data-work-action="review_follow_up"
      data-batch="${esc(entry.batchId)}" aria-label="Review follow-up for ${esc(label)}">Review follow-up</button>`;
  if (action === "open_batch") return `<button type="button" data-work-action="open_batch"
      data-batch="${esc(entry.batchId)}" aria-label="Review ${esc(label)}">Review batch</button>`;
  const crd = esc(entry.advisorCrd);
  const who = esc(label);
  if (action === "follow_up") return `<button type="button" data-work-action="follow_up"
      data-crd="${crd}" data-name="${who}" aria-label="Follow up with ${who}">Follow up</button>`;
  if (action === "mark_reviewed") return `<button type="button" data-work-action="mark_reviewed"
      data-crd="${crd}" aria-label="Mark ${who} reviewed">Reviewed</button>`;
  if (action === "done") return `<button type="button" data-work-action="done"
      data-crd="${crd}" aria-label="Mark follow-up for ${who} done">Mark done</button>`;
  if (action === "dismiss_bounce") return `<button type="button" data-work-action="dismiss_bounce"
      data-crd="${crd}" aria-label="Confirm the address for ${who} is fine">Address OK</button>`;
  if (action === "snooze") return `<button type="button" data-work-action="snooze"
      data-days="30" data-crd="${crd}" aria-label="Snooze ${who} for 30 days">Snooze 30 days</button>`;
  return "";
}

function workRowHtml(entry){
  if (entry.kind === "batch" || entry.kind === "account") {
    const account = entry.kind === "account";
    const label = account ? (entry.mailbox || "Microsoft 365") : (entry.batchName || "Email batch");
    const when = entry.dueAt || entry.lastActivityAt;
    return `<li class="work-row ${account ? "work-account" : "work-batch"}">
      <span class="work-main"><b>${esc(label)}</b>
        <small class="work-why work-${esc(entry.reason)}">${esc(entry.reasonLabel)}${entry.reason === "phone_review" ? " · " + esc(entry.detail) : ""}${
          when ? ` &middot; ${esc(mailWhen(when))}` : ""}</small>${entry.detail
          ? `<small class="work-detail">${esc(entry.detail)}</small>` : ""}</span>
      <span class="work-acts">${workActions(entry)
        .map(action => workActionHtml(action, entry, label)).join("")}</span></li>`;
  }
  const when = entry.lastReplyAt || entry.lastActivityAt;
  const label = entry.advisorName || entry.advisorEmail || entry.advisorCrd;
  return `<li class="work-row">
      <button type="button" class="work-main" data-work-action="open"
          data-name="${esc(label)}" data-crd="${esc(entry.advisorCrd)}" aria-label="Open ${esc(label)}">
        <b>${esc(label)}</b>
        <small class="work-why work-${esc(entry.reason)}">${esc(entry.reasonLabel)}${
          when ? ` &middot; ${esc(mailWhen(when))}` : ""}</small>
      </button>
      ${fieldPersonActionButton(entry.advisorCrd, label)}
      <span class="work-acts">${workActions(entry)
        .map(action => workActionHtml(action, entry, label)).join("")}</span></li>`;
}

function workSyncState(payload){
  const reps = payload && Array.isArray(payload.reps) ? payload.reps : [];
  const myId = String((ME && ME.userId) || "");
  const row = reps.find(r => myId && String(r.userId) === myId)
    || (reps.length === 1 ? reps[0] : null);
  if (!row) return { kind: "not-connected", trusted: false,
    text: "Microsoft 365 is not connected, so mailbox activity may be incomplete." };
  /* New APIs decide this once, next to the sweep state. Keep the inference
   * below for a staggered deployment where the static client can arrive before
   * the Function package that adds ingestionStatus. */
  const ingestion = String(row.ingestionStatus || "");
  const at = value => value ? mailWhen(value) : "";
  if (ingestion === "reconnect_required") return { kind: "reconnect", trusted: false,
    text: `${row.mailbox || "Microsoft 365"} must be reconnected before new replies can be observed.` };
  if (ingestion === "failed") return { kind: "stale", trusted: false,
    text: row.lastOkUtc
      ? `Mailbox activity may be incomplete; the last successful check was ${at(row.lastOkUtc)}.`
      : "Mailbox activity could not be checked, so this queue may be incomplete." };
  if (ingestion === "stale") return { kind: "stale", trusted: false,
    text: row.lastOkUtc
      ? `Mailbox activity may be incomplete; the last successful check was ${at(row.lastOkUtc)}.`
      : "Mailbox activity is stale, so this queue may be incomplete." };
  if (ingestion === "never_run") return { kind: "starting", trusted: false,
    text: "Mailbox activity tracking is starting; this list is not complete yet." };
  if (ingestion === "catching_up") return { kind: "catching-up", trusted: false,
    text: row.watermarkUtc
      ? `Mailbox activity is catching up and has been processed through ${at(row.watermarkUtc)}.`
      : "Mailbox activity is catching up; this list is not complete yet." };
  if (ingestion === "healthy") return { kind: "current", trusted: true,
    text: row.watermarkUtc
      ? `Mailbox activity is current through ${at(row.watermarkUtc)}.`
      : "Mailbox activity is current." };
  if (row.needsReconnect) return { kind: "reconnect", trusted: false,
    text: `${row.mailbox || "Microsoft 365"} must be reconnected before new replies can be observed.` };
  const watermark = row.watermarkUtc ? new Date(row.watermarkUtc) : null;
  const lastOk = row.lastOkUtc ? new Date(row.lastOkUtc) : null;
  const validWatermark = watermark && !isNaN(watermark);
  const validLastOk = lastOk && !isNaN(lastOk);
  if (!validWatermark || !validLastOk) return { kind: "starting", trusted: false,
    text: "Mailbox activity tracking is starting; this list is not complete yet." };
  if (row.backfill || Number(row.truncatedRuns || 0) > 0 || row.lastError === "more waiting") {
    return { kind: "catching-up", trusted: false,
      text: `Mailbox activity is catching up and has been processed through ${mailWhen(row.watermarkUtc)}.` };
  }
  const stale = Date.now() - lastOk.getTime() > 60 * 60 * 1000
    || Number(row.consecutiveFailures || 0) > 0 || Number(row.behindHours || 0) >= 2;
  if (stale) return { kind: "stale", trusted: false,
    text: `Mailbox activity may be incomplete; the last successful check was ${mailWhen(row.lastOkUtc)}.` };
  return { kind: "current", trusted: true,
    text: `Mailbox activity is current through ${mailWhen(row.watermarkUtc)}.` };
}

function closeWork(){
  workOpen = false;
  renderWork();
  const target = workReturnFocus;
  workReturnFocus = null;
  if (target && target.isConnected && target.focus) target.focus();
}

function renderWork(){
  const el = $("work");
  el.hidden = !workOpen;
  if (!workOpen) return;
  const sync = `<p class="work-sync work-sync-${esc(workStatus.kind)}"
      role="status">${esc(workStatus.text)}</p>`;
  const body = !workData
    ? `<p class="lists-none">Loading…</p>`
    : workData.error
      ? `<p class="hist-notice">${esc(workData.error)}</p>`
      : !workData.count
        /* NOT "you are all caught up". This covers one mailbox, since reply
           tracking was switched on -- an empty queue means nothing has been
           OBSERVED, and a rep should not read it as an all-clear. */
        ? `<p class="lists-none">${workStatus.trusted
            ? "Nothing waiting in the mailbox activity processed so far."
            : "Nothing waiting in the mail processed so far; this is not an all-clear while sync is incomplete."}</p>`
        : `<div class="work-heads">${(workData.reasons || [])
              .filter((r) => (workData.counts || {})[r.key])
              .map((r) => `<span class="work-count"><b>${workData.counts[r.key]}</b>
                 ${esc(r.label)}</span>`).join("")}</div>
           <ul class="work-list">${workData.entries.map(workRowHtml).join("")}</ul>`;
  $("workInner").innerHTML =
    `<div class="work-heading"><h2 id="workTitle" tabindex="-1">Needs attention</h2>
       <button type="button" id="workClose" aria-label="Close Needs attention">&times;</button></div>${sync}${body}`;
}

async function loadWork(focusCrd){
  const generation = ++workLoadGeneration;
  const el = $("work");
  el.setAttribute("aria-busy", "true");
  const getJson = async url => {
    const r = await fetch(url, { headers: { Accept: "application/json" } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  };
  const [queueResult, statusResult] = await Promise.allSettled([
    getJson("/api/email?op=queue_work"),
    getJson("/api/email?op=sweep_status"),
  ]);
  // A visibility refresh and an explicit open can overlap. Only the newest
  // request owns the shared badge/sheet state; otherwise a slow old response
  // can overwrite the answer the rep just asked for.
  if (generation !== workLoadGeneration) return;
  workData = queueResult.status === "fulfilled" ? queueResult.value
    : { error: `The queue could not be loaded — ${queueResult.reason.message || "request failed"}`, count: 0 };
  workStatus = statusResult.status === "fulfilled" ? workSyncState(statusResult.value)
    : { kind: "unavailable", trusted: false,
        text: "Mailbox sync status is unavailable; the queue may be incomplete." };
  paintWorkBadge();
  if (workOpen) renderWork();
  el.removeAttribute("aria-busy");
  if (workOpen && focusCrd) {
    const row = [...document.querySelectorAll("#work .work-row")]
      .find(item => String(item.querySelector("[data-crd]")?.dataset.crd) === String(focusCrd));
    const target = row && row.querySelector("[data-work-action]");
    (target || document.querySelector("#work [data-work-action]") || $("workTitle"))?.focus();
  }
}

/* The count on the header button.
 *
 * Silent at zero and silent on failure -- a badge that shows a number when the
 * queue could not even be read would be worse than no badge, because a rep
 * would trust it. */
function paintWorkBadge(){
  const badge = $("workCount");
  if (!badge) return;
  const n = workData && !workData.error ? Number(workData.count || 0) : 0;
  badge.textContent = n > 99 ? "99+" : String(n);
  badge.hidden = !n;
  const button = $("workBtn");
  if (!button || button.classList.contains("mail-bell")) return;
  const statusNote = workStatus.kind === "reconnect" ? ", Microsoft 365 reconnect required"
    : workStatus.trusted ? "" : ", mailbox sync incomplete";
  button.hidden = !n && workStatus.kind !== "reconnect";
  button.setAttribute("aria-label", workData && workData.error
    ? "Needs attention, queue unavailable"
    : `Needs attention, ${n} ${n === 1 ? "item" : "items"}${statusNote}`);
}

/* ---------- email activity ------------------------------------------------
 * The same timeline the desk shows, on a phone.
 *
 * The WORDING is the server's, not this file's -- `label` and `basis` arrive
 * already decided. Whether something counts as a reply must not depend on which
 * device a rep happens to be holding, which is the same reason display_name.py
 * exists and the reason the desk and the phone are checked against each other
 * in the audit.
 *
 * Deliberately narrower than the desk: date, what happened, subject. A phone
 * screen has room for the answer to "should I mention their email?" and not
 * much else.
 */
function mailWhen(value) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleDateString(undefined, {
    month:"short", day:"numeric", ...(date.getFullYear() === new Date().getFullYear() ? {} : { year:"numeric" }),
  }) : "";
}

/* Attaching, from a phone.
 *
 * The approved library and the device's own file picker, side by side. On a
 * phone the second one is the camera roll and the Files app, which is exactly
 * how a rep standing in a car park sends the fact sheet they were just asked
 * for.
 *
 * Whatever the source, the server blind-copies compliance on any attachment to
 * an advisor -- the same rule and the same code path as a campaign.
 */
function mailAttachHtml(){
  const docs = (window.EmailComposer && EmailComposer.documents
                && EmailComposer.documents()) || [];
  return `<details class="mail-attach">
      <summary>Attach</summary>
      ${docs.length ? `<select class="mail-doc" multiple size="${Math.min(docs.length, 4)}">
          ${docs.map((d) => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join("")}
        </select>` : ""}
      <input type="file" class="mail-file" multiple>
      <p class="mail-attach-note">Anything attached is blind-copied to compliance.</p>
    </details>`;
}

function readMailAttachments(box){
  const select = box.querySelector(".mail-doc");
  const documentIds = select ? [...select.selectedOptions].map((o) => o.value) : [];
  const input = box.querySelector(".mail-file");
  const files = input ? [...input.files] : [];
  return Promise.all(files.map((file) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`${file.name} could not be read.`));
    reader.onload = () => resolve({ name: file.name, contentType: file.type,
      data: String(reader.result).split(",")[1] || "" });
    reader.readAsDataURL(file);
  }))).then((read) => ({ documentIds, files: read }));
}

/* Start a NEW conversation with an advisor who has gone quiet.
 *
 * A blank sheet: no template. The signature still comes through, because that
 * is firm identity rather than content. The recipient is NOT sent from here --
 * the server takes it from the advisor's own timeline, so this cannot be used
 * to mail an arbitrary address from the rep's mailbox.
 */
async function showFollowUp(crd, name, onSent){
  const existing = window.DirectSendOps && DirectSendOps.pending("follow_up", crd);
  if (existing) {
    alert("A follow-up for this advisor is still being confirmed. Do not resend it; verify in Outlook if confirmation does not finish.");
    return;
  }
  const back = document.createElement("div");
  back.className = "ask-back";
  back.innerHTML = `<div class="ask mail-msg" role="dialog" aria-modal="true"
      aria-label="Follow up">
      <h3>Follow up${name ? ` &middot; ${esc(name)}` : ""}</h3>
      <p class="mail-meta">Starts a new conversation, to the address already on
        their timeline.</p>
      <input type="text" class="follow-subject" maxlength="200" placeholder="Subject">
      <textarea class="mail-reply" rows="5" maxlength="5000"
        placeholder="Your message — your signature is added automatically."></textarea>
      ${mailAttachHtml()}
      <button class="ask-btn primary" data-follow-send="${esc(crd)}">Send</button>
      <button class="ask-btn" data-mail-close="1">Cancel</button>
      <p class="mail-reply-note"></p></div>`;
  document.body.appendChild(back);
  requestAnimationFrame(() => back.querySelector(".follow-subject")?.focus());
  const close = () => back.remove();
  back.addEventListener("click", async (e) => {
    if (e.target === back || e.target.closest("[data-mail-close]")) { close(); return; }
    const btn = e.target.closest("[data-follow-send]");
    if (!btn) return;
    const box = back.querySelector(".mail-msg");
    const subject = box.querySelector(".follow-subject").value.trim();
    const text = box.querySelector(".mail-reply").value.trim();
    const note = box.querySelector(".mail-reply-note");
    if (!subject){ note.textContent = "A subject is needed."; return; }
    if (!text){ note.textContent = "Nothing to send."; return; }
    // Locked for the round trip. On a phone connection a second tap is easy and
    // a sent email has no undo.
    btn.disabled = true;
    note.textContent = "Sending…";
    try {
      const attached = await readMailAttachments(box);
      const r = await fetch("/api/email", { method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op: "follow_up", crd, subject, text,
                               operationId: (btn.dataset.op ||= crypto.randomUUID()),
                               ...attached }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
      const meta = { kind: "follow_up", crd, sourceId: "" };
      const update = (state) => {
        if (!note.isConnected) return;
        note.textContent = state.message || "Confirming with Outlook…";
        if (state.status === "sent") {
          if (onSent) Promise.resolve(onSent()).catch(() => {});
          setTimeout(close, 900);
        } else if (state.status === "failed") {
          btn.disabled = false;
          delete btn.dataset.op;
        }
      };
      if (window.DirectSendOps) DirectSendOps.accept(j, meta, update);
      else update(j);
    } catch (err) {
      note.textContent = err.message;
      btn.disabled = false;
    }
  });
}

// Reload recovery is owned by the shared email bundle. When it confirms a
// send, refresh the deferred work count even if the original modal is gone.
window.addEventListener("directsendstatus", (event) => {
  const detail = (event && event.detail) || {};
  if (detail.state && detail.state.status === "sent") loadWork().catch(() => {});
});

/* One message, read on the phone.
 *
 * Plain text from Graph, escaped again here. This is mail written by people
 * outside the firm and rendered inside our own page; one layer is not enough,
 * and the field app has no sanitiser to fall back on.
 */
async function showMailMessage(crd, id){
  const back = document.createElement("div");
  back.className = "ask-back";
  back.innerHTML = `<div class="ask mail-msg" role="dialog" aria-modal="true"
      aria-label="Email"><p class="lists-none">Loading…</p></div>`;
  document.body.appendChild(back);
  const close = () => back.remove();
  back.addEventListener("click", (e) => { if (e.target === back) close(); });
  const box = back.querySelector(".mail-msg");
  try {
    const r = await fetch(`/api/email?op=activity_message&crd=${encodeURIComponent(crd)}`
                          + `&id=${encodeURIComponent(id)}`,
                          { headers: { Accept: "application/json" } });
    const j = await r.json();
    box.innerHTML = !r.ok
      ? `<h3>Email</h3><p class="hist-notice">${esc(j.error || `HTTP ${r.status}`)}</p>`
        + `<button class="ask-btn" data-mail-close="1">Close</button>`
      : `<h3>${esc(j.subject || "(no subject)")}</h3>`
        + `<p class="mail-meta">${esc(j.fromName || j.from)}`
        + (j.receivedAt || j.sentAt ? ` &middot; ${esc(mailWhen(j.receivedAt || j.sentAt))}` : "")
        + `</p><pre class="mail-body-text">${esc(j.text || "(no text in this message)")}</pre>`
        /* Reply, on the phone. Only on INBOUND mail -- replying to our own
         * send would mail ourselves.
         *
         * A short answer typed standing up is the whole use case: "yes, sending
         * it over now". Anything longer belongs in Outlook, and the button for
         * that is right beside it. */
        + (j.from && !j.isOwn ? `
            <textarea class="mail-reply" rows="3" maxlength="5000"
              placeholder="Reply — plain text"></textarea>
            ${mailAttachHtml()}
            <button class="ask-btn primary" data-mail-reply="${esc(id)}"
              data-crd="${esc(crd)}">Send reply</button>
            <p class="mail-reply-note"></p>` : "")
        // Outlook for anything beyond reading. It cannot be framed, so it opens
        // the app -- which on a phone is usually what a rep wants anyway.
        + (j.webLink ? `<a class="ask-btn ghost" href="${esc(j.webLink)}"
             target="_blank" rel="noopener">Open in Outlook</a>` : "")
        + `<button class="ask-btn" data-mail-close="1">Close</button>`;
  } catch (e) {
    box.innerHTML = `<h3>Email</h3><p class="hist-notice">${esc(e.message)}</p>`
      + `<button class="ask-btn" data-mail-close="1">Close</button>`;
  }
  box.addEventListener("click", async (e) => {
    if (e.target.closest("[data-mail-close]")) { close(); return; }
    const btn = e.target.closest("[data-mail-reply]");
    if (!btn) return;
    const area = box.querySelector(".mail-reply");
    const note = box.querySelector(".mail-reply-note");
    const existing = window.DirectSendOps
      && DirectSendOps.pending("reply", btn.dataset.crd, btn.dataset.mailReply);
    if (existing && !btn.dataset.op) {
      btn.disabled = true; area.disabled = true;
      note.textContent = "A reply to this message is still being confirmed. Do not resend it; verify in Outlook if needed.";
      return;
    }
    const text = (area.value || "").trim();
    if (!text){ note.textContent = "Nothing to send."; return; }
    // Locked for the round trip. A second tap on a slow connection -- which is
    // the normal connection for this app -- would send the advisor the same
    // reply twice, and a sent email has no undo.
    btn.disabled = true; area.disabled = true;
    note.textContent = "Sending…";
    try {
      const attached = await readMailAttachments(box);
      const r = await fetch("/api/email", { method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op: "reply_send", crd: btn.dataset.crd,
                               id: btn.dataset.mailReply, text,
                               // Same id on a retry, so a lost response cannot
                               // become a second email to the advisor.
                               operationId: (btn.dataset.op ||= crypto.randomUUID()),
                               ...attached }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
      const meta = { kind: "reply", crd: btn.dataset.crd, sourceId: btn.dataset.mailReply };
      const update = (state) => {
        if (!note.isConnected) return;
        note.textContent = state.message || "Confirming with Outlook…";
        if (state.status === "sent") area.value = "";
        else if (state.status === "failed") {
          btn.disabled = false; area.disabled = false;
          delete btn.dataset.op;
        }
      };
      if (window.DirectSendOps) DirectSendOps.accept(j, meta, update);
      else update(j);
    } catch (err) {
      note.textContent = err.message;
      btn.disabled = false; area.disabled = false;
    }
  });
}

/* ---------- preferences ---------------------------------------------------
 * Kept deliberately short. Every row here is a thing a rep sets ONCE and then
 * benefits from silently -- not a control panel for the app. Anything that
 * would need explaining does not belong on a phone screen.
 */
function showSettingsPage(id){
  const root = $("settingsInner");
  const link = root.querySelector(`[data-settings-to="${id}"] strong`);
  root.querySelectorAll("[data-settings-page]").forEach(page => {
    page.hidden = page.dataset.settingsPage !== id;
  });
  const back = root.querySelector("[data-settings-back]");
  back.hidden = !id;
  root.querySelector("h2").textContent = link?.textContent || "Settings";
  $("settings").scrollTop = 0;
  return back;
}

function renderSettings(){
  const el = $("settings");
  el.hidden = !settingsOpen;
  if (!settingsOpen) return;
  const S = Dial.state;
  const g = (k, d) => Dial.setting(k, d);
  $("settingsInner").innerHTML = `
    <div class="set-heading">
      <button type="button" data-settings-back aria-label="Back to settings" hidden>&lsaquo;</button>
      <h2>Settings</h2>
      <button id="settingsClose" aria-label="Close">&times;</button>
    </div>
    <div data-settings-page="">
      <p class="set-note">Settings sync across desktop and Field.</p>
      ${[
        ["preferences","Preferences","Starting list, location and distance",'<path d="M3 7h6m4 0h8M3 17h10m4 0h4"/><circle cx="11" cy="7" r="2"/><circle cx="15" cy="17" r="2"/>'],
        ["calling","Calling","Auto-dial",FIELD_PHONE_ICON],
        ["email","Email &amp; ACT!","Signature and email settings",FIELD_MAIL_ICON],
        ["account","Account &amp; Help","Sign-in and training",'<circle cx="12" cy="7" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>']
      ].map(([id,title,hint,icon])=>`<button type="button" data-settings-to="${id}">
        ${icon.startsWith("<svg") ? icon : `<svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg>`}
        <span><strong>${title}</strong><small>${hint}</small></span><span aria-hidden="true">&rsaquo;</span>
      </button>`).join("")}
      <p class="set-actions"><button type="button" class="set-btn" data-field-work-open>Needs attention</button></p>
    </div>
    <div data-settings-page="preferences" hidden>
    <label class="set-row" hidden id="fieldTerritorySetting"></label>
    <label class="set-row">
      <span>List that opens first</span>
      <select id="setList">
        <option value="">Wherever I left off</option>
        ${(S.lists || []).map((l) => `<option value="${esc(l.id)}"`
          + `${g("defaultListId") === l.id ? " selected" : ""}>${esc(l.name)}</option>`).join("")}
      </select>
    </label>

    <label class="set-row">
      <span>Start "Near me" at</span>
      <select id="setRadius">
        ${RADII.map((m, i) => `<option value="${i}"`
          + `${String(g("fieldRadius", "0")) === String(i) ? " selected" : ""}>`
          + `${m} miles</option>`).join("")}
      </select>
    </label>

    <div class="set-row set-block">
      <span>Default starting point</span>
      <p class="set-sub">${g("homeLabel")
        ? esc(g("homeLabel")) + ` &middot; <button id="setHomeClear" class="linkish">clear</button>`
        : "Your device's location"}</p>
      <p class="set-sub">Open the location menu to choose a city or ZIP.</p>
    </div>

    </div>
    <div data-settings-page="calling" hidden>
    <label class="set-row set-check">
      <input type="checkbox" id="setAuto"${S.auto.on ? " checked" : ""}>
      <span>Auto-dial the next call</span>
    </label>

      <p class="set-sub">Advance to the next call after saving an outcome.</p>
    </div>
    <div data-settings-page="email" hidden>
    <div class="set-row set-block">
      <span>Email signature</span>
      <p class="set-sub">Your Microsoft 365 contact details and the corporate disclosure are included automatically.</p>
      <div data-signature-settings></div>
    </div>

    ${Dial.state.settingsFeatures.actEmailWrite ? `<label class="set-row set-check">
      <input type="checkbox" id="setActEmailWrite"${g("actEmailWrite") === "1" ? " checked" : ""}>
      <span>Write app emails to ACT!</span>
    </label><p class="set-sub">Off by default. Use only if your sent email is not already recorded in ACT!. EIC employees are excluded.</p>` : ""}

    </div>
    <div data-settings-page="account" hidden>
    ${TrainingVideo.settingsCard()}

    <div class="set-row set-block" id="setAdmin" hidden>
      <span>Email administration</span>
      <p class="set-sub">Approved templates, documents, and sender controls.</p>
      <p class="set-actions">
        <button type="button" class="set-btn" data-dq="admin">Data quality</button>
        <button type="button" id="setTemplates" class="set-btn">Manage templates</button>
        <button type="button" id="setDocs" class="set-btn">Manage approved documents</button>
        <button type="button" id="setHealth" class="set-btn">Sender health</button>
        <button type="button" id="setCaps" class="set-btn">Email sending limits</button>
      </p>
    </div>

    <div class="set-row set-block">
      <span>Signed in as</span>
      <p class="set-sub">${esc((ME && ME.userDetails) || "not signed in")}</p>
      <button type="button" id="setSignOut" class="set-signout">Log out</button>
    </div>

    </div>
    <p class="set-saved" id="setSaved"></p>`;

  territorySetting();
  if (window.EmailComposer?.mountSignatureSettings) EmailComposer.mountSignatureSettings($("settingsInner").querySelector("[data-signature-settings]"));

  // Asked after the panel is painted so opening Settings never blocks on a
  // round trip. Every write is re-checked server-side; this only decides
  // whether the rows are drawn.
  if (window.EmailComposer?.isAdmin) {
    EmailComposer.isAdmin().then((yes) => {
      const row = $("setAdmin");
      if (row && yes) row.hidden = false;
    });
  }
}

async function saveSetting(patch){
  const el = $("setSaved");
  if (el) el.textContent = "Saving…";
  try {
    await Dial.saveSettings(patch);
    if (el) { el.textContent = "Saved."; el.className = "set-saved"; }
  } catch (e) {
    const actSwitch = $("setActEmailWrite");
    if (actSwitch) actSwitch.checked = Dial.setting("actEmailWrite") === "1";
    // Said out loud. A preference that silently failed to save is one the rep
    // sets again next week and blames themselves for.
    if (el) { el.textContent = e.message || "That could not be saved.";
              el.className = "set-saved bad"; }
  }
}

function renderActiveListPicker(){
  const S = Dial.state;
  const standing = standingKindOf(S.listId);
  const selected = standing ? "__" + standing : S.listId;
  const options = [...Dial.temporaryLists(),...S.lists.filter(list => !standingKindOf(list.id))];
  if (!standing && !options.some(list => list.id === S.listId))
    options.unshift({ id:S.listId, name:S.listName || "Call list", count:S.items.length });
  for (const [kind, meta] of Object.entries(FIELD_ROLE_META)) {
    const count = standing === kind ? S.items.length : flaggedField(kind).length;
    if (count || standing === kind) options.push({ id:"__" + kind, name:meta.label, count });
  }
  options.sort((a,b)=>Number(b.id===selected)-Number(a.id===selected)||fieldListPriority(a.id)-fieldListPriority(b.id));
  const list = $("fieldListChoices");
  const markup = options.map(({ id, name, count }) => `<li><button type="button"
    data-field-list-choice="${esc(id)}"${id === selected ? ' aria-current="true"' : ""}>
    <span>${esc(name)}</span><small>${Number(count).toLocaleString()} contact${count === 1 ? "" : "s"}${id.startsWith("__")?"":Dial.capacity(count,true)}</small>
    ${id === selected ? '<span class="field-picker-check" aria-hidden="true">✓</span>' : ""}
  </button></li>`).join("") + '<li><button type="button" data-field-list-choice="__new" class="field-picker-new">+ New list</button></li>';
  if (list.dataset.markup !== markup) {
    list.innerHTML = markup;
    list.dataset.markup = markup;
  }
  $("fieldChoiceSearch").hidden=options.length<=7;
  filterListChoices();
}
function filterListChoices(){
  const search=$("fieldChoiceSearch");
  const q=search.hidden?"":search.value.trim().toLowerCase();
  for(const btn of $("fieldListChoices").querySelectorAll("[data-field-list-choice]"))
    btn.parentElement.hidden=!!q && btn.dataset.fieldListChoice!=="__new" && !btn.querySelector("span").textContent.toLowerCase().includes(q);
}
$("fieldChoiceSearch").oninput=filterListChoices;

$("fieldListChange").addEventListener("click", () => {
  $("fieldChoiceSearch").value="";
  renderActiveListPicker();
  $("fieldListPicker").showModal();
  $("fieldListChoices").scrollTop=0;
});
$("fieldListPicker").addEventListener("click", async event => {
  const picker = event.currentTarget;
  const button = event.target.closest("[data-field-list-choice]");
  if (!button) {
    if (event.target === picker) {
      const box = picker.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right ||
          event.clientY < box.top || event.clientY > box.bottom) picker.close();
    }
    return;
  }
  const value = button.dataset.fieldListChoice;
  picker.close();
  if (button.hasAttribute("aria-current")) return;
  const name = value === "__new" ? prompt("Name for the new list", "")?.trim() : "";
  if (value === "__new" && !name) return;
  activeListActionsOpen = listMenuOpen = false;
  try {
    const smart=["__key","__dd","__scheduler"].includes(value);
    const destination=smart?(Dial.state.lists.find(list=>standingKindOf(list.id)===value.slice(2))?.id||ROLE_LIST_IDS[value.slice(2)]):value;
    if(!await Dial.confirmCallSwitch(destination))return;
    const previous=Dial.state.listId;
    if (value === "__new") await Dial.createList(name);
    else if (smart) await openFlagListField(value.slice(2));
    else await Dial.openList(value);
    visitFieldList(previous);
    visitFieldList(Dial.state.listId);
  } catch (error) {
    dialErr = error.message || "That list could not be opened.";
    setFinderStatus(dialErr);
  }
  renderDial();
});

let nextQueueRow=null;
function renderDial(){
  const S = Dial.state;

  const problem = $("dialProblem");
  problem.hidden = !S.problem;
  if (S.problem) problem.textContent = `Call logging unavailable — ${S.problem}`;

  // The bar is the whole dialer when no session is running: how many are
  // queued, and the one button that starts working through them.
  const bar = $("queueBar");
  const n = S.items.length;
  const activeStanding = standingKindOf(S.listId);
  if (activeStanding && !flaggedField(activeStanding).length && !standingCleanup) {
    standingCleanup = Dial.deleteList(S.listId)
      .catch((err) => { dialErr = err.message || "The empty role list could not be retired."; })
      .finally(() => { standingCleanup = null; renderDial(); });
  }
  refreshFinderMembership();
  const dock = $("fieldListDock");
  dock.hidden = !S.ready || S.running;
  if (dock.hidden) { activeListActionsOpen = false; listMenuOpen = false; }
  const activeName = S.listName || "Call list";
  $("fieldActiveListName").textContent = activeName;
  $("fieldActiveListCount").textContent = " · " + n.toLocaleString() + (activeStanding?"":Dial.capacity(n));
  $("fieldListActions").title = activeStanding ? "Updated by contact labels" : "Swipe right to add to " + activeName;
  $("fieldListActions").setAttribute("aria-expanded", String(activeListActionsOpen));
  $("fieldListActions").setAttribute("aria-label", "Actions for " + activeName);
  const picker = $("fieldListPicker");
  if (picker.open) {
    if (dock.hidden) picker.close();
    else renderActiveListPicker();
  }
  const p = Dial.progress();
  const finished = n > 0 && p.left === 0;
  bar.hidden = dock.hidden || !activeListActionsOpen;
  const lm = $("listMenu");
  lm.hidden = bar.hidden || !listMenuOpen;
  if (!lm.hidden) {
    lm.innerHTML =
      `<div class="lm-head">${esc(S.listName)} &middot; ${n} ${n === 1 ? "person" : "people"}`
      + `${S.cycle > 1 ? ` &middot; pass ${S.cycle}` : ""}</div>`
      + `<button id="lmAll">Manage all lists&hellip;</button>`
      + (activeStanding
        ? `<p class="lm-note">Membership is controlled by the ${esc(FIELD_ROLE_META[activeStanding].label)} label.</p>`
        : `<button id="lmEdit"${n ? "" : " disabled"}>Edit who&rsquo;s on it</button>`
          + `<button id="lmRename">Rename this list</button>`
          + `<button id="lmEmpty"${n ? "" : " disabled"}>Remove everyone from it</button>`
          + `<button id="lmDrop" class="grave">Delete this list</button>`
          + `<p class="lm-note">Your call history is kept either way.</p>`);
  }
  if (!bar.hidden) {
    bar.innerHTML = `<div class="q-row q-row-top">`
      + `<span class="qn">${p.done} of ${n} done</span>`
      + `<button id="qMenu" class="ghost-btn" aria-label="List options">&#8942;</button>`
      + `</div><div class="q-row q-row-actions">`
      + (n ? `<button type="button" class="email-toolbar-btn" data-email="open-list">Email list</button>` : "")
      + `<button type="button" class="email-toolbar-btn" data-email="history" aria-label="Email history">&#9993; History</button>`
      // A finished list must NOT say "Resume". It used to, and pressing it
      // silently replayed the whole list from person one.
      + (finished
          ? `<button id="qCycle" class="primary">Start pass ${S.cycle + 1}</button>`
          : `<button id="qStart" class="primary"${S.problem || !n ? " disabled" : ""}>`
            + `${p.done ? "Continue calling" : "Start calling"}</button>`)
      + `</div>`;
  }

  const sess = $("session");
  const cur = Dial.current();
  const oldInfo = sess.querySelector(".sess-information");
  const reuse = oldInfo?.dataset.key === String(cur?.crd) && oldInfo;
  const scroll = reuse?.parentElement?.scrollTop || 0;
  sess.hidden = !cur;
  if (!cur) { sess.replaceChildren(); return; }
  ensureCurrentQueueRoute(cur);

  const kindLabel = cur.phoneKind === "direct" ? "Direct"
    : cur.phoneKind === "extension" ? "Extension"
    : cur.phone ? "Office" : "";
  // Progress through the CYCLE, not position in the array. On a saved list
  // worked monthly, "31 of 148 this pass" is the number the rep cares about;
  // the array index is an implementation detail that reordering would change.
  const pos = `${p.done} of ${S.items.length} worked`
            + (S.cycle > 1 ? ` &middot; pass ${S.cycle}` : "");
  const nxt = S.items[Dial.state.items.findIndex(
    (it, i) => i > S.cursor && !Dial.isDone(it.crd))];

  // Collapsed to a single line while the rep is searching. The card is sticky
  // and takes most of a phone screen, so leaving it open pushed every search
  // result below the fold -- the session did not need pausing, it needed to
  // get out of the way.
  sess.classList.toggle("collapsed", sessCollapsed);
  if (sessCollapsed) {
    sess.innerHTML = `<button class="sess-mini" id="sessExpand">
      <span class="sess-mini-pos">${pos}</span>
      <span class="sess-mini-name">${esc(cur.name)}</span>
      <span class="sess-mini-hint">tap to resume</span></button>`;
    return;
  }

  // What was recorded for this person on this pass, if anything. Only appears
  // when the rep has come back to them, and it is a statement rather than an
  // edit box: logging again appends a correction, it does not rewrite.
  const prior = Dial.lastOutcome(cur.crd);
  const priorLine = prior ? `<p class="sess-prior">You logged
      <b>${esc(Dial.outcomeLabel(prior.disposition))}</b>
      ${esc(sinceText(prior.at))}. Logging another records a correction.</p>` : "";

  sess.innerHTML = `
    <div class="sess-top">
      <div class="sess-list"><b>${esc(S.listName)}</b><span class="sess-pos">${pos}</span></div>
      <div class="sess-controls">
        <button id="qMinimize" class="ghost-btn" aria-label="Minimize caller">⌄</button>
        ${Dial.canBack() ? `<button id="qBack" class="ghost-btn"${sessSaving ? " disabled" : ""}>&lsaquo; Back</button>` : ""}
        <button id="qPause" class="ghost-btn"${sessSaving ? " disabled" : ""}>Pause</button>
      </div>
    </div>
    <progress value="${p.done}" max="${S.items.length}" aria-label="Contacts worked"></progress>
    <div class="sess-scroll">
    ${priorLine}
    <h2 class="sess-name" tabindex="-1">${esc(cur.name)}</h2>
    <div class="sess-sub">${esc([cur.firm, [cur.city, cur.state].filter(Boolean).join(", ")]
        .filter(Boolean).join(" &middot; ")).replace(/&amp;middot;/g, "&middot;")}</div>
    <div class="contact-badges" data-session-badges></div>
    <div class="sess-acts">
      ${!cur.phone ? ""
        : Dial.isDnc(cur.crd)
          ? `<span class="sess-call blocked">&#9940; Do not call</span>`
        : !Dial.telHref(cur.crd, cur.phone, cur)
          ? `<span class="sess-call blocked">&#9940; Contact details need current verification</span>`
          : `<a class="sess-call" href="${esc(Dial.telHref(cur.crd, cur.phone, cur))}"
          data-sess-call="${esc(cur.crd)}">${FIELD_PHONE_ICON} Call${kindLabel ? " (" + kindLabel + ")" : ""}</a>`}
      ${cur.email ? `<a class="ghost" href="#"
          data-sess-mail="${esc(cur.crd)}">${FIELD_MAIL_ICON} Email</a>` : ""}

    </div>
    ${cur.phone ? "" : `<p class="sess-nonum">&#9888; No number on file for this
       person &mdash; the card shows only what we hold. Log <b>Skip</b> to move on.</p>`}
    <div class="sess-information" data-key="${esc(cur.crd)}"></div></div>
    <div class="sess-results">
    <p class="sess-hint" role="status">${sessSaving ? "Saving outcome..." : "How did the call go?"}</p>
    <div class="outcome sess-out" role="group" aria-label="Call result">
      <button type="button" data-sess-outcome="connected"${sessSaving ? " disabled" : ""}>Connected</button>
      <button type="button" data-sess-outcome="voicemail"${sessSaving ? " disabled" : ""}>Voicemail</button>
      <button type="button" data-sess-outcome="attempted"${sessSaving ? " disabled" : ""}>No answer</button>
      <button type="button" class="ghost-btn" data-sess-outcome="skipped"${sessSaving ? " disabled" : ""}>Skip</button>
    </div>
    <p class="sess-note-hint">Connected opens the note. Voicemail and No answer save immediately.</p>
    <div class="sess-foot">
      ${nxt ? `<span class="sess-next">Next: ${esc(nxt.name)}</span>` : '<span class="sess-next">Last one</span>'}
    </div>
    <details class="sess-more"><summary>More options</summary>
      <div class="outcome sess-out">${Dial.OUTCOMES.filter(o => ["wrong-number","do-not-call"].includes(o.key)).map(o =>
        `<button type="button" data-sess-outcome="${o.key}"${o.grave ? ' class="grave"' : ""}${sessSaving ? " disabled" : ""}>
        ${esc(o.key === "wrong-number" ? "Wrong number" : o.label)}</button>`).join("")}</div>
    </details>
    <!-- Two separate switches. The field view only ever stated the announce
         setting in passing -- "Auto-dial next, saying the name first" -- so a
         rep could read it but not change it without going to a desktop. -->
    <div class="sess-auto-row">
      <label class="sess-auto">
        <input type="checkbox" id="autoDial"${S.auto.on ? " checked" : ""}>
        <span>Auto-dial next</span>
      </label>
      ${S.auto.on ? `<label class="sess-auto">
        <input type="checkbox" id="autoSay"${S.auto.announce ? " checked" : ""}>
        <span>Say name</span>
      </label>` : ""}
    </div>
    ${S.pending ? `<p class="sess-count">Calling <b>${esc(S.pending.name)}</b>
        in ${S.pending.left}s <button class="ghost-btn" id="autoCancel">Cancel</button></p>` : ""}
    ${dialErr ? `<p class="warn-box">${esc(dialErr)}</p>` : ""}</div>`;
  const info = sess.querySelector(".sess-information");
  const oldBadges = sess.querySelector("[data-session-badges]");
  if (reuse && reuse._row) {
    info.replaceWith(reuse);
    reuse.parentElement.scrollTop = scroll;
    oldBadges.innerHTML = advisorBadges(reuse._row,true);
    return;
  }
  const currentRow=nextQueueRow?.item===cur ? nextQueueRow.value : resolveFieldRow(cur);
  if(nxt && nextQueueRow?.item!==nxt && !ActAddresses.isContactKey(nxt.crd) && navigator.onLine!==false)
    nextQueueRow={item:nxt,value:resolveFieldRow(nxt).catch(()=>null)};
  if(!nxt)nextQueueRow=null;
  currentRow.catch(() => null).then(row => {
    if (!info.isConnected) return;
    info._row = row || memberSnapshotRow(cur);
    oldBadges.innerHTML = advisorBadges(info._row,true);
    const phone = cur.phone && Dial.telHref(cur.crd,cur.phone,cur) ? fieldPhoneDisplay(cur.phone) : "";
    info.innerHTML = `<div class="sess-contact">${esc(phone)}${phone && cur.email ? "<br>" : ""}${esc(cur.email || "")}</div>
      <div data-inline-assets></div>${ContactActivityView.slot}<div class="field-office" data-location hidden></div>`;
    updateInlineAssets(info,info._row);
    if (row?.[COL.team_key]) practicesFor(row[COL.state]).then(all => {
      if (info.isConnected) updateInlineAssets(info,row,all[row[COL.team_key]]);
    });
    if (row) showOffice(info,row);
    const host = info.querySelector("[data-contact-activity]");
    ContactActivityView.mount(host,{crd:cur.crd,name:cur.name,inline:true,historyOnly:true});
  });
}

// The tel: anchor lives in this view, so this view places the call. A blocked
// navigation leaves the Call button armed rather than pretending it dialled.
function armFieldAutoDial(){
  const nxt = Dial.current();
  if (!nxt) return;
  Dial.armAuto(nxt, () => {
    if (String(Dial.current()?.crd) !== String(nxt.crd) || fieldSection!=="advisors" || sessCollapsed ||
        document.querySelector('dialog[open],#emailComposerBack:not([hidden])')) return;
    $("session").querySelector("[data-sess-call]")?.click();
  });
}

// The disposition path, and the only place in the field view that refuses to
// carry on when a write fails. Nothing advances until the server has the record.
function openQueueConnected() {
  const cur = Dial.current();
  if (!cur || sessSaving) return;
  Dial.cancelAuto();
  const listId = Dial.state.listId;
  const host = document.createElement("div");
  host.className = "field-queue-form";
  host.innerHTML = ContactActivityView.slot;
  document.body.append(host);
  const activity = host.querySelector("[data-contact-activity]");
  const row = rowByCrd(String(cur.crd));
  ContactActivityView.mount(activity, {
    crd:cur.crd, name:cur.name, phone:cur.phone, inline:true,
    usedName:row?.[COL.sal],
    saveConnected: async ({id, note, products, attendees, materials, omitDefaultAttendees, remindAt}) => {
      if (Dial.state.listId !== listId || Dial.current()?.crd !== cur.crd)
        throw new Error("The call queue changed. Return to the queue before saving.");
      await recordOutcome("connected", note, true, id, products, remindAt, {attendees, materials, omitDefaultAttendees});
    },
  });
  host.querySelector(".ca-sheet").addEventListener("close", () => {
    host.remove();
    $("session").querySelector(".sess-name")?.focus({preventScroll:true});
  }, {once:true});
  ContactActivityView.openConnected(activity);
  if (row?.[COL.team_key]) practicesFor(row[COL.state]).then(all => {
    const practice = all[row[COL.team_key]];
    if (!host.isConnected || !practice) return;
    ContactActivityView.setTeam(activity, (practice.m || []).filter(([id]) => String(id) !== String(cur.crd))
      .map(([id,name]) => ({kind:"contact",id:String(id),name})));
  }).catch(() => {});
}

let queueActivityAttempt;
async function recordOutcome(disposition, note = "", keepForm = false, activityId = "", products = [], remindAt = "", participation = {}) {
  const cur = Dial.current();
  if(navigator.onLine===false){
    const reason="Offline. Reconnect to save this outcome.";
    if(keepForm)throw Error(reason);
    return connectionStatus(reason);
  }
  if (!cur || sessSaving || !Dial.confirmGrave(disposition, cur)) return;
  sessSaving = true;
  Dial.cancelAuto();
  renderDial();
  let saved = false;
  try {
    const attemptKey = JSON.stringify([Dial.state.listId, cur.crd, disposition, note, products, remindAt, participation]);
    if (queueActivityAttempt?.key !== attemptKey)
      queueActivityAttempt = { key:attemptKey, id:activityId || crypto.randomUUID() };
    const res = await Dial.log({ ...cur, disposition, note, products, remindAt, ...participation,
      activityId: disposition === "skipped" ? "" : queueActivityAttempt.id,
      kind:"outcome", listRun:Dial.currentListRun() });
    queueActivityAttempt = null;
    saved = true;
    dialErr = Dial.actNotice(res.act);
    // The outcome already records progress for this cycle. Moving the local
    // cursor must not replace a saved list or race with changes on another device.
    if (!res.removedCurrent) await Dial.advance({ persist:false });
    if (["connected","voicemail","attempted"].includes(disposition)) armFieldAutoDial();
  } catch (error) {
    if (!saved && keepForm) throw error;
    dialErr = saved ? "Outcome saved. Pause and resume the queue to continue. Don’t log this call again." : error.message;
  } finally {
    sessSaving = false;
    renderDial();
  }
}

/* ---------- national name search -----------------------------------------
 * Prefix-sharded static files rather than a query endpoint. Managed Functions
 * cold-start in seconds, which is the wrong latency for search-as-you-type; a
 * file from a CDN edge is always warm. Worst shard in the country is 83 KB
 * gzipped, median 28 records. */
async function loadNameIndex(){
  if (NAMES) return NAMES;
  const d = await (await fetch(dataUrl("name_index.json"))).json();
  NAMES = { cols: d.columns, shards: new Set(d.shards), split: new Set(d.split),
            unplaced: d.unplaced, searchable: d.searchable };
  NAMES.C = {}; d.columns.forEach((c, i) => { NAMES.C[c] = i; });
  return NAMES;
}

// Longest available prefix wins. Heavy prefixes (ja, jo, ma...) were split to
// three letters at build time, so their two-letter file does not exist -- and
// `split` lets us say "keep typing" instead of returning a silent nothing.
function shardFor(term){
  if (NAMES.shards.has(term.slice(0, 3))) return term.slice(0, 3);
  if (NAMES.shards.has(term.slice(0, 2))) return term.slice(0, 2);
  return null;
}

async function loadShard(key){
  if (!NAME_CACHE.has(key)) {
    const r = await fetch(dataUrl(`names/${key}.json`));
    NAME_CACHE.set(key, r.ok ? (await r.json()).rows : []);
  }
  return NAME_CACHE.get(key);
}

// Desktop's name and CRD shards cover people without a Field contact tile.
// Load only the matching prefix, and keep these rows out of Near Me.
let directoryManifest, directoryRankings, directoryContacts;
const directoryShards = new Map();
async function directoryFile(path){
  const response=await fetch(dataUrl(path));
  if (!response.ok) throw Error("Directory unavailable");
  return response.json();
}
// The Dec 10 release predates field_directory.json. Its immutable desktop
// files are sorted by string CRD. Never use these boundaries on a later build.
const legacyDirectory = DATA_VERSION === "20261210T233800Z-cb3a68a8a2fcf753";
const legacyParts=new Map();
async function loadLegacyContact(row){
  if(!legacyDirectory || !row.directoryOnly || row.contactChecked) return;
  const id=row[COL.crd];
  const part=["2497322","4397103","5635860","6776878","875726"].findIndex(end=>id<=end);
  if(part<0) return;
  if(!legacyParts.has(part)){
    if(legacyParts.size>=2) legacyParts.delete(legacyParts.keys().next().value);
    legacyParts.set(part,directoryFile("contacts_"+part+".json").then(data=>data.advisors||{})
      .catch(err=>{legacyParts.delete(part);throw err;}));
  }
  const c=(await legacyParts.get(part))[id];
  row.contactChecked=true;
  if(!["confirmed","high"].includes(c?.t)) return;
  const fields={title:"ti",phone:"w",phone_pretty:"wd",phone_kind:"wk",mobile:"c",email:"e",
    source:"src",tier:"t",owner:"o",team:"tn",team_key:"pk",sal:"sal",linkedin:"li"};
  for(const [field,key] of Object.entries(fields)) if(COL[field]!=null && c[key]) row[COL[field]]=c[key];
}
async function directorySearch(query){
  const numeric=/^\d+$/.test(query);
  const words=query.toLowerCase().split(/[^a-z]+/).filter(Boolean);
  const token=words.reduce((best,next)=>next.length>best.length?next:best,"");
  if (numeric ? query.length<3 : token.length<2) return [];
  directoryManifest ??= directoryFile("advisor_search.json").then(data=>({
    ...data,split:new Set(data.split),shards:new Set(data.shards),crdShards:new Set(data.crdShards)
  })).catch(err=>{directoryManifest=null;throw err;});
  const index=await directoryManifest;
  let key;
  if (numeric){
    const prefix=query.slice(0,index.crdPrefix);
    if (!index.crdShards.has(prefix)) return [];
    key="crd/"+prefix;
  } else {
    let length=index.prefix;
    while (length<token.length && index.split.has(token.slice(0,length))) length++;
    key=token.slice(0,length);
    if (index.split.has(key)) key+=".";
    if (!index.shards.has(key)) return [];
  }
  if (!directoryShards.has(key)){
    if (directoryShards.size>=20) directoryShards.delete(directoryShards.keys().next().value);
    directoryShards.set(key,directoryFile("search/"+key+".json").catch(err=>{
      directoryShards.delete(key);throw err;
    }));
  }
  const {rows}=await directoryShards.get(key);
  // Only a small subset of desktop contacts lack a usable Field location.
  // Keep these out of the tile cache so Near Me never estimates a distance.
  directoryContacts ??= legacyDirectory ? {} : directoryFile("field_directory.json").catch(()=>{
    directoryContacts=null;
    return {};
  });
  const contacts=await directoryContacts;
  const result=[];
  for (const [id,name,fi,state,ci,,filed,alt] of rows){
    const hay=[name,filed,alt].join(" ").toLowerCase();
    if (numeric ? !String(id).startsWith(query) : !words.every(w=>hay.includes(w))) continue;
    const row=[];
    row[COL.crd]=String(id);
    row[COL.name]=name;
    row[COL.state]=state;
    row[COL.city]=index.cities[ci]||"";
    row[COL.firm]=index.firms[fi]||"";
    row.directoryOnly=true;
    const contact=contacts[id];
    if (["confirmed","high"].includes(contact?.tier)){
      for(const [field,value] of Object.entries(contact)){
        if(COL[field]!=null) row[COL[field]]=value;
      }
    }
    result.push(row);
  }
  return result;
}

async function directoryRanks(rows){
  directoryRankings ??= Promise.all(["barrons","forbes"].map(name=>directoryFile(name+".json")))
    .then(sources=>{
      const years=new Map();
      for (const data of sources) for(const id of Object.keys(data.advisors||{})){
        const year=data.latestYear?.[id] || 0;
        years.set(id,Math.max(years.get(id)||0,year));
      }
      return years;
    }).catch(err=>{directoryRankings=null;throw err;});
  const years=await directoryRankings;
  for(const row of rows){
    const id=row[COL.crd];
    row[COL.ranked]=Number(years.has(id));
    row[COL.ranked_year]=years.get(id)||"";
  }
}

async function directoryOffice(row){
  const state=row[COL.state];
  if (!/^[A-Z]{2}$/.test(state)) return;
  const data=await stateOffices(state);
  const pins=data.byId.get(String(row[COL.crd]))||[];
  const pin=pins.find(p=>data.firms[p[2]][0]===row[COL.firm] && data.cities[p[4]]===row[COL.city])
    || pins.find(p=>data.cities[p[4]]===row[COL.city]) || pins[0];
  if (!pin) return;
  row[COL.city]=data.cities[pin[4]]||row[COL.city];
  row[COL.lon]=pin[0]; row[COL.lat]=pin[1];
  row[COL.office]=[data.addrs[pin[3]],data.cities[pin[4]],pin[5]].join("|");
}

// Resolve the same versioned tile for search results, cards, and list routes.
async function hydrate(crd, cell){
  const rows = await loadTiles([cell]);
  return rows.find((r) => String(r[COL.crd]) === String(crd)) || null;
}

async function searchFieldAttendees(query, includeDirectory=false) {
  const terms = query.trim().toLowerCase().split(/\s+/);
  await loadNameIndex();
  const key = shardFor(terms[0]);
  const local = [...TILE_CACHE.values()].flat()
    .filter(row => terms.every(term => String(row[COL.name]).toLowerCase().includes(term)))
    .slice(0,8).map(row => ({ kind:"contact", id:String(row[COL.crd]),
      name:row[COL.name], email:row[COL.email] || "", subtitle:row[COL.title] || row[COL.firm] || "" }));
  const national = key ? (await loadShard(key)).filter(row => terms.every(term =>
    String(row[NAMES.C.name] + " " + (row[NAMES.C.alt] || "")).toLowerCase().includes(term)))
    .slice(0,8) : [];
  const near = new Map(local.map(person => [person.id, person]));
  const matches = await Promise.all(national.map(async row => {
    const id = String(row[NAMES.C.crd]);
    if (near.has(id)) return near.get(id);
    const contact = await hydrate(id, row[NAMES.C.cell]).catch(() => null);
    return { kind:"contact", id, name:row[NAMES.C.name], email:contact?.[COL.email] || "",
      subtitle:contact?.[COL.title] || contact?.[COL.firm] || "" };
  }));
  const people=new Map([...matches,...local].map(person=>[person.id,person]));
  if(includeDirectory && people.size<8){
    for(const row of await directorySearch(query).catch(()=>[])){
      const id=row[COL.crd];
      if(!people.has(id))people.set(id,{id,name:row[COL.name],subtitle:[row[COL.firm],row[COL.city],row[COL.state]].filter(Boolean).join(" · ")});
      if(people.size===8)break;
    }
  }
  return [...people.values()].slice(0,8);
}

ContactActivityView.setDefaults({
  ownerEmail: owner => ContactActivityView.ownerEmail(owner, TERR),
  me: () => ({ id:ME?.userDetails, name:ME?.userDetails }),
  search: searchFieldAttendees, openMessage: showMailMessage,
  followUp: (crd,name) => showFollowUp(crd,name,() => ContactActivityView.refresh($("sheetInner"),crd)),
  confirmDnc: card => Dial.confirmGrave("do-not-call",{ name:card.name }),
  didSuppress: () => { renderDial(); },
});

/* ---------- locating and searching --------------------------------------- */
function within(rows, miles){
  return rows
    .map((r) => [milesBetween(HERE.lat, HERE.lon, r), r])
    .filter(([d]) => d <= miles)
    .sort((a, b) => a[0] - b[0])
    .map(([, r]) => r);
}

async function searchRadius(auto){
  const miles = RADII[radiusIdx];
  $("useLoc").hidden = true;
  setFinderStatus(`Loading advisors within ${miles} miles…`);
  const rows = await loadTiles(neighbourhood(HERE.lat, HERE.lon, miles));
  const near = within(rows, miles);

  // A rep in Bozeman gets 71 advisors inside 25 miles and the same 71 inside
  // 50 -- the neighbouring cells are empty. They should not have to work out
  // that they are in a sparse area; the app already knows.
  if (near.length < THIN && radiusIdx < RADII.length - 1) {
    radiusIdx++;
    return searchRadius(true);
  }

  rememberWhere();
  const states = [...new Set(near.map((r) => r[COL.state]))].filter(Boolean).sort();
  render(near, `<b>${near.length.toLocaleString()}</b> within ${miles} miles`
    + (states.length > 1 ? ` across ${states.join(", ")}` : "")
    + (auto ? " &middot; widened automatically" : ""));

  // Locating while a search is on screen must REFINE it, not replace it. A rep
  // who typed a firm, was told the area was not loaded, and tapped the button
  // to load it, has just watched their search vanish into a list of everyone
  // nearby -- which looks exactly like the feature not working.
  const q = $("q").value.trim();
  if (q.length >= 2) await search(q);
}

/* ---------- where "here" is ------------------------------------------------
 * The radius search always ran from the GPS, which answers "who is near me"
 * and cannot answer "who is near where I am going on Thursday" -- the question
 * a rep asks while planning a trip, which is most of what this view is for
 * between appointments.
 *
 * Same search, different centre. The only new machinery is a way to name a
 * place, and that comes from geo_index.json, which the desktop already uses
 * for its location type-ahead. No external geocoder, no API key in the page:
 * suggestions are drawn entirely from our own geocoded data, so a place we
 * cannot offer is a place we have no advisors in anyway.
 */
let WHERE_LABEL = "";              // "Charlotte, NC" — or "" for the GPS
let GEO = null;                    // {zips, cities}, loaded on first use

/* The radius a fresh search starts at.
 *
 * ONE FUNCTION, because there are three callers -- "Near me", picking a place,
 * and the saved starting point at boot -- and every one of them used to write
 * `radiusIdx = 0` for itself. The rep's setting was then applied at boot and
 * immediately overwritten by the place lookup that followed it, so the
 * preference silently did nothing on exactly the path it was set for.
 *
 * Still only a STARTING point: searchRadius widens automatically when an area
 * turns out to be thin, which is the behaviour that matters in Montana.
 */
function startRadiusIdx(){
  const i = Number(Dial.setting("fieldRadius", "0"));
  return i >= 0 && i < RADII.length ? i : 0;
}

function renderWhere(){
  $("whereNow").textContent = WHERE_LABEL || "Near me";
}

// 305 KB gzipped, so NOT on the critical path -- fetched the first time the
// rep opens the picker, which is the first moment it can possibly be wanted.
async function loadGeo(){
  if (GEO) return GEO;
  GEO = await (await fetch(dataUrl("geo_index.json"))).json();
  return GEO;
}

// City, ZIP or "City, ST". Ranked by how many advisors are there, because a
// rep typing "SPRINGFIELD" means the one with 300 advisors far more often than
// the one with two.
function placeMatches(term){
  const q = String(term || "").trim().toUpperCase();
  if (q.length < 2 || !GEO) return [];
  const out = [];
  if (/^\d{3,5}$/.test(q)) {
    for (const z in GEO.zips) {
      if (!z.startsWith(q)) continue;
      const [st, lat, lon, n] = GEO.zips[z];
      out.push({ label: `ZIP ${z}, ${st}`, lat, lon, n });
      if (out.length > 40) break;
    }
  }
  // "CHARLOTTE, NC" — the state half narrows a name that repeats.
  const [namePart, statePart] = q.split(",").map((s) => s.trim());
  for (const c in GEO.cities) {
    if (!c.startsWith(namePart)) continue;
    for (const [st, lat, lon, n] of GEO.cities[c]) {
      if (statePart && st !== statePart) continue;
      out.push({ label: `${titleCase(c)}, ${st}`, lat, lon, n });
    }
    if (out.length > 200) break;
  }
  out.sort((a, b) => b.n - a.n);
  return out.slice(0, 25);
}

const titleCase = (s) => String(s).toLowerCase()
  .replace(/\b[a-z]/g, (c) => c.toUpperCase());

/* THE INPUT IS BUILT ONCE, AND NEVER REBUILT WHILE IT IS BEING TYPED IN.
 *
 * This used to replace the whole sheet's innerHTML on every keystroke -- the
 * heading, the search box and the results together -- and then put focus and
 * the caret back afterwards. It worked, in the sense that the letters arrived.
 * But destroying the focused input drops the sheet's scroll to zero, and the
 * focus() that follows scrolls it back: on every single keypress the screen
 * jumped to the top and returned. Restoring the caret hid the data loss and
 * left the movement, which is the part a rep actually sees.
 *
 * So the chrome is painted once and only the RESULTS are re-rendered. Nothing
 * the rep is touching is destroyed, so there is no focus to restore, no caret
 * to put back, and no scroll to lose.
 */
function placesResultsHtml(rows){
  return `${!GEO ? `<p class="lists-none">Loading places…</p>`
    : placeTerm.trim().length < 2
      ? `<p class="lists-none">Type a city or ZIP.</p>`
      : rows.length
        ? `<ul class="places-ul">${rows.map((r, i) => `
            <li><button data-place="${i}">
              <span class="place-name">${esc(r.label)}</span>
              <span class="place-n">${r.n.toLocaleString()} advisor${r.n === 1 ? "" : "s"}</span>
            </button></li>`).join("")}</ul>`
        : `<p class="lists-none">No place on file matches that. We can only
           offer places we hold advisors in.</p>`}
    ${HERE && WHERE_LABEL ? `<button id="placeDefault" class="place-default">
       Make ${esc(WHERE_LABEL)} my default starting point</button>` : ""}`;
}

function renderPlaces(term){
  const el = $("places");
  el.hidden = !placesOpen;
  if (!placesOpen) return;
  const rows = placeMatches(term === undefined ? placeTerm : term);
  // Painted only when it is not already there -- which is the first render of
  // each opening, and the recovery path after a load failure replaced it.
  if (!$("placeQ") || !$("placesResults")) {
    $("placesInner").innerHTML = `
      <button id="placesClose" aria-label="Close">&times;</button>
      <h2>Work from somewhere else</h2>
      <input id="placeQ" type="search" inputmode="search" autocomplete="off"
        placeholder="City or ZIP — e.g. Charlotte, NC"
        aria-label="City or ZIP" value="${esc(placeTerm)}">
      <div id="placesResults"></div>`;
  }
  $("placesResults").innerHTML = placesResultsHtml(rows);
  $("placesInner")._rows = rows;
}

async function goToPlace(p){
  HERE = { lat: p.lat, lon: p.lon };
  WHERE_LABEL = p.label;
  radiusIdx = startRadiusIdx();
  placesOpen = false;
  renderPlaces();
  await loadIndex();
  if (!neighbourhood(HERE.lat, HERE.lon, RADII[RADII.length - 1]).length) {
    renderWhere();
    render([], `No advisors on file near ${p.label}.`);
    return;
  }
  await searchRadius(false);
  renderWhere();
}

function nearMe(){
  if (!navigator.geolocation) {
    setFinderStatus("This device will not share a location. Search by name instead.");
    return;
  }
  setFinderStatus("Finding you…");
  navigator.geolocation.getCurrentPosition(async (p) => {
    HERE = { lat: p.coords.latitude, lon: p.coords.longitude };
    WHERE_LABEL = "";
    renderWhere();
    radiusIdx = startRadiusIdx();
    await loadIndex();
    if (!neighbourhood(HERE.lat, HERE.lon, RADII[RADII.length - 1]).length) {
      render([], "No advisors on file anywhere near here.");
      return;
    }
    await searchRadius(false);
    renderWhere();
  }, (err) => {
    setFinderStatus(err.code === 1
      ? "Location permission denied. Search by name instead."
      : "Could not get a location. Search by name instead.");
  }, { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 });
}

/* The field index only holds advisors we have contact detail for. When a search
   finds nobody, the honest next step is usually the full map -- it carries every
   registered advisor, so a firm name and a website is often there even when a
   phone number is not. Rather than making the rep retype the name on the other
   page, hand the term over in the URL. */
function setDeskLink(term){
  const link = $("deskLink");
  const q = (term || "").trim();
  const label = q ? "Search for " + q + " in the full map" : "Open the full map";
  link.title = label;
  link.setAttribute("aria-label",label);
  link.href = q ? `index.html#q=${encodeURIComponent(q)}` : "index.html";
}

// Preserve the Field search across a trip to Map without putting names in URLs.
$("deskLink").addEventListener("click",()=>{
  try {sessionStorage.setItem("field-map-search",$("q").value.trim());} catch {}
});
async function search(term){
  const q = term.trim().toLowerCase();
  ActAddresses.searchInto($("fieldActSearchResults"), q, undefined, (contact,button) => {
    if (!contact?.contactKey) return;
    openRoster(button,memberSnapshotRow({},contact),null,true);
    return true;
  });
  const seq = ++searchSeq;
  setDeskLink("");
  // The session gets out of the way while searching and comes back when the
  // box is cleared. Not paused -- looking someone up mid-session is normal,
  // and making it cost a re-Start would stop reps doing it.
  const wasCollapsed = sessCollapsed;
  sessCollapsed = q.length >= 2;
  if (sessCollapsed !== wasCollapsed) renderDial();
  if (q.length < 2) {
    $("useLoc").hidden = true;
    if (ROWS.length) render(ROWS);
    return;
  }
  const terms = q.split(/\s+/).filter(Boolean);
  const all = (hay) => terms.every((t) => hay.includes(t));

  // Loaded tiles are the only place FIRM is searchable, and that is a property
  // of the index rather than an oversight: the national shards are keyed on
  // name prefixes, so putting firms in them would file every UBS advisor in the
  // country under "ub" -- one 20,000-record shard, which is the exact shape the
  // prefix design exists to avoid. Firm search is therefore geographic, and
  // answers the question a rep in a car park actually has: who from this firm
  // is near me.
  //
  // Matched against name, firm, city and state together rather than name-OR-
  // firm, so "ubs seal beach" and "raymond james atlanta" work. Each term has
  // to appear somewhere; which field it landed in does not matter.
  const firmOnly = (r) => all(String(r[COL.firm] || "").toLowerCase())
                          && !all(String(r[COL.name] || "").toLowerCase());
  const local = [...TILE_CACHE.values()].flat().filter((r) => all(
    `${r[COL.name]} ${r[COL.firm]} ${r[COL.city]} ${r[COL.state]}`.toLowerCase()));
  const localIds = new Set(local.map((r) => r[COL.crd]));
  const firmHits = local.filter(firmOnly).length;

  await loadNameIndex();
  let directoryFailed=false;
  const extra=directorySearch(q).catch(()=>{directoryFailed=true;return [];});
  const key = shardFor(terms[0]) || terms.map(shardFor).find(Boolean);
  let national = [];
  let note = "";
  if (!key && NAMES.split.has(terms[0].slice(0, 2)) && terms[0].length < 3) {
    note = " &middot; keep typing for a national search";
  } else if (key) {
    const rows = await loadShard(key);
    if (seq !== searchSeq) return;          // a later keystroke already won
    // Matches the displayed name OR one of the alternate tokens the builder
    // could not derive from it -- which is how "bill" reaches William Kaiser.
    national = rows.filter((r) => {
      if (localIds.has(r[NAMES.C.crd])) return false;
      const hay = String(r[NAMES.C.name]).toLowerCase();
      const alt = String(r[NAMES.C.alt] || "").split(" ").filter(Boolean);
      return terms.every((t) =>
        hay.includes(t) || alt.some((a) => a.startsWith(t)));
    });
  }

  if (HERE) local.sort((a, b) =>
    milesBetween(HERE.lat, HERE.lon, a) - milesBetween(HERE.lat, HERE.lon, b));

  // The name index gives us a hit immediately. Visible hits pull the rest of
  // the row from their own tile, including the same routes used by Near me.
  const padded = national.map((r) => {
    const row = new Array(INDEX.columns.length).fill("");
    row[COL.crd]   = r[NAMES.C.crd];
    row[COL.name]  = r[NAMES.C.name];
    row[COL.city]  = r[NAMES.C.city];
    row[COL.state] = r[NAMES.C.state];
    row[COL.assets] = 0;
    row[COL.ranked] = 0;
    row.remoteCell = r[NAMES.C.cell];
    return row;
  });

  const directory=await extra;
  if (seq!==searchSeq) return;
  const byId=new Map(directory.map(r=>[String(r[COL.crd]),r]));
  const known=new Set([...localIds,...padded.map(r=>String(r[COL.crd]))]);
  for(const r of padded) r[COL.firm]=byId.get(String(r[COL.crd]))?.[COL.firm]||"";
  const additional=directory.filter(r=>!known.has(r[COL.crd]));
  // A CRD, filed name or nickname may not match the smaller Field name index.
  // Resolve those specific hits by their displayed name before showing a directory-only row.
  if(additional.length && additional.length<=8){
    await Promise.all(additional.map(async (r,i)=>{
      const full=rowByCrd(r[COL.crd]) || await contactTileFor(r[COL.crd],r[COL.name]).catch(()=>null);
      if(full) additional[i]=full;
      else if(additional.length<=4) await loadLegacyContact(r).catch(()=>{});
    }));
    if (seq!==searchSeq) return;
  }
  const hits = local.concat(padded,additional);
  const needsRanks=additional.filter(r=>r.directoryOnly);
  if (needsRanks.length){
    const ranks=directoryRanks(needsRanks);
    if (CHIPS.ranked) await ranks.catch(()=>{note+=" · Rankings unavailable";});
    else ranks.then(()=>{
      if (seq===searchSeq && ROWS===hits) {
        if (CHIPS.ranked) render(hits);
        else {
          const list=$("list");
          for(const [i,row] of (list._shown || []).entries()){
            if(!row.directoryOnly || !isRanked(row)) continue;
            const badges=list.children[i]?.querySelector(".contact-badges");
            if(badges) badges.innerHTML=advisorBadges(row);
          }
        }
      }
    }).catch(()=>{});
    if (seq!==searchSeq) return;
  }
  if (directoryFailed) note+=" · Full directory unavailable. Showing available contacts.";
  if (!hits.length) setDeskLink(term);

  // Without a location there are no tiles, so firm matching has nothing to look
  // at and the box silently behaves as if it only took names. Say so, and offer
  // the one action that fixes it.
  const noArea = !TILE_CACHE.size;
  $("useLoc").hidden = !noArea;

  render(hits, `<b>${hits.length.toLocaleString()}</b> matching “${esc(term.trim())}”`
    // "nearby" would be a lie on a national miss -- with no local and no index
    // hit, nothing was scoped to a location in the first place.
    + (local.length && hits.length>local.length
        ? ` &middot; ${local.length.toLocaleString()} in loaded areas, ${(hits.length-local.length).toLocaleString()} more nationwide`
        : hits.length>local.length ? " nationally" : "")
    + (firmHits ? ` &middot; ${firmHits.toLocaleString()} by firm` : "")
    + (noArea ? " &middot; searching names only — firm search needs your area"
              : "")
    + (hits.length || directoryFailed || note ? "" : " &middot; No matching advisors.")
    + note);
}

/* ---------- wiring -------------------------------------------------------- */
document.addEventListener("click", (e) => {
  const chip = e.target.closest("[data-chip]");
  if (chip) {
    const k = chip.dataset.chip;
    if (chip.disabled) return;
    CHIPS[k] = !CHIPS[k];
    chip.setAttribute("aria-pressed", String(CHIPS[k]));
    chip.classList.toggle("on", CHIPS[k]);
    limit = PAGE;
    render(ROWS);
    return;
  }

  const open = e.target.closest(".advisor-rows [data-open], .advisor-rows [data-expand-advisor]");
  if (open) {
    const row = open.closest(".advisor-rows")._shown[Number(open.dataset.open ?? open.dataset.expandAdvisor)];
    if (row) setAdvisorExpanded(open.closest("li"), row, open.getAttribute("aria-expanded") !== "true");
    return;
  }

  const mate = e.target.closest("[data-mate]");
  if (mate) {
    const r = [...TILE_CACHE.values()].flat()
      .find((o) => o[COL.crd] === mate.dataset.mate);
    if (r) openSheet(r);
    return;
  }

  /* Setting a flag from the phone.
   *
   * Repainted IN PLACE rather than by reopening the sheet: openSheet() sets
   * scrollTop = 0, so a rep who scrolled down to the history and then tapped
   * the shield would be thrown back to the top of the card. Same class of
   * jump as the place search had, and the reason to avoid a full rebuild here
   * is the same -- do not destroy what the rep is looking at.
   *
   * Dial.setFlag is optimistic and rolls itself back, so the mark moves on tap
   * and reverts if the write fails. The button is disabled meanwhile: it is a
   * round trip to a Function App that may be cold, and a second tap would
   * enqueue the opposite write.
   */
  const flag = e.target.closest("[data-flag]");
  if (flag) {
    const crd = flag.dataset.advisor, kind = flag.dataset.flag;
    const on = flag.getAttribute("aria-pressed") !== "true";
    const row = rowByCrd(String(crd));
    const marks = flag.closest(".contact-flags");
    flag.disabled = true;
    Dial.setFlag(crd, kind, on, (row && row[COL.name]) || "", "")
      .then(() => dropFromStandingList(crd, kind, Dial.flaggedByMe(crd, kind)))
      .then((dropped) => {
        if (dropped) renderDial();
        // Both marks, because they render as a pair and the other one has to
        // keep showing what it showed.
        if (marks) marks.outerHTML = flagMarksField(crd);
        else {
          flag.setAttribute("aria-pressed",String(Dial.flaggedByMe(crd,kind)));
          flag.disabled = false;
        }
        // The two standing lists are built from these flags; if the sheet
        // above them is open it is now out of date.
        if (listsOpen) renderLists();
      })
      .catch((err) => {
        flag.disabled = false;
        dialErr = err.message || "That could not be saved.";
        renderDial();
      });
    return;
  }

  if (e.target.closest("#sheetClose")) {
    $("sheet").hidden = true;
    return;
  }

  const call = e.target.closest("[data-call]");
  if (call) {
    const crd = String(call.dataset.call);
    if (Dial.isDnc(crd)) { e.preventDefault(); return; }
    const phone = call.getAttribute("href")?.replace(/^tel:/, "");
    call.closest(".field-call-menu")?.removeAttribute("open");
    if (call.closest("#sheetInner")) {
      ContactActivityView.dial($("sheetInner"), phone);
      return;
    }

    // THE LIST ROW'S DIAL BUTTON, which had nowhere to log at all.
    //
    // Open the contact from list-row dial actions too, so the same Activity
    // prompt is ready when the rep returns from the phone app.
    //
    // Resolved through the LIST INDEX rather than rowByCrd, which only searches
    // loaded tiles: a row found by name search comes from the name shards and
    // has no tile behind it, so the one path most likely to be used from a
    // standing start is exactly the one that would have silently found nothing.
    const li = call.closest("li");
    const slot = li && li.querySelector("[data-open]");
    const shown = li?.parentElement?._shown || [];
    const r = (slot && shown[Number(slot.dataset.open)]) || rowByCrd(crd);
    if (r && slot) {
      if (slot.getAttribute("aria-expanded") !== "true") setAdvisorExpanded(li, r, true);
      ContactActivityView.dial(li, phone);
    }
    return;
  }

  const mail = e.target.closest("[data-mail]");
  if (mail) {
    if (!ActAddresses.isContactKey(mail.dataset.mail)) logTouch(mail.dataset.mail, "email", rowByCrd(mail.dataset.mail));
    return;
  }

  /* ---- dialer ---- */
  const qAdd = e.target.closest("[data-queue]");
  if (qAdd) {
    const r = rowByCrd(qAdd.dataset.queue);
    if (!r) return;
    if (Dial.inQueue(r[COL.crd])) {
      Dial.remove(r[COL.crd]).then(() => openSheet(r));
    } else {
      snapshotForQueue(r).then((snap) => Dial.add(snap)).then((res) => {
        if (res.blocked) alert("That advisor is on the firm-wide do-not-call list.");
        if (res.message) alert(res.message);
        openSheet(r);
      }).catch(error=>alert(error.message));
    }
    return;
  }
  if (e.target.closest("#qMinimize")) {
    Dial.cancelAuto();
    sessCollapsed = true;
    renderDial();
    return;
  }
  if (e.target.closest("#sessExpand")) {
    sessCollapsed = false;
    $("q").value = "";
    render(ROWS);
    renderDial();
    return;
  }
  if (e.target.closest("#qBack")) {
    // Does not un-log. It returns to the person so the outcome can be
    // corrected, which appends rather than rewrites.
    Dial.cancelAuto();
    Dial.back().then(renderDial);
    return;
  }
  if (e.target.closest("#qStart")) {
    reviewFieldQueue(Dial.state.items.filter(i=>!Dial.state.done.has(String(i.crd))),Dial.state.listName||"List").then(ok=>{
      if(ok){Dial.start();renderDial();}
    }).catch(reportFieldListError);
    return;
  }
  if (e.target.closest("#qPause")) { Dial.cancelAuto(); Dial.pause(); renderDial(); return; }
  if (e.target.closest("#autoCancel")) { Dial.cancelAuto(); return; }
  if (e.target.closest("#qCycle")) {
    // The list is untouched; only the clock moves. Everyone becomes pending
    // again without deleting the history that says they were called last month.
    reviewFieldQueue(Dial.state.items,Dial.state.listName||"List").then(async ok=>{
      if(ok){await Dial.startCycle();Dial.start();renderDial();}
    }).catch(reportFieldListError);
    return;
  }
  if (e.target.closest("#fieldListActions")) {
    activeListActionsOpen = !activeListActionsOpen;
    if (!activeListActionsOpen) listMenuOpen = false;
    renderDial();
    return;
  }
  // A real menu, not a prompt asking the rep to TYPE the word "rename".
  if (e.target.closest("#qMenu")) { listMenuOpen = !listMenuOpen; renderDial(); return; }
  if (e.target.closest("#lmAll")) {
    listMenuOpen = false;
    fieldList = null;
    fieldListsError = "";
    renderDial();
    openLists();
    return;
  }
  const historyAdvisor = e.target.closest("[data-history-advisor]");
  if (historyAdvisor) { openHistoryAdvisor(historyAdvisor); return; }
  const fieldTab = e.target.closest("[data-field-tab]");
  if (fieldTab) {
    e.preventDefault();
    const section = fieldTab.dataset.fieldTab;
    if (section === "lists") {
      ++fieldListRequest;
      fieldList=null;
      fieldListsError="";
      return openLists();
    }
    if (section === fieldSection) return;
    if (section === "history") openFieldHistory();
    else selectFieldSection("advisors");
    return;
  }
  const listType = e.target.closest("[data-field-list-type]");
  if (listType) {
    fieldListType = listType.dataset.fieldListType;
    renderFieldDirectoryRows();
    return;
  }
  if (e.target.closest("#fieldHistoryDates, [data-field-show-dates]")) {
    const picker = $("fieldHistoryDatePicker");
    for (const button of picker.querySelectorAll("[data-field-history-days]"))
      button.setAttribute("aria-pressed", String(Number(button.dataset.fieldHistoryDays) === fieldHistoryDays));
    picker.showModal();
    return;
  }
  const retryAct = e.target.closest("[data-act-history-retry]");
  if (retryAct) {
    retryAct.disabled = true;
    fetch("/api/log", { method:"POST", headers:{ "Content-Type":"application/json" },
      body:JSON.stringify({ op:"retry_act_activity", reviewId:retryAct.dataset.actHistoryRetry }) })
      .then(response => {
        if (!response.ok) throw new Error("ACT! sync could not be queued. Try again.");
        loadFieldActivity();
      }).catch(error => { retryAct.disabled = false; alert(error.message); });
    return;
  }
  const days = e.target.closest("[data-field-history-days]");
  if (days) {
    fieldHistoryDays = Number(days.dataset.fieldHistoryDays);
    rememberView("days",fieldHistoryDays);
    $("fieldHistoryDatePicker").close();
    drawFieldHistory();
    loadFieldActivity();
    return;
  }
  if (e.target.closest("#fieldHistoryDiscarded")) {
    fieldHistoryShowDiscarded = !fieldHistoryShowDiscarded;
    $("fieldHistoryDiscarded").textContent = fieldHistoryShowDiscarded ? "Hide discarded" : "Show discarded";
    $("fieldHistoryDiscarded").setAttribute("aria-expanded",String(fieldHistoryShowDiscarded));
    drawFieldHistory();
    return;
  }
  const historyFilter = e.target.closest("[data-history-filter]");
  if (historyFilter) {
    fieldHistoryFilter = historyFilter.dataset.historyFilter;
    drawFieldHistory();
    return;
  }
  if (e.target.closest("#fieldHistoryRetry")) {
    loadFieldActivity();
    return;
  }
  if (e.target.closest("#lmEdit")) {
    listMenuOpen = false;
    renderDial();
    openLists();
    selectFieldList(Dial.state.listId).catch(reportFieldListError);
    return;
  }
  if (e.target.closest("[data-audiences-retry]")) {
    audiencesLoaded = false;
    loadAudienceSummaries(true).catch(() => {});
    return;
  }
  const memberTab = e.target.closest("[data-member-filter]");
  if (memberTab) { filterMembers(memberTab.dataset.memberFilter); return; }
  const ledit = e.target.closest("[data-ledit]");
  if (ledit && fieldList) {
    const action = ledit.dataset.ledit, crd = ledit.dataset.crd;
    if (action === "drop") closePersonActionsField();
    if (action === "back") {
      fieldList = null;
      fieldListsError = "";
      renderLists();
      $("lists").scrollTop=directoryOffset;
      $("fieldListsSearch")?.focus({preventScroll:true});
    }
    else if (action === "add") openFieldAddPeople(fieldList, ledit);
    else if (action === "drop" && confirm("Remove this contact from the list?")) {
      const list = fieldList;
      fieldListScroll = $("lists").scrollTop;
      Dial.removeFromList(list.id, crd).then(saved => {
        if (fieldList !== list) return;
        fieldList = saved; renderListEdit(); renderDial();
      }).catch(reportFieldListError);
    }
    return;
  }

  /* ---- where "here" is ---- */
  if (e.target.closest("#placeBtn")) {
    $("fieldLocation").open = false;
    placesOpen = true;
    renderPlaces();
    // Fetched on open, not at load: 305 KB gzipped is not something to spend
    // on a rep who only ever taps "Near me".
    loadGeo().then(() => renderPlaces()).catch(() => {
      $("placesInner").innerHTML =
        `<button id="placesClose" aria-label="Close">&times;</button>
         <h2>Work from somewhere else</h2>
         <p class="lists-none">The place list could not be loaded.</p>`;
    });
    setTimeout(() => { const b = $("placeQ"); if (b) b.focus(); }, 50);
    return;
  }
  if (e.target.closest("#placesClose")) { placesOpen = false; renderPlaces(); return; }
  const pick = e.target.closest("[data-place]");
  if (pick) {
    const rows = $("placesInner")._rows || [];
    const p = rows[Number(pick.dataset.place)];
    if (p) goToPlace(p);
    return;
  }
  if (e.target.closest("#placeDefault")) {
    saveSetting({ homeLabel: WHERE_LABEL, homeLat: String(HERE.lat),
                  homeLon: String(HERE.lon) });
    placesOpen = false;
    renderPlaces();
    setFinderStatus(`${WHERE_LABEL} is now your default starting point.`);
    return;
  }

  /* ---- needs attention ---- */
  const workTrigger = e.target.closest("#workBtn, [data-field-work-open]");
  if (workTrigger) {
    workReturnFocus = workTrigger;
    workOpen = true;
    renderWork();
    requestAnimationFrame(() => $("workTitle")?.focus());
    // Re-read on every open. A queue on a phone is looked at between meetings,
    // and a cached one from an hour ago is exactly the wrong answer.
    loadWork();
    return;
  }
  if (e.target.closest("#workClose")) { closeWork(); return; }
  const workAct = e.target.closest("[data-work-action]");
  if (workAct) {
    const crd = workAct.dataset.crd;
    const action = workAct.dataset.workAction;
    if (action === "reconnect_mailbox") {
      closeWork();
      if (window.EmailComposer) EmailComposer.openMailboxConnection();
      return;
    }
    if (action === "review_follow_up" || action === "open_batch") {
      const batchId = workAct.dataset.batch;
      closeWork();
      if (!window.EmailComposer) return;
      if (action === "review_follow_up") EmailComposer.openFollowUp(batchId);
      else EmailComposer.openBatch(batchId);
      return;
    }
    if (action === "follow_up") {
      // The action the queue is asking for on an explicitly scheduled advisor
      // follow-up.
      // The bottom sheet and composer are both modal surfaces. Close the sheet
      // before opening the composer, then refresh the deferred badge/state only
      // after the server confirms the follow-up.
      closeWork();
      showFollowUp(crd, workAct.dataset.name, () => loadWork());
      return;
    }
    if (action === "open") {
      const opener = workReturnFocus || $("workBtn");
      workAct.disabled = true;
      resolveFieldRow({crd,name:workAct.dataset.name}).then(row => {
        if (!workOpen || !workAct.isConnected) return;
        if (!row) throw Error("Contact unavailable");
        closeWork();
        openRoster(opener,row,null,true);
      }).catch(() => alert("Current contact details are unavailable.")).finally(() => {workAct.disabled = false;});
      return;
    }
    const payload = action === "retry_act_activity" ? { op:action, reviewId:workAct.dataset.review }
      : action === "review_phone" ? { op:"resolve_phone_review", reviewId:workAct.dataset.review }
      : action === "snooze" ? { op: "queue_snooze", crd, days: Number(workAct.dataset.days || 30) }
      : action === "dismiss_bounce"
        ? { op: "queue_dismiss_bounce", crd }
        : action === "mark_reviewed" || action === "done"
          ? { op: "reply_state", crd,
              state: action === "mark_reviewed" ? "reviewed" : "done" }
          : null;
    if (!payload) return;
    const rowButtons = workAct.closest(".work-row").querySelectorAll("button");
    rowButtons.forEach(button => { button.disabled = true; });
    fetch(["review_phone", "retry_act_activity"].includes(action) ? "/api/log" : "/api/email", { method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload) })
      // Checked, because it was not: a failed write used to reload the list as
      // though it had worked, and the row came back looking untouched.
      .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); })
      // Reloaded rather than removing the row: the advisor may still be in the
      // queue for a DIFFERENT reason, and hiding them would say "done" when
      // they are not.
      .then(() => loadWork(crd))
      .catch(() => {
        rowButtons.forEach(button => { button.disabled = false; });
        const note = document.querySelector("#workInner .hist-notice")
          || $("workInner").insertAdjacentElement("afterbegin",
               Object.assign(document.createElement("p"), { className: "hist-notice" }));
        note.textContent = "That did not save. Try again.";
      });
    return;
  }

  /* ---- preferences ---- */
  if (e.target.closest("#settingsBtn")) {
    settingsOpen = true;
    renderSettings();
    Dial.loadSettings().then(() => {
      if (settingsOpen && !$("settingsInner").querySelector("[data-settings-back]")?.hidden) return;
      if (settingsOpen) renderSettings();
    });
    return;
  }
  const section = e.target.closest("[data-settings-to]");
  if (section) {
    showSettingsPage(section.dataset.settingsTo).focus();
    return;
  }
  if (e.target.closest("[data-settings-back]")) {
    const id = $("settingsInner").querySelector("[data-settings-page]:not([hidden])").dataset.settingsPage;
    showSettingsPage("");
    $("settingsInner").querySelector(`[data-settings-to="${id}"]`).focus();
    return;
  }
  if (e.target.closest("#settingsClose")) {
    settingsOpen = false; renderSettings(); return;
  }
  // Confirmed, because this signs out of Microsoft on the device, not just this
  // app -- a mis-tap costs a sign-in everywhere, and that is worth one question.
  if (e.target.closest("#setTemplates") || e.target.closest("#setDocs")
      || e.target.closest("#setHealth") || e.target.closest("#setCaps")) {
    const which = e.target.closest("#setTemplates") ? "templates"
      : e.target.closest("#setHealth") ? "health"
      : e.target.closest("#setCaps") ? "caps" : "docs";
    settingsOpen = false; renderSettings();
    EmailComposer.openAdmin(which);
    return;
  }
  if (e.target.closest("#setSignOut")) {
    if (confirm("Log out of the advisor map and of Microsoft on this device?")) Dial.signOut();
    return;
  }
  if (e.target.closest("#setHomeClear")) {
    saveSetting({ homeLabel: "", homeLat: "", homeLon: "" })
      .then(() => renderSettings());
    return;
  }

  const lb = e.target.closest("[data-lists]");
  if (lb) {
    if (!lb.disabled) handleFieldListAction(lb);
    return;
  }
  if (e.target.closest("#lmRename")) {
    const cur = Dial.state.listName;
    const name = prompt("Name for this list", cur);
    listMenuOpen = false;
    if (name && name.trim() && name.trim() !== cur) Dial.renameList(name.trim()).then(renderDial);
    else renderDial();
    return;
  }
  if (e.target.closest("#lmEmpty")) {
    const S = Dial.state;
    listMenuOpen = false;
    if (confirm(`Remove all ${S.items.length} people from "${S.listName}"?\n\n`
                + `The list stays; your call history is kept.`)) Dial.clear().then(renderDial);
    else renderDial();
    return;
  }
  if (e.target.closest("#lmDrop")) {
    const S = Dial.state;
    listMenuOpen = false;
    if (confirm(`Delete the list "${S.listName}"?\n\nYour call history is kept.`))
      Dial.deleteList(S.listId).then(renderDial);
    else renderDial();
    return;
  }

  const sCall = e.target.closest("[data-sess-call]");
  if (sCall) {
    if (Dial.state.pending) Dial.cancelAuto();
    logTouch(sCall.dataset.sessCall, "call", null);
    return;
  }
  const sMail = e.target.closest("[data-sess-mail]");
  if (sMail) {
    // The shared email composer intercepts this in the capture phase. This is
    // retained only for an older cached client: opening a composer is intent,
    // never evidence that an email was submitted or accepted.
    logTouch(sMail.dataset.sessMail, "email");
    return;
  }

  const sOut = e.target.closest("[data-sess-outcome]");
  if (sOut) {
    if (sOut.dataset.sessOutcome === "connected") openQueueConnected();
    else recordOutcome(sOut.dataset.sessOutcome);
    return;
  }

  // Ad-hoc outcome from the detail sheet, outside any session.
});

/* ---------- swipe to queue ------------------------------------------------
 * RIGHT, not left. Left-swipe on a list row means "delete" everywhere else on
 * this phone, and borrowing it to mean "add" fights muscle memory built by
 * every other app the rep uses.
 *
 * The ＋ button stays. Swiping is undiscoverable on its own, so it is an
 * accelerator for people who find it, never the only way through.
 */
const SWIPE_OPEN = 64;         // px of travel that counts as a swipe
const SWIPE_SLOP = 12;         // px of vertical drift that means "scrolling"
let sw = null;

function rowOf(t){ return t.closest ? t.closest(".advisor-rows > li") : null; }

document.addEventListener("touchstart", (e) => {
  if (e.touches.length !== 1 || e.target.closest(".field-advisor-detail")) return;
  const li = rowOf(e.target);
  if (!li || li.closest("#fieldMemberRows")) return;
  sw = { li, x0: e.touches[0].clientX, y0: e.touches[0].clientY, dx: 0, locked: null };
}, { passive: true });

document.addEventListener("touchmove", (e) => {
  if (!sw) return;
  const dx = e.touches[0].clientX - sw.x0;
  const dy = e.touches[0].clientY - sw.y0;
  // Decide once whether this gesture is a scroll or a swipe, and never revisit
  // it -- a row that starts following a vertical scroll is worse than one that
  // ignores an ambiguous drag.
  if (sw.locked === null) {
    if (Math.abs(dy) > SWIPE_SLOP && Math.abs(dy) > Math.abs(dx)) { sw.locked = "scroll"; return; }
    if (Math.abs(dx) > SWIPE_SLOP) sw.locked = "swipe";
    else return;
  }
  if (sw.locked !== "swipe") return;
  sw.dx = Math.max(0, Math.min(dx, SWIPE_OPEN + 20));   // right only, with a stop
  sw.li.style.transform = `translateX(${sw.dx}px)`;
  sw.li.classList.toggle("swiping", sw.dx > 8);
  sw.li.dataset.swipeArmed = sw.dx >= SWIPE_OPEN ? "1" : "";
}, { passive: true });

document.addEventListener("touchend", async () => {
  if (!sw) return;
  const { li, dx } = sw;
  const armed = dx >= SWIPE_OPEN;
  sw = null;
  li.style.transform = "";
  li.classList.remove("swiping");
  delete li.dataset.swipeArmed;
  if (!armed) return;

  const rows = li.parentElement?._shown || [];
  const slot = +li.querySelector("[data-open]").dataset.open;
  const r = rows[slot];
  if (!r) return;
  const crd = r[COL.crd];
  if (Dial.isDnc(crd)) { flashRow(li, "Do not call"); return; }

  if (Dial.inQueue(crd)) { flashRow(li, "Already in list"); return; }
  if (standingKindOf(Dial.state.listId)) { flashRow(li, "Use the contact label"); return; }
  const listId = Dial.state.listId;
  const item = await snapshotForQueue(r);
  if (Dial.state.listId !== listId) return;
  const res = await Dial.add(item).catch(error=>({message:error.message}));
  refreshFinderMembership();
  const message=res.message || (res.cancelled ? "List full. No changes." : res.added ? "Added to list"
    : res.dupe ? "Already in list" : res.blocked ? "Do not call" : "Contact needs review");
  flashRow(li, message, res.added ? async () => {
    await Dial.removeFromList(res.continuation ? res.id : listId, crd);
    refreshFinderMembership();
  } : null);
});

function flashRow(li, msg, undo){
  if (!li.isConnected) return;
  li.querySelector(".swipe-flash")?.remove();
  const tag = document.createElement("span");
  tag.className = "swipe-flash";
  const status = document.createElement("span");
  status.setAttribute("role","status");
  status.textContent = msg;
  tag.append(status);
  if (undo) {
    tag.classList.add("swipe-flash-undo");
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Undo";
    button.onclick = async () => {
      button.disabled = true;
      try { await undo(); tag.remove(); }
      catch (error) { status.textContent = error.message; button.disabled = false; }
    };
    tag.append(button);
  }
  li.appendChild(tag);
  setTimeout(() => tag.remove(), undo ? 6000 : 1100);
}

const locationMenu = $("fieldLocation");
const finderControls = $("fieldFinderControls");
let finderScrollReference = Math.max(0, window.scrollY);

finderControls.addEventListener("focusin", () => finderControls.classList.remove("field-finder-hidden"));
window.addEventListener("scroll", () => {
  const y = Math.max(0, window.scrollY);
  const active = document.activeElement;
  if (y < 4 || locationMenu.open ||
      (finderControls.contains(active) && active.matches("input, select, :focus-visible"))) {
    finderControls.classList.remove("field-finder-hidden");
  } else if (Math.abs(y - finderScrollReference) >= 14) {
    finderControls.classList.toggle("field-finder-hidden", y > finderScrollReference);
  } else return;
  finderScrollReference = y;
}, { passive:true });

$("nearBtn").addEventListener("click", () => {
  locationMenu.open = false;
  nearMe();
});
document.addEventListener("click", event => {
  if (locationMenu.open && !locationMenu.contains(event.target)) locationMenu.open = false;
});
locationMenu.addEventListener("keydown", event => {
  if (event.key !== "Escape" || !locationMenu.open) return;
  locationMenu.open = false;
  locationMenu.querySelector("summary").focus();
});
$("fieldSort").addEventListener("change", () => { rememberView("advisors",$("fieldSort").value);limit = PAGE; render(ROWS); });
// Same action as "Near me", offered at the point the rep discovers they need
// it. searchRadius() re-runs the live search afterwards, so the firm they typed
// is still on screen when the tiles land.
$("useLoc").addEventListener("click", nearMe);
$("more").addEventListener("click", () => { limit += PAGE; render(ROWS); });
$("wider").addEventListener("click", async () => {
  if (radiusIdx < RADII.length - 1) { radiusIdx++; await searchRadius(false); }
});
$("q").addEventListener("input", (e) => search(e.target.value));

// Delegated, because the textarea is destroyed and rebuilt on every re-render.
document.addEventListener("input", (e) => {
  if (!e.target) return;
  if (e.target.id === "placeQ") {
    placeTerm = e.target.value;
    // Only the results are re-rendered; the box the rep is typing in is left
    // alone. No focus to restore, no caret to put back, and no scroll jump --
    // see renderPlaces().
    renderPlaces();
  }
});

// Speaking once on the enabling tap primes iOS speech synthesis, which will not
// start later outside a user gesture.
document.addEventListener("change", (e) => {
  if (e.target.id === "autoDial") {
    Dial.setAuto({ on: e.target.checked });
    if (e.target.checked) Dial.say("Auto dial on");
    renderDial();
    return;
  }
  if (e.target.id === "autoSay") {
    Dial.setAuto({ announce: e.target.checked });
    renderDial();
    return;
  }
  if (e.target.id === "setList") {
    saveSetting({ defaultListId: e.target.value });
    return;
  }
  if (e.target.id === "setRadius") {
    saveSetting({ fieldRadius: e.target.value });
    return;
  }
  if (e.target.id === "setActEmailWrite") {
    saveSetting({ actEmailWrite: e.target.checked ? "1" : "0" });
    return;
  }
  if (e.target.id === "setAuto") {
    // Through Dial.setAuto so the session card, localStorage and the account
    // all move together -- setting it here directly would leave three copies
    // of one preference disagreeing.
    Dial.setAuto({ on: e.target.checked });
    renderDial();
    return;
  }

});

/* ---------- coming back after a while -------------------------------------
 * A phone put down for an hour is the normal case, not an edge case. Two
 * things go wrong on return and neither announced itself:
 *
 *   the Entra session lapses, so every request answers with a sign-in page.
 *     Nothing checked, so the app looked fine until the rep pressed something.
 *   iOS discards the page, so a reload loses HERE and the nearby list with it,
 *     leaving "Tap Near me" after the rep had already done exactly that.
 *
 * The first is now checked on resume and stated plainly with a way out. The
 * second is fixed by remembering where the rep was.
 */
const WHERE_KEY = "advisorField.where.v1";

function rememberWhere(){
  if (!HERE) return;
  try {
    sessionStorage.setItem(WHERE_KEY, JSON.stringify(
      { lat: HERE.lat, lon: HERE.lon, radiusIdx, at: Date.now() }));
  } catch {}
}

// Only within the same sitting. A location from yesterday is worse than none:
// the rep has moved, and a list of "nearby" advisors 300 miles away is wrong
// in a way that looks right.
const WHERE_MAX_AGE = 3 * 60 * 60 * 1000;

async function restoreWhere(){
  let w = null;
  try { w = JSON.parse(sessionStorage.getItem(WHERE_KEY)); } catch {}
  if (!w || !w.lat || Date.now() - (w.at || 0) > WHERE_MAX_AGE) return false;
  HERE = { lat: w.lat, lon: w.lon };
  radiusIdx = Math.min(w.radiusIdx || 0, RADII.length - 1);
  await loadIndex();
  await searchRadius(false);
  return true;
}

function connectionStatus(message){
  let banner=$("fieldConnection");
  if(!message){banner?.remove();return;}
  Dial.cancelAuto();
  if(!banner){
    banner=document.createElement("div");
    banner.id="fieldConnection";
    banner.setAttribute("role","status");
    document.body.append(banner);
  }
  banner.innerHTML=esc(message)+' <button class="field-tab-link">Retry</button>';
  banner.querySelector("button").onclick=resumeField;
}
window.addEventListener("offline",()=>connectionStatus("Offline. Keep unsaved notes open."));
window.addEventListener("online",resumeField);

function showSessionLapsed(){
  const el = $("dialProblem");
  el.hidden = false;
  el.innerHTML = "Your sign-in expired while the app was in the background. "
    + '<button id="reloadNow" class="ghost-btn">Reload to sign in</button>';
}

// `visibilitychange` rather than `focus`: iOS fires it reliably when the app
// comes back from the background, which `focus` does not.
document.addEventListener("visibilitychange", resumeField);
async function resumeField(){
  if (document.visibilityState !== "visible") { Dial.cancelAuto(); return; }
  try {
    const r = await fetch("/api/health", { credentials: "same-origin" });
    const type = r.headers.get("Content-Type") || "";
    if(r.status===401||r.status===403||r.ok&&!type.includes("json")){connectionStatus("");showSessionLapsed();return;}
    if(!r.ok)throw Error();
    connectionStatus("");
    if(fieldSection==="history")loadFieldActivity();
    // Alive: pick up anything that changed on another device while away.
    await Dial.fetchFlags();
    await Dial.refreshQueue();
    await Dial.refreshDnc();
    // The queue moves while the app is in the background -- a sweep runs
    // every 15 minutes. A badge from an hour ago is the wrong answer to
    // the only question this button exists to answer.
    loadWork().catch(() => {});
    renderDial();
  } catch {
    connectionStatus("Connection interrupted. Keep unsaved notes open.");
  }
}

document.addEventListener("click", (e) => {
  if (e.target.closest("#reloadNow")) location.reload();
});

document.addEventListener("keydown", (e) => {
  if (workOpen && e.key === "Escape") {
    e.preventDefault();
    closeWork();
  }
});

(async () => {
  ME = await whoAmI();
  await loadIndex();
  // Not awaited into the critical path: the map and the call list must not wait
  // on the book, and both render correctly without it.
  territoryReady=loadExtras().catch(() => {});
  // Same treatment for the queue badge. It is worth knowing three people
  // replied, and not worth a millisecond of "Near me".
  loadWork().catch(() => {});
  // The dialer boots independently of the map data: a rep opening the app to
  // resume yesterday's list should not wait on tile_index.json, and a failure
  // here must not stop "Near me" from working.
  Dial.onChange(renderDial);
  // If the page was discarded and reloaded, put the rep back where they were
  // rather than making them tap "Near me" again for the same answer. Tried
  // FIRST, because it is the most recent thing the rep actually did -- a saved
  // default is what to do when there is no such thing, not something that
  // should override where they were ten minutes ago.
  // Both started before either is awaited. The dialer's round trips and the
  // tile fetch are independent, and serialising them would add the slower of
  // the two to every cold start on a phone.
  const dialer = PERF.time("dial.init", () => Dial.init()).then(renderDial);
  const resumed = await PERF.time("restoreWhere (tiles + sort)",
                                  () => restoreWhere().catch(() => false));
  // Stamped here rather than after the dialer: this is the moment a rep can
  // read the list of advisors near them, which is what the app is for. The
  // dialer arriving a second later does not change that.
  PERF.usableAt = performance.now();
  PERF.mark("list-usable");
  console.info("[perf] list usable — run PERF.report() for the breakdown");
  await dialer;
  renderWhere();
  const destination=location.hash.slice(1);
  if (["advisors","lists","history"].includes(destination)){
    history.replaceState(null,"",location.pathname+location.search);
    let query="";
    try {query=sessionStorage.getItem("field-map-search")||"";sessionStorage.removeItem("field-map-search");} catch {}
    if(query){$("q").value=query;search(query).catch(()=>connectionStatus("Search unavailable."));}
    if(destination==="lists")openLists();
    if(destination==="history")openFieldHistory();
  }
  TrainingVideo.maybePrompt();

  // A saved starting point makes the app useful on open rather than after a
  // tap. Only when nothing was resumed and nothing has been searched.
  const hLat = Number(Dial.setting("homeLat"));
  const hLon = Number(Dial.setting("homeLon"));
  if (!resumed && !HERE && !$("q").value && hLat && hLon) {
    goToPlace({ lat: hLat, lon: hLon, label: Dial.setting("homeLabel") })
      .catch(() => {});
  }
})();

/* Shell-only caching -- see sw.js. Registered after load so it never competes
   with the first paint, and failure is silent by design: no worker just means
   the app behaves exactly as it did before, over the network.

   This lives here rather than in an inline <script> in field.html so that the
   page's Content-Security-Policy can be script-src 'self' with no inline
   escape hatch -- an allowance that would apply to every injection site on the
   page, to protect eight lines of registration code. */
if ("serviceWorker" in navigator) {
  addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));
}
