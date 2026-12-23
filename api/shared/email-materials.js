"use strict";
const crypto = require("crypto"), fs = require("fs"), path = require("path");
const CHANNELS = Object.freeze(["generic", "ubs", "mswm", "ml", "rj"]), CHANNEL_SET = new Set(CHANNELS);
const AUDIENCES = Object.freeze(["advisor_only", "client"]), AUDIENCE_SET = new Set(AUDIENCES);
const STRATEGIES = Object.freeze(["general", "acv", "lcv", "combined"]), STRATEGY_SET = new Set(STRATEGIES);
const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const SECOND_LEVEL_PUBLIC_SUFFIXES = Object.freeze({
  uk: ["co", "org", "ac", "gov", "net", "ltd", "plc", "me", "sch"],
  au: ["com", "net", "org", "edu", "gov", "asn", "id"],
  nz: ["co", "net", "org", "ac", "gov", "geek", "maori", "iwi", "school"],
  jp: ["co", "ne", "or", "ac", "go", "ad", "ed", "gr", "lg"],
  br: ["com", "net", "org", "edu", "gov"],
  za: ["co", "org", "net", "ac", "gov", "school"],
  mx: ["com", "org", "net", "edu", "gob"],
});
const PUBLIC_SUFFIXES = new Set(Object.entries(SECOND_LEVEL_PUBLIC_SUFFIXES)
  .flatMap(([country, labels]) => labels.map((label) => `${label}.${country}`)));
