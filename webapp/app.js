/* Advisor Map. Leaflet + marker clustering over OSM tiles.
   Panel counts follow the map viewport; firms can be multi-selected to compare.

   Two scopes, because 535k advisor pins will not fit in a browser:
     US     offices_national.json -- one record per legal-firm office.
            Shared addresses retain every CRD and motion; advisor-level filters
            are disabled because this layer intentionally carries firm facts.
     <ST>   pins_<ST>.geojson -- every advisor-branch pairing, all filters live.
   Switching scope swaps the data source; nothing else about the UI changes. */

// getComputedStyle is a forced style read. renderMarkers asks for the marker
// colour once per pin, so a West-territory draw performed ~82,000 of them and
// the cluster icon builder added more. Custom properties only change when the
// colour scheme flips, so cache them and drop the cache on that event.
const CSS_VAR_CACHE = new Map();
function cssVar(n){
  let v = CSS_VAR_CACHE.get(n);
  if (v === undefined){
    v = getComputedStyle(document.documentElement).getPropertyValue(n).trim();
    CSS_VAR_CACHE.set(n, v);
  }
  return v;
}
try {
  matchMedia("(prefers-color-scheme: dark)")
    .addEventListener("change", () => CSS_VAR_CACHE.clear());
} catch {}

// Map marks live on a permanently light basemap, so their colour must not follow
// the panel theme. The dark theme's --accent (#54d4bf) was being painted on it:
// 1.58:1 against OSM land, 1.39:1 over parkland, and white numerals on it at
// 1.82:1. --map-accent is fixed and reads 6.23 / 5.48 / 7.15 for the same three.
const mapAccent = () => cssVar("--map-accent");
const mapMuted = () => cssVar("--map-muted");

// selected-firm color; the array remains for restoring older saved state safely
const COMPARE = ["#12b39c", "#e0a53a", "#8079e0", "#e8615d", "#4aa3e0", "#9fc93c"];
// Stamped by src/web_assets.py from the normalized metadata time plus a digest
// of every deployed JSON path and byte. It changes for standalone shard
// rebuilds too, and its leading date keeps the stale-build warning readable.
// Do not edit it by hand.
const DATA_VERSION = "20261219T103004Z-0ffaf9e46e1a6eb6";
const dataUrl = file => `data/${file}?v=${DATA_VERSION}`;
Dial.setContactRouteVersion(DATA_VERSION);
// ONE scale for every mark on the map. There used to be two, and they were not
// comparable: buildings grew as 20 + 5.2*sqrt(n) and saturated at 56px by just
// 48 advisors, while clusters used a cubed log that stayed near 20px well into
// the hundreds. The visible result was a 22-advisor building drawn 70% larger
// than a 99-advisor cluster.
//
// The anchor is measured rather than assumed. The old 15,000 was a guess that
// squashed everything real into the bottom of the curve; after de-duplication
// the largest building in the West territory holds 849 advisors and the largest
// cluster at territory zoom is about 2,800.
// The floor sits well below the old 20px so a lone advisor recedes. Single- and
// two-advisor offices are the most numerous marks on screen -- 34 of 126 in a
// metro view -- and at a 22px floor with a 2px ring each was competing for
// attention with a 32-advisor cluster. Concentration should draw the eye, not
// the sheer number of marks.
const MARK_MIN_PX = 14, MARK_MAX_PX = 78, MARK_ANCHOR = 3000, MARK_CURVE = 1.3;
function markDiameter(n){
  const t = Math.log(1 + Math.max(1, n)) / Math.log(1 + MARK_ANCHOR);
  return Math.round(MARK_MIN_PX +
    (MARK_MAX_PX - MARK_MIN_PX) * Math.pow(Math.min(1, t), MARK_CURVE));
}
const clusterDiameter = markDiameter;

// Type has to scale with the mark. The size was fixed at 11-12px while marks now
// span 17-78px, so a single advisor wore a 12px digit across 71% of a 17px
// circle while the same 12px covered 27% of a 45px one. Digit count matters as
// much as diameter -- "2,181" needs room a "1" does not.
function markFont(diameter, label){
  // Diameter drives it, so type grows monotonically with the mark. Letting digit
  // count drive it instead made a 6 render larger than a 12 -- the smaller
  // number looking bigger, which is worse than either being slightly off.
  let size = Math.max(8, Math.min(12, Math.round(diameter * 0.30)));
  // then shrink only if the digits genuinely will not fit inside the ring
  const inner = diameter - 6;
  const chars = String(label).length;
  while (size > 7 && chars * size * 0.62 > inner) size -= 1;
  return size;
}

const STATE_NAMES = {
  AK:"Alaska",AL:"Alabama",AR:"Arkansas",AZ:"Arizona",CA:"California",CO:"Colorado",
  CT:"Connecticut",DC:"District of Columbia",DE:"Delaware",FL:"Florida",GA:"Georgia",
  HI:"Hawaii",IA:"Iowa",ID:"Idaho",IL:"Illinois",IN:"Indiana",KS:"Kansas",KY:"Kentucky",
  LA:"Louisiana",MA:"Massachusetts",MD:"Maryland",ME:"Maine",MI:"Michigan",MN:"Minnesota",
  MO:"Missouri",MS:"Mississippi",MT:"Montana",NC:"North Carolina",ND:"North Dakota",
  NE:"Nebraska",NH:"New Hampshire",NJ:"New Jersey",NM:"New Mexico",NV:"Nevada",
  NY:"New York",OH:"Ohio",OK:"Oklahoma",OR:"Oregon",PA:"Pennsylvania",PR:"Puerto Rico",
  RI:"Rhode Island",SC:"South Carolina",SD:"South Dakota",TN:"Tennessee",TX:"Texas",
  UT:"Utah",VA:"Virginia",VI:"U.S. Virgin Islands",VT:"Vermont",WA:"Washington",
  WI:"Wisconsin",WV:"West Virginia",WY:"Wyoming",
};
const OUTSIDE_CONTINENTAL = new Set(["AK", "HI", "PR", "VI"]);
// drawing every one of 133k offices stalls the main thread, so the national
// layer renders the largest offices in view -- the ones a national map is for
const NAT_CAP = 4000;
const HEAT_HIT_CAP = 600;

// EIC sales territories -> the states each senior director covers, from
// eicatlanta.com/contact. VI folds into Florida/PR (Borland's Caribbean book).
// A territory is a scope like a state, but stitched from several state files.
const TERRITORIES = {
  "West":        ["CA","NV","OR","ID","WA","MT","WY","AK","HI"],
  "Southwest":   ["UT","AZ","CO","NM","KS","OK","TX","AR","LA"],
  "Midwest":     ["KY","OH","IN","IL","MO","IA","NE","SD","ND","MN","WI","MI"],
  "Southeast":   ["MS","TN","AL","GA","SC","NC"],
  "Mid-Atlantic":["DC","MD","DE","NJ","PA","WV","VA"],
  "Northeast":   ["CT","RI","MA","NY","VT","NH","ME"],
  "Florida/PR":  ["FL","PR","VI"],
};
const TERRITORY_LEAD = {
  "West":"Steve Halley", "Southwest":"Tate Lambeth", "Midwest":"Steve Zimmerman",
  "Southeast":"Matt Keeter", "Mid-Atlantic":"Keith Telesca",
  "Northeast":"Dennis McKinney", "Florida/PR":"Sam Borland",
};
const STATE_TO_TERRITORY = {};
Object.entries(TERRITORIES).forEach(([territory, states]) =>
  states.forEach(state => { STATE_TO_TERRITORY[state] = territory; }));
const terrKey = name => "T:" + name;           // scope value for a territory
let GEO = null;                                 // {zips, cities} location index
let OWNER_ROLES = null;                         // advisor CRD -> Schedule A roles
let BARRONS = null;                             // advisor CRD -> Barron's rankings
let FORBES = null;                              // advisor CRD -> Forbes rankings
let CONTACTS = null;                            // advisor CRD -> phone and email
const SUPPORT = {
  geo:"idle", meta:"idle", owner:"idle", barrons:"idle",
  forbes:"idle", act:"idle", territories:"idle",
};
const SUPPORT_ERROR = {};
let regionalSupportPromise = null;
function supportStart(key){ SUPPORT[key] = "loading"; delete SUPPORT_ERROR[key]; }
function supportReady(key){ SUPPORT[key] = "ready"; delete SUPPORT_ERROR[key]; }
function supportFailed(key, err){
  SUPPORT[key] = "failed";
  SUPPORT_ERROR[key] = (err && err.message) || String(err || "unavailable");
}

let scope = "US";                   // "US" or a two-letter state code
let NAT = null;                     // firms:[[name,crd,score,raum_m,selects,equity_m,funds_m,mapped_advisors]], offices:[[lon,lat,n,fi,m,nf,si,oi]]
let NAT_FIRM_BY_CRD = new Map();
let NAT_PLACEMENTS_BY_CRD = new Map();
let META = null;
let ME = null;                      // /.auth/me clientPrincipal, for the settings panel
let ADMIN = false;                  // EmailAdministrator, per the server's catalog
let ADV_INDEX = null;
let ADV_INDEX_PROMISE = null;
let FIRM_PROFILES = null;
let FIRM_PROFILE_PROMISE = null;
let openFirmCrd = null;
let ALL = [];
let reg = "all";                    // all | dual | ria
let lastEmailed = "";               // d30 | d90 | d180 | older | none
let lastCalled = "";                // d30 | d90 | d180 | older | none
let joinedFirm = "";                // d90 | d180 | d360
let emailScope = "me";              // me | team: whose email Last emailed reads
let callScope = "me";               // me | team: whose calls Last called reads
// kind -> scope -> advisor CRD -> latest outbound timestamp. Each of the four
// sources loads on its own, so a team view costs nothing until it is asked for.
const newActivitySource = () => ({ rows:new Map(), state:"idle", promise:null }); // idle | loading | ready | failed
const ACTIVITY = {
  email:{ me:{ ...newActivitySource(), replies:new Map() }, team:newActivitySource() },
  call:{ me:newActivitySource(), team:newActivitySource() },
};
const activityScope = kind => kind === 'email' ? emailScope : callScope;
const activitySource = (kind, which=activityScope(kind)) => ACTIVITY[kind][which];
const activityState = kind => activitySource(kind).state;
const activityOptionCache = new Map();
let advQuery = "";                  // advisor name or CRD substring
let focusedAdvisorId = null;        // explicit advisor-result map focus
let focusedAdvisorLabel = "";
const BUILDING_MARKERS = new Map(); // building key -> its Leaflet marker
const natViz = "heat";              // national view is intentionally automatic
let selectedFirms = [];             // highlighted firm CRDs, in colour-assignment order
let firmColor = {};                 // selected firm CRD -> highlight colour
// 5.G(7) is ON by default: firms that hire outside managers are the whole point
// of the tool, so the unfiltered map is the unusual state, not the resting one.
// "Reset all" therefore restores this rather than clearing it -- clearing it
// left a rep looking at every adviser in the country and calling that a reset.
const SELECTS_DEFAULT = true;
let selectsOnly = SELECTS_DEFAULT;  // persists across scope changes
let aumSel = new Set();              // empty = Any; otherwise union of AUM bands
let firmSort = "advisors";
try { const sort=localStorage.getItem("map.firmOrder"); if(["relevant","name","assets"].includes(sort))firmSort=sort; }catch{}          // firm-list order: advisors | relevant AUM
let ownerOnly = false;              // Advanced: only firm owners and officers
let rankedOnly = false;             // Advanced: only advisors on a published ranking
let roleSel = new Set();            // Key Person / Research / Scheduler; union when multiple
let quickAct=false, quickDirect=false, quickEmail=false, quickPhone=false;
let contactableOnly = false;        // only advisors with an email or a phone on file
let assetsOnly = false;             // only advisors in the canonical ACT account book
const assetProducts = new Set();    // empty + assetsOnly = Any EIC; specific products match with OR
// Firms struck off the map. Distinct from selectedFirms, which is a positive
// "show only these"; this is a negative "show everything except these", and a
// rep builds it up one firm at a time while working a territory -- the wirehouse
// they already cover, the broker-dealer that is not a prospect.
let excludedFirms = new Set();
let continentalOnly = true;
try { continentalOnly = sessionStorage.getItem("advisorMap.continentalOnly") !== "false"; }
catch {}

const AUM_BANDS = {
  all:     { label:"Any",          lo:0,      hi:Infinity },
  lt100m:  { label:"<$100M",       lo:0,      hi:100e6 },
  "100m1b": { label:"$100M–$1B",  lo:100e6,  hi:1e9 },
  "1b10b":  { label:"$1B–$10B",   lo:1e9,    hi:10e9 },
  "10b100b":{ label:"$10B–$100B", lo:10e9,   hi:100e9 },
  gt100b:  { label:">$100B",       lo:100e9,  hi:Infinity },
};
function fmtMoney(d){
  if (d >= 1e12) return "$" + (d / 1e12).toFixed(d < 1e13 ? 1 : 0) + "T";
  if (d >= 1e9)  return "$" + (d / 1e9).toFixed(d < 1e10 ? 1 : 0) + "B";
  if (d >= 1e6)  return "$" + Math.round(d / 1e6) + "M";
  // Thousands, and separators below that. The ADV figures this formatter was
  // written for are always billions, so the sub-million branch never showed --
  // until EIC's own book landed in the same bar, where a single county can be
  // a few hundred thousand and used to render as "$345917". money() has
  // handled K since it was written; this brings the two into line.
  if (d >= 1e3)  return "$" + Math.round(d / 1e3) + "K";
  return "$" + Math.round(d).toLocaleString("en-US");
}
function firmIapdUrl(crd){
  return `https://adviserinfo.sec.gov/firm/summary/${encodeURIComponent(crd)}`;
}
// The AUM predicate runs once per pin per pass, several passes per map move.
// Spreading the Set into an array inside that predicate allocated ~80k arrays
// per pass on a territory, so the selected bounds are flattened once here and
// every caller reads the flat list. syncTargetingUI() is the single writer.
let AUM_BOUNDS = [];
function syncAumBounds(){
  AUM_BOUNDS = [...aumSel].map(key => AUM_BANDS[key]).filter(Boolean)
    .map(band => [band.lo, band.hi]);
}
function raumActive(){ return AUM_BOUNDS.length > 0; }
function inAumBands(dollars){
  for (let i = 0; i < AUM_BOUNDS.length; i++)
    if (dollars >= AUM_BOUNDS[i][0] && dollars < AUM_BOUNDS[i][1]) return true;
  return false;
}
// Relevant AUM = equities + funds/ETFs. The firm rows show it allocated to what
// is actually on screen, by the same rule the AUM card uses: the firm's pool
// times its share of mapped advisors in view. Returning the whole national pool
// put a figure that never moved next to an advisor count that follows the
// viewport -- a wirehouse read the same number zoomed to one Atlanta office as
// it did nationally, which made the column useless for ranking a territory.
// Pass visible = null for the unallocated national pool.
function relevantAumForFirm(crd, visible, placements=false){
  const firm = NAT_FIRM_BY_CRD.get(String(crd));
  if (!firm) return null;
  if (!Number.isFinite(firm[5]) || !Number.isFinite(firm[6])) return null;
  const pool = (firm[5] + firm[6]) * 1e6;
  if (visible == null) return pool;
  const denominator = placements ? NAT_PLACEMENTS_BY_CRD.get(String(crd)) : firm[7];
  if (!denominator) return null;
  return pool * Math.min(1, visible / denominator);
}

// ---- map ----
// Start where the first useful view will be. The old Georgia camera caused a
// visible jump and fetched tiles discarded as soon as national data arrived.
const map = L.map("map", { preferCanvas:true, zoomAnimation:false });
let actContactMarker;
const listActMarkers = L.layerGroup().addTo(map);

function actOnlyMarker(contact){
  return L.circleMarker(contact.coordinates, { radius: 8, color: "#165f68",
    fillColor: colorMode==="standard" ? "#37909b" : metricMark([{ids:[contact.contactKey],firms:new Map()}]).color, fillOpacity: 1, weight: 2 })
    .bindTooltip(contact.name ? esc(contact.name) : "ACT! contact")
    .on("click", () => {
      if (contact.name) ActAddresses.contactDetails(contact);
      else ActAddresses.openByKey(contact.contactKey).catch(error => showNotice(error.message));
    });
}

function visibleListActContacts(){
  if (scope === "US" || !map.hasLayer(listActMarkers)) return [];
  const bounds = map.getBounds();
  return listActMarkers.getLayers().filter(marker => bounds.contains(marker.getLatLng()))
    .map(marker => marker.actContact);
}

function listActContactPassesFilters(contact,ignoreSelected=false){
  if (directoryIds && !directoryIds.has(String(contact.contactKey))) return false;
  const states = scope.startsWith("T:") ? TERRITORIES[scope.slice(2)] : [scope];
  const state = contact.primary?.state;
  const firm = NAT_FIRM_BY_CRD.get(contact.firmCrd);
  if (quickEmail || quickPhone){
    const details=ActAddresses.current(contact.contactKey) || contact;
    if ((quickEmail && !details.email) || (quickPhone && !details.phone)) return false;
  }
  return (!quickDirect || hasDirect(contact.contactKey)) && states?.includes(state)
    && (ignoreSelected || !selectedFirms.length || selectedFirms.includes(String(contact.firmCrd)))
    && !excludedFirms.has(contact.firmCrd)
    && (!contactableOnly || contact.contactable || contact.phone || contact.emailApproved)
    && passesRaum({ra:firm?.[3]})
    && !rankedOnly && !ownerOnly && !roleSel.size && passesHasAssets({ id:contact.contactKey })
    && passesContinental({ _state:state })
    && matchesOutreach(mapOutreach,contact.contactKey) && !lastCalled && !lastEmailed && !joinedFirm && reg === "all"
    && (!lassoPolygon || (contact.coordinates && pointInLasso(...contact.coordinates)));
}

function matchingActContacts(ignoreSelected=false){
  const passes=contact=>listActContactPassesFilters(contact,ignoreSelected);
  if (scope === "US") return [];
  if (mapListFilter) return mapListFilter.actContacts.filter(passes);
  return Object.entries(ACT_ASSETS?.act_contacts || {}).map(([contactKey, holder]) => ({
    contactKey, primary:{state:holder.state}, coordinates:holder.coordinates,
    firmCrd:holder.firmCrd, contactable:holder.contactable,
  })).filter(passes);
}

function renderListActContacts(){
  listActMarkers.clearLayers();
  for (const contact of matchingActContacts()) {
    if (!contact.coordinates) continue;
    const marker = actOnlyMarker(contact);
    marker.actContact = contact;
    listActMarkers.addLayer(marker);
  }
}

ActAddresses.setLocator((contact) => {
  if (actContactMarker) actContactMarker.remove();
  const [lat, lon] = contact.coordinates;
  map.setView([lat, lon], 13);
  actContactMarker = actOnlyMarker(contact).addTo(map);
}, crd => openFirmOverview(crd));

if (continentalOnly) map.setView([39.5, -96.5], 4);
else map.fitBounds([[17, -178], [72, -64]], {
  padding:[12,12], maxZoom:3, animate:false,
});
L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19, attribution: "© OpenStreetMap contributors",
}).addTo(map);

function createClusterLayer(){
  return L.markerClusterGroup({
    showCoverageOnHover: false, maxClusterRadius: 48,
    spiderfyOnMaxZoom: true, animate: false,
    iconCreateFunction: group => {
      // Advisor headcount, not marker count: children are buildings now, so
      // getChildCount() would label a cluster with how many BUILDINGS it holds.
      // An advisor filed at two buildings inside one cluster is counted twice --
      // 8.4% of Georgia advisors and 15.8% of West sit at more than one address,
      // less than that within any single cluster. The panel KPI stays the exact
      // distinct-advisor figure; this is a placement count.
      const count = group.getAllChildMarkers()
        .reduce((sum, m) => sum + (m.options.advisorCount || 1), 0);
      // Continuous log sizing makes 100, 1,000, and 8,000 meaningfully
      // different without allowing the largest metros to dominate the map.
      const diameter = clusterDiameter(count);
      // Cluster children are building divIcons now, not per-advisor
      // circleMarkers, so the old read of marker.options.fillColor returned
      // nothing and every cluster fell through to the default teal -- four
      // selected firms produced a uniformly green map. Roll the firm mix up
      // from the buildings instead. Skipped entirely when no firm is selected,
      // which is the common case and would otherwise walk every child on every
      // icon build.
      let background, breakdown = "";
      if (selectedFirms.length){
        const mix = firmMix(group.getAllChildMarkers()
          .map(marker => marker.options.building).filter(Boolean));
        background = mixBackground(mix, diameter);
        breakdown = mixTooltip(mix);
      } else {
        background = `color-mix(in srgb, ${mapAccent()} 90%, transparent)`;
      }
      if (colorMode!=="standard") {
        const metric=metricMark(group.getAllChildMarkers().map(marker=>marker.options.building).filter(Boolean));
        if (metric) { background=metric.color; breakdown=metric.title; }
      }
      const places = group.getChildCount();
      breakdown = [`${count.toLocaleString()} advisors across ${places.toLocaleString()} building${places === 1 ? "" : "s"}`,
                   breakdown].filter(Boolean).join(" — ");
      return L.divIcon({
        className:"advisor-cluster-wrap",
        html:`<div class="advisor-cluster" title="${esc(breakdown)}" style="width:${diameter}px;height:${diameter}px;background:${background};font-size:${markFont(diameter, count.toLocaleString())}px">${count.toLocaleString()}</div>`,
        iconSize:[diameter, diameter], iconAnchor:[diameter / 2, diameter / 2],
      });
    },
  });
}
let cluster = createClusterLayer();
let markerBatchToken = 0;
const MARKER_BATCH_SIZE = 750;
let selectedMapLayer = null;

function markMapSelection(layer){
  clearMapSelection();
  selectedMapLayer = layer;
  if (layer.setStyle){
    layer._detailStyle = { weight:layer.options.weight, opacity:layer.options.opacity,
                           fillOpacity:layer.options.fillOpacity };
    layer.setStyle({ weight:3.5, opacity:1, fillOpacity:.96 });
  }
  if (layer._icon) layer._icon.classList.add("map-object-selected");
  if (layer.bringToFront) layer.bringToFront();
}

// A ring drawn at a location opened from the details drawer. Clicking a marker
// already highlights it, but opening the same place from a drawer row gave no
// map feedback at all, so you were reading a roster with no idea which pin it
// was. Deliberately not spiderfied: 51.7% of advisors sit at addresses holding
// more than twelve people, and the largest holds 1,689 -- a starburst there is
// unreadable, and the roster list is the better instrument for picking a person.
let locationHalo = null;
function highlightLocation(rec){
  if (locationHalo){ map.removeLayer(locationHalo); locationHalo = null; }
  if (!rec || rec.lat == null) return;
  locationHalo = L.circleMarker([rec.lat, rec.lon], {
    radius: 17, weight: 3, color: mapAccent(), opacity: .95,
    fill: false, interactive: false,
  }).addTo(map);
}

function clearMapSelection(){
  if (!selectedMapLayer) return;
  if (selectedMapLayer.setStyle && selectedMapLayer._detailStyle)
    selectedMapLayer.setStyle(selectedMapLayer._detailStyle);
  if (selectedMapLayer._icon) selectedMapLayer._icon.classList.remove("map-object-selected");
  selectedMapLayer = null;
}

function afterNextPaint(fn){
  // One rAF runs before a paint. A second one cannot run until the browser has
  // had an opportunity to paint the work queued by the first frame.
  //
  // BUT rAF DOES NOT FIRE IN A HIDDEN TAB, and this gates the support loads --
  // geo_index.json among them, which IS city and ZIP search. A page opened in a
  // background tab, or a phone whose screen locks while it loads, never starts
  // them, so the box reads "City and ZIP search is still loading" indefinitely
  // while name, CRD and firm search work fine, because those do not depend on
  // it. That asymmetry is exactly how the bug presents.
  //
  // So a timer races the frames, and whichever arrives first wins, once. The
  // double rAF exists to yield to a paint, not to be the only route: where
  // there will never be a paint, waiting for one is waiting forever.
  let done = false;
  const once = () => { if (done) return; done = true; fn(); };
  requestAnimationFrame(() => requestAnimationFrame(once));
  setTimeout(once, 1200);
}

function activeTransitionBatch(target, token, transition){
  return transition && token === markerBatchToken && target === cluster &&
    map.hasLayer(target) && transition.request === scopeRequest;
}

function addMarkerBatches(target, markers, token, start=0, transition=null){
  if (token !== markerBatchToken || target !== cluster || !map.hasLayer(target)) return;
  const end = Math.min(start + MARKER_BATCH_SIZE, markers.length);
  target.addLayers(markers.slice(start, end));
  if (start === 0 && transition){
    // The first batch is now attached in the same task that removes the old
    // national layer. Clear the busy treatment before async callers can issue
    // a follow-up redraw that would supersede this batch's paint callback.
    clearScopePending(transition.request);
    afterNextPaint(() => {
      if (!activeTransitionBatch(target, token, transition)) return;
      const elapsedMs = performance.now() - transition.startedAt;
      PERF.add(`scope:${transition.scope}:to first regional batch visible`, elapsedMs);
      PERF.signal("regional:first-batch-visible", {
        scope: transition.scope, request: transition.request, elapsedMs,
        markerCount: end, totalMarkers: markers.length,
      });
    });
  }
  if (end < markers.length){
    requestAnimationFrame(() =>
      addMarkerBatches(target, markers, token, end, transition));
  } else if (transition){
    afterNextPaint(() => {
      if (!activeTransitionBatch(target, token, transition)) return;
      const elapsedMs = performance.now() - transition.startedAt;
      const detail = {
        scope: transition.scope, request: transition.request, elapsedMs,
        markerCount: markers.length,
        batchCount: Math.max(1, Math.ceil(markers.length / MARKER_BATCH_SIZE)),
      };
      PERF.add(`scope:${transition.scope}:to regional batches settled`, elapsedMs);
      PERF.signal("regional:batches-settled", detail);
      PERF.signal("scope:transition-settled", { ...detail, kind: "regional" });
    });
  }
}
map.addLayer(cluster);
const heatLayer = L.heatLayer([], {
  radius: 20, blur: 15, minOpacity: .12, max: 2.2, maxZoom: 4,
  gradient: { .12: "#2c7bb6", .34: "#28a9a1", .55: "#f3df78", .76: "#f39a3c", 1: "#d73027" },
});
const heatRedraw = heatLayer._redraw;
heatLayer._redraw = function(){
  if (!this._map){ this._frame = null; return; }
  return heatRedraw.call(this);
};

function removeHeatLayer(){
  // leaflet.heat schedules redraws with requestAnimationFrame. If scope changes
  // before that callback runs, onRemove clears _map and the queued callback
  // otherwise throws while trying to call _map.getSize().
  if (heatLayer._frame){
    L.Util.cancelAnimFrame(heatLayer._frame);
    heatLayer._frame = null;
  }
  if (map.hasLayer(heatLayer)) map.removeLayer(heatLayer);
}

// ---- load ----
const countEl = document.getElementById("count");
const scopeSel = document.getElementById("scope");
const continentalBox = document.getElementById("continentalOnly");
const noticeEl = document.getElementById("notice");
const noticeText = document.getElementById("noticeText");
const scopeLoadingEl = document.getElementById("scopeLoading");
const statsBar = document.getElementById("statsBar");
if (typeof ResizeObserver === "function") new ResizeObserver(() => {
  document.documentElement.style.setProperty("--map-summary-bottom",
    `${statsBar.offsetTop + statsBar.offsetHeight + 8}px`);
}).observe(statsBar);
let noticeTimer = null;
let pendingScope = null; // { request, target }

function paintScopePending(target, request){
  pendingScope = { request, target };
  scopeLoadingEl.textContent = `Loading ${scopeLabel(target)} — keeping the current map visible…`;
  scopeLoadingEl.hidden = false;
  document.body.classList.add("scope-pending");
  map.getContainer().setAttribute("aria-busy", "true");
  scopeSel.setAttribute("aria-busy", "true");
}

function clearScopePending(request){
  if (!pendingScope || pendingScope.request !== request) return;
  pendingScope = null;
  scopeLoadingEl.hidden = true;
  document.body.classList.remove("scope-pending");
  map.getContainer().removeAttribute("aria-busy");
  scopeSel.removeAttribute("aria-busy");
  scheduleSupportLoads();
}

// Sidebar tooltips are portalled to the viewport so the panel's scroll and
// overflow boundaries can never crop their content.
const floatingInfo = document.createElement("div");
floatingInfo.className = "floating-info";
floatingInfo.hidden = true;
floatingInfo.setAttribute("role", "tooltip");
floatingInfo.id = "floatingInfo";
document.body.appendChild(floatingInfo);
document.body.classList.add("floating-info-enabled");
let activeInfoWrap = null;

function positionFloatingInfo(){
  if (!activeInfoWrap || floatingInfo.hidden) return;
  const trigger = activeInfoWrap.querySelector(".info-button, .switch") || activeInfoWrap;
  const anchor = trigger.getBoundingClientRect();
  const box = floatingInfo.getBoundingClientRect();
  const margin = 12, gap = 7;
  let left = Math.max(margin, Math.min(anchor.left, window.innerWidth - box.width - margin));
  let top = anchor.bottom + gap;
  if (top + box.height > window.innerHeight - margin)
    top = anchor.top - box.height - gap;
  top = Math.max(margin, Math.min(top, window.innerHeight - box.height - margin));
  floatingInfo.style.left = `${Math.round(left)}px`;
  floatingInfo.style.top = `${Math.round(top)}px`;
}

// Tooltip bodies that cost a full scan of the data are registered as thunks and
// evaluated the first time the tooltip is actually opened, not on every pan.
const DEFERRED_INFO = new Map();
let scopeNotice = "";               // e.g. missing jurisdiction files for a territory
function setScopeTotals(fn){
  const help = document.getElementById("countHelp");
  DEFERRED_INFO.set("countHelp", () => [fn(), scopeNotice].filter(Boolean).join(" "));
  help.textContent = "…";           // non-empty so the tooltip still opens
}
function resolveDeferredInfo(source){
  const fn = source && DEFERRED_INFO.get(source.id);
  if (fn) source.textContent = fn();
}

function showFloatingInfo(wrap){
  const source = wrap.querySelector(".info-popover");
  if (!source) return;
  resolveDeferredInfo(source);
  if (!source.textContent.trim()) return;
  activeInfoWrap = wrap;
  floatingInfo.textContent = source.textContent.trim();
  floatingInfo.hidden = false;
  positionFloatingInfo();
}

function hideFloatingInfo(){
  floatingInfo.hidden = true;
  activeInfoWrap = null;
}

// Delegated rather than bound once at startup: the details drawer renders its
// own .info-wrap markup, and per-element listeners attached at load time would
// silently skip every tooltip created afterwards.
let infoSeq = 0;
function linkInfoAria(wrap){
  const source = wrap.querySelector(".info-popover");
  const trigger = wrap.querySelector(".info-button, .switch input") || wrap;
  if (!source || trigger.tabIndex < 0) return;
  if (!source.id) source.id = `infoPopover${++infoSeq}`;
  trigger.setAttribute("aria-describedby", source.id);
}
document.addEventListener("mouseover", e => {
  const wrap = e.target.closest?.(".info-wrap");
  if (!wrap || wrap === activeInfoWrap) return;
  linkInfoAria(wrap); showFloatingInfo(wrap);
});
document.addEventListener("mouseout", e => {
  const wrap = e.target.closest?.(".info-wrap");
  if (wrap && !wrap.contains(e.relatedTarget) && !wrap.contains(document.activeElement))
    hideFloatingInfo();
});
document.addEventListener("focusin", e => {
  const wrap = e.target.closest?.(".info-wrap");
  if (wrap){ linkInfoAria(wrap); showFloatingInfo(wrap); }
  else if (activeInfoWrap) hideFloatingInfo();
});
window.addEventListener("resize", positionFloatingInfo);
document.addEventListener("scroll", positionFloatingInfo, true);

function showNotice(message){
  clearTimeout(noticeTimer);
  noticeText.textContent = message;
  noticeEl.hidden = false;
  noticeTimer = setTimeout(() => { noticeEl.hidden = true; }, 9000);
}
document.getElementById("noticeClose").addEventListener("click", () => {
  clearTimeout(noticeTimer); noticeEl.hidden = true;
});

// THE NET UNDER THE ASYNC CLICK HANDLERS.
//
// Nearly every button on this page runs inside `async e => {...}`, and a throw
// in one of those rejects a promise nobody is holding: no dialog, no console
// stack the rep will ever see, just a button that did nothing. That has already
// happened once here -- the ⋮ menu read a variable out of scope and silently
// did nothing for a week.
//
// So an unhandled rejection is shown. It is a blunt instrument and the message
// will occasionally be technical, but "something went wrong, here is what it
// said" beats a UI that quietly declines to act.
addEventListener("unhandledrejection", (e) => {
  const msg = (e.reason && e.reason.message) || String(e.reason || "");
  if (msg) showNotice(msg);
});

function syncContinentalUI(){
  continentalBox.checked = continentalOnly;
  continentalBox.closest(".switch").classList.toggle("on", continentalOnly);
}
function setContinentalOnly(value, doRedraw=true){
  continentalOnly = !!value;
  try { sessionStorage.setItem("advisorMap.continentalOnly", String(continentalOnly)); }
  catch {}
  syncContinentalUI();
  if (doRedraw && NAT) renderAll(true);
}
syncContinentalUI();
continentalBox.addEventListener("change", () => {
  if (continentalBox.checked && OUTSIDE_CONTINENTAL.has(scope)){
    syncContinentalUI();
    showNotice(`${scopeLabel(scope)} is outside the Lower 48, so Continental U.S. only remains off.`);
    return;
  }
  setContinentalOnly(continentalBox.checked);
});

function setBusy(msg){ countEl.textContent = msg; countEl.hidden = false; }
function setLoading(){ countEl.hidden = true; }

/* THE NATIONAL VIEW LOADS IN TWO PARTS.
 *
 * national_view.json is a compact, state-aware grid with both all-placement
 * and selecting-manager counts. That is enough to draw an honest national
 * heat map and fill the scope picker, so the map is usable as soon as it lands.
 *
 * The larger firm/office detail payload follows in the background once the map
 * is on screen. The layer then upgrades from grid cells to buildings.
 *
 * The split is measured, not assumed. Fetching the office array cost 7,078ms
 * cold; PARSING it cost 12ms and building both index Maps from it cost 4.6ms.
 * It was transfer and nothing else, so the only lever is bytes at boot.
 *
 * At national zoom the grid is not a compromise anybody can see: two offices a
 * quarter-degree apart land on the same pixel at zoom 4. What the detail buys
 * is firm colouring, the per-building panel, and viewport counts -- none of
 * which a rep can ask for in the first second, and all of which arrive before
 * they can.
 */
let NAT_DETAIL_READY = false;
let natDetailPromise = null;
let NAT_DETAIL_ERROR = "";
let NATIONAL_DETAIL_REASON = "";

function loadNational(){
  setLoading();
  /* NO `cache: "no-store"` on either fetch, deliberately.
   *
   * The office file used to carry one, and it was the only fetch in the app
   * that did. The effect was not freshness, it was a full re-download on EVERY
   * load: with the browser cache in play its sibling datasets revalidate and
   * come back 304 in about 100 ms each, while this one took 2,453 ms because
   * no-store forbids keeping it at all.
   *
   * staticwebapp.config.json permits five-minute browser-private cache hits
   * only for national_view, offices_national and pins_*. Every contact, ACT and
   * field payload keeps `no-cache` and therefore revalidates. dataUrl() appends
   * a timestamp plus an all-data digest, so any rebuilt JSON gets a new URL.
   * The deliberately short, public-data-only window avoids repeat roundtrips
   * during map transitions without delaying revocation for direct lines,
   * emails or relationship data. A blanket one-year immutable policy was
   * rejected for that reason.
   */
  return fetch(dataUrl("national_view.json")).then(r => {
    if (!r.ok) throw new Error(`national view ${r.status}`);
    return r.json();
  }).then(j => {
    if (!Array.isArray(j.states) || !Array.isArray(j.grid))
      throw new Error("National view data is incomplete; refresh the generated artifact.");
    // `offices` starts EMPTY and is filled by loadNationalDetail(). Every
    // consumer of NAT.offices must check NAT_DETAIL_READY before reporting a
    // count, or it will state "0 offices in view" while the file is in flight.
    NAT = { firms: [], states: j.states, grid: j.grid, offices: [] };
    NAT_FIRM_BY_CRD = new Map();
    NAT_PLACEMENTS_BY_CRD = new Map();
    const gT = document.createElement("optgroup"); gT.label = "Sales territories";
    Object.keys(TERRITORIES).sort().forEach(name => {
      const o = document.createElement("option");
      o.value = terrKey(name);
      o.textContent = `${name} — ${TERRITORY_LEAD[name]}`;
      gT.appendChild(o);
    });
    scopeSel.appendChild(gT);
    const gS = document.createElement("optgroup"); gS.label = "States";
    j.states.forEach(s => {
      const o = document.createElement("option");
      o.value = s;
      o.textContent = STATE_NAMES[s] ? `${STATE_NAMES[s]} (${s})` : s;
      gS.appendChild(o);
    });
    scopeSel.appendChild(gS);
  });
}

// Schedule A seen from the advisor side. Loaded with the base data rather than
// lazily, because the Advanced "Owner or officer" filter runs per pin and must
// not silently pass everything while a fetch is still in flight.
/* The full office array, fetched after the map is usable.
 *
 * Idempotent: a rep who selects a firm during the wait triggers the same
 * promise rather than a second 1.45 MB download. */
function loadNationalDetail(signal=null, quiet=false){
  if (NAT_DETAIL_READY) return Promise.resolve(NAT);
  if (natDetailPromise) return natDetailPromise;
  NAT_DETAIL_ERROR = "";
  natDetailPromise = fetch(dataUrl("offices_national.json"), { signal })
    .then(r => {
      if (!r.ok) throw new Error(`national office detail ${r.status}`);
      return r.json();
    })
    .then(j => {
      if (!NAT || !Array.isArray(j.firms) || !Array.isArray(j.states) ||
          !Array.isArray(j.offices) || j.states.length !== NAT.states.length ||
          j.states.some((state, i) => state !== NAT.states[i]) ||
          !j.firms.every(firm => firm.length >= 8))
        throw new Error("National office detail does not match the compact national view.");
      NAT.firms = j.firms;
      NAT.offices = j.offices;
      NAT_FIRM_BY_CRD = new Map(j.firms.map(firm => [String(firm[1]), firm]));
      // Per-firm placement totals need every office, so they are built here
      // rather than at boot. 4.6ms for all 125,183 of them.
      NAT_PLACEMENTS_BY_CRD = new Map();
      j.offices.forEach(office => {
        const crd = String(NAT.firms[office[3]][1]);
        NAT_PLACEMENTS_BY_CRD.set(crd, (NAT_PLACEMENTS_BY_CRD.get(crd) || 0) + office[2]);
      });
      NAT_DETAIL_READY = true;
      NAT_DETAIL_ERROR = "";
      NATIONAL_DETAIL_REASON = "";
      // Redraw only if the national layer is what is on screen; a rep who has
      // already moved into a state should not have their view rebuilt.
      if (scope === "US" && !pendingScope) renderAll(false);
      else if (scope !== "US") refreshPanel();
      return NAT;
    })
    .catch(err => {
      if (err && err.name === "AbortError") throw err;
      NAT_DETAIL_ERROR = err.message || String(err);
      if (!quiet)
        showNotice(`National office detail could not be loaded (${NAT_DETAIL_ERROR}).`);
      if (scope === "US" && !pendingScope) refreshPanel();
      return null;
    })
    .finally(() => { natDetailPromise = null; });
  return natDetailPromise;
}

function loadOwnerRoles(){
  supportStart("owner");
  return fetch(dataUrl("owner_roles.json"))
    .then(r => { if (!r.ok) throw new Error(`owner roles ${r.status}`); return r.json(); })
    .then(j => { OWNER_ROLES = j; supportReady("owner"); })
    .catch(err => { OWNER_ROLES = null; supportFailed("owner", err); });
}

// roles this advisor holds, decoded; [] when they hold none
function ownerRolesFor(advisorId){
  const rows = OWNER_ROLES && OWNER_ROLES.roles[String(advisorId)];
  if (!rows) return [];
  return rows.map(([firmCrd, titleIdx, code, ctrl]) => ({
    firmCrd, title: OWNER_ROLES.titles[titleIdx] || "", code, ctrl: !!ctrl,
  }));
}

// ---- Barron's rankings ----
// Loaded eagerly for the same reason as owner roles: the Advanced toggle runs
// per pin and must not pass everything while a fetch is in flight.
function loadBarrons(){
  supportStart("barrons");
  return fetch(dataUrl("barrons.json"))
    .then(r => { if (!r.ok) throw new Error(`Barron's rankings ${r.status}`); return r.json(); })
    .then(j => { BARRONS = j; supportReady("barrons"); })
    .catch(err => { BARRONS = null; supportFailed("barrons", err); });
}

// Rankings for this advisor, already sorted by scarcity -- entry 0 is the one
// worth badging. [] when unranked, which is 99.6% of the universe.
function barronsFor(advisorId){
  const rows = BARRONS && BARRONS.advisors[String(advisorId)];
  if (!rows) return [];
  return rows.map(([list, rank, state, year, url]) => ({ list, rank, state, year, url }))
    .sort((a,b) => (Number(b.year) || 0) - (Number(a.year) || 0));
}

// The four lists are NOT comparable. top1500 ranks within a state, so "#1"
// there means "#1 in Georgia" and recurs 51 times; the other three are
// national over different universes, where a bare "#1" would be ambiguous
// between Top 100 and Top Women. Every label therefore carries its scope.
function barronsRankText(entry){
  if (!entry || entry.rank == null) return "RANKED";
  if (entry.list === "top1500")
    return entry.state ? `#${entry.rank} IN ${entry.state}` : `#${entry.rank}`;
  if (entry.list === "top100") return `TOP 100 #${entry.rank}`;
  if (entry.list === "women") return `TOP WOMEN #${entry.rank}`;
  if (entry.list === "independent") return `INDEPENDENT #${entry.rank}`;
  return `#${entry.rank}`;
}

function barronsTitle(entry){
  const label = (BARRONS && BARRONS.labels[entry.list]) || entry.list;
  return `Barron's ${label}${entry.year ? ` (${entry.year})` : ""}`;
}

// The compact badge used on rosters and lists, where vertical space is scarce
// and the point is only that this person is worth a call.
function barronsTag(advisorId, compact=false){
  const hits = barronsFor(advisorId);
  if (!hits.length) return "";
  const best = hits[0];
  const more = hits.length > 1 ? ` +${hits.length - 1}` : "";
  const tip = hits.map(hit => `${barronsTitle(hit)} · ${barronsRankText(hit)}`).join(" · ");
  const label = compact ? (best.rank ? `#${best.rank}` : "") : barronsRankText(best);
  return `<span class="rbar" title="${esc(tip)}">BARRON'S${label ? ` ${esc(label)}` : ""}${!compact && best.year ? ` (${esc(best.year)})` : ""}${compact ? "" : more}</span>`;
}

// ---- Forbes rankings ----
// Unlike Barron's, Forbes publishes no CRD, so most of these advisors were
// identified by matching name, firm and location. Precision measured against
// the 1,303 advisors whose CRD we DO know is 99.6%, which is high but not
// exact -- roughly one badge in 250 is the wrong person. Every entry therefore
// carries how it was established, and the UI must keep the two apart.
function loadForbes(){
  supportStart("forbes");
  return fetch(dataUrl("forbes.json"))
    .then(r => { if (!r.ok) throw new Error(`Forbes rankings ${r.status}`); return r.json(); })
    .then(j => { FORBES = j; supportReady("forbes"); })
    .catch(err => { FORBES = null; supportFailed("forbes", err); });
}

function forbesFor(advisorId){
  const rows = FORBES && FORBES.advisors[String(advisorId)];
  if (!rows) return [];
  return rows.map(([label, full, rank, tier, url, year]) => ({
    label, full, rank, tier, url, year:year ?? null, confirmed: tier === "c",
  }));
}

// Team assets describe the advisor's TEAM, not the individual, and teammates
// repeat the same figure. Labelled explicitly wherever it appears -- a rep
// reading it as one person's book would badly overstate the opportunity.
function forbesTeamAssets(advisorId){
  const value = FORBES && FORBES.team_assets[String(advisorId)];
  return value == null ? null : value;
}

// Confirmed entries lead, so the badge shows the strongest provenance first.
function forbesBest(hits){
  return hits.slice().sort((a, b) => ((Number(b.year) || 0) - (Number(a.year) || 0)) ||
    (b.confirmed - a.confirmed) || (a.rank - b.rank))[0];
}

function forbesTag(advisorId, compact=false){
  const hits = forbesFor(advisorId);
  if (!hits.length) return "";
  const best = forbesBest(hits);
  const more = hits.length > 1 ? ` +${hits.length - 1}` : "";
  // "≈" is not decoration: it marks an inferred match, and it carries the
  // distinction without relying on colour alone.
  const mark = best.confirmed ? "" : "≈";
  const tip = hits.map(h => `${h.full}${h.rank ? ` · #${h.rank}` : ""}${h.year ? ` (${h.year})` : ""}${h.confirmed ? "" : " (matched on name, firm and location)"}`).join(" · ");
  const label = compact ? (best.rank ? `#${best.rank}` : "") : best.label;
  return `<span class="rfor${best.confirmed ? "" : " rfor-inferred"}" title="${esc(tip)}">` +
         `${mark}FORBES${label ? ` ${esc(label)}` : ""}${!compact && best.year ? ` (${esc(best.year)})` : ""}${compact ? "" : more}</span>`;
}

/* ---- contact details ------------------------------------------------------
 *
 * NOT on the boot critical path. contacts.json is 8.95 MB compressed, and on a
 * cold load it cost 25.5 of the 25.6 seconds the map took to become usable --
 * while also starving the other eight datasets on the same HTTP/2 connection:
 * offices_national took 9.1s cold and 151ms warm, the difference being almost
 * entirely contention with this file.
 *
 * The national view does not need it. It draws firm offices; contact records
 * are read when a CARD is opened, a teammate list is unfolded, a queue button
 * is drawn, or one of two filters is applied -- all of which happen after the
 * map is on screen.
 *
 * So it starts after first paint and the UI states what it knows. What it must
 * NEVER do is answer a question about contact data before the data is there:
 * "no advisors are reachable in this state" is a wrong answer, not a slow one.
 */
let CONTACTS_READY = false;
/* THREE states, not two.
 *
 * There used to be `ready` and everything else, and "everything else" rendered
 * as "Loading contact details…". So a permanent failure looked identical to a
 * slow one -- forever. The first version of this fix stopped the loader
 * claiming nobody had contact data, and simply moved the wrong answer: the card
 * then said it was still loading something that had already failed.
 *
 * loading -> the fetch is in flight, "Loading…" is true
 * failed  -> it is not coming, and the card must say so
 * ready   -> render
 */
let CONTACTS_ERROR = "";
let contactsPromise = null;

/* SHARDED, because Azure Static Web Apps will not serve a file over 25 MB.
 *
 * contacts.json reached 40 MB and SWA answered with its own 500 page -- no
 * Content-Length, nothing in any log naming the file. The map still drew,
 * because the failure fell through to an empty advisor set, so every card
 * showed no phone and no email and the two contact filters found nobody. A
 * wrong answer delivered confidently, which is exactly what the comment above
 * says this must never do.
 *
 * contacts_base.json carries the teams, the practices and a manifest of shard
 * names. The shards carry advisor records and are merged back into one object,
 * so nothing downstream can tell the difference.
 *
 * Blob storage was the alternative and would have needed `connect-src 'self'`
 * relaxed in the CSP -- a weaker security posture on the page holding the
 * contact file and the call log, to solve a hosting problem. Sharding keeps it
 * same-origin.
 */
async function fetchContactJson(name, signal){
  for (let attempt = 0; attempt < 3; attempt++){
    if (signal && signal.aborted) throw new DOMException("Superseded", "AbortError");
    try {
      const response = await fetch(dataUrl(name), { signal });
      if (!response.ok){
        const error = new Error(`${name} ${response.status}`);
        error.retryable = response.status === 408 || response.status === 429 || response.status >= 500;
        throw error;
      }
      return await response.json();
    } catch (error){
      const transient = error instanceof TypeError || error.retryable === true;
      if (error.name === "AbortError" || !transient || attempt === 2) throw error;
      // Retry only the failed file, retaining shards already downloaded.
      await new Promise((resolve, reject) => {
        const abort = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", abort);
          reject(new DOMException("Superseded", "AbortError"));
        };
        const timer = setTimeout(() => {
          if (signal) signal.removeEventListener("abort", abort);
          resolve();
        }, 750 * (attempt + 1));
        if (signal){
          signal.addEventListener("abort", abort, { once:true });
          if (signal.aborted) abort();
        }
      });
    }
  }
}

function loadContacts(signal=null){
  if (CONTACTS_READY) return Promise.resolve(CONTACTS);
  if (contactsPromise) return contactsPromise;
  CONTACTS_ERROR = "";
  contactsPromise = fetchContactJson("contacts_base.json", signal)
    .then(base => Promise.all((base.shards || []).map(name =>
        fetchContactJson(name, signal)))
      .then(parts => {
        const advisors = {};
        for (const part of parts) Object.assign(advisors, part.advisors || {});
        return { ...base, advisors };
      }))
    .catch(err => {
      if (err && err.name === "AbortError"){
        contactsPromise = null;
        throw err;
      }
      /* NOT an empty advisor set.
       *
       * Falling back to {advisors:{}} set CONTACTS_READY and let the UI answer
       * "nobody here has contact data" -- which is a wrong answer, not a slow
       * one, and indistinguishable from the truth. Leaving it unready keeps the
       * contact filters disabled and the cards honest about not knowing yet.
       */
      showNotice(`Contact details could not be loaded (${err.message}). `
        + `Please retry. Choosing Email list will retry loading before checking recipients.`);
      CONTACTS_ERROR = err.message;
      contactsPromise = null;
      // Redraw so every card showing "Loading…" switches to saying it failed.
      syncContactSwitches();
      redraw();
      if (detailsCurrent) renderDetailEntry(detailsCurrent, false);
      return null;
    })
    .then(j => {
      if (!j) return;
      CONTACTS = j;
      CONTACTS_READY = true;
      CONTACTS_ERROR = "";
      // Pins can win the race against the deferred contact shards. Enrich any
      // names already on screen now; later scopes do this in rehydrate().
      for (const feature of ALL){
        const p = feature.properties;
        p.n = advisorDisplayName(p.id, p.n);
      }
      // Anything already on screen that was drawn without contact detail:
      // the panel's cards, the queue buttons in list rows, and the two
      // filter switches that were held disabled.
      syncContactSwitches();
      redraw();
      // A panel opened during the wait was drawn without contact detail. Redraw
      // it in place rather than leaving a card that says a person has no phone
      // when the file listing it has just arrived.
      if (detailsCurrent) renderDetailEntry(detailsCurrent, false);
      if (advQuery && advQuery.length >= 2 && !advOut.hidden)
        renderNationalSearch();
      reconcileDesktopDialRoutes().catch(() => {});
      return CONTACTS;
    });
  return contactsPromise;
}

function contactFor(advisorId){
  const c=CONTACTS?.advisors[String(advisorId)], u=window.ActQuality?.updates.get(String(advisorId));
  if(!u||!c)return c||null;
  if("businessPhone" in u && (u.direct || !["direct","extension"].includes(c.wk))){
    c.w=u.businessPhone?"+1"+u.businessPhone:"";c.wd=u.businessPhone;c.wk=u.direct?"direct":"office";
    c.wx=u.businessExtension||"";
  }
  if(u.emailAddress)c.e=u.emailAddress;
  if("liveTeam" in u){
    c.liveTeam=u.liveTeam;
    c.tn=c.pn=u.liveTeam?.n||u.department||"";
  }
  if("jobTitle" in u)c.ti=u.jobTitle;
  if("salutation" in u)c.sal=u.salutation;
  if("mobilePhone" in u)c.c=u.mobilePhone;
  return c;
}

/* Per-user activity is deliberately a late, compact overlay. It changes far
 * more often than SEC geography, is private to the signed-in rep, and must not
 * make the national map wait. Each endpoint returns one CRD/timestamp pair,
 * never message text, call notes, or raw event history. */
function fillActivityMap(target, entries){
  target.clear();
  for (const row of entries || []) {
    const crd = String(row && row[0] || "");
    const at = Date.parse(String(row && row[1] || ""));
    if (crd && Number.isFinite(at)) target.set(crd, at);
  }
  activityOptionCache.clear();
}

function loadActivityFilters(signal=null){
  return Promise.all(['email', 'call'].map(kind =>
    loadActivitySource(kind, activityScope(kind), signal)));
}

const ACTIVITY_URLS = {
  email:{ me:"/api/email?op=activity_filter_summary",
          team:"/api/email?op=activity_filter_summary&scope=team" },
  call:{ me:"/api/log?summary=1", team:"/api/log?summary=1&scope=team" },
};
function loadActivitySource(kind, which, signal=null){
  const source = ACTIVITY[kind][which];
  if (source.state === "ready") return Promise.resolve();
  if (source.promise) return source.promise;
  source.state = "loading";
  syncActivityFilterUI();
  source.promise = fetch(ACTIVITY_URLS[kind][which], { signal, cache:"no-store" })
    .then(response => {
      if (!response.ok) throw new Error(`${response.status}`);
      return response.json();
    })
    .then(payload => {
      fillActivityMap(source.rows, payload.entries);
      if (source.replies) fillActivityMap(source.replies, payload.replyEntries);
      source.state = "ready";
    })
    .catch(error => {
      if (error && error.name === "AbortError") { source.state = "idle"; throw error; }
      source.state = "failed";
    })
    .finally(() => {
      source.promise = null;
      syncActivityFilterUI();
      if (activityScope(kind) === which && (kind === 'email' ? lastEmailed : lastCalled)) redraw();
    });
  return source.promise;
}

function preferredDisplayName(formalName, preferredFirst){
  const formal = String(formalName || "").trim().replace(/\s+/g, " ");
  const preferred = String(preferredFirst || "").trim();
  if (!formal || !/^[\p{L}][\p{L}'’\-]{0,39}$/u.test(preferred)) return formal;
  const parts = formal.split(" ");
  const token = value => String(value || "").normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (token(parts[0]) === token(preferred)) return formal;
  if (parts[1] && /^\(.+\)$/.test(parts[1])) return formal;
  return parts[0] + " (" + preferred + ")" +
    (parts.length > 1 ? " " + parts.slice(1).join(" ") : "");
}

function advisorDisplayName(advisorId, fallback=""){
  const c = contactFor(advisorId);
  // The contacts build validates and formats this once. Consumers must not
  // recompute it against a different map/search fallback.
  return (c && c.pn) || fallback || (c && c.n) || "";
}

// ---- EIC's book, split by product ----
// The card used to show one blended figure, which hides the thing a rep is
// standing there to decide: which product this relationship holds, and so
// which it does NOT. Merrill Lynch holds $1.06B of All-Cap and exactly zero
// Large-Cap; Raymond James is the mirror image. The gaps are per-advisor too.
//
// Values are FULL account values. An account shared by four advisors shows at
// full value on each, which is right for a card -- the rep needs the size of
// the relationship, not a quarter of it -- and wrong for any sum. NEVER total
// this across advisors; act_assets.json carries de-duplicated firm figures in
// its `totals` block for that.
let ACT_ASSETS = null;
let ACT_ASSETS_ERROR = "";
ActAddresses.setAssetBook(() => ACT_ASSETS);

function loadActAssets(){
  supportStart("act");
  ACT_ASSETS_ERROR = "";
  return fetch(dataUrl("act_assets.json"))
    .then(r => { if (!r.ok) throw new Error(`EIC assets ${r.status}`); return r.json(); })
    .then(j => { ACT_ASSETS = j; supportReady("act"); if(quickEmail || quickPhone)refreshChannelContacts(); })
    .catch(err => {
      ACT_ASSETS = null;
      ACT_ASSETS_ERROR = err.message || String(err);
      supportFailed("act", err);
      if (assetsOnly){
        assetsOnly = false;
        assetProducts.clear();
        showNotice("The EIC account book could not be loaded, so the EIC-assets filter was turned off.");
      }
    })
    .finally(() => {
      // The asset book is deliberately off the first-paint path. Reconcile the
      // control, map marks, summary and any open card as soon as that one file
      // settles; waiting for every unrelated support file makes a fast asset
      // response look stale.
      syncAssetsUI();
      redraw();
      if (detailsCurrent) renderDetailEntry(detailsCurrent, false);
      ActAddresses.refreshAssetDisplay();
    });
}

function bookFor(advisorId){
  return AssetProductFilters.holder(ACT_ASSETS, advisorId);
}

/* WHAT A TEAM HOLDS WITH US, counted once.
 *
 * The same method the summary bar uses, and for the same reason. A book value
 * on an advisor is the FULL account value, which is right on a card -- the rep
 * needs the size of the relationship, not their share of it -- and wrong the
 * moment two advisors on one team are added together, because the account they
 * share would be counted twice.
 *
 * So the accounts are unioned by index first and valued afterwards. An account
 * held jointly by four members of a practice contributes once.
 *
 * Returns null when we hold nothing, so the caller can say nothing rather than
 * print a confident $0.
 */
function teamBook(crds){
  return AssetProductFilters.totals(ACT_ASSETS, crds);
}

// ---- who covers a state ----
// NOT to be confused with TERRITORIES above, which maps a REGION NAME to its
// states for the scope selector. This maps a STATE to the PERSON responsible
// for it. The two encode the same seven groupings -- independently, one written
// by hand here and one recovered from the CRM -- and audit.py asserts they
// still agree, because two copies of a business fact drift.
//
// Derived from state rather than read from the CRM: the "EIC Contact" field
// cannot be reached through the Act! Web API and is blank on 9,223 LPL contacts
// nobody tagged, so the derivation is the better source rather than a fallback.
// Validated out of sample against 6,141 hand-assigned records: 6,140 matched.
let SALES_TERRITORY = null;

function loadTerritories(){
  supportStart("territories");
  return fetch(dataUrl("territories.json"))
    .then(r => { if (!r.ok) throw new Error(`sales territories ${r.status}`); return r.json(); })
    .then(j => { SALES_TERRITORY = j; supportReady("territories"); })
    .catch(err => { SALES_TERRITORY = null; supportFailed("territories", err); });
}

function territoryFor(state){
  const s = String(state || "").toUpperCase();
  return (SALES_TERRITORY && SALES_TERRITORY.states[s]) || null;
}

// What a work number actually reaches, and what the button is allowed to
// promise. A rep who dials expecting a desk and gets a receptionist has burned
// the opening of the call, so "Direct" is only ever printed over a number the
// source verified as one person's -- everything else says "Office" or hedges.
//
// `unverified` exists because most CRM numbers cannot be classified: one row
// at a branch is not evidence the line is a desk line. It reads "Work", the
// same neutral word used before this distinction existed.
const PHONE_KIND = {
  // Either the scraper saw the firm publish it as a direct dial, or this
  // person's number is used once in an office where we hold three or more
  // colleagues who do NOT all share one line -- a staffed branch does not
  // issue a different main number to each of its advisors.
  direct:      { label:"Direct",  cls:"",              tip:"direct line — reaches this person" },
  extension:   { label:"Direct",  cls:"",              tip:"shared line plus a personal extension — reaches this person" },
  switchboard: { label:"Office",  cls:" contact-btn-office", tip:"main office line — you will need to ask for them" },
  shared:      { label:"Office",  cls:" contact-btn-office", tip:"line shared by a few colleagues — you may need to ask for them" },
  "toll-free": { label:"Office",  cls:" contact-btn-office", tip:"toll-free routing line — you will need to ask for them" },
  // Nobody else at the firm has this number, but whether the advisor answers
  // it is unknown. Edward Jones is the reason this is not called Direct: its
  // ~19,000 one-advisor branches each have a unique number that a branch
  // administrator picks up. "Listed" promises what we actually know.
  "sole-use":  { label:"Listed",  cls:" contact-btn-listed",
                 tip:"listed for this advisor alone — may ring their desk or their branch" },
  unverified:  { label:"Work",    cls:" contact-btn-office", tip:"work number — we have not confirmed whether it is a direct line" },
  // Captrust and EP Wealth label a number used by one person "single-occupant".
  // That sounds like a desk line and is NOT one: spot-checking 15 of them
  // against Captrust's own /locations/ pages showed every one is the whole
  // office's published number at an office that happens to hold one advisor.
  // It reaches a front desk, so it says Office.
  "single-occupant": { label:"Office", cls:" contact-btn-office",
                       tip:"office line at a one-advisor office — published for the office, not the desk" },
  _:           { label:"Work",    cls:" contact-btn-office", tip:"work number — line type unknown" },
};

function teamFor(c){
  if(c && "liveTeam" in c)return c.liveTeam;
  return (c && c.tm && CONTACTS && CONTACTS.teams && CONTACTS.teams[c.tm]) || null;
}
/* Raw mailto is separate from the controlled composer. By explicit business
 * decision every displayed address stays clickable, including review-tier and
 * do-not-call records. Outlook receives none of the app's suppression,
 * identity, rate-limit, or activity-log controls, so the tooltip keeps that
 * discretion visible at the point of use.
 */
function mailtoLink(address, emailConfirmed, crd){
  const a = esc(address), cautions = [];
  if(crd && Dial.isDne(crd))return `<span>${a} · Do not email</span>`;
  if (!emailConfirmed) cautions.push("identity is not approved for the controlled composer");
  if (crd && Dial.isDnc(crd)) cautions.push("a do-not-call record is present");
  const tip = `${a} - opens a blank email outside the app; nothing is logged and app suppression controls do not apply`
    + (cautions.length ? `; caution: ${cautions.join("; ")}` : "");
  return `<a class="contact-mailto"
      href="mailto:${encodeURIComponent(address).replace(/%40/g, "@")}"
      title="${esc(tip)}">${a}</a>`;
}

function practiceFor(c){
  if(c && "liveTeam" in c)return c.liveTeam;
  return (c && c.pk && CONTACTS && CONTACTS.practices && CONTACTS.practices[c.pk]) || null;
}

// Use the same directory and actions for a practice and an office.
function teammateList(rec, selfId, heading){
  const label=`<span class="contact-team-heading">${heading}</span>`;
  if (!rec?.m?.length) return label;
  return `<button type="button" class="contact-team-line" data-open-team="${esc(selfId)}"><svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="9" cy="7" r="4"/><path d="M2 21v-2q0-5 7-5t7 5v2M16 4q6 3 0 7m2 4q4 1 4 6"/></svg><strong>${label} ›</strong></button>
    ${rec.u ? `<a class="team-website" title="Open team website" aria-label="Open team website" href="${esc(rec.u)}" target="_blank" rel="noopener"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M20 4 10 14M10 5H4v15h15v-6"/></svg></a>` : ""}`;
}
function openTeamRoster(id){
  const c=contactFor(id), rec=teamFor(c)||practiceFor(c);
  if (!rec?.m?.length) return;
  const wanted=new Map(rec.m.map(([key,state])=>[String(key),rec.key?.startsWith("live:")?contactFor(key)?.cs:state]));
  wanted.set(String(id),c.cs);
  const found=new Map();
  for (const f of ALL){
    const key=String(f.properties.id);
    if (wanted.has(key) && (!found.has(key)||f.properties._state===wanted.get(key))) found.set(key,f);
  }
  const feats=[...wanted].map(([key,state])=>{
    const member=contactFor(key);
    return found.get(key)||{external:true,properties:{id:key,n:member?.n||advisorDisplayName(key)||"CRD "+key,
      f:member?.cn||c.cn||"",fc:member?.fc||c.fc||"",_state:state,c:""}};
  });
  openRoster({team:true,addr:rec.n||c.tn||"Team",feats,ids:new Set(wanted.keys())});
}
const REACHES_PERSON_KINDS = new Set(["direct", "extension"]);

// $840K / $2.4M / $1.2B. An asset figure is read at a glance, so the unit
// matters more than the digits; the exact number goes in the title attribute.
function money(v){
  if (!(v > 0)) return "";
  if (v >= 1e9) return "$" + (v / 1e9).toFixed(v >= 1e10 ? 0 : 1) + "B";
  if (v >= 1e6) return "$" + (v / 1e6).toFixed(v >= 1e7 ? 0 : 1) + "M";
  if (v >= 1e3) return "$" + Math.round(v / 1e3) + "K";
  return "$" + Math.round(v);
}
function exactMoney(v){
  return "$" + Math.round(v).toLocaleString("en-US");
}

// A click is INTENT, not a completed call -- the rep may not have dialled, and
// nobody may have answered. Logged locally so a rep can see who they have
// already worked today; never to be written into a CRM as call history.
const CONTACT_LOG_KEY = "advisorMap.contactLog.v1";
// Tapping a number or an address records INTENT, not an outcome. It goes to the
// server so the firm can see it, but a failure here must never interrupt the
// call the rep is placing -- failing loudly is reserved for dispositions, which
// are the part that cannot be reconstructed from anything else.
//
// The localStorage copy is kept ONLY to drive today's counter in the panel,
// which is a per-person convenience rather than a record. The record is the
// server's.
function logContact(advisorId, kind, name){
  let log = [];
  try { log = JSON.parse(localStorage.getItem(CONTACT_LOG_KEY)) || []; } catch { log = []; }
  log.push({ id:String(advisorId), name, kind, at:new Date().toISOString(), scope });
  try { localStorage.setItem(CONTACT_LOG_KEY, JSON.stringify(log.slice(-2000))); } catch {}
  renderContactCount();

  const c = contactFor(advisorId);
  Dial.log({
    crd: advisorId,
    name: name || "",
    firm: (c && c.cn) || "",
    phone: (c && c.w) || "",
    phoneKind: (c && c.wk) || "",
    kind: kind === "email" ? "email" : "call",
    // WHICH draft was opened, not that anything was sent. The browser gets no
    // completion callback from a tel: action, so a log line saying
    // an email went out would assert something this click cannot know.
    purpose: "",
  }).catch(() => {});
}

function renderContactCount(){
  const el = document.getElementById("contactLogCount");
  if (!el) return;
  let log = [];
  try { log = JSON.parse(localStorage.getItem(CONTACT_LOG_KEY)) || []; } catch {}
  const today = new Date().toISOString().slice(0, 10);
  const n = log.filter(r => r.at.slice(0, 10) === today).length;
  el.textContent = n ? `${n} attempt${n === 1 ? "" : "s"} today` : "";
  el.hidden = !n;
}

// Email clicks are intercepted by email.js and open the server-backed composer; the link
// itself intentionally has no external-mail fallback.
/* KEY CONTACT and DUE DILIGENCE, as marks beside a name.
 *
 * SVG, not emoji. The shield was U+1F6E1 followed by U+FE0F -- a variation
 * selector that forces emoji presentation, so the browser painted its own
 * colour and CSS `color` did nothing. It looked permanently selected while the
 * star, plain text at U+2605, changed colour correctly. Two controls, one of
 * them lying about its state.
 *
 * Filled when set, outline when not, so the two states are unmistakable and
 * both marks behave the same way. No text labels -- they sit beside the name at
 * reading size and the title says what they are.
 */
const KEY_PATH = "M15.75 3a5.25 5.25 0 0 0-4.94 7.03L3 17.84V21h3.16l1.59-1.59V17.5"
               + "h1.91v-1.91h1.91l1.4-1.4A5.25 5.25 0 1 0 15.75 3z M17 7.75h.01";
const SEARCH_PATH = "M10.5 3.5a7 7 0 1 1 0 14 7 7 0 0 1 0-14z";
const SEARCH_HANDLE_PATH = "M15.5 15.5L21 21";
const CALENDAR_PATH = "M5 5.5h14v14H5z M5 9h14 M8 3v5 M16 3v5";
const CLOCK_PATH = "M16.5 13.2a4.2 4.2 0 1 1 0 8.4 4.2 4.2 0 0 1 0-8.4z M16.5 15.2v2.4l1.7 1";

/* PRESSED MEANS MINE.
 *
 * It used to mean "somebody marked this", so a rep looking at a colleague's
 * key contact saw a lit star -- and pressing it CLEARED the colleague's mark
 * instead of adding their own. One rep could silently delete another's, and
 * there was no way to join a flag that was already set.
 *
 * The button now carries only this rep's membership. That colleagues also hold
 * it is shown beside the control rather than folded into its state: they are
 * two different facts and both are worth having -- whose list this is on, and
 * that somebody else is already working this person.
 */
function flagMark(crd, kind, on, label, path, extra, others = []){
  const also = others.length ? ` — also marked by ${others.join(", ")}` : "";
  return `<button type="button" class="flag-mark${on ? " on" : ""}${others.length ? " shared" : ""}"
      data-flag="${kind}" data-advisor="${esc(crd)}"
      title="${esc(label)}${on ? " — click to unmark" : " — click to mark"}${esc(also)}"
      aria-label="${esc(label)}${esc(also)}" aria-pressed="${on}">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="${path}" fill="${on ? "currentColor" : "none"}"
              stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>
        ${extra || ""}
      </svg>${others.length ? `<i class="flag-also" aria-hidden="true"></i>` : ""}</button>`;
}

function flagMarks(crd){
  const mine = { key: Dial.flaggedByMe(crd, "key"), dd: Dial.flaggedByMe(crd, "dd"),
                 scheduler: Dial.flaggedByMe(crd, "scheduler") };
  const others = { key: Dial.flaggedByOthers(crd, "key"), dd: Dial.flaggedByOthers(crd, "dd"),
                   scheduler: Dial.flaggedByOthers(crd, "scheduler") };
  return `<span class="contact-flags">`
    + flagMark(crd, "key", mine.key, "Key Person", KEY_PATH, "", others.key)
    + flagMark(crd, "dd", mine.dd, "Research", SEARCH_PATH,
        `<path d="${SEARCH_HANDLE_PATH}" fill="none" stroke="currentColor"
          stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`, others.dd)
    + flagMark(crd, "scheduler", mine.scheduler, "Scheduler", CALENDAR_PATH,
        `<path d="${CLOCK_PATH}" fill="var(--panel, #fff)" stroke="currentColor"
          stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`, others.scheduler)
    + `</span>`;
}

/* A read-only pair, for lists where the marks are information rather than a
 * control -- team rosters, the call queue, search results. Same shapes, no
 * button, nothing to click by accident while working a list. */
function flagGlyphs(crd){
  const key = Dial.isKeyContact(crd), dd = Dial.isDueDiligence(crd), scheduler = Dial.isScheduler(crd);
  if (!key && !dd && !scheduler) return "";
  const one = (label, path, extra, kind) => `<svg class="flag-glyph flag-glyph-${kind}" viewBox="0 0 24 24"
      role="img" aria-label="${esc(label)}"><title>${esc(label)}</title>
      <path d="${path}" fill="currentColor"/>${extra || ""}</svg>`;
  return `<span class="flag-glyphs">`
    + (key ? one("Key Person", KEY_PATH, "", "key") : "")
    + (dd ? one("Research", SEARCH_PATH,
        `<path d="${SEARCH_HANDLE_PATH}" fill="none" stroke="currentColor"
          stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`, "dd") : "")
    + (scheduler ? one("Scheduler", CALENDAR_PATH,
        `<path d="${CLOCK_PATH}" fill="var(--panel, #fff)" stroke="currentColor"
          stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`, "scheduler") : "")
    + `</span>`;
}

/* Dense rows get one sibling action button rather than three nested buttons.
 * The active roles remain visible at a glance; the button opens the same direct
 * toggles used on a full contact card plus an explicit destination-list picker. */
function personActionButton(crd, name, showRoles = true){
  return `<span class="person-quick">${showRoles ? flagGlyphs(crd) : ""}
    <button type="button" class="person-action-trigger" data-person-actions="${esc(crd)}"
      data-person-name="${esc(name || "")}" aria-haspopup="dialog" aria-expanded="false"
      title="Label or add ${esc(name || "this person")} to a list"
      aria-label="Actions for ${esc(name || "this person")}">&hellip;</button></span>`;
}

let personActionBack = null;
function closePersonActions(){
  if (!personActionBack) return;
  const trigger = personActionBack._trigger;
  personActionBack.remove();
  personActionBack = null;
  if (trigger && trigger.isConnected) {
    trigger.setAttribute("aria-expanded", "false");
    trigger.focus();
  }
}

function openPersonActions(trigger){
  closePersonActions();
  const crd = String(trigger.dataset.personActions || "");
  const c = contactFor(crd) || {};
  const name = trigger.dataset.personName || advisorDisplayName(crd) || `CRD ${crd}`;
  // Standing role lists are projections of the toggles above, not ordinary
  // destinations. Manually adding here would be silently undone on rebuild.
  const lists = currentWorkspaceLists().filter(list => !standingKindOf(list.id));
  const queue=trigger.closest(".contact-list-actions") && c.t!=="review" && !Dial.isDnc(crd);
  const on=queue && Dial.inQueue(crd);
  const back = document.createElement("div");
  back.className = "ask-back person-action-back";
  back._trigger = trigger;
  back._workspace = listWorkspace;
  back.innerHTML = `<div class="ask person-action-dialog" role="dialog" aria-modal="true"
      aria-labelledby="personActionTitle">
    <div class="person-action-heading"><h3 id="personActionTitle">${esc(name)}</h3>
      <button type="button" data-person-close aria-label="Close advisor actions">×</button></div>
    ${queue ? `<button type="button" class="ask-btn" data-queue-toggle="${esc(crd)}" aria-pressed="${on}">${on ? "Remove from call list" : "Add to call list"}</button>` : ""}
    <button type="button" class="ask-btn" data-map-pick="${esc(crd)}" aria-pressed="${mapSelectedIds.has(crd)}">
      ${mapSelectedIds.has(crd) ? "Remove from map selection" : "Select for map action"}</button>
    <p class="person-action-label">Advisor labels</p>
    <div class="person-action-roles">${flagMarks(crd)}</div>
    <p class="person-action-label">${listWorkspace ? `Add to ${esc(delegateName(listWorkspace.owner.email))}'s lists` : "Add to a list"}</p>
    ${lists.length>5 ? '<input type="search" class="ask-name" placeholder="Find a list" aria-label="Find a list" data-find-list>' : ""}
    <div class="person-action-lists">${lists.length ? lists.map((list) =>
      `<button type="button" class="ask-btn" data-person-list="${esc(list.id)}"
        data-person-crd="${esc(crd)}"><span>${esc(list.name)}</span> <small>${Number(list.count) || 0}${Dial.capacity(list.count,true)}</small></button>`).join("")
      : `<p class="hint">Create a call list first.</p>`}</div>
    <p class="person-action-status" role="status" aria-live="polite"></p>
    </div>`;
  const find=back.querySelector("[data-find-list]");
  if (find) find.oninput=()=>{
    const q=find.value.trim().toLowerCase();
    const rows=[...back.querySelectorAll("[data-person-list]")];
    for (const row of rows) row.hidden=!row.querySelector("span").textContent.toLowerCase().includes(q);
    back.querySelector(".person-action-status").textContent=rows.some(row=>!row.hidden)?"":"No matching lists";
  };
  const report=document.createElement("button");
  report.type="button";report.className="ask-btn";report.textContent="Flag for review";
  report.onclick=()=>{closePersonActions();window.ActQuality.flag(crd,name);};
  back.querySelector("[data-map-pick]").after(report);
  Dial.contactRestrictions(report,crd,name,c.e || (ActAddresses.isContactKey(crd) ? ActAddresses.current(crd)?.email : ""));
  personActionBack = back;
  trigger.setAttribute("aria-expanded", "true");
  document.body.appendChild(back);
  back.querySelector(".flag-mark, [data-person-list], [data-person-close]")?.focus();
}

document.addEventListener("keydown", (event) => {
  if (!personActionBack) return;
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopImmediatePropagation();
    closePersonActions();
    return;
  }
  if (event.key !== "Tab") return;
  const focusable = [...personActionBack.querySelectorAll(
    'button:not([disabled]),[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled])')].filter(el=>!el.hidden);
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
    openPersonActions(trigger);
    return;
  }
  if (!personActionBack) return;
  if (event.target === personActionBack || event.target.closest("[data-person-close]")) {
    event.preventDefault();
    event.stopImmediatePropagation();
    closePersonActions();
    return;
  }
  const pick = event.target.closest("[data-map-pick]");
  if (pick) {
    const id = pick.dataset.mapPick;
    if (mapSelectedIds.has(id)) mapSelectedIds.delete(id);
    else mapSelectedIds.add(id);
    const selected = mapSelectedIds.has(id);
    pick.textContent = selected ? "Remove from map selection" : "Select for map action";
    pick.setAttribute("aria-pressed", String(selected));
    refreshActiveFilters();
    return;
  }
  const listButton = event.target.closest("[data-person-list]");
  if (!listButton) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  const status = personActionBack.querySelector(".person-action-status");
  const workspace = personActionBack._workspace;
  listButton.disabled = true;
  if (status) status.textContent = "Adding...";
  try {
    await loadContacts();
    const snapshot = dialSnapshot(listButton.dataset.personCrd);
    if (!snapshot.identityApproved)
      throw new Error("Confirmed contact details are not available for this person yet.");
    const result = await Dial.addToList(listButton.dataset.personList, snapshot, workspace?.owner.id);
    if (status) status.textContent = result.cancelled ? "List full. No changes." : result.message || (result.added === false ? "Already on that list." : "Added.");
    if (workspace) await refreshDelegatedLists(workspace);
    else await Dial.loadLists();
    const current = (workspace?.lists || Dial.state.lists).find(list => list.id === listButton.dataset.personList);
    const count = listButton.querySelector("small");
    if (count && current) count.textContent = (Number(current.count)||0)+Dial.capacity(current.count,true);
    renderDialer();
  } catch (err) {
    if (status) status.textContent = err.message || "That could not be saved.";
  } finally { listButton.disabled = false; }
}, true);

function deskIcon(name){
  return `<svg aria-hidden="true"><use href="#icon-action-${name}"/></svg>`;
}
function deskCopy(label){
  return `<button type="button" class="desk-copy" aria-label="Copy ${label}" title="Copy ${label}">
    <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="12" height="13" rx="2"/><path d="M5 16H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h11a1 1 0 0 1 1 1v1"/></svg></button><span role="status" class="ca-sr"></span>`;
}
function contactBlock(p){
  const c = contactFor(p.id);
  // "" means we HAVE the file and this person is not in it. Before the file
  // arrives the honest answer is "not yet", not "none" -- a card opened in the
  // first few hundred milliseconds would otherwise state that a reachable
  // advisor has no phone and no email. The panel redraws itself when
  // loadContacts() resolves.
  if (!c) {
    if (CONTACTS_READY) return '<p class="contact-pending">No phone or email on file.</p>';
    // Failed is not the same as pending, and saying "Loading" about something
    // that already failed is how a rep waits for a file that is never coming.
    return CONTACTS_ERROR
      ? `<p class="contact-pending contact-failed">Contact details unavailable &mdash;
           ${esc(CONTACTS_ERROR)}. Reload to try again.</p>`
      : `<p class="contact-pending">Loading contact details…</p>`;
  }
  const rows = [];
  // Do-not-call suppressed the ADD button and left the tel: links live, which
  // made the guard decorative: the fastest way to call someone was the button
  // that was still there. A suppressed record shows the numbers -- a rep needs
  // to recognise an inbound call -- but they are not dialable.
  const dnc = Dial.state.dnc.get(String(p.id));
  // NO SUBJECT, DELIBERATELY.
  //
  // This used to pre-fill `${their firm} — Equity Investment Corporation`,
  // which led with the RECIPIENT'S OWN firm -- the least informative thing
  // available and the clearest tell of a mail-merge -- read as a letterhead
  // rather than a reason to open, and ran past the ~40 characters a phone
  // shows, truncating the half that identified EIC.
  //
  // A fixed line is the worst of the options on offer: usually deleted, so it
  // bought nothing, and occasionally NOT deleted, so it went out looking
  // automated. Blank makes the rep write a subject for the person they are
  // actually writing to, and Outlook prompts before sending an empty one, so
  // it cannot go out bare by accident.
  //
  // The `?subject=` parameter is omitted entirely rather than sent empty --
  // some clients treat a present-but-empty value as an intentional blank and
  // skip that prompt.
  //
  // THAT IS STILL THE DEFAULT, and the purpose chips do not overrule it. The
  // objection above was to a subject the app writes on the rep's behalf
  // whether or not they wanted one. A chip is the opposite: the rep picked it,
  // in the same breath as saying what this contact is for, and picking nothing
  // still opens a blank compose window. So the template applies only where
  // there is an explicit choice, and never by default.
  /* An UNCONFIRMED match gets no one-click anything.
   *
   * These contacts were matched to the SEC record on a name similarity, not on
   * an identifier, and 42% of them carry a CRM state that contradicts where the
   * SEC says the advisor sits. Jennifer Friberg's card was showing Scott
   * Friberg's Virginia number under an Atlanta address.
   *
   * The details still show, clearly marked, because a rep who can read them
   * decides better than one shown nothing. What is withheld is the ability to
   * act on them by reflex, because every downstream consequence lands on the
   * WRONG PERSON: an outcome logged against her CRD, a history entry saying she
   * was called, and -- worst -- a do-not-call that silences her firm-wide,
   * permanently, with no undo, because somebody else asked to be left alone.
   */
  const unconfirmed = c.t === "review";
  // Dial.tierCanEmail, not a local rule: this decided the same question as
  // field.js and the server registry, in three places, and widening the
  // server alone left both views still refusing.
  const emailConfirmed = Dial.tierCanEmail(c.t, c.src);

  if (c.e) rows.push(Dial.isDne(p.id)?'<span class="contact-btn blocked">Do not email</span>':!emailConfirmed
    ? `<span class="contact-btn blocked" title="${esc(c.e)} — research-only address; confirm the identity before emailing.">&#9993; Email unavailable</span>`
    : `<a class="contact-btn"
      href="#"
      data-contact="email" data-advisor="${esc(p.id)}" title="Compose in Advisor Map · ${esc(c.e)}">${deskIcon("email")}Email</a>`);
  if (c.w){
    const k = PHONE_KIND[c.wk] || PHONE_KIND._;
    // The commas are dial pauses the handset honours, so the extension is
    // actually reached. Without them the rep lands on the switchboard while
    // the button promises a person.
    const dial = c.w + (c.wx ? "," + c.wx : "");
    const shown = c.wd + (c.wx ? ` ext. ${c.wx}` : "");
    const href = unconfirmed ? "" : Dial.telHref(p.id, dial);
    rows.push(href
      ? `<a class="contact-btn${k.cls}" href="${esc(href)}"
      data-contact="work" data-advisor="${esc(p.id)}"
      title="${esc(shown)} — ${esc(k.tip)}">${deskIcon("call")}${k.label}</a>`
      : `<span class="contact-btn blocked" title="${esc(shown)} — ${
          unconfirmed ? "unconfirmed match, so this number may reach somebody else" : "do not call"}">`
        + `&#9742; ${k.label}</span>`);
  }
  if (c.c) {
    const href = unconfirmed ? "" : Dial.telHref(p.id, c.c);
    rows.push(href
      ? `<a class="contact-btn" href="${esc(href)}"
      data-contact="cell" data-advisor="${esc(p.id)}" title="${esc(c.cd)}">${deskIcon("call")}Mobile</a>`
      : `<span class="contact-btn blocked" title="${esc(c.cd)} — do not call">&#9742; Mobile</span>`);
  }
  // The firm's own page for this person, and their LinkedIn. Both open in a
  // new tab -- a rep researching before a call should not lose the map.
  if (c.pu) rows.push(`<a class="contact-btn contact-btn-link" href="${esc(c.pu)}" target="_blank"
      rel="noopener noreferrer" data-contact="profile" data-advisor="${esc(p.id)}"
      title="${esc(c.pu)}">Profile ↗</a>`);
  if (c.li) rows.push(`<a class="contact-btn contact-btn-link" href="${esc(c.li)}" target="_blank"
      rel="noopener noreferrer" data-contact="linkedin" data-advisor="${esc(p.id)}"
      title="${esc(c.li)}">LinkedIn ↗</a>`);
  // Bail only when there is genuinely nothing to say. Testing the buttons,
  // title and owner alone hid the panel for anyone whose only fact was a team
  // and its assets -- which is exactly the record a rep wants before a call.
  const book = bookFor(p.id);
  const team = teamFor(c);
  if (!rows.length && !c.ti && !c.tn && !c.o && !team && !book) return "";

  // OWNERSHIP FIRST, and before the buttons. If this contact is already
  // somebody's relationship, that changes whether the rep should dial at all,
  // so it cannot sit below the fold as a footnote.
  //
  // Where the CRM names nobody, the TERRITORY is shown instead -- a different
  // and weaker claim, worded as such. "Assigned to" is not "has a relationship
  // with", and conflating them would put a warning on every card in the
  // country, which is the same as putting one on none of them.
  const terr = !c.o && territoryFor(p._state);
  const owner = c.o
    ? `<p class="contact-owner" title="EIC relationship owner from the CRM">
         &#9679; EIC relationship &mdash; owned by ${esc(c.o)}</p>`
    : terr
      ? `<p class="contact-owner contact-territory"
           title="Territory assignment derived from the advisor's state, not a recorded relationship">
           &#9673; ${esc(p._state)} &mdash; assigned to ${esc(terr.n)}</p>`
      : "";

  /* KEY CONTACT and DUE DILIGENCE.
   *
   * A star and a shield, both toggles rather than badges: the rep who learns
   * that this is the person who runs manager due diligence is the rep looking
   * at the card, and making them go elsewhere to record it means it does not
   * get recorded.
   *
   * Two separate marks because they are two separate facts. Often the same
   * person, not always -- so "both" has to show as both, which one combined
   * control could not do.
   */

  const practice = practiceFor(c);
  const roster = team || practice;
  const hasTeam = !!(team || c.tn || practice?.n);
  const teamIds = (roster?.m || []).map(m => String(m[0]));
  const teamAssets = hasTeam && teamIds.some(id => id !== String(p.id))
    ? teamBook([p.id, ...teamIds]) : null;
  let assets = "";
  const assetRows = [];
  if (hasTeam){
    const name = team?.n || c.tn || practice?.n || "Team";
    const count = roster?.sz || teamIds.length;
    const heading = esc(name) + (count > 1 ? " (" + count + ")" : "");
    assets = `<div class="contact-team">${teammateList(roster, p.id, heading)}</div>`;
  }

  if (teamAssets){
    const count = teamAssets.accounts;
    assetRows.push(contactProductRow("Team", teamAssets, teamAssets.total,
      `${count} account${count === 1 ? "" : "s"} across ${teamAssets.holders} member${teamAssets.holders === 1 ? "" : "s"} &middot; shared accounts counted once`));
  }
  if (book || teamAssets){
    const shared = book?.sh ? ` &middot; ${book.sh} of ${book.n} shared with teammates` : "";
    const hedge = book?.t === "review"
      ? `<span class="prod-warn" title="This advisor was matched to the CRM record on name, firm and location rather than a confirmed identifier. Check before quoting these figures.">&#9888;</span>`
      : "";
    const economic = book?.t === "high"
      ? ` &middot; inferred ACT economic link; contact identity is evaluated separately`
      : "";
    const note = book ? `${book.n} account${book.n === 1 ? "" : "s"}${shared}${economic}` : "No linked EIC accounts";
    const total = book ? teamBook([p.id])?.total : undefined;
    assetRows.push(contactProductRow(hasTeam ? "Individual" : "With EIC", book || {}, total, note, hedge));
  }
  assets += ContactActivityView.assets(assetRows, money, true);

  // A contact record that names a DIFFERENT firm than the SEC currently files
  // this person under is almost always a move. That is a prospecting signal,
  // not a data error, so it is surfaced rather than reconciled away. Only
  // shown when both firm CRDs are known -- an unknown firm is not a mismatch.
  const moved = c.fc && p.fc && String(c.fc) !== String(p.fc);
  // "contact record says CRD 6413" read like an ADVISOR crd. 6413 is LPL
  // Financial's FIRM crd, which is what c.fc holds -- so the line named a
  // number that has nothing to do with the person and invited the reader to
  // treat it as their identifier. Name the firm where we can, and say "firm
  // CRD" where we cannot.
  const firmName = (crd, fallbackName) => {
    if (fallbackName) return esc(fallbackName);
    const known = NAT_FIRM_BY_CRD && NAT_FIRM_BY_CRD.get(String(crd));
    return known && known[0] ? esc(known[0]) : `firm CRD ${esc(crd)}`;
  };
  const mover = moved
    ? `<p class="contact-moved" title="The contact record and the current SEC filing disagree on the firm">
         &#8644; Possible move &mdash; our record has them at
         <b>${firmName(c.fc, c.cn)}</b>, the SEC now files them at
         <b>${firmName(p.fc, p.f)}</b></p>`
    : "";

  /* The state the two sources disagree about.
   *
   * On an unconfirmed match this contradicts 42% of the time, and it is the
   * clearest evidence available that the record belongs to someone else. It was
   * invisible: the card showed an Atlanta address and a Virginia phone number
   * with nothing to connect the two facts.
   */
  const stateClash = c.cs && p._state && String(c.cs) !== String(p._state)
    ? `<p class="contact-clash">&#9888; Our contact record puts this person in
         <b>${esc(c.cs)}</b>, the mapped working location is <b>${esc(p._state)}</b>.
         ${unconfirmed ? "On an unconfirmed match that usually means the record belongs to a different person."
                       : "Worth checking which is current."}</p>`
    : "";

  // How we know this is them. `review` is SHOWN rather than hidden: a rep who
  // can see "we think this is them" decides better than one shown nothing,
  // and hiding it would quietly drop a third of the matched contacts.
  const unsure = c.t === "review";
  const source = "Source: " + (c.src || "Unknown")
    + (c.also?.length ? " (also " + c.also.join(", ") + ")" : "");
  const sourceInfo = ContactActivityView.hint("ⓘ",
    (unsure ? "Unconfirmed match. " : "") + source, "ca-source", "Data source");

  // Keep calling restrictions visible, even though the queue shortcut lives in More.
  const listActions = [];
  if (Dial.isDnc(p.id)) {
    const d = Dial.state.dnc.get(String(p.id)) || {};
    listActions.push(`<span class="contact-btn contact-btn-dnc"
      title="Firm-wide do-not-call${d.by ? " — added by " + esc(d.by) : ""}">&#9940; Do not call</span>`);
  } else if (unconfirmed) {
    listActions.push('<span class="contact-btn blocked">Identity needs review</span>');
  } else {
    listActions.push(`<button type="button" class="contact-btn contact-btn-queue" data-desk-list aria-haspopup="dialog">${deskIcon("add")}Add to List</button>`);
  }
  listActions.push(personActionButton(p.id, p.n, false));
  rows.push(`<span class="contact-list-actions">${listActions.join("")}</span>`);

  return `<div class="contact-panel${unsure ? " contact-panel-review" : ""}">
      <div class="ca-source-row">${owner}${sourceInfo}</div>
      <div class="contact-actions">${rows.join("")}</div>
      <div class="desk-contact-lines">
        ${c.wd ? `<div><svg aria-hidden="true"><use href="#icon-action-call"/></svg><span data-copy-value>${!unconfirmed && Dial.telHref(p.id,c.w) ? `<a data-contact="work" data-advisor="${esc(p.id)}" href="${esc(Dial.telHref(p.id,c.w+(c.wx?","+c.wx:"")))}">${esc(c.wd)}${c.wx?esc(" ext. "+c.wx):""}</a>` : esc(c.wd)}</span>
          <small title="${esc((PHONE_KIND[c.wk]||PHONE_KIND._).tip)}">${esc((PHONE_KIND[c.wk]||PHONE_KIND._).label)}</small>${deskCopy("work number")}</div>` : ""}
        ${c.cd ? `<div><svg aria-hidden="true"><use href="#icon-action-call"/></svg><span data-copy-value>${esc(c.cd)}</span><small>Mobile</small>${deskCopy("mobile number")}</div>` : ""}
        ${c.e ? `<div><svg aria-hidden="true"><use href="#icon-action-email"/></svg><span data-copy-value>${mailtoLink(c.e,emailConfirmed,p.id)}</span>${deskCopy("email address")}</div>` : ""}
      </div>
      ${assets ? `<div class="contact-assets">${assets}</div>` : ""}${stateClash}${mover}
      ${ContactActivityView.slot}
    </div>`;
}

function contactProductRow(label, book, total, note, warning = "") {
  const kind = label === "Team" ? "TEAM" : "INDIV.";
  const detail = label + ": " + (total > 0 ? exactMoney(total) : "No linked EIC assets")
    + (note ? " ? " + note.replaceAll("&middot;", "?") : "");
  return { label:kind, book, total, detail, warning };
}

let dialPurpose = "";

/* The purpose chips, one line, shared by the card and the dialer session.
 *
 * Chips rather than a <select>: this is a four-item choice made in the same
 * beat as the outcome, and a dropdown is two interactions and a closed list
 * the rep has to open before they can see what the options even are.
 *
 * Nothing is selected by default, and clicking the selected chip clears it.
 * The purpose becomes the Act! history subject -- firm-visible text in the
 * CRM's Title column -- so a rep who is unsure must be able to leave it blank
 * rather than pick the least wrong one. A guess there reads as a fact.
 */
function purposeRow(scope, chosen){
  return `<div class="purpose" data-purpose-scope="${scope}"
      role="group" aria-label="Why this call">
    ${Dial.PURPOSES.map(p => `<button type="button" data-purpose="${p.key}"
      class="${chosen === p.key ? "on" : ""}"
      aria-pressed="${chosen === p.key}">${esc(p.label)}</button>`).join("")}
  </div>`;
}

// Repainted in place rather than via a re-render: rebuilding the panel would
// also rebuild the note textarea and take the cursor out of it mid-sentence.
document.addEventListener("click", e => {
  const chip = e.target.closest("[data-purpose]");
  if (!chip) return;
  const scope = chip.closest("[data-purpose-scope]").dataset.purposeScope;
  const key = chip.dataset.purpose;
  const now = dialPurpose === key ? "" : key;
  dialPurpose = now;
  [...chip.parentElement.children].forEach(b => {
    const on = b.dataset.purpose === now;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
  });
  // The Email button's draft is built from this choice. The panel is
  // deliberately NOT re-rendered here -- that would take the cursor out of the
  // note the rep may be mid-sentence in -- so the one thing the choice changes
  // is updated by hand.
  const root = scope === "card"
    ? chip.closest(".contact-panel") : document.getElementById("dialerSession");
  const mail = root && root.querySelector('[data-contact="email"], [data-dial="mailed"]');
  if (mail) {
    const id = mail.dataset.advisor || mail.dataset.crd;
    const item = scope === "dial" ? Dial.current() : (id ? dialSnapshot(id) : null);
    if (item) {
      mail.href = "#";
      mail.innerHTML = "&#9993; Email"
        + (now ? " (" + esc(Dial.purposeLabel(now)) + ")" : "");
    }
  }
});

// ---- pin badges ----
// A rep planning a territory should not have to click a pin to learn whether
// it is actionable. These answer three questions at a glance: can I reach this
// person, do we already own the relationship, and is there an asset figure.
function contactMarks(advisorId){
  const c = contactFor(advisorId);
  return {
    reach: c ? (c.e ? 1 : 0) + (c.w || c.c ? 1 : 0) : 0, // 0, 1 or 2 ways in
    owned: !!(c && c.o),
    assets: SUPPORT.act === "ready" && !!bookFor(advisorId),
  };
}
function contactDots(advisorId, includeOwner=true){
  const m = contactMarks(advisorId);
  const owned = includeOwner && m.owned;
  if (!m.reach && !owned && !m.assets) return "";
  const bits = [];
  // Glyphs, not colour alone -- these have to survive a colourblind reader and
  // a 6px dot on a busy basemap.
  if (m.reach) bits.push(`<span class="pin-dot pin-dot-reach" title="${m.reach === 2
      ? "Email and phone on file" : "One contact method on file"}">${m.reach === 2 ? "●" : "◐"}</span>`);
  if (owned) bits.push(`<span class="pin-dot pin-dot-owned" title="Existing EIC relationship">◆</span>`);
  if (m.assets) bits.push(`<span class="pin-dot pin-dot-assets" title="Asset figure on file">$</span>`);
  return `<span class="pin-dots">${bits.join("")}</span>`;
}

document.addEventListener("click", e => {
  const btn = e.target.closest("[data-contact]");
  if (!btn) return;
  if (btn.dataset.contact === "work" || btn.dataset.contact === "cell") {
    if (Dial.isDnc(btn.dataset.advisor)) { e.preventDefault(); return; }
    ContactActivityView.dial(btn.closest(".contact-panel"), btn.getAttribute("href")?.replace(/^tel:/, ""));
    return;
  }
  logContact(btn.dataset.advisor, btn.dataset.contact,
             document.getElementById("firmOverviewName")?.textContent || "");
});

/* ============================ the dialer ================================= *
 * Desktop half of the call queue. Shares dial.js with the field view, so the
 * outcome vocabulary, the do-not-call suppression and the queue itself are one
 * definition rather than two that drift.
 *
 * The difference from the phone is the NOTE FIELD, and it is deliberate: this
 * is where a rep sits down for ninety minutes and can type. The field view
 * offers six buttons and no free text, because the alternative is someone
 * typing at a wheel.
 *
 * There is no call timer and no "in progress" state, for the same reason as on
 * the phone: the browser is never told whether a call connected, so any such
 * display would be invented.
 * ========================================================================= */
const dialReminders=new Map();
document.addEventListener("change",e=>{
  if(e.target.id==="dialReminder" && Dial.current())dialReminders.set(Dial.current().crd,e.target.value);
});
const DIAL_NOTE_KEY = "advisorMap.dialNote.v1";
let dialMenuOpen = false;
let dialSaving=false,dialAttempt=null;
function dialGroups(items) {
  const groups = {all:items, remaining:[], worked:[], missed:[]};
  for (const item of items) {
    const result = Dial.lastOutcome(item.crd)?.disposition;
    groups[result ? "worked" : "remaining"].push(item);
    if (["voicemail","attempted","no-answer"].includes(result)) groups.missed.push(item);
  }
  return groups;
}
const dialProducts = [["ACV","All-Cap Value"],["LCV","Large-Cap Value"],["EICIX","EIC Value Fund"],["MCV","Mid-Cap Value"],["ETF","Exchange-traded fund"]];
const dialProductKey = cur => DIAL_NOTE_KEY + ":products:" + cur.crd;
function selectedDialProducts(cur) {
  const selected = (sessionStorage.getItem(dialProductKey(cur)) || "").split(",");
  return dialProducts.filter(([code]) => selected.includes(code)).map(([code]) => code);
}


// A queue entry is a snapshot, not a reference: the field view resolves people
// from geographic tiles and cannot open a record it has no tile for, so a list
// built here has to carry enough to dial from a phone in a car park.
function dialSnapshot(id, feature){
  if (ActAddresses.isContactKey(id)) {
    const contact = ActAddresses.current(id);
    if (contact) return ActAddresses.snapshot(contact);
  }
  const c = contactFor(id);
  const f = feature === undefined ? ALL.find(x => String(x.properties.id) === String(id)) : feature;
  const p = f ? f.properties : null;
  return {
    crd: String(id),
    name: advisorDisplayName(id, p && p.n) || `CRD ${id}`,
    firm: (c && c.cn) || (p && p.f) || "",
    phone: (c && c.w) ? c.w + (c.wx ? "," + c.wx : "") : "",
    phoneKind: (c && c.wk) || "",
    city: (p && p.c) || "",
    /* The OFFICE state, not the first state they are registered in.
     *
     * The old implementation paired the first licensed state with p.c, the
     * office city, and produced
     * combinations that do not exist: Mitchell Gentry, whose filed address is
     * 1776 Peachtree Street NW, showed as "Atlanta, TX" because Texas is the
     * only state he is registered in.
     *
     * It was wrong for 89,991 of 418,916 advisors -- 21.5% -- and wrong in the
     * most misleading way available, since a plausible city/state pair invites
     * no suspicion. _state is the state file the pin was loaded from, which is
     * the office location by construction.
     */
    /* STILL ONLY _state, and deliberately.
     *
     * I briefly added `|| c.cs` here so an advisor queued from outside the
     * loaded scope carried somewhere to switch the map to. That is the wrong
     * place for it: c.cs is the CRM's state, not the office location, and
     * pairing it with the office city stored above is precisely the
     * "Atlanta, TX" failure this comment already warns about. The audit check
     * caught it.
     *
     * The scope fallback lives at the point of USE instead -- see
     * openAdvisorAnywhere() -- where it decides which map to load and never
     * becomes part of the stored record. */
    state: (p && p._state) || "",
    email: (c && c.e) || "",
    // Carried on the queue entry so the dialer, which shows only a name and a
    // number, still knows the match was never confirmed.
    unconfirmed: !!(c && c.t === "review"),
    identityApproved: !!(c && (c.t === "confirmed" || c.t === "high")),
    contactTier: (c && c.t) || "",
    contactSource: (c && c.src) || "",
    emailConfirmed: !!(c && Dial.tierCanEmail(c.t, c.src)),
    emailEligibilityKnown: true,
    emailTierKey: Dial.emailTierKey(),
    contactRouteVersion: DATA_VERSION,
  };
}

let desktopRouteReconcile = null;
function reconcileDesktopDialRoutes(refreshAct = false){
  if (!CONTACTS_READY || !Dial.state.ready) return Promise.resolve(false);
  if (!Dial.state.items.some((item) =>
      (refreshAct && ActAddresses.isContactKey(item.crd))
      || item.contactRouteVersion !== DATA_VERSION
      // The rule that decided this proof, not just the data behind it. Without
      // it, widening who may be emailed reached new lists only: every saved
      // item still matched the current data build, so nothing looked stale and
      // a rep's existing lists kept an answer from a rule we no longer apply.
      || item.emailTierKey !== Dial.emailTierKey()
      || item.emailEligibilityKnown !== true
      || (item.identityApproved !== true && !item.routeIssue)))
    return Promise.resolve(false);
  if (desktopRouteReconcile) return desktopRouteReconcile;
  desktopRouteReconcile = (async () => {
    await ActAddresses.loadListContacts(Dial.state.items);
    return Dial.reconcileRoutes(saved =>
      (contactFor(saved.crd) || ActAddresses.current(saved.crd)) ? dialSnapshot(saved.crd) : null);
  })()
    .finally(() => { desktopRouteReconcile = null; });
  return desktopRouteReconcile;
}

// The email composer receives the same server-synced contact snapshots as the dialer.
// It never accepts a client-supplied mailbox identity; this only supplies recipients.
/* The advisor's practice-mates, with addresses, for "CC the teammates".
 *
 * Supplied by the CLIENT because contacts.json is a static asset the API never
 * loads -- so the server treats this as a hint and re-checks every address for
 * shape, suppression and duplication before it reaches a draft.
 *
 * Only people with an address on file, and never the advisor themselves.
 */
function teammatesOf(crd){
  const c = contactFor(crd);
  const practice = c && practiceFor(c);
  if (!practice || !practice.m) return [];
  const out = [];
  for (const [id] of practice.m) {
    if (String(id) === String(crd)) continue;
    const mate = contactFor(id);
    // Review-tier practice members are evidence for a human, not authorized
    // recipients. The server enforces this too; filtering here prevents the UI
    // from offering a choice it will correctly refuse.
    if (mate && mate.e && Dial.tierCanEmail(mate.t, mate.src))
      out.push({ crd: String(id), name: advisorDisplayName(id), email: mate.e });
  }
  return out;
}
const teammateEmails = (crd) => teammatesOf(crd).map(t => t.email);

/* THE GREETING, from the CRM's own Dear field.
 *
 * {{first_name}} was rendered by splitting the display name, so Christopher
 * Tolman -- "Chris" in the Dear field of his own Act! record, and "Chris" to
 * everybody at UBS -- was greeted as Christopher on every email.
 *
 * Sent as firstName because email-core.mergeValues() already prefers
 * recipient.firstName over splitting the name; nothing on the server changes.
 * Absent for roster-sourced advisors, where the old behaviour is still right.
 */
const greetingFor = (crd) => {
  const c = contactFor(crd);
  return (c && c.sal) || "";
};
// Product ownership is only a routing hint for firm-specific commentary. EICIX
// follows the All-Cap strategy; Mid-Cap is neither ACV nor LCV. The API accepts
// only these two flags, and only Raymond James varies material from them.
const materialStrategiesFor = (crd) => {
  const book = bookFor(crd), out = [];
  if (!book) return out;
  if (Number(book.acv || 0) > 0 || Number(book.mf || 0) > 0) out.push("acv");
  if (Number(book.lcv || 0) > 0) out.push("lcv");
  return out;
};

window.AdvisorEmailData = {
  recipientFor: (id) => {
    const contact = ActAddresses.current(id);
    const snap = contact ? ActAddresses.emailRecipient(contact) : dialSnapshot(id);
    if (!snap) return null;
    id = snap.crd;
    return !snap.emailConfirmed ? null : { ...snap, firstName: snap.firstName || greetingFor(id),
      materialStrategies: materialStrategiesFor(id),
      teammates: teammateEmails(id), teammatesFull: teammatesOf(id) };
  },
  list: async () => {
    // A cancelled background scope load is not a failed identity check.
    // Join it first; if it was aborted, start a foreground load once.
    try { await loadContacts(); }
    catch (error){
      if (error.name !== "AbortError") throw error;
      await loadContacts();
    }
    if (!CONTACTS_READY)
      throw new Error("Contact data is unavailable. Please click Email list again to retry loading. No recipients have been excluded.");
    try { await reconcileDesktopDialRoutes(true); }
    catch {
      throw new Error("The saved list could not be refreshed. Please click Email list again to retry. No recipients have been excluded.");
    }
    const items = Dial.state.items;
    const currentAct = new Map(items.map(item => [String(item.crd), ActAddresses.current(item.crd)]));
    return prepareListEmail({items, id:Dial.state.listId, name:Dial.state.listName}, null, currentAct);
  },
};


/* The office state, preferring live data over the stored snapshot.
 *
 * Queue entries are snapshots taken when somebody was added to a list, and the
 * snapshots written before the registration-state bug was fixed still carry the
 * wrong value -- Mitchell Gentry sits at 1776 Peachtree Street and his saved
 * entry says TX, because Texas is the only state he is licensed in.
 *
 * Correcting the writer fixed new entries and left every existing list wrong.
 * Reading through to the pin data repairs them on sight, without asking anybody
 * to rebuild a list they have already made.
 */
function liveState(it){
  // Same lookup dialSnapshot uses. ALL only holds the loaded scope, so a queue
  // entry from another state simply keeps its stored value rather than losing
  // one -- which is the right failure: stale beats blank.
  const f = it && it.crd != null
    ? ALL.find((x) => String(x.properties.id) === String(it.crd)) : null;
  const live = f && f.properties && f.properties._state;
  // Saved calling-list snapshots can predate a roster-backed territory move.
  // The rebuilt advisor index is the same working-location source as the map
  // and can correct an out-of-scope entry without loading another state shard.
  const indexed = it && it.crd != null ? advisorRow(it.crd) : null;
  return live || (indexed && indexed[3]) || (it && it.state) || "";
}

function dialKindLabel(kind){
  return kind === "direct" ? "Direct" : kind === "extension" ? "Extension"
       : kind ? "Office" : "";
}

let dialError = "";
let dialHistory = { crd: "", text: "" };
let standingCleanup = null;

// Which standing flag a REAL list corresponds to, by name, or "" for an
// ordinary list the rep made themselves.
const ROLE_META = {
  key: { label: "Key People", singular: "Key Person", symbol: "&#128273;" },
  dd: { label: "Research", singular: "Research", symbol: "&#128269;" },
  scheduler: { label: "Schedulers", singular: "Scheduler", symbol: "&#128197;" },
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
 * The list is materialised: openFlagList() writes the flagged people into a
 * real call list, so it is a snapshot, not a live view. Clearing the star
 * changed the flag and left the person sitting in the open queue -- with a Call
 * button beside them -- until something happened to rebuild it. A rep who
 * unstars somebody has just said "not this person", and the next number the
 * dialer serves must not be theirs.
 *
 * Only when the OPEN list is the matching standing list. Removing them from an
 * ordinary list the rep built by hand would be destroying work they did not ask
 * to undo -- their own list is theirs, whatever the flag says.
 */
async function dropFromStandingList(crd, kind, stillMine){
  if (stillMine) return false;
  if (standingKindOf(Dial.state.listId) !== kind) return false;
  if (!flaggedAdvisors(kind).length) {
    await Dial.deleteList(Dial.state.listId);
    return true;
  }
  if (!Dial.inQueue(crd)) return false;
  await Dial.remove(String(crd));
  return true;
}

function standingOption(kind, icon, label){
  const active = standingKindOf(Dial.state.listId) === kind;
  const n = active ? Dial.state.items.length : flaggedAdvisors(kind).length;
  if (!n && !active) return "";
  const selected = active ? " selected" : "";
  return `<option value="__${kind}"${selected}>${icon} ${label}${n ? ` (${n})` : ""}</option>`;
}

function renderDialer(){
  const S = Dial.state;
  const dock = document.getElementById("dialer");
  if (!dock) return;
  const n = S.items.length;
  const ordinaryLists = [...Dial.temporaryLists(), ...S.lists.filter((l) => !standingKindOf(l.id))];
  const activeStanding = standingKindOf(S.listId);
  if (activeStanding && !flaggedAdvisors(activeStanding).length && !standingCleanup) {
    standingCleanup = Dial.deleteList(S.listId)
      .catch((err) => { dialError = err.message || "The empty role list could not be retired."; })
      .finally(() => { standingCleanup = null; renderDialer(); });
  }
  // The dock survives an EMPTY list as long as another list exists. It used to
  // hide whenever the open list had nobody in it, which meant creating a new
  // list made the whole dock vanish -- taking the list picker with it, so there
  // was no way back to the list you had just spent ten minutes filling.
  /* The dock also survives on FLAGS ALONE.
   *
   * It hid whenever the open list was empty and there was no second list --
   * and the dock carries the only route to the list manager and, now, to the
   * two standing lists in the picker. So a rep who starred somebody and was
   * not mid-session had no way to reach their own Key contacts at all: the
   * list existed, was correct, and was unreachable. That is how this feature
   * came to look like it had never been built. */
  const standing = Object.keys(ROLE_META).reduce((n, kind) => n + flaggedAdvisors(kind).length, 0);
  dock.hidden = !n && !ordinaryLists.some(list=>list.id!==S.listId) && !S.problem && !standing;
  if (dock.hidden) { dialMenuOpen = false; return; }

  const bar = document.getElementById("dialerBar");
  const cur = Dial.current();
  const noteActive=document.activeElement?.id==="dialNote"?document.activeElement:null;
  const p = Dial.progress();
  const finished = n > 0 && p.left === 0;
  bar.innerHTML = S.problem
    ? `<span class="dial-problem" title="${esc(S.problem)}">&#9888; Call logging unavailable</span>`
    : `<div class="dial-row dial-row-top">`
      + `<div class="dial-queue-picker">
           <div class="dial-queue-label"><b>Call queue</b>
             <button type="button" class="dial-count" data-dial="toggle-queue" aria-controls="dialerQueue" aria-expanded="${!document.getElementById("dialerQueue").hidden}" title="View progress by advisor">${p.done.toLocaleString()} of ${n.toLocaleString()} completed ▾</button>
             ${!S.running && Dial.queueInProgress() ? '<span class="dial-paused">Paused</span>' : ""}
           </div>
           ${cur ? `<strong class="dial-current-list">${esc(S.listName)}</strong>` : ""}
           <select class="dial-list" ${cur ? "hidden" : ""} data-dial="pick" aria-label="Call queue list" title="${esc(S.listName)}">`
        + (!activeStanding && !ordinaryLists.some(list => list.id === S.listId)
          ? `<option value="${esc(S.listId)}" selected>${esc(S.listName)}</option>` : "")
        + ordinaryLists.map(l => `<option value="${esc(l.id)}"${l.id === S.listId ? " selected" : ""}>`
            + `${esc(l.name)} (${l.count})</option>`).join("")
        /* The standing entries BUILD the list; they are not a second copy of it.
         *
         * openFlagList() materialises a real list called "Key contacts", so
         * after the first use that list is in S.lists and the picker showed
         * BOTH -- and selecting the synthetic one made the <select> jump to the
         * real one, which reads as landing on a different list entirely. The
         * queue was right the whole time; the control was lying about it.
         *
         * So the synthetic entry appears only until the real list exists. From
         * then on there is exactly one row for it, and the list manager's ★ row
         * is what rebuilds it from the flags. */
        + Object.entries(ROLE_META).map(([kind, meta]) =>
            standingOption(kind, meta.symbol, meta.label)).join("")
        + `</select></div>`
      + (cur ? '<button type="button" class="dial-btn ghost" data-dial="pause">Pause</button>' : "")
      + `</div><progress aria-label="Call progress" value="${p.done}" max="${n||1}"></progress>`
      + (cur ? "" : `<div class="dial-row dial-row-actions">
        <button type="button" class="dial-btn primary" data-dial="${finished?"cycle":"start"}"${n?"":" disabled"}>
          <svg aria-hidden="true"><use href="#icon-action-call"/></svg>${finished ? "Start pass "+(S.cycle+1) : p.done ? "Continue calling" : "Start calling"}</button>
        <button type="button" class="dial-btn ghost" data-dial="email-options" aria-controls="dialerMenu" aria-expanded="${dialMenuOpen}"${n?"":" disabled"}>
          <svg aria-hidden="true"><use href="#icon-action-email"/></svg>Email list ▾</button>
        </div>`);

  const menu = document.getElementById("dialerMenu");
  const qWrap = document.getElementById("dialerQueue");
  if (cur || S.problem || !n) dialMenuOpen=false;
  menu.hidden = !dialMenuOpen;
  if (dialMenuOpen) {
    const groups = dialGroups(S.items);
    menu.innerHTML = `<div class="dial-menu-head">Choose recipients · Pass ${S.cycle}</div>`
      + Object.entries({all:"Entire list",remaining:"Remaining",worked:"Already worked",missed:"Voicemail or no answer"})
        .map(([key,label])=>`<button type="button" data-dial="email-group" data-group="${key}" ${groups[key].length?"":"disabled"}>${label}<b>${groups[key].length}</b></button>`).join("");
  }
  if (S.problem || dialMenuOpen || !n) qWrap.hidden=true;
  if (!qWrap.hidden) {
    qWrap.innerHTML = `<ol class="dial-queue">${S.items.map((it,i)=>{
      const result=Dial.lastOutcome(it.crd);
      return `<li class="${i===S.cursor && cur?"current":""}"><span class="dial-li-main"><b>${esc(it.name)}</b>
        <small>${esc([it.firm,it.city].filter(Boolean).join(" · "))}</small></span>
        <small>${result?esc(Dial.outcomeLabel(result.disposition)):"Remaining"}</small></li>`;
    }).join("")}</ol>`;
  }

  const sess = document.getElementById("dialerSession");
  dock.classList.toggle("map-calling",!!cur);
  sess.hidden = !cur;
  if (!cur) return;

  const nxt = S.items[S.items.findIndex((it, i) => i > S.cursor && !Dial.isDone(it.crd) && !Dial.isDnc(it.crd))];
  const kind = dialKindLabel(cur.phoneKind);
  // Preserved across re-renders: a rep typing a note while the panel repaints
  // for an unrelated reason must not lose it.
  const note = sessionStorage.getItem(DIAL_NOTE_KEY + ":" + cur.crd) || "";
  // Only set once the rep has come back to somebody, so it reads as context
  // rather than as a running commentary on their own last click.
  const priorOutcome = Dial.lastOutcome(cur.crd);

  sess.innerHTML = `
    <div class="dial-sess-head">
      ${Dial.canBack() ? `<button type="button" class="dial-open" data-dial="back"
        title="Back to the previous call — corrects, never un-logs">&lsaquo; Back</button>` : ""}
      <span class="dial-pos">${Math.min(p.done + 1, S.items.length)} of ${S.items.length}${
        S.cycle > 1 ? ` &middot; pass ${S.cycle}` : ""}</span>
      <button type="button" class="dial-open" data-dial="open" data-crd="${esc(cur.crd)}"
        title="Open this advisor on the map">Show on map</button>
    </div>
    ${priorOutcome ? `<p class="dial-prior">You logged
      <b>${esc(Dial.outcomeLabel(priorOutcome.disposition))}</b> here.
      Logging another records a correction.</p>` : ""}
    <h3 class="dial-name">${esc(cur.name)}${personActionButton(cur.crd, cur.name)}</h3>
    <p class="dial-sub">${esc([cur.firm, [cur.city, cur.state].filter(Boolean).join(", ")]
        .filter(Boolean).join(" · "))}</p>
    ${cur.email ? `<p class="dial-mail">${mailtoLink(cur.email,
      Dial.emailRouteStatus(cur).ok, cur.crd)}</p>` : ""}
    <p class="dial-hist" id="dialHist">${dialHistory.crd === cur.crd ? dialHistory.text : ""}</p>
    <div class="dial-acts">
      ${!cur.phone ? `<span class="dial-nonum">No number on file</span>`
        : Dial.isDnc(cur.crd)
          ? `<span class="dial-nonum">&#9940; Do not call — log Skip to move on</span>`
          : !Dial.routeStatus(cur).ok
            ? `<span class="dial-nonum">Current contact details must be verified; log Skip to move on</span>`
            : `<a class="dial-btn primary" href="${esc(Dial.telHref(cur.crd, cur.phone, cur))}"
          data-dial="dialled" data-crd="${esc(cur.crd)}">&#9742; Call${kind ? " (" + kind + ")" : ""}</a>`}
      ${cur.email && Dial.emailRouteStatus(cur).ok ? `<a class="dial-btn ghost"
          href="#"
          data-dial="mailed" data-crd="${esc(cur.crd)}">&#9993; Email${
            dialPurpose ? " (" + esc(Dial.purposeLabel(dialPurpose)) + ")" : ""}</a>` : ""}
    </div>
    <details class="dial-context"><summary>Relationship and activity ${advisorSignals(cur.crd)}</summary><div data-dial-context></div></details>
    <div class="dial-products" role="group" aria-label="Products discussed"><span>Products</span>
      ${dialProducts.map(([code,title])=>`<button type="button" data-dial="product" title="${title}" aria-pressed="${selectedDialProducts(cur).includes(code)}">${code}</button>`).join("")}
    </div>
    <label class="queue-reminder">Follow up <select id="dialReminder">
      ${[["","None"],["0","Today"],["1","Tomorrow"],["7","In one week"],["14","In two weeks"],["30","In 30 days"]].map(([days,label])=>`<option value="${days}" ${dialReminders.get(cur.crd)===days?"selected":""}>${label}</option>`).join("")}
    </select></label>
    <textarea id="dialNote" data-advisor="${esc(cur.crd)}" aria-label="Call note" class="dial-note" rows="2" maxlength="4000"
      placeholder="Notes — saved with the outcome">${esc(note)}</textarea>
    <div class="dial-outcomes">
      <button type="button" data-dial="outcome" data-outcome="connected">Connected · Save</button>
      <button type="button" data-dial="outcome" data-outcome="voicemail">Voicemail</button>
      <button type="button" data-dial="outcome" data-outcome="attempted">No answer</button>
      <button type="button" data-dial="outcome" data-outcome="skipped" class="dial-skip">Skip</button>
    </div>
    <details class="dial-more"><summary>More options</summary>
      <div class="dial-outcomes">${Dial.OUTCOMES.filter(o=>o.grave || o.key==="wrong-number").map(o=>
        `<button type="button" data-dial="outcome" data-outcome="${o.key}" class="grave">${esc(o.key==="wrong-number"?"Wrong number":o.label)}</button>`).join("")}</div>
    </details>
    <div class="dial-foot">
      <span class="dial-next">${nxt ? "Next: " + esc(nxt.name) : "Last one"}</span>
    </div>
    <div class="dial-auto">
      <label class="dial-auto-row">
        <input type="checkbox" data-dial="auto-on"${S.auto.on ? " checked" : ""}>
        <span>Auto-dial the next call</span>
      </label>
      ${S.auto.on ? `<div class="dial-auto-opts">
        <label>after
          <input type="number" data-dial="auto-delay" min="${Dial.AUTO_MIN}"
                 max="${Dial.AUTO_MAX}" value="${S.auto.delay}"> s</label>
        <label><input type="checkbox" data-dial="auto-announce"${S.auto.announce ? " checked" : ""}>
          say the name first</label>
      </div>` : ""}
    </div>
    ${S.pending ? `<p class="dial-countdown">
        Calling <b>${esc(S.pending.name)}</b> in ${S.pending.left}s
        <button type="button" data-dial="auto-cancel">Cancel</button></p>` : ""}
    ${dialError ? `<p class="dial-err">${esc(dialError)}</p>` : ""}`;

  if(noteActive && noteActive.dataset.advisor===String(cur.crd) && !dialSaving){
    const nextNote=sess.querySelector("#dialNote");nextNote.focus({preventScroll:true});
    nextNote.setSelectionRange(noteActive.selectionStart,noteActive.selectionEnd);
  }
  if(dialSaving){
    sess.querySelectorAll("textarea, button").forEach(node=>node.disabled=true);
    sess.querySelector(".dial-next").textContent="Saving outcome…";
  }
  if (dialHistory.crd !== cur.crd) loadDialHistory(cur.crd);
}

// "Has anyone here already spoken to them?" -- across every user, which is the
// question a per-browser log could never answer. Fetched after paint; its
// absence is not an error.
document.addEventListener("toggle",event=>{
  if (!event.target.matches?.(".dial-context[open]")) return;
  const cur=Dial.current(), slot=event.target.querySelector("[data-dial-context]");
  if (!cur || slot.childElementCount) return;
  const book=teamBook([cur.crd]);
  const assets=book ? ContactActivityView.assets([contactProductRow("Individual",book,book.total,"Individual EIC assets")],money,true) : "";
  slot.innerHTML=assets+ContactActivityView.slot;
  ContactActivityView.mount(slot.querySelector("[data-contact-activity]"),{crd:cur.crd,name:cur.name,inline:true,historyOnly:true});
},true);

function loadDialHistory(crd){
  dialHistory = { crd, text: "" };
  Dial.history(crd, 5).then(events => {
    if (dialHistory.crd !== crd || !events.length) return;
    const last = events[0];
    dialHistory.text = `<b>${events.length}</b> previous `
      + `${events.length === 1 ? "contact" : "contacts"} logged · last `
      + `${esc(shortDate(last.at))} by ${esc(last.who || "someone")}`
      + (last.disposition ? ` (${esc(Dial.outcomeLabel(last.disposition))})` : "");
    const el = document.getElementById("dialHist");
    if (el) el.innerHTML = dialHistory.text;
  }).catch(() => {});
}

// Hands the placing of the call back to this view, because the tel: anchor
// lives here. A blocked navigation simply leaves the button for the rep.
function armAutoDial(){
  const nxt = Dial.current();
  if (!nxt) return;
  Dial.armAuto(nxt, () => {
    if (Dial.current()?.crd!==nxt.crd || dialSaving || listsBack || setBack ||
        document.querySelector('dialog[open],#emailComposerBack:not([hidden])')) return;
    const a = document.querySelector('#dialerSession [data-dial="dialled"]');
    if (a) a.click();
  });
}

// The one place on this page that refuses to carry on when a write fails.
// Nothing advances until the server has the record.
async function recordDialOutcome(disposition){
  const cur = Dial.current();
  if (!cur || dialSaving) return;
  if (navigator.onLine===false)return showNotice("Offline. Your note is still here. Reconnect before saving.");
  if (!Dial.confirmGrave(disposition, cur)) return;
  const noteEl = document.getElementById("dialNote");
  const products=selectedDialProducts(cur);
  const note = noteEl?.value.trim() || "";
  const listId=Dial.state.listId;
  const offset=dialReminders.get(cur.crd);
  const day=new Date();
  if (offset) {day.setDate(day.getDate()+Number(offset));day.setHours(0,0,0,0);}
  const remindAt=offset && !["do-not-call","skipped"].includes(disposition)?day.toISOString():"";
  const key=JSON.stringify([listId,cur.crd,disposition,note,products,dialPurpose,remindAt]);
  if(dialAttempt?.key!==key)dialAttempt={key,id:crypto.randomUUID()};
  let logged=false;
  dialSaving=true;
  if(Dial.state.pending)Dial.cancelAuto();
  renderDialer();
  try {
    const res = await Dial.log({ ...cur, disposition, note, products, remindAt, purpose: dialPurpose,
                                 kind: "outcome", listRun: Dial.currentListRun(),
                                 activityId:disposition==="skipped"?"":dialAttempt.id });
    logged=true;
    dialReminders.delete(cur.crd);
    dialAttempt=null;
    // Not an error -- the outcome IS saved -- but the rep must not be left
    // believing the CRM has it when it does not. Empty in the ordinary case.
    dialError = Dial.actNotice(res.act);
    sessionStorage.removeItem(DIAL_NOTE_KEY + ":" + cur.crd);
    sessionStorage.removeItem(dialProductKey(cur));
    dialPurpose = "";
    // Three different ways to leave this person, and each already positions the
    // cursor differently:
    //   do-not-call  removed them, so the cursor is on the next one already
    //   call back    moved them to the end, same effect
    //   anything else  they stay put, so the cursor has to move
    if(listId!==Dial.state.listId || (!res.removedCurrent && cur.crd!==Dial.current()?.crd))return;
    if (Dial.REQUEUE.has(disposition)) await Dial.requeue(cur.crd);
    else if (!res.removedCurrent) await Dial.advance();
    dialHistory = { crd: "", text: "" };
    if (["connected","voicemail","attempted"].includes(disposition)) armAutoDial();
  } catch (err) {
    dialError = logged ? "Saved. Pause and resume the queue to continue. Don’t log this call again." :
      err.message+" Check activity before retrying.";
  } finally {
    dialSaving=false;
    renderDialer();
  }
}

/* ---- bulk add ------------------------------------------------------------
 * One predicate for "what am I looking at", shared with the CSV export that
 * used to sit in this slot: advisors passing the current filters, inside the
 * viewport, deduped by CRD. Two definitions of "current selection" would
 * eventually disagree, and the disagreement would be silent.
 */
let mapListFilter = null;
// A directory snapshot intersects the map filters and never mutates saved lists.
let directoryIds = null;
function setDirectoryIds(ids){
  directoryIds=ids;
  activityOptionCache.clear();
}

async function filterMapByList(id, ownerId, snapshot){
  const saved = snapshot || await Dial.readList(id, ownerId);
  const items = saved.items || [];
  if (!items.length) throw new Error("This list is empty.");
  const actContacts = await ActAddresses.loadListContacts(items);
  if (scope === "US") {
    const states = items.map(item => item.state).filter(state => STATE_NAMES[state]);
    const target = states[0] && locationScope(states[0]);
    if (!target) throw new Error("Choose a state or sales territory to view this list on the map.");
    const result = await switchScope(target);
    if (result.status !== "applied") throw new Error("The list's map area could not be loaded.");
  }
  selectsOnly = false;
  syncTargetingUI();
  actContactMarker?.remove();
  actContactMarker = null;
  if (directoryIds) setDirectoryIds(null);
  mapListFilter = { id, name:saved.name, ownerId, ids:new Set(items.map(item => String(item.crd))), actContacts };
  closeListManager();
  redraw();
  if (!visibleListActContacts().length)
    reportFilterReach("No members of this list have pins in the current area.", saved.name);
}

const mapSelectedIds = new Set();

function mapListScopes(selected = mapSelectedIds){
  const bounds = map.getBounds();
  const inView = new Set();
  const matches = new Set();
  if (scope !== "US") {
    for (const feature of ALL) {
      const p = feature.properties;
      if (!passesFilters(p)) continue;
      const id = String(p.id);
      matches.add(id);
      const coordinates = feature.geometry?.coordinates;
      if (coordinates && bounds.contains([coordinates[1], coordinates[0]])) inView.add(id);
    }
    for (const contact of matchingActContacts()) {
      matches.add(contact.contactKey);
      if (contact.coordinates && bounds.contains(contact.coordinates)) inView.add(contact.contactKey);
    }
  }
  return { selected:[...selected].map(String), inView:[...inView], matches:[...matches] };
}

function callableContact(item){
  return item.phone && !item.unconfirmed && !Dial.isDnc(item.crd) && Dial.routeStatus(item).ok;
}

async function mobileTerritoryReview(items,action){
  if(items.length<2||!matchMedia("(max-width:760px)").matches)return items;
  if(!SALES_TERRITORY)await loadTerritories();
  if(!ME)ME=await Dial.whoAmI().catch(()=>null);
  if(!ME?.userDetails||!SALES_TERRITORY)return items;
  const personal=Dial.territoryGuide(SALES_TERRITORY,ME);
  const guide=personal.own?personal:Dial.territoryGuide(SALES_TERRITORY,ME,listOwners.length?listOwners:await Dial.listOwners().catch(()=>[]));
  const keep=await guide.review(items,action,item=>{
    const key=String(item.crd||item.contactId);
    const act=ActAddresses.isContactKey(key)&&ActAddresses.current(key);
    return {owner:act?.owner||contactFor(key)?.o,state:act?.primary?.state||item.state};
  });
  return action==="email"?Dial.territoryRecipients(items,keep):keep;
}

async function openMapOutreach(channel){
  if (document.querySelector(".map-list-action[open]")) return;
  if (listWorkspace?.owner) return showNotice("Return to your own lists to start outreach from the map.");
  const calling = channel === "call";
  if (calling && (dialSaving || Dial.state.saving)) return showNotice("Finish saving the current call before switching queues.");
  if (Dial.state.pending) Dial.cancelAuto();
  const groups = mapListScopes();
  const origin = scopeLabel(scope);
  const host = document.createElement("dialog");
  host.className = "map-list-action ask";
  host.setAttribute("aria-labelledby","mapOutreachTitle");
  host.innerHTML = `<form method="dialog">
    <div class="lists-title"><h3 id="mapOutreachTitle">${calling ? "Call" : "Email"} advisors</h3></div>
    <label>Contacts<select class="ask-name" id="mapOutreachScope">
      ${[["inView","In map view"],["selected","Selected"],["matches","All matches"]]
        .filter(([key])=>key!=="selected" || groups.selected.length)
        .map(([key,label])=>`<option value="${key}">${label} · ${groups[key].length.toLocaleString()}</option>`).join("")}
    </select></label>
    <p role="status"></p>
    <p class="hint">${calling ? "Temporary queue in this tab. You choose when to dial." : "Review recipients and materials in the composer before sending."}</p>
    <div class="list-toolbar">
      <button type="submit" class="ask-btn primary" disabled>${calling ? "Start call queue" : "Review email"}</button>
      <button type="button" class="ask-btn ghost">Cancel</button>
    </div></form>`;
  const picker = host.querySelector("select");
  const status = host.querySelector('[role="status"]');
  const submit = host.querySelector('[type="submit"]');
  const cancel = host.querySelector('[type="button"]');
  let version = 0, prepared, starting = false;
  async function preview(){
    const check = ++version;
    prepared = null;
    submit.disabled = true;
    const ids = groups[picker.value];
    if (!ids.length || ids.length > Dial.MAX_QUEUE) {
      status.textContent = scope === "US" && !ids.length ? "Choose a state or sales territory first."
        : !ids.length ? "No contacts in this group." : `Narrow the group to ${Dial.MAX_QUEUE.toLocaleString()} contacts or fewer.`;
      return;
    }
    status.textContent = "Checking contact details…";
    try {
      await dialReady;
      if (calling && Dial.state.problem) throw new Error(Dial.state.problem);
      const {items,currentAct} = await loadActionContacts(ids);
      if (!host.open || check !== version) return;
      prepared = calling ? items.filter(callableContact) : prepareListEmail({items}, null, currentAct);
      const excluded = ids.length - prepared.length;
      status.textContent = `${prepared.length.toLocaleString()} of ${ids.length.toLocaleString()} ${calling ? "available to call" : "available for email review"}.`
        + (excluded ? ` ${excluded.toLocaleString()} excluded by contact or eligibility checks.` : "");
      submit.disabled = !prepared.length;
    } catch (error) {
      if (check === version) status.textContent = error.message || "Unable to check contacts.";
    }
  }
  picker.onchange = preview;
  cancel.onclick = () => host.close();
  host.onclose = () => host.remove();
  host.oncancel = event => { if (starting) event.preventDefault(); };
  host.onsubmit = async event => {
    event.preventDefault();
    if (starting || submit.disabled || !prepared?.length) return;
    starting = true;
    submit.disabled = picker.disabled = cancel.disabled = true;
    try {
      if (listWorkspace?.owner) throw new Error("Return to your own lists first.");
      const checked=await mobileTerritoryReview(prepared,calling?"call":"email");
      if(!checked||!host.open)return;
      if (calling) {
        if (!await Dial.confirmCallSwitch(undefined, {resumeCurrent:true})) { host.close(); return; }
        if (!checked.every(callableContact)) { await preview(); return; }
        const name = `${origin} · ${picker.selectedOptions[0].text.split(" · ")[0]} · Temporary ${Dial.temporaryLists().length + 1}`;
        if (!quickTarget && quickList()) quickTarget = {id:Dial.state.listId, members:new Set(Dial.state.items.map(item=>String(item.crd)))};
        if (!await Dial.startTemporaryQueue(checked, name)) throw new Error("No callable contacts remain.");
        closeListManager(false);
        renderDialer();
        host.close();
      } else {
        host.close();
        await openPreparedEmail(checked);
      }
    } catch (error) {
      if (host.open) status.textContent = error.message || "Unable to start outreach.";
      else showNotice(error.message || "Unable to open the composer.");
    } finally {
      starting = picker.disabled = cancel.disabled = false;
      submit.disabled = !prepared?.length;
    }
  };
  document.body.append(host);
  host.showModal();
  await preview();
}

async function openMapListAction(sourceList){
  const fixedSelection = !!sourceList;
  await dialReady;
  if (document.querySelector(".map-list-action[open]")) return;
  const groups = fixedSelection ? { selected:sourceList.items.map(item => String(item.crd)) } : mapListScopes();
  const owner = listWorkspace?.owner;
  const destinations = currentWorkspaceLists().filter(list => !standingKindOf(list.id));
  const dynamicProblem = fixedSelection ? "" : dynamicAudienceIssue();
  const definition = fixedSelection || owner || dynamicProblem ? null : captureAudienceDefinition();
  const host = document.createElement("dialog");
  host.className = "map-list-action ask";
  host.setAttribute("aria-labelledby", "mapListActionTitle");
  const scopes = fixedSelection ? [["selected","Selected"]]
    : [["selected","Selected"],["inView","In map view"],["matches","All matches"]];
  const origin = scopeLabel(scope);
  const suggested = (sourceList?.name || mapListFilter?.name || origin) + " shortlist";
  const dynamicName = origin + " prospects";
  let choice = fixedSelection ? "selected" : "inView";
  let preparing = false;
  host.innerHTML = `<form><div class="lists-title"><h3 id="mapListActionTitle">Add to List</h3>
    <button type="button" class="ask-btn ghost" data-map-list-action="close">Close</button></div>
    ${owner ? `<p>${esc(delegateName(owner.email))}’s lists</p>` : ""}
    <label>Save as<select class="ask-name" id="mapListMode">
      <option value="new">Create static list</option>
      <option value="existing"${destinations.length ? "" : " disabled"}>Add to existing list</option>
      ${owner || fixedSelection ? "" : '<option value="dynamic">Create dynamic list</option>'}
    </select></label>
    <label id="mapListScopeLabel">Contacts<select class="ask-name" id="mapListScope">
      <option value="">Choose which contacts</option>
      ${scopes.filter(([key]) => key !== "selected" || groups.selected.length)
        .map(([key,label]) => `<option value="${key}"${choice === key ? " selected" : ""}>${label} · ${groups[key].length.toLocaleString()}</option>`).join("")}
    </select></label>
    <p id="mapListCount" role="status"></p>
    <label id="mapListDestinationLabel" hidden>Destination<select class="ask-name" id="mapListDestination"><option value="">Choose an existing list</option>
      ${destinations.map(list => `<option value="${esc(list.id)}">${esc(list.name)} · ${list.count.toLocaleString()}${Dial.capacity(list.count,true)}</option>`).join("")}
    </select></label>
    <p id="mapListRules" hidden>Membership updates as contacts match the saved filters for ${esc(origin)}.</p>
    <label id="mapListNameLabel">List name<input class="ask-name" id="mapListName" maxlength="60" value="${esc(suggested.slice(0,60))}"></label>
    <label id="mapListDescriptionLabel" hidden>Description (optional)<input class="ask-name" id="mapListDescription" maxlength="300"></label>
    <div class="list-toolbar">
      <button type="submit" class="ask-btn primary" id="mapListSave"></button>
    </div><p id="mapListError" role="alert" hidden></p>
  </form>`;
  const mode = host.querySelector("#mapListMode");
  const scopeSelect = host.querySelector("#mapListScope");
  const dest = host.querySelector("#mapListDestination");
  const nameInput = host.querySelector("#mapListName");
  const save = host.querySelector("#mapListSave");
  const errorBox = host.querySelector("#mapListError");
  const update = () => {
    choice = scopeSelect.value;
    const dynamic = mode.value === "dynamic";
    const existing = mode.value === "existing";
    const count = groups[choice]?.length || 0;
    const noun = count === 1 ? "contact" : "contacts";
    const countText = choice === "inView"
      ? `${count.toLocaleString()} of ${groups.matches.length.toLocaleString()} contacts in map view`
      : choice ? `${count.toLocaleString()} ${choice === "selected" ? "selected" : "matching"} ${noun}` : "";
    const countAvailable = count > 0;
    host.querySelector("#mapListScopeLabel").hidden = dynamic || fixedSelection;
    host.querySelector("#mapListCount").hidden = dynamic || !countText;
    const room=existing ? Dial.MAX_QUEUE-(destinations.find(l=>l.id===dest.value)?.count||0) : Dial.MAX_QUEUE;
    const reviewSplit=!dynamic && count>room;
    host.querySelector("#mapListCount").textContent = countText + (reviewSplit
      ? " · Up to "+Dial.MAX_QUEUE.toLocaleString()+" per list. Review the split after duplicates and exclusions are removed." : "");
    host.querySelector("#mapListDestinationLabel").hidden = !existing;
    host.querySelector("#mapListRules").hidden = !dynamic || !definition;
    host.querySelector("#mapListNameLabel").hidden = existing || (dynamic && !definition);
    host.querySelector("#mapListDescriptionLabel").hidden = !dynamic || !definition;
    if (dynamic && nameInput.value === suggested.slice(0,60)) nameInput.value = dynamicName.slice(0,60);
    if (!dynamic && nameInput.value === dynamicName.slice(0,60)) nameInput.value = suggested.slice(0,60);
    save.textContent = dynamic ? "Create dynamic list"
      : reviewSplit ? "Review lists" : (existing ? "Add" : "Save") + (count ? ` ${count.toLocaleString()} ${noun}` : "");
    save.disabled = preparing || (dynamic ? !definition : !countAvailable || (existing && !dest.value));
    const issue = dynamic ? dynamicProblem : scope === "US" && !groups.selected.length ? "Choose a state or sales territory to add contacts." : "";
    errorBox.hidden = !issue;
    errorBox.textContent = issue;
  };
  const perform = async () => {
    if (preparing) return;
    const dynamic = mode.value === "dynamic";
    if (dynamic ? !definition : !groups[choice]?.length) return;
    const ids = dynamic ? [] : groups[choice].slice();
    const existing = mode.value === "existing";
    const destination = existing ? dest.value : "";
    if (existing && !destination) return;
    const name = nameInput.value.trim();
    if (!destination && !name) {
      errorBox.hidden = false; errorBox.textContent = "Enter a name for the new list."; return;
    }
    preparing = true;
    mode.disabled = scopeSelect.disabled = dest.disabled = true;
    update();
    try {
      if (dynamic) {
        const description = host.querySelector("#mapListDescription").value.trim();
        await saveDynamicList(name, description, definition);
        host.close();
        showNotice(`Created dynamic list “${name}”.`);
        return;
      }
      await dialReady;
      if (Dial.state.problem) throw new Error(Dial.state.problem);
      const { items } = await loadActionContacts(ids, sourceList?.items);
      const available = items.filter(item => !item.unconfirmed && !Dial.isDnc(item.crd));
      const skipped = items.length - available.length;
      if (!available.length) throw new Error("This group has no contacts that can be added.");
      if (skipped && !confirm(`Save ${available.length} of ${items.length} contacts? ${skipped} are suppressed or need identity review.`)) return;
      const target=destination ? await Dial.readList(destination,owner?.id) : null;
      if (destination && !target?.etag) throw Error("This list could not be loaded. Choose a current list.");
      const result=await saveListSelection(target?.name || name,available,target,owner?.id,save.textContent === 'Review lists');
      if (!result) return;
      const {saved,added,duplicates}=result;
      if (target) updateListDetail(saved);
      if (owner) await refreshDelegatedLists(listWorkspace);
      if (listsBack && !listDetail) paintListDirectoryRows();
      host.close();
      if (!target && saved) {
        try {
          if (!listsBack) await openListManager();
          if ((listWorkspace?.owner?.id || "") === (owner?.id || "")) await selectSavedList(saved.id);
        } catch {return showNotice("List saved. Reopen Lists to see it.");}
      }
      showNotice(`${added.toLocaleString()} added to ${result.destination}`
        + (destination ? ` · ${duplicates.toLocaleString()} already on the list` : "")
        + (skipped ? ` · ${skipped.toLocaleString()} excluded` : ""));
    } catch (error) {
      if (!host.open) showNotice(error.message || "The selected contacts could not be processed.");
      else { errorBox.hidden = false; errorBox.textContent = error.message || "The selected contacts could not be processed."; }
    } finally {
      preparing = false;
      mode.disabled = scopeSelect.disabled = dest.disabled = false;
      const message = errorBox.hidden ? "" : errorBox.textContent;
      update();
      if (message) { errorBox.textContent = message; errorBox.hidden = false; }
    }
  };
  host.addEventListener("change", update);
  host.addEventListener("submit", event => { event.preventDefault(); void perform(); });
  host.addEventListener("click", event => {
    const action = event.target.closest("[data-map-list-action]")?.dataset.mapListAction;
    if (action === "close" && !preparing) host.close();
  });
  host.addEventListener("cancel", event => { if (preparing) event.preventDefault(); });
  host.addEventListener("close", () => host.remove(), { once:true });
  document.body.appendChild(host);
  update();
  host.showModal();
  mode.focus();
}

async function loadActionContacts(ids, savedItems = []){
  if (!await loadContacts()) throw new Error("Contact details could not be loaded.");
  const actContacts = await ActAddresses.loadListContacts(ids.map(crd => ({ crd })));
  const currentAct = new Map(actContacts.map(contact => [contact.contactKey, contact]));
  const savedById = new Map(savedItems.map(item => [String(item.crd), item]));
  const byId=new Map();
  if (ids.length>50) for (const f of ALL) {
    const id=String(f.properties.id);
    if (!byId.has(id)) byId.set(id,f);
  }
  const items = ids.map(crd => {
    const act = currentAct.get(crd);
    if (act) return ActAddresses.snapshot(act);
    const saved = savedById.get(crd);
    if (ActAddresses.isContactKey(crd)) return { crd, name:saved?.name || "ACT! contact", unconfirmed:true };
    const fresh = dialSnapshot(crd,ids.length>50 ? byId.get(String(crd)) || null : undefined);
    return saved ? { ...fresh, city:fresh.city || saved.city, state:fresh.state || saved.state } : fresh;
  });
  return { items, currentAct };
}

function mergeListContacts(existing, selected){
  const seen = new Set(existing.map(item => String(item.crd)));
  const items = existing.slice();
  let added = 0;
  for (const item of selected) {
    const id = String(item.crd);
    if (seen.has(id)) continue;
    seen.add(id);
    items.push(item);
    added++;
  }
  return { items, added, duplicates:selected.length - added };
}

// Map, selected members, imports into an existing list, and saved filters
// all use the same deduplicated plan. Never switch the active queue.
async function saveListSelection(name, selected, target=null, ownerId=null, review=false) {
  const prior=target?.items || [];
  const merged=mergeListContacts(prior,selected);
  const parts=Dial.listParts(name,merged.items.slice(prior.length),target);
  const writes=parts.filter(p=>p.added);
  if (review && merged.added && parts.length===1 &&
      !confirm("Save "+merged.added.toLocaleString()+" new contacts to “"+name+"”? "+
        merged.duplicates.toLocaleString()+" duplicates skipped. Everything fits in one list.")) return null;
  if (parts.length>1) {
    const known=await Dial.readLists(ownerId);
    const conflict=writes.find(p=>!p.target && known.some(l=>l.name.toLowerCase()===p.name.toLowerCase()));
    if (conflict) throw Error("“"+conflict.name+"” already exists. Choose a different name or destination.");
    const preview=writes.map(p=>p.name+" — "+p.added.toLocaleString()+(p.target?" new ("+p.items.length.toLocaleString()+" total)":""));
    const reason=target && !parts[0].added ? "“"+name+"” is full. " : "";
    if (!confirm(reason+"Each list holds up to "+Dial.MAX_QUEUE.toLocaleString()+" contacts, subject to storage space.\n"+
      merged.added.toLocaleString()+" new · "+merged.duplicates.toLocaleString()+" duplicates skipped\n\n"+
      preview.slice(0,8).join("\n")+(preview.length>8?"\n… and "+(preview.length-8)+" more":"")+
      "\n\nCreate "+writes.filter(p=>!p.target).length+" new list(s)"+(parts[0].target && parts[0].added?" and fill the existing list":"")+"?")) return null;
  }
  const completed=[];
  let saved=target;
  try {
    for (const p of writes) {
      const row=p.target ? await Dial.updateSavedList(p.target,{items:p.items},ownerId)
        : await Dial.saveNewList(p.name,p.items,ownerId,false);
      if (row.dropped || (row.count ?? row.items.length)!==p.items.length)
        throw Error("Review “"+p.name+"” before retrying. Its saved count differs from the preview.");
      if (!saved || p.target) saved=row;
      completed.push(p.name);
    }
    if (!ownerId && writes.some(p=>!p.target)) {
      await Dial.loadLists();
      if (!target) useCreatedList(saved);
    }
  } catch(error) {
    if (completed.length) throw Error("Stopped after saving "+completed.join(", ")+". Check those lists before retrying. "+error.message);
    throw error;
  }
  return {saved,added:merged.added,duplicates:merged.duplicates,
    destination:parts.length===1 ? "“"+name+"”" : writes.length===1 ? "“"+writes[0].name+"”" : writes.length+" lists"};
}

function visibleAdvisorIds(){
  return mapListScopes().inView;
}

/* Where should a bulk add land?
 *
 * THE TEST IS "DOES THIS LIST ALREADY HAVE PEOPLE IN IT", not "is it a saved
 * list". It used to be the latter: the default scratch list called "current"
 * was exempt on the reasoning that it exists to be filled and emptied. But a
 * rep does not work in a list called "current" for ten minutes and then think
 * of it as scratch -- by then it is forty people they chose, and the next
 * +&#9742; tap silently poured another two hundred on top of them with no undo
 * and no way to tell the two groups apart afterwards.
 *
 * An EMPTY list still adds without asking, whatever it is called. There is
 * nothing there to damage, and a prompt on every single bulk add is how a rep
 * learns to dismiss the prompt without reading it -- which would cost us the
 * one case it exists for.
 */
function askDestination(count, listName, existing){
  return new Promise(resolve => {
    const back = document.createElement("div");
    back.className = "ask-back";
    back.innerHTML =
      `<div class="ask" role="dialog" aria-modal="true" aria-label="Where should these advisors go?">`
      + `<h3>Add ${count.toLocaleString()} ${count === 1 ? "advisor" : "advisors"} where?</h3>`
      + `<p><b>${esc(listName)}</b> already has ${existing.toLocaleString()} `
      + `${existing === 1 ? "person" : "people"} in it. Adding to it cannot be undone `
      + `in one step &mdash; afterwards there is no way to tell the two groups apart.</p>`
      + `<button type="button" class="ask-btn" data-ask="current">`
      + `Add to &ldquo;${esc(listName)}&rdquo;</button>`
      + `<button type="button" class="ask-btn primary" data-ask="new">Put them in a new list</button>`
      + `<input class="ask-name" type="text" placeholder="Name for the new list" `
      + `value="${esc(defaultListName())}" aria-label="Name for the new list">`
      + `<button type="button" class="ask-btn ghost" data-ask="cancel">Cancel</button></div>`;
    const done = (v) => { back.remove(); document.removeEventListener("keydown", onKey); resolve(v); };
    const onKey = (e) => { if (e.key === "Escape") done(null); };
    back.addEventListener("click", (e) => {
      if (e.target === back) return done(null);
      const b = e.target.closest("[data-ask]");
      if (!b) return;
      if (b.dataset.ask === "cancel") return done(null);
      if (b.dataset.ask === "current") return done({ mode: "current" });
      const name = back.querySelector(".ask-name").value.trim();
      done({ mode: "new", name: name || defaultListName() });
    });
    document.addEventListener("keydown", onKey);
    document.body.appendChild(back);
    back.querySelector(".ask-name").focus();
  });
}

/* ---- list management -----------------------------------------------------
 * The dialer bar has a <select> of lists, which is enough to SWITCH and not
 * enough to manage. Everything else -- rename, empty, delete -- was on the ⋮
 * menu and applied only to whichever list happened to be open, so tidying up
 * three stale lists meant opening each one first and doing the work from
 * inside it. That is also how a rep empties the wrong list.
 *
 * So: one place that shows every list at once, with its size and how many
 * passes it has had, and acts on the list you are pointing at rather than on
 * the one that is open. "Call" is the primary action on each row, because
 * picking up a saved list and working it is the reason lists exist -- and it
 * is the one thing the ⋮ menu could not do at all.
 */
const AUDIENCE_API = "/api/audiences";
let dynamicAudiences = [];
let audiencePreview = null;
let audienceProblem = "";

async function audienceCall(url, options){
  const response = await fetch(url, options);
  let data = {};
  try { data = await response.json(); } catch {}
  if (!response.ok) throw new Error(data.error || data.message || `Saved audiences returned ${response.status}.`);
  return data;
}
async function loadDynamicAudiences(){
  const data = await audienceCall(AUDIENCE_API);
  dynamicAudiences = data.audiences || data.items || [];
  return dynamicAudiences;
}
function audienceScopeDefinition(){
  const territory = scope.startsWith("T:") ? scope.slice(2) : "";
  return { kind:territory ? "territory" : "state", value:scope, label:scopeLabel(scope),
    states:territory ? [...(TERRITORIES[territory] || [])] : [scope] };
}
function captureAudienceDefinition(){
  const interactions=mapOutreach?.interactions;
  const outreach=mapOutreach && mapOutreach.kind!=="all" && {kind:mapOutreach.kind,days:mapOutreach.days,scope:mapOutreach.scope};
  return { version:quickEmail || quickPhone ? 5 : interactions ? 4 : quickAct || quickDirect || outreach ? 3 : assetProducts.size ? 2 : 1, scope:audienceScopeDefinition(), filters:{
    ...(quickEmail?{quickEmail:true}:{}), ...(quickPhone?{quickPhone:true}:{}),
    ...(interactions?{interactions}:{}), ...(quickAct?{quickAct:true}:{}), ...(quickDirect?{quickDirect:true}:{}), ...(outreach?{outreach}:{}),
    selectedFirms:[...selectedFirms], selectsOnly, aum:[...aumSel], roles:[...roleSel], reg,
    lastEmailed, lastCalled, joinedFirm, ownerOnly, emailScope, callScope,
    rankedOnly, excluded:[...excludedFirms], continentalOnly,
    contactableOnly, assetsOnly, assetProducts:[...assetProducts],
  }};
}
function dynamicAudienceIssue(){
  if (scope === "US") return "Choose a state or sales territory to create a dynamic list.";
  if (directoryIds) return "Clear the temporary advisor filter or save these contacts as a static list.";
  if (lassoPolygon || mapListFilter) return "Clear the lasso or list filter to save these rules as a dynamic list.";
  return "";
}
async function saveDynamicList(name, description, definition){
  const saved = await audienceCall(AUDIENCE_API, { method:"PUT", headers:{"Content-Type":"application/json"},
    body:JSON.stringify({ name, description, definition }) });
  dynamicAudiences = [saved, ...dynamicAudiences.filter(audience => audience.id !== saved.id)];
  audienceProblem = "";
  if (listsBack) paintListDirectoryRows();
}
async function applyAudienceDefinition(audience){
  const definition = audience && audience.definition;
  if (!definition || ![1, 2, 3, 4, 5].includes(definition.version)) throw new Error("This audience uses an unsupported rule version.");
  const f = definition.filters || {};
  const rule=f.outreach;
  if(definition.version===3 && !(f.quickAct||f.quickDirect||rule))throw Error("Incomplete saved filters.");
  if(rule && (!Object.hasOwn(Outreach.names,rule.kind)||rule.kind==="all"||
      ![30,60,90,180,365].includes(rule.days)||!["me","team"].includes(rule.scope)||
      (Outreach.personal(rule.kind)&&rule.scope!=="me")))throw Error("Unsupported outreach filter.");
  const channels=f.quickEmail===true || f.quickPhone===true;
  if(channels!==(definition.version===5))throw Error("This audience uses unsupported contact filters.");
  if((channels||f.quickAct||f.quickDirect) && !await loadContacts())throw Error("Contact data unavailable.");
  if (!channels && !!f.interactions !== (definition.version===4)) throw Error("Unsupported interaction filters.");
  const options=rule || f.interactions ? {...(rule||{kind:"all",scope:"me",days:30}),interactions:f.interactions,now:Date.now()} : null;
  if (options) await loadOutreachRules(options);
  const products = AssetProductFilters.normalize(f.assetProducts);
  const needsAssets = !!f.assetsOnly || products.length > 0;
  if ((needsAssets || channels) && SUPPORT.act !== "ready") await loadRegionalSupport();
  if(channels)await loadChannelContacts();
  if (needsAssets && SUPPORT.act !== "ready")
    throw new Error("EIC account-book data is unavailable for this saved audience.");
  const target = definition.scope && definition.scope.value;
  if (!target || target === "US") throw new Error("This audience does not identify an advisor-level state or territory.");
  if (target !== scope) {
    const result = await switchScope(target);
    if (!result || result.status !== "applied") throw new Error(`Could not load ${definition.scope.label || target}.`);
  }
  mapListFilter = null;
  setDirectoryIds(null);
  selectedFirms = Array.isArray(f.selectedFirms) ? f.selectedFirms.map(String) : [];
  selectsOnly = !!f.selectsOnly;
  selectsBox.checked = selectsOnly;
  selectsBox.closest(".switch").classList.toggle("on", selectsOnly);
  refill(aumSel, f.aum); refill(roleSel, f.roles); reg = f.reg || "all";
  await loadAudienceActivity(f);
  resetMapOutreach();
  if(options){
    mapOutreach=options;
    document.getElementById("geoOutreach").innerHTML=historyControls("geo",options);
  }
  emailScope = audienceActivityScope(f, 'email');
  callScope = audienceActivityScope(f, 'call');
  lastEmailed = f.lastEmailed || "";
  lastCalled = f.lastCalled || "";
  joinedFirm = f.joinedFirm || "";
  ownerOnly = !!f.ownerOnly; rankedOnly = !!f.rankedOnly;
  excludedFirms = new Set((f.excluded || []).map(String));
  setContinentalOnly(f.continentalOnly !== false, false);
  quickAct=!!f.quickAct;quickDirect=!!f.quickDirect;quickEmail=!!f.quickEmail;quickPhone=!!f.quickPhone;
  contactableOnly = !!f.contactableOnly; assetsOnly = needsAssets;
  refill(assetProducts, products);
  focusedAdvisorId = null; focusedAdvisorLabel = ""; clearLasso(false);
  syncFirmColors(); document.getElementById("clearFirms").hidden = !selectedFirms.length;
  syncFilterButtons(); redraw();
}
function currentAudiencePreview(audience){
  const byCrd = new Map();
  for (const feature of ALL) {
    const p = feature.properties;
    if (passesFilters(p) && !byCrd.has(String(p.id))) byCrd.set(String(p.id), dialSnapshot(p.id));
  }
  for(const a of matchingActContacts()){
    const current=ActAddresses.current(a.contactKey);
    byCrd.set(a.contactKey,current?ActAddresses.snapshot(current):
      {crd:a.contactKey,name:"ACT! contact",state:a.primary?.state,unconfirmed:true});
  }
  const rows = [...byCrd.values()].map(item => {
    const dnc = Dial.isDnc(item.crd);
    const phoneStatus = item.phone ? Dial.routeStatus(item) : { ok:false };
    const emailStatus = item.email ? Dial.emailRouteStatus(item) : { ok:false };
    const callable = !dnc && !!item.phone && phoneStatus.ok;
    const emailable = !dnc && !!item.email && emailStatus.ok;
    const identityIssue = (!!item.phone && !phoneStatus.ok) || (!!item.email && !emailStatus.ok);
    return { item, callable, emailable, dnc, identityIssue, owner:territoryFor(item.state) };
  });
  return { audience, rows, matches:rows.length, callable:rows.filter(x => x.callable).length,
    emailable:rows.filter(x => x.emailable).length,
    excluded:rows.filter(x => !x.callable && !x.emailable).length,
    dnc:rows.filter(x => x.dnc).length, identity:rows.filter(x => x.identityIssue).length };
}
async function ensureAudienceIdentity(){
  if (ME) return ME;
  try { ME = await Dial.whoAmI(); } catch { ME = null; }
  return ME;
}
async function prepareAudiencePreviewData(audience){
  const f = audience && audience.definition && audience.definition.filters || {};
  await dialReady;
  if ((f.roles || []).length && !Dial.state.flagsReady) await Dial.fetchFlags();
  // Regional support includes territories and the ACT!-only contacts needed by every preview.
  await Promise.all([loadContacts(), ensureAudienceIdentity(), loadRegionalSupport(), loadAudienceActivity(f)]);
  if (!CONTACTS_READY)
    throw new Error("Contact eligibility is unavailable, so this audience cannot be previewed safely. Try again after contact data loads.");
  if ((f.roles || []).length && !Dial.state.flagsReady)
    throw new Error("People labels are unavailable, so this saved audience cannot be evaluated safely.");
  if (SUPPORT.territories !== "ready")
    throw new Error("Territory assignments are unavailable, so ownership cannot be reviewed safely.");
  if (f.ownerOnly && SUPPORT.owner !== "ready")
    throw new Error("Owner and officer data is unavailable for this saved audience.");
  if (f.rankedOnly && (SUPPORT.barrons !== "ready" || SUPPORT.forbes !== "ready"))
    throw new Error("Advisor ranking data is unavailable for this saved audience.");
  if (SUPPORT.act !== "ready") throw new Error("ACT! coverage is unavailable. Retry the saved filter.");
  await ActAddresses.loadListContacts(matchingActContacts().map(a=>({crd:a.contactKey})));
}
// Audiences saved before the team view carry no scope, and meant "me".
const audienceActivityScope = (f, kind) =>
  f[kind === 'email' ? 'emailScope' : 'callScope'] === 'team' ? 'team' : 'me';
async function loadAudienceActivity(f){
  const wanted = [['email', f.lastEmailed, 'email'], ['call', f.lastCalled, 'call']]
    .filter(([, value]) => value);
  await Promise.all(wanted.map(([kind]) =>
    loadActivitySource(kind, audienceActivityScope(f, kind))));
  for (const [kind, , noun] of wanted) {
    const which = audienceActivityScope(f, kind);
    if (ACTIVITY[kind][which].state !== "ready")
      throw new Error(`${which === 'team' ? 'Team' : 'Your'} ${noun} activity is unavailable for this saved audience.`);
  }
}
function audienceTerritoryPolicy(preview){
  const email = String(ME && ME.userDetails || "").trim().toLowerCase();
  const national = Object.values((SALES_TERRITORY && SALES_TERRITORY.national) || {});
  const nationalRep = national.find(rep => String(rep && rep.e || "").trim().toLowerCase() === email);
  if (email && nationalRep)
    return { kind:"national", rows:preview.rows, outside:0,
      text:`National coverage account (${esc(nationalRep.n || email)}): all ${preview.matches.toLocaleString()} matches are within national coverage.` };
  // This list/snapshot entitlement is separate from EmailAdministrator. It
  // changes who may assemble a list, not the owner shown on each advisor.
  const crossTerritory = Dial.state.settingsFeatures.crossTerritoryLists === true;
  if (email && crossTerritory)
    return { kind:"cross_territory", rows:preview.rows, outside:0,
      text:`Cross-territory list access (${esc(email)}): all ${preview.matches.toLocaleString()} matches may be included. Advisors keep their assigned sales-territory owner; review or split by territory before outreach.` };
  const assigned = Object.values((SALES_TERRITORY && SALES_TERRITORY.states) || {})
    .find(rep => String(rep && rep.e || "").trim().toLowerCase() === email);
  if (email && assigned) {
    const rows = preview.rows.filter(row => String(row.owner && row.owner.e || "").trim().toLowerCase() === email);
    return { kind:"territory", rows, outside:preview.matches - rows.length,
      text:`${esc(assigned.n || email)}: ${rows.length.toLocaleString()} in my assigned territory; ${(preview.matches - rows.length).toLocaleString()} outside and excluded from new snapshots.` };
  }
  return { kind:"unassigned", rows:[], outside:preview.matches,
    text:`No sales territory is assigned to this account${email ? ` (${esc(email)})` : ""}. Snapshot creation is disabled; ask an administrator to assign the account before using dynamic audiences.` };
}
function paintAudiencePreview(){
  const p = audiencePreview;
  if (!listsBack || !p) return;
  const owners = new Map();
  p.rows.forEach(r => { if (r.owner && r.owner.n) owners.set(r.owner.n, (owners.get(r.owner.n) || 0) + 1); });
  const policy = audienceTerritoryPolicy(p);
  const readyCall = policy.rows.filter(row => row.callable).length;
  const readyEmail = policy.rows.filter(row => row.emailable).length;
  listsBack.innerHTML = `<div class="ask lists lists-workspace" aria-label="Saved filter preview">
    <div class="lists-title"><div><span class="list-type dynamic">Saved filter</span><h3>${esc(p.audience.name)}</h3><p>${esc(p.audience.description || "Updates when source data or saved rules change.")}</p></div><button type="button" class="ask-btn ghost list-close" data-lists="close" aria-label="Close Lists" title="Close Lists">×</button></div>
    <div class="audience-counts"><span><b>${p.matches.toLocaleString()}</b> matches</span><span><b>${p.callable.toLocaleString()}</b> callable</span><span><b>${p.emailable.toLocaleString()}</b> emailable</span><span class="excluded"><b>${p.excluded.toLocaleString()}</b> no usable route</span></div>
    <p class="audience-owner"><b>${policy.text}</b><br>Advisor territory coverage: ${owners.size ? [...owners].map(([n,c]) => `${esc(n)} (${c})`).join("; ") : "assignment information unavailable"}. Raw channel counts above describe the full audience; snapshot actions below use ${policy.kind === "territory" ? "only this account's assigned territory" : policy.kind === "national" || policy.kind === "cross_territory" ? "all matches with normal advisor ownership retained" : "no matches until list access is assigned"}.</p>
    <p class="dial-menu-note">Ready for a new snapshot: ${readyCall.toLocaleString()} callable; ${readyEmail.toLocaleString()} emailable${policy.outside ? `; ${policy.outside.toLocaleString()} outside-territory matches excluded before channel checks` : ""}.</p>
    ${p.excluded ? `<p class="dial-menu-note">Review: ${p.dnc.toLocaleString()} do-not-call; ${p.identity.toLocaleString()} with non-actionable identity evidence; ${p.excluded.toLocaleString()} with neither a callable nor emailable route. Excluded contacts remain in the match count and never enter the call snapshot.</p>` : ""}
    <div class="lists-preview-actions">
      <button type="button" class="ask-btn" data-lists="audience-back">Back to lists</button>
      <button type="button" class="ask-btn" data-lists="audience-map">View on map</button>
      <button type="button" class="ask-btn" data-lists="audience-save"${policy.rows.length ? "" : " disabled"}>Save as list</button>
      <button type="button" class="ask-btn" data-lists="audience-queue"${readyCall ? "" : " disabled"}>Create call list</button>
      <button type="button" class="ask-btn primary" data-lists="audience-email"${readyEmail ? "" : " disabled"}>Prepare email</button>
      <button type="button" class="ask-btn grave" data-lists="audience-drop" data-id="${esc(p.audience.id)}">Delete saved filter</button>
    </div>
  </div>`;
  focusListDialog('[data-lists="audience-back"]');
}


// Separate personal relationship signals from outbound attempts and sends.
let relationshipData, relationshipPending;
let listRuns = {};
let mapOutreach = null, mapOutreachRequest = 0, colorMode = "standard";
function getRelationships(){
  if (relationshipPending) return relationshipPending;
  relationshipPending = Promise.all([Outreach.relationships(),loadActivitySource("email","me")])
    .then(([data]) => {
      if (ACTIVITY.email.me.state !== "ready") throw Error("Email history unavailable");
      relationshipData = Outreach.combine(data,ACTIVITY.email.me.replies);
      return relationshipData;
    }).finally(()=>{relationshipPending=null;});
  return relationshipPending;
}
function touchTime(id) { return relationshipData?.touch.get(String(id)) || 0; }
function shortDate(at) {
  if (!at) return "—";
  const date=new Date(at);
  return date.toLocaleDateString("en-US",{month:"short",day:"numeric",...(date.getFullYear()===new Date().getFullYear()?{}:{year:"numeric"})});
}
function relationshipBadge(key){
  const id=String(key), time=touchTime(id);
  if (!time) return "";
  const kind = relationshipData.meeting.get(id)===time ? "Meeting" : relationshipData.reply.get(id)===time ? "Reply" : "Connected";
  const age=Outreach.interactionAge(time);
  return `<span class="rel-touch" title="My latest recorded interaction · ${shortDate(time)}">${kind} · ${age}</span>`;
}
function individualTotal(id){return ACT_ASSETS?.accounts ? teamBook([id])?.total || 0 : 0;}
function advisorSignals(id){
  const value=individualTotal(id), c=contactFor(id);
  return [c?.o ? `<span class="rel-owner">${esc(c.o)}</span>` : "",
    value ? `<span class="rel-assets">${esc(money(value))}</span>` : "",
    relationshipBadge(id)].join("");
}
function runPreview(entry) {
  const runs = !listWorkspace && entry.type==="list" && listRuns[entry.id];
  if (!runs || !runs.call && !runs.email) return "";
  return '<small class="run-preview">'+["call","email"].map(kind=>{
    const r=runs[kind];
    if (!r) return "";
    const full=r.total>0 && r.count===r.total;
    return `<span class="${full?"run-full":""}" title="${full?"Full":"Partial"} · Original list size">${kind==="call"?"Call":"Email"} · ${shortDate(r.at)} · ${r.count}/${r.total}</span>`;
  }).join("")+"</small>";
}
const {interactionNames,interactionControls,loadOutreachRules,matchesOutreach}=Outreach;
function desktopInteractionRows(opts){
  return Object.entries(interactionNames).map(([key,label])=>{
    const rule=opts.interactions?.[key];
    const period=mode=>[30,60,90,180,365].map(days=>
      `<option value="${mode}-${days}" ${rule?.mode===mode && rule.days===days?"selected":""}>${mode==="within"?"Within":"None in"} ${days}d</option>`).join("");
    return `<div class="filter-row" data-interaction="${key}">
      <label class="label" for="geo-${key}">${label}
        <span class="info-wrap"><button type="button" class="info-button" aria-label="About ${label.toLowerCase()}">i</button>
          <span class="info-popover" role="tooltip">${key==="meeting"?"Meetings you recorded as held.":"Replies to your connected mailbox. Known automatic replies and bounces are excluded."}</span></span>
      </label>
      <div class="seg scope-seg" title="Only your own ${key==="meeting"?"meetings":"replies"} are available">
        <button type="button" disabled aria-pressed="true">Me</button>
        <button type="button" disabled aria-pressed="false">Team</button>
      </div>
      <select id="geo-${key}" class="filter-select">
        <option value="">Any</option>${period("within")}${period("none")}
      </select></div>`;
  }).join("");
}
function historyControls(prefix,opts={}) {
  const kind=opts.kind||"all";
  return `<div class="outreach-controls" id="${prefix}Controls">
    <select aria-label="Outreach filter" id="${prefix}Kind">${Object.entries(Outreach.names).filter(([key])=>key===kind || !Object.hasOwn(interactionNames,key)).map(([key,label])=>
      `<option value="${key}"${kind===key?" selected":""}>${key==="all"?"All contacts":label}</option>`).join("")}</select>
    <select aria-label="Whose outreach" id="${prefix}Scope"${Outreach.personal(kind)?" disabled":""}><option value="me">Me</option><option value="team"${opts.scope==="team"?" selected":""}>Team</option></select>
    <select aria-label="Outreach period" id="${prefix}Days">${Outreach.ranges(opts.days || 30)}</select>
    ${prefix==="geo"?desktopInteractionRows(opts):interactionControls(opts)}
    <small role="status" id="${prefix}Status"></small></div>`;
}
document.addEventListener("change",async e=>{
  const parent=e.target.closest(".outreach-controls");
  if (!parent) return;
  const [kind,scopeSelect,period]=parent.querySelectorAll("select");
  scopeSelect.disabled=Outreach.personal(kind.value);
  if (scopeSelect.disabled) scopeSelect.value="me";
  const options={kind:kind.value,days:Number(period.value),scope:scopeSelect.value,now:Date.now()};
  for(const row of parent.querySelectorAll("[data-interaction]")){
    const [mode,days]=row.querySelectorAll("select");
    if (days) days.disabled=!mode.value;
    if (mode.value){
      const [condition,period]=mode.value.split("-");
      (options.interactions??={})[row.dataset.interaction]={mode:condition,days:Number(days?.value||period)};
    }
  }
  const isMap=parent.id==="geoControls";
  const detail=listDetail;
  const request=isMap ? ++mapOutreachRequest : 0;
  if (!isMap) {
    if (!detail) return;
    detail.outreach=options;
    detail.scroll=0;
    detail.selected.clear();
    paintListMemberRows();
  }
  const status=parent.querySelector('[role="status"]');
  status.textContent=options.kind==="all" && !options.interactions?"":"Checking activity…";
  try {
    await loadOutreachRules(options);
    if (!parent.isConnected) return;
    if (isMap) {
      if (request!==mapOutreachRequest) return;
      mapOutreach=options.kind==="all" && !options.interactions?null:options;
      activityOptionCache.clear();
      status.textContent="";
      redraw();
      refreshActiveFilters();
    } else if (listDetail===detail && detail.outreach===options) {
      status.textContent="";
      paintListMemberRows();
    }
  } catch {
    if (isMap && request===mapOutreachRequest) {
      document.getElementById("geoOutreach").innerHTML=historyControls("geo",mapOutreach||{});
      document.getElementById("geoStatus").textContent="History unavailable. Previous filters kept.";
    } else if (!isMap && detail?.outreach===options) status.textContent="History unavailable. Change filter to retry.";
  }
});
function resetMapOutreach(){
  ++mapOutreachRequest;
  mapOutreach=null;
  const kind=document.getElementById("geoKind");
  if (kind) {
    for (const row of kind.closest(".outreach-controls").querySelectorAll("[data-interaction]")){
      row.querySelector("select").value="";
      row.lastElementChild.disabled=scope==="US";
    }
    kind.value="all";
    document.getElementById("geoScope").disabled=false;
    document.getElementById("geoStatus").textContent="";
  }
  activityOptionCache.clear();
}
function listDates(id) {
  const key=String(id);
  return [ACTIVITY.call.me.rows.get(key),ACTIVITY.email.me.rows.get(key),ACTIVITY.email.me.replies.get(key)];
}
const listActivityColumns = [["call","Last call"],["email","Last email"],["reply","Last reply"]];
function listDatesMarkup(id) {
  const dates=listDates(id);
  return '<div class="list-dates">'+listActivityColumns.map(([key,label],i)=>{
    const source=key==="call"?ACTIVITY.call.me:ACTIVITY.email.me;
    const missing=source.state==="failed"?"Unavailable":source.state!=="ready"?"Loading":!dates[i]?"None":"";
    const value=missing || shortDate(dates[i]);
    const hint="My "+label.toLowerCase()+" - "+(value==="None"?"No recorded activity":value);
    return `<span class="${missing?"no-date":""}" title="${hint}" aria-label="${hint}">${value}</span>`;
  }).join("")+'</div>';
}
function listActivityHeader(order) {
  return `<li class="review-columns"><b>Advisor</b><div class="list-dates">${listActivityColumns.map(([key,label])=>{
    const asc=order===key+"-asc", active=asc||order===key;
    const direction=asc?"oldest first":"newest first";
    return `<button type="button" data-lists="sort-activity" data-key="${key}" ${listDetail.reordering?"disabled":""} aria-pressed="${active}"
      aria-label="My ${label.toLowerCase()}${active?", "+direction:""}" title="Sort by my ${label.toLowerCase()}, ${order===key?"oldest first":"newest first"}">
      ${label} <span aria-hidden="true">${active?(asc?"&uarr;":"&darr;"):"&#8597;"}</span></button>`;
  }).join("")}</div></li>`;
}
function memberPreview(detail){
  const id=detail?.expandedMember;
  if (!id || !listsBack) return;
  const trigger=[...listsBack.querySelectorAll('[data-lists="preview"]')].find(el=>el.dataset.id===id);
  if (!trigger) return;
  const it=detail.items.find(row=>String(row.crd)===id);
  const host=document.createElement("li");
  host.className="member-preview";
  trigger.closest("li").after(host);
  mountMemberPreview(host,id,it.name,`<button type="button" class="ask-btn" data-lists="member" data-id="${esc(id)}">Open advisor ›</button>`);
}
function mountMemberPreview(host,id,name,action){
  const c=contactFor(id), act=ActAddresses.current(id);
  const team=c && (teamFor(c)||practiceFor(c));
  const assets=[];
  if (team?.m?.length>1){
    const total=teamBook([id,...team.m.map(m=>m[0])]);
    if (total) assets.push(contactProductRow("Team",total,total.total,"Shared accounts counted once"));
  }
  const own=teamBook([id]);
  if (own || assets.length) assets.push(contactProductRow("Individual",own||{},own?.total,
    own ? own.accounts+" accounts"+(bookFor(id)?.t==="high"?" · Inferred economic link":""):"No recorded accounts"));
  const phone=act?.phone || (c?.t!=="review" && (c?.wd||c?.w)),email=act?.email || (c?.t!=="review" && c?.e);
  const lines=[["call","phone",phone],["email","email",email]].filter(x=>x[2]);
  host.innerHTML=`${action}
    ${lines.length?`<div class="desk-contact-lines">${lines.map(([icon,label,value])=>
      `<div><svg aria-hidden="true"><use href="#icon-action-${icon}"/></svg><span data-copy-value>${esc(value)}</span>${deskCopy(label)}</div>`).join("")}</div>`:""}
    ${team?.n ? "<p>"+esc(team.n)+"</p>" : ""}
    ${ContactActivityView.assets(assets,money,true)}${ContactActivityView.slot}`;
  ContactActivityView.mount(host.querySelector("[data-contact-activity]"),{crd:id,name,inline:true,historyOnly:true,
    email:c?.e||act?.email||""});
}
function memberQuickActions(it,owner) {
  if (owner) return "";
  const contact=contactFor(it.crd);
  const current=ActAddresses.isContactKey(it.crd) ? ActAddresses.current(it.crd) : null;
  if (!contact && !current) return "";
  const row=current ? ActAddresses.snapshot(current) : {phone:contact.t!=="review" && contact.w, email:Dial.tierCanEmail(contact.t,contact.src) && contact.e};
  const id=esc(it.crd);
  return `<span class="member-quick">${row.phone && !Dial.isDnc(id) ? listAction("Call","one-call",`aria-label="Call ${esc(it.name)}" title="Call" data-id="${id}"`,""):""}${row.email ? listAction("Email","one-email",`aria-label="Email ${esc(it.name)}" title="Email" data-id="${id}"`,""):""}</span>`;
}

installMapControls();
let listsBack = null;
let listsReturnFocus = null;
let listImport = null;
let listOwners = [];
let listWorkspace = null;
let listDetail = null;
let listSelectionRequest = 0;
let listMemberReturn = null;
let listDirectory = { query:"", type:"all", scroll:0, problem:"", loading:false };

const currentWorkspaceLists = () => listWorkspace ? listWorkspace.lists : (Dial.state.lists || []);
window.AdvisorListWorkspace = () => listWorkspace?.owner;

function listUsage(type, id){
  const owner = listWorkspace?.owner.id;
  const mappedId = type === "smart" ? ROLE_LIST_IDS[id] : id;
  return {
    onMap:type !== "filter" && scope !== "US" && mapListFilter?.id === mappedId
      && mapListFilter?.ownerId === owner,
    inQueue:!owner && (type === "list" ? Dial.state.listId === id
      : type === "smart" && standingKindOf(Dial.state.listId) === id),
  };
}

function listUsageBadges(type, id){
  const { onMap, inQueue } = listUsage(type, id);
  const active=!listWorkspace&&type==="list"&&id===quickList()?.id;
  return `<span class="list-usage" data-list-usage="${esc(id)}" data-list-type="${type}"${onMap || inQueue || active ? "" : " hidden"}>
    <span data-list-active${active?"":" hidden"}>✓ Active</span><span data-list-on-map${onMap ? "" : " hidden"}>On map</span><span data-list-in-queue${inQueue ? "" : " hidden"}>Call queue</span></span>`;
}

function refreshListUsageBadges(){
  for (const badges of listsBack?.querySelectorAll("[data-list-usage]") || []) {
    const { onMap, inQueue } = listUsage(badges.dataset.listType, badges.dataset.listUsage);
    const active=!listWorkspace&&badges.dataset.listType==="list"&&badges.dataset.listUsage===quickList()?.id;
    badges.hidden = !onMap && !inQueue && !active;
    badges.querySelector("[data-list-active]").hidden=!active;
    badges.querySelector("[data-list-on-map]").hidden = !onMap;
    badges.querySelector("[data-list-in-queue]").hidden = !inQueue;
  }
}


function managingLists(owner){
  return owner?`<span class="managing-lists">Managing lists for <strong data-owner-email="${esc(owner.email)}">${esc(delegateName(owner.email))}</strong></span>`:"";
}
function listWorkspacePicker(){
  if (!listOwners.length && !listWorkspace) return "";
  return `<label class="email-label">List workspace
    <select id="listWorkspace"><option value="">My lists</option>${listOwners.map(owner =>
      `<option value="${esc(owner.id)}" data-owner-email="${esc(owner.email)}" title="${esc(owner.email)}"${listWorkspace?.owner.id === owner.id ? " selected" : ""}>${esc(delegateName(owner.email))}</option>`).join("")}</select></label>${managingLists(listWorkspace?.owner)}`;
}

async function refreshDelegatedLists(workspace){
  workspace.lists = await Dial.readLists(workspace.owner.id);
}

async function emailSavedList(saved, owner, currentAct){
  if (!await loadContacts()) throw new Error("Contact details could not be loaded. Retry email preparation.");
  if (!currentAct) {
    const actContacts = await ActAddresses.loadListContacts(saved.items);
    currentAct = new Map(actContacts.map(contact => [contact.contactKey, contact]));
  }
  return openPreparedEmail(prepareListEmail(saved, owner, currentAct));
}

function prepareListEmail(saved, owner, currentAct){
  const recipients = [];
  const {rows, excludedContacts} = ActAddresses.emailSelection(saved.items || [], currentAct);
  for (const item of rows) {
    const contact = currentAct.get(String(item.crd));
    const current = contact ? ActAddresses.snapshot(contact) : contactFor(item.crd) ? dialSnapshot(item.crd) : null;
    const snap = Dial.currentRoute(item, current);
    const status = Dial.emailRouteStatus(snap, item.emailMatch ? item.email : undefined);
    if (!status.ok) {
      excludedContacts.push({ crd:item.crd, name:item.name, email:snap.email, reasonCode:status.reason, reason:contact?.emailIssue });
      continue;
    }
    recipients.push({ ...snap, firstName:contact?.greeting || greetingFor(item.crd),
      ...(contact ? { lastName:contact.lastName || "", identityLabel:"ACT! contact" }
        : { identityLabel:Dial.identityTierLabel(snap.contactTier, snap.contactSource) }),
      materialStrategies:materialStrategiesFor(item.crd), teammates:teammateEmails(item.crd),
      teammatesFull:teammatesOf(item.crd) });
  }
  recipients.eligibilitySummary = { selected:saved.items.length, included:recipients.length,
    excluded:excludedContacts.length, excludedContacts };
  if (saved.id) recipients.sourceList = { id:saved.id, name:saved.name,
    ...(owner ? { ownerId:owner.id, ownerEmail:owner.email } : { size:saved.count ?? saved.items.length }) };
  return recipients;
}

async function openPreparedEmail(recipients){
  const restoreLists=listsBack ? openListManager : null;
  closeListManager();
  await EmailComposer.open(recipients,{onClose:restoreLists});
}

document.addEventListener("change", async event => {
  const picker = event.target.closest("#listWorkspace");
  if (!picker || !listsBack) return;
  const dialog = listsBack;
  const owner = listOwners.find(entry => entry.id === picker.value);
  picker.disabled = true;
  try {
    const workspace = owner ? { owner, lists:await Dial.readLists(owner.id) } : null;
    if (listsBack !== dialog) return;
    listWorkspace = workspace;
    ++listSelectionRequest;
    listDetail = null;
    audiencePreview = null;
    listDirectory = { query:"", type:"all", scroll:0, problem:"", loading:false };
    if (mapListFilter) { mapListFilter = null; redraw(); }
    paintListManager();
    refreshActiveFilters();
    focusListDialog("#listWorkspace");
  } catch (error) {
    picker.value = listWorkspace?.owner.id || "";
    showNotice(error.message || "This list workspace could not be opened.");
  } finally { picker.disabled = false; }
});

function focusListDialog(selector = '[data-lists="close"]'){
  listsBack?.querySelector(selector)?.focus({ preventScroll:true });
}

function mountListWorkspace(){
  if (listsBack) return listsBack;
  listsReturnFocus = document.activeElement;
  listsBack = document.createElement("aside");
  listsBack.id = "listsWorkspacePanel";
  listsBack.className = "list-drawer";
  listsBack.setAttribute("aria-label", "Lists workspace");
  listsBack.addEventListener("keydown", event => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    const options = listsBack.querySelector(".list-options[open]");
    if (options) {
      options.open = false;
      options.querySelector("summary").focus();
    } else closeListManager();
  });
  document.body.appendChild(listsBack);
  document.getElementById("listsBtn").setAttribute("aria-expanded", "true");
  return listsBack;
}

async function openListManager(){
  if (listsBack) return;
  if (detailsCurrent) { listMemberReturn=null; closeDetails(); }
  const panel = mountListWorkspace();
  listRuns={};
  loadDelegateDirectory().then(()=>{
    if(listsBack!==panel)return;
    for(const node of panel.querySelectorAll("[data-owner-email]"))node.textContent=delegateName(node.dataset.ownerEmail);
  });
  fetch("/api/log?list_outreach=1",{cache:"no-store"}).then(r=>r.ok?r.json():{}).then(data=>{
    if (listsBack!==panel) return;
    listRuns=data.lists||{};
    if (!listDetail) paintListDirectoryRows();
    else if (!listDetail.smart && panel.querySelector("[data-runs]")) panel.querySelector("[data-runs]").innerHTML=runPreview({type:"list",id:listDetail.id});
  }).catch(()=>{});
  Promise.allSettled([loadActivitySource("call","me"),getRelationships(),loadContacts()]).then(()=>{
    if (listsBack===panel && listDetail) { captureListScroll(); paintListMemberRows(); }
  });
  listDirectory.loading = true;
  paintListManager();
  focusListDialog(listDetail || audiencePreview ? 'h3' : '#listDirectorySearch');
  const results = await Promise.allSettled([Dial.loadLists(), loadDynamicAudiences(), Dial.listOwners()]);
  if (listsBack !== panel) return;
  if (results[2].status === "fulfilled") {
    listOwners = results[2].value;
    if (listWorkspace && !listOwners.some(owner => owner.id === listWorkspace.owner.id)) {
      listWorkspace = null;
      listDetail = null;
      listDirectory.selected = null;
      mapListFilter = null;
      redraw();
    }
  }
  listDirectory.loading = false;
  listDirectory.problem = results[0].status === "rejected" ? results[0].reason.message : "";
  audienceProblem = results[1].status === "rejected" ? results[1].reason.message : "";
  if (listWorkspace) {
    try { await refreshDelegatedLists(listWorkspace); }
    catch (error) {
      listDirectory.problem = error.message;
      listWorkspace.lists = [];
      listDetail = null;
    }
  }
  if (listsBack !== panel || listImport || listDetail || audiencePreview) return;
  // Update the results without disturbing a search in progress.
  const workspace = listsBack.querySelector("[data-list-owner-picker]");
  if (workspace) workspace.innerHTML = listWorkspacePicker();
  paintListDirectoryRows();
}

async function openAudienceFromLink(id){
  if (!id) return;
  await openListManager();
  try {
    const data = await audienceCall(`${AUDIENCE_API}?id=${encodeURIComponent(id)}`);
    const audience = data.audience || data;
    await applyAudienceDefinition(audience);
    await prepareAudiencePreviewData(audience);
    audiencePreview = currentAudiencePreview(audience);
    listDirectory.selected = { type:"filter", id:audience.id || id };
    paintAudiencePreview();
  } catch (error) { closeListManager(); showNotice(error.message || "That saved audience could not be opened."); }
}

function closeListManager(restoreFocus = true){
  if (!listsBack) return;
  captureListScroll();
  ++listSelectionRequest;
  directoryObserver?.disconnect();
  listsBack.remove();
  listsBack = null;
  document.getElementById("listsBtn").setAttribute("aria-expanded", "false");
  const restore = listsReturnFocus;
  listsReturnFocus = null;
  if (restoreFocus) (restore?.isConnected ? restore : document.getElementById("listsBtn"))
    .focus({ preventScroll:true });
}

function captureListScroll(){
  const rows = listsBack?.querySelector(".list-scroll");
  if (rows) (listDetail || listDirectory).scroll = rows.scrollTop;
}

function directoryAttributes(id,contact,linked,filters){
  return (!filters.act || linked) && (!filters.direct || REACHES_PERSON_KINDS.has(contact?.wk)) &&
    (!filters.assets || individualTotal(id)>0) && (!filters.ranked || barronsFor(id).length || forbesFor(id).length);
}
function paintListMemberRows(){
  if (!listDetail || !listsBack || listImport) return;
  const { items, query, order, selected, smart } = listDetail;
  const key = query.toLowerCase().trim();
  const filters=listDetail.attributes||{};
  const rows = items.filter(item => {
    const c=contactFor(item.crd);
    return matchesOutreach(listDetail.outreach,item.crd) &&
      directoryAttributes(item.crd,c,c?.aid || ActAddresses.isContactKey(item.crd),filters) &&
      (!key || [item.name,item.firm,item.city,item.state,item.crd,c?.tn,item.team]
        .some(value=>String(value||"").toLowerCase().includes(key)));
  });
  if (order==="team"){
    const team=it=>contactFor(it.crd)?.tn || it.team || "";
    const byTeam=directoryCompare("team");
    const ordered=rows.map(it=>({it,name:it.name,team:team(it)})).sort(byTeam);
    ordered.forEach(({it},i)=>rows[i]=it);
  } else if (["name","firm","assets","touch","oldest"].includes(order)) rows.sort(directoryCompare(order));
  const column=listActivityColumns.findIndex(([key])=>order===key || order===key+"-asc");
  if (column>=0){
    const scores=new Map(rows.map(it=>[it,listDates(it.crd)[column]||0]));
    const direction=order.endsWith("-asc")?1:-1;
    rows.sort((a,b)=>direction*(scores.get(a)-scores.get(b)));
  }
  listDetail.shown=rows;
  const totals=listsBack.querySelector("[data-member-assets]");
  if(totals){
    const book=ACT_ASSETS?.accounts && teamBook(rows.map(r=>String(r.crd)));
    totals.textContent=book?.total ? " · "+money(book.total)+" EIC assets"+(items.length!==rows.length?" shown":""):"";
  }
  const interactionCount=Object.keys(listDetail.outreach?.interactions||{}).length;
  const filterCount=Object.values(filters).filter(Boolean).length+interactionCount+(listDetail.outreach?.kind && listDetail.outreach.kind!=="all"?1:0);
  const summary=listsBack.querySelector(".member-filters summary");
  summary.textContent=filterCount?"Filters ("+filterCount+")":"Filters";
  summary.classList.toggle("has-filter",!!filterCount);
  const filtersPanel=listsBack.querySelector("#memberFilters");
  summary.title=[...filtersPanel.querySelectorAll("input:checked")].map(i=>i.parentElement.textContent.trim())
    .concat(interactionCount || listDetail.outreach?.kind && listDetail.outreach.kind!=="all" ?
      [...filtersPanel.querySelectorAll("select")].filter(s=>s.value && !s.disabled && s.offsetWidth).map(s=>s.selectedOptions[0]?.textContent):[]).join(" · ") || "Filter members";
  listsBack.querySelector("[data-clear-member]").hidden=!filterCount;
  const subset=!!key || filterCount>0;
  const bar=listsBack.querySelector(".list-member-actions");
  bar.setAttribute("aria-label",subset?"Shown contacts":"Whole list");
  bar.querySelector(".list-action-scope").textContent=subset ? rows.length+" shown" : "Whole list";
  for (const button of bar.querySelectorAll("[data-lists]")){
    button.dataset.original ||= button.dataset.lists;
    button.dataset.lists=subset ? button.dataset.original+"-shown" : button.dataset.original;
    button.disabled=!rows.length;
  }

  const body = listsBack.querySelector(".list-scroll");
  body.innerHTML = rows.length ? `<ul class="lists-ul">${listDetail.activityView ? listActivityHeader(order) : ""}${rows.map(it =>
    `<li class="lists-row list-member-row${listDetail.activityView?" member-wide":""}">
      ${smart ? "" : `<input type="checkbox" data-list-member-select="${esc(it.crd)}"
        aria-label="Select ${esc(it.name || it.crd)}"${selected.has(String(it.crd)) ? " checked" : ""}>`}
      <button type="button" class="list-open" data-lists="preview" aria-expanded="${listDetail.expandedMember===String(it.crd)}" data-id="${esc(it.crd)}">
        <span class="member-name"><b>${esc(it.name || "Unnamed")}</b><span class="advisor-signals">${advisorSignals(it.crd)}</span></span>
        <small title="${esc(it.firm||"")}">${esc(it.firm||"")}</small>
        <span class="member-place">${esc([it.city,it.state].filter(Boolean).join(", "))}</span>
      </button>${listDetail.activityView ? listDatesMarkup(it.crd) : ""}${listDetail.reordering && listDetail.order==="saved" && rows.length===items.length ? `<div class="member-tools">${[-1,1].map(step=>`<button class="ask-btn" data-lists="reorder" data-step="${step}" data-id="${esc(it.crd)}" aria-label="Move ${esc(it.name)} ${step<0?"up":"down"}">${step<0?"↑":"↓"}</button>`).join("")}</div>` : listWorkspace?.owner?"":`<div class="member-tools">${memberQuickActions(it,null)}${quickButton(it.crd)}</div>`}
      </li>`).join("")}</ul>`
    : `<p class="lists-none">${items.length ? 'No matching members. <button type="button" class="mini" data-clear-search>Clear search and filters</button>' : "No members yet. Use + on an advisor to add to the active list."}</p>`;
  const reset=body.querySelector("[data-clear-search]");
  if(reset)reset.onclick=()=>{
    listDetail.query="";listDetail.attributes={};listDetail.outreach={kind:"all"};listDetail.scroll=0;
    paintListEdit();focusListDialog("#listMemberSearch");
  };
  memberPreview(listDetail);
  body.scrollTop = listDetail.scroll;
  paintListSelection();
}

function paintListSelection(){
  const status = listsBack?.querySelector("[data-list-selection]");
  if (!status || !listDetail) return;
  const count = listDetail.selected.size;
  status.textContent = count ? `${count.toLocaleString()} selected` : "";
  const boxes = [...listsBack.querySelectorAll("[data-list-member-select]")];
  const shownSelected = boxes.filter(box => box.checked).length;
  if(count>shownSelected)status.textContent+=` · ${count-shownSelected} outside view`;
  const selectShown = listsBack.querySelector("#listSelectShown");
  selectShown.disabled = !boxes.length;
  selectShown.checked = boxes.length > 0 && shownSelected === boxes.length;
  selectShown.indeterminate = shownSelected > 0 && shownSelected < boxes.length;
  const label = boxes.length === listDetail.items.length ? "Select all" : "Select";
  listsBack.querySelector("[data-select-shown-label]").textContent = !boxes.length ? "Select shown"
    : `${label} ${boxes.length.toLocaleString()}${label === "Select" ? " shown" : ""}`;
  listsBack.querySelector(".list-selection-actions").hidden = !count;
}

async function readSelectedMembers(detail, owner){
  const selection = new Set(detail.selected);
  const saved = await Dial.readList(detail.id, owner?.id);
  const items = saved.items.filter(item => selection.has(String(item.crd)));
  if (items.length !== selection.size)
    throw new Error("List membership changed. Reopen the list and check your selection.");
  return { ...saved, items };
}

function listAction(label, action, attribute, disabled){
  const call = label === "Call";
  return `<button type="button" class="action-icon-btn${call ? " primary" : ""}"
    data-lists="${action}" ${attribute}${disabled}><svg aria-hidden="true"><use href="#icon-action-${label === "Add to List" ? "add" : label.toLowerCase()}"/></svg>${label}</button>`;
}

function paintListEdit(){
  const d = listDetail;
  if (!listsBack || !d) return;
  listsBack.classList.toggle("expanded",!!d.activityView);
  const n = d.items.length;
  const owner = listWorkspace?.owner;
  const id = esc(d.id);
  const disabled = n ? "" : " disabled";
  listsBack.innerHTML = `<div class="ask lists lists-workspace list-member-workspace" aria-labelledby="listsWorkspaceTitle">
    <div class="list-toolbar">
      <button type="button" class="ask-btn ghost" data-lists="edit-back">← Lists</button>
      <button type="button" class="ask-btn ghost list-view-toggle" data-lists="activity-view" aria-pressed="${!!d.activityView}">
        <svg aria-hidden="true" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M10 10v10M16 10v10"/></svg>
        ${d.activityView?"Compact view":"Activity view"}</button>
      <button type="button" class="ask-btn ghost list-close" data-lists="close" aria-label="Close Lists" title="Close Lists">×</button>
    </div>
    <div class="list-member-title">
      <div>
        <h3 id="listsWorkspaceTitle" tabindex="-1">${esc(d.name)}</h3>
        <p class="list-meta">${owner ? managingLists(owner) : ""}${n.toLocaleString()} ${n === 1 ? "contact" : "contacts"}${d.smart ? " · Smart view" : Dial.capacity(n)}<span data-member-assets title="Shared accounts counted once"></span></p>
        ${listUsageBadges(d.smart ? "smart" : "list", d.smart || d.id)}
        <span data-runs>${d.smart?"":runPreview({type:"list",id:d.id})}</span>
      </div>
      ${!d.smart && !owner ? '<button type="button" class="ask-btn member-add" data-lists="import-open">＋ Add contacts</button>':""}
      ${d.smart ? "" : `<details class="list-options"><summary class="ask-btn" aria-label="List actions">⋯</summary>
        <div>
          <button type="button" class="ask-btn" data-lists="reorder-mode">${d.reordering?"Finish reordering":"Reorder contacts"}</button>
          <button type="button" class="ask-btn" data-lists="rename" data-id="${id}">Rename</button>
          <button type="button" class="ask-btn" data-lists="duplicate" data-id="${id}">Duplicate</button>
          <button type="button" class="ask-btn" data-lists="empty" data-id="${id}"${disabled}>Clear contacts</button>
          <button type="button" class="ask-btn grave" data-lists="drop" data-id="${id}">Delete list</button>
        </div></details>`}
    </div>
    <div class="list-toolbar list-member-actions" role="group" aria-label="Whole list">
      <span class="list-action-scope">Whole list</span>
      ${d.smart ? listAction("Call", "flag-call", `data-kind="${esc(d.smart)}"`, disabled)
        : !owner ? listAction("Call", "call", `data-id="${id}"`, disabled) : ""}
      ${listAction("Email", "email", `data-id="${id}"`, disabled)}
      ${listAction("Map", "filter-map", `data-id="${id}"`, disabled)}
      ${listAction("CSV", "export", `data-id="${id}"`, disabled)}
    </div>
    ${d.reordering?'<button class="ask-btn" data-lists="reorder-mode">Done reordering</button>':""}
    <div class="list-toolbar member-find" ${d.reordering?"hidden":""}>
      <input type="search" id="listMemberSearch" class="ask-name" value="${esc(d.query)}" placeholder="Search members" aria-label="Search members">
      <select id="listMemberSort" class="ask-name" aria-label="Sort members">
        <option value="saved">List order</option>${directorySortOptions(d.order)}
        ${listActivityColumns.map(([key,label])=>`<option value="${key}"${d.order===key?" selected":""}>${label}</option>
          <option value="${key}-asc"${d.order===key+"-asc"?" selected":""}>${label} (oldest)</option>`).join("")}
      </select>
      <details class="member-filters" ${d.filtersOpen?"open":""}><summary aria-controls="memberFilters">Filters</summary></details>
    </div>
    <div class="member-filter-panel" id="memberFilters" ${d.filtersOpen && !d.reordering?"":"hidden"}>
      <div class="desk-roster-filters">
        ${Object.entries({act:"In ACT!",direct:"Direct",assets:"EIC assets",ranked:"Ranked"}).map(([key,name])=>
          `<label><input type="checkbox" data-member-option="${key}" ${d.attributes?.[key]?"checked":""}>${name}</label>`).join("")}
      </div>
      ${historyControls("members",d.outreach)}
      <div class="member-filter-help"><details><summary>About activity coverage</summary>
        <small>Recorded activity only. Coverage varies by mailbox. Interactions include replies, connected calls and meetings.</small></details>
        <button type="button" data-clear-member hidden>Clear filters</button></div></div>
    ${d.smart ? "" : `<div class="list-toolbar list-selection">
      <label class="list-select-shown"><input type="checkbox" id="listSelectShown"><span data-select-shown-label></span></label>
      <span data-list-selection role="status"></span></div>
    <div class="list-toolbar list-selection-actions" role="group" aria-label="Selected contacts" hidden>
      ${owner ? "" : listAction("Call", "call-selected", "", "")}
      ${listAction("Email", "email-selected", "", "")}
      ${listAction("Add to List", "add-selected", "", "")}
      <button type="button" class="ask-btn grave" data-lists="remove-members">Remove</button>
    </div>`}
    ${d.activityView ? '<div class="list-activity-note">My activity &middot; None means no record was found</div>' : ""}
    <div class="list-scroll"></div>
    ${owner?"":quickBar("＋ Add to")}
  </div>`;
  const toggle=listsBack.querySelector(".member-filters");
  toggle.ontoggle=()=>{
    if (listDetail!==d || !toggle.isConnected) return;
    d.filtersOpen=toggle.open;
    listsBack.querySelector("#memberFilters").hidden=!toggle.open;
  };
  listsBack.querySelector("[data-clear-member]").onclick=()=>{
    d.selected.clear();d.attributes={};d.outreach={kind:"all"};d.scroll=0;
    paintListEdit();
  };
  paintListMemberRows();
}

async function selectSavedList(id){
  if (!listsBack) return;
  const request = ++listSelectionRequest;
  const owner = listWorkspace?.owner;
  captureListScroll();
  const saved = await Dial.readList(id, owner?.id);
  if (!listsBack || request !== listSelectionRequest || owner !== listWorkspace?.owner) return;
  listDetail = { ...saved, query:"", order:"saved", selected:new Set(), scroll:0 };
  if (saved.items.some(it=>ActAddresses.isContactKey(it.crd))) {
    const detail=listDetail;
    ActAddresses.loadListContacts(saved.items).then(()=>{
      if (listsBack && listDetail===detail) {captureListScroll();paintListMemberRows();}
    }).catch(()=>{});
  }
  if(!owner)rememberList(saved.id);
  listDirectory.selected = { type:"list", id:saved.id };
  audiencePreview = null;
  paintListEdit();
  focusListDialog("#listsWorkspaceTitle");
}

function updateListDetail(saved){
  if (listDetail?.id !== saved.id) return;
  if(!listWorkspace&&quickTarget?.id===saved.id)quickTarget.members=new Set(saved.items.map(row=>String(row.crd)));
  captureListScroll();
  const present = new Set(saved.items.map(item => String(item.crd)));
  const selected = new Set([...listDetail.selected].filter(id => present.has(id)));
  listDetail = { ...listDetail, ...saved, selected };
  if (listsBack) paintListEdit();
}

/* Key contacts and due-diligence contacts, as two standing lists.
 *
 * Only the ones we can place: a flagged advisor whose pins are not loaded has
 * no coordinates to call from, so the count says how many are in view rather
 * than implying the flag set is smaller than it is.
 */
function flaggedAdvisors(kind){
  const out = [];
  for (const [crd, f] of Dial.state.flags) {
    if (!f[kind]) continue;
    // Mine only. dial.js owns the membership test, so the two views and
    // the card control cannot disagree about whose flag this is.
    if (!Dial.flaggedByMe(crd, kind)) continue;
    const c = contactFor(crd);
    out.push({ crd, name: advisorDisplayName(crd, f.name) || `CRD ${crd}`,
               firm: (c && c.cn) || "", callable: !!(c && (c.w || c.c)) });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/* Turn a standing flag list into a real, open call list.
 *
 * One function because there are now two ways in -- the Call button in the
 * list manager and the entry in the dialer's picker -- and two code paths
 * building "the same" list differently is how they end up not being the same
 * list. `start` is the only difference: picking from the dropdown switches to
 * a list, it does not begin dialling.
 */
async function openFlagList(kind, { start = false } = {}){
  const label = (ROLE_META[kind] || ROLE_META.key).label;
  const people = flaggedAdvisors(kind).filter(p => p.callable);
  if (!people.length) { showNotice(`Nobody on ${label} has a number on file.`); return false; }
  const existing = (Dial.state.lists || []).find((list) => standingKindOf(list.id) === kind);
  // dialSnapshot builds the same item shape every other queue add uses --
  // name, firm, phone, city, state, email -- so a flag list behaves like any
  // other list once it is open.
  const members=people.map(p=>dialSnapshot(p.crd));
  if (Dial.listParts(label,members.filter(m=>m.phone && !m.unconfirmed && !Dial.isDnc(m.crd))).length>1) {
    showNotice("This view exceeds the call queue limit. Select a smaller group to call.");
    return false;
  }
  const result = await Dial.replaceList(existing ? existing.id : ROLE_LIST_IDS[kind], label,
    members, { phoneOnly: true, deleteIfEmpty: true });
  if (!result.added) {
    showNotice(`Nobody on ${label} is currently eligible for the calling queue.`);
    renderDialer();
    return false;
  }
  if (start) Dial.start();
  renderDialer();
  return true;
}

function listImportPlan(){
  if (!listImport || !listImport.resolved) return null;
  const base = listImport.resolved.matched;
  const rankedIds = new Set();
  if (listImport.ranked) {
    for (const crd of Object.keys((BARRONS && BARRONS.advisors) || {})) rankedIds.add(crd);
    // Forbes has inferred name matches; use its confirmed CRD rows for a
    // cross-territory email list assembled without individual review.
    for (const [crd, entries] of Object.entries((FORBES && FORBES.advisors) || {}))
      if (entries.some(entry => entry[3] === "c")) rankedIds.add(crd);
  }
  const combined = listImport.ranked
    ? ListImport.unionRanked(base, CONTACTS.advisors, ADV_INDEX, rankedIds,
        state => STATE_TO_TERRITORY[state] || "",
        contact => Dial.tierCanEmail(contact.t, contact.src),
        listImport.ranked === "all")
    : { people:base, added:0, unavailable:0 };
  const policy = audienceTerritoryPolicy({
    rows:combined.people.map(person => ({ person, owner:territoryFor(person.state) })),
    matches:combined.people.length,
  });
  const allowed = new Set(policy.rows.map(row => row.person.crd));
  const people = combined.people.filter(person =>
    allowed.has(person.crd) && !Dial.isDnc(person.crd));
  const groups = new Map();
  for (const person of people) {
    const territory = listImport.split ? person.territory : "All territories";
    if (!groups.has(territory)) groups.set(territory, []);
    groups.get(territory).push(person);
  }
  return { ...combined, people, groups, scope:policy,
    dnc:combined.people.filter(person => Dial.isDnc(person.crd)).length,
    added:people.filter(person => person.source === "Ranked").length };
}

function listImportName(territory, people){
  const base = String(listImport.name || "").trim();
  if (!listImport.split) return base;
  const owner = territoryFor(people[0].state);
  const code = String(owner && owner.c || "").toUpperCase();
  if (!/^[A-Z]{2,4}$/.test(code))
    throw new Error("The owner code for " + territory + " is unavailable.");
  if (people.some(person => {
    const rep = territoryFor(person.state);
    return !rep || rep.c !== code;
  })) throw new Error("Territory ownership changed within " + territory + ". Review assignments first.");
  return base + "-" + code;
}

function listImportExceptions(){
  if (!listImport || !listImport.resolved) return [];
  const result = listImport.resolved;
  const policy = audienceTerritoryPolicy({
    rows:result.matched.map(person => ({ person, owner:territoryFor(person.state) })),
    matches:result.matched.length,
  });
  const allowed = new Set(policy.rows.map(row => row.person.crd));
  return [
    ...result.unmatched.map(email => [email, "No current app contact has this email"]),
    ...result.ambiguous.map(email => [email, "Email belongs to multiple advisor records"]),
    ...result.ineligible.map(email => [email, "Advisor record or approved email route unavailable"]),
    ...result.noTerritory.map(email => [email, "Mapped office territory unavailable"]),
    ...result.matched.filter(person => !allowed.has(person.crd))
      .map(person => [person.email, "Outside this account's territory coverage"]),
    ...result.matched.filter(person => Dial.isDnc(person.crd))
      .map(person => [person.email, "Firm do-not-call"]),
  ];
}

function importParts(name,people) {
  // Use the same snapshot sizes for the preview and for the final write.
  let offset=0;
  return Dial.listParts(name,people.map(listImportSnapshot)).map(part=>{
    const start=offset;
    offset+=part.added;
    return {name:part.name,people:people.slice(start,offset)};
  });
}

function paintListImporter(){
  if (!listsBack || !listImport) return;
  listsBack.classList.remove("expanded");
  const imp = listImport, result = imp.resolved, plan = listImportPlan();
  const exceptions = listImportExceptions();
  const merge = plan && imp.target ? mergeListContacts(imp.target.items,plan.people) : null;
  let groups = "";
  if (plan) for (const [territory, people] of plan.groups) {
    let label = territory;
    try { label = listImportName(territory, people); } catch {}
    if (!imp.target) for (const part of importParts(label,people))
      groups += '<li><b>' + esc(part.name) + '</b><span>' + part.people.length.toLocaleString()
        + ' people | ' + esc(territory) + '</span></li>';
  }
  listsBack.innerHTML =
    '<div class="ask lists lists-workspace list-import-workspace" aria-label="Import email list">'
      + `<div class="lists-title"><div><h3>${imp.target?"Add contacts":"Import contacts"}</h3>
        <p>${imp.target?"Adding to "+esc(imp.target.name):"Match email addresses and review before creating lists."}</p></div>
        <button type="button" class="ask-btn ghost" data-lists="import-back">Back</button></div>`
      + importSource(imp)
    + (imp.fileName ? '<p class="list-import-file">Selected: ' + esc(imp.fileName) + '</p>' : '')
    + (imp.parsed ? '<button type="button" class="ask-btn ghost" data-lists="import-reset">Start over</button>' : '')

    + (imp.error ? '<p class="lists-error" role="alert">' + esc(imp.error) + '</p>' : '')
    + (result ? '<div class="list-import-summary"><b>' + imp.parsed.rows + ' rows · ' + result.matched.length
        + ' matched</b><span>' + result.unmatched.length + ' unmatched | ' + imp.parsed.duplicateRows + ' duplicate rows | '
        + imp.parsed.invalidRows + ' invalid rows | ' + exceptions.length + ' need review</span></div>' : '')
    + (exceptions.length ? '<button type="button" class="ask-btn list-import-review-download" data-lists="import-exceptions">Download review CSV</button>' : '')
    + (merge ? `<div class="list-import-summary"><b>${merge.added} new ${merge.added===1?'contact':'contacts'}</b> · ${merge.duplicates} already on this list${Dial.capacity(imp.target.items.length,true)}${merge.items.length>Dial.MAX_QUEUE?" · Review continuation lists before saving.":""}</div>`:"")
    + (result && !imp.target ? '<div class="list-import-options">'
        + '<label class="list-import-field">List name <input id="listImportName" class="ask-name" maxlength="55" value="'
        + esc(imp.name) + '" placeholder="Edward Jones leadership"' + (imp.created.size ? ' disabled' : '') + '></label>'
        + '<label class="list-import-field">Also add ranked advisors'
        + '<select id="listImportRanked"' + (imp.created.size ? ' disabled' : '') + '>'
        + '<option value="">No ranked additions</option>'
        + '<option value="same"' + (imp.ranked === "same" ? ' selected' : '')
        + '>At the imported firms</option>'
        + '<option value="all"' + (imp.ranked === "all" ? ' selected' : '')
        + '>Across all firms</option></select></label>'
        + '<label><input id="listImportSplit" type="checkbox"' + (imp.split ? ' checked' : '')
        + (imp.created.size ? ' disabled' : '')
        + '> Split by sales territory and add the salesperson&#39;s initials to each list name</label>'
        + '<label class="list-import-field">Also label everyone on the saved lists'
        + '<select id="listImportRole"' + (imp.created.size ? ' disabled' : '') + '><option value="">No label</option>'
        + '<option value="key"' + (imp.role === "key" ? ' selected' : '') + '>Key Person</option>'
        + '<option value="dd"' + (imp.role === "dd" ? ' selected' : '') + '>Research</option>'
        + '<option value="scheduler"' + (imp.role === "scheduler" ? ' selected' : '') + '>Scheduler</option>'
        + '</select></label><p class="lists-section-note">Labels appear to colleagues; each person&#39;s label records who applied it. Saved lists belong to your account.</p></div>' : '')
    + (plan && !imp.target ? '<div class="list-import-preview"><h4>Lists to create · up to ' + Dial.MAX_QUEUE.toLocaleString() + ' contacts each</h4><ul>'
        + (groups || '<li>No eligible contacts</li>') + '</ul>'
        + '<p>' + plan.people.length + ' unique people | ' + plan.added
        + ' ranked advisors added | ' + plan.dnc + ' excluded by do-not-call'
        + (plan.scope.outside ? ' | ' + plan.scope.outside + ' outside your territory' : '')
        + (plan.unavailable ? ' | ' + plan.unavailable + ' ranked records lack an approved email or territory' : '')
        + '</p><p class="lists-section-note">' + plan.scope.text + '</p></div>' : '')
    + (imp.saved ? '<p class="list-import-status" role="status">' + esc(imp.saved) + '</p>' : '')
    + (result ? '<div class="list-import-actions"><button type="button" class="ask-btn primary" data-lists="import-save"'
        + (imp.busy || imp.preview || imp.finished || !plan || !plan.people.length || merge?.added===0 ? ' disabled' : '')
        + '>' + (imp.target ? 'Add '+merge.added+(merge.added===1?' contact':' contacts') : imp.finished ? 'Saved' : imp.created.size ? 'Continue saving' : 'Create lists') + '</button>'
        + '<button type="button" class="ask-btn ghost" data-lists="import-back">Done</button></div>' : '')
    + '</div>';
  wireImport(imp);
  const field = listsBack.querySelector("#listImportFile");
  if (field) field.addEventListener("change", readListImportFile);
  for (const selector of ["#listImportRanked", "#listImportSplit", "#listImportRole"]) {
    const control = listsBack.querySelector(selector);
    if (control) control.addEventListener("change", updateListImportChoice);
  }
  const name = listsBack.querySelector("#listImportName");
  if (name) name.addEventListener("input", () => {
    imp.name = name.value;
    if (!plan) return;
    const labels = listsBack.querySelectorAll(".list-import-preview li b");
    let i=0;
    for (const [territory,people] of plan.groups) {
      let label=territory;
      try {label=listImportName(territory,people);} catch {}
      for (const part of importParts(label,people)) labels[i++].textContent=part.name;
    }
  });
}

function columnLabel(i) {
  return (i>=26 ? columnLabel(Math.floor(i/26)-1) : "") + String.fromCharCode(65+i%26);
}

function importSource(imp) {
  if (imp.busy) return '<span role="status">Reading contacts…</span>';
  if (imp.created.size || imp.finished) return "";
  const p=imp.preview;
  if (p) {
    const {rows,width,column,header}=p;
    return `<div class="import-mapping">
      <strong>${esc(imp.book.name)}</strong>
      ${imp.book.names.length>1 ? `<label class="list-import-field">Worksheet<select id="importSheet">${imp.book.names.map((name,i)=>`<option value="${i}" ${i===p.index?"selected":""}>${esc(name)}</option>`).join("")}</select></label>` : ""}
      ${width ? `<label class="list-import-field">Email column<select id="importColumn">${Array.from({length:width},(_,i)=>`<option value="${i}" ${i===column?"selected":""}>${columnLabel(i)} · ${esc(String(rows[0]?.[i]||"").slice(0,65))}</option>`).join("")}</select></label>
      <label><input type="checkbox" id="importHeader" ${header?"checked":""}> First row contains headings</label>
      <div class="import-sample"><table><thead><tr>${Array.from({length:width},(_,i)=>`<th class="${i===column?"chosen":""}">${columnLabel(i)} ${header?esc(rows[0][i]||""):""}</th>`).join("")}</tr></thead>
      <tbody>${rows.slice(+header,+header+5).map(row=>`<tr>${Array.from({length:width},(_,i)=>`<td class="${i===column?"chosen":""}">${esc(row[i]||"")}</td>`).join("")}</tr>`).join("")}</tbody></table></div>
      <button type="button" class="ask-btn primary" id="importMatch">Review ${rows.length-Number(header)} ${rows.length-Number(header)===1?'row':'rows'}</button>` : "No data on this sheet. Choose another sheet or file."}
      <button type="button" class="ask-btn ghost" id="importCancel">Cancel selection</button></div>`;
  }
  return `${imp.target && !imp.parsed ? `<label class="list-import-field">Find an advisor<input id="importSearch" type="search" class="ask-name" placeholder="Search advisors by name"></label><div class="import-results"></div>`:""}
    ${imp.book?.names.length>1 ? '<button class="ask-btn" id="importAnother">Add another worksheet</button>':""}
    <label class="import-drop">${imp.parsed?"Add another file":"Choose or drop a file"}<input id="listImportFile" type="file" multiple accept=".xlsx,.csv,.txt">
      <small>Excel (.xlsx), CSV or text · 5 MB per selection · read on this device</small></label>
    <details class="import-paste"><summary>Paste email addresses</summary><textarea aria-label="Pasted contacts" rows="4" placeholder="Paste a column or table from Excel"></textarea>
    <button type="button" class="ask-btn" id="importPaste">Preview pasted contacts</button></details>`;
}

async function loadImportSheet(imp,index){
  imp.busy=true; imp.error=""; paintListImporter();
  try {
    const rows=await imp.book.read(index);
    imp.preview={index,rows,...ListImport.suggestColumn(rows)};
  } catch(error) { imp.error=error.message; imp.preview={index,rows:[],width:0}; }
  finally { imp.busy=false; if(listImport===imp) paintListImporter(); }
}

async function nextImportFile(imp) {
  const file=imp.files.shift();
  if(!file) return;
  imp.busy=true;imp.error="";paintListImporter();
  try {
    imp.book={...await ListImport.workbook(file),name:file.name};
    await loadImportSheet(imp,0);
  } catch(error) {
    imp.busy=false;imp.error=file.name+" — "+error.message;imp.files=[];
    if(listImport===imp) paintListImporter();
  }
}

function wireImport(imp){
  const find=selector=>listsBack.querySelector(selector);
  const bind=(selector,event,fn)=>find(selector)?.addEventListener(event,fn);
  bind("#importSheet","change",e=>loadImportSheet(imp,Number(e.target.value)));
  bind("#importColumn","change",e=>{imp.preview.column=Number(e.target.value);paintListImporter();find("#importColumn").focus();});
  bind("#importHeader","change",e=>{imp.preview.header=e.target.checked;paintListImporter();find("#importHeader").focus();});
  bind("#importMatch","click",()=>matchImport(imp));
  bind("#importAnother","click",()=>loadImportSheet(imp,(imp.lastSheet+1)%imp.book.names.length));
  bind("#importCancel","click",()=>{imp.files=[];imp.preview=null;imp.error="";paintListImporter();});
  bind(".import-drop","dragover",e=>e.preventDefault());
  bind(".import-drop","drop",e=>{e.preventDefault();readListImportFile({target:e.dataTransfer});});
  bind("#importPaste","click",()=>readListImportFile({target:{files:[new File([find(".import-paste textarea").value],"Pasted contacts.txt")]}}));
  const preview=find(".import-sample"), chosen=preview?.querySelector(".chosen");
  if(chosen) preview.scrollLeft=chosen.offsetLeft-preview.offsetLeft-12;
  const results=find(".import-results");
  bind("#importSearch","input",async e=>{
    const input=e.target, query=input.value.trim();
    results.replaceChildren();
    if(query.length<2) return;
    try {
      const hits=await searchContactAttendees(query);
      if(!input.isConnected || input.value.trim()!==query) return;
      if(!hits.length) results.textContent="No matching advisors.";
      for(const hit of hits){
        const btn=document.createElement("button");
        btn.type="button";btn.className="ask-btn";
        btn.disabled=imp.target.items.some(item=>String(item.crd)===hit.id);
        btn.textContent=[hit.name,hit.email||hit.subtitle,btn.disabled?"Already in list":"+ Add"].filter(Boolean).join(" · ");
        btn.onclick=async()=>{
          if(imp.busy) return;
          imp.busy=true;btn.disabled=true;
          try {
            const {items}=await loadActionContacts([hit.id]);
            if(listImport!==imp) return;
            if(Dial.isDnc(hit.id)) throw Error("This advisor is marked do not call.");
            await appendImported(imp,items);
          } catch(error) {imp.error=error.message;imp.busy=false;if(listImport===imp) paintListImporter();}
        };
        results.append(btn);
      }
    } catch(error){results.textContent=error.message;}
  });
}

async function appendImported(imp, additions) {
  const target=imp.target;
  const result=await saveListSelection(target.name,additions,target);
  if(!result)return;
  const {saved,added}=result;
  if(!added) throw Error("These contacts already belong to this list.");
  if(listImport===imp){
    listImport=null;
    updateListDetail(saved);
    showNotice("Added "+added+" to "+result.destination);
  }
}

async function readListImportFile(event){
  const files = [...(event.target.files || [])], imp = listImport;
  if (!files.length || !imp || imp.busy || imp.created.size) return;
  if(files.some(file=>!/[.](csv|txt|xlsx)$/i.test(file.name)) || files.reduce((n,f)=>n+f.size,0)>5*1024*1024){
    imp.error="Choose Excel (.xlsx), CSV or text files under 5 MB total.";return paintListImporter();
  }
  imp.files=files;
  return nextImportFile(imp);
}

async function matchImport(imp) {
  const p=imp.preview;
  if(!p || imp.busy) return;
  imp.busy=true;imp.error="";paintListImporter();
  try {
    const parts=[ListImport.selectedEmails(p.rows,p.column,p.header)];
    const before = imp.parsed || { emails:[], rows:0, duplicateRows:0, invalidRows:0 };
    const combined = new Set(before.emails);
    let repeats = 0;
    for (const part of parts) for (const email of part.emails) {
      if (combined.has(email)) repeats++;
      else combined.add(email);
    }
    const parsed = {
      emails:[...combined], rows:before.rows + parts.reduce((n, part) => n + part.rows, 0),
      duplicateRows:before.duplicateRows + repeats
        + parts.reduce((n, part) => n + part.duplicateRows, 0),
      invalidRows:before.invalidRows + parts.reduce((n, part) => n + part.invalidRows, 0),
    };
    await Promise.all([loadContacts(), loadAdvisorIndex(), ensureAudienceIdentity(),
      SUPPORT.territories === "ready" ? Promise.resolve() : loadTerritories(), dialReady]);
    if (!CONTACTS_READY || !ADV_INDEX || SUPPORT.territories !== "ready")
      throw new Error("Current contact, advisor, or territory data could not be loaded.");
    if (!ME)
      throw new Error("Your account identity could not be checked. Reopen the importer and try again.");
    if(parsed.rows>10000) throw Error("Choose up to 10,000 total rows.");
    imp.parsed = parsed;
    const book=imp.book;
    imp.fileName = [imp.fileName, [book.name,book.names.length>1?book.names[p.index]:"",columnLabel(p.column)].filter(Boolean).join(" · ")].filter(Boolean).join(", ");
    if (!imp.name) imp.name = book.name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim().slice(0, 55);
    imp.lastSheet=p.index;
    imp.preview=null;
    imp.resolved = ListImport.resolve(parsed.emails, CONTACTS.advisors, ADV_INDEX,
      state => STATE_TO_TERRITORY[state] || "",
      contact => Dial.tierCanEmail(contact.t, contact.src));
  } catch (error) {
    imp.error = error.message || "The file could not be read.";
  } finally {
    imp.busy = false;
    if (listImport === imp) {
      if (!imp.error && imp.files.length) await nextImportFile(imp);
      else paintListImporter();
    }
  }
}

async function updateListImportChoice(){
  const imp = listImport;
  if (!imp || imp.created.size) return;
  imp.name = (listsBack.querySelector("#listImportName") || {}).value || "";
  imp.split = !!(listsBack.querySelector("#listImportSplit") || {}).checked;
  imp.role = (listsBack.querySelector("#listImportRole") || {}).value || "";
  imp.ranked = (listsBack.querySelector("#listImportRanked") || {}).value || "";
  imp.error = ""; imp.saved = "";
  if (imp.ranked && (SUPPORT.barrons !== "ready" || SUPPORT.forbes !== "ready")) {
    imp.busy = true; paintListImporter();
    await Promise.all([
      SUPPORT.barrons === "ready" ? Promise.resolve() : loadBarrons(),
      SUPPORT.forbes === "ready" ? Promise.resolve() : loadForbes(),
    ]);
    imp.busy = false;
    if (SUPPORT.barrons !== "ready" || SUPPORT.forbes !== "ready") {
      imp.ranked = false;
      imp.error = "Ranked advisor data is unavailable. The CSV matches are still ready.";
    }
  }
  if (listImport === imp) {
    const focus = document.activeElement && document.activeElement.id;
    paintListImporter();
    if (focus) (listsBack.querySelector("#" + focus) || {}).focus?.();
  }
}

function downloadListImportExceptions(){
  const rows = listImportExceptions();
  if (!rows.length) return;
  const cell = value => '"' + String(value).replace(/^[=+@-]/, "'$&").replace(/"/g, '""') + '"';
  const csv = "Email,Reason\r\n" + rows.map(row => row.map(cell).join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob(["\uFEFF" + csv], { type:"text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url; link.download = "list_import_review.csv"; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function listImportSnapshot(person){
  return {
    crd:person.crd, name:person.name, firm:person.firm, phone:person.phone,
    phoneKind:person.phoneKind, city:person.city, state:person.state,
    email:person.email, unconfirmed:false, identityApproved:true,
    emailConfirmed:true, emailEligibilityKnown:true,
    emailTierKey:Dial.emailTierKey(), contactTier:person.contactTier,
    contactSource:person.contactSource, contactRouteVersion:DATA_VERSION,
  };
}

async function saveListImport(){
  const imp = listImport, plan = listImportPlan();
  if (!imp || !plan || imp.busy || imp.finished || !plan.people.length) return;
  if (plan.scope.kind === "unassigned")
    throw new Error("No sales territory is assigned to this account. Ask an administrator to assign coverage.");
  if (imp.preview) return;
  if (imp.target) {
    imp.busy=true;
    try { await appendImported(imp,plan.people.map(listImportSnapshot)); }
    finally { imp.busy=false; }
    return;
  }
  imp.name = String((listsBack.querySelector("#listImportName") || {}).value || imp.name).trim();
  if (!imp.name || imp.name.length > 55)
    throw new Error("Choose a list name of 1 to 55 characters.");
  const grouped = [...plan.groups].flatMap(([territory,people]) =>
    importParts(listImportName(territory,people),people));
  if (new Set(grouped.map(g=>g.name.toLowerCase())).size!==grouped.length)
    throw Error("Some list names overlap. Shorten the name or change the territory grouping.");
  for (const group of grouped) {
    // Azure Table measures strings in UTF-16, not the UTF-8 bytes TextEncoder
    // reported. Keep the import preview below the server's entity budget.
    if (JSON.stringify(group.people.map(listImportSnapshot)).length * 2 > 850 * 1024)
      throw new Error(group.name + " exceeds the saved-list storage limit. Narrow the selection.");
    if (!imp.created.has(group.name) && Dial.state.lists.some(row =>
      row.name.toLowerCase() === group.name.toLowerCase()))
      throw new Error("A list named " + group.name + " already exists. Choose another name.");
  }
  if (!imp.created.size && !confirm("Create " + grouped.length + " list"
      + (grouped.length === 1 ? "" : "s") + " for " + plan.people.length
      + " people?"+(grouped.length>1 ? "\n\n"+grouped.slice(0,8).map(g=>g.name+" — "+g.people.length.toLocaleString()).join("\n")+(grouped.length>8?"\nSee the preview for all lists.":"") : "")
      + (plan.scope.kind === "cross_territory"
        ? "\n\nThis list spans sales territories. Review the territory groups and advisor ownership before outreach."
        : "")
      + (imp.role ? "\n\nThe selected role label will also be visible to colleagues." : ""))) return;
  imp.busy = true; imp.error = ""; paintListImporter();
  try {
    for (const group of grouped) {
      if (imp.created.has(group.name)) continue;
      const id = "import-" + crypto.randomUUID();
      // Save directly so a seven-list import does not switch or interrupt the
      // salesperson's active calling queue on every territory.
      const response = await fetch("/api/queue", {
        method:"PUT", credentials:"same-origin",
        headers:{ "Content-Type":"application/json" },
        body:JSON.stringify({
          id, name:group.name, items:group.people.map(listImportSnapshot),
          cursor:0, cycle:1, cycleStartedUtc:new Date().toISOString(),
        }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "This list could not be saved.");
      if (result.dropped || result.items.length !== group.people.length)
        throw new Error(group.name + " saved " + result.items.length + " of "
          + group.people.length + " people. Review this list before sending.");
      imp.created.add(group.name);
    }
    if (imp.role) {
      const entries = plan.people.map(person => ({
        crd:person.crd, name:person.name, firmCrd:person.firmCrd,
      }));
      for (let i = 0; i < entries.length; i += 200) {
        const response = await fetch("/api/flags", {
          method:"POST", credentials:"same-origin",
          headers:{ "Content-Type":"application/json" },
          body:JSON.stringify({ kind:imp.role, entries:entries.slice(i, i + 200) }),
        });
        const body = await response.json();
        if (!response.ok || body.failed && body.failed.length)
          throw new Error("Lists were saved, but some role labels need retrying.");
      }
      await Dial.fetchFlags();
    }
    await Dial.loadLists();
    renderDialer();
    imp.saved = "Saved " + imp.created.size + " list" + (imp.created.size === 1 ? "" : "s")
      + " with " + plan.people.length + " people"
      + (imp.role ? " and their role labels." : ".");
    imp.finished = true;
  } catch (error) {
    imp.error = error.message || "The import stopped. Lists already saved are shown above.";
    await Dial.loadLists().catch(() => {});
  } finally {
    imp.busy = false;
    if (listImport === imp) paintListImporter();
  }
}

// Only fetch membership for visible lists. Cache by the list summary object so a
// refresh (including a same-count membership change) invalidates the total.
const directoryBooks=new WeakMap();
let directoryLoads=0;
const directoryQueue=[];
function showDirectoryBook(node,list,owner){
  if(!list?.count||!ACT_ASSETS?.accounts)return;
  directoryQueue.push({node,list,owner});
  fillDirectoryBooks();
}
function fillDirectoryBooks(){
  while(directoryLoads<2&&directoryQueue.length){
    const {node,list,owner}=directoryQueue.shift();
    if(!node.isConnected)continue;
    let book=directoryBooks.get(list);
    if(!book){
      book=Promise.resolve(list.items?list:Dial.readList(list.id,owner))
        .then(saved=>teamBook(saved.items.map(item=>String(item.crd)))?.total);
      directoryBooks.set(list,book);
    }
    directoryLoads++;
    book.then(total=>{
      if(node.isConnected&&total>0)node.textContent=" · "+money(total)+" EIC assets";
    }).catch(()=>directoryBooks.delete(list)).finally(()=>{directoryLoads--;fillDirectoryBooks();});
  }
}
let directoryObserver;
function paintListDirectoryRows(){
  const host = listsBack?.querySelector(".list-directory-rows");
  if (!host) return;
  directoryObserver?.disconnect();
  const entries = currentWorkspaceLists().filter(list => !standingKindOf(list.id)).map(list => ({
    id:list.id, name:list.name, type:"list", action:"edit-open",
    subtitle:`${list.count.toLocaleString()} ${list.count === 1 ? "contact" : "contacts"}${Dial.capacity(list.count)}`,
  }));
  if (!listWorkspace) {
    for (const audience of dynamicAudiences)
      entries.push({ id:audience.id, name:audience.name || "Untitled filter", type:"filter",
        action:"audience-open", subtitle:audience.scopeLabel || audience.definition?.scope?.label || "" });
    for (const [kind, meta] of Object.entries(ROLE_META)) {
      const count = flaggedAdvisors(kind).length;
      entries.push({ id:kind, name:meta.label, type:"smart", action:"smart-open",
        subtitle:`${count.toLocaleString()} ${count === 1 ? "contact" : "contacts"}` });
    }
  }
  const search = listDirectory.query.toLowerCase().trim();
  const rows = entries.filter(entry => (listDirectory.type === "all" || entry.type === listDirectory.type)
    && entry.name.toLowerCase().includes(search));
  const activeId=quickList()?.id;
  if(!listWorkspace)rows.sort((a,b)=>Number(b.id===activeId)-Number(a.id===activeId)||
    (recentLists.indexOf(a.id)+1||100)-(recentLists.indexOf(b.id)+1||100));
  const labels = { list:"List", filter:"Saved filter", smart:"Smart view" };
  host.innerHTML = (listDirectory.problem ? `<p class="lists-none" role="alert">${esc(listDirectory.problem)}
    <button type="button" class="ask-btn" data-lists="retry">Retry</button></p>` : "")
    + (!listWorkspace && audienceProblem && ["all", "filter"].includes(listDirectory.type) ?
      `<p class="lists-none" role="alert">${esc(audienceProblem)}
      <button type="button" class="ask-btn" data-lists="retry">Retry</button></p>` : "")
    + (rows.length ? `<ul class="lists-ul">${rows.map(entry => {
      const browsed = listDirectory.selected?.type === entry.type && listDirectory.selected.id === entry.id;
      return `<li class="lists-row">
        <button type="button" class="list-open" data-lists="${entry.action}" data-id="${esc(entry.id)}"${browsed ? ' aria-current="true"' : ""}>
          <span class="list-entry-title"><b>${esc(entry.name)}</b>${listUsageBadges(entry.type, entry.id)}</span>
          <small>${labels[entry.type]}${entry.subtitle ? ` · ${esc(entry.subtitle)}` : ""}${entry.type==="list"?'<span data-list-book></span>':""}</small>${runPreview(entry)}
        </button></li>`;
    }).join("")}</ul>` : listDirectory.loading ? "" : `<p class="lists-none">${search
      ? "No lists match your search." : "No lists in this view."}</p>`);
  const status = listsBack.querySelector("[data-list-directory-status]");
  if (status) status.textContent = listDirectory.loading ? "Loading lists…" : "";
  host.scrollTop = listDirectory.scroll;
  host.onscroll=()=>{if(host.isConnected)listDirectory.scroll=host.scrollTop;};
  if(!listDirectory.loading&&ACT_ASSETS?.accounts&&window.IntersectionObserver){
    const lookup=new Map(currentWorkspaceLists().map(l=>[String(l.id),l]));
    const owner=listWorkspace?.owner?.id;
    directoryObserver=new IntersectionObserver((entries,observer)=>{
      for(const {target,isIntersecting} of entries){
        if(!isIntersecting||!target.isConnected)continue;
        observer.unobserve(target);
        showDirectoryBook(target,lookup.get(target.closest("[data-id]").dataset.id),owner);
      }
    },{root:host});
    host.querySelectorAll("[data-list-book]").forEach(n=>directoryObserver.observe(n));
  }
}

function paintListManager(){
  if (!listsBack) return;
  listsBack.classList.remove("expanded");
  if (listImport) return paintListImporter();
  if (audiencePreview) return paintAudiencePreview();
  if (listDetail) return paintListEdit();
  listsBack.innerHTML = `<div class="ask lists lists-workspace" aria-labelledby="listsWorkspaceTitle">
    <div class="lists-title"><h3 id="listsWorkspaceTitle" tabindex="-1">Lists</h3>
      <button type="button" class="ask-btn ghost list-close" data-lists="close" aria-label="Close Lists" title="Close Lists">×</button></div>
    <div data-list-owner-picker>${listWorkspacePicker()}</div>
    <div class="list-toolbar">
      <button type="button" class="ask-btn primary" data-lists="new">＋ New list</button>
      ${listWorkspace ? "" : `<button type="button" class="ask-btn" data-lists="import-open" title="Import an Excel or CSV file, or paste addresses">↑ Import contacts</button>`}
    </div>
    <div class="list-toolbar">
      <input type="search" id="listDirectorySearch" class="ask-name" value="${esc(listDirectory.query)}" placeholder="Search lists" aria-label="Search lists">
      ${listWorkspace ? "" : `<select id="listDirectoryType" class="ask-name" aria-label="List type">
        ${[["all","All types"],["list","Lists"],["filter","Saved filters"],["smart","Smart views"]]
          .map(([type,label]) => `<option value="${type}"${type === listDirectory.type ? " selected" : ""}>${label}</option>`).join("")}
      </select>`}
    </div>
    ${listWorkspace?"":quickBar()}
    <p class="list-load-status" data-list-directory-status role="status"></p>
    <div class="list-scroll list-directory-rows"></div>
  </div>`;
  paintListDirectoryRows();
}

document.addEventListener("input", e => {
  if (!listsBack?.contains(e.target)) return;
  if (e.target.id === "listDirectorySearch") {
    listDirectory.query = e.target.value;
    listDirectory.scroll = 0;
    paintListDirectoryRows();
  } else if (e.target.id === "listMemberSearch" && listDetail) {
    listDetail.selected.clear();
    listDetail.query = e.target.value;
    listDetail.scroll = 0;
    paintListMemberRows();
  }
});

document.addEventListener("change", e => {
  if (!listsBack?.contains(e.target)) return;
  if (e.target.id === "listDirectoryType") {
    listDirectory.type = e.target.value;
    listDirectory.scroll = 0;
    paintListDirectoryRows();
  } else if (e.target.dataset.memberOption && listDetail) {
    listDetail.selected.clear();
    listDetail.attributes ||= {};
    listDetail.attributes[e.target.dataset.memberOption]=e.target.checked;
    listDetail.scroll=0;
    paintListMemberRows();
  } else if (e.target.id === "listMemberSort" && listDetail) {
    listDetail.order = e.target.value;
    listDetail.scroll = 0;
    paintListMemberRows();
  } else if (e.target.id === "listSelectShown" && listDetail) {
    for (const box of listsBack.querySelectorAll("[data-list-member-select]")) {
      box.checked = e.target.checked;
      if (box.checked) listDetail.selected.add(box.dataset.listMemberSelect);
      else listDetail.selected.delete(box.dataset.listMemberSelect);
    }
    paintListSelection();
  } else if (e.target.dataset.listMemberSelect && listDetail) {
    const id = e.target.dataset.listMemberSelect;
    if (e.target.checked) listDetail.selected.add(id);
    else listDetail.selected.delete(id);
    paintListSelection();
  }
});

document.addEventListener("click", async e => {
  const b = e.target.closest("[data-lists]");
  if (!b || !listsBack || b.disabled) return;
  const act = b.dataset.lists;
  const id = b.dataset.id;
  const l = currentWorkspaceLists().find(x => x.id === id);
  const owner = listWorkspace?.owner;
  const detail = listDetail;
  b.disabled = true;
  try {
    if (act === "close") return closeListManager();
    if (act === "retry") { closeListManager(); return await openListManager(); }
    if (act === "activity-view" && detail) {
      const body=listsBack.querySelector(".list-scroll");
      const top=body.getBoundingClientRect().top+(body.querySelector(".review-columns")?.offsetHeight||0);
      const rows=[...body.querySelectorAll(".list-member-row")];
      const index=rows.findIndex(row=>row.getBoundingClientRect().bottom>top);
      const offset=index<0?0:rows[index].getBoundingClientRect().top-top;
      captureListScroll();
      detail.activityView=!detail.activityView;
      paintListEdit();
      const next=listsBack.querySelector(".list-scroll");
      const anchor=next.querySelectorAll(".list-member-row")[index];
      if(anchor){
        next.scrollTop+=anchor.getBoundingClientRect().top-next.getBoundingClientRect().top
          -(next.querySelector(".review-columns")?.offsetHeight||0)-offset;
        detail.scroll=next.scrollTop;
      }
      return focusListDialog('[data-lists="activity-view"]');
    }
    if (act === "sort-activity" && detail?.activityView && !detail.reordering) {
      const key=b.dataset.key;
      detail.order=detail.order===key?key+"-asc":key;
      listsBack.querySelector("#listMemberSort").value=detail.order;
      detail.scroll=0;
      paintListMemberRows();
      return focusListDialog(`[data-lists="sort-activity"][data-key="${key}"]`);
    }
    if (act === "edit-back" || act === "audience-back") {
      ++listSelectionRequest;
      listDetail = null;
      audiencePreview = null;
      paintListManager();
      return focusListDialog("#listDirectorySearch");
    }
    if (act === "edit-open" && l) return await selectSavedList(id);
    if (act === "smart-open") {
      ++listSelectionRequest;
      captureListScroll();
      const kind = id, meta = ROLE_META[kind];
      if (!meta) return;
      listDetail = { id:ROLE_LIST_IDS[kind], name:meta.label, smart:kind, items:flaggedAdvisors(kind),
        query:"", order:"saved", selected:new Set(), scroll:0 };
      listDirectory.selected = { type:"smart", id:kind };
      paintListEdit();
      return focusListDialog("#listsWorkspaceTitle");
    }
    if (detail && (act.endsWith("-shown") || act==="one-call" || act==="one-email")) {
      const one=act.startsWith("one-");
      const ids=detail.shown.filter(it=>!one || String(it.crd)===id).map(it=>String(it.crd));
      if (!ids.length) return;
      const saved=detail.smart?detail:await Dial.readList(detail.id,owner?.id);
      if (listDetail!==detail || owner!==listWorkspace?.owner) return;
      const lookup=new Map(saved.items.map(it=>[String(it.crd),it]));
      const items=ids.map(key=>lookup.get(key));
      if (items.some(it=>!it)) throw Error("List changed. Reopen and check the contacts.");
      const subset=detail.smart?{items}:{...saved,count:saved.items.length,items};
      if (act==="email-shown" || act==="one-email") return await emailSavedList(subset,owner);
      if (act==="export-shown"){
        if (!await loadContacts()) throw Error("Contact details unavailable.");
        await ActAddresses.loadListContacts(items);
        return exportContactList(detail.name+" · shown",items);
      }
      if (act==="filter-map-shown") return await filterMapByList(detail.id,owner?.id,{...detail,items,name:detail.name+" · shown"});
      if (owner) return;
      await dialReady;
      const fresh=await loadActionContacts(ids,items);
      if (one) {
        const row=fresh.items[0];
        const href=row.phone && !row.unconfirmed && !Dial.isDnc(row.crd) && Dial.routeStatus(row).ok && Dial.telHref(row.crd,row.phone,row);
        if (!href) throw Error("No approved phone route. Check the advisor details.");
        if (confirm("Call "+row.name+" at "+row.phone+"?")) window.location.href=href;
        return;
      }
      if (!await Dial.confirmCallSwitch()) return;
      return await startListFromContacts(fresh.items,detail.name.slice(0,55)+" · "+items.length+" shown");
    }
    if (act==="preview" && detail) {
      const top=b.getBoundingClientRect().top;
      captureListScroll();
      detail.expandedMember=detail.expandedMember===id?null:id;
      paintListMemberRows();
      const next=[...listsBack.querySelectorAll('[data-lists="preview"]')].find(el=>el.dataset.id===id);
      if (next) {
        listsBack.querySelector(".list-scroll").scrollTop+=next.getBoundingClientRect().top-top;
        next.focus({preventScroll:true});
      }
      return;
    }
    if (act === "member" && detail) return await openListMember(id, detail);
    if (detail?.selected.size && ["call-selected","email-selected","add-selected"].includes(act)) {
      if (act === "call-selected" && owner) return;
      const saved = await readSelectedMembers(detail, owner);
      if (listDetail !== detail || owner !== listWorkspace?.owner) return;
      if (act === "email-selected") return await emailSavedList(saved, owner);
      if (act === "add-selected") return await openMapListAction(saved);
      await dialReady;
      if (!await Dial.confirmCallSwitch()) return;
      const { items } = await loadActionContacts(saved.items.map(item => String(item.crd)), saved.items);
      return await startListFromContacts(items, `${saved.name} · ${items.length} selected`);
    }
    if (act === "reorder-mode" && detail && !detail.smart) {
      detail.reordering=!detail.reordering;
      if(detail.reordering) {
        const {query,order,attributes,outreach,filtersOpen}=detail;
        detail.beforeReorder={query,order,attributes,outreach,filtersOpen};
        Object.assign(detail,{query:"",order:"saved",attributes:{},outreach:{kind:"all"},filtersOpen:false});
      } else {
        Object.assign(detail,detail.beforeReorder);
        delete detail.beforeReorder;
      }
      paintListEdit(); return;
    }
    if (act === "reorder" && detail && !detail.smart) {
      const index=detail.items.findIndex(item=>String(item.crd)===id), dest=index+Number(b.dataset.step);
      if(index<0 || !detail.items[dest]) return;
      const items=[...detail.items], current=items[detail.cursor];
      [items[index],items[dest]]=[items[dest],items[index]];
      const saved=await Dial.updateSavedList(detail,{items,cursor:current?items.indexOf(current):detail.cursor},owner?.id);
      if(listDetail===detail) updateListDetail(saved);
      return;
    }
    if (act === "remove-members" && detail?.selected.size) {
      const removed = new Set(detail.selected);
      if (!confirm(`Remove ${removed.size} of ${detail.items.length} contacts from "${detail.name}"${owner ? ` in ${owner.email}'s lists` : ""}?`)) return;
      const anchor = detail.items[detail.cursor];
      const items = detail.items.filter(item => !removed.has(String(item.crd)));
      const anchored = anchor ? items.indexOf(anchor) : -1;
      const removedBefore = detail.items.slice(0, detail.cursor).filter(item => removed.has(String(item.crd))).length;
      const cursor = anchored < 0 ? Math.min(items.length, Math.max(0, (detail.cursor || 0) - removedBefore)) : anchored;
      // Only the stored fields, plus the version read with this selection.
      const saved = await Dial.updateSavedList(detail, { items, cursor }, owner?.id);
      if (listDetail === detail) updateListDetail(saved);
      if (owner && listWorkspace) await refreshDelegatedLists(listWorkspace);
      if(!owner && saved.etag)quickNotice("Removed "+removed.size+" from "+detail.name,async()=>{
        if(saved.id===Dial.state.listId && Dial.queueInProgress())throw Error("The call queue is in progress. Reopen Lists to check membership.");
        reflectMembership(await Dial.updateSavedList(saved,{items:detail.items,cursor:detail.cursor}));
        syncQuickButtons();
      },"Removal undone");
      return;
    }
    if (act === "filter-map" && (l || detail?.smart))
      return await filterMapByList(id, owner?.id, detail?.smart ? detail : null);
    if (act === "export") {
      if (!l && !detail?.smart) return;
      if (!await loadContacts()) throw new Error("Contact details could not be loaded. Retry the export.");
      const saved = detail?.smart ? detail : await Dial.readList(id, owner?.id);
      await ActAddresses.loadListContacts(saved.items || []);
      exportContactList(saved.name || l.name, saved.items || []);
      return;
    }
    if (act === "email" && (l || detail?.smart))
      return await emailSavedList(detail?.smart ? { items:detail.items } : await Dial.readList(id, owner?.id), owner);
    if (act === "call" && l && !owner) {
      await dialReady;
      if (Dial.state.problem) throw new Error(Dial.state.problem);
      if (!await Dial.confirmCallSwitch(id)) return;
      if (id !== Dial.state.listId) {
        Dial.cancelAuto();
        await Dial.openList(id, { resume:false });
      }
      Dial.start();
      renderDialer();
      return closeListManager(false);
    }
    if (act === "flag-call" && detail?.smart && !owner) {
      await dialReady;
      if (!await Dial.confirmCallSwitch()) return;
      if (!await loadContacts()) throw new Error("Contact details could not be loaded.");
      const items = detail.items.map(item => dialSnapshot(item.crd));
      return await startListFromContacts(items, detail.name);
    }
    if (act === "new" || (act === "duplicate" && l)) {
      const name = prompt(act === "new" ? "Name for the new list" : "Name for the copied list",
        act === "new" ? defaultListName() : `${l.name.slice(0, 53)} Copy`)?.trim();
      if (!name) return;
      const items = act === "new" ? [] : (await Dial.readList(id, owner?.id)).items;
      const saved = await Dial.saveNewList(name, items, owner?.id);
      if (!owner) useCreatedList(saved);
      if (owner && listWorkspace) await refreshDelegatedLists(listWorkspace);
      return await selectSavedList(saved.id);
    }
    if (l && ["rename","empty","drop"].includes(act)) {
      const saved = await Dial.readList(id, owner?.id);
      const where = owner ? ` in ${owner.email}'s lists` : "";
      if (act === "rename") {
        const name = prompt("Name for this list", saved.name)?.trim();
        if (!name || name === saved.name) return;
        updateListDetail(await Dial.updateSavedList(saved, { name }, owner?.id));
      } else {
        if (!confirm(`${act === "empty" ? "Clear all contacts from" : "Delete"} "${saved.name}"${where}? ${saved.items.length} contacts.`)) return;
        if (act === "empty") {
          if (!owner && Dial.state.listId === id) Dial.pause();
          updateListDetail(await Dial.updateSavedList(saved, { items:[], cursor:0 }, owner?.id));
        } else {
          if (owner) await Dial.deleteSavedList(id, owner.id);
          else {
            if (Dial.state.listId === id) Dial.pause();
            await Dial.deleteList(id);
          }
          listDetail = null;
          listDirectory.selected = null;
          paintListManager();
        }
      }
      if (owner && listWorkspace) {
        await refreshDelegatedLists(listWorkspace);
        if (!listDetail) paintListManager();
      }
      renderDialer();
      return;
    }
    if (owner) return;
    if (act === "import-open" || act === "import-reset") {
      if(listImport?.busy) return;
      captureListScroll();
      if(detail?.smart) return;
      listImport = { target:detail, name:detail?.name||"", split:!detail, ranked:false, role:"", created:new Set(), busy:false };
      paintListImporter(); return focusListDialog("#listImportFile");
    }
    if (act === "import-back") { listImport = null; return paintListManager(); }
    if (act === "import-save") return await saveListImport();
    if (act === "import-exceptions") return downloadListImportExceptions();
    if (act === "audience-open") {
      captureListScroll();
      const request = ++listSelectionRequest;
      const data = await audienceCall(`${AUDIENCE_API}?id=${encodeURIComponent(id)}`);
      const audience = data.audience || data;
      if (!listsBack || request !== listSelectionRequest || listWorkspace) return;
      await applyAudienceDefinition(audience);
      await prepareAudiencePreviewData(audience);
      if (!listsBack || request !== listSelectionRequest || listWorkspace) return;
      audiencePreview = currentAudiencePreview(audience);
      listDirectory.selected = { type:"filter", id:audience.id || id };
      return paintAudiencePreview();
    }
    if (act === "audience-map" && audiencePreview) {
      await applyAudienceDefinition(audiencePreview.audience);
      return closeListManager();
    }
    if (act === "audience-drop") {
      const audience = dynamicAudiences.find(x => x.id === id);
      if (!audience || !confirm(`Delete the saved filter "${audience.name}"?`)) return;
      await audienceCall(`${AUDIENCE_API}?id=${encodeURIComponent(id)}`, { method:"DELETE" });
      await loadDynamicAudiences();
      audiencePreview = null;
      listDirectory.selected = null;
      return paintListManager();
    }
    if (["audience-save","audience-queue","audience-email"].includes(act) && audiencePreview) {
      const channel = act === "audience-email" ? "email" : act === "audience-queue" ? "call" : "";
      const policy = audienceTerritoryPolicy(audiencePreview);
      if (policy.kind === "unassigned") return showNotice("No sales territory is assigned to this account, so this list cannot be created.");
      if (policy.kind === "cross_territory" && !confirm("This selection may span sales territories. Review the advisor territory coverage before outreach. Continue?")) return;
      const eligible = policy.rows.filter(x => (!channel || (channel === "email" ? x.emailable : x.callable))
        && !x.dnc && !x.item.unconfirmed).map(x => x.item);
      if ((channel && eligible.length > Dial.MAX_QUEUE) || !eligible.length)
        return showNotice(`This selection has ${eligible.length.toLocaleString()} available contacts. A list needs 1 to ${Dial.MAX_QUEUE}. Refine the saved filters and try again.`);
      const name = prompt("Name for the new list", audiencePreview.audience.name)?.trim();
      if (!name) return;
      if (!channel) {
        const result=await saveListSelection(name,eligible);
        if (!result) return;
        showNotice("Saved "+result.added.toLocaleString()+" contacts to "+result.destination+".");
        return await selectSavedList(result.saved.id);
      }
      const saved = await Dial.saveNewList(name, eligible);
      useCreatedList(saved);
      if (channel === "email") return await emailSavedList(saved);
      showNotice(`Saved ${saved.count.toLocaleString()} contacts to "${saved.name}".`);
      return await selectSavedList(saved.id);
    }
  } catch (err) {
    showNotice(err.message || "That action could not be completed.");
  } finally {
    b.disabled = false;
  }
});

async function openListMember(id, detail){
  const item = detail.items.find(member => String(member.crd) === id);
  if (!item) return;
  closeListManager(false);
  if (ActAddresses.isContactKey(id)) {
    listMemberReturn = id;
    detailsHistory = [];
    try {
      await ActAddresses.openByKey(id);
      detailsHistory = [];
      syncDetailsHeader();
      detailsBack.focus();
    } catch (error) {
      returnFromListMember();
      showNotice(error.message);
    }
    return;
  }
  const feature = ALL.find(entry => String(entry.properties.id) === id);
  listMemberReturn = id;
  detailsHistory = [];
  if (feature) {
    openAdvisorDetails(feature, false);
    detailsBack.focus();
    return;
  }
  try {
    if (await openAdvisorAnywhere(id, item.state || contactFor(id)?.cs)) {
      detailsBack.focus();
      return;
    }
  } catch (error) { showNotice(error.message || "The contact card could not be opened."); }
  listMemberReturn = null;
  restoreListMember(id);
}

function restoreListMember(id){
  mountListWorkspace();
  paintListManager();
  const button = [...listsBack.querySelectorAll('[data-lists="member"]')].find(b => b.dataset.id === id);
  (button || listsBack.querySelector('[data-lists="close"]'))?.focus({ preventScroll:true });
}

function returnFromListMember(){
  if (!listMemberReturn) return false;
  const id = listMemberReturn;
  listMemberReturn = null;
  closeDetails();
  restoreListMember(id);
  return true;
}

async function startListFromContacts(contacts, name){
  if (Dial.state.problem) throw new Error(Dial.state.problem);
  const items = contacts.filter(callableContact);
  if (!items.length || items.length > Dial.MAX_QUEUE)
    throw new Error(`This selection has ${items.length.toLocaleString()} callable contacts. A queue needs 1 to ${Dial.MAX_QUEUE}.`);
  if (items.length < contacts.length && !confirm(`Start a queue for ${items.length} of ${contacts.length} contacts? `
    + `${contacts.length - items.length} lack a current phone route or are suppressed.`)) return false;
  Dial.cancelAuto();
  const saved = await Dial.saveNewList(name, items);
  await Dial.openList(saved.id, { resume:false });
  Dial.start();
  closeListManager(false);
  renderDialer();
  showNotice(`Opened "${saved.name}" with ${items.length.toLocaleString()} callable contacts.`
    + (contacts.length > items.length ? ` ${contacts.length - items.length} need a current phone route or are suppressed.` : ""));
  return true;
}

/* ---- preferences ---------------------------------------------------------
 * Short on purpose. Every row is something a rep sets ONCE and then benefits
 * from silently; this is not a control panel for the application, and anything
 * that would need a paragraph of explanation does not belong in it.
 *
 * Stored on the account rather than in this browser. A "default territory"
 * that is Georgia on the desk and national on the phone is not a default -- it
 * is two settings sharing a name, which is the exact trap the active-list
 * preference already fell into.
 */
let setBack = null;
let settingsCatalogState = "loading";
let settingsCatalogError = "";
let settingsCatalogRequest = 0;


/* ---- the work queue ------------------------------------------------------
 *
 * "Who should I pick up now, and why." Per rep, unlike the shared timeline:
 * that is a question about one person's day, and a shared queue would put the
 * same advisor at the top of five screens at once.
 *
 * WHAT IS DELIBERATELY ABSENT
 * ---------------------------
 * Any count of what we sent, and any ordinary advisor reply. Outlook owns the
 * inbox; this surface is for explicit follow-up commitments and scalable
 * operational exceptions such as a stalled mailbox or a held/paused batch.
 *
 * The reasons and their order come from the server, so the desk, the phone and
 * any later report cannot disagree about what matters.
 */
const QUEUE_ACTIONS = {
  mailbox_reconnect: ["reconnect_mailbox"],
  mailbox_sync_failed: [],
  batch_delivery_warning: ["open_batch"],
  batch_schedule_changed: ["open_batch"],
  batch_held: ["open_batch"],
  batch_followup_due: ["review_follow_up"],
  reply_followup: ["follow_up", "done", "snooze"],
  due: ["follow_up", "snooze"],
};

function queueActionKey(value){
  const raw = typeof value === "string" ? value
    : String((value && (value.key || value.action || value.op)) || "");
  return ({ reviewed: "mark_reviewed", queue_snooze: "snooze",
    snooze_30d: "snooze", queue_dismiss_bounce: "dismiss_bounce",
    address_ok: "dismiss_bounce", follow: "follow_up", followup: "follow_up" })[raw] || raw;
}

/* Newer APIs name the actions explicitly. During a staggered static/API
 * deployment the older response has no `actions`, so keep the same safe table
 * here. Server additions are intersected with that table: an unknown action
 * must not turn into a destructive button merely because one client is old. */
function queueActions(entry){
  if (entry.reason === "act_activity_review") return ["retry_act_activity"];
  const allowed = entry.reason === "phone_review" ? ["review_phone"] : QUEUE_ACTIONS[entry.reason] || [];
  if (!Array.isArray(entry.actions)) return allowed;
  return [...new Set(entry.actions.map(queueActionKey).filter(a => allowed.includes(a)))];
}

function queueActionHtml(action, entry, label){
  if (action === "retry_act_activity") return `<button type="button" class="wq-act" data-wq-action="retry_act_activity" data-wq-review="${esc(entry.reviewId)}">Retry ACT! sync</button>`;
  if (action === "review_phone") return `<button type="button" class="wq-act"
    data-wq-action="review_phone" data-wq-crd="${esc(entry.advisorCrd)}"
    data-wq-review="${esc(entry.reviewId)}">Mark number reviewed</button>`;
  if (action === "reconnect_mailbox") return `<button type="button" class="wq-act"
      data-wq-action="reconnect_mailbox" aria-label="Reconnect ${esc(label)}">Reconnect</button>`;
  if (action === "review_follow_up") return `<button type="button" class="wq-act"
      data-wq-action="review_follow_up" data-wq-batch="${esc(entry.batchId)}"
      aria-label="Review follow-up for ${esc(label)}">Review follow-up</button>`;
  if (action === "open_batch") return `<button type="button" class="wq-act"
      data-wq-action="open_batch" data-wq-batch="${esc(entry.batchId)}"
      aria-label="Review ${esc(label)}">Review batch</button>`;
  const crd = esc(entry.advisorCrd);
  const who = esc(label);
  if (action === "follow_up") return `<button type="button" class="wq-act"
      data-wq-action="follow_up" data-wq-crd="${crd}" data-wq-name="${who}"
      aria-label="Follow up with ${who}">Follow up</button>`;
  if (action === "mark_reviewed") return `<button type="button" class="wq-act"
      data-wq-action="mark_reviewed" data-wq-crd="${crd}"
      aria-label="Mark ${who} reviewed">Mark reviewed</button>`;
  if (action === "done") return `<button type="button" class="wq-act ghost"
      data-wq-action="done" data-wq-crd="${crd}"
      aria-label="Mark work for ${who} done">Done</button>`;
  if (action === "dismiss_bounce") return `<button type="button" class="wq-act ghost"
      data-wq-action="dismiss_bounce" data-wq-crd="${crd}"
      aria-label="Confirm the address for ${who} is fine"
      title="The address is as good as it is going to get">Address is fine</button>`;
  if (action === "snooze") return `<button type="button" class="wq-act ghost"
      data-wq-action="snooze" data-wq-days="30" data-wq-crd="${crd}"
      aria-label="Snooze ${who} for 30 days" title="Put aside for 30 days">Snooze</button>`;
  return "";
}

function queueRowHtml(entry){
  if (entry.kind === "batch" || entry.kind === "account") {
    const account = entry.kind === "account";
    const label = account ? (entry.mailbox || "Microsoft 365") : (entry.batchName || "Email batch");
    const when = entry.dueAt || entry.lastActivityAt;
    return `<li class="wq-row ${account ? "wq-account" : "wq-batch"}" data-wq-batch="${esc(entry.batchId)}">
      <span class="wq-name">${esc(label)}</span>
      <span class="wq-why wq-${esc(entry.reason)}">${esc(entry.reasonLabel)}${entry.detail
        ? `<small class="wq-detail">${esc(entry.detail)}</small>` : ""}</span>
      <span class="wq-when">${esc(when ? fmtDate(when) : "")}</span>
      <span class="wq-acts">${queueActions(entry)
        .map(action => queueActionHtml(action, entry, label)).join("")}</span></li>`;
  }
  const when = entry.lastReplyAt || entry.lastActivityAt;
  const name = advisorRow(entry.advisorCrd);
  const fallback = name && name[1] ? name[1] : (entry.advisorName || entry.advisorEmail || entry.advisorCrd);
  const label = advisorDisplayName(entry.advisorCrd, fallback);
  return `<li class="wq-row" data-wq-crd="${esc(entry.advisorCrd)}">
      <button type="button" class="wq-name" data-wq-action="open"
        data-wq-crd="${esc(entry.advisorCrd)}" aria-label="Open ${esc(label)}">${esc(label)}</button>
      ${personActionButton(entry.advisorCrd, label)}
      <span class="wq-why wq-${esc(entry.reason)}">${esc(entry.reasonLabel)}${entry.reason === "phone_review" ? " · " + esc(entry.detail) : ""}</span>
      <span class="wq-when">${esc(when ? fmtDate(when) : "")}</span>
      <span class="wq-acts">${queueActions(entry)
        .map(action => queueActionHtml(action, entry, label)).join("")}</span></li>`;
}

function queueSyncState(payload, me){
  const reps = payload && Array.isArray(payload.reps) ? payload.reps : [];
  const myId = String((me && me.userId) || "");
  const row = reps.find(r => myId && String(r.userId) === myId)
    || (reps.length === 1 ? reps[0] : null);
  if (!row) return { kind: "not-connected", trusted: false,
    text: "Microsoft 365 is not connected, so mailbox activity may be incomplete." };
  /* Prefer the server's explicit state. The field did not exist on the first
   * deployment, so the checks below remain as a rollout-safe inference for an
   * older API or a row written before the status contract was introduced. */
  const ingestion = String(row.ingestionStatus || "");
  const at = value => value ? fmtDate(value) : "";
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
      text: `Mailbox activity is catching up and has been processed through ${fmtDate(row.watermarkUtc)}.` };
  }
  const stale = Date.now() - lastOk.getTime() > 60 * 60 * 1000
    || Number(row.consecutiveFailures || 0) > 0 || Number(row.behindHours || 0) >= 2;
  if (stale) return { kind: "stale", trusted: false,
    text: `Mailbox activity may be incomplete; the last successful check was ${fmtDate(row.lastOkUtc)}.` };
  return { kind: "current", trusted: true,
    text: `Mailbox activity is current through ${fmtDate(row.watermarkUtc)}.` };
}

function queueSyncHtml(status){
  return `<p class="wq-sync wq-sync-${esc(status.kind)}" role="status">${esc(status.text)}</p>`;
}

function renderWorkQueue(box, data, status){
  const sync = queueSyncHtml(status);
  if (data.error){
    box.innerHTML = sync + `<p class="wq-error" role="status">${esc(data.error)}</p>`;
    return;
  }
  if (!data.count){
    box.innerHTML = sync + `<p class="profile-empty">${status.trusted
      ? "Nothing waiting in the mailbox activity processed so far."
      : "Nothing waiting in the mail processed so far; this is not an all-clear while sync is incomplete."}</p>`;
    return;
  }
  // The headline is what needs doing, not what has been done.
  const heads = (data.reasons || [])
    .filter(r => (data.counts || {})[r.key])
    .map(r => `<span class="wq-count"><b>${data.counts[r.key]}</b> ${esc(r.label)}</span>`)
    .join("");
  box.innerHTML = sync + `<div class="wq-heads">${heads}</div>`
    + `<ul class="wq-list">${data.entries.map(queueRowHtml).join("")}</ul>`;
}

async function openWorkQueue(){
  const opener = document.activeElement;
  const back = document.createElement("div");
  back.className = "ask-back";
  back.innerHTML = `<div class="ask work-queue" role="dialog" aria-modal="true" tabindex="-1"
      aria-labelledby="workQueueTitle"><h3 id="workQueueTitle">Needs attention</h3>
      <div class="wq-body"><p class="profile-empty">Loading…</p></div>
      <div class="profile-actions">
        <button type="button" class="ask-btn ghost" data-wq-close="1">Close</button>
      </div></div>`;
  document.body.appendChild(back);
  const dialog = back.querySelector(".work-queue");
  const close = (restoreFocus = true) => {
    if (!back.isConnected) return;
    back.remove();
    if (restoreFocus && opener && opener.isConnected && opener.focus) opener.focus();
  };
  back.addEventListener("click", e => { if (e.target === back) close(); });
  back.addEventListener("keydown", e => {
    if (e.key === "Escape") { e.preventDefault(); close(); }
  });
  dialog.focus();
  const box = back.querySelector(".wq-body");

  const getJson = async url => {
    const r = await fetch(url, { headers: { Accept: "application/json" } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  };
  const load = async focusCrd => {
    dialog.setAttribute("aria-busy", "true");
    const mePromise = ME ? Promise.resolve(ME) : Dial.whoAmI().then(p => (ME = p));
    const [queueResult, statusResult] = await Promise.allSettled([
      getJson("/api/email?op=queue_work"),
      Promise.all([getJson("/api/email?op=sweep_status"), mePromise]),
    ]);
    if (!box.isConnected) return;
    const data = queueResult.status === "fulfilled" ? queueResult.value
      : { error: `The queue could not be loaded — ${queueResult.reason.message || "request failed"}`, count: 0 };
    const status = statusResult.status === "fulfilled"
      ? queueSyncState(statusResult.value[0], statusResult.value[1])
      : { kind: "unavailable", trusted: false,
          text: "Mailbox sync status is unavailable; the queue may be incomplete." };
    renderWorkQueue(box, data, status);
    dialog.removeAttribute("aria-busy");
    if (focusCrd) {
      const row = [...box.querySelectorAll(".wq-row")]
        .find(el => String(el.dataset.wqCrd) === String(focusCrd));
      const target = row && row.querySelector("[data-wq-action]");
      (target || box.querySelector("[data-wq-action]") || dialog).focus();
    }
  };

  back.addEventListener("click", async e => {
    if (e.target.closest("[data-wq-close]")) { close(); return; }
    const act = e.target.closest("[data-wq-action]");
    if (!act) return;
    const action = act.dataset.wqAction;
    if (action === "reconnect_mailbox") {
      close(false);
      if (window.EmailComposer) EmailComposer.openMailboxConnection();
      return;
    }
    if (action === "review_follow_up" || action === "open_batch") {
      const batchId = act.dataset.wqBatch;
      close(false);
      if (!window.EmailComposer) return;
      if (action === "review_follow_up") EmailComposer.openFollowUp(batchId);
      else EmailComposer.openBatch(batchId);
      return;
    }
    if (action === "open"){
      // Same rule the dialer uses: the map holds one scope at a time, and an
      // advisor outside it has no feature to open. Said plainly rather than
      // failing silently, because a queue row that does nothing when tapped
      // reads as a broken queue.
      const crd = act.dataset.wqCrd;
      const c = contactFor(crd) || {};
      close();
      // c.cs is the CRM's state for this contact. The pin's own state is
      // unavailable here by definition -- the pin is not loaded, which is the
      // whole reason we are switching.
      if (ActAddresses.isContactKey(crd)) await ActAddresses.openByKey(crd).catch(error => window.alert(error.message));
      else await openAdvisorAnywhere(crd, c.cs || "");
      return;
    }
    if (action === "follow_up"){
      const crd = act.dataset.wqCrd;
      const name = act.dataset.wqName;
      // A modal must never open on top of another modal. The queue is only a
      // launcher here; closing it also prevents a successfully handled row from
      // remaining visibly stale behind the composer.
      close(false);
      openFollowUp(crd, name);
      return;
    }
    const payload = action === "retry_act_activity" ? { op:action, reviewId:act.dataset.wqReview }
      : action === "review_phone" ? { op:"resolve_phone_review", reviewId:act.dataset.wqReview }
      : action === "snooze" ? { op: "queue_snooze", crd: act.dataset.wqCrd, days: Number(act.dataset.wqDays || 30) }
      : action === "dismiss_bounce"
        ? { op: "queue_dismiss_bounce", crd: act.dataset.wqCrd }
        : action === "mark_reviewed" || action === "done"
          ? { op: "reply_state", crd: act.dataset.wqCrd,
              state: action === "mark_reviewed" ? "reviewed" : "done" }
          : null;
    if (payload){
      const rowButtons = act.closest(".wq-row").querySelectorAll("button");
      rowButtons.forEach(button => { button.disabled = true; });
      try {
        const r = await fetch(["review_phone", "retry_act_activity"].includes(action) ? "/api/log" : "/api/email", { method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload) });
        // Checked, because it was not: a 500 used to reload the list as though
        // the action had worked, and the row simply came back looking unchanged.
        if (!r.ok) {
          const j = await r.json().catch(() => ({}));
          throw new Error(j.error || `HTTP ${r.status}`);
        }
        // Reloaded rather than patched in place: the row may now have a
        // DIFFERENT reason for still being here -- a follow-up that is due, say
        // -- and hiding it would tell the rep they were finished when they are
        // not.
        await load(act.dataset.wqCrd);
      } catch (err) {
        rowButtons.forEach(button => { button.disabled = false; });
        const note = box.querySelector(".wq-error")
          || box.insertAdjacentElement("afterbegin",
               Object.assign(document.createElement("p"), { className: "wq-error" }));
        note.setAttribute("role", "status");
        note.textContent = err.message;
      }
    }
  });
  load();
}

/* ---- advisor email activity --------------------------------------------- */

/* The relationship timeline: what has passed between this firm and this
 * advisor, whoever sent it and wherever they sent it from.
 *
 * Filled in AFTER the panel draws, like the registration history above it. A
 * rep opening a card wants the card; making every profile wait on a round trip
 * to serve a section most of them will not read is the wrong trade.
 *
 * The WORDING comes from the server, not from this file. Whether something
 * counts as a reply is a judgement the desk and the phone must not make
 * differently -- the same reason display_name.py exists.
 */
function activityWhen(value){
  if (!value) return "";
  const d = new Date(value);
  if (isNaN(d)) return String(value);
  return `${fmtDate(value)} · ${d.toLocaleTimeString(undefined,
    { hour: "numeric", minute: "2-digit" })}`;
}

function loadActivity(crd){
  ContactActivityView.refresh(document.getElementById("firmOverviewBody"), crd);
}

async function searchContactAttendees(query) {
  const q = query.trim().toLowerCase();
  await loadSearchManifest();
  const first = shardSearch(q);
  if (first.pending) await loadSearchShard(first.pending);
  return shardSearch(q).rows.slice(0,8).map(row => {
    const contact = contactFor(row[0]);
    return { kind:"contact", id:String(row[0]), name:advisorDisplayName(row[0], row[1]),
      email:contact?.e || "", usedName:contact?.sal || "", subtitle:contact?.ti || searchFirm(row[2]) };
  });
}

ContactActivityView.setDefaults({
  ownerEmail: owner => ContactActivityView.ownerEmail(owner, SALES_TERRITORY),
  me: () => ({ id:ME?.userDetails, name:ME?.userDetails }),
  search: searchContactAttendees, openMessage: showActivityMessage, followUp: openFollowUp,
  confirmDnc: card => Dial.confirmGrave("do-not-call",{ name:card.name }),
  didSuppress: () => { renderDialer(); },
});

// A confirmation resumed by email.js after a reload still refreshes the
// visible relationship card. The event carries identifiers and status only.
window.addEventListener("directsendstatus", (event) => {
  const detail = (event && event.detail) || {};
  if (detail.state && detail.state.status === "sent" && detail.crd)
    loadActivity(detail.crd);
});

/* Start a NEW conversation with an advisor who has gone quiet.
 *
 * A blank sheet on purpose. This is the message a rep writes because the queue
 * said "warm, no contact in a while", and a templated re-engagement reads
 * exactly like what it is. The signature still comes through -- that is firm
 * identity, not content.
 *
 * The recipient is NOT sent from here. The server takes it from what has
 * already been observed for this advisor, so this composer cannot be used to
 * mail an arbitrary address from the rep's mailbox.
 */
async function openFollowUp(crd, name){
  const existing = window.DirectSendOps && DirectSendOps.pending("follow_up", crd);
  if (existing) {
    alert("A follow-up for this advisor is still being confirmed. Do not resend it; verify in Outlook if confirmation does not finish.");
    return;
  }
  const back = document.createElement("div");
  back.className = "ask-back";
  back.innerHTML = `<div class="ask follow-up" role="dialog" aria-modal="true"
      aria-label="Follow up">
      <h3>Follow up${name ? ` &middot; ${esc(name)}` : ""}</h3>
      <p class="follow-note-top">Starts a new conversation. Sent to the address
        already on this advisor's timeline.</p>
      <input type="text" class="follow-subject" maxlength="200" placeholder="Subject">
      <textarea class="follow-text" rows="7" maxlength="5000"
        placeholder="Your message — plain text. Your signature is added automatically."></textarea>
      ${attachRowHtml()}
      <div class="profile-actions">
        <button type="button" class="ask-btn" data-follow-send="${esc(crd)}">Send</button>
        <button type="button" class="ask-btn ghost" data-follow-close="1">Cancel</button>
      </div>
      <p class="reply-note"></p></div>`;
  document.body.appendChild(back);
  requestAnimationFrame(() => back.querySelector(".follow-subject")?.focus());
  const close = () => back.remove();
  back.addEventListener("click", async e => {
    if (e.target === back || e.target.closest("[data-follow-close]")) { close(); return; }
    const send = e.target.closest("[data-follow-send]");
    if (!send) return;
    const box = back.querySelector(".follow-up");
    const subject = box.querySelector(".follow-subject").value.trim();
    const text = box.querySelector(".follow-text").value.trim();
    const note = box.querySelector(".reply-note");
    if (!subject){ note.textContent = "A subject is needed."; return; }
    if (!text){ note.textContent = "Nothing to send."; return; }
    // Locked for the round trip: a second click sends the advisor a second
    // email, and there is no undo on a sent message.
    send.disabled = true;
    note.textContent = "Sending…";
    try {
      const attached = await readAttachments(box);
      const r = await fetch("/api/email", { method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op: "follow_up", crd: send.dataset.followSend,
                               subject, text,
                               operationId: (send.dataset.op ||= crypto.randomUUID()),
                               ...attached }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
      const meta = { kind: "follow_up", crd: send.dataset.followSend, sourceId: "" };
      const update = (state) => {
        if (!note.isConnected) return;
        note.textContent = state.message || "Confirming with Outlook…";
        if (state.status === "sent") {
          loadActivity(send.dataset.followSend);
          setTimeout(close, 900);
        } else if (state.status === "failed") {
          send.disabled = false;
          delete send.dataset.op;
        }
      };
      if (window.DirectSendOps) DirectSendOps.accept(j, meta, update);
      else update(j);
    } catch (err) {
      note.textContent = err.message;
      send.disabled = false;
    }
  });
}

/* ---- attaching to a one-to-one message ----------------------------------
 *
 * Two sources, deliberately side by side: the approved library, and a file off
 * the rep's own machine. Whichever they use, the server blind-copies compliance
 * on any attachment to an advisor -- the same rule and the same code path the
 * bulk sender uses. That is what makes the second source acceptable without a
 * second approval workflow.
 */
function approvedDocs(){
  return (window.EmailComposer && EmailComposer.documents && EmailComposer.documents()) || [];
}

function attachRowHtml(){
  const docs = approvedDocs();
  return `<div class="attach-row">
      ${docs.length ? `<label class="attach-lab">Approved material
        <select class="attach-doc" multiple size="${Math.min(docs.length, 4)}">
          ${docs.map(d => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join("")}
        </select></label>` : ""}
      <label class="attach-lab">Or a file
        <input type="file" class="attach-file" multiple></label>
      <p class="attach-note">Anything attached is blind-copied to compliance,
        exactly as a campaign is.</p>
    </div>`;
}

/* Read the picked files as base64.
 *
 * Nothing is stored server-side: the bytes go onto the Outlook draft and are
 * gone. Read here rather than streamed because a one-to-one attachment is a
 * presentation or a fact sheet, not a video.
 */
function readAttachments(box){
  const select = box.querySelector(".attach-doc");
  const documentIds = select ? [...select.selectedOptions].map(o => o.value) : [];
  const input = box.querySelector(".attach-file");
  const files = input ? [...input.files] : [];
  return Promise.all(files.map(file => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`${file.name} could not be read.`));
    reader.onload = () => resolve({ name: file.name, contentType: file.type,
      // strip the "data:...;base64," prefix the reader prepends
      data: String(reader.result).split(",")[1] || "" });
    reader.readAsDataURL(file);
  }))).then(read => ({ documentIds, files: read }));
}

/* One message, read on demand.
 *
 * The timeline holds metadata only; the text stays in Exchange until somebody
 * asks for it. Graph returns it as PLAIN TEXT and it is escaped again on the
 * way into the DOM -- this is mail written by people outside the firm being
 * rendered inside our own page, and one layer of that is not enough.
 */
async function showActivityMessage(crd, id){
  const back = document.createElement("div");
  back.className = "ask-back";
  back.innerHTML = `<div class="ask activity-msg" role="dialog" aria-modal="true" aria-label="Email">
      <p>Loading…</p></div>`;
  document.body.appendChild(back);
  const close = () => back.remove();
  back.addEventListener("click", e => { if (e.target === back) close(); });
  const box = back.querySelector(".activity-msg");
  try {
    const r = await fetch(`/api/email?op=activity_message&crd=${encodeURIComponent(crd)}`
                          + `&id=${encodeURIComponent(id)}`,
                          { headers: { Accept: "application/json" } });
    const j = await r.json();
    if (!r.ok){
      box.innerHTML = `<h3>Email</h3><p>${esc(j.error || `HTTP ${r.status}`)}</p>`
        + `<button type="button" class="ask-btn" data-activity-close="1">Close</button>`;
    } else {
      const when = j.receivedAt || j.sentAt;
      box.innerHTML = `<h3>${esc(j.subject || "(no subject)")}</h3>`
        + `<p class="activity-meta">${esc(j.fromName || j.from)}`
        + (j.fromName ? ` &lt;${esc(j.from)}&gt;` : "")
        + (when ? ` &middot; ${esc(activityWhen(when))}` : "") + `</p>`
        + `<pre class="activity-body">${esc(j.text || "(no text in this message)")}</pre>`
        /* Reply, right here.
         *
         * Only on INBOUND mail: replying to our own sent message would mail
         * ourselves. The composer is deliberately plain -- no formatting, no
         * attachments -- and `Open in Outlook` is one click away for anything
         * that needs more than a few sentences.
         */
        + (j.from && !j.isOwn ? `
          <details class="reply-box">
            <summary>Reply</summary>
            <p class="reply-to">To ${esc(j.fromName || j.from)}</p>
            <textarea class="reply-text" rows="5" maxlength="5000"
              placeholder="Your reply — plain text. Use Outlook for anything longer."></textarea>
            ${attachRowHtml()}
            <div class="profile-actions">
              <button type="button" class="ask-btn" data-reply-send="${esc(id)}"
                data-reply-crd="${esc(crd)}">Send reply</button>
              <label class="reply-all"><input type="checkbox" data-reply-all
                data-audience-crd="${esc(crd)}" data-audience-id="${esc(id)}">
                Reply to all</label>
            </div>
            <p class="reply-audience"></p>
            <p class="reply-note"></p>
          </details>` : "")
        + `<div class="profile-actions">`
        // Outlook itself, for anything beyond reading: forward, an attachment,
        // the rest of the thread. Microsoft does not permit this link in an
        // iframe, so it opens Outlook rather than embedding it.
        + (j.webLink
            ? `<a href="${esc(j.webLink)}" target="_blank" rel="noopener">Open in Outlook ↗</a>` : "")
        + `<button type="button" class="ask-btn ghost" data-activity-close="1">Close</button></div>`;
    }
  } catch (e) {
    box.innerHTML = `<h3>Email</h3><p>${esc(e.message)}</p>`
      + `<button type="button" class="ask-btn" data-activity-close="1">Close</button>`;
  }
  /* WHO REPLY ALL ACTUALLY REACHES.
   *
   * Reply-all pulls in the original's To and Cc, and those are not necessarily
   * advisors -- an assistant, the advisor's own client, somebody internal to
   * their firm. In Outlook a rep would see that list; here they would not.
   *
   * So it is resolved and shown, with any suppressed address marked. Disclosure
   * rather than refusal: blocking would stop a legitimate answer on a thread
   * somebody is already part of, which is exactly what we decided replies are
   * allowed to do.
   */
  box.addEventListener("change", async e => {
    const toggle = e.target.closest("[data-reply-all]");
    if (!toggle) return;
    const slot = box.querySelector(".reply-audience");
    if (!toggle.checked) { slot.textContent = ""; return; }
    slot.textContent = "Checking who that reaches…";
    try {
      const r = await fetch(`/api/email?op=reply_audience`
        + `&crd=${encodeURIComponent(toggle.dataset.audienceCrd)}`
        + `&id=${encodeURIComponent(toggle.dataset.audienceId)}`,
        { headers: { Accept: "application/json" } });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
      slot.innerHTML = `Goes to ${j.replyAll.length}: `
        + j.replyAll.map(p => `<span class="reply-who${p.suppressed ? " off" : ""}"${
            p.suppressed ? ' title="On the suppression list — replying is still allowed"' : ""
          }>${esc(p.address)}${p.suppressed ? " (unsubscribed)" : ""}</span>`).join(", ");
    } catch (err) {
      slot.textContent = `Could not check the recipients — ${err.message}`;
    }
  });

  box.addEventListener("click", async e => {
    if (e.target.closest("[data-activity-close]")) { close(); return; }
    const send = e.target.closest("[data-reply-send]");
    if (!send) return;
    const area = box.querySelector(".reply-text");
    const note = box.querySelector(".reply-note");
    const all = box.querySelector("[data-reply-all]");
    const existing = window.DirectSendOps
      && DirectSendOps.pending("reply", send.dataset.replyCrd, send.dataset.replySend);
    if (existing && !send.dataset.op) {
      send.disabled = true; area.disabled = true;
      note.textContent = "A reply to this message is still being confirmed. Do not resend it; verify in Outlook if needed.";
      return;
    }
    const text = (area.value || "").trim();
    if (!text){ note.textContent = "Nothing to send."; return; }
    // Disabled for the whole round trip. Without this a second tap while the
    // first is in flight sends the advisor the same reply twice, and there is
    // no undo on a sent email.
    send.disabled = true; area.disabled = true;
    note.textContent = "Sending…";
    try {
      const attached = await readAttachments(box);
      const r = await fetch("/api/email", { method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op: "reply_send", crd: send.dataset.replyCrd,
                               id: send.dataset.replySend, text,
                               replyAll: !!(all && all.checked),
                               // Generated ONCE per composer, so a retry after a
                               // lost response carries the same id and the server
                               // recognises the send rather than repeating it.
                               operationId: (send.dataset.op ||= crypto.randomUUID()),
                               ...attached }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
      const meta = { kind: "reply", crd: send.dataset.replyCrd,
        sourceId: send.dataset.replySend };
      const update = (state) => {
        if (!note.isConnected) return;
        note.textContent = state.message || "Confirming with Outlook…";
        if (state.status === "sent") {
          area.value = "";
          // The timeline behind the dialog is now out of date by exactly one row.
          loadActivity(send.dataset.replyCrd);
        } else if (state.status === "failed") {
          send.disabled = false; area.disabled = false;
          delete send.dataset.op;
        }
      };
      if (window.DirectSendOps) DirectSendOps.accept(j, meta, update);
      else update(j);
    } catch (err) {
      note.textContent = err.message;
      send.disabled = false; area.disabled = false;
    }
  });
}


/* Show what Act! holds for this advisor.
 *
 * Added while assigning CRDs to CRM contacts, where the recurring question is
 * "is this the same person" and the answer lives in a system nobody wants to
 * switch to for every row. Read-only, admin-only, and the record is shown
 * verbatim rather than summarised -- a summary would decide for the reader which
 * fields matter, and the whole point is that they do not know yet.
 */
async function showActJson(crd){
  const back = document.createElement("div");
  back.className = "ask-back";
  back.innerHTML = `<div class="ask act-json" role="dialog" aria-modal="true" aria-label="CRM record">
      <h3>Act! record &middot; CRD ${esc(crd)}</h3>
      <p>Loading…</p></div>`;
  document.body.appendChild(back);
  const close = () => back.remove();
  back.addEventListener("click", (e) => { if (e.target === back) close(); });
  const box = back.querySelector(".act-json");
  try {
    const r = await fetch(`/api/email?op=act_contact&crd=${encodeURIComponent(crd)}`,
                          { headers: { Accept: "application/json" } });
    const j = await r.json();
    if (!r.ok || !j.ok) {
      const why = { no_contact_for_crd: "This advisor is not linked to an Act! contact.",
                    act_not_configured: "Act! is not configured for this environment.",
                    act_read_failed: "Act! could not be read: " + (j.detail || "") }[j.reason]
                  || j.error || j.reason || "Unavailable.";
      box.innerHTML = `<h3>Act! record &middot; CRD ${esc(crd)}</h3>`
        + `<p>${esc(why)}</p>`
        + `<button type="button" class="ask-btn" data-act-close="1">Close</button>`;
      return;
    }
    const text = JSON.stringify(j.contact, null, 2);
    box.innerHTML = `<h3>Act! record &middot; CRD ${esc(crd)}</h3>`
      + `<p>Act! contact id <code>${esc(j.contactId)}</code></p>`
      + `<pre class="act-json-body">${esc(text)}</pre>`
      + `<div class="profile-actions">`
      + `<button type="button" class="ask-btn" data-act-copy="1">Copy JSON</button>`
      + `<button type="button" class="ask-btn ghost" data-act-close="1">Close</button></div>`;
    box.querySelector("[data-act-copy]").addEventListener("click", () => {
      navigator.clipboard.writeText(text).then(
        () => { box.querySelector("[data-act-copy]").textContent = "Copied"; },
        () => { box.querySelector("[data-act-copy]").textContent = "Copy failed"; });
    });
  } catch (e) {
    box.innerHTML = `<h3>Act! record</h3><p>${esc(e.message)}</p>`
      + `<button type="button" class="ask-btn" data-act-close="1">Close</button>`;
  }
  box.addEventListener("click", (e) => { if (e.target.closest("[data-act-close]")) close(); });
}

/* The approved internal recipients, as the server reports them.
 *
 * Never a list this client invents: the picker shows exactly what the Function
 * App's EMAIL_INTERNAL_RECIPIENTS setting allows, so an address removed there
 * disappears here on the next load and stops being copied on the next send.
 */
function catalogInternal(){
  return (window.EmailComposer && EmailComposer.internalRecipients()) || [];
}

let delegateDirectory=[], delegateSelf="", delegateLoaded=false;
const delegateAddress=value=>String(value||"").trim().toLowerCase();
const delegateMail=/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@eicatlanta\.com$/;
function delegateName(email){
  const key=delegateAddress(email);
  return delegateDirectory.find(p=>p.addresses.includes(key))?.name || email;
}
async function loadDelegateDirectory(){
  if(delegateLoaded)return;
  try{
    const {people,self}=await ContactActivityView.loadStaff();
    delegateSelf=delegateAddress(self?.id);
    if(!Array.isArray(people))return;
    const seen=new Set();
    delegateDirectory=people.flatMap(person=>{
      const id=delegateAddress(person.id);
      if(!delegateMail.test(id)||seen.has(id))return [];
      seen.add(id);
      const addresses=[id,...(person.aliases||[]).map(delegateAddress).filter(v=>delegateMail.test(v))];
      return [{id,name:person.name||id,addresses,search:[person.name,id,...(person.aliases||[])].join(" ").toLowerCase()}];
    }).sort((a,b)=>a.name.localeCompare(b.name));
    delegateLoaded=!!delegateDirectory.length;
  }catch{ /* Keep existing grants editable by email when the directory is unavailable. */ }
}
function delegatePerson(email){
  const name=delegateName(email);
  const initials=name===email?"@":name.split(/\s+/).filter(Boolean).map(s=>s[0]).filter((_,i,a)=>i===0||i===a.length-1).join("").toUpperCase();
  return `<span class="delegate-avatar" aria-hidden="true">${esc(initials)}</span><span class="delegate-id"><b>${esc(name)}</b>${name===email?"":"<small>"+esc(email)+"</small>"}</span>`;
}
function delegateSettings(){
  const s=setBack._grants;
  const disabled=s.saving||!s.loaded;
  const changed=s.original!==s.members.join(",");
  return `<h4>List delegates</h4>
    <p class="set-sub">Delegates can create, edit and delete your static lists and prepare emails. They cannot send as you.</p>
    <div class="delegate-rows">${s.members.map(email=>`<div>${delegatePerson(email)}
      <button type="button" data-delegate-remove="${esc(email)}" aria-label="Remove ${esc(delegateName(email))}" ${disabled?"disabled":""}>×</button></div>`).join("")}</div>
    <div class="set-actions"><button type="button" class="ask-btn" data-set="add-delegate" ${disabled||s.members.length>=12?"disabled":""}>＋ Add colleague</button>
    <button type="button" class="ask-btn" data-set="save-list-delegates" ${disabled||!changed?"disabled":""}>${s.saving?"Saving…":"Save delegates"}</button></div>
    <p class="set-saved" role="status">${esc(s.message||(!s.loaded?"Loading delegates…":changed?"Save to apply access changes.":""))}</p>`;
}
function refreshDelegates(focus=false){
  const section=setBack?.querySelector("[data-delegates]");
  if(!section)return;
  section.innerHTML=delegateSettings();
  if(focus)section.querySelector("button[data-set]:enabled")?.focus({preventScroll:true});
}
function chooseDelegate(){
  const s=setBack._grants;
  const dialog=document.createElement("dialog");
  dialog.className="target-picker delegate-picker";
  dialog.setAttribute("aria-label","Add a list delegate");
  dialog.innerHTML='<form method="dialog"><input type="search" autofocus aria-label="Search EIC colleagues" placeholder="Name or EIC email"><button>Close</button></form><div></div>';
  const input=dialog.querySelector("input"), results=dialog.lastChild;
  function render(){
    const query=delegateAddress(input.value),self=delegateSelf||delegateAddress(ME?.userDetails);
    const excluded=new Set([self,...s.members]);
    for(const p of delegateDirectory)if(p.addresses.some(a=>excluded.has(a)))p.addresses.forEach(a=>excluded.add(a));
    const matches=delegateDirectory.filter(p=>!excluded.has(p.id)&&query.split(/\s+/).every(t=>p.search.includes(t))).map(p=>p.id);
    if(!matches.length&&delegateMail.test(query)&&!excluded.has(query)&&query.length<=254)matches.push(query);
    results.innerHTML=matches.map(email=>`<button type="button" data-add="${esc(email)}">${delegatePerson(email)}<span aria-hidden="true">＋</span></button>`).join("")||
      '<p class="set-sub">'+(excluded.has(query)&&query?"Already added or your own address.":delegateLoaded?"No matching colleagues. Enter a full EIC email if needed.":"Enter a full EIC email to add a colleague.")+'</p>';
  }
  input.oninput=render;
  results.onclick=event=>{
    const email=event.target.closest("[data-add]")?.dataset.add;
    if(!email||setBack?._grants!==s)return;
    s.members.push(email);s.members.sort();s.message="";
    dialog.close();refreshDelegates(true);
  };
  dialog.onclose=()=>dialog.remove();
  document.body.append(dialog);
  render();dialog.showModal();
  loadDelegateDirectory().then(()=>{if(dialog.open)render();});
}

function openSettings(){
  if (setBack) return;
  const request = ++settingsCatalogRequest;
  setBack = document.createElement("div");
  setBack.className = "ask-back";
  setBack._opener=document.activeElement;
  setBack._offsets=new Map();
  setBack._grants={members:[],original:"",loaded:false,saving:false,message:""};
  document.body.appendChild(setBack);
  const onKey = (e) => {
    if(e.key==="Escape" && !document.querySelector("dialog[open],#emailComposerBack:not([hidden])")){
      e.stopImmediatePropagation();closeSettings();
    }
  };
  document.addEventListener("keydown", onKey);
  setBack._onKey = onKey;
  setBack.addEventListener("click", (e) => { if (e.target === setBack) closeSettings(); });
  settingsCatalogState = "loading";
  settingsCatalogError = "";
  paintSettings();
  setBack.querySelector("[data-set=close]").focus({preventScroll:true});
  Dial.loadSettings().then(() => { if (setBack && request === settingsCatalogRequest) paintSettings(); });
  Dial.readListDelegates().then(value => {
    if (!setBack || request !== settingsCatalogRequest) return;
    const members=value.split(",").map(delegateAddress).filter(Boolean).sort();
    Object.assign(setBack._grants,{members,original:members.join(","),loaded:true});
    refreshDelegates();
  }).catch(()=>{
    if(setBack&&request===settingsCatalogRequest){
      setBack._grants.message="Unable to load access. Reopen Settings to retry.";
      refreshDelegates();
    }
  });
  loadDelegateDirectory().then(()=>{if(request===settingsCatalogRequest)refreshDelegates();});
  if (!ME) Dial.whoAmI().then((p) => { ME = p; paintSettings(); });
  if (window.EmailComposer && EmailComposer.loadSettingsData)
    EmailComposer.loadSettingsData().then((data) => {
      if (!setBack || request !== settingsCatalogRequest) return;
      ADMIN = !!data.isAdmin;
      settingsCatalogState = "ready";
      paintSettings();
    }).catch((error) => {
      if (!setBack || request !== settingsCatalogRequest) return;
      settingsCatalogState = "error";
      settingsCatalogError = error.message || "The email settings could not be loaded.";
      paintSettings();
    });
  else {
    settingsCatalogState = "error";
    settingsCatalogError = "The email settings module is not available. Reload the app.";
    paintSettings();
  }
}

function closeSettings(){
  if (!setBack) return;
  const s=setBack._grants;
  if(s.saving||s.original!==s.members.join(",")&&!confirm("Discard unsaved delegate changes?"))return;
  settingsCatalogRequest += 1;
  document.removeEventListener("keydown", setBack._onKey);
  const opener=setBack._opener;
  setBack.remove();
  setBack=null;
  if(opener?.isConnected)opener.focus({preventScroll:true});
}

function settingsIcon(name){
  const paths = {
    General:"M3 6h4m4 0h10M3 18h10m4 0h4M3 12h11m4 0h3M7 4h4v4H7zM14 10h4v4h-4zM13 16h4v4h-4z",
    Email:"M3 5h18v14H3zM3 6l9 7 9-7",
    Signature:"M3 17l12-12 4 4L7 21H3zM15 5l2-2 4 4-2 2M12 21h9",
    Admin:"M12 2l8 3v6q0 7-8 11-8-4-8-11V5zM8 12l3 3 5-6",
    templates:"M4 3h16v18H4zM4 9h16M10 9v12",
    docs:"M3 6h7l2 2h9v12H3zM3 6V4h7l2 2",
    health:"M2 12h5l3-8 4 16 3-8h5",
    caps:"M4 19v-5m8 5V9m8 10V4M2 20h20",
    quality:"M4 3h16v18H4zM8 11l3 3 5-6",
    bounces:"M3 5h18v14H3zM3 6l9 7 9-7",
    freshness:"M4 10a8 8 0 1 1 1 7M4 4v6h6M12 8v5l3 2",
    next:"M9 6l6 6-6 6",
  };
  return `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="${paths[name]}"/></svg>`;
}

function settingsTool(action,label,description){
  return `<button type="button" class="settings-tool" data-set="${action}">
    ${settingsIcon(action)}<span><strong>${label}</strong><small>${description}</small></span>${settingsIcon("next")}
  </button>`;
}

function paintSettings(){
  if (!setBack) return;
  const g = (k, d) => Dial.setting(k, d);
  const scopeSel = document.getElementById("scope");
  const opts = scopeSel ? [...scopeSel.options] : [];
  const pages = ["General", "Email", "Signature", ...(ADMIN ? ["Admin"] : [])];
  const selected = setBack.dataset.page || "General";
  const active=setBack.contains(document.activeElement)?document.activeElement:null;
  const focusKey=active?.dataset.page||active?.dataset.set||active?.id;
  for(const section of setBack.querySelectorAll(".settings-page:not([hidden])"))setBack._offsets.set(section.id,section.scrollTop);
  setBack.innerHTML =
    `<div class="ask lists ask-scroll map-settings" role="dialog" aria-modal="true" aria-label="Settings">
      <header><h3>Settings</h3><p class="set-saved" id="setSaved" role="status"></p>
      <button type="button" aria-label="Close settings" data-set="close">×</button></header>
      <nav aria-label="Settings sections">${pages.map(page =>
        `<button type="button" data-page="${page}" aria-controls="settings${page}">${settingsIcon(page)}${page}</button>`).join("")}</nav>
      <section id="settingsGeneral" class="settings-page" aria-label="General">`

    + `<div class="set-row set-block settings-defaults"><h4>On startup</h4><label><span>Map area</span>`
    + `<select id="setScope"><option value="">Wherever I was last</option>`
    + opts.map(o => `<option value="${esc(o.value)}"`
        + `${g("defaultScope") === o.value ? " selected" : ""}>${esc(o.textContent)}</option>`).join("")
    + `</select></label>`

    + `<label><span>Call list</span>`
    + `<select id="setList"><option value="">Wherever I left off</option>`
    + (Dial.state.lists || []).map(l => `<option value="${esc(l.id)}"`
        + `${g("defaultListId") === l.id ? " selected" : ""}>${esc(l.name)}</option>`).join("")
    + `</select></label></div>`

    + `<div class="set-row set-block" data-delegates>${delegateSettings()}</div>`

    + `<details class="data-info"><summary>Map data</summary>
      <p id="dataMeta" class="set-sub">${mapDataSummary}</p>
      <p class="set-sub">Counts follow the map view. Branch locations geocoded via US&nbsp;Census · tiles © OpenStreetMap</p>
    </details>`
    + TrainingVideo.settingsCard()
    + `<div class="set-row settings-account"><div>Signed in as<p class="set-sub">${esc((ME && ME.userDetails) || "not signed in")}</p></div>
      <button type="button" class="set-signout" data-set="signout">Log out</button></div></section>
      <section id="settingsEmail" class="settings-page" aria-label="Email">`

    /* Copy me / copy a colleague.
     *
     * OFF by default, and deliberately two separate choices rather than one
     * "copy" toggle: cc is visible to the advisor and bcc is not, and which one
     * a rep wants is the whole question. A single switch would have to pick for
     * them.
     *
     * The colleague list comes from the Function App's EMAIL_INTERNAL_RECIPIENTS
     * setting, and the server re-checks it on every send -- what is saved here
     * is a preference, never a permission.
     */
    + `<div class="set-row set-block"><h4>Automatic copies</h4>
      <p class="set-sub">These settings apply to every email you send from Advisor Map.</p>
      <div class="settings-copy"><span id="copySelfLabel">Copy me</span>`
    + `<p class="set-actions" role="radiogroup" aria-labelledby="copySelfLabel">`
    + ["", "cc", "bcc"].map(v => `<label class="set-radio"><input type="radio" name="setCopySelf"`
        + ` value="${v}"${(g("copySelf") || "") === v ? " checked" : ""}> `
        + `${v === "" ? "Off" : v.toUpperCase()}</label>`).join("")
    + `</p></div>`

    + `<div class="settings-copy"><span id="copyColleagueLabel">Copy a colleague</span>`
    + (settingsCatalogState === "loading"
      ? `<p class="set-sub">Loading approved colleagues...</p>`
      : settingsCatalogState === "error"
      ? `<p class="set-sub">Could not load approved colleagues: ${esc(settingsCatalogError)}. Close and reopen Settings to try again.</p>`
      : catalogInternal().length
      ? `<p class="set-actions" role="radiogroup" aria-labelledby="copyColleagueLabel">`
        + ["", "cc", "bcc"].map(v => `<label class="set-radio"><input type="radio" name="setCopyInternal"`
            + ` value="${v}"${(g("copyInternal") || "") === v ? " checked" : ""}> `
            + `${v === "" ? "Off" : v.toUpperCase()}</label>`).join("")
        + `</p>`
        + `<select id="setCopyInternalTo" aria-label="Approved colleague"><option value="">Choose a colleague…</option>`
        + catalogInternal().map(r => `<option value="${esc(r.address)}"`
            + `${g("copyInternalTo") === r.address ? " selected" : ""}>${esc(r.name)}</option>`).join("")
        + `</select>`
      : `<p class="set-sub">Ask an administrator to add approved colleagues.</p>`)
    + `</div><p class="settings-hint"><b>CC</b> shows the copied address to the advisor. <b>BCC</b> keeps it private.</p></div>`

    + (Dial.state.settingsFeatures.actEmailWrite
      ? `<div class="set-row set-block"><label class="set-check"><input id="setActEmailWrite" type="checkbox"`
        + `${g("actEmailWrite") === "1" ? " checked" : ""}>`
        + `<span>Record sent emails in ACT!</span></label>`
        + `<p class="set-sub">Only external advisor emails are recorded. Leave this off if ACT! already captures them.</p>`
        + `</div>`
      : "")

    + `</section><section id="settingsSignature" class="settings-page" aria-label="Signature">
      <div class="set-row set-block"><span>Email signature</span>
      <p class="set-sub">Your Microsoft 365 contact details and the corporate disclosure are included automatically.</p>
      <div data-signature-settings></div></div></section>
      <section id="settingsAdmin" class="settings-page" aria-label="Administration" hidden>`
    + `<div class="set-row set-block" id="setAdmin"${ADMIN ? "" : " hidden"}>`
    + `<h4>Email content</h4>`
    + settingsTool("templates","Manage templates","Write, test and publish shared messages.")
    + settingsTool("docs","Manage approved documents","Review materials, versions and platform approvals.")
    + `</div>`
    + (ADMIN ? `<div class="set-row set-block"><h4>Email delivery</h4>`
      + settingsTool("bounces","Bounce review","Review delivery failures, ACT! contacts and resolution notes.")
      + settingsTool("health","Sender health","Check mailbox connections, reply tracking and sending activity.")
      + settingsTool("caps","Email sending limits","Adjust daily limits and pacing for each sender.")
      + `</div><div class="set-row set-block"><h4>Map data</h4>`
      + settingsTool("quality","Data quality","Review asset coverage, match CRDs and correct ACT! details.")
      + settingsTool("freshness","Data freshness","Check source dates, refresh results and the live release.")
      + `</div>` : "")

    + `</section></div>`;
  function showPage(page) {
    const previous=setBack.querySelector(".settings-page:not([hidden])");
    if(previous && previous.id!=="settings"+page && previous.scrollHeight>previous.clientHeight)
      setBack._offsets.set(previous.id,previous.scrollTop);
    setBack.dataset.page = page;
    for (const section of setBack.querySelectorAll(".settings-page")) section.hidden = section.id !== "settings" + page;
    for (const button of setBack.querySelectorAll("nav button")) button.setAttribute("aria-pressed", String(button.dataset.page === page));
    const current=setBack.querySelector(".settings-page:not([hidden])");
    current.scrollTop=setBack._offsets.get(current.id)||0;
  }
  for (const button of setBack.querySelectorAll("nav button")){
    button.onclick = () => showPage(button.dataset.page);
    button.onkeydown=e=>{
      if(!["ArrowLeft","ArrowRight","Home","End"].includes(e.key))return;
      e.preventDefault();
      const i=pages.indexOf(button.dataset.page);
      const next=e.key==="Home"?0:e.key==="End"?pages.length-1:(i+(e.key==="ArrowRight"?1:-1)+pages.length)%pages.length;
      showPage(pages[next]);
      setBack.querySelector("nav button[aria-pressed=true]").focus({preventScroll:true});
    };
  }
  showPage(pages.includes(selected) ? selected : "General");
  if(focusKey)[...setBack.querySelectorAll("button,input,select")].find(el=>
    (el.dataset.page||el.dataset.set||el.id)===focusKey)?.focus({preventScroll:true});
  if (window.EmailComposer) EmailComposer.mountSignatureSettings(setBack.querySelector("[data-signature-settings]"));
}

async function openDataFreshness(){
  const back = document.createElement("div");
  back.className = "ask-back";
  back.innerHTML = `<div class="ask ask-scroll freshness-view" role="dialog" aria-modal="true" aria-labelledby="freshnessTitle" tabindex="-1">
    <h3 id="freshnessTitle">Data freshness</h3><div data-freshness-body role="status">Loading source metadata...</div>
    <p class="set-actions"><button type="button" class="set-btn" data-freshness-retry>Reload</button>
    <button type="button" class="set-btn" data-freshness-close>Back to Settings</button></p></div>`;
  document.body.appendChild(back);
  const dialog = back.querySelector('[role="dialog"]');
  const close = () => { document.removeEventListener("keydown", onKey); back.remove(); openSettings(); };
  const onKey = (event) => {
    if (event.key === "Escape") { event.preventDefault(); close(); }
    if (event.key === "Tab") {
      const buttons = [...dialog.querySelectorAll("summary,button:not(:disabled)")];
      const first = buttons[0], last = buttons[buttons.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
  };
  document.addEventListener("keydown", onKey);
  back.onclick = (event) => { if (event.target === back || event.target.closest("[data-freshness-close]")) close(); };
  const timestamp = (value) => value ? esc(value.replace("T", " ").replace(/(?:\.\d+)?Z$/, " UTC")) : "Unknown";
  const load = async () => {
    const host = back.querySelector("[data-freshness-body]");
    const retry = back.querySelector("[data-freshness-retry]");
    retry.disabled = true;
    host.textContent = "Loading source metadata...";
    try {
      const response = await fetch("/api/data-freshness", { credentials: "same-origin", cache: "no-store" });
      if (!response.ok) throw new Error(response.status === 403 ? "This view requires administrator access." : "Source metadata could not be loaded. Try again.");
      const data = await response.json();
      if (!back.isConnected) return;
      if (!data.available) {
        host.innerHTML = '<p class="set-sub">Source provenance is unavailable for this release. A rebuild or recent deployment does not establish when its source data was refreshed.</p>';
        return;
      }
      const c = data.candidate, p = data.publication;
      const names = { current: "Within refresh target", old: "Update due", failed: "Latest refresh failed",
        never_loaded: "Never loaded", unknown: "Freshness unknown" };
      host.innerHTML = `<p class="set-sub">${data.sources.length} sources · ${data.sources.filter(row=>row.freshness==="current").length} within target · Published ${p ? timestamp(p.publishedUtc) : "date unverified"}</p>
        <details class="admin-release"><summary>Release details</summary>
        <dl class="freshness-release"><dt>Candidate</dt><dd>${esc(c.id)}</dd><dt>Run started</dt><dd>${timestamp(c.createdUtc)}</dd>
        <dt>Code</dt><dd>${esc(c.codeCommit || "Unknown")}</dd><dt>Static data</dt><dd>${esc(c.staticDataFingerprint || "Unknown")}</dd>
        <dt>Publication</dt><dd>${p ? timestamp(p.publishedUtc) : "Not verified for this candidate"}</dd></dl></details>
        <div class="freshness-table-wrap"><table class="freshness-table"><thead><tr><th>Source / edition</th><th>Source date</th>
        <th>Retrieval</th><th>Coverage</th><th>Freshness / latest attempt</th><th>Release inclusion</th></tr></thead><tbody>
        ${data.sources.map(row => `<tr><td><strong>${esc(row.label)}</strong>${row.edition ? `<br>${esc(row.edition)}` : ""}</td>
          <td>${timestamp(row.sourceDate || row.snapshotDate)}${!row.sourceDate && row.snapshotDate ? "<br><small>Capture date</small>" : ""}</td><td>Retrieved: ${timestamp(row.retrievedUtc)}<br>Last success: ${timestamp(row.lastSuccessUtc)}</td>
          <td>${Number.isSafeInteger(row.records) ? row.records.toLocaleString() : "Unknown"} records</td>
          <td><span class="freshness-status" data-state="${esc(row.freshness)}">${esc(names[row.freshness] || names.unknown)}</span>
          ${row.freshnessDays ? `<br>Target: ${row.freshnessDays} days` : ""}<br>Attempt: ${timestamp(row.lastAttemptUtc)}
          <br>${esc(row.attemptStatus || "unknown")}${row.errorCode ? ` — ${esc(row.errorCode)}` : ""}</td>
          <td>Candidate: ${row.candidateIncluded ? "included" : "not recorded"}<br>Published: ${row.publishedIncluded ? "verified" : "not verified"}</td></tr>`).join("")}
        </tbody></table></div>${data.sources.length ? "" : '<p class="set-sub">No source snapshots are recorded.</p>'}`;
    } catch (error) {
      if (back.isConnected) host.textContent = error.message || "Source metadata could not be loaded.";
    } finally { if (back.isConnected) retry.disabled = false; }
  };
  back.querySelector("[data-freshness-retry]").onclick = load;
  dialog.focus();
  await load();
}

async function saveSetting(patch){
  const el = document.getElementById("setSaved");
  if (el) { el.textContent = "Saving…"; el.className = "set-saved"; }
  try {
    await Dial.saveSettings(patch);
    if (el) el.textContent = "Saved.";
  } catch (err) {
    // A failed Off save must never look successful while the server still has
    // this sender opted in. Dial rolls back its state; restore the control too.
    const actSwitch = document.getElementById("setActEmailWrite");
    if (actSwitch) actSwitch.checked = Dial.setting("actEmailWrite") === "1";
    // Said out loud. A preference that silently failed to save is one the rep
    // sets again next week and blames themselves for.
    if (el) { el.textContent = err.message || "That could not be saved.";
              el.className = "set-saved bad"; }
  }
}

document.addEventListener("click", async e => {
  const flag = e.target.closest("[data-flag]");
  if (flag) {
    const id = flag.dataset.advisor, kind = flag.dataset.flag;
    const on = flag.getAttribute("aria-pressed") !== "true";
    const c = contactFor(id) || {};
    flag.disabled = true;
    try {
      await Dial.setFlag(id, kind, on, advisorDisplayName(id), c.fc || "");
      const dropped = await dropFromStandingList(id, kind, Dial.flaggedByMe(id, kind));
      // Keep the timeline, draft and current scroll position alive.
      const marks=flag.closest(".contact-flags");
      const fromHeader=!!flag.closest(".desk-marks");
      if (marks?.isConnected) marks.outerHTML=flagMarks(id);
      if (detailsCurrent?.type==="advisor" && String(detailsCurrent.feature.properties.id)===id){
        const header=detailsDrawer.querySelector(".desk-marks .contact-flags");
        if (header && !fromHeader) header.outerHTML=flagMarks(id);
        if (e.detail===0 && !flag.closest(".person-action-roles"))
          detailsDrawer.querySelector(`.desk-marks [data-flag="${kind}"]`)?.focus({preventScroll:true});
      }
      redraw();
      if (dropped) renderDialer();
    } catch (err) {
      showNotice(err.message || "That could not be saved.");
    } finally { flag.disabled = false; }
    return;
  }
  if (e.target.closest("#workQueueBtn")) { openWorkQueue(); return; }
  if (e.target.closest("#settingsBtn")) { openSettings(); return; }
  if(setBack && e.target.closest("[data-delegates] button")){
    const s=setBack._grants;
    if(!s.loaded||s.saving)return;
    if(e.target.closest('[data-set="add-delegate"]'))return chooseDelegate();
    const remove=e.target.closest("[data-delegate-remove]");
    if(remove){
      s.members=s.members.filter(email=>email!==remove.dataset.delegateRemove);
      s.message="";
      return refreshDelegates(true);
    }
    if(!e.target.closest('[data-set="save-list-delegates"]'))return;
    s.saving=true;refreshDelegates();
    try{
      const saved=await Dial.saveListDelegates(s.members.join(", "));
      s.members=saved.split(",").map(delegateAddress).filter(Boolean).sort();
      s.original=s.members.join(",");
      s.message="Delegates saved.";
    }catch(error){s.message=error.message||"Access could not be saved. Try again.";}
    finally{s.saving=false;refreshDelegates(true);}
    return;
  }
  if (e.target.closest('[data-set="freshness"]')) { closeSettings(); if(!setBack)openDataFreshness(); return; }
  // Confirmed, because this signs out of Microsoft in this browser, not just the
  // app -- a mis-click costs a sign-in everywhere, and that is worth one question.
  if(e.target.closest('[data-set="quality"]')){closeSettings();window.ActQuality.dashboard();return;}
  const adm = e.target.closest('[data-set="templates"], [data-set="docs"], [data-set="health"], [data-set="bounces"], [data-set="caps"]');
  // Back from an admin list returns to Settings, the panel it was opened from,
  // rather than closing outright -- otherwise Back and Close do the same thing.
  if (adm) { const which = adm.dataset.set; closeSettings(); if(setBack)return;
             EmailComposer.openAdmin(which, openSettings); return; }
  if (e.target.closest('[data-set="signout"]')) {
    if (confirm("Log out of the advisor map and of Microsoft in this browser?")) Dial.signOut();
    return;
  }
  if (e.target.closest('[data-set="close"]')) { closeSettings(); return; }
});

document.addEventListener("change", e => {
  if (!setBack || !e.target) return;
  if (e.target.id === "setScope") saveSetting({ defaultScope: e.target.value });
  if (e.target.id === "setList") saveSetting({ defaultListId: e.target.value });
  if (e.target.name === "setCopySelf") saveSetting({ copySelf: e.target.value });
  if (e.target.name === "setCopyInternal") saveSetting({ copyInternal: e.target.value });
  if (e.target.id === "setCopyInternalTo") saveSetting({ copyInternalTo: e.target.value });
  if (e.target.id === "setActEmailWrite") saveSetting({ actEmailWrite: e.target.checked ? "1" : "0" });
});

function defaultListName(){
  return `List ${new Date().toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;
}

// Says what it did, including what it did NOT do. A bulk action that quietly
// adds fewer people than its label promised is the failure this whole project
// keeps running into.
async function bulkQueue(ids, what){
  if (!ids.length){ showNotice(`No advisors ${what} to add.`); return; }
  const eligible=[...new Set(ids)].map(id=>dialSnapshot(id)).filter(m=>m.phone && !m.unconfirmed && !Dial.isDnc(m.crd));
  const split=async(name,target)=>{
    try {
      const result=await saveListSelection(name,eligible,target);
      if (result) showNotice("Added "+result.added.toLocaleString()+" eligible contacts to "+result.destination+".");
    } catch(error) { showNotice(error.message); }
    renderDialer();
  };
  if (Dial.state.items.length){
    const where = await askDestination(ids.length, Dial.state.listName,
                                       Dial.state.items.length);
    if (!where) return;
    if (where.mode === "new"){
      if (Dial.listParts(where.name,eligible).length>1) return split(where.name,null);
      await Dial.createList(where.name);
      renderDialer();
    }
  }
  // A rejected save has to be SAID. An async click handler that throws rejects
  // silently -- the same failure that made the ⋮ menu do nothing at all -- and
  // the newest way to reject is a 409 from another device holding a newer copy
  // of this list, which is precisely the case a rep must not have to guess at.
  let res;
  try {
    const {listId,listName,items}=Dial.state;
    const fresh=eligible.filter(m=>!Dial.inQueue(m.crd));
    if (Dial.listParts(listName,fresh,{items}).length>1) {
      if (Dial.isTemporaryQueue()) throw Error("Choose a saved list for a group this large.");
      const target=await Dial.readList(listId);
      if (!target?.etag) throw Error("Refresh the list before adding contacts.");
      return split(target.name,target);
    }
    res = await Dial.addMany(ids.map(id=>dialSnapshot(id)), { phoneOnly: true });
  } catch (err) {
    showNotice(err.message || "The call list could not be saved.");
    renderDialer();
    return;
  }
  const skipped = [
    res.noPhone ? `${res.noPhone.toLocaleString()} with no number` : "",
    res.dupe ? `${res.dupe.toLocaleString()} already queued` : "",
    res.blocked ? `${res.blocked.toLocaleString()} on do-not-call` : "",
  ].filter(Boolean).join(", ");
  showNotice(
    (res.added
      ? `Added ${res.added.toLocaleString()} to “${Dial.state.listName}”.`
      : `Nothing added.`)
    + (skipped ? ` Skipped ${skipped}.` : "")
    + (res.overflow
        ? ` ${res.overflow.toLocaleString()} did not fit — the list holds ${res.max}. Narrow the filters and try again.`
        : ""));
  renderDialer();
}

document.addEventListener("click", async e => {
  const outreach = e.target.closest("#callMapView, #emailMapView");
  if (outreach) {
    try { await openMapOutreach(outreach.id === "callMapView" ? "call" : "email"); }
    catch (error) { showNotice(error.message || "Could not review contacts."); }
    return;
  }
  const add = e.target.closest("#addMapToList");
  if (add) {
    try { await openMapListAction(); }
    catch (error) { showNotice(error.message || "Could not open the map contact selection."); }
    return;
  }
  // Same list the drawer is showing, which is only correct because that list
  // now honours the advisor filters.
  if (e.target.closest("#queueFirmList")){
    await bulkQueue(FIRM_ADVISOR_ROWS.map(f => String(f.properties.id)), "for this firm in view");
    return;
  }
  const rq2 = e.target.closest("[data-queue-roster]");
  if (rq2){
    const rec = rq2.dataset.queueRoster === "bldg"
      ? BLDG_BY_I[+rq2.dataset.queueIdx] : ADDR_BY_I[+rq2.dataset.queueIdx];
    if (rec) await bulkQueue([...rec.ids].map(String), "at this location");
    return;
  }

  // Quick-add from a list row. Repaints only that button, so a rep working
  // down a list of 40 does not have it re-render and lose their place.
  const rq = e.target.closest("[data-row-queue]");
  if (rq) {
    const id = rq.dataset.rowQueue;
    if (Dial.inQueue(id)) await Dial.remove(id);
    else {
      const r = await Dial.add(dialSnapshot(id)).catch(error=>({message:error.message}));
      if (r.message) showNotice(r.message);
      if (r.blocked) showNotice("That advisor is on the firm-wide do-not-call list.");
    }
    const on = Dial.inQueue(id);
    rq.classList.toggle("on", on);
    rq.innerHTML = on ? "&#10003;" : "&#43;";
    rq.title = on ? "Remove from the call list" : "Add to the call list";
    renderDialer();
    return;
  }

  const q = e.target.closest("[data-queue-toggle]");
  if (q) {
    const id = q.dataset.queueToggle;
    q.disabled=true;
    try {
      if (Dial.inQueue(id)) await Dial.remove(id);
      else {
        const r = await Dial.add(dialSnapshot(id)).catch(error=>({message:error.message}));
        if (r.message) showNotice(r.message);
        if (r.blocked) showNotice("That advisor is on the firm-wide do-not-call list.");
      }
      const selected=Dial.inQueue(id);
      q.classList.toggle("on",selected);
      q.setAttribute("aria-pressed",String(selected));
      q.title=selected ? "Remove from the call list" : "Add to the call list";
      q.textContent=selected ? "Remove from call list" : "Add to call list";
    } finally { q.disabled=false; }
    renderDialer();
    return;
  }

  const d = e.target.closest("[data-dial]");
  if (!d) return;
  const act = d.dataset.dial;
  const crd = d.dataset.crd;

  if (act === "toggle-queue") {
    const w = document.getElementById("dialerQueue");
    w.hidden = !w.hidden;
    // One disclosure at a time. The dock is 340px of a bottom-anchored column,
    // and stacking the menu on top of the queue is what pushed its own header
    // off the screen. The height cap in style.css makes that survivable; this
    // keeps it from happening in the first place, and two panels open at once
    // in a dock this size was cluttered regardless.
    if (!w.hidden) dialMenuOpen = false;
    renderDialer();
  } else if (act === "start") { document.getElementById("dialerQueue").hidden=true; Dial.start(); renderDialer(); }
  else if (act === "pause") { Dial.pause(); renderDialer(); }
  else if (act === "cycle") {
    // The list is untouched; only the clock moves, so everyone becomes pending
    // again without deleting the history that says they were called last month.
    await Dial.startCycle(); Dial.start(); renderDialer();
  } else if (act === "product") {
    const cur=Dial.current();
    if (!cur) return;
    d.setAttribute("aria-pressed",String(d.getAttribute("aria-pressed")!=="true"));
    const codes=[...document.querySelectorAll('.dial-products [aria-pressed="true"]')].map(el=>el.textContent);
    sessionStorage.setItem(dialProductKey(cur),codes.join(","));
  } else if (act === "email-options") {
    dialMenuOpen=!dialMenuOpen;
    renderDialer();
  } else if (act === "email-group") {
    const state=Dial.state, items=dialGroups(state.items)[d.dataset.group];
    if (!items?.length || state.running) return;
    const saved={id:Dial.isTemporaryQueue() ? null : state.listId,name:state.listName,count:state.items.length,items:[...items]};
    dialMenuOpen=false;
    renderDialer();
    try { await emailSavedList(saved,null); }
    catch (error) { showNotice(error.message); }
  }
  else if (act === "outcome") { await recordDialOutcome(d.dataset.outcome); }
  else if (act === "dialled" || act === "mailed") {
    const cur = Dial.current();
    Dial.log({ ...(cur || { crd }), kind: act === "dialled" ? "call" : "email",
               disposition: "",
               purpose: act === "mailed" ? dialPurpose : "" }).catch(() => {});
  } else if (act === "back") {
    // Returns to the person so a mis-tapped outcome can be corrected. It does
    // not un-log: the correction appends and the original stays in the record.
    Dial.cancelAuto();
    await Dial.back();
    dialHistory = { crd: "", text: "" };
    renderDialer();
  } else if (act === "auto-cancel") { Dial.cancelAuto(); }
  else if (act === "open") {
    // The queue entry carries the state, which is all the switch needs.
    const q = (Dial.state.items || []).find(i => String(i.crd) === String(crd));
    const c = contactFor(crd) || {};
    await openAdvisorAnywhere(crd, (q && q.state) || c.cs || "");
  }
});

// Auto-dial settings. `change` rather than `click`, so the checkbox and the
// number field are read after the browser has applied the new value.
document.addEventListener("change", e => {
  const el = e.target.closest("[data-dial]");
  if (!el) return;
  const act = el.dataset.dial;
  if (act === "pick") {
    dialMenuOpen=false;
    document.getElementById("dialerQueue").hidden=true;
    if (["__key", "__dd", "__scheduler"].includes(el.value)) {
      // Switches to the list without dialling, exactly like picking any other.
      openFlagList(el.value.slice(2))
        .catch(err => { showNotice(err.message || "That list could not be built."); renderDialer(); });
    } else if (standingKindOf(el.value)) {
      /* The REAL "Key contacts" list, picked after it has been built once.
       *
       * Rebuilt from the flags rather than merely opened, so it is a live
       * projection of the star and not a snapshot that quietly goes stale
       * every time somebody marks or unmarks a contact. This is the whole
       * reason it can carry the same name in two places without them
       * disagreeing. */
      openFlagList(standingKindOf(el.value))
        .catch(err => { showNotice(err.message || "That list could not be rebuilt."); renderDialer(); });
    } else {
      Dial.openList(el.value).then(renderDialer);
    }
    return;
  }
  if (act === "auto-on") {
    Dial.setAuto({ on: el.checked });
    // Speaking once on the enabling click primes the speech engine, which on
    // some browsers refuses to start outside a user gesture.
    if (el.checked && Dial.state.auto.announce) Dial.say("Auto dial on");
    renderDialer();
  } else if (act === "auto-delay") {
    Dial.setAuto({ delay: Number(el.value) });
  } else if (act === "auto-announce") {
    Dial.setAuto({ announce: el.checked });
    renderDialer();
  }
});

// Notes survive a repaint. sessionStorage rather than the server: an unsaved
// note is a draft, and drafts belong to the tab that is typing them.
document.addEventListener("input", e => {
  if (e.target.id !== "dialNote") return;
  const cur = Dial.current();
  if (cur) sessionStorage.setItem(DIAL_NOTE_KEY + ":" + cur.crd, e.target.value);
});

function loadGeo(){
  supportStart("geo");
  return fetch(dataUrl("geo_index.json"))
    .then(r => { if (!r.ok) throw new Error(`location index ${r.status}`); return r.json(); })
    .then(j => { GEO = j; supportReady("geo"); })
    .catch(err => { GEO = null; supportFailed("geo", err); });
}

function loadMeta(){
  supportStart("meta");
  return fetch(dataUrl("metadata.json"))
    .then(r => { if (!r.ok) throw new Error(`metadata ${r.status}`); return r.json(); })
    .then(j => { META = j; supportReady("meta"); renderMetadata(); })
    .catch(err => {
      META = null;
      supportFailed("meta", err);
      updateMapDataSummary("Metadata unavailable.");
    });
}

function loadRegionalSupport(){
  if (!regionalSupportPromise){
    regionalSupportPromise = Promise.all([
      PERF.time("data:geo", loadGeo), PERF.time("data:meta", loadMeta),
      PERF.time("data:ownerRoles", loadOwnerRoles), PERF.time("data:barrons", loadBarrons),
      PERF.time("data:forbes", loadForbes), PERF.time("data:actAssets", loadActAssets),
      PERF.time("data:territories", loadTerritories),
    ]).then(() => {
      syncOwnerUI();
      syncRankedUI();
      syncContactSwitches();
      if (searchBox.value.trim()) renderLocSuggest();
      if (scope === "US" && !pendingScope) renderEicNational();
      return SUPPORT;
    });
  }
  return regionalSupportPromise;
}

function failedSupportLabels(){
  const rows = [];
  if (SUPPORT.owner === "failed") rows.push("ownership roles");
  if (SUPPORT.barrons === "failed" || SUPPORT.forbes === "failed") rows.push("advisor rankings");
  if (SUPPORT.act === "failed") rows.push("EIC assets");
  if (SUPPORT.territories === "failed") rows.push("sales assignments");
  return rows;
}

// disclosure labels in the same bit order as export_geojson.py's DRP dict
const DRP_LABELS = ["Criminal", "Regulatory action", "Civil judicial", "Customer complaint",
  "Termination", "Judgment / lien", "Bankruptcy", "Bond", "Investigation"];

// Rehydrate the compact wire format into {geometry, properties} features so every
// consumer downstream is untouched. Firm-level fields (firm, motion, score, RAUM,
// 5.G(7), fit/size) come from the firm dictionary; the IAPD url is rebuilt from
// the CRD; the disclosure mask unpacks to labels.
/* What to say about outside managers, given WHICH signal fired.
 *
 * "No outside-manager selection reported" was literally true of LPL -- their
 * Form ADV answers Item 5.G(7) "N" -- and useless: they sponsor a wrap
 * programme carrying $598.6 billion across five programmes, which is precisely
 * the business of placing client money with managers who are not them. A rep
 * repeated that badge to LPL and was corrected by the client.
 *
 * So the badge names the evidence rather than reducing two different filings to
 * one yes-or-no.
 */
function outsideManagerLabel(p){
  // Two producers, two names for the same field: pins carry sgWhy (rehydrate),
  // firm profiles carry selectsWhy. Reading only one is how this badge kept
  // saying "Reports selecting outside managers" about a firm whose evidence is
  // wrap sponsorship -- right answer, wrong reason, and still not what a rep
  // should repeat to LPL.
  const why = p.sgWhy || p.selectsWhy || "";
  const wrap = p.wrapM ? ` · ${fmtMoney(p.wrapM * 1e6)} wrap` : "";
  if (why === "both") return `Selects outside managers · wrap sponsor${wrap}`;
  if (why === "wrap") return `Wrap sponsor${wrap}`;
  if (why === "selects" || p.selects || p.sg === 1)
    return "Reports selecting outside managers";
  return "No outside-manager selection reported";
}

function rehydrate(c, sourceState=""){
  if (c.schema !== 2) throw new Error(`unsupported advisor pin schema ${c.schema || "missing"}`);
  const { iapd, firms, motions, addrs, cities, desig, pins } = c;
  const out = new Array(pins.length);
  for (let k = 0; k < pins.length; k++){
    const p = pins[k], fm = firms[p[2]];
    out[k] = {
      geometry: { coordinates: [p[0], p[1]] },
      properties: {
        id: p[6], n: advisorDisplayName(p[6], p[7]),
        f: fm[0], m: motions[fm[1]], s: fm[2], ra: fm[3], sg: fm[4], sf: fm[5], sz: fm[6],
        // WHICH signal made sg true, and how big the wrap book is. Appended to
        // the firm row by export_geojson.py, so older builds simply omit them.
        sgWhy: fm[8] || "", wrapM: fm[9] == null ? null : fm[9],
        fc: String(fm[7]), _lon: p[0], _lat: p[1], _state: sourceState,
        a: addrs[p[3]], c: cities[p[4]], z: p[5],
        d: p[8],
        g: p[9] < 0 ? "" : desig[p[9]],
        pf: p[10], od: p[11],
        // placement: 14 = the filed address is not corroborated by the
        // advisor's employment record, 15 = where that record says they are
        unc: p[14] === 1, home: p[15] || "",
        // 16 = how the location is known. 0 office (street address), 1 remote
        // (the firm filed a city and state but no street), 2 uncertain.
        lt: p[16] == null ? 0 : p[16],
        jd: p[17] == null ? null : Number(p[17]),
        ls: p[18] == null ? 0 : Number(p[18]), // 0 SEC branch, 1 firm roster, 2 ACT
        dr: p[12] ? DRP_LABELS.filter((_, i) => p[12] & (1 << i)) : [],
        u: p[13] ? iapd + p[6] : "",
      },
    };
  }
  return out;
}

async function fetchScopeJson(st, metricPrefix, missingOk=false, signal=null){
  const downloadStart = performance.now();
  let response, text;
  try {
    response = await fetch(dataUrl(`pins_${st}.json`), { signal });
    if (!response.ok){
      if (missingOk) return {
        data: null, downloadMs: performance.now() - downloadStart,
        parseMs: 0, downloadedAt: performance.now(),
      };
      throw new Error(`no data for ${st}`);
    }
    text = await response.text();
  } catch (err) {
    if (err && err.name === "AbortError") throw err;
    if (missingOk) return {
      data:null, downloadMs:performance.now() - downloadStart,
      parseMs:0, downloadedAt:performance.now(),
    };
    throw err;
  } finally {
    PERF.add(`${metricPrefix}:download`, performance.now() - downloadStart);
  }

  const downloadedAt = performance.now();
  const parseStart = performance.now();
  let data;
  /* The parse gets the SAME tolerance the download already has.
   *
   * It did not, and the asymmetry was the bug: a state whose file 404s is
   * reported in `missing` and the other six still draw, but a state whose file
   * arrives TRUNCATED threw a SyntaxError straight past every per-state guard
   * and failed the whole territory -- "Could not load Northeast. The current
   * map was kept.", an empty map, and nothing naming the state or the reason.
   *
   * Truncation is the likelier of the two on the connection that matters.
   * Northeast is roughly 6.5 MB of pins, pins_NY.json alone 3.6 MB, and a rep
   * loading it on a phone is exactly who gets a body cut short. Losing one
   * state's pins is a bad afternoon; losing the territory is a broken app.
   */
  try { data = JSON.parse(text); }
  catch (err) {
    PERF.add(`${metricPrefix}:JSON.parse`, performance.now() - parseStart);
    if (!missingOk) throw new Error(`${st} data is unreadable (${err.message})`);
    return {
      data: null, downloadMs: downloadedAt - downloadStart,
      parseMs: performance.now() - parseStart, downloadedAt,
    };
  }
  PERF.add(`${metricPrefix}:JSON.parse`, performance.now() - parseStart);
  return {
    data,
    downloadMs: downloadedAt - downloadStart,
    parseMs: performance.now() - parseStart,
    downloadedAt,
  };
}

async function loadState(st, signal=null){
  const result = await fetchScopeJson(st, `scope:${st}`, false, signal);
  const features = PERF.timeSync(`scope:${st}:rehydrate`,
    () => rehydrate(result.data, st));
  return {
    features,
    missing: [],
  };
}

// A territory is several state files stitched into one pin set, so every
// advisor-level filter works across the whole footprint unchanged.
async function loadTerritory(name, signal=null){
  const sts = TERRITORIES[name] || [];
  const metric = `scope:T:${name}`;
  const startedAt = performance.now();
  const loaded = await Promise.all(sts.map(st =>
    fetchScopeJson(st, `${metric}/${st}`, true, signal)));
  // Downloads overlap, so elapsed wall time and JSON.parse CPU are both useful;
  // summing download times would exaggerate what the rep actually waited for.
  const lastDownload = loaded.reduce((latest, row) =>
    Math.max(latest, row.downloadedAt || startedAt), startedAt);
  PERF.add(`${metric}:download (parallel elapsed)`, lastDownload - startedAt);
  PERF.add(`${metric}:JSON.parse (CPU total)`,
           loaded.reduce((total, row) => total + (row.parseMs || 0), 0));
  const features = PERF.timeSync(`${metric}:rehydrate`, () =>
    loaded.flatMap((row, i) => row.data ? rehydrate(row.data, sts[i]) : []));
  return {
    features,
    missing: sts.filter((_, i) => !loaded[i].data),
  };
}

/* The dialer boots independently, and now actually does.
 *
 * The comment below has said this for a long time while Dial.init() sat INSIDE
 * the map's data gate -- so a rep resuming yesterday's call list waited on
 * every map dataset first, contacts.json among them at 8.9 MB. dial.js reads
 * no map state at all (no CONTACTS, no contactFor: each queue item carries its
 * own name, firm, phone and email), so there was never a dependency, only an
 * accident of nesting.
 *
 * What still waits for the map is the DEFAULT SCOPE, and it has to: it may call
 * switchScope(), which is meaningless before the scope machinery exists, and it
 * must not overrule a hash or a search that openFirmFromHash()/searchFromHash()
 * are about to apply.
 */
/* ---- TEMPORARY: boot and transition timing -------------------------------
 * Remove once the performance work is decided. Writes to the User Timing API,
 * so the marks show up in a Chrome profile alongside everything else, and
 * `window.PERF.report()` prints the summary in the console.
 *
 * Deliberately measuring the three things that are separately fixable --
 * network, JSON.parse, and building objects/markers -- because the remedy for
 * each is different and file sizes cannot tell them apart.
 */
const PERF = window.PERF = {
  t0: performance.now(),
  spans: [],
  signals: [],
  mark(name){ performance.mark(name); },
  add(name, ms){
    this.spans.push([name, ms]);
    performance.measure(name, { start: performance.now() - ms, duration: ms });
    return ms;
  },
  signal(name, detail={}){
    const event = { name, at: performance.now(), ...detail };
    this.signals.push(event);
    performance.mark(name, { detail: event });
    window.dispatchEvent(new CustomEvent("advisor-map-perf", { detail: event }));
    return event;
  },
  timeSync(name, fn){
    const start = performance.now();
    try { return fn(); }
    finally { this.add(name, performance.now() - start); }
  },
  async time(name, fn){
    const start = performance.now();
    try { return await fn(); }
    finally {
      const ms = performance.now() - start;
      this.add(name, ms);
    }
  },
  report(){
    const rows = this.spans.map(([n, ms]) => ({ phase: n, ms: +ms.toFixed(1) }));
    // Time to a USABLE MAP, stamped when render:first finished -- not when the
    // report was typed. The previous version measured to performance.now(),
    // which silently included however long the operator took to reach for the
    // console, and made a 2.5s boot read as 11s.
    if (this.usableAt != null)
      rows.push({ phase: "→ map usable after", ms: +(this.usableAt - this.t0).toFixed(1) });
    if (performance.memory)
      rows.push({ phase: "JS heap MB", ms: +(performance.memory.usedJSHeapSize / 1e6).toFixed(1) });
    console.table(rows);
    return rows;
  },
};

Dial.onChange(() => {
  syncQuickButtons();
  renderDialer();
  refreshListUsageBadges();
  syncRoleFilterUI();
  if (roleSel.size) redraw();
  // Covers lists opened after boot as well as the initially selected list.
  reconcileDesktopDialRoutes().catch(() => {});
});
const dialReady = PERF.time("dial.init", () => Dial.init()).then(() => {
  renderDialer();
  reconcileDesktopDialRoutes().catch(() => {});
  PERF.mark("dialer-usable");
  TrainingVideo.maybePrompt();
});

// A role may be changed on the phone while the desktop tab sleeps. Refresh the
// small flag set on return so an active derived list can retire itself when its
// final label was removed elsewhere.
document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState !== "visible" || !Dial.state.ready) return;
  await Promise.allSettled([Dial.fetchFlags(), Dial.loadLists()]);
  renderDialer();
});

let supportTimer = null;
let backgroundIdleHandle = null;
let backgroundIdleKind = "";
let backgroundController = null;
let backgroundRunning = false;
// The large advisor index is intentionally NOT background work. Sharded search
// does not need it, and the few remaining consumers request it when a person
// opens a card. Treating it as background work made every desktop session pay
// for 6.9 MB even when the user never needed the filed-name/office expansion.
const backgroundComplete = () =>
  (NAT_DETAIL_READY || NAT_DETAIL_ERROR) && (CONTACTS_READY || CONTACTS_ERROR)
  && ["ready", "failed"].includes(activityState('email'))
  && ["ready", "failed"].includes(activityState('call'));

function cancelScheduledBackground(){
  if (supportTimer != null){
    clearTimeout(supportTimer);
    supportTimer = null;
  }
  if (backgroundIdleHandle != null){
    if (backgroundIdleKind === "idle" && window.cancelIdleCallback)
      cancelIdleCallback(backgroundIdleHandle);
    else clearTimeout(backgroundIdleHandle);
    backgroundIdleHandle = null;
    backgroundIdleKind = "";
  }
  if (backgroundController){
    backgroundController.abort();
    backgroundController = null;
  }
}

function runBackgroundLoads(){
  backgroundIdleHandle = null;
  backgroundIdleKind = "";
  if (pendingScope || backgroundRunning || backgroundComplete()) return;
  backgroundRunning = true;
  const controller = new AbortController();
  backgroundController = controller;
  const signal = controller.signal;
  Promise.resolve()
    .then(() => (NAT_DETAIL_READY || NAT_DETAIL_ERROR)
      ? NAT : PERF.time("data:nationalDetail", () => loadNationalDetail(signal, true)))
    .then(() => {
      if (signal.aborted || pendingScope)
        throw new DOMException("Superseded", "AbortError");
      return (CONTACTS_READY || CONTACTS_ERROR)
        ? CONTACTS : PERF.time("data:contacts", () => loadContacts(signal));
    })
    .then(() => {
      if (signal.aborted || pendingScope)
        throw new DOMException("Superseded", "AbortError");
      getRelationships().then(()=>{ if (scope!=="US") refreshLocationRoster(); }).catch(()=>{});
      return PERF.time("data:activityFilters", () => loadActivityFilters(signal));
    })
    .catch(err => { if (!err || err.name !== "AbortError") console.error(err); })
    .finally(() => {
      if (backgroundController === controller) backgroundController = null;
      backgroundRunning = false;
      if (!pendingScope) scheduleBackgroundLoads();
    });
}

function scheduleBackgroundLoads(){
  if (pendingScope || backgroundRunning || backgroundIdleHandle != null || backgroundComplete())
    return;
  if (window.requestIdleCallback){
    backgroundIdleKind = "idle";
    backgroundIdleHandle = requestIdleCallback(runBackgroundLoads, { timeout:1500 });
  } else {
    backgroundIdleKind = "timeout";
    backgroundIdleHandle = setTimeout(runBackgroundLoads, 250);
  }
}

function scheduleSupportLoads(){
  if (pendingScope || supportTimer != null) return;
  if (regionalSupportPromise){
    regionalSupportPromise.finally(scheduleBackgroundLoads);
    return;
  }
  // Give an immediate scope choice a clean network lane. The regional view can
  // render without enrichment; its dependent filters stay disabled meanwhile.
  supportTimer = setTimeout(() => {
    supportTimer = null;
    if (pendingScope) return;
    loadRegionalSupport().finally(scheduleBackgroundLoads);
  }, 600);
}

/* Only the compact national grid is on the first-paint critical path. Every
 * enrichment either fills optional UI or powers a control that remains
 * disabled until its data is ready. */
PERF.time("data:national", loadNational).then(() => {
  PERF.mark("national-data-ready");
  applyScopeUI();
  PERF.time("render:first", () => renderAll(true));
  PERF.mark("map-usable");
  PERF.usableAt = performance.now();
  console.info("[perf] map usable — run PERF.report() for the breakdown");
  // A real paint precedes any enrichment or contact traffic. advisor_index is
  // intentionally absent: explicit search/card intent owns that large fetch.
  afterNextPaint(scheduleSupportLoads);
  openFirmFromHash();
  searchFromHash();
  dialReady.then(() => {
    const audienceId = new URLSearchParams(location.search).get("audience");
    if (audienceId) {
      openAudienceFromLink(audienceId);
      return;
    }
    // The rep's opening area, applied only when nothing more specific already
    // decided it. A URL hash and a search are both things the rep asked for
    // just now; a saved default is what to do in the absence of those, and
    // overriding them would make a bookmark or a shared link stop working.
    const want = Dial.setting("defaultScope");
    // A URL hash is something the rep asked for just now -- a bookmark, or a
    // link handed over from the field view. The saved default is what to do in
    // the ABSENCE of an instruction, so it must never overrule one.
    if (want && want !== scope && !location.hash) switchScope(want);
  });
}).catch(err => {
  setBusy("Failed to load national data.");
  console.error(err);
});

function scopeLabel(sc){
  if (sc === "US") return "United States";
  if (sc.startsWith("T:")) return sc.slice(2);
  return STATE_NAMES[sc] || sc;
}

// The feed mixes formats: metadata dates are ISO (2026-07-20) but the firm
// roster's "Latest ADV Filing Date" is US (06/30/2026). Both are ten characters,
// so the old length check appended "T00:00:00Z" to the US ones and produced
// "filed Invalid Date" on every firm profile.
function fmtDate(value){
  if (!value) return "unknown";
  const text = String(value).trim();
  let d;
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  const us  = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  if (iso) d = new Date(`${text}T00:00:00Z`);
  else if (us) d = new Date(Date.UTC(+us[3], +us[1] - 1, +us[2]));
  else d = new Date(text);
  return isNaN(d) ? text
    : d.toLocaleDateString(undefined, { year:"numeric", month:"short", day:"numeric", timeZone:"UTC" });
}

function fmtPct(value, digits=1){
  return value == null || !Number.isFinite(+value) ? "—" : `${(+value).toFixed(digits)}%`;
}

function profileWebsite(value){
  if (!value) return "";
  const url = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  return /^https?:\/\//i.test(url) ? url : "";
}

// ---- advisor employment history ----
// Sharded by the last two digits of the advisor CRD, matching
// export_advisor_history.py. Opening an advisor costs one small fetch and the
// shards a rep touches during a session stay in the cache.
const HISTORY_SHARDS = new Map();          // bucket -> Promise of its records
function historyShard(advisorCrd){
  const bucket = String(advisorCrd).trim().slice(-2).padStart(2, "0");
  if (!HISTORY_SHARDS.has(bucket)){
    HISTORY_SHARDS.set(bucket, fetch(dataUrl(`history/${bucket}.json`))
      .then(r => r.ok ? r.json() : {})
      .catch(() => ({})));
  }
  return HISTORY_SHARDS.get(bucket);
}

function fmtMonth(iso){
  if (!iso) return "";
  const d = new Date(`${String(iso).slice(0, 10)}T00:00:00Z`);
  return isNaN(d) ? String(iso).slice(0, 10)
    : d.toLocaleDateString(undefined, { year:"numeric", month:"short", timeZone:"UTC" });
}

function tenureFrom(iso){
  if (!iso) return "";
  const start = new Date(`${String(iso).slice(0, 10)}T00:00:00Z`);
  if (isNaN(start)) return "";
  const months = Math.max(0, Math.round((Date.now() - start) / 2629800000));
  if (months < 12) return `${months} month${months === 1 ? "" : "s"}`;
  const years = Math.floor(months / 12), rest = months % 12;
  return rest ? `${years} yr ${rest} mo` : `${years} year${years === 1 ? "" : "s"}`;
}

// Rendered into the already-open advisor panel once the shard arrives, so the
// panel never blocks on the fetch.
function renderAdvisorHistory(p, record){
  const slot = document.getElementById("advisorHistory");
  if (!slot || slot.dataset.for !== String(p.id)) return;
  const [joined, prior, yearsExperience, currentRows] = record || [null, [], null, []];
  const current = (currentRows || []).find(row => String(row[0]) === String(p.fc));
  const effectiveJoined = (current && current[1]) || joined;
  const tenure = tenureFrom(effectiveJoined);
  const joinedLine = effectiveJoined
    ? `<p class="history-joined">Joined <b>${esc(p.f)}</b> ${fmtMonth(effectiveJoined)}${tenure ? ` · ${tenure}` : ""}</p>`
    : "";
  const states = current && current[3] ? String(current[3]).split("|").filter(Boolean) : [];
  const facts = [
    yearsExperience == null ? "" : `${Math.round(yearsExperience)} years experience`,
    states.length ? `Registered in ${states.length} state${states.length === 1 ? "" : "s"}: ${states.join(", ")}` : "",
  ].filter(Boolean);
  const factsLine = facts.length ? `<p class="history-facts">${esc(facts.join(" · "))}</p>` : "";
  const rows = (prior || []).map(row => {
    const [firmCrd, name, begin, end] = row;
    const span = [fmtMonth(begin), fmtMonth(end)].filter(Boolean).join(" – ") || "dates not reported";
    return `<button type="button" class="detail-row" data-firm-profile="${esc(firmCrd)}">` +
      `<span class="detail-row-main"><b>${esc(name)}</b><small>${esc(span)} · CRD ${esc(firmCrd)}</small></span>` +
      `<span class="detail-chevron">›</span></button>`;
  }).join("");
  slot.innerHTML = joinedLine + factsLine + (rows
    ? `<p class="history-label">Previously registered with</p><div class="detail-list">${rows}</div>`
    : (effectiveJoined || facts.length ? "" : `<p class="profile-empty">No employment history reported.</p>`));
}

function loadFirmProfiles(){
  if (FIRM_PROFILES) return Promise.resolve(FIRM_PROFILES);
  if (!FIRM_PROFILE_PROMISE){
    FIRM_PROFILE_PROMISE = fetch(dataUrl("firm_profiles.json")).then(r => {
      if (!r.ok) throw new Error("firm profiles unavailable");
      return r.json();
    }).then(data => { FIRM_PROFILES = data; return data; });
  }
  return FIRM_PROFILE_PROMISE;
}

const detailsDrawer = document.getElementById("firmOverview");
const detailsBack = document.getElementById("detailsBack");
let detailsCurrent = null;
window.addEventListener("act-updated",({detail:{key}})=>{
  contactFor(key);
  if(detailsCurrent?.type==="advisor" && String(detailsCurrent.feature.properties.id)===key && !detailsDrawer.hidden)
    openAdvisorDetails(detailsCurrent.feature,false);
});
let detailsHistory = [];

function detailKey(entry){
  if (!entry) return "";
  if (entry.type === "act-contact") return "act-contact:" + entry.contact.contactKey;
  if (entry.type === "firm") return `firm:${entry.crd}`;
  if (entry.type === "advisor") return `advisor:${entry.feature.properties.id}:${addrKey(entry.feature.properties)}`;
  if (entry.type === "location") return `location:${entry.location.lat}:${entry.location.lon}:${entry.location.addr}:${entry.onlyFirm || ""}`;
  if (entry.type === "national-location") return `national:${entry.office[0]}:${entry.office[1]}:${natFirmCrd(entry.office)}`;
  return entry.type;
}

function captureDetailMap(){
  const center = map.getCenter();
  return {
    scope, center:[center.lat, center.lng], zoom:map.getZoom(),
    filters:captureAdvisorFilters(), focusedAdvisorId, focusedAdvisorLabel,
  };
}

function syncDetailsHeader(){
  detailsBack.hidden = !detailsHistory.length && !listMemberReturn;
  detailsBack.textContent = listMemberReturn ? "← List" : "← Back";
  detailsBack.setAttribute("aria-label", listMemberReturn ? "Back to list" : "Back to previous details");
  detailsDrawer.hidden = false;
  map.closePopup();
}

function beginDetails(entry, push=true){
  if (push && listsBack) closeListManager(false);
  if (push && detailsCurrent && detailKey(detailsCurrent) !== detailKey(entry))
    detailsHistory.push({ entry:detailsCurrent, map:captureDetailMap() });
  const body = document.getElementById("firmOverviewBody");
  if (detailsCurrent?.roster) detailsCurrent.roster.scroll = body.scrollTop;
  if (detailsCurrent?.type==="advisor"){
    detailsCurrent.scroll=body.scrollTop;
    detailsCurrent.registration=body.querySelector(".desk-registration")?.open;
    detailsCurrent.disclosures=body.querySelector(".desk-disclosures")?.open;
    detailsCurrent.firmOpen=body.querySelector(".desk-firm-details")?.open;
    detailsCurrent.historyKind=body.querySelector('.ca-history-tabs [aria-pressed="true"]')?.dataset.caFilter;
  }
  detailsDrawer.querySelector(":scope > .quick-bar")?.remove();
  detailsCurrent = entry;
  detailsDrawer.dataset.detailsType = entry.type;
  detailsDrawer.classList.toggle("map-directory",!!entry.location?.view);
  /* A new subject starts at the top of the panel.
   *
   * The body keeps its scroll position across a re-render, which is right when
   * the SAME thing is being redrawn and wrong the moment it becomes a
   * different one: opening a person from a firm's roster meant scrolling down
   * to find them, then reading their card from whatever offset the roster
   * happened to be at -- usually past their name, phone and email.
   *
   * Here rather than in openAdvisorDetails() because every detail type arrives
   * through this function, and the next one added would otherwise inherit the
   * same bug.
   */
  body.scrollTop = 0;
  syncDetailsHeader();
}

function syncDetailHash(entry){
  const target = entry?.type === "firm"
    ? `#firm=${encodeURIComponent(entry.crd)}`
    : `${location.pathname}${location.search}`;
  const current = location.hash || `${location.pathname}${location.search}`;
  if (current !== target) history.replaceState({ detail:detailKey(entry) || null }, "", target);
}

async function renderDetailEntry(entry, push=false){
  if (!entry) return;
  if (entry.type === "act-contact") return ActAddresses.contactDetails(entry.contact, push);
  if (entry.type === "firm") return openFirmOverview(entry.crd, false, push);
  if (entry.type === "advisor") return openAdvisorDetails(entry.feature, push);
  if (entry.type === "location") return openRoster(entry.location, push, entry.onlyFirm, entry.roster);
  if (entry.type === "national-location") return openNationalLocation(entry.office, push);
}

async function goBackDetails(){
  const prior = detailsHistory.pop();
  if (!prior) return;
  const current = detailsCurrent;
  if (prior.map.scope !== scope){
    const outcome = await switchScope(prior.map.scope);
    if (!outcome || outcome.status !== "applied" || detailsCurrent !== current){
      detailsHistory.push(prior);
      return;
    }
  }
  detailsCurrent = null;
  if (prior.map.filters) restoreAdvisorFilters(prior.map.filters);
  focusedAdvisorId = prior.map.focusedAdvisorId || null;
  focusedAdvisorLabel = prior.map.focusedAdvisorLabel || "";
  redraw(false);
  map.setView(prior.map.center, prior.map.zoom, { animate:false });
  await renderDetailEntry(prior.entry, false);
  if (prior.entry.type==="advisor"){
    const panel=document.getElementById("firmOverviewBody");
    const reg=panel.querySelector(".desk-registration");
    if (reg) reg.open=!!prior.entry.registration;
    const disclosures=panel.querySelector(".desk-disclosures");
    if (disclosures) disclosures.open=!!prior.entry.disclosures;
    const firm=panel.querySelector(".desk-firm-details");
    if (firm) firm.open=!!prior.entry.firmOpen;
    const kind=prior.entry.historyKind;
    if (kind && kind!=="all") panel.querySelector(`.ca-history-tabs [data-ca-filter="${CSS.escape(kind)}"]`)?.click();
    panel.scrollTop=prior.entry.scroll||0;
  }
}

function closeDetails(){
  detailsCurrent = null;
  detailsHistory = [];
  openFirmCrd = null;
  detailsDrawer.hidden = true;
  map.closePopup();
  clearMapSelection();
  highlightLocation(null);
  clearSpokes();
  syncDetailHash(null);
}

detailsBack.addEventListener("click", () => {
  if (detailsHistory.length || !returnFromListMember()) goBackDetails();
});

function productNarrative(product){
  if (product === "sma_led") return "The reported asset mix suggests an equity SMA may be the more natural opening conversation.";
  if (product === "eicix_led") return "The reported asset mix suggests the mutual fund may be the more natural opening conversation.";
  return "";
}

function profileTable(headers, rows){
  return `<div class="profile-table-wrap"><table class="profile-table"><thead><tr>${headers.map(h => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`;
}

// Parent rollup. Every entity in a chain is a group, so you can work at the
// altitude that matters: "Focus Operating" (42 firms) and "Clayton, Dubilier &
// Rice Fund XII" (27) are the same money seen from different heights.
function parentGroup(key){
  const groups = FIRM_PROFILES && FIRM_PROFILES.groups;
  return groups && key ? groups[key] : null;
}

// Selecting a parent puts every firm it owns on the map at once. selectedFirms
// is already a multi-select, so the comparison colours and the firm list come
// along for free.
document.addEventListener("click", e => {
  const b = e.target.closest("[data-parent]");
  if (!b) return;
  const group = FIRM_PROFILES?.groups?.[b.dataset.parent];
  if (!group) return;
  const [label, crds] = group;
  selectedFirms = crds.map(String);
  for(const id of selectedFirms)excludedFirms.delete(id);
  renderExcludedFirms();
  syncFirmColors();
  document.getElementById("clearFirms").hidden = false;
  redraw(true);
  showNotice(`Showing ${crds.length} firms owned through ${label}.`);
  renderParentMembers(label, crds);
});

// the sister firms, listed under the chain so the group can be read as well as
// mapped
function renderParentMembers(label, crds){
  const slot = document.getElementById("parentMembers");
  if (!slot) return;
  const rows = crds.map(crd => {
    const profile = FIRM_PROFILES.profiles[crd];
    const name = profile ? profile.name : `CRD ${crd}`;
    const where = profile ? [profile.city, profile.state].filter(Boolean).join(", ") : "";
    return `<button type="button" class="detail-row" data-firm-profile="${esc(crd)}">` +
      `<span class="detail-row-main"><b>${esc(name)}</b><small>${esc(where)} · CRD ${esc(crd)}` +
      `${profile && profile.raum != null ? ` · ${fmtMoney(profile.raum)}` : ""}</small></span>` +
      `<span class="detail-chevron">›</span></button>`;
  }).join("");
  slot.innerHTML = `<p class="history-label">${esc(label)} · ${crds.length} firms</p>` +
    `<div class="detail-list">${rows}</div>`;
}

// Schedule A lists executive officers AND owners of 5% or more, so a row with
// code NA ("less than 5%") is frequently an officer holding no equity at all --
// 41.3% of roles and 38.7% of tagged people. Calling those OWNER was wrong.
function roleTag(code){
  if (!code) return "OFFICER";
  if (code === "NA") return "OFFICER <5%";
  return `OWNER ${OWNERSHIP_BANDS[code] || code}`;
}

// Form ADV Schedule A/B ownership codes. Bands, never exact percentages.
const OWNERSHIP_BANDS = {
  NA:"under 5%", A:"5–10%", B:"10–25%", C:"25–50%", D:"50–75%", E:"75%+", F:"75%+",
};

// An owner named on Schedule A is often a person we already map -- 55% of the
// owner CRDs are advisors with a mapped branch -- so make those rows open the
// individual. Where they are mapped in another scope, reuse the same jump the
// advisor panel uses for out-of-view offices.
function ownerRow(row){
  const [name, type, title, date, code, ctrl, ownerCrd] = row;
  const band = OWNERSHIP_BANDS[code] || "";
  const stake = code === "NA" ? "officer, under 5%" : (band ? `owns ${band}` : "");
  const bits = [title, stake, ctrl ? "control person" : "",
                date ? `since ${esc(date)}` : ""].filter(Boolean).join(" · ");
  const local = ownerCrd && ALL.some(f => String(f.properties.id) === String(ownerCrd));
  const idx = ownerCrd && !local ? advisorRow(ownerCrd) : null;
  const away = idx && (STATE_TO_TERRITORY[idx[3]] ? terrKey(STATE_TO_TERRITORY[idx[3]]) : idx[3]);
  const attrs = local
    ? ` data-owner-advisor="${esc(ownerCrd)}"`
    : (away ? ` data-advisor-elsewhere="${esc(away)}" data-advisor-id="${esc(ownerCrd)}"` : "");
  const tag = attrs ? "button" : "div";
  return `<${tag} type="button" class="detail-row${attrs ? "" : " static"}"${attrs}>` +
    `<span class="detail-row-main"><b>${esc(name)}</b><small>${bits}` +
    `${ownerCrd ? ` · CRD ${esc(ownerCrd)}` : ""}</small></span>` +
    `${attrs ? `<span class="detail-chevron">›</span>` : ""}</${tag}>`;
}

function renderOwners(p){
  const own = p.own || {};
  const rows = own.a || [];
  if (!own.a){
    return `<section class="profile-section"><h3>Owners and control${infoBox(
      "Schedule A and B are collected only for firms reporting Item 5.G(7), because those are the firms that hire outside managers. This firm is outside that scope.")}</h3>
      <div class="profile-empty">Ownership was not collected for this firm.</div></section>`;
  }
  // Officers holding under 5% are the bulk of Schedule A and rarely the point,
  // so lead with control persons and real stakes and fold the rest away.
  const lead = rows.filter(r => r[5] || (r[4] && r[4] !== "NA"));
  const rest = rows.filter(r => !(r[5] || (r[4] && r[4] !== "NA")));
  const chain = own.chain || [];
  return `<section class="profile-section"><h3>Owners and control${infoBox(
      "Form ADV Schedule A names direct owners and executive officers; Schedule B names indirect owners. " +
      "Ownership is reported in bands, never exact percentages, and is filed at registration and amended " +
      "since -- so treat it as the last filed position, not a live cap table.")}</h3>
    ${chain.length ? `<p class="history-joined">Ultimately owned through <b>${esc(chain[chain.length - 1])}</b></p>
      <details class="owner-chain"><summary>${chain.length} step${chain.length === 1 ? "" : "s"} of ownership · click a level to see its firms</summary>
        <ol>${chain.map((n, i) => {
          const key = (own.chain_keys || [])[i];
          const g = parentGroup(key);
          return `<li>${g
            ? `<button type="button" class="parent-step" data-parent="${esc(key)}">${esc(n)}` +
              `<span class="parent-count">${g[1].length} firms</span></button>`
            : esc(n)}</li>`;
        }).join("")}</ol></details>` : ""}
    ${lead.length ? `<div class="detail-list">${lead.map(ownerRow).join("")}</div>` : ""}
    ${rest.length ? `<details class="owner-chain"><summary>${rest.length} further officer${rest.length === 1 ? "" : "s"} under 5%</summary>
      <div class="detail-list">${rest.map(ownerRow).join("")}</div></details>` : ""}
    ${!rows.length ? `<div class="profile-empty">No direct owners or officers were filed.</div>` : ""}
    <div id="parentMembers"></div>
  </section>`;
}

document.addEventListener("click", e => {
  const b = e.target.closest("[data-owner-advisor]");
  if (!b) return;
  const id = String(b.dataset.ownerAdvisor);
  const f = ALL.find(x => String(x.properties.id) === id);
  if (f) openAdvisorDetails(f);
});

function renderFirmOverview(crd, p){
  const total = p.raum || 0;
  const discShare = total && p.disc != null ? p.disc / total * 100 : null;
  const nondiscShare = total && p.nondisc != null ? p.nondisc / total * 100 : null;
  const website = profileWebsite(p.website);
  const sourceDate = META?.source_date ? fmtDate(META.source_date) : "the current SEC bulk feed";
  document.getElementById("firmOverviewName").textContent = p.name || `CRD ${crd}`;
  document.getElementById("firmOverviewMeta").innerHTML = [
    `CRD ${esc(crd)}`, esc([p.city, p.state].filter(Boolean).join(", ")),
    p.filed ? `filed ${esc(fmtDate(p.filed))}` : ""
  ].filter(Boolean).join(" · ") + infoBox(
    `Firm facts come from the SEC Form ADV bulk feed dated ${sourceDate}; map counts are ` +
    `mapped advisor placements and may include one advisor at multiple offices. ` +
    `Firm identity is preserved by CRD.`);

  const clientRows = (p.clients || []).map((row, i) => {
    const [count, fewer, aum] = row;
    if (count == null && !fewer && aum == null) return "";
    return `<tr><td>${esc(FIRM_PROFILES.client_labels[i])}</td><td>${fewer ? "&lt;5" : count == null ? "—" : count.toLocaleString()}</td><td>${aum == null ? "—" : fmtMoney(aum)}</td></tr>`;
  }).filter(Boolean);
  const assetRows = (p.assets || []).map((pct, i) => {
    if (pct == null) return "";
    const implied = p.non_pooled == null ? null : p.non_pooled * pct / 100;
    return `<tr><td>${esc(FIRM_PROFILES.asset_labels[i])}</td><td>${fmtPct(pct, pct % 1 ? 1 : 0)}</td><td>${implied == null ? "—" : fmtMoney(implied)}</td></tr>`;
  }).filter(Boolean);
  const productAngle = productNarrative(p.product);
  const destinations = firmDestinations(crd);
  const currentHasFirm = scope !== "US" && ALL.some(f => String(f.properties.fc) === String(crd));
  const advisorScope = currentHasFirm ? scope : (destinations.length === 1 ? destinations[0].scope : "");

  // Offices of this firm inside the current viewport, biggest first. The list is
  // capped, so without the sort the cap would hand back an arbitrary thirty
  // rather than the thirty that matter.
  const bounds = map.getBounds();
  const mine = f => String(f.properties.fc) === String(crd);
  const currentLocations = (scope === "US" ? [] : ADDR_BY_I.filter(loc =>
      loc.feats.some(mine) && bounds.contains([loc.lat, loc.lon])))
    .map(loc => ({ loc, n: new Set(loc.feats.filter(mine).map(f => f.properties.id)).size }))
    .sort((a, b) => b.n - a.n || (a.loc.addr || "").localeCompare(b.loc.addr || ""));
  const locationRows = currentLocations.slice(0, 30).map(({ loc, n }) =>
    `<button type="button" class="detail-row" data-a="${loc.i}"><span class="detail-row-main">` +
    `<b>${esc(loc.addr || loc.city || "Filed office")}</b><small>${esc([loc.city, loc.zip].filter(Boolean).join(" "))} · ` +
    `${n.toLocaleString()} advisor${n === 1 ? "" : "s"}</small></span><span class="detail-chevron">›</span></button>`).join("");

  // Named advisors of this firm on screen right now. A list beats a button:
  // "show them on the map" leaves you to hunt for the pins, whereas these rows
  // open the person directly.
  FIRM_ADVISOR_ROWS = [];
  if (scope !== "US"){
    const seen = new Map();
    for (const f of ALL){
      if (!mine(f)) continue;
      // THE ADVISOR FILTERS APPLY HERE TOO.
      //
      // This list is headed "Advisors in current map" and did not honour a
      // single one of them: with "ranked advisors only" switched on, the map
      // showed 6 people and this list showed all 240 at the firm, with no
      // indication the two disagreed. passesBase rather than passesFilters
      // because the firm is already fixed by mine() and a focused advisor
      // deliberately does not delete everybody else.
      if (!passesBase(f.properties)) continue;
      const [lon, lat] = f.geometry.coordinates;
      if (!bounds.contains([lat, lon]) || seen.has(f.properties.id)) continue;
      seen.set(f.properties.id, f);
    }
    // Ranked advisors float to the top. The list pages 40 at a time and a big
    // firm can run to hundreds of rows -- Merrill has 683 in Georgia with 10
    // ranked -- so under a plain alphabetical sort the badge a rep is looking
    // for sits 17 pages down and may as well not exist.
    FIRM_ADVISOR_ROWS = [...seen.values()].sort((a, b) =>
      ((barronsFor(b.properties.id).length || forbesFor(b.properties.id).length) ? 1 : 0) -
      ((barronsFor(a.properties.id).length || forbesFor(a.properties.id).length) ? 1 : 0) ||
      a.properties.n.localeCompare(b.properties.n));
  }
  FIRM_ADVISOR_SHOWN = FIRM_ADVISOR_PAGE;

  const coverageRows = destinations.map(row =>
    `<button type="button" data-profile-advisors-scope="${esc(row.scope)}" data-profile-crd="${esc(crd)}">` +
    `<b>${esc(row.label)}</b><span>${row.placements.toLocaleString()} placement${row.placements === 1 ? "" : "s"} · ${row.offices.toLocaleString()} office${row.offices === 1 ? "" : "s"}</span></button>`
  ).join("");

  const bodyEl = document.getElementById("firmOverviewBody");
  bodyEl.innerHTML = `
    <div class="profile-actions">
      ${website ? `<a href="${esc(website)}" target="_blank" rel="noopener">Firm website ↗</a>` : ""}
      <a href="${firmIapdUrl(crd)}" target="_blank" rel="noopener">Firm IAPD ↗</a>
    </div>
    ${scope !== "US" ? `<section class="profile-section">
      <h3>Locations in current map</h3>
      ${locationRows
        ? `<div class="detail-list">${locationRows}</div>
           ${currentLocations.length > 30 ? `<p class="profile-note">Showing the largest 30 of ${currentLocations.length.toLocaleString()} offices in view.</p>` : ""}`
        : `<div class="profile-empty">No offices for this firm in the current view.</div>`}
      <div class="profile-actions"><button type="button" data-profile-all-offices="${esc(crd)}">Show all offices nationally</button></div>
    </section>` : ""}
    ${scope !== "US" ? `<section class="profile-section">
      <h3>Advisors in current map</h3>
      ${(() => {
        // A firm's ranked headcount is a strong opener for a rep, and it is
        // free once the roster is built.
        const n = FIRM_ADVISOR_ROWS.filter(f => barronsFor(f.properties.id).length).length;
        const nf = FIRM_ADVISOR_ROWS.filter(f => forbesFor(f.properties.id).length).length;
        return (n ? `<p class="profile-note barrons-note"><span class="rbar">BARRON'S</span> ` +
          `${n.toLocaleString()} ranked advisor${n === 1 ? "" : "s"} here.</p>` : "") +
          (nf ? `<p class="profile-note barrons-note"><span class="rfor">FORBES</span> ` +
          `${nf.toLocaleString()} ranked advisor${nf === 1 ? "" : "s"} here.</p>` : "");
      })()}
      <div id="firmAdvisorList"></div>
    </section>` : ""}
    <div class="profile-badges">
      <span class="profile-badge">${esc((p.firm_type || "unclassified").replaceAll("_", " "))}</span>
      ${(p.aka || []).map(n => `<span class="profile-badge">formerly ${esc(n)}</span>`).join("")}
      <span class="profile-badge">${p.platform ? "Home-office / platform access" : "Territory sales access"}</span>
      <span class="profile-badge">${outsideManagerLabel(p)}</span>
      ${p.review ? `<span class="profile-badge">review: ${esc(p.review.replaceAll("_", " "))}</span>` : ""}
    </div>
    ${productAngle ? `<div class="profile-recommendation"><h3>Potential product angle</h3><p>${productAngle}</p></div>` : ""}
    <div class="profile-metrics">
      <div class="profile-metric"><span>Total regulatory AUM</span><b class="mono">${p.raum == null ? "—" : fmtMoney(p.raum)}</b></div>
      <div class="profile-metric"><span>SMA-relevant pool</span><b class="mono">${p.equity_implied == null ? "—" : fmtMoney(p.equity_implied)}</b></div>
      <div class="profile-metric"><span>Fund-relevant pool</span><b class="mono">${p.fund_implied == null ? "—" : fmtMoney(p.fund_implied)}</b></div>
      <div class="profile-metric"><span>Firm advisors</span><b class="mono">${(p.advisors || 0).toLocaleString()}</b></div>
      <div class="profile-metric"><span>Mapped placements</span><b class="mono">${(p.mapped_placements || 0).toLocaleString()}</b></div>
      <div class="profile-metric"><span>Mapped offices / states</span><b class="mono">${(p.mapped_offices || 0).toLocaleString()} / ${(p.mapped_states || 0).toLocaleString()}</b></div>
    </div>
    ${coverageRows ? `<section class="profile-section"><h3>Advisor coverage</h3>
      <p>Choose a sales territory to load advisor-level detail.</p>
      <div class="profile-territories">${coverageRows}</div>
      ${advisorScope ? `<div class="profile-actions"><button type="button" data-profile-advisors-scope="${esc(advisorScope)}" data-profile-crd="${esc(crd)}">Show all advisors in ${esc(scopeLabel(advisorScope))}</button></div>` : ""}
    </section>` : ""}
    ${renderOwners(p)}
    <section class="profile-section"><h3>Discretion${infoBox(
      "The filing does not cross-tab asset type by discretion, so the product pools shown elsewhere on this page are not multiplied by the discretionary share.")}</h3>
      <p><b>${p.disc == null ? "—" : fmtMoney(p.disc)} discretionary (${fmtPct(discShare)})</b> · ${p.nondisc == null ? "—" : fmtMoney(p.nondisc)} non-discretionary (${fmtPct(nondiscShare)}).</p>
      <p>${p.disc_accounts == null ? "—" : p.disc_accounts.toLocaleString()} discretionary accounts · ${p.nondisc_accounts == null ? "—" : p.nondisc_accounts.toLocaleString()} non-discretionary accounts · ${p.accounts == null ? "—" : p.accounts.toLocaleString()} total.</p>
    </section>
    <section class="profile-section"><h3>Client mix — ADV Item 5.D</h3>
      ${clientRows.length ? profileTable(["Client type", "Clients", "Regulatory AUM"], clientRows) : `<div class="profile-empty">No client-category detail was reported.</div>`}
    </section>
    <section class="profile-section"><h3>Asset mix — ADV Item 5.K</h3>
      ${assetRows.length ? profileTable(["Asset category", "%", "Implied AUM"], assetRows) : `<div class="profile-empty">No asset-category percentages were reported.</div>`}
      <p class="profile-note">Implied AUM = reported percentage × ${p.non_pooled == null ? "the applicable non-pooled denominator" : fmtMoney(p.non_pooled)}. The ADV percentages exclude client assets for investment companies, business development companies, and pooled investment vehicles; percentages are approximate and implied dollars are estimates, not reported holdings.</p>
    </section>`;
  renderFirmAdvisorList();
}

// features backing the "Advisors in current map" rows, in render order
let FIRM_ADVISOR_ROWS = [];
const FIRM_ADVISOR_PAGE = 40;
let FIRM_ADVISOR_SHOWN = FIRM_ADVISOR_PAGE;

// One-click queueing straight from a list row.
//
// Building a call list of thirty by opening thirty cards is the kind of
// friction that means the list never gets built. Only offered for advisors we
// can actually reach -- queueing someone with no phone and no email is queueing
// a dead end.
// A quick-add target is independent of the list being browsed or called.
// Keep explicit choices in this tab. Never call Dial.openList to change the target.
let quickTarget=null, quickBusy=false;
let recentLists=[];
function rememberList(id){
  recentLists=[id,...recentLists.filter(x=>x!==id)].slice(0,8);
}
function useCreatedList(saved){
  if (!saved || listWorkspace?.owner) return;
  quickTarget={id:saved.id,members:new Set(saved.items.map(item=>String(item.crd)))};
  syncQuickButtons();
}
function quickLists(){
  return (Dial.state.lists||[]).filter(l=>!standingKindOf(l.id)).sort((a,b)=>
    (recentLists.indexOf(a.id)+1||100)-(recentLists.indexOf(b.id)+1||100));
}
function quickList(){
  const id=quickTarget?.id || Dial.state.listId;
  return id && !standingKindOf(id) ? (Dial.state.lists||[]).find(l=>l.id===id) : null;
}
function quickContains(id){
  return quickTarget && quickTarget.id!==Dial.state.listId ? quickTarget.members.has(String(id)) : Dial.inQueue(String(id));
}
function quickButton(id){
  const list=quickList(), inList=list && quickContains(id);
  const label=list ? (inList?"Remove from ":"Add to ")+list.name : "Choose an active list";
  return `<button type="button" class="quick-add" data-quick-id="${esc(id)}" title="${esc(label)}" aria-label="${esc(label)}"
    ${quickBusy?"disabled":""} aria-pressed="${!!inList}">${inList?"✓":"+"}</button>`;
}
function quickBar(label="Active list"){
  const list=quickList();
  return `<div class="quick-bar" data-label="${esc(label)}"><label>${esc(label)}<select data-quick-list aria-label="Active list for quick adds" title="Choose where + adds contacts without changing the call queue">
    ${!list?'<option value="">Choose list…</option>':""}
    ${quickLists().map(l=>`<option value="${esc(l.id)}" ${l===list?"selected":""}>${esc(l.name)} · ${Number(l.count)||0}${Dial.capacity(l.count,true)}</option>`).join("")}
    </select></label>${quickLists().length>7?'<button type="button" class="mini" data-find-list>Find</button>':""}</div>`;
}
document.addEventListener("click",event=>{
  const trigger=event.target.closest("[data-find-list]");
  if(!trigger)return;
  const select=trigger.parentElement.querySelector("select");
  const dialog=document.createElement("dialog");
  dialog.className="target-picker";
  dialog.setAttribute("aria-label","Choose active list");
  dialog.innerHTML='<form method="dialog"><input autofocus type="search" placeholder="Find a list" aria-label="Find a list"><button value="">Close</button></form><div></div>';
  const input=dialog.querySelector("input"),results=dialog.lastElementChild;
  function filter(){
    const matches=quickLists().filter(l=>l.name.toLowerCase().includes(input.value.trim().toLowerCase()));
    results.innerHTML=matches.map(l=>`<button type="button" data-target-id="${esc(l.id)}">${esc(l.name)} <small>${Number(l.count)||0}${Dial.capacity(l.count,true)}</small></button>`).join("")||"<p>No matching lists.</p>";
  }
  input.oninput=filter;
  results.onclick=e=>{
    const id=e.target.closest("[data-target-id]")?.dataset.targetId;
    if(!id)return;
    dialog.close();select.value=id;select.dispatchEvent(new Event("change",{bubbles:true}));
  };
  dialog.onclose=()=>dialog.remove();
  document.body.append(dialog);filter();dialog.showModal();
});
function syncQuickButtons(){
  if (quickTarget && !quickLists().some(l=>l.id===quickTarget.id)) quickTarget=null;
  const list=quickList();
  refreshListUsageBadges();
  for (const button of document.querySelectorAll("[data-quick-id]")){
    const included=!!list && quickContains(button.dataset.quickId);
    const label=list ? (included?"Remove from ":"Add to ")+list.name : "Choose an active list";
    button.disabled=quickBusy;
    button.setAttribute("aria-pressed",String(included));
    button.title=label;
    button.setAttribute("aria-label",label);
    button.textContent=included?"✓":"+";
  }
  for (const bar of document.querySelectorAll(".quick-bar")){
    if(bar.contains(document.activeElement))continue;
    const markup=quickBar(bar.dataset.label);
    if(bar._lastMarkup===markup)continue;
    const fragment=document.createRange().createContextualFragment(markup);
    fragment.firstElementChild._lastMarkup=markup;
    bar.replaceWith(fragment);
  }
}
document.addEventListener("change",async event=>{
  const select=event.target.closest("[data-quick-list]");
  if (!select || !select.value || quickBusy) return;
  const id=select.value;
  quickBusy=true;
  select.disabled=true;
  syncQuickButtons();
  try {
    const saved=await Dial.readList(id);
    quickTarget={id,members:new Set(saved.items.map(item=>String(item.crd)))};
    rememberList(id);
  } catch (err){ showNotice(err.message||"Could not open list."); }
  finally {
    quickBusy=false;
    select.blur();
    select.disabled=false;
    syncQuickButtons();
  }
});
function reflectMembership(saved){
  if(!saved?.items)return;
  if(quickTarget?.id===saved.id)quickTarget.members=new Set(saved.items.map(row=>String(row.crd)));
  if(!listWorkspace){
    if(listDetail?.id===saved.id)updateListDetail(saved);
    else if(listsBack&&!listDetail)paintListDirectoryRows();
  }
}
function quickNotice(text,undo,success="Addition undone"){
  const previous=document.querySelector(".quick-notice");
  previous?.remove();
  const box=document.createElement("div");
  box.className="quick-notice";
  box.setAttribute("role","status");
  box.textContent=text;
  const timer=setTimeout(()=>box.remove(),7000);
  if (undo){
    const button=document.createElement("button");
    button.textContent="Undo";
    button.onclick=async()=>{
      button.disabled=true;
      clearTimeout(timer);
      try { await undo(); quickNotice(success); }
      catch(err){ quickNotice(err.message||"Could not undo. Check the list."); }
    };
    box.append(button);
  }
  document.body.append(box);
}
document.addEventListener("click",async event=>{
  const button=event.target.closest("[data-quick-id]");
  if (!button) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  const id=button.dataset.quickId, list=quickList();
  if (quickBusy) return;
  if (!list){
    const picker=button.closest(".firm-overview,.lists-workspace,#globalResults")?.querySelector("[data-quick-list]");
    if (picker?.options.length>1){ picker.focus(); picker.showPicker?.(); }
    else openMapListAction({name:"Contacts",items:[{crd:id}]});
    return;
  }
  const remove=quickContains(id);
  if(remove && list.id===Dial.state.listId && Dial.queueInProgress())
    return quickNotice("Pause and manage this call queue from Lists before removing a member.");
  if(remove && !confirm("Remove this advisor from “"+list.name+"”?"))return;
  quickBusy=true;
  syncQuickButtons();
  try {
    if(remove){
      const before=await Dial.readList(list.id);
      if(!before.items.some(row=>String(row.crd)===id))throw Error("Membership changed. Choose this list again to refresh.");
      const removedIndex=before.items.findIndex(row=>String(row.crd)===id);
      if(!before.etag || list.id===Dial.state.listId && Dial.queueInProgress())throw Error("The list changed. Reopen Lists before removing this contact.");
      const after=await Dial.updateSavedList(before,{items:before.items.filter((_,i)=>i!==removedIndex),
        cursor:Math.max(0,(before.cursor||0)-Number(removedIndex<before.cursor))});
      reflectMembership(after);
      quickNotice("Removed from "+list.name,async()=>{
        if(!after.etag||!after.items)throw Error("Reopen Lists to check this change.");
        if(list.id===Dial.state.listId && Dial.queueInProgress())throw Error("The call queue is in progress. Use Lists to add this contact.");
        reflectMembership(await Dial.updateSavedList(after,{items:before.items,cursor:before.cursor}));
        syncQuickButtons();
      },"Removal undone");
      return;
    }
    const {items:[item]}=await loadActionContacts([id]);
    if (!item?.identityApproved) throw Error("Confirm this contact’s identity before adding it.");
    const saved=await Dial.addToList(list.id,item);
    if (saved.cancelled || saved.continuation) {
      syncQuickButtons();
      return quickNotice(saved.message || "List full. No changes.");
    }
    reflectMembership(saved);
    if (quickTarget?.id===list.id) quickTarget.members.add(id);
    if (saved.added===true){
      quickNotice("Added to "+list.name,async()=>{
        reflectMembership(await Dial.removeFromList(list.id,id));
        if (quickTarget?.id===list.id) quickTarget.members.delete(id);
        syncQuickButtons();
      });
    } else quickNotice("Already in "+list.name);
  } catch (err){ quickNotice(err.message||"Could not save this contact."); }
  finally { quickBusy=false; syncQuickButtons(); }
},true);

function rowQueueButton(id){
  if (Dial.isDnc(id))
    return `<span class="row-queue dnc" title="Firm-wide do-not-call">&#9940;</span>`;
  const c = contactFor(id);
  if (!c || (!c.w && !c.e)) return `<span class="row-queue" aria-hidden="true"></span>`;
  const on = Dial.inQueue(id);
  return `<button type="button" class="row-queue${on ? " on" : ""}"
    data-row-queue="${esc(id)}"
    title="${on ? "Remove from the call list" : "Add to the call list"}"
    aria-label="${on ? "Remove from" : "Add to"} the call list"
    >${on ? "&#10003;" : "&#43;"}</button>`;
}

// Rendered separately from the rest of the drawer so "show more" can extend the
// list in place without rebuilding the panel and losing the reader's position.
// The list used to stop dead at 40 with a count and no way to reach the rest.
function renderFirmAdvisorList(){
  const slot = document.getElementById("firmAdvisorList");
  if (!slot) return;
  const total = FIRM_ADVISOR_ROWS.length;
  if (!total){
    slot.innerHTML = `<div class="profile-empty">No advisors for this firm in the current view.</div>`;
    return;
  }
  const shown = Math.min(FIRM_ADVISOR_SHOWN, total);
  const rows = FIRM_ADVISOR_ROWS.slice(0, shown).map((f, i) => {
    const q = f.properties;
    const owns = ownerRolesFor(q.id).find(r => String(r.firmCrd) === String(q.fc));
    const bits = [owns ? (owns.title || "Officer") : "",
                  q.x != null ? `${q.x.toFixed(0)} yrs` : "", q.c].filter(Boolean).join(" · ");
    return `<div class="detail-row-wrap">` +
      `<button type="button" class="detail-row" data-fai="${i}"><span class="detail-row-main">` +
      `<b>${esc(q.n)}${q.dr && q.dr.length ? " ⚠" : ""}${contactDots(q.id)}${advisorSignals(q.id)}${barronsTag(q.id)}${forbesTag(q.id)}` +
      `${owns ? `<span class="rown${owns.code === "NA" ? " rown-officer" : ""}">${roleTag(owns.code)}</span>` : ""}` +
      `${q.unc ? `<span class="runc">ADDRESS UNCERTAIN</span>`
                : (q.lt === 1 ? `<span class="rcity">CITY LEVEL</span>` : "")}</b>` +
      `<small>${esc(bits)}</small></span><span class="detail-chevron">›</span></button>` +
      personActionButton(q.id, q.n) + rowQueueButton(q.id) + `</div>`;
  }).join("");
  const remaining = total - shown;
  // Counts the whole filtered set, not the 40 on screen -- "add these" should
  // mean the list, not the page of it the rep happens to have scrolled to.
  slot.innerHTML = `<div class="profile-actions bulk-actions">`
      + `<button type="button" id="queueFirmList">&#43;&#9742; Add ${total.toLocaleString()}`
      + ` to call list</button></div>`
    + `<div class="detail-list">${rows}</div>` +
    (remaining
      ? `<div class="profile-actions"><button type="button" id="firmAdvisorMore">` +
        `Show ${Math.min(FIRM_ADVISOR_PAGE, remaining)} more of ${remaining.toLocaleString()}</button></div>`
      : (total > FIRM_ADVISOR_PAGE
          ? `<p class="profile-note">Showing all ${total.toLocaleString()} advisors in view.</p>` : ""));
}

document.addEventListener("click", e => {
  if (!e.target.closest("#firmAdvisorMore")) return;
  FIRM_ADVISOR_SHOWN += FIRM_ADVISOR_PAGE;
  renderFirmAdvisorList();
});
document.addEventListener("click", e => {
  const b = e.target.closest("[data-fai]");
  if (!b) return;
  const f = FIRM_ADVISOR_ROWS[+b.dataset.fai];
  if (f) openAdvisorDetails(f);
});

function setFirmHash(crd){
  const next = crd ? `#firm=${encodeURIComponent(crd)}` : `${location.pathname}${location.search}`;
  history.pushState({ firm: crd || null }, "", next);
}

function openFirmOverview(crd, updateHistory=true, detailPush=true){
  crd = String(crd);
  beginDetails({ type:"firm", crd }, detailPush);
  openFirmCrd = crd;
  document.getElementById("detailsKind").textContent = "Firm";
  document.getElementById("firmOverviewName").textContent = firmLabelForCrd(crd);
  document.getElementById("firmOverviewMeta").textContent = `CRD ${crd}`;
  document.getElementById("firmOverviewBody").innerHTML = `<div class="profile-empty">Loading firm details…</div>`;
  if (updateHistory) syncDetailHash({ type:"firm", crd });
  // The compact first paint carries no firm-office destinations. Explicitly
  // opening a firm is intent to fetch them; repaint the still-open profile when
  // they arrive so destination buttons do not remain temporarily absent.
  if (!NAT_DETAIL_READY){
    loadNationalDetail(null, false).then(() => {
      if (!NAT_DETAIL_READY || openFirmCrd !== crd) return;
      loadFirmProfiles().then(data => {
        if (openFirmCrd === crd && data.profiles[crd])
          renderFirmOverview(crd, data.profiles[crd]);
      }).catch(() => {});
    });
  }
  return loadFirmProfiles().then(data => {
    if (openFirmCrd !== crd) return;
    const p = data.profiles[crd];
    if (!p) throw new Error(`No mapped profile for CRD ${crd}`);
    renderFirmOverview(crd, p);
  }).catch(err => {
    if (openFirmCrd === crd) document.getElementById("firmOverviewBody").innerHTML = `<div class="profile-empty">Firm detail is unavailable. Use the IAPD link for CRD ${esc(crd)}.</div>`;
    console.error(err);
  });
}

function closeFirmOverview(updateHistory=true){
  closeDetails();
}

function openFirmFromHash(){
  const match = location.hash.match(/^#firm=([^&]+)/);
  if (match) openFirmOverview(decodeURIComponent(match[1]), false);
  else if (openFirmCrd) closeFirmOverview(false);
}

// Handed over from the field view's "Search in full map" when a phone search
// found nobody. The field index only covers advisors we hold contact detail
// for; this page covers every registered advisor, so a firm and a website are
// often still reachable. Retyping a name on a phone is exactly the friction
// that makes a rep give up, so the term travels in the URL.
function searchFromHash(){
  const match = location.hash.match(/^#q=([^&]+)/);
  if (!match) return;
  let term = "";
  try { term = decodeURIComponent(match[1]); } catch { return; }
  if (!term.trim()) return;
  searchBox.value = term;
  // Nothing focuses the box on this path, so warm the same two small files the
  // focus handler would have. focus() is deliberate: the results popover is
  // anchored to the box.
  Promise.all([loadSearchManifest().catch(() => {}), loadFirmAliases().catch(() => {})])
    .then(() => { searchBox.focus(); runSearch(); });
}

// Every stale-cache symptom in this app has traced to the browser holding an
// old app.js against fresh data or vice versa. The build stamps the data it
// generated; if that disagrees with what this script was shipped against, say
// so rather than letting the user debug ghost behaviour.
function checkDataVersion(){
  if (!META || !META.generated_utc) return;
  const built = String(META.generated_utc).slice(0, 10).replace(/-/g, "");
  const shipped = DATA_VERSION.replace(/[^0-9]/g, "").slice(0, 8);
  if (built && shipped && built > shipped)
    showNotice(`This page is running an older build (${DATA_VERSION}) than the data it just ` +
               `loaded (generated ${fmtDate(META.generated_utc)}). Reload with Ctrl+F5.`);
}

let mapDataSummary = "Loading source and coverage details…";
function updateMapDataSummary(html){
  mapDataSummary = html;
  const target = document.getElementById("dataMeta");
  if(target) target.innerHTML = html;
}

function renderMetadata(){
  if (!META) return;
  checkDataVersion();
  const placed = META.placed_rows || 0;
  const pct = key => placed ? ((META.precision?.[key] || 0) / placed * 100).toFixed(1) : "0.0";
  updateMapDataSummary(
    `<b>SEC feed ${fmtDate(META.source_date)}</b> · map built ${fmtDate(META.generated_utc)}<br>` +
    `${esc(META.refresh_cadence || "Refreshes with each SEC bulk-feed pipeline run")}<br>` +
    `${META.coverage_pct.toFixed(2)}% geocoded (${META.unplaced_rows.toLocaleString()} unplaced)` +
    `${META.pin_rows ? ` · ${META.pin_rows.toLocaleString()} pins after one-per-advisor placement` : ""}<br>` +
    `${pct("rooftop")}% rooftop · ${pct("approximate")}% approximate · ${pct("neighbour")}% nearest` +
    (META.precision?.source_published ? ` · ${pct("source_published")}% firm/ACT coordinates` : ""));
}

// enable or disable the controls the current scope can actually honour. Only the
// national aggregate lacks per-advisor detail; a territory carries full pins, so
// its advisor-level filters stay live.
function applyScopeUI(){
  const national = scope === "US";
  document.getElementById("scopeNote").hidden = !national;
  // Greyed, not hidden. Hiding made the panel jump on every scope change and
  // left people hunting for controls that had silently disappeared; the reason
  // they cannot work nationally is stated instead of implied.
  document.querySelectorAll("[data-needs-state]").forEach(el => {
    el.classList.toggle("filters-disabled", national);
    el.querySelectorAll("input,button,select").forEach(c => { c.disabled = national; });
  });
  if (national) {
    quickAct=quickDirect=quickEmail=quickPhone=false;
    colorMode="standard";
    document.getElementById("mapColor").value=colorMode;
    paintColorLegend();
    resetMapOutreach();
    document.getElementById("geoScope").disabled=true;
  } else if(document.getElementById("geoScope")) document.getElementById("geoScope").disabled=Outreach.personal(document.getElementById("geoKind").value);
  for(const row of document.querySelectorAll("#geoControls [data-interaction]")){
    row.querySelector("select").disabled=national;
    for (const button of row.querySelectorAll("button")) button.disabled=true;
  }
  const advNote = document.getElementById("advisorFilterNote");
  if (advNote) advNote.hidden = !national;
  document.querySelectorAll("[data-national-only]").forEach(el => { el.hidden = !national; });
  // The generic scope toggle above must not re-enable a filter whose deferred
  // dataset is still loading or failed.
  syncOwnerUI();
  syncRankedUI();
  syncContactSwitches();
  syncActivityFilterUI();
  syncRoleFilterUI();
  syncTargetingUI();
  document.title = `Advisor Map — ${scopeLabel(scope)}`;
}

function renderAll(fit, transition=null){
  renderListActContacts();
  if (scope === "US") renderNational(fit ? "national" : false);
  else renderMarkers(fit, transition);
  refreshPanel();
}

// one redraw entry point so every control works in either scope
function redraw(fit){
  renderListActContacts();
  clearUnreachableActivitySelections();
  if (scope === "US") renderNational(fit); else renderMarkers(fit);
  refreshPanel();
  updateViewDirectory();
  refreshLocationRoster();
}

/* Turning a filter ON used to fly the map to the full extent of everything it
 * matched, across the whole territory. That reads as helpful and is not: a rep
 * working one suburb ticks "Ranked advisors" and is thrown out to a view of six
 * states, with no route back to where they were. A filter answers "which of
 * these people", not "take me somewhere else".
 *
 * So the viewport is left exactly as it was. The one case still worth saying
 * out loud is a filter that empties the CURRENT view while matching elsewhere
 * -- otherwise the rep faces a blank map with no way to tell a working filter
 * from a broken one. That is a sentence, not a camera move.
 */
function reportFilterReach(emptyMsg, label){
  const matches = ALL.filter(f => passesFilters(f.properties));
  const actMatches = matchingActContacts().filter(contact => contact.coordinates);
  const count = matches.length + actMatches.length;
  if (!count){ showNotice(emptyMsg); return; }
  const bounds = map.getBounds();
  const here = matches.some(f =>
    bounds.contains([f.geometry.coordinates[1], f.geometry.coordinates[0]]))
    || actMatches.some(contact => bounds.contains(contact.coordinates));
  if (!here)
    showNotice(`No ${label} in this view — ${count.toLocaleString()} `
      + `elsewhere in ${scopeLabel(scope)}. Zoom out to see them.`);
}

// moving scope invalidates every selection made under the old one
function resetForScopeChange(){
  selectedFirms = []; firmColor = {};
  focusedAdvisorId = null; focusedAdvisorLabel = "";
  document.getElementById("clearFirms").hidden = true;
  clearSearch();                       // clears the visible box, not just its state
  highlightLocation(null);
  clearSpokes();
  clearLasso(false);
  // Deliberately NOT reset, so they carry from one state or territory to the
  // next: targeting (5.G(7) + AUM), role at firm, rankings, activity age and
  // recent firm joins. These are standing strategies, and having
  // to re-apply them at each switch is pure friction. Density is uniform enough
  // that neither empties a territory: 121-293 ranked advisors and 1,264-4,146
  // owners in each of the seven. These two move together on purpose -- filters
  // that look identical in the panel must not behave differently on a switch.
}

// single scope entry point: US, a state, or "T:<territory>". panTo optionally
// recentres after the data is in (used by location search).
let scopeRequest = 0;
let scopeController = null;
/* Open an advisor who is NOT in the scope currently on screen.
 *
 * The map holds one scope at a time, so "Show on map" used to look the advisor
 * up in what happened to be loaded and, failing, tell the rep to go and switch
 * territory themselves. That is the app describing its own implementation:
 * every fact needed to make the switch -- the advisor's state, and which
 * territory owns it -- is already here, and a rep working a national call list
 * hits it constantly because a list is not confined to one territory.
 *
 * Prefers the TERRITORY over the bare state, because that is the scope a rep
 * actually works in and switching to it keeps their neighbours on screen.
 */
function scopeForState(state){
  const st = String(state || "").toUpperCase();
  if (!st) return "";
  for (const [name, states] of Object.entries(TERRITORIES))
    if (states.includes(st)) return terrKey(name);
  // A state in no territory is still a scope of its own.
  return st;
}

/* Put the advisor on screen, not merely in scope.
 *
 * "Show on map" used to open the card and stop, leaving the map wherever it
 * happened to be -- the right territory, but not the right place, so the rep
 * had a contact card and a view of the whole Southeast. Searching the same
 * advisor from the box did pan, because openNationalAdvisor() takes these three
 * steps and openAdvisorAnywhere() took none of them. Same intent, two
 * behaviours, and the difference was invisible from the code unless you read
 * both.
 *
 * A filter can also be hiding the person we just navigated to, in which case
 * flying there would land on empty water. relaxFiltersForAdvisor() is what the
 * search path uses to clear only the filters actually in the way, and it names
 * them so the rep knows the view changed under them.
 */
function revealAdvisor(feature, label){
  const cleared = relaxFiltersForAdvisor([feature], label || "", false);
  focusedAdvisorId = String(feature.properties.id);
  focusedAdvisorLabel = label || "";
  redraw();
  flyToAdvisorGroup({ feats: [feature] });
  openAdvisorDetails(feature, false);
  return cleared;
}

window.openReminderContact = async x => {
  if (!await openAdvisorAnywhere(x.crd,contactFor(x.crd)?.cs)) throw Error();
};
async function openAdvisorAnywhere(crd, state){
  if (ActAddresses.isContactKey(crd)) {
    await ActAddresses.openByKey(crd);
    return true;
  }
  const here = ALL.find(x => String(x.properties.id) === String(crd));
  if (here) {
    // Already in scope, so no territory change -- but still move to them. A
    // rep who asked to see someone on the map means on the screen.
    const cleared = revealAdvisor(here, here.properties.n);
    // Say so if a filter had to come off. Moving the map is what was asked
    // for; quietly widening what the map shows is not, and a rep who set a
    // filter deliberately should not have to notice it went missing.
    if (cleared.length)
      showNotice(`To show ${here.properties.n}, cleared ${joinLabels(cleared)}.`);
    return true;
  }

  const want = scopeForState(state);
  if (!want || want === scope) {
    showNotice(state
      ? `That advisor is not on the map for ${esc(String(state).toUpperCase())}.`
      : "That advisor has no location on file, so there is nothing to show on the map.");
    return false;
  }
  showNotice(`Switching to ${want.startsWith("T:") ? want.slice(2) : want} to show them…`);
  try {
    await switchScope(want, true);
    const found = ALL.find(x => String(x.properties.id) === String(crd));
    if (found) {
      const label = found.properties.n;
      const cleared = revealAdvisor(found, label);
      const where = want.startsWith("T:") ? `${want.slice(2)} sales territory` : scopeLabel(want);
      showNotice(cleared.length
        ? `Switched to ${where} and cleared ${joinLabels(cleared)} to show ${label}.`
        : `Switched to ${where} to show ${label}.`);
      return true;
    }
    // Switched, and they are still not there. Say which of the two it is
    // rather than repeating "not in scope" at somebody who just watched the
    // scope change.
    showNotice("Switched to their territory, but this advisor has no mapped office there.");
  } catch (e) {
    showNotice(e.message || "That territory could not be loaded.");
  }
  return false;
}

/* panTo carries two meanings. As a FLAG it says "the caller will position the
 * map itself, so do not fit bounds"; as a VALUE it is the [lat, lon] to move
 * to. This is the value half, and it must be an actual finite pair -- handing
 * the flag `true` to map.setView() asked Leaflet to coerce a boolean into a
 * LatLng, got null, and threw "Cannot read properties of null (reading 'lat')".
 */
function panToPoint(panTo){
  return (Array.isArray(panTo) && panTo.length === 2
          && Number.isFinite(+panTo[0]) && Number.isFinite(+panTo[1]))
    ? [+panTo[0], +panTo[1]] : null;
}

async function switchScope(next, panTo){
  if (next === scope && !pendingScope){
    /* ALREADY IN THIS SCOPE -- but still go to the place.
     *
     * This returned "applied" without moving the map, and pickLoc() panned
     * entirely through this function. So searching a city or ZIP INSIDE the
     * territory already on screen did nothing: the suggestion was right, the
     * scope was right, and the map sat still. Searching Memphis from the
     * national view worked (US -> Southeast), then Atlanta did not -- both are
     * Southeast, so the second search was a no-op. A rep searching within
     * their own territory, which is most searching, got silence.
     */
    const here = panToPoint(panTo);
    if (here) map.setView(here, 11, { animate:false });
    return { status:"applied", scope:next, request:scopeRequest };
  }
  const request = ++scopeRequest;
  if (scopeController) scopeController.abort();
  cancelScheduledBackground();
  const controller = new AbortController();
  scopeController = controller;
  const transition = { scope:next, request, startedAt:performance.now() };
  PERF.signal("scope:transition-start", { scope:next, request });
  paintScopePending(next, request);
  markerBatchToken++;
  map.stop();
  if (typeof cluster._animationEnd === "function") cluster._animationEnd();

  const settleNationalAfterPaint = () => afterNextPaint(() => {
    if (!pendingScope || pendingScope.request !== request || request !== scopeRequest) return;
    const elapsedMs = performance.now() - transition.startedAt;
    PERF.add("scope:US:to national layer painted", elapsedMs);
    PERF.signal("scope:transition-settled", {
      scope:next, request, elapsedMs, kind:"national",
    });
    clearScopePending(request);
  });

  try {
    let result = { features:[], missing:[] };
    if (next !== "US"){
      result = await (next.startsWith("T:")
        ? loadTerritory(next.slice(2), controller.signal)
        : loadState(next, controller.signal));
    }
    if (request !== scopeRequest)
      return { status:"superseded", scope:next, request };

    // Destructive UI changes happen only after data has arrived. A failed
    // request therefore leaves the current map, filters, lasso, and selector.
    resetForScopeChange();
    if (OUTSIDE_CONTINENTAL.has(next) && continentalOnly){
      setContinentalOnly(false, false);
      showNotice(`Continental U.S. only was turned off to show ${scopeLabel(next)}.`);
    }
    ALL = next === "US" ? [] : result.features;
    if (next !== "US") buildAddrIndex();
    if (scope!==next) setDirectoryIds(null);
    scope = next;
    scopeSel.value = next;
    const failures = failedSupportLabels();
    const notes = [];
    if (result.missing.length)
      notes.push(`Missing jurisdiction data: ${result.missing.join(", ")}.`);
    if (failures.length)
      notes.push(`Unavailable enrichment: ${failures.join(", ")}.`);
    scopeNotice = notes.join(" ");
    applyScopeUI();
    renderAll(!panTo, next === "US" ? null : transition);
    /* panTo carries TWO meanings, and conflating them broke "Show on map".
     *
     * As a flag it says "the caller will position the map itself, so do not
     * fit bounds" -- that is the `!panTo` above. As a value it is the [lat,
     * lon] to move to. Location search passes a real pair; openAdvisorAnywhere
     * passes literal `true`, because all it wants is the flag: it opens the
     * advisor immediately afterwards, and opening pans.
     *
     * map.setView(true, 11) then asked Leaflet to coerce a boolean into a
     * LatLng, got null, and threw "Cannot read properties of null (reading
     * 'lat')" -- from inside switchScope, so it surfaced as "Could not load
     * Southeast" with an empty map and zeros across the header. The territory
     * had in fact loaded; only the final pan failed, and it took the whole
     * scope switch down with it.
     *
     * So move only for an actual coordinate pair. The flag meaning still works
     * for both callers.
     */
    const target = panToPoint(panTo);
    if (target) map.setView(target, 11, { animate:false });
    // A DROPPED STATE MUST BE SAID OUT LOUD, not left in a tooltip.
    //
    // Tolerating a corrupt state file (rather than failing the whole territory)
    // trades a broken map for a quietly incomplete one, and quietly incomplete
    // is the more dangerous of the two: the rep sees a smaller advisor count,
    // every filter agrees with it, and nothing suggests Vermont is absent.
    // scopeNotice alone was not enough -- it surfaces only inside the counter's
    // info tooltip, which nobody opens.
    if (result.missing.length)
      showNotice(`${result.missing.join(", ")} could not be loaded, so those advisors `
        + `are missing from this view and from its counts. Reload to try again.`);
    if (failures.length)
      showNotice(`Some enrichment is unavailable: ${failures.join(", ")}. Affected filters remain disabled.`);
    if (next === "US") settleNationalAfterPaint();
    return { status:"applied", scope:next, request, missing:result.missing };
  } catch (err) {
    if (err && err.name === "AbortError")
      return { status:"superseded", scope:next, request };
    if (request === scopeRequest){
      scopeSel.value = scope;
      clearScopePending(request);
      // Name the reason. "Could not load Northeast. The current map was kept."
      // was true and useless: it cost a round trip through a rep, a screenshot
      // and a guess to learn that one state's file had arrived truncated. The
      // message a rep can read out loud is the one worth printing.
      const why = (err && err.message) ? ` (${err.message})` : "";
      showNotice(`Could not load ${scopeLabel(next)}${why}. The current map was kept. `
        + `If this repeats, it is usually a dropped download -- try again on a stronger connection.`);
      console.error(err);
    }
    return { status:"failed", scope:next, request, error:err };
  } finally {
    if (scopeController === controller) scopeController = null;
  }
}

scopeSel.addEventListener("change", () => switchScope(scopeSel.value));

// ---- location search: type-ahead to a state by city, ZIP, or state name ----
// Suggestions are drawn entirely from our own geocoded data (geo_index.json), so
// there is no external geocoder and no API key in the page. Street addresses are
// out of scope for that reason; city / ZIP / state cover what a rep types.
const searchBox = document.getElementById("globalSearch");
const locOut = document.getElementById("locResults");
let directoryHits = [], directoryRequest;
function resetDirectorySearch(){
  directoryRequest?.abort();
  directoryHits = [];
}
async function findDirectoryContacts(query){
  resetDirectorySearch();
  if (query.length < 2 || !/[^\d\s]/.test(query)) return;
  const request = directoryRequest = new AbortController();
  try {
    const rows = await ActAddresses.searchContacts(query, request.signal);
    if (request.signal.aborted || advQuery !== query || !rows.length) return;
    directoryHits = rows.slice(0,8);
    renderNationalSearch();
    updateGlobalResults();
  } catch (error) {
    if (!request.signal.aborted) console.warn("ACT! search unavailable");
  }
}
const globalOut = document.getElementById("globalResults");
let locSug = [];

function titleCase(s){ return s.toLowerCase().replace(/\b\w/g, c => c.toUpperCase()); }
function locationScope(state){
  const territory = STATE_TO_TERRITORY[state];
  return territory ? terrKey(territory) : state;
}
function locationSub(state, detail=""){
  const territory = STATE_TO_TERRITORY[state];
  return [detail, territory ? `${territory} territory` : ""].filter(Boolean).join(" · ");
}

// Up to ten matches. A city in several states yields one row per state, ranked
// by advisor count, so "Memphis" offers TN and TX rather than guessing.
function locSuggest(q){
  const up = q.toUpperCase();
  const out = [];
  for (const [ab, nm] of Object.entries(STATE_NAMES)){
    if (ab === up || nm.toUpperCase().startsWith(up))
      out.push({ label: nm, tag: ab, sub:locationSub(ab), scopeVal:locationScope(ab) });
  }
  if (GEO && /^\d+$/.test(q)){
    for (const z in GEO.zips){
      if (!z.startsWith(q)) continue;
      const v = GEO.zips[z];
      out.push({ label: `ZIP ${z}`, tag: v[0], sub:locationSub(v[0], `${v[3].toLocaleString()} advisors`),
                 scopeVal:locationScope(v[0]), pan: [v[1], v[2]] });
      if (out.length > 20) break;
    }
  } else if (GEO && up.length >= 2){
    const ch = [];
    for (const c in GEO.cities){
      if (!c.startsWith(up)) continue;
      for (const h of GEO.cities[c]) ch.push({ name: c, st: h[0], lat: h[1], lon: h[2], n: h[3] });
    }
    ch.sort((a, b) => b.n - a.n);
    for (const h of ch.slice(0, 10))
      out.push({ label: titleCase(h.name), tag: h.st, sub:locationSub(h.st, `${h.n.toLocaleString()} advisors`),
                 scopeVal:locationScope(h.st), pan: [h.lat, h.lon] });
  }
  return out.slice(0, 10);
}

function renderLocSuggest(){
  const q = searchBox.value.trim();
  if (!q){ locOut.hidden = true; locOut.innerHTML = ""; locSug = []; return; }
  locSug = locSuggest(q);
  const geoWaiting = !GEO && SUPPORT.geo !== "failed";
  const geoStatus = !GEO && (/^\d{1,5}$/.test(q) || /^[a-z .'-]{2,}$/i.test(q))
    ? `<p class="hint">${geoWaiting
        ? "City and ZIP search is still loading; state search already works."
        : "City and ZIP search is unavailable; state search still works."}</p>`
    : "";
  locOut.hidden = false;
  if (!locSug.length && !geoStatus){
    locOut.innerHTML = ""; locOut.hidden = true;
    return;
  }
  const results = locSug.length ? `<p class="result-label">Locations</p>` + locSug.map((s, i) =>
    `<button class="lres" data-i="${i}">${s.label}<b class="lst">${s.tag}</b>` +
    `${s.sub ? `<span class="sub">${s.sub}</span>` : ""}</button>`).join("") : "";
  locOut.innerHTML = results + geoStatus;
  locOut.querySelectorAll(".lres").forEach(b =>
    b.addEventListener("click", () => pickLoc(locSug[+b.dataset.i])));
}

async function pickLoc(s){
  if (!s) return;
  const outcome = await switchScope(s.scopeVal, s.pan);
  if (!outcome || outcome.status !== "applied" || scope !== s.scopeVal) return;
  clearSearch();
  searchBox.blur();
  focusedAdvisorId = null; focusedAdvisorLabel = "";
  if (OUTSIDE_CONTINENTAL.has(s.tag) && continentalOnly){
    setContinentalOnly(false, false);
    redraw(false);
    showNotice(`Continental U.S. only was turned off to show ${s.label}, ${s.tag}.`);
  }
}


// ---- freehand geographic selection ----
const lassoControl = L.control({ position:"topleft" });
lassoControl.onAdd = () => {
  const div = L.DomUtil.create("div", "leaflet-bar lasso-control");
  div.innerHTML = `<button id="lassoBtn" type="button" title="Draw a geographic selection">Lasso</button>` +
    `<button id="clearLasso" type="button" title="Clear geographic selection" hidden>Clear</button>`;
  L.DomEvent.disableClickPropagation(div);
  L.DomEvent.disableScrollPropagation(div);
  return div;
};
lassoControl.addTo(map);
let lassoPolygon = null;
let lassoLayer = null;
let lassoPreview = null;
let lassoArmed = false;
let lassoDrawing = false;
let lassoPoints = [];
const lassoBtn = document.getElementById("lassoBtn");
const clearLassoBtn = document.getElementById("clearLasso");

function setLassoArmed(on){
  lassoArmed = on;
  lassoDrawing = false;
  lassoBtn.classList.toggle("on", on);
  lassoBtn.textContent = on ? "Drag to draw" : "Lasso";
  document.getElementById("map").classList.toggle("lasso-ready", on);
  // Pinch-zoom has to go too, not just dragging. A finger tracing a lasso is
  // one touch, but the second finger of an accidental pinch would zoom the map
  // out from under a half-drawn polygon and leave the points describing an area
  // nobody selected.
  if (on) { map.dragging.disable(); map.touchZoom.disable(); }
  else { map.dragging.enable(); map.touchZoom.enable(); }
}

function clearLasso(doRedraw=true){
  setLassoArmed(false);
  lassoPolygon = null; lassoPoints = [];
  if (lassoLayer){ map.removeLayer(lassoLayer); lassoLayer = null; }
  if (lassoPreview){ map.removeLayer(lassoPreview); lassoPreview = null; }
  clearLassoBtn.hidden = true;
  if (doRedraw) redraw();
}

function pointInLasso(lat, lon){
  if (!lassoPolygon) return true;
  let inside = false;
  for (let i = 0, j = lassoPolygon.length - 1; i < lassoPolygon.length; j = i++){
    const yi = lassoPolygon[i][0], xi = lassoPolygon[i][1];
    const yj = lassoPolygon[j][0], xj = lassoPolygon[j][1];
    const crosses = ((yi > lat) !== (yj > lat)) &&
      (lon < (xj - xi) * (lat - yi) / ((yj - yi) || Number.EPSILON) + xi);
    if (crosses) inside = !inside;
  }
  return inside;
}

lassoBtn.addEventListener("click", () => {
  if (lassoArmed) clearLasso(false);
  else {
    if (lassoLayer){ map.removeLayer(lassoLayer); lassoLayer = null; lassoPolygon = null; }
    setLassoArmed(true);
  }
});
clearLassoBtn.addEventListener("click", () => clearLasso());

map.on("mousedown", e => {
  if (!lassoArmed) return;
  lassoDrawing = true; lassoPoints = [e.latlng];
  if (lassoPreview) map.removeLayer(lassoPreview);
  lassoPreview = L.polyline(lassoPoints, { color:mapAccent(), weight:2, dashArray:"5 4" }).addTo(map);
});
map.on("mousemove", e => {
  if (!lassoDrawing) return;
  const last = lassoPoints[lassoPoints.length - 1];
  if (map.latLngToContainerPoint(last).distanceTo(map.latLngToContainerPoint(e.latlng)) < 5) return;
  lassoPoints.push(e.latlng); lassoPreview.setLatLngs(lassoPoints);
});
function finishLasso(){
  if (!lassoDrawing) return;
  lassoDrawing = false;
  if (lassoPreview){ map.removeLayer(lassoPreview); lassoPreview = null; }
  if (lassoPoints.length < 3){ clearLasso(false); return; }
  lassoPolygon = lassoPoints.map(p => [p.lat, p.lng]);
  lassoLayer = L.polygon(lassoPoints, {
    color:mapAccent(), weight:2, fillColor:mapAccent(), fillOpacity:.08,
  }).addTo(map);
  setLassoArmed(false); clearLassoBtn.hidden = false;
  map.fitBounds(lassoLayer.getBounds(), { padding:[28,28], maxZoom:12, animate:false });
  redraw();
}
map.on("mouseup", finishLasso);
window.addEventListener("mouseup", finishLasso);

/* THE SAME LASSO, WITH A FINGER.
 *
 * Leaflet's `mousedown`/`mousemove`/`mouseup` map events come from DOM mouse
 * events, and a touchscreen does not produce those during a drag -- mobile
 * browsers synthesise a mousedown/mouseup pair only AFTER a tap ends, and
 * never a mousemove in between. So on a phone the lasso armed, said "Drag to
 * draw", and then recorded nothing at all: three handlers that could not fire.
 * Nothing errored, which is why it read as the feature simply not working.
 *
 * These are native touch listeners on the map container, translating each
 * touch point to a LatLng the same way Leaflet does, so both input methods
 * feed one set of lasso points and one finishLasso.
 *
 * `passive:false` IS LOAD-BEARING. Without it the browser refuses the
 * preventDefault below and scrolls the page while the finger draws.
 * preventDefault is applied only when the lasso is armed, so ordinary panning
 * and pinching are untouched.
 */
const mapEl = map.getContainer();
const touchLatLng = (t) => map.containerPointToLatLng(
  L.DomEvent.getMousePosition(t, mapEl));

mapEl.addEventListener("touchstart", (e) => {
  if (!lassoArmed || e.touches.length !== 1) return;
  e.preventDefault();
  lassoDrawing = true;
  lassoPoints = [touchLatLng(e.touches[0])];
  if (lassoPreview) map.removeLayer(lassoPreview);
  lassoPreview = L.polyline(lassoPoints, { color:mapAccent(), weight:2, dashArray:"5 4" }).addTo(map);
}, { passive:false });

mapEl.addEventListener("touchmove", (e) => {
  if (!lassoDrawing || e.touches.length !== 1) return;
  e.preventDefault();
  const ll = touchLatLng(e.touches[0]);
  const last = lassoPoints[lassoPoints.length - 1];
  // Same 5px floor as the mouse path. A fingertip is a wide, jittery cursor and
  // every stationary frame would otherwise add a duplicate vertex.
  if (map.latLngToContainerPoint(last).distanceTo(map.latLngToContainerPoint(ll)) < 5) return;
  lassoPoints.push(ll);
  lassoPreview.setLatLngs(lassoPoints);
}, { passive:false });

// touchcancel as well as touchend: an incoming call or a system gesture ends
// the touch without a touchend, and without this the map would be left
// undraggable with a half-drawn polygon and no way to finish it.
mapEl.addEventListener("touchend", finishLasso);
mapEl.addEventListener("touchcancel", finishLasso);
document.addEventListener("keydown", e => { if (e.key === "Escape" && lassoArmed) clearLasso(false); });

// ---- address index ----
// every pin at one filed address, so a popup can open the whole building's roster
// regardless of what the current filters happen to be showing
const ADDR = new Map();      // "street|city|zip" -> record
const ADDR_BY_I = [];        // same records, indexed for data- attributes
function addrKey(p){ return [p.officeKey || p._state,p.a,p.c,p.z].join("|"); }

// Keep exact filed lines for the address view and the original coordinates for filters.
const BLDG = new Map();
const BLDG_BY_I = [];
function bldgKey(f){
  const p=f.properties;
  return p.officeKey || [p._state,p.c,p.z,p.a,...f.geometry.coordinates].join("|");
}

function buildAddrIndex(){
  // must reset: switching state reloads ALL, and a stale index would both mix
  // the previous state's addresses into rosters and invalidate the data-a
  // indices that popup buttons carry
  ADDR.clear();
  ADDR_BY_I.length = 0;
  BLDG.clear();
  BLDG_BY_I.length = 0;
  const cache=new Map();
  const offices=OfficeIndex.resolve(ALL.map(({properties:p,geometry:g})=>{
    const k=[p._state,p.c,p.a].join("|");
    if (!cache.has(k)) cache.set(k,OfficeIndex.key(p.a,p.c,p._state));
    return {streetKey:cache.get(k),lon:p._lon??g.coordinates[0],lat:p._lat??g.coordinates[1]};
  }));
  ALL.forEach((f,index) => {
    const item=offices[index];
    f.geometry.coordinates=item.point;
    f.properties.officeKey=item.key || ["exact",f.properties._state,f.properties.c,f.properties.z,f.properties.a,...item.point].join("|");
    const p = f.properties, [lon, lat] = f.geometry.coordinates;
    const k = addrKey(p);
    let a = ADDR.get(k);
    if (!a){
      a = { key:bldgKey(f), i: ADDR_BY_I.length, addr: p.a, city: p.c, zip: p.z, lat, lon, feats: [], ids: new Set() };
      ADDR.set(k, a); ADDR_BY_I.push(a);
    }
    a.feats.push(f);
    a.ids.add(p.id);

    const bk = bldgKey(f);
    let b = BLDG.get(bk);
    if (!b){
      b = { key:bk, i: BLDG_BY_I.length, city: p.c, zip: p.z, lat, lon,
            feats: [], ids: new Set(), lines: new Map(), bldg: true };
      BLDG.set(bk, b); BLDG_BY_I.push(b);
    }
    b.feats.push(f);
    b.ids.add(p.id);
    b.lines.set(p.a, (b.lines.get(p.a) || 0) + 1);
  });
  // label each building with its most-filed address line
  BLDG_BY_I.forEach(b => {
    b.addr = [...b.lines.entries()].sort((x, y) => y[1] - x[1])[0][0];
  });
}
function esc(s){
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// ---- predicates ----
const FILTER_DAY_MS = 24 * 60 * 60 * 1000;
function activityAgeBand(timestamp){
  const days = Math.max(0, Math.floor((Date.now() - timestamp) / FILTER_DAY_MS));
  if (days <= 30) return "d30";
  if (days <= 90) return "d90";
  if (days <= 180) return "d180";
  return "older";
}
/* Count distinct advisors, not pins, for every choice in one activity
 * control while honouring every OTHER active filter. The same advisor can
 * have several offices, so counting features here would be plausible but
 * wrong. `rows` is national; `features` is the current state/territory. */
function summarizeActivityOptions(features, rows, passesOther){
  const sets = {
    any:new Set(), d30:new Set(), d90:new Set(), d180:new Set(),
    older:new Set(), none:new Set(),
  };
  const inScope = new Set();
  const eligibleObserved = new Set();
  for (const feature of features) {
    const p = feature.properties;
    const id = String(p.id);
    if (!id) continue;
    if (rows.has(id)) inScope.add(id);
    if (!passesOther(p)) continue;
    sets.any.add(id);
    const timestamp = rows.get(id);
    if (timestamp == null) sets.none.add(id);
    else {
      sets[activityAgeBand(timestamp)].add(id);
      eligibleObserved.add(id);
    }
  }
  const counts = Object.fromEntries(
    Object.entries(sets).map(([key, ids]) => [key, ids.size]));
  return {
    counts,
    observedTotal:rows.size,
    observedInScope:inScope.size,
    excludedByOtherFilters:[...inScope].filter(id => !eligibleObserved.has(id)).length,
    outsideScopeOrUnmapped:Math.max(0, rows.size - inScope.size),
  };
}

function passesActivityAge(p, selected, rows, state){
  if (!selected) return true;
  // Controls stay disabled until their own source is ready. Passing rather
  // than hiding everyone is the fail-safe if stale UI state somehow survives.
  if (state !== "ready") return true;
  const timestamp = rows.get(String(p.id));
  if (selected === "none") return timestamp == null;
  return timestamp != null && activityAgeBand(timestamp) === selected;
}
function passesLastEmailed(p){
  return passesActivityAge(p, lastEmailed, activitySource('email').rows, activityState('email'));
}
function passesLastCalled(p){
  return passesActivityAge(p, lastCalled, activitySource('call').rows, activityState('call'));
}
function joinedAgeBand(day){
  if (!Number.isFinite(day)) return "";
  const age = Math.max(0, Math.floor(Date.now() / FILTER_DAY_MS) - day);
  if (age <= 90) return "d90";
  if (age <= 180) return "d180";
  if (age <= 360) return "d360";
  return "";
}
function passesJoinedFirm(p){
  return !joinedFirm || joinedAgeBand(p.jd) === joinedFirm;
}
// Labels are shared sales knowledge. Multiple selected labels are a union: a person
// carrying any chosen label remains visible.
function passesRole(p){
  if (!roleSel.size) return true;
  if (!Dial.state.flagsReady) return false;
  return (roleSel.has("key") && Dial.isKeyContact(p.id))
    || (roleSel.has("dd") && Dial.isDueDiligence(p.id))
    || (roleSel.has("scheduler") && Dial.isScheduler(p.id));
}
// Owner or officer of the firm they are filed at. Schedule A was collected only
// for firms reporting 5.G(7), so this narrows rather than answers: an owner at a
// firm outside that scope is a miss we cannot detect. Those firms do not hire
// outside managers, which is why they were out of scope, so the blind spot sits
// where it matters least -- but it is a blind spot, hence the note in the UI.
function passesOwner(p){
  if (!ownerOnly) return true;
  if (SUPPORT.owner !== "ready") return true;
  return ownerRolesFor(p.id).some(r => String(r.firmCrd) === String(p.fc));
}
// Barron's and Forbes together, deliberately. From a filtering point of view
// the useful fact is that somebody is a sizable, recognised advisor -- not
// which magazine said so. Keeping two toggles would make a rep run the same
// search twice and union it by hand.
//
// Unlike every other advisor filter this one is not firm-specific: a ranking
// follows the person, so it passes on any pin for that CRD.
function passesRanked(p){
  if (!rankedOnly) return true;
  if (SUPPORT.barrons !== "ready" || SUPPORT.forbes !== "ready") return true;
  return barronsFor(p.id).length > 0 || forbesFor(p.id).length > 0;
}
// Reachable means a rep can actually act: an email or a phone. A contact
// record with neither is a name, and filtering to "has contact data" must not
// return names.
function passesContactable(p){
  if (!contactableOnly && !quickEmail && !quickPhone) return true;
  // The switch cannot be turned on before contacts.json lands (see
  // syncContactSwitches), so this is a belt-and-braces guard: if it somehow
  // is on, pass everything rather than reporting an empty state as fact.
  if (!CONTACTS_READY) return true;
  const c = contactFor(p.id);
  return !!(c && (c.e || c.w || c.c) && (!quickEmail || c.e) && (!quickPhone || c.w || c.c));
}
// One source decides both the filter and the EIC summary: the current,
// ACT account artifact, keyed by advisor CRD or ACT! contact key. contacts.json still supplies contact and team
// presentation, but its legacy tm/ia fields cannot make an advisor pass. The
// control stays disabled while this artifact is pending; an unexpected active
// state fails closed, and a load failure clears the control with a visible
// notice rather than silently broadening the map.
function passesHasAssets(p){
  if (!assetsOnly) return true;
  return SUPPORT.act === "ready" && AssetProductFilters.matches(bookFor(p.id), [...assetProducts]);
}
function passesContinental(p){
  return !continentalOnly || !OUTSIDE_CONTINENTAL.has(p._state);
}
function passesGeography(p){
  return pointInLasso(p._lat, p._lon);
}
function passesRaum(p){
  if (!AUM_BOUNDS.length) return true;
  if (p.ra == null) return false;               // unknown RAUM drops out when bounded
  return inAumBands(p.ra * 1e6);
}
function passesTargeting(p){
  // Include CRM relationships without changing the firm’s reported filing.
  if (selectsOnly && p.sg !== 1 && !(p.id && linkedToAct(p.id))) return false;
  return passesRaum(p);                           // unknown RAUM drops out when bounded
}
function linkedToAct(id){
  return !!(contactFor(id)?.aid || ActAddresses.isContactKey(id) || ActAddresses.current(id));
}
function hasDirect(id){return REACHES_PERSON_KINDS.has(contactFor(id)?.wk);}
function passesBase(p, skipActivity=null){
  if ((quickAct && !linkedToAct(p.id)) || (quickDirect && !hasDirect(p.id))) return false;
  if (mapOutreach && !matchesOutreach(mapOutreach,p.id)) return false;
  if (directoryIds && !directoryIds.has(String(p.id))) return false;
  if (mapListFilter && !mapListFilter.ids.has(String(p.id))) return false;
  // Exclusion belongs HERE, not in passesFilters: the firm list, the KPI counts
  // and the markers are all built from passesBase, so an excluded firm put only
  // in passesFilters stayed in the list and the counts never moved.
  if (excludedFirms.has(String(p.fc))) return false;
  if (reg === "dual" && p.d !== 1) return false;
  if (reg === "ria"  && p.d !== 0) return false;
  return passesContinental(p) && passesTargeting(p)
    && (skipActivity === 'email' || passesLastEmailed(p))
    && (skipActivity === 'call' || passesLastCalled(p)) && passesJoinedFirm(p) &&
    passesOwner(p) && passesRanked(p) && passesRole(p) && passesGeography(p) &&
    passesContactable(p) && passesHasAssets(p);
}
function passesFilters(p, skipActivity=null){
  if (!passesBase(p, skipActivity)) return false;
  if (selectedFirms.length && !selectedFirms.includes(p.fc)) return false;
  // focusedAdvisorId deliberately does NOT filter. Treating it as one deleted
  // everybody else from the dataset, so a building holding 14 Sargent advisors
  // rebuilt itself from a single pin and reported "1 advisor, 1 firm" -- the
  // context that makes the person meaningful. Focus is emphasis: the spider in
  // redrawSpokes draws building -> firm -> person, and each hop keeps its own
  // real count.
  return true;
}
function colorFor(p){
  if (selectedFirms.length) return firmColor[p.fc] || mapMuted();
  return mapAccent();
}

// ---- national layer ----
// The heatmap first rolls firm-offices into screen-space cells. Rendering every
// raw point makes dense eastern markets saturate into one colour at national
// zoom; robust per-viewport scaling keeps regional differences visible.
const natLayer = L.layerGroup();
let natHeatStats = { bins:0, low:0, high:0 };

function natFirm(o){ return NAT.firms[o[3]]; }
function natFirmName(o){ return natFirm(o)[0]; }
function natFirmCrd(o){ return String(natFirm(o)[1]); }
function natFirmScore(o){ return natFirm(o)[2]; }
function natFirmRaum(o){ return natFirm(o)[3]; } // compact millions, matching state pins
function natFirmSelects(o){ return natFirm(o)[4] === 1; }
function nationalOfficesForFirm(crd){
  crd = String(crd);
  return NAT ? NAT.offices.filter(o => natFirmCrd(o) === crd) : [];
}
function firmDestinations(crd){
  const grouped = new Map();
  nationalOfficesForFirm(crd).forEach(o => {
    const state = NAT.states[o[6]];
    const territory = STATE_TO_TERRITORY[state];
    const target = territory ? terrKey(territory) : state;
    const row = grouped.get(target) || {
      scope:target, label:territory || scopeLabel(state), placements:0, offices:0, states:new Set(),
    };
    row.placements += o[2]; row.offices += 1; row.states.add(state); grouped.set(target, row);
  });
  return [...grouped.values()].map(row => ({ ...row, states:[...row.states].sort() }))
    .sort((a, b) => b.placements - a.placements || a.label.localeCompare(b.label));
}
function setSelectedFirm(crd){
  crd = String(crd);
  if(excludedFirms.delete(crd))renderExcludedFirms();
  selectedFirms = [crd]; syncFirmColors();
  document.getElementById("clearFirms").hidden = false;
}
function syncFirmColors(){
  firmColor = {};
  selectedFirms.forEach((crd, index) => { firmColor[crd] = COMPARE[index % COMPARE.length]; });
}
function quantile(sorted, q){
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * q)));
  return sorted[i];
}

function nationalHeatPoints(offices){
  // Approximately one sample per heat radius. Each cell's value is simply the
  // number of advisor placements in it -- the heat map answers "where are the
  // advisors", nothing else. It used to weight each office by its firm's
  // opportunity score, which quietly let a scoring model decide where the
  // country looked hot.
  const cellPx = map.getZoom() <= 4 ? 18 : 14;
  const bins = new Map();
  for (const office of offices){
    const point = map.latLngToContainerPoint([office[1], office[0]]);
    const key = `${Math.floor(point.x / cellPx)}:${Math.floor(point.y / cellPx)}`;
    const value = office[2];
    const bin = bins.get(key) || { value:0, lat:0, lon:0 };
    bin.value += value;
    bin.lat += office[1] * value;
    bin.lon += office[0] * value;
    bins.set(key, bin);
  }
  const rows = [...bins.values()].map(bin => ({
    ...bin, scaled: Math.log1p(bin.value),
  }));
  const distribution = rows.map(row => row.scaled).sort((a, b) => a - b);
  const low = quantile(distribution, .12);
  const high = quantile(distribution, .97);
  const span = Math.max(.001, high - low);
  natHeatStats = { bins:rows.length, low, high };
  return rows.map(row => {
    const relative = Math.max(0, Math.min(1, (row.scaled - low) / span));
    // A nonlinear lift preserves low/mid-market variation without allowing a
    // handful of large platform offices to flatten the rest of the country.
    const intensity = .08 + .92 * Math.pow(relative, .8);
    return [row.lat / row.value, row.lon / row.value, intensity];
  });
}

function natPassesBase(o){
  if (excludedFirms.has(String(natFirmCrd(o)))) return false;
  if (continentalOnly && OUTSIDE_CONTINENTAL.has(NAT.states[o[6]])) return false;
  if (selectsOnly && !natFirmSelects(o)) return false;
  if (AUM_BOUNDS.length){
    const millions = natFirmRaum(o);
    if (millions == null || !inAumBands(millions * 1e6)) return false;
  }
  return pointInLasso(o[1], o[0]);
}
function natPasses(o){
  if (excludedFirms.has(String(natFirmCrd(o)))) return false;
  return natPassesBase(o) &&
    (!selectedFirms.length || selectedFirms.includes(natFirmCrd(o)));
}

function natInView(){
  const b = map.getBounds();
  const out = [];
  for (const o of NAT.offices){
    if (!b.contains([o[1], o[0]])) continue;
    if (!natPasses(o)) continue;
    out.push(o);
  }
  return out;
}

let natTruncated = 0;
function renderNational(fit){
  if (fit === "national"){
    if (continentalOnly) map.setView([39.5, -96.5], 4, { animate: false });
    else map.fitBounds([[17, -178], [72, -64]], { padding:[12,12], maxZoom:3, animate:false });
  }
  cluster.clearLayers();
  if (map.hasLayer(cluster)) map.removeLayer(cluster);
  if (!map.hasLayer(natLayer)) map.addLayer(natLayer);
  natLayer.clearLayers();

  /* GRID MODE: the office array has not arrived yet.
   *
   * Draws the same heat map from compact per-state cells instead of individual
   * offices. No clickable dots, because a cell is not a building and offering a
   * click that opens "a quarter-degree square" would be worse than offering
   * none. loadNationalDetail() re-renders through here the moment it lands.
   *
   * A rep who selects a firm in this window needs the real offices -- a grid
   * carries no firm identity -- so the fetch is pulled forward rather than
   * showing them an unfiltered map that looks like an answer.
  */
  if (!NAT_DETAIL_READY){
    const needsOfficeDetail = selectedFirms.length || excludedFirms.size || raumActive();
    if (needsOfficeDetail){
      NATIONAL_DETAIL_REASON = NAT_DETAIL_ERROR
        ? "Office detail is unavailable, so firm and AUM filters cannot be applied."
        : "Loading office detail to apply firm and AUM filters.";
      // A move/zoom redraw must not become an automatic retry loop after a
      // recorded failure. Deliberate firm/profile actions call the retryable
      // loader themselves.
      if (!NAT_DETAIL_ERROR) loadNationalDetail(null, false);
      // Retain the prior heat points. The compact grid cannot apply firm
      // identity, exclusions, or AUM bands honestly.
      if (!map.hasLayer(heatLayer)) heatLayer.addTo(map);
      return;
    }
    if (!map.hasLayer(heatLayer)) heatLayer.addTo(map);
    const bounds = map.getBounds();
    /* Through nationalHeatPoints(), NOT straight into the layer.
     *
     * Feeding it raw counts painted the whole country solid red: the layer is
     * configured `max: 2.2`, while a grid cell holds hundreds of placements, so
     * every cell pinned to maximum intensity and the map lost all variation.
     *
     * That function is where the scaling lives -- pixel binning, log1p, then a
     * 12th-to-97th percentile stretch. Reusing it is also what makes the grid
     * phase and the detail phase look like the SAME MAP rather than two, so the
     * upgrade a few seconds later is a sharpening rather than a redraw.
     *
     * It reads [lon, lat, value]. Grid cells store latitude, longitude, all
     * placements, selecting-manager placements, and state index.
     */
    const offices = NAT.grid
      .filter(cell => {
        const state = NAT.states[cell[4]];
        const weight = selectsOnly ? cell[3] : cell[2];
        return weight > 0 && (!continentalOnly || !OUTSIDE_CONTINENTAL.has(state)) &&
          bounds.contains([cell[0], cell[1]]) && pointInLasso(cell[0], cell[1]);
      })
      .map(cell => [cell[1], cell[0], selectsOnly ? cell[3] : cell[2]]);
    heatLayer.setLatLngs(nationalHeatPoints(offices));
    natTruncated = 0;
    return;
  }

  const focused = selectedFirms.length
    ? NAT.offices.filter(o => natPasses(o)) : null;
  if (fit && focused?.length){
    const pts = focused.map(o => [o[1], o[0]]);
    if (pts.length === 1) map.setView(pts[0], 11, { animate:false });
    else map.fitBounds(pts, { padding:[36,36], maxZoom:11, animate:false });
  }
  const allVis = focused || natInView();
  let vis;
  if (focused){
    natTruncated = 0;
    removeHeatLayer();
    vis = allVis;
  } else if (natViz === "heat"){
    natTruncated = 0;
    if (!map.hasLayer(heatLayer)) heatLayer.addTo(map);
    heatLayer.setLatLngs(nationalHeatPoints(allVis));
    // clickable dots on top of the heat: the biggest offices in view, by
    // advisor placements alone
    vis = allVis.slice().sort((a, b) => b[2] - a[2]).slice(0, HEAT_HIT_CAP);
  } else {
    removeHeatLayer();
    natTruncated = Math.max(0, allVis.length - NAT_CAP);
    vis = natTruncated
      ? allVis.slice().sort((a, b) => b[2] - a[2]).slice(0, NAT_CAP)
      : allVis;
  }

  // One dot per BUILDING, matching what a dot means in a state or territory.
  // The records are still per firm-office, so a multi-firm building used to draw
  // several circles on one point with only the topmost clickable -- the same
  // stacking that made the old office layer draw ~4,500 invisible markers.
  const byBuilding = new Map();
  vis.forEach(o => {
    const id = o[7];
    let group = byBuilding.get(id);
    if (!group){ group = { rows: [], advisors: 0 }; byBuilding.set(id, group); }
    group.rows.push(o);
    group.advisors += o[2];
  });
  let onlyMarker = null;
  byBuilding.forEach(group => {
    const rows = group.rows, lead = rows[0], n = group.advisors;
    const present = selectedFirms.filter(crd => rows.some(o => natFirmCrd(o) === crd));
    const col = selectedFirms.length
      ? (firmColor[present[0]] || mapMuted())
      : mapAccent();
    const mk = L.circleMarker([lead[1], lead[0]], {
      radius: focused ? Math.max(8, Math.min(18, 6 + 2 * Math.sqrt(n)))
                      : (natViz === "heat" ? 4 : Math.max(3, Math.min(22, 2.6 * Math.sqrt(n)))),
      weight: focused ? 2 : 1, color: "#fff", opacity: focused ? 1 : (natViz === "heat" ? .45 : .75),
      fillColor: col, fillOpacity: focused ? .9 : (natViz === "heat" ? .32 : .8),
      bubblingMouseEvents:false,
    });
    // The whole building, not just the topmost record. The panel's own header
    // says "N firms at this physical office" -- passing `lead` alone made it
    // say six and then list one.
    mk.on("click", () => { markMapSelection(mk); openNationalLocation(lead, true, rows); });
    natLayer.addLayer(mk);
    if (detailsCurrent?.type === "national-location" && rows.includes(detailsCurrent.office))
      markMapSelection(mk);
    if (focused?.length === 1) onlyMarker = mk;
  });
  // Fitting the map emits moveend, which renders this layer again. Reopen a
  // sole focused office after either pass so the destination remains obvious
  // and immediately actionable instead of becoming an unlabeled dot.
}

// One address in Manhattan holds 125 firm-office records. Listing every one
// turns the panel into a directory nobody reads; the biggest are the ones a rep
// would call, and the count is stated either way.
const NAT_LOCATION_CAP = 25;

function openNationalLocation(o, detailPush=true, group=null){
  beginDetails({ type:"national-location", office:o }, detailPush);
  openFirmCrd = null;
  const state = NAT.states[o[6]];
  // Every firm-office record at this address, biggest first. A building where
  // six firms share a door is six conversations, and the panel used to name
  // only whichever record happened to sort first.
  // Restoring from a hash or the back button arrives with one record and no
  // group, so the building is rebuilt from its id rather than the panel
  // quietly reporting a six-firm address as a one-firm address. One pass over
  // the national array, only on opening a panel.
  const rows = (group && group.length
    ? group
    : NAT.offices.filter(row => row[7] === o[7])
  ).slice().sort((a, b) => b[2] - a[2]);
  const placements = rows.reduce((sum, r) => sum + r[2], 0);
  document.getElementById("detailsKind").textContent = "Location";
  document.getElementById("firmOverviewName").textContent = `${STATE_NAMES[state] || state} firm office`;
  document.getElementById("firmOverviewMeta").textContent =
    `${placements.toLocaleString()} advisor placement${placements === 1 ? "" : "s"} · `
    + `${rows.length} firm${rows.length === 1 ? "" : "s"} at this physical office`;
  document.getElementById("firmOverviewBody").innerHTML = `
    <section class="profile-section"><h3>Firm${rows.length === 1 ? "" : "s here"}</h3><div class="detail-list">
      ${rows.slice(0, NAT_LOCATION_CAP).map(row => { const f = natFirm(row); return `
      <button type="button" class="detail-row" data-firm-profile="${esc(f[1])}">
        <span class="detail-row-main"><b>${esc(f[0])}</b><small>CRD ${esc(f[1])}${
          f[3] != null ? ` · ${fmtMoney(f[3] * 1e6)} AUM` : ""} · ${
          row[2].toLocaleString()} placement${row[2] === 1 ? "" : "s"}</small></span>
        <span class="detail-chevron">›</span></button>`; }).join("")}
      ${rows.length > NAT_LOCATION_CAP
        ? `<p class="profile-note">and ${(rows.length - NAT_LOCATION_CAP).toLocaleString()} more
             firm${rows.length - NAT_LOCATION_CAP === 1 ? "" : "s"} at this address.</p>` : ""}
      </div></section>
    <div class="profile-actions"><button type="button" data-open="${esc(locationScope(state))}">Open ${esc(scopeLabel(locationScope(state)))} for advisor detail</button>
      <a href="${firmIapdUrl(natFirm(rows[0])[1])}" target="_blank" rel="noopener">${
        rows.length === 1 ? "Firm IAPD" : "Largest firm's IAPD"} ↗</a></div>
    <p class="profile-note">The lightweight national layer identifies the exact firm-office record but does not carry filed street addresses or advisor identities. Open the territory for detailed navigation.</p>`;
  syncDetailHash(null);
}


document.addEventListener("click", async e => {
  const b = e.target.closest("[data-open]");
  if (!b) return;
  const target = b.dataset.open;
  const entry = detailsCurrent;
  const outcome = await switchScope(target);
  if (!outcome || outcome.status !== "applied" || scope !== target) return;
  if (detailsCurrent === entry && entry?.type === "national-location") closeDetails();
});

// ---- markers ----
// ---- building layer ----
// One marker per BUILDING, clustered. This replaced a pair of views -- advisor
// pins and filed-address bubbles -- that answered different questions with
// different units and disagreed with each other and with the panel.
//
// Buildings rather than filed addresses because the filed strings are noisy:
// Raymond James at 1100 Ridgeway Loop is filed six ways, 949 Shady Grove eight,
// one of them the typo "Floore 2". Measured on the West territory, 6,475 of
// 16,011 address markers sat on only 1,956 distinct points -- roughly 4,500
// markers drawn exactly on top of each other, unclickable at any zoom, with the
// worst point carrying 35. The coordinate IS the building.
//
// Clustered rather than drawn flat because MarkerCluster culls to the viewport:
// the old flat office layer built a DOM node for every address in scope
// regardless of what was on screen (16,011 nodes, 1,662 ms for West) where
// clustering holds a dozen.
function buildingsFor(feats){
  const out = new Map();
  for (const f of feats){
    const p = f.properties, key = bldgKey(f);
    let b = out.get(key);
    if (!b){
      const [lon, lat] = f.geometry.coordinates;
      b = { key, lat, lon, ids: new Set(), uncertain: 0, firms: new Map(), addr: p.a,
            city: p.c, zip: p.z, lines: new Map() };
      out.set(key, b);
    }
    b.ids.add(p.id);
    if (p.unc) b.uncertain = (b.uncertain || 0) + 1;
    if (!b.firms.has(p.fc)) b.firms.set(p.fc, { name: p.f, ids: new Set() });
    b.firms.get(p.fc).ids.add(p.id);
    b.lines.set(p.a, (b.lines.get(p.a) || 0) + 1);
  }
  // label each building by its most-filed address line, as BLDG does
  for (const b of out.values())
    b.addr = [...b.lines.entries()].sort((x, y) => y[1] - x[1])[0][0] || b.addr;
  return [...out.values()];
}

// Firm colour survives the merge. A building holding several selected firms is
// a conic gradient of their colours, which is now also what the firm spokes use.
// A split mark must divide by HEADCOUNT, not by how many firms happen to be
// present. The previous version drew equal wedges per distinct firm, so a
// building holding 263 Merrill advisors and 1 Morgan Stanley rendered as a
// tidy 50/50 -- an even split asserted where the real ratio is 263:1. That is
// worse than not splitting, because it looks like data.
const SLICE_MIN = 0.03;      // a firm below this still gets a visible sliver

// How many slices a circle of a given size can carry legibly. Cluster sizing is
// cubed-logarithmic, so a 56-advisor cluster is only 24px and a flat 30px floor
// suppressed splitting almost everywhere. A small circle can still say "roughly
// half and half"; it cannot say "four firms in these proportions".
function sliceCap(diameter){
  if (diameter < 22) return 1;
  if (diameter < 34) return 2;
  return 4;
}

// [[crd, advisors], ...] -> conic-gradient, or a solid colour when splitting
// would not communicate anything.
function mixBackground(mix, diameter){
  const entries = [...mix.entries()]
    .filter(([crd]) => firmColor[crd])
    .sort((x, y) => y[1] - x[1]);
  if (!entries.length) return selectedFirms.length ? mapMuted() : mapAccent();
  if (entries.length === 1) return firmColor[entries[0][0]];
  const cap = sliceCap(diameter);
  if (cap < 2) return firmColor[entries[0][0]];

  const slices = entries.slice(0, cap);
  const rest = entries.slice(cap).reduce((sum, e) => sum + e[1], 0);
  let parts = slices.map(([crd, n]) => ({ color: firmColor[crd], n }));
  if (rest) parts.push({ color: mapMuted(), n: rest });

  // Give every slice a perceptible minimum, then rescale the remainder so the
  // arcs still sum to a full turn. A 1-in-264 firm should be a sliver, not
  // invisible -- but the leader must still read as the leader.
  const total = parts.reduce((sum, p) => sum + p.n, 0) || 1;
  let shares = parts.map(p => p.n / total);
  const lifted = shares.map(v => Math.max(v, SLICE_MIN));
  const excess = lifted.reduce((a, v) => a + v, 0) - 1;
  if (excess > 0){
    const spare = lifted.reduce((a, v, i) => a + (v > SLICE_MIN ? v - SLICE_MIN : 0), 0);
    shares = lifted.map(v => v > SLICE_MIN ? v - excess * ((v - SLICE_MIN) / (spare || 1)) : v);
  } else {
    shares = lifted;
  }
  let at = 0;
  const stops = parts.map((p, i) => {
    const from = at * 100;
    at += shares[i];
    return `${p.color} ${from.toFixed(2)}% ${(at * 100).toFixed(2)}%`;
  });
  return `conic-gradient(${stops.join(",")})`;
}

// firm -> advisors, for one building or across a cluster's children
function firmMix(buildings){
  const mix = new Map();
  for (const b of buildings)
    b.firms.forEach((firm, crd) => mix.set(crd, (mix.get(crd) || 0) + firm.ids.size));
  return mix;
}

function mixTooltip(mix){
  return [...mix.entries()]
    .filter(([crd]) => firmColor[crd])
    .sort((x, y) => y[1] - x[1]).slice(0, 6)
    .map(([crd, n]) => `${firmLabelForCrd(crd)}: ${n.toLocaleString()}`)
    .join(" · ");
}


// Color encodes the combined value of a building or cluster; labels remain headcounts.
const metricBands = {
  assets:[1e6,5e6,25e6],
  opportunity:[1e8,1e9,1e10],
  touch:[30,90,180]
};
const metricColors=["#346e85","#31589c","#553895","#321453"];
const ageColors=["#076558","#336080","#765117","#943c38"];
function metricMark(buildings){
  if (colorMode==="standard") return null;
  const ids=new Set();
  for (const b of buildings) for (const id of b.ids) ids.add(String(id));
  let value, title;
  if (colorMode==="opportunity"){
    const firms=new Map();
    for (const b of buildings) for (const [key,firm] of b.firms){
      if (!firms.has(key)) firms.set(key,new Set());
      for (const id of firm.ids) firms.get(key).add(id);
    }
    for (const [key,people] of firms) {
      const amount=relevantAumForFirm(key,people.size);
      if (amount!=null) value=(value||0)+amount;
    }
    title=value==null?"Opportunity unavailable":"Estimated opportunity · "+fmtMoney(value);
  } else if (colorMode==="assets"){
    value=teamBook([...ids])?.total;
    title=value?"EIC assets · "+money(value):"No recorded EIC assets";
  } else {
    let latest=0;
    for (const id of ids) latest=Math.max(latest,touchTime(id));
    value=latest ? Math.max(0,(Date.now()-latest)/86400000) : null;
    title=latest ? "My latest interaction · "+shortDate(latest) : "No observed interaction";
  }
  const colors=colorMode==="touch"?ageColors:metricColors;
  const band=metricBands[colorMode].filter(edge=>value>=edge).length;
  return {title,color:value==null?"#56616b":colors[band]};
}
function paintColorLegend(){
  const legend=document.getElementById("mapLegend");
  if (!legend) return;
  const age=colorMode==="touch";
  const labels=age?["<30d","30–89d","90–179d","180d+"]:colorMode==="assets"?["<$1M","$1M+","$5M+","$25M+"]:["<$100M","$100M+","$1B+","$10B+"];
  legend.innerHTML=colorMode==="standard"?"":labels.concat("No data").map((label,i)=>
    `<span><i style="background:${(age?ageColors:metricColors)[i]||"#56616b"}"></i>${esc(label)}</span>`).join("")+
    `<small>${age?"Most recent personal interaction at each location":"Combined value per location"} · Numbers show advisor placements</small>`;
}
async function populationSummary(){
  const dialog=document.getElementById("populationSummary");
  if (dialog.open) return;
  const target=dialog.querySelector("div");
  dialog.showModal();
  if (scope==="US"){
    resolveDeferredInfo(document.getElementById("countHelp"));
    target.textContent=document.getElementById("countHelp").textContent+" Choose a state to browse individual advisors in this area.";
    if (NAT_DETAIL_READY){
      const states=[...new Set(natInView().map(o=>NAT.states[o[6]]))].sort();
      const select=document.createElement("select");
      select.className="ask-name";
      select.setAttribute("aria-label","Browse advisors by state");
      select.add(new Option("Choose a state…",""));
      for (const s of states) select.add(new Option(STATE_NAMES[s]||s,s));
      select.onchange=async()=>{
        if (!select.value) return;
        const center=map.getCenter(),zoom=map.getZoom();
        dialog.close();
        const result=await switchScope(select.value);
        if (result?.status==="applied"){
          map.setView(center,zoom,{animate:false});
          openVisibleDirectory();
        }
      };
      target.append(select);
    }
    return;
  }
  const features=visibleFeatures().filter(f=>!selectedFirms.length || passesFilters(f.properties));
  const ids=new Set(features.map(f=>String(f.properties.id)));
  const extras=visibleListActContacts();
  target.textContent="Checking coverage…";
  const results=await Promise.allSettled([loadContacts(),getRelationships(),dialReady]);
  if (!dialog.open) return;
  const counts={assets:0,phone:0,email:0,quiet:0,act:0};
  for (const id of ids){
    const c=contactFor(id);
    if (bookFor(id)) counts.assets++;
    if (c?.aid) counts.act++;
    if (c) {
      const route={identityApproved:["confirmed","high"].includes(c.t),contactRouteVersion:DATA_VERSION,
        phone:c.w || "",email:c.e || "",emailConfirmed:Dial.tierCanEmail(c.t,c.src),contactTier:c.t,contactSource:c.src,
        emailEligibilityKnown:true,emailTierKey:Dial.emailTierKey(),crd:id};
      if (!Dial.isDnc(id) && Dial.routeStatus(route).ok) counts.phone++;
      if (Dial.emailRouteStatus(route).ok) counts.email++;
    }
    if (relationshipData && !Outreach.recent(relationshipData.touch,id,90)) counts.quiet++;
  }
  const known=CONTACTS_READY && CONTACTS;
  const lines=[["Mapped advisors",ids.size],["Confirmed ACT! link",known?counts.act:null],["With EIC assets",ACT_ASSETS?counts.assets:null],
    ["Callable in queue",known && Dial.state.ready?counts.phone:null],["Eligible for email review",known && Dial.state.ready?counts.email:null],
    ["No observed interaction with me · 90 days",results[1].status==="fulfilled"?counts.quiet:null],
    ["Additional ACT!-only pins",extras.length]];
  target.innerHTML=lines.map(([label,n])=>`<p>${label}<b>${n==null?"—":n.toLocaleString()}</b></p>`).join("")+
    "<small>Snapshot of this view. Recorded activity may be incomplete. Phone and email availability are checked again before outreach.</small>";
}
function installMobileMap(){
  const el=id=>document.getElementById(id);
  const mobile=matchMedia("(max-width:760px)");
  const panel=el("panel"), filters=el("mobileFilters"), count=el("mobileCount"), sheet=el("mapActionSheet");
  function toggle(open){
    panel.classList.toggle("show-map-filters",open);
    filters.setAttribute("aria-expanded",String(open));
    panel.scrollTop=0;
  }
  filters.onclick=()=>toggle(!panel.classList.contains("show-map-filters"));
  el("mobileDone").onclick=()=>{toggle(false);filters.focus({preventScroll:true});};
  mobile.addEventListener("change",()=>{toggle(false);sheet.close();});
  el("map").addEventListener("pointerdown",()=>{if(mobile.matches)toggle(false);});
  document.addEventListener("keydown",e=>{
    if (e.key==="Escape" && !document.querySelector("dialog[open]") && mobile.matches) toggle(false);
  });
  const refresh=()=>{
    const n=el("kpiAdvisors").textContent;
    count.firstElementChild.textContent=n;
    el("mobileDone").textContent="Show map · "+n+(scope==="US"?" placements":n==="1"?" advisor":" advisors");
    count.lastElementChild.textContent=scope==="US"?"placements":n==="1"?"advisor":"advisors";
    count.title=scope==="US"?"Select a state or territory to see individual advisors":"Show advisors in map view";
  };
  new MutationObserver(refresh).observe(el("kpiAdvisors"),{childList:true});
  refresh();
  function ready(){
    if (scope==="US"){
      toggle(true);
      showNotice("Choose a state or territory to see and contact individual advisors.");
      el("scope").focus({preventScroll:true});
      return false;
    }
    toggle(false);
    return true;
  }
  count.onclick=()=>{if(ready())openVisibleDirectory();};
  el("mobileActions").onclick=()=>{
    if(!ready())return;
    const n=viewFeatures().length;
    el("mapActionHeading").textContent=n.toLocaleString()+(n===1?" advisor":" advisors")+" in view";
    for (const b of sheet.querySelectorAll("button")) b.disabled=!n && b.value!=="cancel";
    el("mapResumeQueue").hidden=!Dial.isTemporaryQueue() || !Dial.queueInProgress() || !!Dial.current();
    if(!el("mapResumeQueue").hidden)el("mapResumeQueue").disabled=false;
    sheet.showModal();
  };
  sheet.onclick=async e=>{
    const action=e.target.closest("button")?.value;
    if(!action)return;
    sheet.close();
    try{
      if(action==="resume"){Dial.start();renderDialer();return;}
      if(action==="show")openVisibleDirectory();
      if(action==="add")await openMapListAction();
      if(action==="email" || action==="call")await openMapOutreach(action);
    }catch(error){showNotice(error.message);}
  };
  el("backToMap").onclick=()=>{closeDetails();count.focus({preventScroll:true});};
  el("mobileMapTabs").querySelector("button").onclick=()=>{
    toggle(false);
    if(detailsCurrent)closeDetails();
  };
}
function installMapControls(){
  installMobileMap();
  function group(label,key,rows) {
    const box=document.createElement("details");
    box.className="filter-group";
    box.open=false;
    box.innerHTML=`<summary>${label}<span data-filter-count="${key}"></span></summary>`;
    rows[0].before(box);
    box.append(...rows);
    return box;
  }
  const get=id=>document.getElementById(id);
  const row=id=>get(id).closest(".filter-row");
  const aum=group("Firm AUM","aum",[row("clearTargeting"),get("aumBands")]);
  const firmsGroup=group("Firms in view","firm",[get("firmPanel")]);
  aum.before(firmsGroup);
  const people=group("Advisors and rankings","people",[get("rankedOnly").closest(".filter-switch-grid"),row("regToggle"),row("joinedFirm")]);
  const relationships=group("EIC relationships","relationship",[row("roleToggle"),row("assetProductToggle"),get("assetFilterStatus")]);
  const sales=group("Sales activity","sales",[row("lastEmailed"),row("lastCalled")]);
  sales.classList.add("sales-activity");
  sales.querySelector("summary").insertAdjacentHTML("afterend",'<div id="geoOutreach"></div>');
  sales.insertAdjacentHTML("afterend",'<div class="filter-row"><label class="label" for="mapColor">Map color</label><select id="mapColor" class="filter-select"><option value="standard">Standard</option><option value="assets">EIC assets</option><option value="opportunity">Opportunity</option><option value="touch">My latest interaction</option></select></div><div id="mapLegend"></div>');
  document.getElementById("geoOutreach").innerHTML=historyControls("geo");
  setupDesktopFilters(sales);
  const sections=[
    ["M3 21h18M6 21V3h12v18M9 8h1m4 0h1M9 12h1m4 0h1","Select firms or exclude with ×"],
    ["M4 19h16M6 16v-4m6 4V8m6 8V4","Filter by total assets under management"],
    ["M5 21v-2a7 5 0 0 1 14 0v2M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0","Contact details, rankings and registration"],
    ["M3 21h18M6 17v-5M12 17V7M18 17V3","People and EIC products"],
    ["M3 4v6h6M3 10a9 9 0 1 1 2 8M12 7v5l4 2","Calls, emails and recent interactions"],
    ["M6 3h12v18l-6-4-6 4z","Reuse or save a set of rules"]
  ];
  document.querySelectorAll("#filterPane .filter-group > summary").forEach((summary,i)=>{
    const [path,hint]=sections[i];
    const label=document.createElement("div");
    label.append(...summary.childNodes);
    const sub=document.createElement("small");sub.textContent=hint;label.append(sub);
    summary.innerHTML=`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;
    if(i===0)sub.id="firmCountHint";
    summary.append(label);
  });
  firmsGroup.after(sales,relationships,people,aum);
  const select=document.getElementById("mapColor");
  select.onchange=async()=>{
    const mode=select.value;
    try{
      if (mode==="touch") await getRelationships();
      if (mode==="assets" && !ACT_ASSETS) await loadRegionalSupport();
      if (mode==="assets" && !ACT_ASSETS) throw Error();
      if (select.value!==mode || scope==="US") return;
      colorMode=mode;
      paintColorLegend();
      redraw();
    } catch {select.value=colorMode;showNotice("Color data unavailable. Try again.");}
  };
  const trigger=document.querySelector(".stat-advisors");
  trigger.title="Browse advisors in view";
  trigger.onclick=openVisibleDirectory;
  document.getElementById("showAdvisors").onclick=openVisibleDirectory;
  trigger.onkeydown=e=>{if (["Enter"," "].includes(e.key)){e.preventDefault();openVisibleDirectory();}};
}

function buildingBackground(b, diameter){
  if (!selectedFirms.length) return mapAccent();
  return mixBackground(firmMix([b]), diameter == null ? 999 : diameter);
}

function buildingMarker(b){
  const n = b.ids.size;
  const d = markDiameter(n);
  const multi = b.firms.size > 1 ? ` <i class="office-multi" title="${b.firms.size} firms here"></i>` : "";
  const unsure = b.uncertain / Math.max(1, b.ids.size);
  // a 60px pie cannot be read precisely at any split, so the numbers travel too
  const metric = metricMark([b]);
  const breakdown = metric?.title || (selectedFirms.length ? mixTooltip(firmMix([b])) : "");
  const mk = L.marker([b.lat, b.lon], {
    icon: L.divIcon({
      className: "office-wrap",
      html: `<div class="office${unsure > 0.5 ? " office-unsure" : ""}" ` +
            `title="${esc(breakdown || (unsure > 0.5 ? `${b.uncertain} of ${n} filed here have an employment record elsewhere` : ""))}" ` +
            `style="width:${d}px;height:${d}px;background:${metric?.color || buildingBackground(b, d)};` +
            `font-size:${markFont(d, n.toLocaleString())}px">${n.toLocaleString()}${multi}</div>`,
      iconSize: [d, d], iconAnchor: [d / 2, d / 2],
    }),
    zIndexOffset: n,
    advisorCount: n,          // read by the cluster label
    building: b,
  });
  mk.on("click", () => {
    markMapSelection(mk);
    selectBuilding(b);
    const record = BLDG.get(b.key);
    if (record) openRoster(record);
  });
  return mk;
}

// ---- firm spokes and the focused-advisor spider ----
// Only 10% of buildings hold more than one firm, but those hold roughly half of
// all advisors, so the ambiguity is rare and concentrated. Expanded on
// selection rather than always, so dense metros stay calm; capped because the
// worst measured building holds 15 firms and the cap should not depend on the
// data staying tame.
const SPOKE_CAP = 8;
const SPOKE_PX = 58;              // screen-space, so length is zoom-invariant
const spokeLayer = L.layerGroup();
let selectedBuilding = null;

function buildingByKey(key){
  const mk = BUILDING_MARKERS.get(key);
  return mk ? mk.options.building : null;
}
// the building a roster record or an advisor sits in, by the same key the
// renderer uses (coordinate + house number)
function buildingForRecord(rec){
  if (!rec || rec.lat == null) return null;
  return buildingByKey(rec.key);
}

function selectBuilding(b){
  selectedBuilding = b;
  redrawSpokes();
}

function clearSpokes(){
  selectedBuilding = null;
  spokeLayer.clearLayers();
  if (map.hasLayer(spokeLayer)) map.removeLayer(spokeLayer);
}

// screen-space offset so spokes keep their length and fan as the map zooms
function offsetLatLng(lat, lon, angle, distance){
  const origin = map.latLngToLayerPoint([lat, lon]);
  return map.layerPointToLatLng(
    L.point(origin.x + Math.cos(angle) * distance, origin.y + Math.sin(angle) * distance));
}

function redrawSpokes(){
  spokeLayer.clearLayers();
  const b = selectedBuilding;
  if (!b){ if (map.hasLayer(spokeLayer)) map.removeLayer(spokeLayer); return; }
  if (!map.hasLayer(spokeLayer)) map.addLayer(spokeLayer);

  // When one advisor is focused, collapse to their firm alone. Otherwise a
  // person at a fifteen-firm tower hangs off one of fifteen spokes and the eye
  // cannot find the subject.
  const focusedFirm = focusedAdvisorId
    ? [...b.firms.entries()].find(([, v]) => v.ids.has(focusedAdvisorId))
    : null;
  let entries = focusedFirm ? [focusedFirm]
    : [...b.firms.entries()].sort((x, y) => y[1].ids.size - x[1].ids.size);
  // A one-firm building would draw a spoke carrying the same number as the
  // building it came from -- 14 -> 14. Hang the advisor straight off the
  // building instead and keep the two-hop chain for genuinely mixed buildings.
  const soloFirm = focusedFirm && b.firms.size === 1;
  if (entries.length < 2 && !focusedFirm) return;   // nothing to disambiguate
  const hidden = Math.max(0, entries.length - SPOKE_CAP);
  entries = entries.slice(0, SPOKE_CAP);

  const spread = Math.PI * 1.55;
  const step = entries.length > 1 ? spread / (entries.length - 1) : 0;
  const first = -Math.PI / 2 - spread / 2;
  entries.forEach(([crd, firm], i) => {
    const angle = entries.length > 1 ? first + step * i : -Math.PI / 2;
    const end = soloFirm ? L.latLng(b.lat, b.lon)
                         : offsetLatLng(b.lat, b.lon, angle, SPOKE_PX);
    const color = firmColor[crd] || (selectedFirms.length ? mapMuted() : mapAccent());
    if (!soloFirm) spokeLayer.addLayer(L.polyline([[b.lat, b.lon], end],
      { color, weight: 2, opacity: .85, interactive: false }));
    const n = firm.ids.size;
    const marker = soloFirm ? null : L.circleMarker(end, {
      radius: Math.max(7, Math.min(17, 5 + Math.sqrt(n) * 2.6)),
      weight: 2, color: "#fff", opacity: .95, fillColor: color, fillOpacity: .92,
      bubblingMouseEvents: false,
    });
    if (marker){
      marker.bindTooltip(`${firm.name} · ${n.toLocaleString()} advisor${n === 1 ? "" : "s"} here`,
                         { direction: "top", offset: [0, -6] });
      // the useful click is "show me these people", not the national firm record
      marker.on("click", () => openRoster(BLDG.get(b.key), true, crd));
      spokeLayer.addLayer(marker);
    }

    // second hop: the focused advisor, off their own firm's spoke
    if (focusedFirm && focusedAdvisorId){
      const from = soloFirm ? L.latLng(b.lat, b.lon) : end;
      const tip = offsetLatLng(from.lat, from.lng, angle, SPOKE_PX * (soloFirm ? 1 : 0.72));
      spokeLayer.addLayer(L.polyline([from, tip],
        { color, weight: 2, opacity: .85, dashArray: "4 3", interactive: false }));
      const dot = L.circleMarker(tip, {
        radius: 8, weight: 3, color: "#fff", opacity: 1,
        fillColor: color, fillOpacity: 1, bubblingMouseEvents: false,
      });
      dot.bindTooltip(focusedAdvisorLabel || "Selected advisor",
                      { direction: "top", offset: [0, -6], permanent: true, className: "spoke-label" });
      dot.on("click", () => {
        const f = ALL.find(x => String(x.properties.id) === String(focusedAdvisorId));
        if (f) openAdvisorDetails(f);
      });
      spokeLayer.addLayer(dot);
    }
  });
  if (hidden){
    const end = offsetLatLng(b.lat, b.lon, Math.PI / 2, SPOKE_PX);
    const more = L.circleMarker(end, { radius: 9, weight: 2, color: "#fff",
      fillColor: mapMuted(), fillOpacity: .9, bubblingMouseEvents: false });
    more.bindTooltip(`${hidden} more firm${hidden === 1 ? "" : "s"} here`, { direction: "top" });
    more.on("click", () => {
      const record = BLDG.get(b.key);
      if (record) openRoster(record);
    });
    spokeLayer.addLayer(more);
  }
}

map.on("zoomend moveend", () => { if (selectedBuilding) redrawSpokes(); });

function renderMarkers(fit, transition=null){
  const _t0 = performance.now();
  const feats = ALL.filter(f => passesFilters(f.properties));
  const buildings = buildingsFor(feats);
  // Filtering and building aggregation, separately from the clustering below:
  // if this half is cheap and the next is not, the fix is Leaflet, not data.
  PERF.spans.push([`renderMarkers:aggregate (${feats.length.toLocaleString()} pins ` +
                   `-> ${buildings.length.toLocaleString()} buildings)`,
                   performance.now() - _t0]);

  markerBatchToken++;
  if (map.hasLayer(cluster)) map.removeLayer(cluster);
  cluster.clearLayers();
  cluster = createClusterLayer();
  natLayer.clearLayers();
  if (map.hasLayer(natLayer)) map.removeLayer(natLayer);
  removeHeatLayer();
  if (!map.hasLayer(cluster)) map.addLayer(cluster);

  BUILDING_MARKERS.clear();
  const markers = buildings.map(b => {
    const mk = buildingMarker(b);
    BUILDING_MARKERS.set(b.key, mk);
    return mk;
  });
  addMarkerBatches(cluster, markers, markerBatchToken, 0, transition);
  redrawSpokes();

  if (fit && buildings.length){
    // padding must stay small relative to the container -- a narrow panel-width
    // map cannot absorb 60px a side and silently fails to fit every point
    const sz = map.getSize();
    const pad = Math.max(8, Math.min(50, Math.floor(Math.min(sz.x, sz.y) * 0.08)));
    map.fitBounds(buildings.map(b => [b.lat, b.lon]), { padding: [pad, pad], maxZoom: 14 });
  }
}

// ---- panel follows the viewport ----
function visibleFeatures(){
  const b = map.getBounds();
  return ALL.filter(f => {
    if (!passesBase(f.properties)) return false;
    const [lon, lat] = f.geometry.coordinates;
    return b.contains([lat, lon]);
  });
}

// distinct advisors, not pins — one advisor can sit at several branch offices
function countAdvisors(feats){
  const s = new Set();
  feats.forEach(f => s.add(f.properties.id));
  return s.size;
}

function estimateAumFromAdvisors(feats){
  const byFirm = new Map();
  feats.forEach(feature => {
    const crd = String(feature.properties.fc);
    if (!byFirm.has(crd)) byFirm.set(crd, new Set());
    byFirm.get(crd).add(String(feature.properties.id));
  });
  return estimateAum(byFirm, false);
}

function estimateAumFromPlacements(offices){
  const byFirm = new Map();
  offices.forEach(office => {
    const crd = natFirmCrd(office);
    byFirm.set(crd, (byFirm.get(crd) || 0) + office[2]);
  });
  return estimateAum(byFirm, true);
}

function estimateAum(byFirm, placements){
  let aum = 0, equities = 0, funds = 0, aumCoverage = 0, equityCoverage = 0, fundCoverage = 0;
  byFirm.forEach((visible, crd) => {
    const firm = NAT_FIRM_BY_CRD.get(String(crd));
    if (!firm) return;
    const denominator = placements ? NAT_PLACEMENTS_BY_CRD.get(String(crd)) : firm[7];
    if (!denominator) return;
    const numerator = placements ? visible : visible.size;
    const share = Math.min(1, numerator / denominator);
    if (Number.isFinite(firm[3])) { aum += firm[3] * 1e6 * share; aumCoverage++; }
    if (Number.isFinite(firm[5])) { equities += firm[5] * 1e6 * share; equityCoverage++; }
    if (Number.isFinite(firm[6])) { funds += firm[6] * 1e6 * share; fundCoverage++; }
  });
  return { aum, equities, funds, aumCoverage, equityCoverage, fundCoverage, firms:byFirm.size, placements };
}

// EIC's own book across the advisors currently in view.
//
// EACH ACCOUNT IS COUNTED ONCE, via a set of account indices rather than by
// adding up per-advisor totals. 40% of accounts have several holders, so the
// naive sum would not merely overstate the book by ~39% -- it would CHANGE AS
// THE MAP PANNED, because a second team-mate scrolling into view would add the
// same account again. A number that moves when you drag the map is worse than
// no number, because it looks like it means something.
/* The national view's answer to the same question.
 *
 * It used to be three em dashes and a sentence explaining why. That was honest
 * and useless: "we cannot tell you" is not the same claim as "there is nothing
 * to tell", and a rep opening the map to the whole country saw the emptier of
 * the two. What the national layer cannot do is scope the book to a VIEWPORT --
 * it holds office placements, not advisor identities. It has never needed to in
 * order to state the book itself, which is one de-duplicated number per product
 * and was already sitting in the file.
 *
 * The published EIC book covers the same contact population
 * as the assets filter, computed once in build_act_assets.py by counting each
 * mapped account exactly once whoever holds it. Complete ACT source totals and
 * unresolved accounts remain in source_totals for reconciliation, but are not
 * mixed into a headline that claims to describe advisors on this map.
 */
function renderEicNational(){
  const el = (id) => document.getElementById(id);
  const t = (ACT_ASSETS && ACT_ASSETS.totals) || null;
  const scope = el("eicScope");
  if (!t){
    ["eicAcv", "eicLcv", "eicMf", "eicMidcap"].forEach(i => { el(i).textContent = "—"; });
    scope.hidden = true;
    el("eicAssetsHelp").textContent = ACT_ASSETS_ERROR
      ? "EIC book figures are unavailable."
      : "EIC book figures are still loading.";
    return;
  }
  el("eicAcv").textContent = fmtMoney(t.acv);
  el("eicLcv").textContent = fmtMoney(t.lcv);
  el("eicMf").textContent = fmtMoney(t.mf);
  el("eicMidcap").textContent = fmtMoney(t.midcap || 0);
  scope.hidden = false;
  scope.textContent = "US";

  const n = (v) => Number(v || 0).toLocaleString();
  const source = ACT_ASSETS.source_totals || null;
  const approvedOffMap = Number(source && source.approved_off_map
    && source.approved_off_map.accounts || 0);
  const unresolvedNested = source && source.unapproved_or_unresolved
    && source.unapproved_or_unresolved.accounts;
  const unresolved = Number(unresolvedNested
    ?? Math.max(0, Number(source && source.unmapped_accounts || 0) - approvedOffMap));
  const shared = t.shared_accounts
    ? `${n(t.shared_accounts)} of those accounts are shared by more than one advisor and are counted once, not once each. ` : "";
  const reconciliation = source
    ? `${n(t.accounts)} of ${n(source.accounts)} ACT accounts are attributed to mapped advisors or shared ACT! contacts without a CRD. `
      + `${n(unresolved)} unapproved or unresolved ACT account${unresolved === 1 ? "" : "s"} `
      + `${unresolved === 1 ? "is" : "are"} outside the approved population. `
      + `${n(approvedOffMap)} approved account${approvedOffMap === 1 ? "" : "s"} belong${approvedOffMap === 1 ? "s" : ""} `
      + `only to advisor${approvedOffMap === 1 ? "" : "s"} absent from the current deployed map. `
      + `Both groups are excluded from both this headline and the EIC-assets filter. `
    : `Accounts linked to mapped advisors or shared ACT! contacts without a CRD are included. Unapproved or unresolved accounts and approved accounts belonging only to off-map advisors are excluded from both this headline and the EIC-assets filter. `;
  /* The product gap, stated at national scale. This is the reason the file
   * splits by product at all: the two SMAs are close to mutually exclusive
   * advisor by advisor, and that is a targeting instruction, not trivia. */
  const gaps = (t.gap_acv || t.gap_lcv)
    ? `${n(t.gap_acv)} hold All-Cap but no Large-Cap and ${n(t.gap_lcv)} hold Large-Cap but no All-Cap`
      + (t.both_smas != null ? `; ${n(t.both_smas)} hold both.` : ".")
    : "";
  el("eicAssetsHelp").textContent =
    `The national EIC book covers the full published contact set. The national layer carries firm-office `
    + `placements rather than advisor identities, so it cannot scope these to what is on screen. `
    + `These figures cover ${n(t.advisors)} CRD-linked advisors and ${n(t.act_contacts)} ACT! contacts without a CRD across ${n(t.accounts)} accounts. ${gaps} `
    + `Unlike every other figure in this strip, they do not change as you pan or zoom. `
    + `${shared}`
    + reconciliation
    + `${n(t.advisors_economic_only)} advisors are included through inferred ACT economic links. `
    + `Those links attribute an account book only; they do not approve a name, email address, phone number or other contact identity. `
    + (t.advisors_review ? `${n(t.advisors_review)} of the ${n(t.advisors)} advisors were matched to the CRM on name rather than a confirmed identifier. ` : "")
    + `Pick a state or territory for the book in view, advisor by advisor. `
    + `Source: Act! CRM account records, ${String(ACT_ASSETS.as_of).slice(0, 10)}.`;
}

function renderEicAssets(ids){
  const el = (id) => document.getElementById(id);
  // Regional figures reflect the current viewport.
  document.getElementById("eicScope").hidden = true;
  // `null` means UNAVAILABLE, an empty array means genuinely nothing in view.
  // A detail view with no advisors on screen really is zero and says so.
  if (!ACT_ASSETS || !ACT_ASSETS.accounts || ids == null){
    ["eicAcv", "eicLcv", "eicMf", "eicMidcap"].forEach(i => { el(i).textContent = "—"; });
    return;
  }
  const selected = AssetProductFilters.accountValues(ACT_ASSETS, ids);
  const seen = new Set(selected.keys());
  let advisors = 0, review = 0, economic = 0;
  for (const id of new Set(ids.map(String))){
    const b = AssetProductFilters.holder(ACT_ASSETS, id);
    if (!b) continue;
    advisors++;
    if (b.t === "review") review++;
    if (b.t === "high") economic++;
  }
  let acv = 0, lcv = 0, mf = 0, midcap = 0;
  for (const i of seen){
    const a = selected.get(i);
    if (!a) continue;
    acv += a[0]; lcv += a[1]; mf += a[2]; midcap += a[3] || 0;
  }
  el("eicAcv").textContent = fmtMoney(acv);
  el("eicLcv").textContent = fmtMoney(lcv);
  el("eicMf").textContent = fmtMoney(mf);
  el("eicMidcap").textContent = fmtMoney(midcap);
  el("eicAssetsHelp").textContent =
    `EIC assets held by the ${advisors.toLocaleString()} contact${advisors === 1 ? "" : "s"} `
    + `in view who have a book with us, across ${seen.size.toLocaleString()} `
    + `account${seen.size === 1 ? "" : "s"}. Each account is counted once even when `
    + `several advisors on a team share it, so these figures do not double count. `
    + (review ? `${review.toLocaleString()} of those advisors were matched to the CRM on name rather than a confirmed identifier. ` : "")
    + (economic ? `${economic.toLocaleString()} are included through inferred ACT economic links; those links attribute the book only and do not approve contact identity. ` : "")
    + `Firm-wide the book is ${fmtMoney(ACT_ASSETS.totals.acv)} All-Cap, `
    + `${fmtMoney(ACT_ASSETS.totals.lcv)} Large-Cap, ${fmtMoney(ACT_ASSETS.totals.mf)} EICIX and `
    + `${fmtMoney(ACT_ASSETS.totals.midcap || 0)} Mid-Cap. `
    + `Source: Act! CRM account records, ${String(ACT_ASSETS.as_of).slice(0, 10)}.`;
}

function renderEstimatedAum(estimate){
  document.getElementById("estimatedAum").textContent = fmtMoney(estimate.equities + estimate.funds);
  const geography = estimate.placements
    ? "In the national view, each firm's pool is allocated by its share of firm-office advisor placements in the current viewport; the lightweight national layer does not carry advisor identities."
    : "In detailed views, each firm's pool is allocated by distinct mapped advisors in the current viewport divided by that firm's distinct mapped advisors nationally.";
  document.getElementById("estimatedAumHelp").textContent =
    `Relevant AUM combines ${fmtMoney(estimate.equities)} in equities and ${fmtMoney(estimate.funds)} in funds or ETFs. Total regulatory AUM allocated to this view is ${fmtMoney(estimate.aum)}. ` +
    `The product pools use ADV Item 5.K percentages applied to non-pooled regulatory AUM. Equities means exchange-traded equity securities. Funds/ETFs means securities issued by registered investment companies or BDCs. ` +
    `${geography} Allocations are capped at 100% and summed across firms. ` +
    `These are directional opportunity estimates—not actual product holdings—and discretionary share is not applied because the ADV does not cross-tab it by asset type. ` +
    `Coverage in this view: AUM ${estimate.aumCoverage.toLocaleString()} of ${estimate.firms.toLocaleString()} firms; ` +
    `Equities ${estimate.equityCoverage.toLocaleString()} of ${estimate.firms.toLocaleString()} firms; ` +
    `Funds/ETFs ${estimate.fundCoverage.toLocaleString()} of ${estimate.firms.toLocaleString()} firms.`;
}

function refreshPanel(){
  if (scope === "US") return refreshPanelNational();
  const vis = visibleFeatures();

  const shown = selectedFirms.length
    ? vis.filter(f => passesFilters(f.properties)) : vis;
  const panelFeatures = vis;
  const extra=visibleListActContacts();
  const nAdv = countAdvisors(shown)+extra.length;
  countEl.hidden = true;
  document.getElementById("kpiAdvisors").textContent = nAdv.toLocaleString();
  document.getElementById("kpiNote").hidden = true;
  // The whole-scope figures need a further full pass over ALL but are only read
  // when the tooltip is opened, so they are deferred to that moment.
  setScopeTotals(() => {
    const scoped = ALL.filter(f => passesBase(f.properties) &&
      (!selectedFirms.length || selectedFirms.includes(f.properties.fc)));
    const offices = new Set(scoped.map(f => addrKey(f.properties))).size;
    const firms = new Set(scoped.map(f => f.properties.fc)).size;
    const viewOffices = new Set(shown.map(f => addrKey(f.properties))).size;
    const viewFirms = new Set(shown.map(f => f.properties.fc)).size;
    return `In view: ${nAdv.toLocaleString()} distinct advisors, ${viewOffices.toLocaleString()} offices, ${viewFirms.toLocaleString()} firms. ` +
      `Filtered ${scopeLabel(scope)} scope: ${(countAdvisors(scoped)+matchingActContacts().length).toLocaleString()} distinct advisors, ` +
      `${offices.toLocaleString()} physical office${offices === 1 ? "" : "s"}, ` +
      `${firms.toLocaleString()} firm${firms === 1 ? "" : "s"}.`;
  });
  renderEstimatedAum(estimateAumFromAdvisors(shown));
  // Same feature set the counts above are drawn from, so "advisors in view" and
  // "our assets in view" can never describe different populations.
  renderEicAssets([
    ...shown.map(f => f.properties.id),
    ...extra.map(contact => contact.contactKey),
  ]);

  // firm rollup, scoped to view, counting distinct advisors
  const agg = {};
  panelFeatures.forEach(f => {
    const p = f.properties;
    const a = (agg[p.fc] ||= { firm: p.f, crd: p.fc, ids: new Set(), dualIds: new Set(),
                              score: p.s, fit: p.sf, size: p.sz, raum: p.ra,
                              offices: new Set() });
    a.ids.add(p.id);
    if (p.d === 1) a.dualIds.add(p.id);
    a.offices.add(p.a + "|" + p.c);
  });
  const bounds=map.getBounds();
  const additions=selectedFirms.length ? matchingActContacts(true).filter(a=>a.coordinates && bounds.contains(a.coordinates)) : extra;
  for(const a of Object.values(agg))a.secCount=a.ids.size;
  for(const contact of additions){
    const crd=String(contact.firmCrd||"");
    if(!crd)continue;
    const firm=NAT_FIRM_BY_CRD.get(crd);
    const a=agg[crd] ||= {firm:firm?.[0]||firmLabelForCrd(crd)||"Firm "+crd,crd,
      ids:new Set(),dualIds:new Set(),offices:new Set(),score:firm?.[2],raum:firm?.[3]};
    a.ids.add(contact.contactKey);
  }
  FIRMS = sortFirms(Object.values(agg).map(a => ({
    firm: a.firm, crd: a.crd, advisors: a.ids.size, dual: a.dualIds.size,
    offices: a.offices.size, score: a.score,
    fit: a.fit, size: a.size, raum: a.raum,
    book:firmSort==="assets" && ACT_ASSETS ? teamBook([...a.ids])?.total||0 : null,
    relevantAum: relevantAumForFirm(a.crd, a.secCount||0),
  })));
  renderFirms(document.getElementById("search").value.trim().toLowerCase());
  refreshActiveFilters();
}

// national panel: everything is derived from the office aggregate, so advisor
// counts are sums over offices rather than distinct CRDs. One advisor filed at
// two offices counts twice -- said plainly in the headline rather than implied.
function refreshPanelNational(){
  /* Until the office array lands these counts have nothing to count, and
   * "0 advisors, 0 offices, 0 firms" is a statement about the country rather
   * than about the download. An em dash says the same thing honestly. */
  if (!NAT_DETAIL_READY){
    countEl.hidden = true;
    document.getElementById("kpiAdvisors").textContent = "—";
    const note = document.getElementById("kpiNote");
    note.hidden = false;
    note.textContent = NAT_DETAIL_ERROR
      ? `Office detail is unavailable — ${NAT_DETAIL_ERROR}. The heat map is still usable.`
      : NATIONAL_DETAIL_REASON || (natDetailPromise
          ? "Loading office detail — the heat map is complete, the counts are not."
          : "The heat map is ready; office-level counts are loading separately.");
    setScopeTotals(() => NAT_DETAIL_ERROR
      ? "Office detail is unavailable; national totals cannot be calculated."
      : "Office detail is still loading.");
    document.getElementById("estimatedAum").textContent = "—";
    document.getElementById("estimatedAumHelp").textContent = NAT_DETAIL_ERROR
      ? "National Relevant AUM is unavailable because firm-office detail could not be loaded."
      : "National Relevant AUM will appear when firm-office detail finishes loading.";
    // Never leave the regional viewport's EIC book under a national map.
    renderEicNational();
    FIRMS = [];
    document.getElementById("showMoreFirms").hidden=true;
    document.getElementById("firmCountHint").textContent="National firm detail";
    document.getElementById("firmListMeta").textContent = NAT_DETAIL_ERROR
      ? "Firm list unavailable"
      : "Firm list loading";
    document.getElementById("firms").innerHTML = `<p class="hint">${NAT_DETAIL_ERROR
      ? "National firm detail is unavailable."
      : "Loading national firm detail…"}</p>`;
    refreshActiveFilters();
    return;
  }
  const bounds = map.getBounds();
  const vis = NAT.offices.filter(o => natPassesBase(o) && bounds.contains([o[1], o[0]]));
  const shown = selectedFirms.length
    ? vis.filter(o => selectedFirms.includes(natFirmCrd(o))) : vis;

  const adv = shown.reduce((s, o) => s + o[2], 0);
  countEl.hidden = true;
  document.getElementById("kpiAdvisors").textContent = adv.toLocaleString();
  const kpiNote = document.getElementById("kpiNote");
  kpiNote.hidden = !natTruncated;
  kpiNote.textContent = natTruncated
    ? `Drawing the largest ${NAT_CAP.toLocaleString()} of ${shown.length.toLocaleString()} firm-offices — zoom in for the rest.`
    : "";
  setScopeTotals(() => {
    const scoped = NAT.offices.filter(natPasses);
    const placements = scoped.reduce((sum, office) => sum + office[2], 0);
    const offices = new Set(scoped.map(office => office[7])).size;
    const firms = new Set(scoped.map(natFirmCrd)).size;
    const viewOffices = new Set(shown.map(o => o[7])).size;
    const viewFirms = new Set(shown.map(natFirmCrd)).size;
    return `In view: ${adv.toLocaleString()} firm-office placements, ${viewOffices.toLocaleString()} offices, ${viewFirms.toLocaleString()} firms. An advisor can count at multiple offices. ` +
      `Filtered national scope: ${placements.toLocaleString()} placements, ` +
      `${offices.toLocaleString()} physical office${offices === 1 ? "" : "s"}, ` +
      `${firms.toLocaleString()} firm${firms === 1 ? "" : "s"}.`;
  });
  renderEstimatedAum(estimateAumFromPlacements(shown));
  // The national layer carries office placements, NOT advisor identities, so
  // there is no honest way to say whose book is in the VIEWPORT. There is an
  // honest way to say what the book IS, which is what this shows -- labelled
  // "United States" so the two are never confused.
  renderEicNational();

  const agg = {};
  vis.forEach(o => {
    const info = natFirm(o), crd = natFirmCrd(o);
    const a = (agg[crd] ||= { firm: info[0], crd, score: info[2], raum:info[3], advisors: 0,
                            offices: new Set(), states: new Set() });
    a.advisors += o[2];
    a.offices.add(o[7]);
    a.states.add(NAT.states[o[6]]);
  });
  FIRMS = sortFirms(Object.values(agg).map(a => ({
    firm: a.firm, crd: a.crd, advisors: a.advisors, offices: a.offices.size,
    reachStates: a.states.size, dual: 0,
    score: a.score, fit: null, size: null, raum: a.raum,
    // national rows count placements, so allocate on the placement denominator
    relevantAum: relevantAumForFirm(a.crd, a.advisors, true),
  })));
  renderFirms(document.getElementById("search").value.trim().toLowerCase());
  refreshActiveFilters();
}

function sortFirms(arr){
  const order=document.getElementById("firmOrder");
  order.querySelector('[value="assets"]').disabled=scope==="US"||!ACT_ASSETS;
  order.value=firmSort==="assets" && (scope==="US"||!ACT_ASSETS)?"advisors":firmSort;
  if (order.value==="name") return arr.sort((a,b)=>firmLabel(a.firm).localeCompare(firmLabel(b.firm)));
  if (order.value==="assets") return arr.sort((a,b)=>b.book-a.book||b.advisors-a.advisors);
  if (firmSort === "relevant")
    return arr.sort((a, b) => (b.relevantAum ?? -1) - (a.relevantAum ?? -1)
                              || b.advisors - a.advisors || a.firm.localeCompare(b.firm));
  return arr.sort((a, b) => b.advisors - a.advisors
                            || (b.relevantAum ?? -1) - (a.relevantAum ?? -1)
                            || a.firm.localeCompare(b.firm));
}

let FIRMS = [];
let firmsExpanded=false, firmQuery="";
function firmActions(f){
  return `<button type="button" class="firm-details" data-firm-profile="${esc(f.crd)}"
    aria-label="Details for ${esc(f.firm)}" title="Firm details">›</button>
    <button type="button" class="firm-exclude" data-exclude-firm="${esc(f.crd)}"
    aria-label="Exclude ${esc(f.firm)} from map" title="Exclude ${esc(f.firm)} from map">×</button>`;
}
function renderFirms(q){
  const box = document.getElementById("firms");
  const collisions=new Map();
  for(const f of FIRMS){const key=firmLabel(f.firm).toLowerCase();collisions.set(key,(collisions.get(key)||0)+1);}
  const list = q ? FIRMS.filter(f => firmLabel(f.firm).toLowerCase().includes(q) || f.firm.toLowerCase().includes(q) || String(f.crd).includes(q)) : FIRMS;
  const count=document.getElementById("firmCountHint");
  count.textContent=FIRMS.length.toLocaleString()+(FIRMS.length===1?" firm":" firms")+" · Select to filter, × to exclude";
  if(q!==firmQuery){firmQuery=q;firmsExpanded=false;}
  const limit=firmsExpanded?250:6;
  const more=document.getElementById("showMoreFirms");
  const collapse=document.getElementById("collapseFirms");
  collapse.hidden=!firmsExpanded || list.length<=6;
  collapse.onclick=()=>more.click();
  more.hidden=list.length<=6;
  more.textContent=firmsExpanded?"Show less ▴":"Show more ▾";
  more.setAttribute("aria-expanded",String(firmsExpanded));
  more.onclick=()=>{
    firmsExpanded=!firmsExpanded;
    renderFirms(q);
    if(!firmsExpanded){
      document.getElementById("panel").scrollTop=0;
      more.focus({preventScroll:true});
    }
  };
  const meta=document.getElementById("firmListMeta");
  meta.hidden=list.length<=250 || !firmsExpanded;
  meta.textContent="Showing the first 250 firms. Search to narrow the results.";
  box.replaceChildren();
  if (!list.length && !q){
    box.innerHTML='<p class="hint">No firms in view. Zoom out or clear a filter.</p>';
    return;
  }
  list.slice(0, limit).forEach(f => {
    const on = selectedFirms.includes(f.crd);
    // A button, not a div. The whole firm list was keyboard-unreachable while
    // the roster beside it already used role="button" tabindex="0" -- the same
    // control in two shapes. A native button brings focus, Enter/Space and
    // screen-reader semantics for free.
    const row = document.createElement("button");
    row.type = "button";
    row.className = "frow" + (on ? " active" : "");
    row.setAttribute("aria-pressed", String(on));
    const col = on ? firmColor[f.crd] : cssVar("--accent");
    if (on) row.style.setProperty("--firm-col", col);
    const group=document.createElement("div");
    group.className="firm-line";
    const byAssets=document.getElementById("firmOrder").value==="assets";
    const metric=byAssets?(money(f.book)||"—"):f.relevantAum==null?"—":fmtMoney(f.relevantAum);
    row.title=f.firm+" · CRD "+f.crd;
    row.innerHTML=`<span class="fn">${on?"✓ ":""}${esc(firmLabel(f.firm))}${collisions.get(firmLabel(f.firm).toLowerCase())>1?" · "+esc(f.crd):""}</span>
      <b title="${scope==="US"?"Advisor placements":"Advisors"}">${f.advisors.toLocaleString()}</b>
      <small>${f.offices.toLocaleString()} office${f.offices===1?"":"s"}</small>
      <small title="${byAssets?"EIC assets":"Relevant AUM"}">${esc(metric)}${byAssets?" EIC":""}</small>`;
    row.onclick=()=>pickFirm(f.crd,{ctrlKey:true});
    group.append(row);
    group.insertAdjacentHTML("beforeend",firmActions(f));
    box.append(group);
  });
  if(!q)return;
  // Firms outside the current results have no local counts. Keep them separate.
  const local=new Set(FIRMS.map(f=>String(f.crd)));
  const others=[];
  for(const [id,[name]] of NAT_FIRM_BY_CRD){
    if(local.has(id)||excludedFirms.has(id))continue;
    if(!id.includes(q)&&!name.toLowerCase().includes(q)&&!firmLabel(name).toLowerCase().includes(q))continue;
    others.push({crd:id,firm:name});
    if(others.length===21)break;
  }
  if(!list.length&&!others.length){
    box.innerHTML='<p class="hint">No matching firms. <button class="mini" type="button">Clear search</button></p>';
    box.querySelector("button").onclick=()=>{
      const search=document.getElementById("search");search.value="";search.focus();renderFirms("");
    };
  }
  if(!others.length)return;
  box.insertAdjacentHTML("beforeend",'<div class="firm-outside">Outside current results</div>');
  for(const f of others.slice(0,20)){
    const on=selectedFirms.includes(f.crd);
    const group=document.createElement("div");
    group.className="firm-line";
    group.innerHTML=`<button class="frow${on?" active":""}" type="button" aria-pressed="${on}" title="${esc(f.firm)}">
      <span class="fn">${on?"✓ ":""}${esc(firmLabel(f.firm))}</span><small>CRD ${esc(f.crd)}</small></button>${firmActions(f)}`;
    group.firstElementChild.onclick=()=>{
      if(!on && scope!=="US" && !ALL.some(a=>String(a.properties.fc)===f.crd)
          && !matchingActContacts(true).some(a=>String(a.firmCrd)===f.crd)){
        openFirmOverview(f.crd);
        showNotice("No advisors for this firm in the current area. See firm details for other locations.");
        return;
      }
      pickFirm(f.crd,{ctrlKey:true});
    };
    box.append(group);
  }
  if(others.length>20)box.insertAdjacentHTML("beforeend",'<p class="hint">Refine your search for more firms.</p>');
}

function pickFirm(crd, event={}){
  crd = String(crd);
  if(excludedFirms.delete(crd))renderExcludedFirms();
  const i = selectedFirms.indexOf(crd);
  const additive = event.ctrlKey || event.metaKey || event.shiftKey;
  if (additive){
    if (i >= 0) selectedFirms.splice(i, 1);
    else selectedFirms.push(crd);
  } else {
    selectedFirms = (selectedFirms.length === 1 && i === 0) ? [] : [crd];
  }
  syncFirmColors();
  document.getElementById("clearFirms").hidden = !selectedFirms.length;
  // Only move the map when the pick would otherwise show nothing. Fitting on every
  // pick threw a statewide firm's bounds at the viewport and zoomed back out to GA,
  // losing the area the user had navigated to.
  redraw(selectedFirms.length > 0 && !anySelectedInView());
}

function anySelectedInView(){
  const b = map.getBounds();
  if (scope === "US"){
    return NAT.offices.some(o => natPasses(o) && b.contains([o[1], o[0]]));
  }
  return ALL.some(f => {
    if (!passesFilters(f.properties)) return false;
    const [lon, lat] = f.geometry.coordinates;
    return b.contains([lat, lon]);
  });
}
document.getElementById("clearFirms").addEventListener("click", () => {
  selectedFirms = []; firmColor = {};
  document.getElementById("clearFirms").hidden = true;
  redraw();
});

// ---- people, registration + sales-activity filters ----
const ROLE_FILTER_LABELS = { key:"Key Person", dd:"Research", scheduler:"Scheduler" };
function syncRoleFilterUI(){
  const unavailable = scope === "US" || !Dial.state.flagsReady;
  document.querySelectorAll("#roleToggle button").forEach(button => {
    button.setAttribute("aria-pressed", roleSel.has(button.dataset.role));
    button.disabled = unavailable;
    button.title = scope === "US" ? "Choose a state or territory to filter people"
      : !Dial.state.flagsReady ? (Dial.state.flagsProblem || "People labels are still loading")
      : ROLE_FILTER_LABELS[button.dataset.role];
  });
}
document.getElementById("roleToggle").addEventListener("click", event => {
  const button = event.target.closest("button[data-role]");
  if (!button) return;
  if (!Dial.state.flagsReady) return showNotice(Dial.state.flagsProblem || "People labels are still loading.");
  const kind = button.dataset.role;
  if (roleSel.has(kind)) roleSel.delete(kind); else roleSel.add(kind);
  syncRoleFilterUI();
  redraw();
});
document.getElementById("regToggle").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  reg = b.dataset.reg;
  [...e.currentTarget.children].forEach(x => x.setAttribute("aria-pressed", x === b));
  redraw();
});
const lastEmailedSelect = document.getElementById("lastEmailed");
const lastCalledSelect = document.getElementById("lastCalled");
const joinedFirmSelect = document.getElementById("joinedFirm");
const ACTIVITY_SCOPE_TOGGLES = {
  email:document.getElementById("emailScopeToggle"),
  call:document.getElementById("callScopeToggle"),
};
const ACTIVITY_SELECT_TEXT = {
  '':'Any', d30:'Within 30d', d90:'31–90d', d180:'91–180d',
  older:'181d+', none:'Not observed',
};

function activityFilterSignature(kind){
  return JSON.stringify([
    kind, scope, scopeRequest, Math.floor(Date.now() / FILTER_DAY_MS),
    kind === 'email' ? lastCalled : lastEmailed, emailScope, callScope,
    selectedFirms, selectsOnly, [...aumSel].sort(), [...roleSel].sort(), reg, joinedFirm,
    ownerOnly, rankedOnly, [...excludedFirms].sort(), continentalOnly,
    contactableOnly, quickAct, quickDirect, quickEmail, quickPhone, assetsOnly, [...assetProducts].sort(), SUPPORT.act, lassoPolygon,
    CONTACTS_READY, SUPPORT.owner, SUPPORT.barrons, SUPPORT.forbes,
  ]);
}

function activityOptionStats(kind){
  const key = activityFilterSignature(kind);
  const cached = activityOptionCache.get(kind);
  if (cached && cached.key === key) return cached.stats;
  const rows = activitySource(kind).rows;
  const stats = summarizeActivityOptions(ALL, rows, p => passesFilters(p, kind));
  activityOptionCache.set(kind, { key, stats });
  return stats;
}

function activityChoiceExplanation(label, value, stats, cleared=false){
  const detail = [];
  if (stats.excludedByOtherFilters)
    detail.push(`${stats.excludedByOtherFilters.toLocaleString()} observed in this scope `
      + `${stats.excludedByOtherFilters === 1 ? 'is' : 'are'} excluded by the other active filters`);
  if (stats.outsideScopeOrUnmapped)
    detail.push(`${stats.outsideScopeOrUnmapped.toLocaleString()} `
      + `${stats.outsideScopeOrUnmapped === 1 ? 'is' : 'are'} outside this scope or no longer mapped`);
  return `${cleared ? `Cleared ${label.toLowerCase()}: ` : ''}`
    + `No advisors match ${label.toLowerCase()}: ${ACTIVITY_FILTER_LABELS[value]} `
    + `under the current ${scopeLabel(scope)} filters.`
    + (detail.length ? ` Of your observed activity, ${detail.join('; ')}.` : '')
    + (cleared ? '' : ' The map was left unchanged.');
}

function paintActivityOptions(element, kind, ready){
  const stats = ready ? activityOptionStats(kind) : null;
  for (const option of element.options) {
    const value = option.value;
    const count = stats && Object.hasOwn(stats.counts, value)
      ? stats.counts[value] : null;
    option.textContent = count == null
      ? ACTIVITY_SELECT_TEXT[value]
      : `${ACTIVITY_SELECT_TEXT[value]} · ${count.toLocaleString()}`;
    option.disabled = value !== '' && count === 0;
  }
}

function clearUnreachableActivitySelections(){
  if (scope === 'US' || directoryIds) return;
  const configs = [
    ['email', 'Last emailed', () => lastEmailed, value => { lastEmailed = value; }, activityState('email')],
    ['call', 'Last called', () => lastCalled, value => { lastCalled = value; }, activityState('call')],
  ];
  for (const [kind, label, getValue, setValue, state] of configs) {
    const value = getValue();
    if (!value || state !== 'ready') continue;
    const stats = activityOptionStats(kind);
    if (stats.counts[value]) continue;
    setValue('');
    activityOptionCache.clear();
    showNotice(activityChoiceExplanation(label, value, stats, true));
  }
}

function syncActivityFilterUI(){
  if (!lastEmailedSelect || !lastCalledSelect || !joinedFirmSelect) return;
  lastEmailedSelect.value = lastEmailed;
  lastCalledSelect.value = lastCalled;
  joinedFirmSelect.value = joinedFirm;
  const national = scope === "US";
  joinedFirmSelect.disabled = national;
  for (const [kind, element, noun] of [['email', lastEmailedSelect, 'email activity'],
                                       ['call', lastCalledSelect, 'recorded calls']]) {
    const state = activityState(kind), team = activityScope(kind) === 'team';
    element.disabled = national || state !== "ready";
    paintActivityOptions(element, kind, !national && state === 'ready');
    element.title = state === "failed"
      ? `${team ? 'Team' : 'Your'} ${noun} ${kind === 'email' ? 'is' : 'are'} unavailable.`
      : state === "ready" ? "" : `Loading ${team ? 'team' : 'your'} ${noun}…`;
    for (const button of ACTIVITY_SCOPE_TOGGLES[kind].querySelectorAll("button")) {
      button.setAttribute("aria-pressed", String(button.dataset.scope === activityScope(kind)));
      button.disabled = national;
    }
  }
}
function wireActivitySelect(element, ready, getValue, setValue, label){
  const kind = element === lastEmailedSelect ? 'email' : 'call';
  element.addEventListener("focus", () => loadActivityFilters().catch(() => {}));
  element.addEventListener("change", () => {
    if (!ready()) { element.value = getValue(); return; }
    const value = element.value;
    const stats = activityOptionStats(kind);
    if (value && !stats.counts[value]) {
      element.value = getValue();
      showNotice(activityChoiceExplanation(label, value, stats));
      return;
    }
    setValue(value);
    activityOptionCache.clear();
    redraw();
    if (element.value) reportFilterReach(
      `No advisors match the ${label.toLowerCase()} filter.`, label.toLowerCase());
  });
}
wireActivitySelect(lastEmailedSelect, () => activityState('email') === "ready",
  () => lastEmailed, value => { lastEmailed = value; }, "Last emailed");
wireActivitySelect(lastCalledSelect, () => activityState('call') === "ready",
  () => lastCalled, value => { lastCalled = value; }, "Last called");
/* Me | Team beside each activity filter. Switching keeps the chosen age band:
 * "within 30 days" is the question, the toggle only changes whose activity
 * answers it. The team overlay loads the first time it is asked for; if the
 * band then matches nobody, the usual unreachable-choice rule clears it. */
for (const kind of ['email', 'call']) {
  ACTIVITY_SCOPE_TOGGLES[kind].addEventListener("click", e => {
    const button = e.target.closest("button[data-scope]");
    if (!button || button.disabled || button.dataset.scope === activityScope(kind)) return;
    const which = button.dataset.scope;
    if (kind === 'email') emailScope = which; else callScope = which;
    activityOptionCache.clear();
    syncFilterButtons(); redraw();
    loadActivitySource(kind, which).then(() => {
      if (activityScope(kind) !== which) return;
      clearUnreachableActivitySelections();
      syncFilterButtons(); redraw();
    }).catch(() => {});
  });
}
joinedFirmSelect.addEventListener("change", () => {
  joinedFirm = joinedFirmSelect.value;
  redraw();
  if (joinedFirm) reportFilterReach(
    "No advisors match the joined-firm range.", "recent firm joins");
});
// Both contact filters can empty the view -- "has assets" especially, since
// the CRM populates it for under 8% of contacts. An empty map reads as broken
// rather than as a result, so each fits to what survives and says so when
// nothing does, exactly as the ranked filter already does.
/* Both switches ask a question only contacts.json can answer, so they stay
 * DISABLED until it arrives -- roughly 400ms on a warm load, longer on a cold
 * one. A switch that silently reports "no advisors here are reachable" while
 * the file is still in flight is not a slow answer, it is a wrong one, and it
 * looks exactly like a real result.
 */
const CONTACT_SWITCHES = [];

function syncContactSwitches(){ CONTACT_SWITCHES.forEach(fn => fn()); }

function wireContactSwitch(id, get, set, emptyMsg, label){
  const box = document.getElementById(id);
  if (!box) return () => {};
  const sync = () => {
    box.checked = get();
    box.disabled = scope === "US" || !CONTACTS_READY;
    const shell = box.closest(".switch");
    shell.classList.toggle("on", get());
    shell.classList.toggle("switch-waiting", scope !== "US" && !CONTACTS_READY);
    shell.title = CONTACTS_READY ? ""
      : CONTACTS_ERROR ? `Contact details unavailable — ${CONTACTS_ERROR}`
      : "Loading contact details…";
  };
  CONTACT_SWITCHES.push(sync);
  box.addEventListener("change", () => {
    if (!CONTACTS_READY){ box.checked = false; return; }
    set(box.checked);
    sync();
    redraw();
    if (!get()) return;
    reportFilterReach(emptyMsg, label);
  });
  return sync;
}
const syncDirectUI = wireContactSwitch("directOnly",
  () => quickDirect, v => { quickDirect = v; },
  "No advisors with direct lines match the current filters.", "advisors with direct lines");
const syncContactableUI = wireContactSwitch("contactableOnly",
  () => contactableOnly, v => { contactableOnly = v; },
  "No advisors with contact data match the current filters.",
  "advisors with contact data");

// Asset availability is independent of contacts.json. Coupling this control to
// CONTACTS_READY was the source of two conflicting truths: summaries used the
// canonical account artifact while the filter used stale contact-side fields.
const assetProductToggle = document.getElementById("assetProductToggle");
function syncAssetsUI(){
  if (!assetProductToggle) return;
  const available = SUPPORT.act === "ready";
  for (const button of assetProductToggle.querySelectorAll("[data-product]")){
    button.disabled = scope === "US" || !available;
    button.setAttribute("aria-pressed", assetsOnly && (button.dataset.product === "any"
      ? !assetProducts.size : assetProducts.has(button.dataset.product)));
  }
  const status = document.getElementById("assetFilterStatus");
  if (status){
    status.hidden = scope === "US" || available;
    status.textContent = SUPPORT.act === "failed"
      ? "EIC account book unavailable. Reload to try again."
      : "Loading EIC account book...";
  }
}
assetProductToggle.addEventListener("click", event => {
  const button = event.target.closest("[data-product]");
  if (!button || button.disabled || scope === "US" || SUPPORT.act !== "ready") return;
  const next = AssetProductFilters.transition(assetsOnly, [...assetProducts], button.dataset.product);
  assetsOnly = next.assetsOnly;
  refill(assetProducts, next.assetProducts);
  syncAssetsUI();
  redraw();
  if (assetsOnly)
    reportFilterReach("No advisors with the selected EIC assets match the current filters.",
                      "advisors with the selected EIC assets");
});

const ownerBox = document.getElementById("ownerOnly");
function syncOwnerUI(){
  ownerBox.checked = ownerOnly;
  const available = SUPPORT.owner === "ready";
  ownerBox.disabled = scope === "US" || !available;
  const shell = ownerBox.closest(".switch");
  shell.classList.toggle("on", ownerOnly);
  shell.classList.toggle("switch-waiting", scope !== "US" && !available);
  shell.title = SUPPORT.owner === "failed"
    ? `Ownership roles unavailable — ${SUPPORT_ERROR.owner}`
    : (!available ? "Loading ownership roles…" : "");
}
ownerBox.addEventListener("change", () => {
  if (SUPPORT.owner !== "ready"){
    ownerBox.checked = ownerOnly;
    return;
  }
  ownerOnly = ownerBox.checked;
  syncOwnerUI();
  redraw();
});

const rankedBox = document.getElementById("rankedOnly");
function syncRankedUI(){
  rankedBox.checked = rankedOnly;
  const available = SUPPORT.barrons === "ready" && SUPPORT.forbes === "ready";
  rankedBox.disabled = scope === "US" || !available;
  const shell = rankedBox.closest(".switch");
  shell.classList.toggle("on", rankedOnly);
  shell.classList.toggle("switch-waiting", scope !== "US" && !available);
  const failures = [SUPPORT_ERROR.barrons, SUPPORT_ERROR.forbes].filter(Boolean);
  shell.title = failures.length
    ? `Advisor rankings unavailable — ${failures.join("; ")}`
    : (!available ? "Loading advisor rankings…" : "");
}
// Ranked advisors are 9,029 of 397,551 -- 2.3%, and 1.8-2.5% in every
// territory. Still thin enough that switching this on while zoomed into a
// metro can leave nothing on screen, which reads as a broken map rather than
// an empty result, so fit to what survives.
rankedBox.addEventListener("change", () => {
  if (SUPPORT.barrons !== "ready" || SUPPORT.forbes !== "ready"){
    rankedBox.checked = rankedOnly;
    return;
  }
  rankedOnly = rankedBox.checked;
  syncRankedUI();
  redraw();
  if (!rankedOnly) return;
  reportFilterReach("No ranked advisors match the current filters.", "ranked advisors");
});

// ---- targeting: 5.G(7) toggle + AUM presets ----
const selectsBox = document.getElementById("selectsOnly");
const aumBands = document.getElementById("aumBands");
const clearTgt = document.getElementById("clearTargeting");

function targetingDirty(){ return selectsOnly || raumActive(); }
function syncTargetingUI(){
  syncAumBounds();                    // keep the flattened predicate bounds in step
  aumBands.querySelectorAll("button").forEach(button =>
    button.setAttribute("aria-pressed", button.dataset.aum === "all"
      ? !aumSel.size : aumSel.has(button.dataset.aum)));
  clearTgt.hidden = !raumActive();
}
aumBands.addEventListener("click", e => {
  const button = e.target.closest("button"); if (!button) return;
  const band = button.dataset.aum;
  const additive = e.ctrlKey || e.metaKey || e.shiftKey;
  if (band === "all") aumSel.clear();
  else if (additive){
    aumSel.has(band) ? aumSel.delete(band) : aumSel.add(band);
  } else if (aumSel.size === 1 && aumSel.has(band)) aumSel.clear();
  else { aumSel.clear(); aumSel.add(band); }
  const clearedFirmFocus = scope === "US" && selectedFirms.length > 0;
  if (clearedFirmFocus){
    selectedFirms = []; syncFirmColors();
    document.getElementById("clearFirms").hidden = true;
  }
  syncTargetingUI();
  redraw(clearedFirmFocus ? "national" : false);
  if (clearedFirmFocus)
    showNotice("Cleared the selected-firm comparison to show the national AUM heatmap.");
});
selectsBox.addEventListener("change", () => {
  selectsOnly = selectsBox.checked;
  selectsBox.closest(".switch").classList.toggle("on", selectsOnly);
  syncTargetingUI();
  redraw();
});
// `on` is the state to leave 5.G(7) in: "reset all" restores the default, while
// relaxing filters to reveal a specific advisor has to be able to clear it.
function resetTargeting(on=false){
  selectsOnly = !!on;
  selectsBox.checked = selectsOnly;
  selectsBox.closest(".switch").classList.toggle("on", selectsOnly);
  aumSel.clear();
  syncTargetingUI();
}
clearTgt.addEventListener("click", () => {
  aumSel.clear();
  syncTargetingUI();
  redraw();
});

// reflect the default (5.G(7) on) in the control at startup
selectsBox.checked = selectsOnly;
selectsBox.closest(".switch").classList.toggle("on", selectsOnly);
syncTargetingUI();

// ---- firm-list sort (advisors / relevant AUM) ----
document.getElementById("firmOrder").onchange=e=>{
  firmSort=e.target.value;
  try{localStorage.setItem("map.firmOrder",firmSort);}catch{}
  refreshPanel();
};
for(const b of document.querySelectorAll("#firmSort [data-sort]"))b.setAttribute("aria-pressed",String(b.dataset.sort===firmSort));
document.getElementById("firmSort").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  firmSort = b.dataset.sort;
  try { localStorage.setItem("map.firmOrder",firmSort); }catch{}
  [...e.currentTarget.children].forEach(x => x.setAttribute("aria-pressed", x === b));
  refreshPanel();
});
// ---- firm search ----
document.getElementById("search").addEventListener("input", e =>
  renderFirms(e.target.value.trim().toLowerCase()));

function firmLabelForCrd(crd){
  const local = FIRMS.find(f => String(f.crd) === String(crd));
  if (local) return local.firm;
  const national = NAT?.firms?.find(f => String(f[1]) === String(crd));
  return national ? national[0] : `CRD ${crd}`;
}

let firmNavigationRequest = 0;

async function showFirmOffices(crd, targetScope=scope){
  const intent = ++firmNavigationRequest;
  crd = String(crd);
  focusedAdvisorId = null; focusedAdvisorLabel = "";
  if (targetScope === "US") return focusFirmNational(crd, false, intent);
  if (scope !== targetScope){
    const outcome = await switchScope(targetScope);
    if (intent !== firmNavigationRequest || !outcome ||
        outcome.status !== "applied" || scope !== targetScope) return false;
  }
  const features = ALL.filter(f => String(f.properties.fc) === crd);
  if (!features.length) return false;
  const cleared = relaxFiltersForAdvisor(features, firmLabelForCrd(crd), false);
  setSelectedFirm(crd); redraw(true);
  const offices = new Set(features.map(f => addrKey(f.properties))).size;
  const suffix = cleared.length ? ` Cleared ${joinLabels(cleared)}.` : "";
  showNotice(`Showing ${offices.toLocaleString()} mapped office${offices === 1 ? "" : "s"} for ${firmLabelForCrd(crd)} in ${scopeLabel(targetScope)}.${suffix}`);
  return true;
}

async function showFirmAdvisors(crd, targetScope=scope, closeDrawer=true){
  const intent = ++firmNavigationRequest;
  crd = String(crd);
  focusedAdvisorId = null; focusedAdvisorLabel = "";
  if (targetScope === "US") return focusFirmNational(crd, closeDrawer, intent);
  if (scope !== targetScope){
    const outcome = await switchScope(targetScope);
    if (intent !== firmNavigationRequest || !outcome ||
        outcome.status !== "applied" || scope !== targetScope) return false;
  }
  const features = ALL.filter(f => String(f.properties.fc) === crd);
  if (!features.length){
    showNotice(`${firmLabelForCrd(crd)} has no mapped advisors in ${scopeLabel(targetScope)}.`);
    return false;
  }
  const cleared = relaxFiltersForAdvisor(features, firmLabelForCrd(crd), false);
  setSelectedFirm(crd); redraw(true);
  if (closeDrawer && openFirmCrd) closeFirmOverview();
  const advisors = new Set(features.map(f => f.properties.id)).size;
  const suffix = cleared.length ? ` Cleared ${joinLabels(cleared)}.` : "";
  showNotice(`Showing ${advisors.toLocaleString()} mapped advisor${advisors === 1 ? "" : "s"} for ${firmLabelForCrd(crd)} in ${scopeLabel(targetScope)}.${suffix}`);
  if (!closeDrawer && detailsCurrent?.type === "firm" && detailsCurrent.crd === crd)
    await openFirmOverview(crd, false, false);
  return true;
}

async function focusFirmNational(crd, closeDrawer=false, intent=null){
  if (intent == null) intent = ++firmNavigationRequest;
  const observedScopeRequest = scopeRequest;
  crd = String(crd);
  focusedAdvisorId = null; focusedAdvisorLabel = "";
  if (!NAT_DETAIL_READY){
    await loadNationalDetail(null, false);
    if (!NAT_DETAIL_READY || intent !== firmNavigationRequest ||
        scopeRequest !== observedScopeRequest) return false;
  }
  const offices = nationalOfficesForFirm(crd);
  if (!offices.length){
    showNotice(`${firmLabelForCrd(crd)} has no mapped national office.`);
    return false;
  }
  if (scope !== "US"){
    const outcome = await switchScope("US");
    if (intent !== firmNavigationRequest || !outcome ||
        outcome.status !== "applied" || scope !== "US") return false;
  }
  // Without this, selecting a firm that fails an active filter drew an empty
  // map with no explanation: renderNational fits and draws only offices that
  // pass, so a firm excluded by 5.G(7), the AUM band or the lasso simply
  // vanished. Relax exactly the filters that hide it, and say which.
  const cleared = relaxFiltersForFirmNational(offices);
  setSelectedFirm(crd); redraw(true);
  if (closeDrawer && openFirmCrd) closeFirmOverview();
  const suffix = cleared.length ? ` Cleared ${joinLabels(cleared)}.` : "";
  showNotice(`Showing all ${offices.length.toLocaleString()} mapped office${offices.length === 1 ? "" : "s"} for ${firmLabelForCrd(crd)}.${suffix}`);
  if (!closeDrawer && detailsCurrent?.type === "firm" && detailsCurrent.crd === crd)
    await openFirmOverview(crd, false, false);
  return true;
}

// The national counterpart of relaxFiltersForAdvisor: clear only the filters
// that would hide this firm's offices, and report what was cleared.
function relaxFiltersForFirmNational(offices){
  const cleared = [];
  const add = label => { if (!cleared.includes(label)) cleared.push(label); };
  if (continentalOnly && !offices.some(o => !OUTSIDE_CONTINENTAL.has(NAT.states[o[6]]))){
    setContinentalOnly(false, false); add("Continental U.S. only");
  }
  if (selectsOnly && !offices.some(natFirmSelects)){
    selectsOnly = false; selectsBox.checked = false;
    selectsBox.closest(".switch").classList.remove("on");
    add("Reports selecting outside managers");
  }
  if (AUM_BOUNDS.length && !offices.some(o => {
        const millions = natFirmRaum(o);
        return millions != null && inAumBands(millions * 1e6);
      })){
    aumSel.clear(); add("the firm AUM range");
  }
  if (lassoPolygon && !offices.some(o => pointInLasso(o[1], o[0]))){
    clearLasso(false); add("the map lasso");
  }
  syncTargetingUI(); syncFilterButtons();
  return cleared;
}

// Clicking a FIRM SEARCH RESULT means "take me to this firm", so it selects the
// firm and moves the map as well as opening the details drawer. That is
// deliberately different from the Details button on a row in "Firms in view",
// which stays non-destructive because there you are browsing a place and should
// not lose the view you navigated to.
async function navigateToFirm(crd){
  crd = String(crd);
  openFirmOverview(crd);
  // Prefer the detail we already hold: if the firm has advisors in the current
  // state or territory, stay there rather than dropping back to the national
  // aggregate, which carries no advisor identities.
  if (scope !== "US" && ALL.some(f => String(f.properties.fc) === crd))
    return showFirmAdvisors(crd, scope, false);
  return focusFirmNational(crd, false);
}

const ACTIVITY_FILTER_LABELS = {
  d30:"within 30 days", d90:"31–90 days", d180:"91–180 days",
  older:"181+ days", none:"not observed",
};
const JOINED_FILTER_LABELS = {
  d90:"within 90 days", d180:"91–180 days", d360:"181–360 days",
};

function refreshActiveFilters(){
  syncActivityFilterUI();
  const items = [];
  const add = (label, key) => items.push({ label, key });
  if (directoryIds) add("Only "+directoryIds.size.toLocaleString()+(directoryIds.size===1?" advisor":" advisors"),"directory");
  if (selectedFirms.length){
    const id=selectedFirms[0],name=NAT_FIRM_BY_CRD.get(id)?.[0]||FIRMS.find(f=>f.crd===id)?.firm;
    add(selectedFirms.length===1&&name ? firmLabel(name) : `${selectedFirms.length} selected firms`,"firms");
  }
  if (focusedAdvisorId) add(`Focused on ${focusedAdvisorLabel}`, "advisor");
  if (lassoPolygon) add("Map lasso", "lasso");
  if (mapListFilter) add(scope === "US" ? `Map list: ${mapListFilter.name} (choose an area)`
    : `On map: ${mapListFilter.name}`, "list");
  refreshListUsageBadges();
  if (mapSelectedIds.size) add(`${mapSelectedIds.size} selected for a list`, "list-selected");
  document.getElementById("clearMapList").hidden = !mapListFilter;
  const listsButton = document.getElementById("listsBtn");
  syncQuickFilters();
  listsButton.setAttribute("aria-label", listWorkspace ? `Lists for ${listWorkspace.owner.email}` : "Lists and saved audiences");
  if (raumActive())
    add(`Firm AUM ${[...aumSel].map(key => AUM_BANDS[key].label).join(", ")}`, "raum");
  if (selectsOnly) add("Reports selecting outside managers", "selects");
  if (scope !== "US"){
    if (roleSel.size) add(`People: ${[...roleSel].map(kind => ROLE_FILTER_LABELS[kind]).join(", ")}`, "roles");
    if (reg !== "all") add(reg === "dual" ? "Dually registered" : "RIA-only", "reg");
    for (const [key,rule] of Object.entries(mapOutreach?.interactions||{}))
      add(`${key==="meeting"?(rule.mode==="within"?"Met":"No meeting"):(rule.mode==="within"?"Replied":"No reply")} · ${rule.days}d`,key);
    if (mapOutreach && mapOutreach.kind!=="all") add(`${Outreach.names[mapOutreach.kind]} · ${mapOutreach.scope==="me"?"Me":"Team"} · ${mapOutreach.days}d`,"outreach");
    if (lastEmailed) add(`Last emailed${emailScope === "team" ? " (team)" : ""}: ${ACTIVITY_FILTER_LABELS[lastEmailed]}`, "lastEmailed");
    if (lastCalled) add(`Last called${callScope === "team" ? " (team)" : ""}: ${ACTIVITY_FILTER_LABELS[lastCalled]}`, "lastCalled");
    if (joinedFirm) add(`Joined firm: ${JOINED_FILTER_LABELS[joinedFirm]}`, "joinedFirm");
    if (ownerOnly) add("Owners/officers", "owner");
    // Distinct advisors, not pins -- an advisor filed at two offices is two
    // pins, and two numbers labelled the same thing must not disagree.
    let distinctCount;
    const distinct = () => {
      if(distinctCount)return distinctCount;
      const ids = new Set();
      for (const f of ALL) if (passesFilters(f.properties)) ids.add(f.properties.id);
      return distinctCount=ids.size.toLocaleString();
    };
    if (quickAct) add("In ACT!","crm");
    if (quickEmail) add("Email","email");
    if (quickPhone) add("Phone","phone");
    if (quickDirect) add("Direct line","direct");
    if (contactableOnly) add(`Email/phone · ${distinct()}`, "contactable");
    if (assetsOnly) add(`EIC assets: ${AssetProductFilters.label([...assetProducts])} (${distinct()})`, "assets");
    if (rankedOnly){
      // Distinct advisors, not pins. Counting rows here reported 35 against an
      // Advisors KPI of 33, because an advisor filed at two offices is two
      // pins; two numbers labelled the same thing must not disagree.
      add(`Ranked · ${distinct()}`, "ranked");
    }
  }
  if (excludedFirms.size)
    add(`${excludedFirms.size} firm${excludedFirms.size === 1 ? "" : "s"} excluded`, "excluded");
  const tally={aum:aumSel.size,firm:selectedFirms.length+excludedFirms.size,people:[rankedOnly,ownerOnly,quickDirect,contactableOnly,reg!=="all",joinedFirm].filter(Boolean).length,
    relationship:roleSel.size+Number(assetsOnly),sales:[mapOutreach && mapOutreach.kind!=="all",lastCalled,lastEmailed].filter(Boolean).length+Object.keys(mapOutreach?.interactions||{}).length};
  for (const node of document.querySelectorAll("[data-filter-count]")){
    const n=tally[node.dataset.filterCount]; node.textContent=n?" ("+n+")":"";
  }
  const visible=items.filter(i=>!["selects","crm","email","phone","ranked"].includes(i.key) && (i.key!=="assets"||assetProducts.size));
  const mobileActive=items.filter(i=>i.key!=="selects").length;
  document.querySelector("#mobileFilters span").textContent=mobileActive?"("+mobileActive+")":"";
  const wrap = document.getElementById("activeFilters");
  wrap.hidden=!visible.length;
  const chipOffset=wrap.scrollLeft;
  wrap.innerHTML = items.length
    ? items.map(item => `<button ${visible.includes(item)?"":"hidden"} class="filter-chip" data-clear-filter="${item.key}">${esc(item.label)}</button>`).join("")
    : `<span class="hint">None</span>`;
  wrap.scrollLeft=chipOffset;
  document.getElementById("filterState").hidden = false;
  document.getElementById("resetAll").hidden = !items.some(i=>i.key!=="selects");
}

function syncFilterButtons(){
  document.querySelectorAll("#regToggle button").forEach(b => b.setAttribute("aria-pressed", b.dataset.reg === reg));
  syncActivityFilterUI();
  syncRoleFilterUI();
  syncTargetingUI();
  syncOwnerUI();
  syncRankedUI();
  syncContactableUI();
  syncDirectUI();
  syncAssetsUI();
  renderExcludedFirms();
}

function resetAllFilters(){
  resetMapOutreach();
  mapListFilter = null;
  setDirectoryIds(null);
  mapSelectedIds.clear();
  reg = "all"; roleSel.clear(); lastEmailed = ""; lastCalled = ""; joinedFirm = "";
  emailScope = "me"; callScope = "me"; activityOptionCache.clear();
  ownerOnly = false;
  rankedOnly = false;
  quickAct=quickDirect=quickEmail=quickPhone=false;
  contactableOnly = false; assetsOnly = false;
  assetProducts.clear();
  excludedFirms.clear();
  resetTargeting(selectsOnly);
  selectedFirms = []; firmColor = {}; document.getElementById("clearFirms").hidden = true;
  focusedAdvisorId = null; focusedAdvisorLabel = "";
  clearSearch();
  clearLasso(false); syncFilterButtons(); redraw();
}

document.getElementById("resetAll").addEventListener("click", resetAllFilters);
document.getElementById("clearMapList").addEventListener("click", () => { mapListFilter = null; redraw(); });
document.getElementById("listsBtn").addEventListener("click", () => {
  if (listsBack && !listDetail && !audiencePreview) return closeListManager();
  ++listSelectionRequest;
  listDetail=null;
  audiencePreview=null;
  listMemberReturn=null;
  if (detailsCurrent) closeDetails();
  if (listsBack) {
    paintListManager();
    return focusListDialog("#listDirectorySearch");
  }
  openListManager().catch(error => showNotice(error.message || "Lists could not be opened."));
});
document.getElementById("activeFilters").addEventListener("click", e => {
  const button = e.target.closest("[data-clear-filter]"); if (!button) return;
  const key = button.dataset.clearFilter;
  if (key === "firms"){ selectedFirms = []; firmColor = {}; document.getElementById("clearFirms").hidden = true; }
  if (key === "advisor"){ focusedAdvisorId = null; focusedAdvisorLabel = ""; }
  if (key === "list-selected") mapSelectedIds.clear();
  if (key === "lasso") clearLasso(false);
  if (key === "directory") setDirectoryIds(null);
  if (key === "list") mapListFilter = null;
  if (key === "selects"){ selectsOnly = false; selectsBox.checked = false; selectsBox.closest(".switch").classList.remove("on"); }
  if (key === "raum"){ aumSel.clear(); syncTargetingUI(); }
  if (key === "roles") roleSel.clear();
  if (key === "reg") reg = "all";
  if (["meeting","reply","outreach"].includes(key)){
    const select=document.querySelector(key==="outreach"?"#geoKind":`#geoControls [data-interaction="${key}"] select`);
    select.value=key==="outreach"?"all":"";
    select.dispatchEvent(new Event("change",{bubbles:true}));
    return;
  }
  if (key === "lastEmailed") lastEmailed = "";
  if (key === "lastCalled") lastCalled = "";
  if (key === "joinedFirm") joinedFirm = "";
  if (key === "owner") ownerOnly = false;
  if (key === "ranked") rankedOnly = false;
  if (key === "crm") quickAct=false;
  if (key === "direct") quickDirect=false;
  if (key === "email") quickEmail=false;
  if (key === "phone") quickPhone=false;
  if (key === "contactable") contactableOnly = false;
  if (key === "assets"){ assetsOnly = false; assetProducts.clear(); }
  if (key === "excluded") excludedFirms.clear();
  syncFilterButtons(); redraw();
});

// ---- advisor search ----
const advOut = document.getElementById("advisorResults");
let searchTimer = null;

function joinLabels(labels){
  if (labels.length < 2) return labels[0] || "";
  if (labels.length === 2) return `${labels[0]} and ${labels[1]}`;
  return `${labels.slice(0, -1).join(", ")}, and ${labels[labels.length - 1]}`;
}

function captureAdvisorFilters(){
  return {
    selectedFirms:[...selectedFirms], selectsOnly, mapOutreach, quickAct, quickDirect, quickEmail, quickPhone,
    aum:[...aumSel], roles:[...roleSel], reg, lastEmailed, lastCalled, joinedFirm,
    emailScope, callScope, ownerOnly, rankedOnly, excluded:[...excludedFirms],
    contactableOnly, assetsOnly, assetProducts:[...assetProducts],
  };
}

function restoreAdvisorFilters(saved){
  selectedFirms = [...saved.selectedFirms];
  syncFirmColors();
  document.getElementById("clearFirms").hidden = !selectedFirms.length;
  selectsOnly = saved.selectsOnly;
  selectsBox.checked = selectsOnly;
  selectsBox.closest(".switch").classList.toggle("on", selectsOnly);
  refill(aumSel, saved.aum);
  refill(roleSel, saved.roles);
  reg = saved.reg;
  resetMapOutreach();
  mapOutreach=saved.mapOutreach || null;
  document.getElementById("geoOutreach").innerHTML=historyControls("geo",mapOutreach||{});
  lastEmailed = saved.lastEmailed || "";
  lastCalled = saved.lastCalled || "";
  emailScope = saved.emailScope === "team" ? "team" : "me";
  callScope = saved.callScope === "team" ? "team" : "me";
  activityOptionCache.clear();
  joinedFirm = saved.joinedFirm || "";
  ownerOnly = !!saved.ownerOnly;
  rankedOnly = !!saved.rankedOnly;
  quickAct=!!saved.quickAct; quickDirect=!!saved.quickDirect; quickEmail=!!saved.quickEmail; quickPhone=!!saved.quickPhone;
  contactableOnly = !!saved.contactableOnly;
  refill(assetProducts, AssetProductFilters.normalize(saved.assetProducts));
  assetsOnly = !!saved.assetsOnly || assetProducts.size > 0;
  excludedFirms = new Set(saved.excluded || []);
  syncTargetingUI(); syncFilterButtons();
}

function refill(set, values){
  set.clear();
  (values || []).forEach(v => set.add(v));
}

function relaxFiltersForAdvisor(features, advisorName, announce=true){
  const props = features.map(feature => feature.properties);
  if (!props.length) return [];
  const cleared = [];
  const add = label => { if (!cleared.includes(label)) cleared.push(label); };

  if (continentalOnly && !props.some(passesContinental)){
    setContinentalOnly(false, false); add("Continental U.S. only");
  }
  if (selectedFirms.length && !props.some(p => selectedFirms.includes(p.fc))){
    selectedFirms = []; firmColor = {}; document.getElementById("clearFirms").hidden = true;
    add("the selected-firm filter");
  }
  if (selectsOnly && !props.some(p => p.sg === 1 || linkedToAct(p.id))){
    selectsOnly = false; selectsBox.checked = false;
    selectsBox.closest(".switch").classList.remove("on"); add("Reports selecting outside managers");
  }
  if (raumActive() && !props.some(passesRaum)){
    aumSel.clear();
    syncTargetingUI(); add("the firm AUM range");
  }
  const passesReg = p => reg === "all" || (reg === "dual" ? p.d === 1 : p.d === 0);
  if (roleSel.size && !props.some(passesRole)){ roleSel.clear(); add("the people-label filter"); }
  if (reg !== "all" && !props.some(passesReg)){ reg = "all"; add("the registration filter"); }
  if (mapOutreach && !props.some(p=>matchesOutreach(mapOutreach,p.id))) {resetMapOutreach();add("the outreach filter");}
  if (lastEmailed && !props.some(passesLastEmailed)){ lastEmailed = ""; add("the last-emailed filter"); }
  if (lastCalled && !props.some(passesLastCalled)){ lastCalled = ""; add("the last-called filter"); }
  if (joinedFirm && !props.some(passesJoinedFirm)){ joinedFirm = ""; add("the joined-firm filter"); }
  if (ownerOnly && !props.some(passesOwner)){ ownerOnly = false; add("the owners-and-officers filter"); }
  if (rankedOnly && !props.some(passesRanked)){ rankedOnly = false; add("the ranked-advisor filter"); }
  if (quickAct && !props.some(p=>linkedToAct(p.id))){quickAct=false;add("In ACT!");}
  if (quickDirect && !props.some(p=>hasDirect(p.id))){quickDirect=false;add("Direct");}
  if (quickEmail && !props.some(p=>contactFor(p.id)?.e)){quickEmail=false;add("Email");}
  if (quickPhone && !props.some(p=>{const c=contactFor(p.id);return c?.w || c?.c;})){quickPhone=false;add("Phone");}
  if (contactableOnly && !props.some(p=>{const c=contactFor(p.id);return c?.e || c?.w || c?.c;})){ contactableOnly = false; add("the contact-data filter"); }
  if (assetsOnly && !props.some(passesHasAssets)){
    assetsOnly = false; assetProducts.clear(); add("the EIC-product filter");
  }
  if (lassoPolygon && !props.some(passesGeography)){ clearLasso(false); add("the map lasso"); }

  // Distinct office records can each satisfy a different constraint while no
  // single pin satisfies their combination. In that rare case, clear the
  // remaining view filters rather than navigating to another invisible pin.
  if (!props.some(passesFilters)){
    reg = "all"; roleSel.clear();
    lastEmailed = ""; lastCalled = ""; joinedFirm = ""; resetTargeting();
    selectedFirms = []; firmColor = {}; document.getElementById("clearFirms").hidden = true;
    if (lassoPolygon) clearLasso(false);
    add("the remaining conflicting filters");
  }
  syncTargetingUI(); syncFilterButtons();
  if (announce && cleared.length) showNotice(`To show ${advisorName}, cleared ${joinLabels(cleared)}.`);
  return cleared;
}

// One input drives both result sections directly. It used to proxy to two
// hidden inputs by dispatching synthetic events, which is how the visible box
// came to hold stale text after a scope change: resetForScopeChange cleared the
// proxy and left the field the user was actually looking at untouched.
function clearSearch(redrawMap = false){
  clearTimeout(searchTimer);
  searchBox.value = "";
  advQuery = ""; locSug = [];
  locOut.innerHTML = ""; locOut.hidden = true;
  advOut.innerHTML = ""; advOut.hidden = true;
  resetDirectorySearch();
  globalOut.hidden = true;
  if (redrawMap) redraw();
}

// The results list is portalled to the viewport, for the same reason the
// sidebar tooltips are: the panel header is a capped, scrolling box
// (overflow-y:auto), and an absolutely-positioned child of it gets cropped at
// its edge -- the list was being cut off by the KPI cards below. A fixed
// element is positioned against the viewport instead, so no ancestor's
// overflow can clip it, and it is re-anchored whenever anything moves.
function positionGlobalResults(){
  if (globalOut.hidden) return;
  const anchor = searchBox.getBoundingClientRect();
  const margin = 10, gap = 6;
  const width = anchor.width;
  let top = anchor.bottom + gap;
  // flip above the box if there is more room up there
  const below = window.innerHeight - top - margin;
  const above = anchor.top - margin - gap;
  const cap = Math.min(420, window.innerHeight * 0.48);
  if (below < Math.min(cap, 180) && above > below){
    globalOut.style.maxHeight = `${Math.max(120, Math.min(cap, above))}px`;
    top = Math.max(margin, anchor.top - gap - globalOut.getBoundingClientRect().height);
  } else {
    globalOut.style.maxHeight = `${Math.max(120, Math.min(cap, below))}px`;
  }
  globalOut.style.left = `${Math.round(anchor.left)}px`;
  globalOut.style.top = `${Math.round(top)}px`;
  globalOut.style.width = `${Math.round(width)}px`;
}

function updateGlobalResults(){
  globalOut.hidden = locOut.hidden && advOut.hidden;
  globalOut.querySelector(".quick-bar")?.remove();
  if (globalOut.querySelector("[data-quick-id]")) globalOut.insertAdjacentHTML("beforeend",quickBar());
  positionGlobalResults();
}

function runSearch(){
  if (!searchBox.value.trim()){ clearSearch(); return; }
  renderLocSuggest();
  advQuery = searchBox.value.trim().toLowerCase();
  findDirectoryContacts(advQuery);
  renderAdvisorResults();
  updateGlobalResults();
}

// Anchored to a scrolling element, so it has to follow it rather than be set
// once. Capture phase catches scrolls inside the panel and the header alike.
addEventListener("scroll", positionGlobalResults, true);
addEventListener("resize", positionGlobalResults);

searchBox.addEventListener("input", () => {
  clearTimeout(searchTimer);
  resetDirectorySearch();
  if (!searchBox.value.trim()){
    const wasFocused = !!focusedAdvisorId;
    focusedAdvisorId = null; focusedAdvisorLabel = "";
    clearSearch(wasFocused);
    return;
  }
  searchTimer = setTimeout(runSearch, 140);
});
// On first focus, warm the two SMALL things a search needs: the 425 KB search
// manifest and the firm aliases. The 6.9 MB advisor index is no longer on this
// path at all; an advisor card requests it only when its filed-name and
// out-of-scope-office enrichment is actually needed.
searchBox.addEventListener("focus", () => {
  loadSearchManifest().catch(() => {});
  loadFirmAliases().catch(() => {});
}, { once: true });
searchBox.addEventListener("keydown", e => {
  if (e.key === "Escape"){
    e.preventDefault();
    focusedAdvisorId = null; focusedAdvisorLabel = "";
    clearSearch(true);
  } else if (e.key === "Enter"){
    e.preventDefault();
    clearTimeout(searchTimer);
    runSearch();
    // Enter used to take whichever result rendered first in the DOM, and
    // Locations always renders first -- so a firm name that shares a prefix
    // with a city jumped to the city. Pick by what the query looks like.
    const query = searchBox.value.trim();
    const locationLike = looksLikeLocation(query);
    // A location-shaped query never falls through to an unrelated advisor or
    // firm merely because place data has not arrived. While GEO is unavailable
    // an alphabetic query is ambiguous; visible firm/advisor results remain
    // clickable, but Enter waits rather than guessing.
    if (!locationLike && SUPPORT.geo !== "ready" && /^[a-z .'-]{2,}$/i.test(query)){
      showNotice(SUPPORT.geo === "failed"
        ? "City search is unavailable. Choose a visible firm or advisor result, or search by state."
        : "City search is still loading. Choose a visible firm or advisor result, or wait a moment.");
      return;
    }
    const first = locationLike
      ? locOut.querySelector(".lres")
      : advOut.querySelector(".ares") || locOut.querySelector(".lres");
    if (first) first.click();
    else if (locationLike && SUPPORT.geo !== "ready")
      showNotice(SUPPORT.geo === "failed"
        ? "City and ZIP search is unavailable; state search still works."
        : "City and ZIP search is still loading; state search already works.");
  }
});
// Each result type owns what happens to the query text -- a firm result clears
// it because the map now shows that firm, an advisor result keeps it so the
// next name in the list is still one click away. A delegated handler here used
// to overwrite the box for both, which fought openNationalAdvisor's own
// save/restore of the query across the scope switch.
globalOut.addEventListener("click", e => {
  if (!e.target.closest(".ares, .lres")) return;
  resetDirectorySearch();
  locOut.innerHTML = ""; locOut.hidden = true;
  globalOut.hidden = true;
});

// A query reads as a location when it is a ZIP, a state code or name, or an
// exact city we hold. Anything else is treated as a firm or advisor name.
function looksLikeLocation(q){
  if (!q) return false;
  if (/^\d{3,5}$/.test(q)) return true;
  const up = q.toUpperCase();
  if (STATE_NAMES[up]) return true;
  if (Object.values(STATE_NAMES).some(name => name.toUpperCase() === up)) return true;
  return !!(GEO && GEO.cities[up]);
}

function renderAdvisorResults(){
  if (!advQuery){ advOut.hidden = true; advOut.innerHTML = ""; return; }
  renderNationalSearch();
}

// Former/other firm names, for search only, so it is fetched beside the advisor
// index rather than on every visit. "Bear Stearns", "Smith Barney", "Alex.
// Brown" and "PaineWebber" all resolve to the surviving CRD through this.
let FIRM_ALIASES = null;
let FIRM_ALIAS_PROMISE = null;
let FIRM_ALIAS_ERROR = "";
function loadFirmAliases(){
  if (FIRM_ALIASES) return Promise.resolve(FIRM_ALIASES);
  if (!FIRM_ALIAS_PROMISE){
    FIRM_ALIAS_PROMISE = fetch(dataUrl("firm_aliases.json"))
      .then(r => { if (!r.ok) throw new Error(`firm aliases ${r.status}`); return r.json(); })
      .then(j => { FIRM_ALIAS_ERROR = ""; FIRM_ALIASES = j; return j; })
      .catch(err => {
        FIRM_ALIAS_ERROR = err.message || String(err);
        FIRM_ALIASES = {};
        return FIRM_ALIASES;
      });
  }
  return FIRM_ALIAS_PROMISE;
}

// Firm names carry punctuation a person typing will not: the alias is
// "BEAR, STEARNS & CO.", so a raw substring test never matches "bear stearns".
// Compare on a form with punctuation and ampersands flattened.
function looseName(value){
  return String(value || "").toLowerCase().replace(/&/g, " and ")
    .replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();
}
// "J.P. MORGAN" flattens to "j p morgan", but nobody types the spaces between
// initials, so also compare with whitespace removed entirely: "jpmorgan"
// matches "jpmorgansecuritiesllc".
function tightName(value){ return looseName(value).replace(/\s+/g, ""); }
function looseIncludes(haystack, needle){
  if (!needle) return false;
  const loose = looseName(haystack);
  if (loose.includes(needle)) return true;
  const tight = needle.replace(/\s+/g, "");
  return tight.length >= 3 && loose.replace(/\s+/g, "").includes(tight);
}

// the alias that matched, so the result can say why a firm appeared
function aliasHit(crd, loose){
  const list = FIRM_ALIASES && FIRM_ALIASES[String(crd)];
  if (!list) return "";
  return list.find(n => looseIncludes(n, loose)) || "";
}

/* CRD -> that advisor's row.
 *
 * Built once when the index loads, because four of the five things this file
 * is used for are CRD lookups, and every one of them was an Array.find() over
 * 412,567 rows. The list view does it INSIDE its loop over visible advisors,
 * so a viewport holding 500 people cost roughly 200 million string
 * comparisons to fetch a filed-as name.
 *
 * Search is the only name-keyed use, and it scans deliberately.
 */
let ADV_BY_CRD = null;
let ADV_INDEX_ERROR = "";

function advisorRow(crd){
  if (!ADV_INDEX) return null;
  if (!ADV_BY_CRD){
    ADV_BY_CRD = new Map();
    for (const row of ADV_INDEX.advisors) ADV_BY_CRD.set(String(row[0]), row);
  }
  return ADV_BY_CRD.get(String(crd)) || null;
}

function loadAdvisorIndex(){
  if (ADV_INDEX) return Promise.resolve(ADV_INDEX);
  if (!ADV_INDEX_PROMISE){
    ADV_INDEX_PROMISE = fetch(dataUrl("advisor_index.json")).then(r => {
      if (!r.ok) throw new Error("national advisor index unavailable");
      return r.json();
    }).then(j => {
      ADV_INDEX_ERROR = "";
      ADV_INDEX = j;
      ADV_BY_CRD = null;
      return j;
    }).catch(err => {
      ADV_INDEX_ERROR = err.message || String(err);
      throw err;
    });
  }
  return ADV_INDEX_PROMISE;
}

/* ---- sharded national advisor search -------------------------------------
 *
 * advisor_index.json is 6.9 MB gzipped and was fetched on the first focus of
 * the search box, so the first search of a session waited for all of it. On a
 * phone that is five to fifteen seconds of a box that looks broken.
 *
 * build_advisor_search.py splits the same 412,567 advisors into prefix shards
 * -- median 2 KB, only 46 of 3,942 above 200 KB -- plus one 425 KB manifest
 * carrying the firm and city dictionaries the result rows index into. Typing
 * "tolm" fetches one small file. This is the scheme the field app has run in
 * production since build_name_index.py, ported rather than invented.
 *
 * The full index still loads, in the background, because advisorRow() answers
 * four other things from it -- card rendering, the list view, owner lookup,
 * history. It simply no longer blocks a keystroke.
 */
let SEARCH_MAN = null, SEARCH_MAN_PROMISE = null, SEARCH_MAN_ERROR = "";
const SEARCH_SHARDS = new Map();      // prefix -> rows[], once resolved
const SEARCH_PENDING = new Map();     // prefix -> Promise, while in flight
const SEARCH_SHARD_ERRORS = new Map(); // transient failures must not masquerade as zero matches

function loadSearchManifest(){
  if (SEARCH_MAN) return Promise.resolve(SEARCH_MAN);
  if (!SEARCH_MAN_PROMISE){
    SEARCH_MAN_PROMISE = fetch(dataUrl("advisor_search.json"))
      .then(r => { if (!r.ok) throw new Error("advisor search index unavailable");
                   return r.json(); })
      .then(j => { SEARCH_MAN = j; SEARCH_MAN_ERROR = ""; return j; })
      .catch(err => { SEARCH_MAN_ERROR = err.message || String(err); throw err; });
  }
  return SEARCH_MAN_PROMISE;
}

// The query as name tokens, lowercased -- the normalisation tokens_for()
// applies at build time. Without it "O'Brien" and "Smith-Jones" address the
// wrong shard.
function queryTokens(q){
  return String(q || "").toLowerCase().split(/[^a-z]+/).filter(Boolean);
}

/* The token a shard is chosen by: the LONGEST one in the query.
 *
 * Not the concatenation, and not the first. Stripping the space out of "bob
 * smith" produced the key "bobsmith", whose two-letter prefix addresses a
 * shard no real token starts -- so a search that works today returned nothing.
 * And taking the first token sends "bob smith" to the heavily split "bob",
 * where Bob Smith does not live: nickname expansion files him under "bobb"
 * (from "bobby") and "smit". The longest token is both the most selective and
 * the most likely to be a real surname.
 */
function searchKey(q){
  const toks = queryTokens(q);
  if (!toks.length) return "";
  return toks.reduce((a, b) => (b.length > a.length ? b : a));
}

/* Which shard answers this query, or "" when it cannot address one.
 *
 * Prefixes listed in `split` were too heavy at that length and were rebuilt a
 * character deeper, so a query stopping exactly there has no shard of its own
 * -- except the "." sentinel, holding people whose whole token IS the prefix
 * ("Jon", "Lee", "Ng"). Those are returned, and the caller says that typing
 * more will find the rest.
 */
function shardFor(q){
  if (!SEARCH_MAN) return { prefix:"", exhausted:false };
  const key = searchKey(q);
  if (key.length < SEARCH_MAN.prefix) return { prefix:"", exhausted:false };
  let take = SEARCH_MAN.prefix;
  const split = new Set(SEARCH_MAN.split || []);
  while (split.has(key.slice(0, take)) && take < key.length) take += 1;
  const prefix = key.slice(0, take);
  if (split.has(prefix)) return { prefix: prefix + ".", exhausted:true };
  return { prefix, exhausted:false };
}

function crdShardFor(q){
  if (!SEARCH_MAN) return "";
  const n = SEARCH_MAN.crdPrefix || 3;
  return q.length >= n ? `crd/${q.slice(0, n)}` : "";
}

function loadSearchShard(prefix){
  if (!prefix) return Promise.resolve([]);
  if (SEARCH_SHARDS.has(prefix)) return Promise.resolve(SEARCH_SHARDS.get(prefix));
  if (SEARCH_PENDING.has(prefix)) return SEARCH_PENDING.get(prefix);
  const p = fetch(dataUrl(`search/${prefix}.json`))
    // A genuinely absent prefix is empty. A 404 for a prefix listed in the
    // manifest is a broken/partial release, not evidence of zero advisors.
    // Network/authorization/server failures likewise cannot be cached as [].
    .then(r => {
      if (r.status === 404){
        const expected = prefix.startsWith("crd/")
          ? SEARCH_MAN?.crdShards?.includes(prefix.slice(4))
          : SEARCH_MAN?.shards?.includes(prefix);
        if (!expected) return { rows: [] };
      }
      if (!r.ok) throw new Error(`Search shard returned ${r.status}`);
      return r.json();
    })
    .then(j => {
      const rows = j.rows || [];
      SEARCH_SHARDS.set(prefix, rows);
      SEARCH_SHARD_ERRORS.delete(prefix);
      return rows;
    })
    .catch(err => {
      SEARCH_SHARD_ERRORS.set(prefix, err.message || String(err));
      return [];
    })
    .finally(() => SEARCH_PENDING.delete(prefix));
  SEARCH_PENDING.set(prefix, p);
  return p;
}

/* A failed CDN shard must not make a real advisor vanish. The full national
 * index already loads in the background for cards and lists, so scan it only
 * on the rare error path. Nickname equivalents come from the same build
 * manifest as the shards and never alter contact authorization.
 */
function fallbackAdvisorSearch(q){
  if (!ADV_INDEX?.advisors) return [];
  const aliases = SEARCH_MAN?.nicknames || {};
  const wants = queryTokens(q).map(t => [t, ...(aliases[t] || [])]);
  const rows = [];
  for (const row of ADV_INDEX.advisors){
    const hay = `${row[1]} ${row[6] || ""}`.toLowerCase();
    if (wants.every(forms => forms.some(t => hay.includes(t)))) rows.push(row);
  }
  rows.sort((a, b) => a[1].localeCompare(b[1]));
  return rows.slice(0, 60);
}

/* Rows matching q, from whatever is already in memory.
 *
 * Synchronous on purpose: renderNationalSearch() runs on every keystroke and
 * must paint with what it has. Anything missing comes back as `pending` so the
 * caller can fetch and re-render -- the same way it already handles national
 * detail and firm aliases arriving late.
 */
function shardSearch(q){
  const numeric = /^\d+$/.test(q);
  const target = numeric ? crdShardFor(q) : shardFor(q).prefix;
  if (!target) return { rows: [], pending: "", exhausted: false };
  if (SEARCH_SHARD_ERRORS.has(target))
    return { rows: fallbackAdvisorSearch(q), pending: "", error: target,
             fallback: !!ADV_INDEX, exhausted: false };
  if (!SEARCH_SHARDS.has(target)) return { rows: [], pending: target, exhausted: false };
  const lower = q.toLowerCase();
  const want = queryTokens(q);
  const out = [];
  for (const row of SEARCH_SHARDS.get(target)){
    if (numeric){
      if (String(row[0]).startsWith(q)) out.push(row);
      continue;
    }
    /* EVERY query token must appear somewhere in the row, rather than the whole
     * query appearing as one substring of the name.
     *
     * row[7] carries the tokens NOT derivable from the displayed name -- the
     * nickname forms -- so this is what lets "bill" find William Kaiser, which
     * the old whole-file substring scan could never do. Per-token matching
     * extends that to "bob smith" finding Robert Smith: "bob" matches the alt
     * column, "smith" the name. A single substring test over the display name
     * could not, because those two words never appear adjacent anywhere.
     */
    const hay = `${row[1]} ${row[6] || ""} ${row[7] || ""}`.toLowerCase();
    if (want.every(t => hay.includes(t))) out.push(row);
  }
  /* RANK, THEN CAP -- in that order, or the cap silently undoes the feature.
   *
   * The shard is stored alphabetically, so capping first meant searching
   * "bill" returned sixty Billeters and Billupses and not one William: the
   * Williams sort last and never survived the slice. That is the exact
   * complaint build_name_index.py records about an earlier index, reached by a
   * different route -- ordering rather than filtering.
   *
   * A whole token equal to the query beats a token merely starting with it,
   * which beats a match buried mid-string. So "bill" leads with the Bills and
   * the Williams filed as Bill, then the Billupses.
   */
  if (!numeric && out.length > 1){
    const rank = (row) => {
      const toks = `${row[1]} ${row[6] || ""} ${row[7] || ""}`
        .toLowerCase().split(/[^a-z]+/).filter(Boolean);
      if (want.every(t => toks.includes(t))) return 0;
      if (want.every(t => toks.some(h => h.startsWith(t)))) return 1;
      return 2;
    };
    out.sort((a, b) => rank(a) - rank(b) || a[1].localeCompare(b[1]));
  }
  return { rows: out.slice(0, 60), pending: "",
           exhausted: !numeric && shardFor(q).exhausted };
}

// firms and cities are indexes into dictionaries. They ride in the search
// manifest so a result row can name a firm and a city without the full index,
// and fall back to it for anything rendered before the manifest arrives.
function searchFirm(i){
  const d = (SEARCH_MAN && SEARCH_MAN.firms) || (ADV_INDEX && ADV_INDEX.firms) || [];
  return d[i] || "";
}
function searchCity(i){
  const d = (SEARCH_MAN && SEARCH_MAN.cities) || (ADV_INDEX && ADV_INDEX.cities) || [];
  return d[i] || "";
}

function directoryName(contact){
  return String(contact.name || "").replace(/^(mr|mrs|ms|dr|miss)\.?\s+/i, "");
}
function possibleAdvisor(contact, rows){
  const {city, state} = contact.primary || {};
  const name = looseName(directoryName(contact));
  if (!name || !city || !state || !contact.company) return null;
  const matches = rows.filter(row => [row[1],row[6]].some(n => n && looseName(n) === name) &&
    looseName(searchFirm(row[2])) === looseName(contact.company) &&
    looseName(searchCity(row[4])) === looseName(city) && row[3] === state);
  return matches.length === 1 ? matches[0] : null;
}
async function suggestAdvisor(contact, body){
  await loadSearchManifest();
  const {prefix} = shardFor(directoryName(contact));
  if (!prefix) return;
  const rows = await loadSearchShard(prefix);
  if (!body.isConnected || !rows) return;
  const row = possibleAdvisor(contact, rows);
  if (!row) return;
  const review = document.createElement("button");
  review.type = "button";
  review.className = "ask-btn";
  review.textContent = "Possible match · View CRD " + row[0] + " ›";
  review.title = "Same name, firm, city and state. These records are still separate.";
  review.onclick = () => openNationalAdvisor(row);
  body.prepend(review);
}

function searchActBadge(){
  return '<span class="roster-act linked" title="In ACT!" aria-label="In ACT!">ACT!</span>';
}
function renderNationalSearch(){
  const q = advQuery;
  advOut.hidden = false;
  if (q.length < 2){
    advOut.innerHTML = `<p class="hint">Enter at least two characters to search nationally.</p>`;
    return;
  }
  if (!NAT_DETAIL_READY && !natDetailPromise && !NAT_DETAIL_ERROR){
    loadNationalDetail(null, false).then(() => {
      if (NAT_DETAIL_READY && advQuery === q) renderNationalSearch();
    });
  }
  const rerender = () => { if (advQuery === q) renderNationalSearch(); };
  if (!FIRM_ALIASES) loadFirmAliases().then(rerender);
  // The manifest, then the one shard this query needs. Neither is the 6.9 MB
  // file: that loads in the background for advisorRow() and is not waited on.
  if (!SEARCH_MAN && !SEARCH_MAN_ERROR) loadSearchManifest().then(rerender).catch(rerender);
  const hits = shardSearch(q);
  if (hits.pending) loadSearchShard(hits.pending).then(rerender);
  if (hits.error && !ADV_INDEX && !ADV_INDEX_ERROR)
    loadAdvisorIndex().then(rerender).catch(() => {});

  const loose = looseName(q);
  const firmRows = NAT_DETAIL_READY ? NAT.firms.filter(f =>
    looseIncludes(f[0], loose) || String(f[1]).includes(q) ||
    !!aliasHit(f[1], loose)).slice(0, 20) : [];
  // Matching now happens inside shardSearch(), against one small file rather
  // than a scan of all 412,567 rows. The shard row is deliberately the same
  // shape as an advisor_index row, so everything below is unchanged.
  const advisorRows = hits.rows;
  const firmsHtml = firmRows.length
    ? `<p class="result-label">Firms</p>` + firmRows.map((f, i) =>
      `<button type="button" class="ares" data-national-firm="${i}"><span class="an">${esc(f[0])}</span>` +
      `<span class="af">Firm CRD ${esc(f[1])}${f[3] != null ? ` · ${fmtMoney(f[3] * 1e6)} total RAUM` : ""}` +
      `${aliasHit(f[1], loose) && !looseIncludes(f[0], loose) ? ` · formerly ${esc(aliasHit(f[1], loose))}` : ""}</span></button>`).join("")
    : `<p class="result-label">Firms</p><p class="hint">${NAT_DETAIL_ERROR
        ? "Firm search is unavailable because national office detail could not be loaded."
        : !NAT_DETAIL_READY
          ? "Loading firm search…"
          : FIRM_ALIAS_ERROR
            ? `No current-name firm match. Former-name search is unavailable (${esc(FIRM_ALIAS_ERROR)}).`
            : !FIRM_ALIASES
              ? "No current-name firm match; checking former names…"
              : `No firm match for “${esc(searchBox.value)}”.`}</p>`;
  const currentTerritory = scope.startsWith("T:")
    ? scope.slice(2) : (scope === "US" ? "" : STATE_TO_TERRITORY[scope] || "");
  const advisorsHtml = advisorRows.length
    ? `<p class="result-label">Advisors${advisorRows.length === 60 ? " · first 60" : ""}${
      // A split prefix holds only the people whose whole name token IS these
      // letters -- "Jo" the name, not every John. Saying so matters: silently
      // omitting the Johns is the one way this is worse than the old
      // whole-file scan, and a rep would have no reason to suspect it.
      hits.exhausted ? " · only exact matches for these letters; type one more for the rest" : ""}</p>` + advisorRows.map((row, i) => {
      const territory = STATE_TO_TERRITORY[row[3]] || "Outside assigned territories";
      const outside = currentTerritory && territory !== currentTerritory
        ? " · outside current territory" : "";
      const shownName = advisorDisplayName(row[0], row[1]);
      return `<div class="ares-person"><button type="button" class="ares" data-national-advisor="${i}"><span class="an">${esc(shownName)}</span><span class="advisor-signals">${linkedToAct(row[0]) ? searchActBadge() : ""}${advisorSignals(row[0])}</span>` +
        `<span class="af">${esc(searchFirm(row[2]))} · CRD ${esc(row[0])}` +
        `${row[6] ? ` · filed as ${esc(row[6])}` : ""}</span>` +
        `<span class="ac">${esc(searchCity(row[4]))}, ${esc(row[3])} · ${esc(territory)}${outside}${row[5].includes("|") ? ` · also ${esc(row[5].split("|").filter(s => s !== row[3]).join(", "))}` : ""}</span></button>`
        + quickButton(row[0]) + personActionButton(row[0], shownName) + `</div>`;
    }).join("")
    : `<p class="result-label">Advisors</p><p class="hint">${SEARCH_MAN_ERROR
        ? "National advisor search is unavailable."
        : (!SEARCH_MAN || hits.pending)
          ? "Loading national advisor search…"
          : hits.error
            ? `Advisor search could not load. <button type="button" class="ares" data-retry-advisor-search>Retry search</button>`
          : hits.exhausted
            ? `Too many advisors match “${esc(searchBox.value)}” — type one more letter.`
            : `No advisor match for “${esc(searchBox.value)}”.`}</p>`;
  advOut.innerHTML = firmsHtml + (directoryHits.length && !advisorRows.length && !hits.error
    ? '<p class="result-label">Advisors</p>' : advisorsHtml);
  // Keep SEC ranking intact. Place a possible ACT! counterpart next to its
  // namesake without inheriting any permissions, addresses or recipient IDs.
  const directoryRows = document.createDocumentFragment();
  for (const contact of directoryHits) {
    const name = directoryName(contact);
    const city = contact.primary?.city, state = contact.primary?.state;
    const match = advisorRows.indexOf(possibleAdvisor(contact, advisorRows));
    const item = document.createElement("div");
    item.className = "ares-person";
    item.innerHTML = `<button type="button" class="ares" data-act-hit="${esc(contact.contactKey)}">
      <span class="an">${esc(name)}</span>
      <span class="advisor-signals">${searchActBadge()}<span class="no-crd" title="No linked CRD">No CRD</span>${contact.owner ? `<span class="rel-owner">${esc(contact.owner)}</span>` : ""}</span>
      <span class="af">${esc(contact.company || contact.firm || "")}</span>
      <span class="ac">${esc([city,state].filter(Boolean).join(", "))}${STATE_TO_TERRITORY[state] ? " · " + esc(STATE_TO_TERRITORY[state]) : ""}</span>
      ${match < 0 ? "" : `<span class="ac">Possible match · Review CRD ${esc(advisorRows[match][0])}</span>`}
      </button>${quickButton(contact.contactKey)}`;
    item.firstElementChild.onclick = () => ActAddresses.contactDetails(contact);
    if (match >= 0) advOut.querySelector(`[data-national-advisor="${match}"]`).parentElement.after(item);
    else directoryRows.append(item);
  }
  const people = advOut.querySelectorAll("[data-national-advisor], [data-act-hit]");
  if (people.length) people[Math.min(2,people.length-1)].parentElement.after(directoryRows);
  else advOut.append(directoryRows);
  advOut.querySelector('[data-retry-advisor-search]')?.addEventListener('click', () => {
    SEARCH_SHARD_ERRORS.delete(hits.error);
    renderNationalSearch();
  });
  advOut.querySelectorAll("[data-national-firm]").forEach(el => el.addEventListener("click", () => {
    const firm = firmRows[+el.dataset.nationalFirm];
    clearSearch();
    navigateToFirm(String(firm[1]));
  }));
  advOut.querySelectorAll("[data-national-advisor]").forEach(el => el.addEventListener("click", () =>
    openNationalAdvisor(advisorRows[+el.dataset.nationalAdvisor])));
}

function openNationalAdvisor(row){
  const id = String(row[0]), state = row[3];
  const label = advisorDisplayName(id, row[1]);
  const priorDetail = detailsCurrent
    ? { entry:detailsCurrent, map:captureDetailMap() } : null;
  map.closePopup();
  focusedAdvisorId = null; focusedAdvisorLabel = "";
  const territory = STATE_TO_TERRITORY[state];
  const targetScope = territory ? terrKey(territory) : state;
  const priorScope = scope;
  const priorLasso = !!lassoPolygon;
  const savedQuery = searchBox.value;
  const savedFilters = captureAdvisorFilters();
  const load = targetScope === scope ? Promise.resolve() : switchScope(targetScope);
  load.then(() => {
    if (scope !== targetScope){
      showNotice(`Could not load ${territory || scopeLabel(targetScope)} for ${label}.`);
      return;
    }
    restoreAdvisorFilters(savedFilters);
    searchBox.value = savedQuery; advQuery = savedQuery.trim().toLowerCase();
    const features = ALL.filter(f => String(f.properties.id) === id);
    if (!features.length){
      showNotice(`${label} is in the national index but has no mapped pin in ${territory || scopeLabel(targetScope)}.`);
      return;
    }
    const cleared = relaxFiltersForAdvisor(features, label, false);
    if (priorLasso && targetScope !== priorScope && !cleared.includes("the map lasso"))
      cleared.push("the map lasso");
    focusedAdvisorId = id; focusedAdvisorLabel = label;
    redraw(); advOut.hidden = true; advOut.innerHTML = "";
    const visible = features.filter(f => passesFilters(f.properties));
    if (visible.length){
      flyToAdvisorGroup({ feats:visible });
      const advisorEntry = { type:"advisor", feature:visible[0] };
      if (priorDetail && detailKey(priorDetail.entry) !== detailKey(advisorEntry))
        detailsHistory.push(priorDetail);
      detailsCurrent = null;
      openAdvisorDetails(visible[0], false);
    }
    const switched = targetScope !== priorScope;
    const territoryLabel = territory ? `${territory} sales territory` : scopeLabel(targetScope);
    if (switched && cleared.length)
      showNotice(`Switched to ${territoryLabel} and cleared ${joinLabels(cleared)} to show ${label}.`);
    else if (switched)
      showNotice(`Switched to ${territoryLabel} to show ${label}.`);
    else if (cleared.length)
      showNotice(`To show ${label}, cleared ${joinLabels(cleared)}.`);
  });
}

function flyToAdvisorGroup(row){
  if (!row || !row.feats.length) return;
  if (row.feats.length === 1) return flyTo(row.feats[0]);
  const points = row.feats.map(f => [f.geometry.coordinates[1], f.geometry.coordinates[0]]);
  map.fitBounds(points, { padding:[28,28], maxZoom:14 });
}

function flyTo(f){
  const [lon, lat] = f.geometry.coordinates;
  // A territory render creates a fresh MarkerCluster and fills it in chunks.
  // zoomToShowLayer can wait indefinitely if called while that queue is still
  // attaching markers. Move the map and open the selected profile independently
  // so neither action depends on cluster timing.
  map.setView([lat, lon], 16, { animate:false });
}

// ---- address roster ----
// Keep the whole building visible while the map narrows to a subset.
// features backing the rendered rows, in render order, so a row click can find
// its advisor -- indices are rebuilt on every openRoster
let rosterRows = [];
const rosterCollation = new Intl.Collator(undefined, { sensitivity:"base", numeric:true });
const rosterDate = new Intl.DateTimeFormat(undefined, { dateStyle:"medium" });
const rosterSearchKey = value => String(value || "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

function rosterBtn(a, label){
  return `<button class="rbtn" data-a="${a.i}"${a.bldg ? ' data-bldg="1"' : ""}>${esc(label)}</button>`;
}

// The building an address sits in, offered only when it holds more people than
// the address itself. Keyed off the ADDR record's own coordinate so no lookup
// of the originating feature is needed.
function bldgForAddr(a){
  return a && BLDG.get(a.key);
}

function directoryCompare(order){
  const alpha=(a,b)=>rosterCollation.compare(a.name||"",b.name||"");
  if (order==="name") return alpha;
  if (order==="firm" || order==="team") return (a,b)=>Number(!a[order])-Number(!b[order]) ||
    rosterCollation.compare(a[order]||"",b[order]||"") || alpha(a,b);
  const score=order==="assets" ? individualTotal : touchTime;
  const cache=new Map();
  function value(row){
    const id=String(row.crd||row.feature.properties.id);
    if (!cache.has(id)) cache.set(id,score(id)||0);
    return cache.get(id);
  }
  return (a,b)=>(order==="oldest"?1:-1)*(value(a)-value(b))||alpha(a,b);
}
function directorySortOptions(order){
  return [["name","Name"],["firm","Firm"],["team","Team"],["assets","EIC assets"],["touch","Recent interaction"],["oldest","Least recent"]].map(([id,label])=>
    `<option value="${id}" data-roster-sort="${id}" ${id===order?"selected":""}>${label}</option>`).join("");
}
function actFeature(act){
  return {actContact:act,properties:{id:act.contactKey,n:act.name||"ACT! contact",f:act.firm||act.company||"Unknown firm",
    fc:act.firmCrd||act.company||"",_state:act.primary?.state,c:act.primary?.city,a:act.primary?.line1}};
}
function viewFeatures(){
  const byId=new Map();
  const bounds=map.getBounds();
  for (const f of visibleFeatures()){
    const id=String(f.properties.id);
    if (!byId.has(id) && (!selectedFirms.length || selectedFirms.includes(f.properties.fc))) byId.set(id,f);
  }
  for (const act of matchingActContacts()){
    if (!act.coordinates || !bounds.contains(act.coordinates)) continue;
    const key=act.contactKey;
    byId.set(key,actFeature(ActAddresses.current(key)||act));
  }
  return [...byId.values()];
}
function openVisibleDirectory(){
  if (scope==="US") return populationSummary();
  const feats=viewFeatures();
  openRoster({addr:matchMedia("(max-width:760px)").matches?"Advisors in map view":"Advisors in view",view:true,feats});
}
function updateViewDirectory(){
  const entry=detailsCurrent;
  if (!entry?.location?.view || entry.roster.frozen) return;
  if (scope==="US"){ closeDetails(); return; }
  const {roster,location}=entry;
  const next=viewFeatures();
  if (next.length===roster.features.length && next.every((f,i)=>f===roster.features[i] ||
    f.actContact && f.properties.id===roster.features[i].properties.id)) return;
  roster.features=location.feats=next;
  roster.page=0;
  locationBody.scrollTop=0;
  loadViewContacts(roster);
}
async function loadViewContacts(roster){
  const pending=roster.features.filter(f=>f.actContact && !f.actContact.name);
  const revision=roster.revision=(roster.revision||0)+1;
  roster.loading=!!pending.length;
  roster.error="";
  for (const f of roster.features) if (f.actContact) roster.actStatuses.set(f.properties.id,"linked");
  if (!pending.length) return;
  try {
    for (let i=0;i<pending.length;i+=50){
      const batch=pending.slice(i,i+50);
      const rows=await ActAddresses.loadListContacts(batch.map(f=>({crd:f.properties.id})));
      if (revision!==roster.revision) return;
      const byId=new Map(rows.map(c=>[c.contactKey,c]));
      for (const f of batch) {
        const contact=byId.get(f.properties.id);
        if (contact) Object.assign(f,actFeature(contact));
        else roster.error="Some ACT! details are unavailable.";
      }
    }
  } catch { roster.error="Some ACT! details are unavailable."; }
  finally {
    if (revision===roster.revision){
      roster.loading=false;
      if (detailsCurrent?.roster===roster) refreshLocationRoster();
    }
  }
}
// Match order is computed separately from the location's navigation and filters.
function locationRosterSections(rows, sort, prioritize){
  const byName = (a, b) => rosterCollation.compare(a.name, b.name);
  if (sort !== "team"){
    const ordered = rows.slice().sort(sort==="name"?byName:directoryCompare(sort));
    if (!prioritize) return [{ groups:[{ rows:ordered }] }];
    return [
      { heading:"Matching filters", groups:[{ rows:ordered.filter(row => row.matching) }] },
      { heading:"Other advisors", groups:[{ rows:ordered.filter(row => !row.matching) }] },
    ];
  }

  const teams = new Map();
  for (const row of rows){
    // Same-named teams at different firms are distinct. Unassigned advisors
    // share one group at the end of their match-priority section.
    const key = row.team ? JSON.stringify([row.firmCrd, rosterSearchKey(row.team)]) : "";
    if (!teams.has(key)) teams.set(key, { team:row.team, firm:row.team ? row.firm : "", rows:[], matches:0 });
    const group = teams.get(key);
    group.rows.push(row);
    if (row.matching) group.matches++;
  }
  const groups = [...teams.values()].sort((a, b) => Number(!a.team) - Number(!b.team)
    || rosterCollation.compare(a.team, b.team) || rosterCollation.compare(a.firm, b.firm));
  for (const group of groups)
    group.rows.sort((a, b) => (prioritize ? Number(b.matching) - Number(a.matching) : 0) || byName(a, b));
  if (!prioritize) return [{ groups }];
  return [
    { heading:"Matching filters", groups:groups.filter(group => group.matches > 0) },
    { heading:"Other advisors", groups:groups.filter(group => group.matches === 0) },
  ];
}

function hasLocationFilters(location, includeOutside=true){
  return !!(directoryIds || selectedFirms.length || excludedFirms.size || lassoPolygon || mapListFilter
    || AUM_BOUNDS.length || (includeOutside && selectsOnly) || roleSel.size || reg !== "all" || ownerOnly
    || mapOutreach || lastEmailed || lastCalled || joinedFirm || contactableOnly || quickDirect || quickEmail || quickPhone || quickAct || assetsOnly || rankedOnly
    || (continentalOnly && location.feats.some(f => !passesContinental(f.properties))));
}

const ROSTER_ACTIVITY = {
  inbound:{ label:"Latest email reply to you", path:"M2 3h12v9H2z M2 3l6 5 6-5 M13 15h-5m2-2-2 2 2 2" },
  outbound:{ label:"Latest email you sent", path:"M2 3h12v9H2z M2 3l6 5 6-5 M8 15h5m-2-2 2 2-2 2" },
  call:{ label:"Latest outbound call you logged", path:"M4 2l2 1.5-.7 2.5a9 9 0 004.6 4.6l2.5-.7L14 12l-1.5 2A12 12 0 012 3.5z M9 5l4-4m-3 0h3v3" },
};
const ROSTER_ACT_LABELS = {
  linked:"In ACT! · confirmed link", unlinked:"No confirmed ACT! link",
  review:"ACT! match needs review", unknown:"ACT! status unavailable",
};

function rosterActivityIcon(kind, at){
  const { label, path } = ROSTER_ACTIVITY[kind];
  const title = at ? `${label}: ${rosterDate.format(at)}` : label;
  return `<svg class="roster-activity roster-activity-${kind}" viewBox="0 0 16 18" role="img"
    aria-label="${esc(title)}"><title>${esc(title)}</title><path d="${path}"/></svg>`;
}

function rosterActivityMarks(id){
  const mail = activitySource("email", "me");
  const reply = mail.replies.get(id), sent = mail.rows.get(id);
  const call = activitySource("call", "me").rows.get(id);
  return (reply ? rosterActivityIcon("inbound", reply) : "")
    + (sent ? rosterActivityIcon("outbound", sent) : "") + (call ? rosterActivityIcon("call", call) : "");
}

function rosterLegend(){
  return `<details class="roster-legend"><summary>Legend</summary><dl>
    <div><dt><span class="rflag">⚠</span></dt><dd>Reported regulatory disclosure</dd></div>
    <div><dt><span class="roster-act linked">ACT!</span></dt><dd>Confirmed ACT! link. An outline means no confirmed link or status unavailable.</dd></div>
    <div><dt><span class="pin-dot pin-dot-reach">● ◐</span></dt><dd>Email and phone, or one contact method on file</dd></div>
    <div><dt><span class="pin-dot pin-dot-assets">$</span></dt><dd>EIC assets on file</dd></div>
    <div><dt>${rosterActivityIcon("inbound")}</dt><dd>Email reply from the advisor</dd></div>
    <div><dt>${rosterActivityIcon("outbound")}</dt><dd>Email you sent</dd></div>
    <div><dt>${rosterActivityIcon("call")}</dt><dd>Outbound call you logged</dd></div>
    <div><dt>≈ Forbes</dt><dd>Ranking matched by name, firm and location</dd></div>
  </dl></details>`;
}

function rosterContactActions(id,name,c){
  const act=ActAddresses.isContactKey(id) ? ActAddresses.current(id) : null;
  const phone=act ? act.phone : c.t==="review" ? "" : c.w ? c.w+(c.wx ? ","+c.wx : "") : c.c;
  const href=Dial.telHref(id,phone);
  const email=act ? ActAddresses.emailRecipient(act)?.email : c.e && Dial.tierCanEmail(c.t,c.src) && c.e;
  const label=act ? "Office" : c.w ? (PHONE_KIND[c.wk]||PHONE_KIND._).label : "Mobile";
  return (href ? `<a class="roster-contact" data-contact="${act || c.w?"work":"cell"}" data-advisor="${esc(id)}" href="${esc(href)}" aria-label="Call ${esc(name)}" title="${esc(label)} · ${esc(phone)}">${deskIcon("call")}</a>` : "")+
    (email && !Dial.isDne(id) ? `<button type="button" class="roster-contact" data-contact="email" data-advisor="${esc(id)}" aria-label="Email ${esc(name)}" title="Compose in Advisor Map · ${esc(email)}">${deskIcon("email")}</button>` : "");
}
function renderLocationAdvisor(row, entry, muted, showFirm){
  const { feature, contact, team, firm, name } = row;
  const p = feature.properties, id = String(p.id);
  const flag = p.dr?.length
    ? `<span class="rflag" title="${esc(p.dr.join(", "))}" aria-label="Reported disclosure: ${esc(p.dr.join(", "))}">⚠</span>` : "";
  const act = entry.roster.actStatuses.get(id) || "unknown";
  const actLabel = ROSTER_ACT_LABELS[act];
  const owns = ownerRolesFor(id).find(role => String(role.firmCrd) === String(p.fc));
  const owner = owns
    ? `<span class="rown${owns.code === "NA" ? " rown-officer" : ""}" title="${esc(owns.title || "Owner or officer")}">${roleTag(owns.code)}</span>` : "";
  const address = p.unc
    ? `<span class="runc" title="Employment record says ${esc(p.home || "elsewhere")}">ADDRESS UNCERTAIN</span>`
    : p.lt === 1 ? '<span class="rcity" title="City and state filed, no street address">CITY LEVEL</span>' : "";
  const line = entry.location.bldg && p.a && p.a !== entry.location.addr ? p.a : "";
  const secondary = [contact.ti, entry.location.team ? "" : team, showFirm ? firm : "",
    entry.location.view ? [p.c,p._state].filter(Boolean).join(", ") : ""].filter(Boolean).join(" · ");
  const notes=[secondary,p.g?.split("|").join(", "),line].filter(Boolean).join(" · ");
  const actBadge=act==="unlinked" || act==="unknown" ? "" :
    `<span class="roster-act ${act}" title="${actLabel}" aria-label="${actLabel}">ACT!</span>`;
  const marks=actBadge+advisorSignals(id)+barronsTag(id,true)+forbesTag(id,true);
  return `<div class="rrow${muted ? " roster-other" : ""}" data-ri="${rosterRows.push(feature) - 1}" data-roster-crd="${esc(id)}">
    <div class="rrl">
      <div class="rn"><button type="button" class="roster-name" aria-expanded="${entry.roster.expanded===id}" title="${esc(name)}">${esc(name)}</button>
        ${flag}
      </div>
      ${secondary?`<div class="rm" title="${esc(notes)}">${esc(secondary)}</div>`:""}
      ${marks?`<div class="roster-badges">${marks}</div>`:""}
    </div>
    <div class="roster-row-actions">${rosterContactActions(id,name,contact)}${quickButton(id)}${personActionButton(id,name,false)}</div>
    <template class="roster-extra"><div class="roster-marks">
      ${contactDots(id,false)}${rosterActivityMarks(id)}${flagGlyphs(id)}${owner}${address}
      ${p.u?`<a class="rlink" href="${esc(p.u)}" target="_blank" rel="noopener">IAPD ↗</a>`:""}
    </div></template>
  </div>`;
}

function refreshLocationRoster(){
  const entry = detailsCurrent;
  if (entry?.type !== "location") return;
  const body = document.getElementById("firmOverviewBody");
  const list = body.querySelector("[data-roster-results]");
  if (!list) return;
  const { location, roster } = entry;
  const firms = new Set(roster.features.map(f => String(f.properties.fc)));
  const filtersActive = !location.view && hasLocationFilters(location);
  const rows = roster.features.map(feature => {
    const p = feature.properties;
    const act=feature.actContact;
    const contact = contactFor(p.id) || {ti:act?.title};
    if (location.view && (act || contact.aid)) roster.actStatuses.set(String(p.id),"linked");
    return { feature, contact, name:p.n, firm:p.f, firmCrd:p.fc,
      team:String(contact.tn || teamFor(contact)?.n || practiceFor(contact)?.n || act?.teamName || act?.team || (location.team && location.addr) || "").trim(),
      matching:location.view ? true : act ? (!mapListFilter || mapListFilter.ids.has(p.id)) && listActContactPassesFilters(act)
        : feature.external ? !filtersActive || (linkedToAct(p.id) && !hasLocationFilters(location,false)) : passesFilters(p) };
  });
  const matches = rows.filter(row => row.matching).length;
  const countLabel = (n, label) => `${n.toLocaleString()} ${label}${n === 1 ? "" : "s"}`;
  const mixed=filtersActive && matches>0 && matches<rows.length;
  const toggle = body.querySelector("[data-roster-priority]");
  toggle.hidden = !mixed;
  toggle.querySelector("input").checked = roster.matchesFirst;
  const local=roster.local;
  const scopeControl=body.querySelector("[data-roster-local=matches]");
  scopeControl.closest("label").hidden=!mixed;
  if (mixed && local.matches===undefined) local.matches=true;
  scopeControl.checked=mixed && !!local.matches;
  toggle.hidden=!mixed || scopeControl.checked;
  const scopeButton=body.querySelector("[data-match-toggle]");
  scopeButton.hidden=!mixed;
  scopeButton.textContent=scopeControl.checked?"Show everyone":"Matches only";
  const terms=rosterSearchKey(roster.query).trim().split(/\s+/).filter(Boolean);
  if (!body.querySelector(".directory-options").hidden) for (const field of ["firm","team"]){
    const select=body.querySelector("[data-roster-local="+field+"]");
    const names=[...new Set(rows.map(r=>r[field]).filter(Boolean))].sort(rosterCollation.compare);
    select.replaceChildren(new Option("All "+field+"s",""),...names.map(n=>new Option(n,n)));
    if (local[field] && !names.includes(local[field])) select.add(new Option(local[field],local[field]));
    select.hidden=names.length<2 && !local[field];
    select.value=local[field]||"";
  }
  const calls=activitySource("call","me"), mail=activitySource("email","me");
  const unavailable=local.call && calls.state!=="ready" || local.email && mail.state!=="ready";
  const shown = rows.filter(row => {
    const id=String(row.feature.properties.id);
    if (unavailable || mixed && local.matches && !row.matching || local.firm && row.firm!==local.firm ||
        local.team && row.team!==local.team ||
        !directoryAttributes(id,row.contact,roster.actStatuses.get(id)==="linked",local) ||
        local.call && Outreach.recent(calls.rows,id,local.days) || local.email && Outreach.recent(mail.rows,id,local.days)) return false;
    if (!terms.length) return true;
    const search = rosterSearchKey(`${row.name} ${row.team} ${row.firm} ${row.feature.properties.c} ${id}`);
    return terms.every(term => search.includes(term));
  });
  const label=shown.length===rows.length ? countLabel(rows.length,"advisor") : shown.length.toLocaleString()+" of "+countLabel(rows.length,"advisor");
  document.getElementById("firmOverviewMeta").innerHTML=label+
    (firms.size>1 ? " · "+countLabel(firms.size,"firm") : "")+
    (mixed && !scopeControl.checked ? ` · <strong class="roster-match-count">${matches.toLocaleString()} match map filters</strong>` : "");
  const count=Object.keys(local).filter(k=>k!=="days" && k!=="matches" && local[k]).length;
  body.querySelector("[data-filter-label]").textContent=count?"Filters ("+count+")":"Filters";
  body.querySelector("[data-roster-local=days]").hidden=!local.email && !local.call;
  const add=body.querySelector("[data-roster-add]");
  if (body.querySelector(".roster-outreach")) add.innerHTML=deskIcon("add")+" Add to list";
  else add.textContent="Add "+shown.length.toLocaleString()+" to List";
  add.disabled=!shown.length || !!roster.loading || !!roster.error && !!local.act;
  for (const button of body.querySelectorAll("[data-roster-action]")) button.disabled=add.disabled;
  const only=body.querySelector("[data-directory-only]");
  if (only){
    only.textContent=directoryIds ? "Clear map limit" : "Show only these "+shown.length.toLocaleString();
    only.disabled=!directoryIds && (add.disabled || unavailable || scope==="US");
    only.setAttribute("aria-pressed",String(!!directoryIds));
    only.title=directoryIds ? "Restore the map with your other filters" : "Limit the map to these advisors across all pages. Other map filters still apply.";
  }
  body.querySelector("[data-roster-message]").textContent=unavailable ? "Your outreach data is not available yet." :
    roster.loading ? "Checking ACT!…" : roster.error || "";
  const prioritize = mixed && roster.matchesFirst && shown.some(r=>!r.matching) && shown.some(r=>r.matching);
  const sections = locationRosterSections(shown, roster.sort, prioritize);
  roster.shown=sections.flatMap(s=>s.groups.flatMap(g=>g.rows));
  const size=100;
  roster.page=Math.min(roster.page||0,Math.max(0,Math.ceil(shown.length/size)-1));
  const pageRows=new Set(roster.shown.slice(size*roster.page,size*(roster.page+1)));
  const pager=body.querySelector("[data-pager]");
  pager.hidden=shown.length<=size;
  pager.querySelector("span").textContent=(size*roster.page+1)+"–"+(size*roster.page+pageRows.size)+" of "+shown.length;
  pager.firstElementChild.disabled=!roster.page;
  pager.lastElementChild.disabled=size*(roster.page+1)>=shown.length;
  const previousScroll = body.scrollTop;
  const focusedRow = document.activeElement?.closest(".rrow");
  const focusedId = list.contains(focusedRow) ? focusedRow.dataset.rosterCrd : "";
  const focusedAction = document.activeElement?.closest("[data-person-actions], .rlink");
  rosterRows = [];
  const notice = filtersActive && !matches
    ? '<p class="roster-note">No advisors match current filters</p>' : "";
  list.innerHTML = notice + (shown.length ? sections.map(section => {
    const groups = section.groups.map(g=>({...g,rows:g.rows.filter(r=>pageRows.has(r))})).filter(group => group.rows.length);
    if (!groups.length) return "";
    const count = section.groups.reduce((total, group) => total + group.rows.filter(row =>
      section.heading !== "Matching filters" || row.matching).length, 0);
    return `<section class="roster-section">${section.heading
      ? `<h3>${section.heading} (${count.toLocaleString()})</h3>` : ""}
      ${groups.map(group => `${roster.sort === "team"
        ? `<h4>${esc(group.team || "No team listed")}${firms.size > 1 && group.firm ? ` <small>${esc(group.firm)}</small>` : ""}</h4>` : ""}
        ${group.rows.map(row => renderLocationAdvisor(row, entry, mixed && !row.matching, firms.size > 1)).join("")}`).join("")}</section>`;
  }).join("") : '<p class="roster-note">No advisors or teams match your search.</p>');
  if (roster.expanded){
    const row=list.querySelector('[data-roster-crd="'+CSS.escape(roster.expanded)+'"]');
    if (row) expandRosterRow(row,rosterRows[+row.dataset.ri]);
  }
  if (focusedId){
    const row = list.querySelector(`[data-roster-crd="${CSS.escape(focusedId)}"]`);
    row?.querySelector(focusedAction?.matches(".rlink") ? ".rlink"
      : focusedAction ? "[data-person-actions]" : ".roster-name")?.focus({ preventScroll:true });
  }
  body.scrollTop = previousScroll;
}

async function loadRosterActStatuses(roster){
  const ids = roster.features.map(f => String(f.properties.id)).filter(id => /^\d{3,12}$/.test(id));
  for (let start = 0; start < ids.length; start += 100){
    const response = await fetch("/api/contact-address?advisorCrds=" + ids.slice(start, start + 100).join(","), { cache:"no-store" });
    if (!response.ok) throw new Error("ACT! status unavailable");
    const { statuses } = await response.json();
    for (const [id, status] of statuses || [])
      if (Object.hasOwn(ROSTER_ACT_LABELS, status)) roster.actStatuses.set(id, status);
  }
}

function openRoster(a, detailPush=true, onlyFirm=null, saved=null){
  if (!a) return;
  const current = detailsCurrent;
  const same = current?.type === "location" && current.location === a && current.onlyFirm === onlyFirm;
  const allFirms = new Map(a.feats.map(f => [String(f.properties.fc), f.properties.f]));
  let roster = saved || (same ? current.roster : null);
  if (!roster){
    const features = new Map();
    for (const f of a.feats){
      const { id, fc } = f.properties;
      if ((!onlyFirm || String(fc) === String(onlyFirm)) && !features.has(String(id)))
        features.set(String(id), f);
    }
    roster = { local:{days:30}, sort:"name", query:"", matchesFirst:true, scroll:0, actStatuses:new Map(), features:[...features.values()] };
  }
  const entry = { type:"location", location:a, onlyFirm, roster };
  beginDetails(entry, detailPush);
  openFirmCrd = null;
  if (a.view && !roster.frozen) updateViewDirectory();
  const cityOnly = !a.view && roster.features.length && roster.features.every(f => f.properties.lt === 1);
  const state = roster.features[0]?.properties._state;
  const place = a.team || a.view ? "" : [[a.city, state].filter(Boolean).join(", "), a.zip].filter(Boolean).join(" ");
  document.getElementById("detailsKind").textContent = a.view ? "Map" : a.team ? "Team" : onlyFirm && allFirms.size > 1 ? allFirms.get(String(onlyFirm)) : "Location";
  document.getElementById("firmOverviewName").innerHTML =
    esc(a.addr || place || "Unnamed location")
    + (a.addr && place ? `<span class="roster-place">${esc(place)}</span>`
      : cityOnly ? '<span class="roster-place">City level · no street address filed</span>' : "");
  const showAll = onlyFirm && allFirms.size > 1
    ? `<button class="roster-show-all ask-btn ghost" type="button" data-a="${a.i}"${a.bldg ? ' data-bldg="1"' : ""}>Show all ${allFirms.size} firms</button>` : "";
  const firms = a.view ? [] : [...allFirms]
    .filter(([crd]) => !onlyFirm || crd === String(onlyFirm))
    .sort((left, right) => rosterCollation.compare(left[1], right[1]));
  const firmLinks = `<details class="roster-firms"><summary>${firms.length === 1 ? "Firm" : "Firms"}</summary>
    <div class="roster-firm-links">${firms.map(([crd, name]) =>
      `<button type="button" data-firm-profile="${esc(crd)}">${esc(name)}</button>`).join("")}</div></details>`;
  const body = document.getElementById("firmOverviewBody");
  body.innerHTML = `<div class="roster-controls">
    <div class="roster-search-sort">
      <input type="search" data-roster-search aria-label="Search advisors, teams or firms" placeholder="${a.team?"Search teammates":"Search advisors, teams or firms"}" value="${esc(roster.query)}" maxlength="120">
      <button type="button" class="ask-btn" data-filter-label aria-expanded="false">Filters</button>
    </div>
    <div class="roster-options">
      <select aria-label="Sort advisors" data-directory-order>${directorySortOptions(roster.sort)}</select>
      <button type="button" data-match-toggle hidden></button>
      ${a.view?`<button type="button" data-freeze aria-pressed="${!!roster.frozen}">${roster.frozen?"Resume map":"Freeze"}</button><button type="button" data-directory-only></button>`:""}
      ${a.view?"":`<div class="roster-outreach">
        <button type="button" data-roster-action="call">${deskIcon("call")} Call</button>
        <button type="button" data-roster-action="email">${deskIcon("email")} Email</button>`}
      <button type="button" class="ask-btn" data-roster-add></button>
      ${a.view?"":"</div>"}
    </div>
    <div class="directory-options" hidden>
      <div class="roster-options">
        <label data-roster-priority hidden><input type="checkbox">Matches first</label>
        ${showAll}${a.view?'<button type="button" data-coverage>Map summary</button>':firmLinks}${rosterLegend()}
      </div>
    <div class="desk-roster-filters">
      <select aria-label="Filter firm" data-roster-local="firm"></select>
      <select aria-label="Filter team" data-roster-local="team"></select>
      ${Object.entries({matches:"Matches only",act:"In ACT!",direct:"Direct",assets:"EIC assets",ranked:"Ranked",call:"Not called",email:"Not emailed"}).map(([key,name])=>
        `<label><input type="checkbox" data-roster-local="${key}" ${roster.local[key]?"checked":""}>${name}</label>`).join("")}
      <select aria-label="My outreach period" title="My recorded calls and emails" data-roster-local="days">${Outreach.ranges(roster.local.days)}</select>
    </div></div>
    <small role="status" data-roster-message></small></div>
    <div data-roster-results></div>
    <div data-pager hidden><button type="button" data-page="-1">‹ Previous</button><span></span><button type="button" data-page="1">Next ›</button></div>`;
  body.after(document.createRange().createContextualFragment(quickBar()));
  if (a.view && !roster.actRequest){
    roster.actRequest=loadViewContacts(roster);
    Promise.allSettled([loadContacts(),getRelationships(),loadActivitySource("call","me")])
      .then(()=>{if (detailsCurrent?.roster===roster) refreshLocationRoster();});
  }
  if (!roster.actRequest) roster.loading=true;
  refreshLocationRoster();
  body.scrollTop = roster.scroll;
  if (!roster.actRequest){
    const extra=a.bldg && a.key===OfficeIndex.key(a.addr,a.city,state) ? ActAddresses.buildingContacts(a.addr,a.city,state).then(contacts=>{
      const ids=new Set(roster.features.map(f=>String(f.properties.id)));
      for (const act of contacts){
        const id=act.contactKey;
        if (ids.has(id) || onlyFirm && String(act.firmCrd)!==String(onlyFirm)) continue;
        ids.add(id);
        roster.actStatuses.set(id,"linked");
        roster.features.push({actContact:act,properties:{id,n:act.name,f:act.firm||act.company||"Unknown firm",
          fc:act.firmCrd||act.company||"",_state:state,c:a.city,a:act.primary.line1}});
      }
    }) : Promise.resolve();
    roster.actRequest = Promise.allSettled([extra,loadRosterActStatuses(roster)]).then(results=>{
      roster.loading=false;
      if (results.some(r=>r.status==="rejected")) roster.error="Some ACT! data unavailable.";
      if (detailsCurrent?.roster === roster) refreshLocationRoster();
    });
    const sources = [activitySource("email", "me"), activitySource("call", "me")];
    if (sources.some(source => source.state !== "ready"))
      Promise.allSettled([loadActivitySource("email", "me"), loadActivitySource("call", "me")])
        .then(() => { if (detailsCurrent?.roster === roster) refreshLocationRoster(); });
  }
  syncDetailHash(null);
}

const locationBody = document.getElementById("firmOverviewBody");
locationBody.addEventListener("click",async event=>{
  if (event.target.closest("[data-desk-list]") && detailsCurrent?.type==="advisor"){
    const p=detailsCurrent.feature.properties;
    return openMapListAction({name:p.n,items:[{crd:String(p.id),name:p.n}]});
  }
});
document.addEventListener("click",async event=>{
  const copy=event.target.closest(".desk-copy");
  if (!copy) return;
  const value=copy.parentElement.querySelector("[data-copy-value]").textContent.trim();
  try {
    await navigator.clipboard.writeText(value);
    copy.setAttribute("data-copied","");
    copy.title="Copied";
    const label=copy.getAttribute("aria-label");
    const status=copy.nextElementSibling;
    status.textContent="Copied";
    setTimeout(()=>{copy.removeAttribute("data-copied");copy.title=label;status.textContent="";},1600);
  } catch { showNotice("Copy unavailable. Select the text to copy it manually."); }
});
locationBody.addEventListener("input", event => {
  if (!event.target.matches("[data-roster-search]") || !detailsCurrent?.roster) return;
  detailsCurrent.roster.query = event.target.value;
  detailsCurrent.roster.page=0;
  locationBody.scrollTop = 0;
  refreshLocationRoster();
});
locationBody.addEventListener("change", event => {
  if (event.target.matches("[data-directory-order]")){
    detailsCurrent.roster.sort=event.target.value;
    detailsCurrent.roster.page=locationBody.scrollTop=0;
    refreshLocationRoster();
    return;
  }
  const key=event.target.dataset.rosterLocal;
  if (key && detailsCurrent?.roster){
    detailsCurrent.roster.page=0;
    detailsCurrent.roster.local[key]=event.target.type==="checkbox" ? event.target.checked :
      key==="days" ? Number(event.target.value) : event.target.value;
    locationBody.scrollTop=0;
    refreshLocationRoster();
    return;
  }
  if (!event.target.closest("[data-roster-priority]") || !detailsCurrent?.roster) return;
  detailsCurrent.roster.matchesFirst = event.target.checked;
  locationBody.scrollTop = 0;
  refreshLocationRoster();
});
locationBody.addEventListener("click", event => {
  const team=event.target.closest("[data-open-team]");
  if (team) return openTeamRoster(team.dataset.openTeam);
  if (event.target.closest(".roster-outreach button") && detailsCurrent?.roster) {
    const entry=detailsCurrent;
    const action=event.target.closest("button").dataset.rosterAction || "list";
    const name=entry.location.addr || "Building";
    const audience=members=>Dial.rosterName(!!entry.location.team,name,entry.location.city,members);
    const rows=entry.roster.shown.map(({feature:f,name,team,firm})=>({
      ...(f.actContact ? ActAddresses.snapshot(f.actContact) : {crd:String(f.properties.id),name}),
      team,firm,state:f.properties._state
    }));
    if (action==="list" && rows.length===1) return openMapListAction({name,items:rows});
    return Dial.chooseRoster(rows,name,action).then(async selection=>{
      if (!selection || entry!==detailsCurrent) return;
      if (action==="list") return openMapListAction({name,items:selection.rows});
      if (listWorkspace?.owner) return showNotice("Return to your own lists to start outreach.");
      await dialReady;
      const {items,currentAct}=await loadActionContacts(selection.rows.map(r=>r.crd));
      if (entry!==detailsCurrent) return;
      if (action==="email") {
        const recipients=prepareListEmail({items},null,currentAct);
        recipients.sourceList={name:audience(selection.rows),size:items.length,excludedIds:selection.excludedIds};
        const checked=await mobileTerritoryReview(recipients,"email");
        if(checked&&entry===detailsCurrent)return openPreparedEmail(checked);
        return;
      }
      const callable=await mobileTerritoryReview(items.filter(callableContact),"call");
      if(!callable||entry!==detailsCurrent)return;
      if (!callable.length || callable.length>Dial.MAX_QUEUE) return showNotice("Choose 1 to "+Dial.MAX_QUEUE+" callable contacts.");
      if (dialSaving || Dial.state.saving) return showNotice("Finish saving the current call first.");
      if (!confirm("Start a temporary queue for "+callable.length+" of "+items.length+" selected advisors?")) return;
      if (!await Dial.confirmCallSwitch(undefined,{resumeCurrent:true})) return;
      Dial.cancelAuto();
      const queued=new Set(callable.map(item=>String(item.crd)));
      await Dial.startTemporaryQueue(callable,audience(selection.rows.filter(row=>queued.has(row.crd))));
      renderDialer();
    }).catch(error=>showNotice(error.message));
  }
  if (event.target.closest("[data-roster-add]") && detailsCurrent?.roster){
    const items=detailsCurrent.roster.shown.map(({feature:f,name})=>f.actContact
      ? ActAddresses.snapshot(f.actContact) : {crd:String(f.properties.id),name});
    return openMapListAction({name:detailsCurrent.location.addr,items});
  }
  const roster=detailsCurrent?.roster;
  if (!roster) return;
  const toggle=event.target.closest("[data-filter-label]");
  if (toggle){
    const options=locationBody.querySelector(".directory-options");
    options.hidden=!options.hidden;
    toggle.setAttribute("aria-expanded",String(!options.hidden));
    if (!options.hidden) refreshLocationRoster();
    return;
  }
  if (event.target.closest("[data-coverage]")) return populationSummary();
  if (event.target.closest("[data-directory-only]")){
    if (!detailsCurrent.location.view || scope==="US") return;
    setDirectoryIds(directoryIds ? null : new Set(roster.shown.map(r=>String(r.feature.properties.id))));
    // A standalone search pin lives outside the normal filtered marker layers.
    if (directoryIds){
      actContactMarker?.remove();
      actContactMarker=null;
    }
    document.getElementById("activeFilters").scrollLeft=0;
    redraw();
    return;
  }
  if (event.target.closest("[data-match-toggle]")) roster.local.matches=!roster.local.matches;
  else if (event.target.closest("[data-freeze]")){
    roster.frozen=!roster.frozen;
    const button=event.target.closest("[data-freeze]");
    button.setAttribute("aria-pressed",String(roster.frozen));
    button.textContent=roster.frozen?"Resume map":"Freeze";
    if (!roster.frozen) updateViewDirectory();
  } else if (!event.target.closest("[data-page]")) return;
  roster.page=event.target.closest("[data-page]")?roster.page+Number(event.target.closest("[data-page]").dataset.page):0;
  locationBody.scrollTop=0;
  refreshLocationRoster();
});

// Opening a location or a building from any drawer row now also takes the map
// there and rings it. The viewport moves only as far as it must: the zoom is
// never reduced, so drilling in from a close-up does not pull you back out.
document.addEventListener("click", e => {
  const b = e.target.closest("[data-a]");
  if (!b || b.dataset.a === undefined) return;
  const rec = b.dataset.bldg ? BLDG_BY_I[+b.dataset.a] : ADDR_BY_I[+b.dataset.a];
  if (!rec) return;
  openRoster(rec);
  map.setView([rec.lat, rec.lon], Math.max(map.getZoom(), 16), { animate:false });
  highlightLocation(rec);
  selectBuilding(buildingForRecord(rec));
});

// Drilling into the firm from an advisor or a location re-scopes the map
// without re-locating it: you asked to see the same place through a narrower
// lens. The fit rule is the one pickFirm already uses -- move only when staying
// put would show nothing at all.
document.addEventListener("click", e => {
  const b = e.target.closest("[data-firm-drill]");
  if (!b) return;
  const crd = String(b.dataset.firmDrill);
  highlightLocation(null);
  setSelectedFirm(crd);
  redraw(!anySelectedInView());
  openFirmOverview(crd);
});

// Clicking a teammate opens that person, the same way any other advisor on
// the map opens. Filters are relaxed first: a teammate is very often hidden by
// the rep's current filters, and silently doing nothing on click is worse than
// showing a person who does not match the screen.
document.addEventListener("click", async e => {
  const b = e.target.closest("[data-teammate]");
  if (!b) return;
  const id = String(b.dataset.teammate);
  const c = contactFor(id);
  const label = advisorDisplayName(id) || ("CRD " + id);
  // At national scope ALL is empty -- the map draws from the aggregate file
  // and loads per-state features only inside a scope. Without this the click
  // always reported "no mapped office", which is not what happened.
  const want = String(b.dataset.teammateState || "");
  let feats = ALL.filter(f => String(f.properties.id) === id);
  if (!feats.length && want && want !== scope){
    const outcome = await switchScope(want);
    if (!outcome || outcome.status !== "applied" || scope !== want) return;
    feats = ALL.filter(f => String(f.properties.id) === id);
  }
  if (!feats.length){
    showNotice(`${label} has no mapped office in ${scopeLabel(scope)}.`);
    return;
  }
  relaxFiltersForAdvisor(feats, feats[0].properties.n, false);
  focusedAdvisorId = id; focusedAdvisorLabel = feats[0].properties.n;
  redraw();
  flyToAdvisorGroup({ feats });
  detailsCurrent = null;
  openAdvisorDetails(feats[0]);
});

// jump to the same advisor's office in another state or territory
document.addEventListener("click", async e => {
  const b = e.target.closest("[data-advisor-elsewhere]");
  if (!b) return;
  const target = b.dataset.advisorElsewhere, id = String(b.dataset.advisorId);
  const label = focusedAdvisorLabel || b.querySelector("b")?.textContent || "this advisor";
  if (scope !== target){
    const outcome = await switchScope(target);
    if (!outcome || outcome.status !== "applied" || scope !== target) return;
  }
  const feats = ALL.filter(f => String(f.properties.id) === id);
  if (!feats.length){
    showNotice(`No mapped office for ${label} in ${scopeLabel(target)}.`);
    return;
  }
  relaxFiltersForAdvisor(feats, feats[0].properties.n, false);
  focusedAdvisorId = id; focusedAdvisorLabel = feats[0].properties.n;
  redraw();
  flyToAdvisorGroup({ feats });
  detailsCurrent = null;
  openAdvisorDetails(feats[0], false);
  showNotice(`Showing ${feats[0].properties.n} in ${scopeLabel(target)}.`);
});

// Clicking a roster row opens that advisor's popup. Everyone at one address
// shares a coordinate, so there is no marker to single out by filtering -- the
// popup is bound to the location directly, which also works for advisors the
// current filters have hidden from the map.
function openAdvisorPopup(f, row){
  openAdvisorDetails(f);
}

ActAddresses.setDesktopContact((contact, push) => {
  beginDetails({type:"act-contact", contact}, push);
  openFirmCrd = null;
  syncDetailHash(null);
  detailsDrawer.dataset.detailsType = "advisor";
  document.getElementById("detailsKind").textContent = "Advisor";
  document.getElementById("firmOverviewName").innerHTML =
    `<span class="desk-name">${esc(contact.name)}</span><span class="advisor-signals">${searchActBadge()}<span class="no-crd">No linked CRD</span></span>`;
  document.getElementById("firmOverviewMeta").textContent =
    [contact.company || contact.firm, [contact.primary?.city, contact.primary?.state].filter(Boolean).join(", ")].filter(Boolean).join(" · ");
  const body = document.createElement("div");
  body.className = "desk-act-contact";
  document.getElementById("firmOverviewBody").replaceChildren(body);
  suggestAdvisor(contact, body).catch(() => {}); // The ACT! record is usable without the SEC index.
  return {body, close:closeDetails};
});

function openAdvisorDetails(f, detailPush=true){
  if (!f) return;
  beginDetails({ type:"advisor", feature:f }, detailPush);
  openFirmCrd = null;
  const p = f.properties;
  const at = ADDR.get(addrKey(p));
  document.getElementById("detailsKind").textContent = "Advisor";
  const nameEl=document.getElementById("firmOverviewName");
  nameEl.innerHTML=`<span class="desk-name">${esc(p.n)}</span><span class="desk-marks">${flagMarks(p.id)}${ActAddresses.badgeSlot(p.id)}</span>`;
  const title=contactFor(p.id)?.ti;
  const place=[[p.c,p._state].filter(Boolean).join(", "),p.z].filter(Boolean).join(" ");
  document.getElementById("firmOverviewMeta").innerHTML=
    `<span class="desk-firm">${esc([p.f,title].filter(Boolean).join(" · "))}</span>${esc([place,"CRD "+p.id].filter(Boolean).join(" · "))}`;
  const bl = bldgForAddr(at, p.a);
  // Schedule A role at THIS firm, plus any held at another firm -- an advisor
  // who also owns a second RIA is worth surfacing, not hiding.
  const roles = ownerRolesFor(p.id);
  const here = roles.find(r => String(r.firmCrd) === String(p.fc));
  const elsewhereRoles = roles.filter(r => String(r.firmCrd) !== String(p.fc));
  // Whether the person you are looking at can actually decide anything is the
  // single most consequential fact on this card, so it leads rather than sitting
  // as grey text under the firm row.
  const roleLine = here
    ? `<div class="owner-callout">
         <div class="owner-callout-head">${esc(here.title || "Owner or officer")}</div>
         <div class="owner-callout-tags">
           ${here.code ? `<span class="owner-tag strong">${here.code === "NA"
             ? "Officer · holds under 5%" : `Owns ${esc(OWNERSHIP_BANDS[here.code] || here.code)}`}</span>` : ""}
           ${here.ctrl ? `<span class="owner-tag">Control person</span>` : ""}
           <span class="owner-tag muted">ADV Schedule A</span>
         </div>
       </div>`
    : "";
  // A Barron's ranking is third-party validation a rep can open a call with, so
  // it sits above the fold with the ownership callout. Every entry names its
  // list and year: the four lists rank different universes, and the
  // independent list is a year behind the other three.
  const barronsHits = barronsFor(p.id);
  const barronsLine = barronsHits.length
    ? `<div class="owner-callout barrons-callout">
         <div class="owner-callout-head">BARRON'S RANKED</div>
         <div class="owner-callout-tags">
           ${barronsHits.map(h =>
             `<a class="owner-tag strong barrons-tag" href="${esc(h.url)}" target="_blank"
                 rel="noopener" title="${esc(barronsTitle(h))} — open on Barron's">
                ${esc(barronsRankText(h))}<small>${esc(String(h.year || ""))}</small></a>`).join("")}
         </div>
         <p class="owner-callout-note">${esc(barronsHits.map(barronsTitle).join(" · "))}</p>
       </div>`
    : "";
  // Forbes sits beside Barron's but states its provenance, because most of
  // these CRDs were inferred rather than published. An inferred row says so on
  // its face: a rep about to open a call with a ranking needs to know whether
  // we are certain it is this person.
  const forbesHits = forbesFor(p.id);
  const teamAssets = forbesTeamAssets(p.id);
  const forbesLine = forbesHits.length
    ? `<div class="owner-callout forbes-callout">
         <div class="owner-callout-head">FORBES RANKED</div>
         <div class="owner-callout-tags">
           ${forbesHits.map(h =>
             `<a class="owner-tag strong forbes-tag${h.confirmed ? "" : " forbes-inferred"}"
                 href="${esc(h.url)}" target="_blank" rel="noopener"
                 title="${esc(h.full)}">${h.confirmed ? "" : "&#8776;"}${esc(h.label)}</a>`).join("")}
         </div>
         <p class="owner-callout-note">${esc(forbesHits.map(h => h.full).join(" · "))}</p>
         ${forbesHits.every(h => h.confirmed) ? "" :
           `<p class="owner-callout-note forbes-caveat">&#8776; Identified by matching name,
              firm and location &mdash; Forbes publishes no CRD. Correct for 99.6% of the
              advisors whose CRD is independently known.</p>`}
         ${teamAssets != null
           ? `<p class="owner-callout-note forbes-assets"><b>${esc(fmtMoney(teamAssets))}</b>
                team assets <span class="mini-note">the whole team's book, not this
                advisor's alone</span></p>` : ""}
       </div>`
    : "";
  // Queued after the body is written, below.
  const roleRows = elsewhereRoles.map(r =>
    `<button type="button" class="detail-row" data-firm-profile="${esc(r.firmCrd)}">` +
    `<span class="detail-row-main"><b>Also ${esc(r.title || "an owner")} at another firm</b>` +
    `<small>CRD ${esc(r.firmCrd)}${r.ctrl ? " · control person" : ""}</small></span>` +
    `<span class="detail-chevron">›</span></button>`).join("");
  const contactMarkup = contactBlock(p);
  document.getElementById("firmOverviewBody").innerHTML = `
    ${ActAddresses.slot(p.id)}
    ${contactMarkup}${contactMarkup.includes("data-contact-activity") ? "" : ContactActivityView.slot}
    ${barronsLine}
    ${forbesLine}
    ${roleLine}
    ${at ? `<section class="profile-section desk-office"><h3>Office ${workingLocationNote(p)}</h3>
      <a class="desk-directions" target="_blank" rel="noopener noreferrer"><span data-field-working-address>${esc([p.a,place].filter(Boolean).join("\n"))}</span><strong>Directions ↗</strong></a><div class="detail-list">
      ${bl && p.lt!==1 ? `<button type="button" class="detail-row desk-building" data-a="${bl.i}" data-bldg="1"><span class="detail-row-main"><b>${bl.ids.size>1 ? (bl.ids.size-1).toLocaleString()+" other mapped advisor"+(bl.ids.size===2?"":"s")+" in this building" : "View building roster"}</b></span><span class="detail-chevron">›</span></button>` : ""}
      ${otherOfficeRows(p)}
    </div><div id="advisorElsewhere" data-for="${esc(p.id)}"></div>
      ${ActAddresses.officeSlot(p.id)}${remoteNote(p)}${uncertainNote(p)}</section>`
      : ActAddresses.officeSlot(p.id)}
    <details class="desk-registration"><summary>Registration &amp; credentials</summary>
    <section class="profile-section"><h3>History${infoBox(
      "Current registration facts and registration history as filed with the SEC. Dates can differ by days from the advisor's actual start and finish.")}</h3>
      <div id="advisorHistory" data-for="${esc(p.id)}"><p class="profile-empty">Loading history…</p></div></section>
    ${p.g ? `<section class="profile-section"><h3>Designations</h3><p>${esc(p.g.split("|").join(", "))}</p></section>` : ""}
    </details>
    <details class="desk-registration desk-disclosures"><summary>Disclosures ${p.dr?.length ? `<span class="profile-warn">⚠ ${p.dr.length}</span>` : ""}</summary>
    <section class="profile-section"><h3>Reported categories${infoBox(
      "Categories as reported on Form ADV / BrokerCheck. A disclosure is not by itself a finding — open IAPD for the underlying event detail.")}</h3>
      ${p.dr && p.dr.length
        ? `<p class="profile-warn">⚠ ${esc(p.dr.join(", "))}</p>`
        : `<p class="profile-empty">None reported.</p>`}</section>
    ${p.u || ADMIN ? `<div class="profile-actions">
      ${p.u ? `<a href="${esc(p.u)}" target="_blank" rel="noopener">Individual IAPD ↗</a>` : ""}
      ${ADMIN ? `<button type="button" data-act-json="${esc(p.id)}">CRM record (JSON)</button>` : ""}
    </div>` : ""}
    </details>
    <details class="desk-registration desk-firm-details"><summary>Firm details</summary><div class="detail-list">
      <button type="button" class="detail-row" data-firm-drill="${esc(p.fc)}"><span class="detail-row-main">
        <b>${esc(p.f)}</b><small>CRD ${esc(p.fc)}${p.ra != null ? ` · ${fmtMoney(p.ra * 1e6)} total RAUM` : ""} · show this firm here</small></span><span class="detail-chevron">›</span></button>
    ${roleRows}</div>
      <div class="profile-actions advisor-firm-actions">
        <a href="${firmIapdUrl(p.fc)}" target="_blank" rel="noopener">Firm IAPD ↗</a>
        <button type="button" data-profile-advisors-scope="${esc(scope)}" data-profile-crd="${esc(p.fc)}">Show this firm's advisors</button>
      </div>
    </details>`;
  selectBuilding(buildingForRecord(at));
  const directions=document.querySelector("#firmOverviewBody .desk-directions");
  if (directions) {
    const label=directions.querySelector("span");
    const update=()=>{directions.href="https://www.google.com/maps/dir/?api=1&destination="+encodeURIComponent(label.textContent.replace(/\n/g,", "));};
    new MutationObserver(update).observe(label,{childList:true});
    update();
  }
  const activity = document.querySelector("#firmOverviewBody [data-contact-activity]");
  const contact = contactFor(p.id);
  const activityTeam = teamFor(contact) || practiceFor(contact);
  ContactActivityView.mount(activity, { inline:true, crd:p.id, name:contact?.n || p.n, email:contact?.e,
    usedName:contact?.sal, phone:contact?.wd || contact?.w || contact?.cd, teamName:activityTeam?.n,
    team:(activityTeam?.m || []).filter(([id]) => String(id) !== String(p.id)).map(([id]) => {
      const mate = contactFor(id);
      return { kind:"contact", id:String(id), name:mate?.n || "CRD " + id, email:mate?.e || "",
        usedName:mate?.sal || "", subtitle:mate?.ti || mate?.cn || p.f };
    }),
    reviewOwner:ContactActivityView.ownerEmail(contact?.o, SALES_TERRITORY),
    confirmDnc: card => Dial.confirmGrave("do-not-call",{ name:card.name, unconfirmed:contact?.t === "review" }),
  });
  historyShard(p.id).then(shard => renderAdvisorHistory(p, shard[String(p.id)]));
  // the out-of-scope offices need the national index; fill them in when it
  // arrives rather than making the panel wait for it
  loadAdvisorIndex().then(() => {
    const slot = document.getElementById("advisorElsewhere");
    if (!slot || slot.dataset.for !== String(p.id)) return;
    slot.innerHTML = crossScopeOfficeRows(p);
    // The map shows the name they go by; name the filed one too, because that
    // is what IAPD, a CRM record and a compliance list will say.
    const row = advisorRow(p.id);
    const meta = document.getElementById("firmOverviewMeta");
    if (row && row[6] && !meta.textContent.includes("filed as"))
      meta.append(` · filed as ${row[6]}`);
  }).catch(() => {});
  syncDetailHash(null);
}

// An "i" affordance carrying its explanation in the shared floating tooltip,
// so a caveat is available on demand instead of occupying a paragraph in every
// record. Markup matches the panel's existing .info-wrap so the styling and the
// delegated hover/focus handling are the same.
function infoBox(text){
  return ` <span class="info-wrap"><button type="button" class="info-button" aria-label="More information">i</button>` +
    `<span class="info-popover" role="tooltip">${esc(text)}</span></span>`;
}

// Advisors are commonly filed at several branches. The map de-duplicates them
// by advisor id, so without this the other offices are simply unreachable from
// the person you are looking at.
function otherOfficeRows(p){
  const id = String(p.id), here = addrKey(p);
  const seen = new Set([here]);
  const others = [];
  for (const f of ALL){
    if (String(f.properties.id) !== id) continue;
    const k = addrKey(f.properties);
    if (seen.has(k)) continue;
    seen.add(k);
    const at = ADDR.get(k);
    if (at) others.push(at);
  }
  if (!others.length) return "";
  // a few advisors are filed at dozens of branches (51 is the Georgia record),
  // so cap the list and state what is withheld rather than flooding the panel
  const CAP = 8;
  const rows = others.slice(0, CAP).map(at =>
    `<button type="button" class="detail-row" data-a="${at.i}"><span class="detail-row-main">` +
    `<b>${esc(at.addr || at.city || "Filed office")}</b><small>Also filed here · ` +
    `${esc([at.city, at.zip].filter(Boolean).join(" "))} · ${at.ids.size.toLocaleString()} advisor${at.ids.size === 1 ? "" : "s"}</small>` +
    `</span><span class="detail-chevron">›</span></button>`).join("");
  const rest = others.length - CAP;
  return rows + (rest > 0
    ? `<p class="profile-note">and ${rest.toLocaleString()} further filed address${rest === 1 ? "" : "es"} in ${esc(scopeLabel(scope))}.</p>`
    : "");
}

// Offices OUTSIDE the loaded scope. ALL holds only the current state or
// territory, so an advisor filed in two territories showed just the half you
// happened to be looking at -- Thomas Tolleson (Perigon) has one office in San
// Francisco and one in Atlanta, and neither view admitted the other existed.
// The national search index carries every filed place, so use it and offer a
// jump that loads the scope the office sits in.
function crossScopeOfficeRows(p){
  const row = advisorRow(p.id);
  const places = row && row[7];
  if (!places || places.length < 2) return "";
  const hereStates = new Set(scope === "US" ? []
    : scope.startsWith("T:") ? (TERRITORIES[scope.slice(2)] || []) : [scope]);
  const away = places.filter(([state]) => !hereStates.has(state));
  if (!away.length) return "";
  return `<p class="history-label">Also filed outside this view</p><div class="detail-list">` +
    away.slice(0, 6).map(([state, cityIdx]) => {
      const city = ADV_INDEX.cities[cityIdx] || "";
      const territory = STATE_TO_TERRITORY[state];
      const target = territory ? terrKey(territory) : state;
      return `<button type="button" class="detail-row" data-advisor-elsewhere="${esc(target)}" data-advisor-id="${esc(p.id)}">` +
        `<span class="detail-row-main"><b>${esc([city, state].filter(Boolean).join(", "))}</b>` +
        `<small>Open ${esc(territory || scopeLabel(state))} to see this office</small></span>` +
        `<span class="detail-chevron">›</span></button>`;
    }).join("") + `</div>`;
}

// The advisor is filed here, but their current employment record names a
// different city. Their real workplace is only known to city level, so they are
// left at the filed address and the disagreement is stated rather than resolved.
// A city-only filing is not a failure to locate somebody -- it is the firm
// saying which town they work in and declining to give a desk. That is enough
// to own the territory and place a call, and not enough to drive to, so it is
// stated rather than dressed up as an address.
function remoteNote(p){
  if (p.lt !== 1) return "";
  return `<p class="remote-note"><b>Works in this area.</b> The firm filed a city and ` +
    `state for this advisor but no street address, so the pin sits at the centre of ` +
    `${esc(p.c || "the town")}. Good for territory and a phone call; not an address to visit.</p>`;
}

function workingLocationNote(p){
  const source=p.ls===2 ? "ACT!" : p.ls===1 ? "Firm roster" : "";
  return source ? `<span title="Working office from ${source}. The SEC-filed branch remains separate.">${source}</span>` : "";
}

function uncertainNote(p){
  if (!p.unc) return "";
  return `<p class="uncertain-note"><b>Address uncertain.</b> Filed at this office, but the ` +
    `employment record on file says ${p.home ? esc(p.home) : "somewhere else"}. ` +
    `Treat the street address as a registration, not a confirmed workplace.</p>`;
}

function expandRosterRow(row,feature){
  const p=feature.properties,id=String(p.id);
  const preview=document.createElement("div");
  preview.className="member-preview desk-preview";
  row.after(preview);
  row.querySelector(".roster-name").setAttribute("aria-expanded","true");
  const action=feature.external ? `data-teammate="${esc(id)}" data-teammate-state="${esc(p._state)}"` : "data-open-profile";
  mountMemberPreview(preview,id,p.n,`<div class="roster-preview-head"><button type="button" class="roster-open" ${action}>Open advisor ›</button></div>`);
  preview.querySelector(".roster-preview-head").prepend(row.querySelector(".roster-extra").content.cloneNode(true));
  const open=preview.querySelector("[data-open-profile]");
  if (open) open.onclick=()=>feature.actContact ? ActAddresses.contactDetails(feature.actContact) : openAdvisorPopup(feature,row);
}

document.getElementById("firmOverviewBody").addEventListener("click", e => {
  if (e.target.closest("a, [data-contact], [data-person-actions], [data-quick-id]")) return;
  const row = e.target.closest(".rrow");
  if (!row) return;
  const f = rosterRows[+row.dataset.ri];
  if (!f || !detailsCurrent?.roster) return;
  const roster=detailsCurrent.roster;
  const key=String(f.properties.id);
  const before=row.getBoundingClientRect().top;
  locationBody.querySelector(".desk-preview")?.remove();
  locationBody.querySelector('.roster-name[aria-expanded="true"]')?.setAttribute("aria-expanded","false");
  roster.expanded=roster.expanded===key ? "" : key;
  if (roster.expanded) expandRosterRow(row,f);
  locationBody.scrollTop+=row.getBoundingClientRect().top-before;
});
map.on("click", () => {
  if (!lassoArmed && !lassoDrawing && !detailsDrawer.hidden && !detailsCurrent?.location?.view) closeDetails();
});

// ---- viewport wiring ----
// State mode adds every marker up front and lets clustering handle the view, so
// a pan only needs the panel recomputed. National mode draws just the offices in
// view, so it must re-render the layer too or panning leaves the map empty.
let t = null;
map.on("moveend zoomend", () => {
  clearTimeout(t);
  t = setTimeout(() => {
    if (scope === "US") renderNational(false);
    refreshPanel();
    if (detailsCurrent?.location?.view && !detailsCurrent.roster.frozen){ updateViewDirectory(); refreshLocationRoster(); }
  }, 120);
});


document.addEventListener("click", e => {
  const profile = e.target.closest("[data-firm-profile]");
  if (profile){ e.preventDefault(); openFirmOverview(profile.dataset.firmProfile); return; }
  const actJson = e.target.closest("[data-act-json]");
  if (actJson){ e.preventDefault(); showActJson(actJson.dataset.actJson); return; }
  const followOpen = e.target.closest("[data-follow-open]");
  if (followOpen){
    e.preventDefault();
    openFollowUp(followOpen.dataset.followOpen, followOpen.dataset.followName);
    return;
  }
  const activityMsg = e.target.closest("[data-activity-msg]");
  if (activityMsg){
    e.preventDefault();
    showActivityMessage(activityMsg.dataset.activityCrd, activityMsg.dataset.activityMsg);
    return;
  }
  const advisors = e.target.closest("[data-profile-advisors-scope]");
  if (advisors){
    showFirmAdvisors(advisors.dataset.profileCrd, advisors.dataset.profileAdvisorsScope, false);
    return;
  }
  const allOffices = e.target.closest("[data-profile-all-offices]");
  if (allOffices){
    const crd = String(allOffices.dataset.profileAllOffices);
    focusFirmNational(crd, false);
  }
});
document.getElementById("firmOverviewClose").addEventListener("click", () => {
  if (!returnFromListMember()) closeFirmOverview();
});
window.addEventListener("popstate", openFirmFromHash);
window.addEventListener("hashchange", openFirmFromHash);
// Arriving from the field view a second time only changes the hash -- no
// reload, so boot never runs again. Safe to bind: runSearch does not touch it.
window.addEventListener("hashchange", searchFromHash);
document.addEventListener("keydown", e => {
  if (e.key !== "Escape" || e.defaultPrevented || detailsDrawer.hidden ||
      document.querySelector("dialog[open],#emailComposerBack:not([hidden])") ||
      e.target.closest("textarea,input,select,[contenteditable=true]")) return;
  if (!returnFromListMember()) closeDetails();
});

// ---- CSV export ----
// The interim path to a CRM: everything a rep researched here leaves as a file
// keyed on advisor CRD and firm CRD. Exports exactly what the panel is showing
// -- current filters, current viewport -- so the file reconciles with the
// screen it came from.
function csvCell(value){
  let text = value == null ? "" : String(value);
  // Excel and Sheets execute a cell that opens with = + - or @, so an advisor
  // named "-Smith" or a firm called "=Value Partners" becomes a formula in a
  // file a rep opens without thinking. A leading apostrophe is the standard
  // neutraliser and is not displayed. Tab and CR are included because some
  // spreadsheet versions treat them as formula leaders too.
  if (/^[\s\u0000-\u001f]*[=+\-@]|^[\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function csvDownload(name, header, rows, extra, context = {}){
  // A real header in row 1 makes this immediately tabular in Excel. Put
  // provenance in columns instead of comment lines ahead of the header.
  const metadata = [context.scope || scopeLabel(scope), context.filters || activeFilterSummary(),
    META && META.source_date ? META.source_date : "unknown", DATA_VERSION,
    new Date().toISOString(), extra || ""];
  const columns = [...header, "Export scope", "Export filters", "SEC feed date", "Data build", "Exported UTC", "Export notes"];
  const body = [columns, ...rows.map(row => [...row, ...metadata])]
    .map(row => row.map(csvCell).join(",")).join("\r\n");
  const blob = new Blob(["\ufeff" + body + "\r\n"], { type:"text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 0);
}

function activeFilterSummary(){
  const bits = [...document.querySelectorAll("#activeFilters .filter-chip")]
    .map(c => c.textContent.trim());
  return bits.length ? bits.join("; ") : "none";
}

// ZIP stays plain. Wrapping it as ="01880" would protect the leading zero in
// Excel but arrives literally in a CRM field, and this file is meant for both.
// The provenance header warns instead; importing as text is the reliable fix.
function csvZip(zip){ return zip || ""; }

function epochDayIso(day){
  return Number.isInteger(day) ? new Date(day * FILTER_DAY_MS).toISOString().slice(0, 10) : "";
}

async function exportAdvisors(){
  if (!await loadContacts()) return showNotice("Contact details could not be loaded. Retry the export.");
  const bounds = map.getBounds();
  const seen = new Set();
  const rows = [];
  for (const f of ALL){
    const p = f.properties;
    if (!passesFilters(p)) continue;
    const [lon, lat] = f.geometry.coordinates;
    if (!bounds.contains([lat, lon])) continue;
    const key = `${p.id}|${p.fc}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const idx = advisorRow(p.id);
    const role = ownerRolesFor(p.id).find(r => String(r.firmCrd) === String(p.fc));
    const bar = barronsFor(p.id);
    const contact = contactFor(p.id) || {};
    rows.push([
      p.n, idx && idx[6] ? idx[6] : "", p.id,
      p.f, p.fc,
      role ? role.title : "", role ? (OWNERSHIP_BANDS[role.code] || role.code) : "",
      role && role.ctrl ? "Y" : "",
      p.a, p.c, p._state, csvZip(p.z),
      p.unc ? "Y" : "", p.unc ? p.home : "",
      p.d ? "Dual" : "RIA-only",
      epochDayIso(p.jd),
      p.g ? p.g.split("|").join("; ") : "",
      p.dr && p.dr.length ? p.dr.join("; ") : "",
      p.pf || 0,
      STATE_TO_TERRITORY[p._state] || "",
      p.u || "",
      // appended, never inserted: the sort below reads this array positionally
      bar.length ? bar.map(h => `${barronsRankText(h)} (${h.year})`).join("; ") : "",
      bar.length ? bar[0].url : "",
      forbesFor(p.id).map(h => `${h.label}${h.confirmed ? "" : " (inferred)"}`).join("; "),
      forbesTeamAssets(p.id) == null ? "" : Math.round(forbesTeamAssets(p.id)),
      contact.e || "", contact.w || "", contact.c || "", contact.sal || "", contact.t || "", contact.src || "",
    ]);
  }
  const extra=matchingActContacts().filter(a=>a.coordinates && bounds.contains(a.coordinates));
  const crds=new Set(rows.map(row=>row[2]));
  if(extra.length){
    let contacts;
    try{contacts=await ActAddresses.loadListContacts(extra.map(a=>({crd:a.contactKey})))}
    catch{return showNotice("ACT! contacts could not be loaded. Retry the export.")}
    const current=new Map(contacts.map(c=>[c.contactKey,c]));
    if(extra.some(a=>!current.has(a.contactKey)))return showNotice("Some ACT! contacts are unavailable. Refresh before exporting.");
    for(const a of extra){
      const c=current.get(a.contactKey),address=c.primary||{};
      const row=Array(31).fill("");
      row[0]=c.name;row[3]=c.firm||c.company||firmLabelForCrd(a.firmCrd)||"";row[4]=a.firmCrd||"";
      row[8]=address.line1;row[9]=address.city;row[10]=address.state;row[11]=csvZip(address.postalCode);
      row[19]=STATE_TO_TERRITORY[address.state]||"";row[25]=c.email;row[26]=c.phone;
      row[28]=c.greeting;row[29]="ACT! only";row[30]="ACT!";
      rows.push(row);
    }
  }
  rows.sort((a, b) => String(a[3]).localeCompare(String(b[3])) ||
                      String(a[0]).localeCompare(String(b[0])));
  // the KPI counts distinct people; this file carries one row per
  // advisor-firm relationship, so the two legitimately differ
  const people = crds.size+extra.length;
  csvDownload(`advisors_${scopeLabel(scope).replace(/\W+/g, "_")}.csv`, [
    "Advisor","Filed name","Advisor CRD","Firm","Firm CRD",
    "Role at firm","Ownership","Control person",
    "Street","City","State","ZIP",
    "Address uncertain","Employment record says",
    "Registration","Joined firm",
    "Designations","Disclosures","Prior firms","Territory","IAPD",
    "Barron's ranking","Barron's profile",
    "Forbes ranking","Forbes team assets ($)",
    "Email","Work phone","Mobile phone","Greeting","Identity match tier","Contact source",
  ], rows, `${people.toLocaleString()} distinct advisors, one row per advisor-firm relationship`);
  showNotice(`Exported ${rows.length.toLocaleString()} rows for ${people.toLocaleString()} advisors.`);
}

function exportContactList(name, items){
  const pins = new Map(ALL.map(feature => [String(feature.properties.id), feature.properties]));
  const rows = items.map(item => {
    const id = String(item.crd || item.contactId || "");
    const act = ActAddresses.current(id);
    if (ActAddresses.isContactKey(id))
      return [name, act?.name || item.name, "", act?.firm || item.firm, act?.email || "", item.email || "",
        act?.phone || "", "", item.phone || "", act?.primary?.line1 || "", act?.primary?.city || item.city || "",
        act?.primary?.state || item.state || "", act?.primary?.postalCode || "", act?.greeting || "", "ACT! contact", ""];
    const contact = contactFor(id) || {}, pin = pins.get(id) || {};
    return [name, advisorDisplayName(id, item.name) || item.name || `CRD ${id}`, id,
      contact.cn || item.firm || pin.f || "", contact.e || "", item.email || "",
      contact.w || "", contact.c || "", item.phone || "", pin.a || "",
      pin.c || item.city || "", pin._state || item.state || "", pin.z || "",
      contact.sal || "", contact.src || "", contact.t || ""];
  });
  csvDownload(`advisors_${String(name).replace(/[^a-z0-9_-]+/gi, "_")}.csv`, [
    "List", "Advisor", "Advisor CRD", "Firm", "Current Map email", "Saved list email",
    "Work phone", "Mobile phone", "Saved list phone", "Street", "City", "State", "ZIP", "Greeting",
    "Contact source", "Identity match tier",
  ], rows, "Complete list membership; export does not establish email eligibility. Import ZIP and phone columns as text.",
    { scope:`Contact list: ${name}`, filters:"Complete membership; map filters and viewport do not apply" });
  showNotice(`Exported ${rows.length.toLocaleString()} people from ${name}. Open the CSV in Excel; use Data > From Text/CSV to preserve ZIP and phone formatting.`);
}

function exportFirms(){
  const rows = FIRMS.map(f => {
    const profile = FIRM_PROFILES ? FIRM_PROFILES.profiles[String(f.crd)] : null;
    const owners = profile && profile.own ? (profile.own.a || []) : [];
    const lead = owners.find(o => o[4] && o[4] !== "NA") || owners[0];
    const chain = profile && profile.own ? (profile.own.chain || []) : [];
    return [
      f.firm, f.crd,
      f.advisors, f.offices,
      f.relevantAum == null ? "" : Math.round(f.relevantAum),
      f.raum == null ? "" : Math.round(f.raum * 1e6),
      profile ? (profile.selects ? "Y" : "N") : "",
      profile ? (profile.firm_type || "") : "",
      profile ? (profile.city || "") : "", profile ? (profile.state || "") : "",
      profile ? profileWebsite(profile.website) : "",
      profile && profile.aka ? profile.aka.join("; ") : "",
      lead ? lead[0] : "", lead ? (OWNERSHIP_BANDS[lead[4]] || lead[4]) : "",
      owners.filter(o => o[5]).map(o => o[0]).slice(0, 5).join("; "),
      chain.length ? chain[chain.length - 1] : "",
      firmIapdUrl(f.crd),
    ];
  });
  csvDownload(`firms_${scopeLabel(scope).replace(/\W+/g, "_")}.csv`, [
    "Firm","Firm CRD","Advisors in view","Offices in view",
    "Relevant AUM (in view, $)","Total regulatory AUM ($)",
    "Selects outside managers","Firm type","City","State","Website","Former names",
    "Largest owner","Ownership","Control persons","Ultimate parent","IAPD",
  ], rows);
  showNotice(`Exported ${rows.length.toLocaleString()} firms.`);
}

document.addEventListener("click", e => {
  if (e.target.closest("#exportAdvisors")) exportAdvisors();
  else if (e.target.closest("#exportFirms")) exportFirms();
});


// ---- firm exclusion ----
// Struck-off firms leave the map AND the "firms in view" list, so the list
// itself cannot offer the way back. The removable pills above it are that way
// back: without them an exclusion would be irreversible except by resetting
// every filter, which is not a fair trade for one mis-click.
const EXCLUDED_NAMES = new Map();          // crd -> name, for the pill labels

function excludeFirm(crd, name){
  crd = String(crd);
  if(selectedFirms.includes(crd)){
    selectedFirms=selectedFirms.filter(x=>x!==crd);
    syncFirmColors();
    document.getElementById("clearFirms").hidden=!selectedFirms.length;
  }
  if (name) EXCLUDED_NAMES.set(crd, name);
  excludedFirms.add(crd);
  syncFilterButtons();
  redraw();
  showNotice(`${name || "Firm " + crd} excluded from the map. ` +
             `${excludedFirms.size} firm${excludedFirms.size === 1 ? "" : "s"} excluded.`);
}

function includeFirm(crd){
  excludedFirms.delete(String(crd));
  syncFilterButtons();
  redraw();
}

function renderExcludedFirms(){
  const slot = document.getElementById("excludedFirms");
  if (!slot) return;
  slot.hidden = excludedFirms.size === 0;
  if (!excludedFirms.size){ slot.innerHTML = ""; return; }
  const pills = [...excludedFirms].map(crd => {
    const name = EXCLUDED_NAMES.get(crd) || firmLabelForCrd(crd) || `CRD ${crd}`;
    return `<button type="button" class="excl-pill" data-include-firm="${esc(crd)}" ` +
           `title="Restore ${esc(name)} to the map"><span>${esc(firmLabel(name))}</span><b>Undo</b></button>`;
  }).join("");
  slot.innerHTML = `<span class="excl-label">Excluded</span>${pills}` +
    (excludedFirms.size>1 ? '<button type="button" class="mini" id="clearExcluded">Restore all</button>' : '');
}

document.addEventListener("click", e => {
  const off = e.target.closest("[data-exclude-firm]");
  if (off){
    e.preventDefault(); e.stopPropagation();
    excludeFirm(off.dataset.excludeFirm,firmLabel(firmLabelForCrd(off.dataset.excludeFirm)));
    return;
  }
  const on = e.target.closest("[data-include-firm]");
  if (on){ e.preventDefault(); includeFirm(on.dataset.includeFirm); return; }
  if (e.target.closest("#clearExcluded")){
    excludedFirms.clear(); syncFilterButtons(); redraw();
  }
});

function firmLabel(name){return Dial.firmLabel(name);}
function setupDesktopFilters(group){
  const get=id=>document.getElementById(id);
  const header=get("panel").querySelector("header");
  new ResizeObserver(()=>get("panel").style.setProperty("--filters-offset",header.offsetHeight+"px")).observe(header);
  get("filterState").querySelector(".label").after(get("activeFilters"));
  get("activeFilters").addEventListener("wheel",e=>{
    const bar=e.currentTarget;
    if(!e.deltaY || e.deltaX || e.ctrlKey || bar.scrollWidth<=bar.clientWidth)return;
    const before=bar.scrollLeft;
    bar.scrollLeft+=e.deltaY;
    if(before!==bar.scrollLeft)e.preventDefault();
  },{passive:false});
  get("quickFilters").onclick=e=>{
    const key=e.target.dataset.quick;
    if(!key || scope==="US")return;
    if(key==="rank")return get("rankedOnly").click();
    if(key==="book"){
      if(!assetsOnly)return get("assetProductToggle").querySelector('[data-product="any"]').click();
      assetsOnly=false;assetProducts.clear();syncAssetsUI();
    }
    if(key==="email")quickEmail=!quickEmail;
    if(key==="phone")quickPhone=!quickPhone;
    if((key==="email" || key==="phone") && (quickEmail || quickPhone))refreshChannelContacts();
    if(key==="crm")quickAct=!quickAct;
    redraw();
  };
  const saved=document.createElement("details");
  saved.className="filter-group";
  saved.innerHTML='<summary>Saved filters</summary><div id="savedRules"></div><button class="mini" id="saveRules">Save current filters…</button>';
  group.after(saved);
  saved.ontoggle=async()=>{
    if(!saved.open)return;
    const slot=get("savedRules");
    slot.textContent="Loading…";
    try{
      const rules=await loadDynamicAudiences();
      slot.textContent=rules.length?"":"No saved filters yet.";
      for(const rule of rules){
        const b=document.createElement("button"); b.className="mini"; b.textContent=rule.name;
        b.onclick=()=>openAudienceFromLink(rule.id);
        slot.append(b);
      }
    }catch{slot.textContent="Saved filters unavailable. Reopen to retry.";}
  };
  get("saveRules").onclick=async()=>{
    const reason=dynamicAudienceIssue();
    if(reason || listWorkspace){showNotice(reason||"Switch to your own lists to save filters.");return;}
    await openMapListAction();
    const mode=get("mapListMode");
    if(mode){mode.value="dynamic";mode.dispatchEvent(new Event("change",{bubbles:true}));saved.open=false;}
  };
}
// The ACT!-only asset index records "contactable" without naming a channel.
let channelRequest;
async function loadChannelContacts(){
  const missing=Object.keys(ACT_ASSETS?.act_contacts || {}).filter(key=>!ActAddresses.current(key));
  if(!missing.length)return;
  if(!channelRequest)channelRequest=ActAddresses.loadListContacts(missing.map(crd=>({crd})))
    .finally(()=>{channelRequest=null;});
  await channelRequest;
}
function refreshChannelContacts(){
  if(!ACT_ASSETS)return;
  loadChannelContacts().then(()=>{if(quickEmail || quickPhone)redraw();}).catch(()=>{
    if(quickEmail || quickPhone)showNotice("Some ACT! contact details could not be checked. Results may be incomplete.");
  });
}
function syncQuickFilters(){
  const bar=document.getElementById("quickFilters");
  bar.hidden=scope==="US";
  const states={email:quickEmail,phone:quickPhone,crm:quickAct,rank:rankedOnly,book:assetsOnly};
  for(const b of bar.children){
    const k=b.dataset.quick;
    b.disabled=scope==="US"||(k==="book"?SUPPORT.act!=="ready":k==="rank"?document.getElementById("rankedOnly").disabled:!CONTACTS_READY);
    b.setAttribute("aria-pressed",String(states[k]));
  }
}

/* Use the same personal activity feed as Field. Batch actions stay in EmailComposer. */
document.getElementById("activityHistory").onclick=async event=>{
  if(document.getElementById("activityDrawer")?.open)return;
  closeListManager(false);
  if(detailsCurrent){listMemberReturn=null;closeDetails();}
  const opener=event.currentTarget, dialog=document.createElement("dialog");
  dialog.id="activityDrawer";dialog.setAttribute("aria-labelledby","activityTitle");
  dialog.innerHTML=`<div class="history-heading"><h2 id="activityTitle">History</h2>
    <button class="mini" data-email="history">Manage email batches ›</button>
    <button class="settings-btn" aria-label="Close history">×</button></div>
    <input type="search" placeholder="Search history" aria-label="Search history">
    <div class="seg" role="group" aria-label="Activity type"></div>
    <div class="history-range"><select aria-label="Date range">${[7,30,60,90,180,365].map(n=>`<option value="${n}" ${n===30?"selected":""}>Last ${n} days</option>`).join("")}</select>
    <label><input type="checkbox"> Show discarded</label>
    <button class="mini" data-browse-templates hidden>Browse templates</button></div>
    <div role="status">Loading history…</div><div class="activity-stream"></div>`;
  document.body.append(dialog);
  const find=q=>dialog.querySelector(q), stream=find(".activity-stream"), status=find('[role="status"]');
  dialog.onclose=()=>{dialog.remove();if(!document.querySelector("dialog[open],#emailComposerBack:not([hidden])"))opener.focus()};
  find(".settings-btn").onclick=()=>dialog.close();
  find("[data-browse-templates]").onclick=()=>window.EmailComposer.browseTemplates();
  dialog.showModal();
  let data,kind="all",entries=[],request=0,page=0;
  const pageSize=50;
  const types={all:"All",call:"Calls",meeting:"Meetings",email:"Emails"};
  const pager=document.createElement("div");
  pager.className="history-range";
  pager.innerHTML='<button class="mini">‹ Previous</button><span></span><button class="mini">Next ›</button>';
  pager.hidden=true;dialog.append(pager);
  pager.firstChild.onclick=()=>{page--;paint()};
  pager.lastChild.onclick=()=>{page++;paint()};
  async function loadRange(){
    const token=++request, since=new Date();
    since.setHours(0,0,0,0);
    since.setDate(since.getDate()-Number(find("select").value)+1);
    entries=[];page=0;data=null;stream.replaceChildren();find(".seg").replaceChildren();
    pager.hidden=true;status.textContent="Loading history…";
    try{
      const r=await fetch("/api/log?field_history=1&batch_emails=1&since="+encodeURIComponent(since.toISOString()),{cache:"no-store"});
      if(!r.ok)throw Error();
      const result=await r.json();
      if(!dialog.open || request!==token)return;
      if(!Array.isArray(result.events))throw Error();
      data=result;entries=data.events.sort((a,b)=>Date.parse(b.at)-Date.parse(a.at));paint();
    }catch{if(token===request)status.textContent="History unavailable. Change dates or reopen to retry."}
  }
  function historyTag(r){
    if(r.kind!=="email")return r.status==="needs-review"?"Needs attention":r.status==="pending"?"ACT! sync pending":"";
    const sent=Number(r.sent)||0,total=Number(r.recipients)||0;
    const state=({editing:"In review",reviewed:"In review",review:"In review",drafts_ready:"Outlook drafts",
      invalid:"Needs review",needs_review:"Needs review",held:"On hold",paused:"Paused",canceled:r.discarded?"Discarded":"Canceled",
      scheduled:"Scheduled",schedule_held:"On hold",sending:"Sending",completed:sent?"":"None sent",
      partial_failure:"Partial failure",action_required:"Needs attention"})[r.status]??String(r.status||"").replace(/_/g," ");
    const delivery=sent>0&&sent<total?"Partially sent":total>0&&sent>=total?"Fully sent":"";
    const follow=r.followUp?.status;
    return [delivery,state,follow?"Follow-up "+(follow==="review"?"in review":String(follow).replace(/_/g," ")):""].filter(Boolean).join(" · ");
  }
  function paint(){
    find("[data-browse-templates]").hidden=kind!=="email";
    if(!data)return;
    const today=new Date();today.setHours(0,0,0,0);
    const since=new Date(today),yesterday=new Date(today);
    since.setDate(today.getDate()-Number(find("select").value)+1);
    yesterday.setDate(today.getDate()-1);
    const q=find('[type="search"]').value.trim().toLowerCase();
    const rows=entries.filter(r=>new Date(r.at)>=since && types[r.kind] &&
      (!r.discarded||Number(r.sent)||find('[type="checkbox"]').checked) &&
      [r.name,r.note,r.label,r.status,historyTag(r),r.sourceListName,types[r.kind]].join(" ").toLowerCase().includes(q));
    find(".seg").innerHTML=Object.entries(types).map(([k,label])=>
      `<button data-kind="${k}" aria-pressed="${k===kind}">${label} ${k==="all"?rows.length:rows.filter(r=>r.kind===k).length}</button>`).join("");
    let last="";
    const filtered=rows.filter(r=>kind==="all"||r.kind===kind);
    page=Math.max(0,Math.min(page,Math.ceil(filtered.length/pageSize)-1));
    const start=page*pageSize,end=Math.min(start+pageSize,filtered.length);
    pager.hidden=filtered.length<=pageSize;
    pager.firstChild.disabled=!page;pager.lastChild.disabled=end===filtered.length;
    pager.querySelector("span").textContent=(start+1)+"–"+end+" of "+filtered.length;
    stream.innerHTML=filtered.slice(start,end).map(r=>{
      const d=new Date(r.at),day=(d>=today?"Today \u00b7 ":d>=yesterday?"Yesterday \u00b7 ":"")+d.toLocaleDateString(undefined,{month:"short",day:"numeric",year:"numeric"});
      const heading=last===day?"":`<h3>${esc(day)}</h3>`;last=day;
      const email=r.kind==="email",sent=Number(r.sent)||0,total=Number(r.recipients)||0;
      const tag=historyTag(r);
      const type=email?"Email batch":r.kind==="meeting"?"Meeting":"Call";
      const info=email?[r.sourceListName!==r.name?r.sourceListName:"",sent+"/"+total+" sent"].filter(Boolean).join(" · "):[r.label,r.note].filter(Boolean).join(" · ");
      const icon=r.kind==="meeting"?'<path d="M3 5h18v16H3zM7 3v4M17 3v4M3 10h18"/>':`<use href="#icon-action-${email?"email":"call"}"/>`;
      const line=`<svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg><span><b>${esc(r.name||type)}</b>${r.name?" · "+type:""}<small>${esc(info)}</small>${tag?`<em class="${["paused","needs-review","schedule_held","partial_failure"].includes(r.status)?"attention":""}">${esc(tag)}</em>`:""}</span><time>${esc(d.toLocaleTimeString([],{hour:"numeric",minute:"2-digit"}))}</time>`;
      return heading+(r.batchId?`<button data-email="open-batch" data-id="${esc(r.batchId)}">${line}</button>`:`<details><summary>${line}</summary></details>`);
    }).join("");
    stream.scrollTop=0;
    status.textContent=[data.emailUnavailable?"Email history unavailable.":"",data.activityUnavailable?"Call and meeting history unavailable.":"",stream.childElementCount?"":"No matching activity in this period."].filter(Boolean).join(" ");
  }
  find(".seg").onclick=e=>{if(e.target.dataset.kind){kind=e.target.dataset.kind;page=0;paint();find('[data-kind="'+kind+'"]').focus()}};
  find('[type="search"]').oninput=find('[type="checkbox"]').onchange=()=>{page=0;paint()};
  find("select").onchange=loadRange;
  await loadRange();
};
