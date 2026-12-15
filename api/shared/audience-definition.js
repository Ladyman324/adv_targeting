"use strict";

const crypto = require("crypto");
const MAX_DEFINITION_BYTES = 8 * 1024;
const STATES = new Set((
  "AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS "
  + "MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA "
  + "WV WI WY DC PR VI").split(" "));
const TERRITORIES = {
  West: ["AK", "CA", "HI", "ID", "MT", "NV", "OR", "WA", "WY"],
  Southwest: ["AR", "AZ", "CO", "KS", "LA", "NM", "OK", "TX", "UT"],
  Midwest: ["IA", "IL", "IN", "KY", "MI", "MN", "MO", "ND", "NE", "OH", "SD", "WI"],
  Southeast: ["AL", "GA", "MS", "NC", "SC", "TN"],
  "Mid-Atlantic": ["DC", "DE", "MD", "NJ", "PA", "VA", "WV"],
  Northeast: ["CT", "MA", "ME", "NH", "NY", "RI", "VT"],
  "Florida/PR": ["FL", "PR", "VI"],
};
const ARRAY_FILTERS = new Set(["selectedFirms", "aum", "excluded", "roles"]);
const ASSET_PRODUCTS = ["acv", "lcv", "midcap", "mf"];
const BOOLEAN_FILTERS = new Set([
  "selectsOnly", "ownerOnly", "rankedOnly", "continentalOnly",
  "contactableOnly", "assetsOnly",
]);
const STRING_FILTERS = new Set(["reg", "lastEmailed", "lastCalled", "joinedFirm",
  "emailScope", "callScope"]);
// Whose activity each activity filter reads. Absent means "me", which is what
// every audience saved before the team view existed was built on.
const STRING_DEFAULTS = { reg: "all", emailScope: "me", callScope: "me" };
const FILTER_KEYS = new Set([...ARRAY_FILTERS, ...BOOLEAN_FILTERS, ...STRING_FILTERS,
  "assetProducts", "quickAct", "quickDirect", "quickEmail", "quickPhone", "outreach", "interactions"]);
const ENUMS = {
  aum: new Set(["lt100m", "100m1b", "1b10b", "10b100b", "gt100b"]),
  roles: new Set(["key", "dd", "scheduler"]),
  reg: new Set(["all", "dual", "ria"]),
  lastEmailed: new Set(["", "d30", "d90", "d180", "older", "none"]),
  lastCalled: new Set(["", "d30", "d90", "d180", "older", "none"]),
  joinedFirm: new Set(["", "d90", "d180", "d360"]),
  emailScope: new Set(["me", "team"]),
  callScope: new Set(["me", "team"]),
};