function error(message, code = "material_policy_invalid") { const e = new Error(message); e.statusCode = 400; e.code = code; return e; }
function channel(v) { const x = String(v || "generic").trim().toLowerCase(); if (!CHANNEL_SET.has(x)) throw error(`Unknown material channel "${x}".`); return x; }
function audience(v) {
  const raw = String(v || "advisor_only").trim().toLowerCase().replace(/[ -]+/g, "_");
  const x = raw === "advisor" ? "advisor_only" : raw;
  if (!AUDIENCE_SET.has(x)) throw error(`Unknown material audience "${raw}".`);
  return x;
}
function strategy(v) {
  const raw = String(v || "general").trim().toLowerCase().replace(/[ -]+/g, "_");
  const x = ["all_cap", "allcap", "mf", "mutual_fund"].includes(raw) ? "acv"
    : ["large_cap", "largecap"].includes(raw) ? "lcv" : raw;
  if (!STRATEGY_SET.has(x)) throw error(`Unknown material strategy "${raw}".`);
  return x;
}
function domain(v) { const x = String(v || "").trim().toLowerCase().replace(/^@/, "").replace(/\.$/, ""); if (!DOMAIN_RE.test(x) || PUBLIC_SUFFIXES.has(x)) throw error(`Invalid material-routing domain "${v}".`); return x; }
function emailDomain(v) { const x = String(v || "").trim().toLowerCase(), at = x.lastIndexOf("@"); return at > 0 ? x.slice(at + 1) : ""; }
function canonical(v) { if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`; if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`; return JSON.stringify(v); }
function hash(v) { return crypto.createHash("sha256").update(canonical(v)).digest("hex"); }
function safeLabel(value, fallback) {
  const out = String(value || fallback || "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 80);
  return out || fallback || "";
}
function validateRoutes(input) {
  const rows = Array.isArray(input) ? input : (Array.isArray(input && input.rules) ? input.rules : []), seen = new Map(), rules = [];
  const seedVersion = safeLabel(input && input.seedVersion, "");
  for (const raw of rows) {
    if (!raw) continue;
    const d = domain(raw.domain), c = channel(raw.channel || raw.audienceCode);
    const rawStatus = String(raw.status || (raw.disabled ? "disabled" : "active")).toLowerCase();
    const status = ["active", "disabled", "pending"].includes(rawStatus) ? rawStatus : "active";
    const disabled = raw.disabled === true || status !== "active";
    if (c === "generic") throw error("Generic materials are a fallback, not a domain-routing rule.");
    if (seen.has(d) && seen.get(d) !== c) throw error(`${d} cannot route to both ${seen.get(d)} and ${c}.`, "material_domain_conflict");
    if (!seen.has(d)) {
      seen.set(d, c);
      const evidenceCount = Math.max(0, Math.min(1000000000, Math.trunc(Number(raw.evidenceCount) || 0)));
      const source = safeLabel(raw.source, raw.sourceSlugs ? "Roster seed" : "Administrator");
      rules.push({ domain: d, channel: c, status, source, evidenceCount,
        ...(disabled ? { disabled: true } : {}), ...(seedVersion ? { seedVersion } : {}) });
    }
  }
  rules.sort((a, b) => a.domain.localeCompare(b.domain));
  const limits = {};
  for (const [key,value] of Object.entries(input?.strategyLimits || {})) {
    if (!CHANNEL_SET.has(key) || key==="ml" || !["acv","lcv","both"].includes(value))
      throw error("Invalid platform strategy limit.");
    if(value!=="both") limits[key]=value;
  }
  const core = { schemaVersion: 1, rules, ...(Object.keys(limits).length?{strategyLimits:limits}:{}), ...(seedVersion ? { seedVersion } : {}) };
  return { ...core, hash: hash(core) };
}function loadSeed() { try { const p = path.resolve(__dirname, "material-domain-seed.json"), j = JSON.parse(fs.readFileSync(p, "utf8")); return validateRoutes({ seedVersion: j.seedVersion, rules: (j.rules || []).filter((r) => String(r.status || "").toLowerCase() === "active") }); } catch { return validateRoutes([]); } }
function resolveChannel(email, policy) { const host = emailDomain(email); if (!host) throw error("A canonical recipient email is required for material routing.", "material_recipient_invalid"); if (/(^|\.)(ml|merrill|bofa)\.com$/.test(host)) return "ml"; const hits = validateRoutes(policy).rules.filter((r) => r.status === "active" && !r.disabled && (host === r.domain || host.endsWith(`.${r.domain}`))).sort((a, b) => b.domain.length - a.domain.length); return hits.length ? hits[0].channel : "generic"; }
function cleanId(v) { return String(v || "").trim().toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 80); }
function normalizeMetadata(input = {}) {
  const periodKind = String(input.periodKind || "").trim().toLowerCase();
  if (periodKind && !["quarter", "month", "year", "evergreen", "as_of"].includes(periodKind))
    throw error(`Unknown material period kind "${periodKind}".`);
  return { familyId: cleanId(input.familyId), familyName: safeLabel(input.familyName, ""),
    category: String(input.category || "").trim().slice(0, 80),
    channel: channel(input.channel || "generic"), audience: audience(input.audience || "advisor_only"),
    strategy: strategy(input.strategy || "general"),
    periodKey: String(input.periodKey || "").trim().slice(0, 20), periodKind,
    asOfDate: String(input.asOfDate || "").trim().slice(0, 20),
    freshness: (() => { const value = String(input.freshness || "current").trim().toLowerCase();
      return ["current", "stale", "superseded", "expired", "withdrawn", "future"].includes(value) ? value : "current"; })(),
    genericFallbackChannels: [...new Set((input.genericFallbackChannels || input.fallbackChannels || [])
      .map(channel).filter((x) => x !== "generic"))].sort() };
}
function materialSlotKey(input = {}) {
  const m = normalizeMetadata(input);
  const periodIdentity = m.periodKey ? `${m.periodKind}|${m.periodKey}` : `${m.periodKind}|${m.asOfDate}`;
  return [m.familyId, m.channel, m.strategy, periodIdentity].join("|");
}
function replacementMetadata(input = {}, existing = {}) {
  const own = (key) => Object.prototype.hasOwnProperty.call(input, key);
  return normalizeMetadata({
    familyId: own("familyId") ? input.familyId : existing.familyId,
    familyName: own("familyName") ? input.familyName : existing.familyName,
    category: own("category") ? input.category : existing.category,
    channel: own("channel") ? input.channel : existing.channel,
    audience: own("audience") ? input.audience : existing.audience,
    strategy: own("strategy") ? input.strategy : existing.strategy,
    periodKey: own("periodKey") ? input.periodKey : existing.periodKey,
    periodKind: own("periodKind") ? input.periodKind : existing.periodKind,
    asOfDate: own("asOfDate") ? input.asOfDate : existing.asOfDate,
    freshness: own("freshness") ? input.freshness : existing.freshness,
    genericFallbackChannels: own("genericFallbackChannels")
      ? input.genericFallbackChannels : existing.genericFallbackChannels,
  });
}function latestCompletedQuarter(at = Date.now()) {
  const date = new Date(at), currentQuarter = Math.floor(date.getUTCMonth() / 3) + 1;
  return currentQuarter === 1 ? `${date.getUTCFullYear() - 1}-Q4`
    : `${date.getUTCFullYear()}-Q${currentQuarter - 1}`;
}
function freshnessOf(d, at = Date.now()) {
  if (!d || d.approved === false) return "withdrawn";
  const explicit = String(d.freshness || "current").toLowerCase();
  if (["superseded", "expired", "withdrawn", "future"].includes(explicit)) return explicit;
  const start = Date.parse(d.effectiveFrom || ""), end = Date.parse(d.effectiveUntil || "");
  if (Number.isFinite(start) && start > at) return "future";
  if (Number.isFinite(end) && end < at) return "expired";
  if (d.periodKind === "quarter" && /^\d{4}-Q[1-4]$/.test(String(d.periodKey || ""))) {
    const latest = latestCompletedQuarter(at);
    if (d.periodKey < latest) return "stale";
    if (d.periodKey > latest) return "future";
  }
  if (explicit === "stale") return "stale";
  return "current";
}
function currentDocument(d, at = Date.now()) { return freshnessOf(d, at) === "current"; }
// Recency is advisory; an older, still-approved PDF remains sendable until an
// administrator withdraws or expires it. Routing picks the newest sendable
// edition for each client group, so a missing Q3 variant can retain Q2.
function sendableDocument(d, at = Date.now()) {
  return ["current", "stale"].includes(freshnessOf(d, at));
}
// A queued send may keep a content-addressed PDF after a normal replacement.
// Only versions explicitly retained by the catalog are valid after replacement.
function approvedSnapshot(frozen,current) {
  if(!current || current.id!==frozen.id || !sendableDocument(current))return false;
  if(current.version===frozen.version && current.sha256===frozen.sha256)return true;
  return frozen.approved===true && /^[a-f0-9]{64}$/.test(frozen.sha256||"")
    && frozen.blobName===`${frozen.id}/${frozen.sha256.slice(0,16)}.pdf`
    && (current.retainedVersions||[]).some(v=>v.version===frozen.version && v.sha256===frozen.sha256
      && (!v.until || Date.parse(v.until)>=Date.now()));
}
// Revalidate the frozen selection in isolation. Adding a newer edition to
// the catalog cannot displace an authorized file or change the recipient.
function validateSnapshot(message,latest,policy){
  const selected=message.attachments||[];
  const docs=selected.map(d=>latest.find(current=>current.id===d.id));
  if(selected.some((d,i)=>!approvedSnapshot(d,docs[i])))throw error(
    "An attachment is no longer the currently approved version. Review this recipient in History.","attachment_unavailable");
  const frozen=selected.map((d,i)=>({...d,genericFallbackChannels:docs[i].genericFallbackChannels||[]}));
  checkMerrill(message,docs,policy);
  checkMerrill(message,frozen,policy);
  const families=[...new Set(frozen.map(d=>d.familyId).filter(Boolean))];
  if(!families.length)return;
  const allowed=families.flatMap(family=>resolveFamilies(frozen,[family],message.recipientEmail,policy,
    {strategies:frozen.filter(d=>d.familyId===family).map(d=>d.strategy)}).documents);
  if(frozen.some(d=>d.familyId&&!allowed.some(a=>a.id===d.id)))throw error(
    "Platform approval changed. Review this recipient in History.","attachment_unavailable");
}
function bestDocument(documents) {
  return [...documents].sort((a, b) =>
    String(b.periodKey || b.asOfDate || "").localeCompare(String(a.periodKey || a.asOfDate || ""))
    || (audience(b.audience) === "client" ? 1 : 0) - (audience(a.audience) === "client" ? 1 : 0)
    || Number(b.version || 0) - Number(a.version || 0))[0];
}
function quarterly(familyId, docs=[]) {
  return /^(?:eic-)?(?:quarterly-)?commentary$/i.test(familyId) ||
    docs.some(d=>d.familyId===familyId && /quarterly commentary/i.test([d.category,d.familyName].join(" ")));
}
// Group existing PDFs for outreach without rewriting approved documents or
// broadening a template explicitly pinned to a single strategy.
const seriesNames = new Map([["eic-fact-sheet","EIC Fact Sheets"],["eic-presentation","EIC Presentations"]]);
function paired(id) { return seriesNames.has(id); }
function seriesDocument(d) {
  // Merrill has an ACV edition. The other platform books cover both strategies.
  if (d.familyId==="eic-update-positioning" && (d.strategy||"general")==="general")
    return {...d,strategy:d.channel==="ml"?"acv":"combined"};
  const match = /^eic-(acv|lcv)-(fact-sheet|presentation)$/.exec(d.familyId);
  if (!match) return d;
  const familyId = "eic-" + match[2];
  return {...d, familyId, familyName:seriesNames.get(familyId), strategy:match[1]};
}
function merrillAllowed(doc) {
  const d=seriesDocument(doc);
  if(d.channel!=="ml" || /\b(lcv|large[- ]?cap|eicix|mutual fund|combined)\b/i.test([doc.familyId,d.name,d.fileName,d.familyName].join(" ")))return false;
  if(d.familyId==="eic-the-case-for-value-vs-growth" && (d.strategy||"general")==="general")return true;
  return d.strategy==="acv" && !["lcv","combined"].includes(doc.strategy);

}
function merrillError() {
  return error("No eligible Merrill edition. Use approved ACV materials or Case for Value.", "material_variant_unavailable");
}
// Applied only to newly composed messages. Keep the original policy snapshot for
// scheduled deliveries and never use an admin preference to widen an approval.
function platformLimit(email,firm,policy) {
  if (/(^|\.)(edwardjones\.(com|ca)|edj\.com)$/.test(emailDomain(email)) ||
      /\bedward\s+(?:d\.?\s+)?jones\b/i.test(firm||"")) return {only:"acv",label:"Edward Jones"};
  const key=resolveChannel(email,policy);
  const only=key==="ml"?"acv":policy?.strategyLimits?.[key];
  return only && only!=="both" ? {only,label:key==="ml"?"Merrill":key.toUpperCase()} : null;
}
function checkStrategy(limit,documents) {
  if(!limit)return;
  for(const doc of documents){
    const d=seriesDocument(doc);
    const name=[d.familyId,d.name,d.fileName].join(" ");
    const other=limit.only==="acv"?/\b(lcv|large[- ]?cap)\b/i:/\b(acv|all[- ]?cap)\b/i;
    if ((d.strategy && !["general",limit.only].includes(d.strategy)) || other.test(name))
      throw error(limit.label+" allows "+limit.only.toUpperCase()+" only. Remove the incompatible material or recipient.","material_variant_unavailable");
  }
}
function checkMerrill(message, documents, policy) {
  if(!documents.length)return;
  if(message.routing){
    checkStrategy(message.routing.limit,documents);
    for(const email of message.teammateCc||[])checkStrategy(platformLimit(email,"",policy),documents);
  }
  const addresses=[message.recipientEmail,...(message.teammateCc||[])].filter(Boolean);
  if((addresses.some(email=>resolveChannel(email,policy)==="ml") || /\bMerrill\b/i.test(message.companyName||""))
      && documents.some(d=>!merrillAllowed(d)))throw merrillError();
  for(const email of message.teammateCc||[]){
    const target=resolveChannel(email,policy);
    for(const d of documents){
      const fallback=d.channel==="generic" && d.genericFallbackChannels?.includes(target)
        && d.familyId!=="eic-the-case-for-value-vs-growth" && !(target==="ubs" && quarterly(d.familyId,[d]));
      if(!sendableDocument(d) || (target!==d.channel && !fallback))
        throw error("A copied advisor is not eligible for an attachment. Remove the copy or change the materials.", "material_variant_unavailable");
    }
  }
}
function strategySelection(matches, target, held, familyId) {
  const available = new Set(matches.map((d) => strategy(d.strategy)));
  const hasSpecific = [...available].some((value) => value !== "general");
  const split=target==="ubs" && quarterly(familyId,matches);
  if (!hasSpecific && !split && !paired(familyId)) return [bestDocument(matches)];
  const pick = (value) => {
    const doc = bestDocument(matches.filter((d) => strategy(d.strategy) === value));
    if (!doc) throw error(`No current approved ${target.toUpperCase()} ${value.toUpperCase()} material is available for ${familyId}.`, "material_variant_unavailable");
    return doc;
  };
  if (split || paired(familyId)) {
    const chosen=["acv","lcv"].filter(s=>!held.size||held.has(s)).map(pick);
    if(new Set(chosen.map(d=>d.periodKey||d.asOfDate||"")).size>1)
      throw error("ACV and LCV materials cover different periods. Wait for matching editions or choose one.", "material_variant_unavailable");
    return chosen;
  }
  if (target === "ubs") return [pick("combined")];
  if (target === "rj") {
    const desired = [];
    if (held.has("acv")) desired.push("acv");
    if (held.has("lcv")) desired.push("lcv");
    if (!desired.length) desired.push("lcv");
    return desired.map(pick);
  }
  if (available.has("general")) return [pick("general")];
  if (available.has("combined")) return [pick("combined")];
  throw error(`No general current approved ${target.toUpperCase()} material is available for ${familyId}.`, "material_variant_unavailable");
}
function selectForChannel(candidates, target, held, familyId) {
  let matches = candidates.filter((d) => d.channel === target);
  if (familyId==="eic-update-positioning") {
    const editions=matches.map(seriesDocument).filter(d=>target==="ml" ? merrillAllowed(d) : d.strategy==="combined");
    if(!editions.length && target==="ml")throw merrillError();
    if(!editions.length)throw error("No approved Update & Positioning edition for this platform.", "material_variant_unavailable");
    return [bestDocument(editions)];
  }
  if (target === "ml") {
    const eligible=matches.filter(merrillAllowed);
    if(!eligible.length)throw merrillError();
    return [seriesDocument(bestDocument(eligible))];
  }
  let selectedTarget = target;
  if (!matches.length && familyId!=="eic-the-case-for-value-vs-growth" && target !== "generic" && !(target==="ubs" && quarterly(familyId,candidates))) {
    matches = candidates.filter((d) => d.channel === "generic" && (d.genericFallbackChannels || []).includes(target));
    selectedTarget = "generic";
  }
  if (!matches.length) throw error(`No current approved ${target.toUpperCase()} material is available for ${familyId}.`, "material_variant_unavailable");
  return strategySelection(matches, selectedTarget, held, familyId);
}

function resolveFamilies(documents, familyIds, recipientEmail, policy, options = {}) {
  const wanted = [...new Set((familyIds || []).map(cleanId).filter(Boolean))];
  const target = resolveChannel(recipientEmail, policy), chosen = [];
  const held = new Set((options.strategies || []).map(strategy).filter((value) => value === "acv" || value === "lcv"));
  for (const familyId of wanted) {
    const pool = paired(familyId) ? documents.map(seriesDocument) : documents;
    const candidates = pool.filter((d) => d.familyId === familyId && sendableDocument(d));
    chosen.push(...selectForChannel(candidates, target, held, familyId));
  }
  return { channel: target, documents: [...new Map(chosen.map((doc) => [doc.id, doc])).values()] };
}

function materialAvailability(documents, at = Date.now()) {
  const families = new Map();
  for (const doc of documents.flatMap(d=>{const series=seriesDocument(d);return series.familyId===d.familyId?[d]:[d,series];})) {
    if (!doc.familyId) continue;
    if (!families.has(doc.familyId)) families.set(doc.familyId, []);
    if (sendableDocument(doc, at)) families.get(doc.familyId).push(doc);
  }
  return Object.fromEntries([...families].map(([familyId, candidates]) => {
    const latest = new Map();
    for (const doc of candidates) {
      const kind = doc.periodKind || "";
      const edition = doc.periodKey || doc.asOfDate || "";
      if (edition > (latest.get(kind) || "")) latest.set(kind, edition);
    }
    const channels = Object.fromEntries(CHANNELS.map((target) => {
      const docs = new Map(), unavailable = [];
      // The default Raymond James route is LCV. Account evidence can also
      // select ACV, so show both before an actual recipient's route is known.
      const strategies = (paired(familyId) && target!=="ml") || target === "rj" || (target==="ubs" && quarterly(familyId,candidates)) ? ["lcv", "acv"] : [""];
      for (const held of strategies) {
        try {
          for (const doc of selectForChannel(candidates, target, new Set(held ? [held] : []), familyId))
            docs.set(doc.id, doc);
        } catch (error) {
          if (error.code !== "material_variant_unavailable") throw error;
          unavailable.push(held);
        }
      }
      const routed = [...docs.values()].map((doc) => {
        const edition = doc.periodKey || doc.asOfDate || "";
        return {
          id: doc.id, name: doc.name, channel: doc.channel, strategy: doc.strategy,
          periodKey: doc.periodKey, asOfDate: doc.asOfDate,
          older: freshnessOf(doc, at) === "stale" || Boolean(edition && edition < (latest.get(doc.periodKind || "") || "")),
        };
      });
      const status = unavailable.length ? (routed.length ? "partial" : "unavailable")
        : routed.some((doc) => doc.older) ? "older" : "current";
      return [target, { status, documents: routed, unavailable }];
    }));
    return [familyId, channels];
  }));
}