function bad(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}
function object(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)
      || Object.getPrototypeOf(value) !== Object.prototype)
    throw bad(`${label} must be an object.`);
  return value;
}
function text(value, max, label) {
  const result = String(value === undefined || value === null ? "" : value).trim();
  if (result.length > max) throw bad(`${label} is too long.`);
  return result;
}
function array(value, label, maxItems = 200, maxWidth = 80) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxItems)
    throw bad(`${label} must be a bounded array.`);
  return [...new Set(value.map((item) => text(item, maxWidth, label)).filter(Boolean))];
}
function enumArray(value, key) {
  const result = array(value, `filters.${key}`);
  if (result.some((item) => !ENUMS[key].has(item)))
    throw bad(`filters.${key} contains an unsupported value.`);
  return result;
}
function assetProducts(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > ASSET_PRODUCTS.length)
    throw bad("filters.assetProducts must be a bounded array.");
  // Never drop malformed entries: doing so could silently broaden a saved audience.
  if (value.some((item) => typeof item !== "string" || !ASSET_PRODUCTS.includes(item)))
    throw bad("filters.assetProducts contains an unsupported value.");
  return ASSET_PRODUCTS.filter((product) => value.includes(product));
}
function normalizeScope(value) {
  const scope = object(value, "scope");
  for (const key of Object.keys(scope))
    if (!["kind", "value", "states", "label"].includes(key))
      throw bad(`scope.${key} is not supported.`);
  const kind = text(scope.kind, 16, "scope.kind").toLowerCase();
  const states = array(scope.states, "scope.states", 53, 2)
    .map((state) => state.toUpperCase()).sort();
  const rawValue = text(scope.value, 80, "scope.value");
  if (!["state", "territory"].includes(kind))
    throw bad("scope.kind must be state or territory.");
  if (!states.length || states.some((state) => !STATES.has(state)))
    throw bad("scope.states contains an unsupported state.");
  if (!rawValue || rawValue.toUpperCase() === "US")
    throw bad("A national audience is not supported.");
  if (kind === "state") {
    const state = rawValue.toUpperCase();
    if (states.length !== 1 || states[0] !== state)
      throw bad("A state scope must name its one state.");
    return { kind, value: state, states, label: text(scope.label || state, 100, "scope.label") };
  }
  const name = rawValue.startsWith("T:") ? rawValue.slice(2) : "";
  const expected = TERRITORIES[name];
  if (!expected || JSON.stringify(states) !== JSON.stringify([...expected].sort()))
    throw bad("A territory scope must use a canonical T:<name> value and exact states.");
  return { kind, value: `T:${name}`, states,
    label: text(scope.label || name, 100, "scope.label") };
}
function normalizeFilters(value) {
  const input = value === undefined ? {} : object(value, "filters");
  for (const key of Object.keys(input))
    if (!FILTER_KEYS.has(key)) throw bad(`filters.${key} is not supported.`);
  const filters = {};
  for (const key of ARRAY_FILTERS)
    filters[key] = ENUMS[key] ? enumArray(input[key], key)
      : array(input[key], `filters.${key}`);
  for (const key of BOOLEAN_FILTERS) filters[key] = input[key] === true;
  for (const key of ["quickAct","quickDirect","quickEmail","quickPhone"]) {
    if (key in input && typeof input[key] !== "boolean") throw bad("Invalid quick filter.");
    if (input[key]) filters[key] = true;
  }
  if ("interactions" in input) {
    const rules=object(input.interactions,"interactions");
    if (!Object.keys(rules).length) throw bad("Missing interaction rules.");
    filters.interactions={};
    for (const [key,value] of Object.entries(rules)) {
      const rule=object(value,"interaction");
      if (!["meeting","reply"].includes(key) || Object.keys(rule).length!==2 ||
          !["within","none"].includes(rule.mode) || ![30,60,90,180,365].includes(rule.days))
        throw bad("Invalid interaction filter.");
      filters.interactions[key]={mode:rule.mode,days:rule.days};
    }
  }
  if ("outreach" in input) {
    const rule = object(input.outreach, "outreach");
    const {kind, scope, days} = rule;
    if (Object.keys(rule).length !== 3 || !["call","email","both","touch","meeting","reply"].includes(kind)
        || !["me","team"].includes(scope) || ![30,60,90,180,365].includes(days)
        || (scope === "team" && ["touch","meeting","reply"].includes(kind)))
      throw bad("Invalid outreach filter.");
    filters.outreach = {kind, scope, days};
  }
  filters.assetProducts = assetProducts(input.assetProducts);
  // An empty product selection retains legacy assetsOnly semantics (Any EIC).
  // Specific products imply an asset restriction; clients match them with OR.
  if (filters.assetProducts.length) filters.assetsOnly = true;
  for (const key of STRING_FILTERS) {
    const fallback = STRING_DEFAULTS[key] || "";
    filters[key] = text(input[key] === undefined ? fallback : input[key], 16, `filters.${key}`);
    if (!ENUMS[key].has(filters[key])) throw bad(`filters.${key} is invalid.`);
  }
  return filters;
}
function normalizeDefinition(value) {
  const input = object(value, "definition");
  for (const key of Object.keys(input))
    if (!["version", "scope", "filters"].includes(key))
      throw bad(`definition.${key} is not supported.`);
  if (![1, 2, 3, 4, 5].includes(Number(input.version)))
    throw bad("definition.version must be 1, 2, 3, 4 or 5.");
  const filters = normalizeFilters(input.filters);
  const extended = !!(filters.quickAct || filters.quickDirect || filters.outreach);
  // Older clients must reject channel-specific lists instead of widening the audience.
  const channels = !!(filters.quickEmail || filters.quickPhone);
  if (channels !== (Number(input.version) === 5)) throw bad("Contact channels require definition.version 5.");
  if (!channels && !!filters.interactions !== (Number(input.version) === 4)) throw bad("Interaction filters require version 4.");
  if (!channels && !filters.interactions && extended !== (Number(input.version) === 3)) throw bad("Extended filters require version 3.");
  const definition = {
    // Legacy clients reject v2 instead of ignoring products and broadening to Any EIC.
    // Empty products have the original v1 semantics, even on a v2 input.
    version: channels ? 5 : filters.interactions ? 4 : extended ? 3 : filters.assetProducts.length ? 2 : 1,
    scope: normalizeScope(input.scope),
    filters,
  };
  const json = JSON.stringify(definition);
  if (Buffer.byteLength(json, "utf8") > MAX_DEFINITION_BYTES)
    throw bad(`definition must be at most ${MAX_DEFINITION_BYTES} bytes.`);
  return { definition, json };
}
function safeId(value) {
  const id = String(value || "").toLowerCase();
  if (!/^a-[a-z0-9-]{8,38}$/.test(id)) throw bad("Audience id is invalid.");
  return id;
}
function newId() { return `a-${crypto.randomUUID()}`; }

module.exports = { MAX_DEFINITION_BYTES, normalizeDefinition, safeId, newId };