/* Template requirements used to point at one PDF id. Once documents gained a
 * family and client-group channel, that made a template accidentally require
 * (for example) the UBS PDF instead of "Case for Value". Translate those old
 * requirements at the boundary: a family document becomes a family
 * requirement, while a genuinely standalone document remains exact. New
 * templates store requiredMaterialFamilyIds explicitly; the translation keeps
 * every existing template working until an administrator next saves it. */
function templateRequirements(template = {}, documents = []) {
  const explicitFamilies = (Array.isArray(template.requiredMaterialFamilyIds)
    ? template.requiredMaterialFamilyIds : []).map(cleanId).filter(Boolean);
  const requiredDocumentIds = Array.isArray(template.requiredDocumentIds)
    && template.requiredDocumentIds.length
    ? template.requiredDocumentIds : (template.defaultAttachmentIds || []);
  const legacyIds = [...new Set(requiredDocumentIds
    .map((value) => String(value || "").trim()).filter(Boolean))];
  const byId = new Map((documents || []).map((doc) => [String(doc.id || ""), doc]));
  const familyIds = [...explicitFamilies], documentIds = [], missingDocumentIds = [];
  for (const id of legacyIds) {
    const doc = byId.get(id);
    if (!doc) { missingDocumentIds.push(id); continue; }
    const familyId = cleanId(doc.familyId);
    if (familyId) familyIds.push(familyId);
    else documentIds.push(id);
  }
  return {
    familyIds: [...new Set(familyIds)],
    documentIds: [...new Set(documentIds)],
    missingDocumentIds,
  };
}

function templatesRequiringDocument(templates = [], documentId) {
  const id = String(documentId || "").trim();
  if (!id) return [];
  return (templates || []).filter((template) => {
    const exact = Array.isArray(template.requiredDocumentIds) && template.requiredDocumentIds.length
      ? template.requiredDocumentIds : (template.defaultAttachmentIds || []);
    return exact.map((value) => String(value || "").trim()).includes(id);
  });
}

module.exports = { platformLimit, checkStrategy, paired, seriesDocument, checkMerrill, CHANNELS, AUDIENCES, STRATEGIES, channel, audience, strategy, materialAvailability,
  domain, emailDomain, hash, validateRoutes, loadSeed, resolveChannel,
  normalizeMetadata, materialSlotKey, replacementMetadata, latestCompletedQuarter,
  validateSnapshot, approvedSnapshot, freshnessOf, currentDocument, sendableDocument, quarterly, resolveFamilies, templateRequirements,
  templatesRequiringDocument };
