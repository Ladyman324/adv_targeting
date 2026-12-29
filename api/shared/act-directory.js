"use strict";
const fs = require("node:fs");
const path = require("node:path");

const isContactKey = key => /^act-[a-f0-9]{26}$/.test(String(key || ""));
let snapshot;

function indexDirectory(directory) {
  return new Map((directory?.contacts || []).filter(row => isContactKey(row.contactKey))
    .map(row => [row.contactKey, row]));
}

function keys() {
  if (!snapshot) {
    const payload = JSON.parse(fs.readFileSync(path.join(__dirname, "act_contacts.json"), "utf8"));
    // An activity route already proves a unique address on both sides.
    // Never use a team, firm or email domain to construct an ACT! link.
    const exact = new Map();
    for (const [crd, route] of Object.entries(payload.activity_contacts || {})) {
      if (route.email && route.id) exact.set(route.email, {crd,id:route.id});
    }
    snapshot = { roster:payload.quality_roster_matches||{}, reviewBook:payload.quality, teamData:require("./advisor-teams").teamData(payload), exact, manifest:payload.identity_manifest_hash, approved:payload.contacts||{}, roles:payload.act_roles || {}, assetHashes:payload.asset_email_hashes || {}, contacts: indexDirectory(payload.crm_directory),
      ids: payload.crm_contact_ids || {}, email: payload.crm_contact_emails || {} };
  }
  return snapshot;
}

function get(key) {
  return isContactKey(key) ? keys().contacts.get(key) || null : null;
}

function idFor(key) {
  return isContactKey(key) && keys().contacts.has(key) ? keys().ids[key] || "" : "";
}

function observedAddress(address) {
  const normalized = String(address || "").trim().toLowerCase();
  if (!normalized) return null;
  try {
    const key = keys().email[normalized];
    const contact = key && get(key);
    return contact?.email === normalized
      ? { kind: "advisor", crd: key, firmCrd: contact.firmCrd || "" } : null;
  } catch { return null; }
}

function bounceContact(address) {
  const normalized=String(address || "").trim().toLowerCase();
  if(!normalized)return null;
  const key=observedAddress(normalized)?.crd;
  const direct=keys().exact.get(normalized);
  if (key && direct && direct.id!==idFor(key)) return null;
  return key ? {crd:key,id:idFor(key)} : direct || null;
}

function firmFor(crd){
  const data=keys();
  if(!data.teamData)return "";
  data.teams ||= JSON.parse(require("node:zlib").gunzipSync(Buffer.from(data.teamData,"base64")));
  return data.teams[crd]?.[0]||"";
}

function assetAddresses() {
  try { return keys().assetHashes; }
  catch { return {}; } // Missing proof always consumes capacity.
}

function roles() {
  try { return keys().roles; }
  catch { return {}; }
}

function emailEvidence(key){
  const meta=keys(),id=meta.approved[key];
  if(!id||!meta.reviewBook||!meta.manifest)return null;
  if(!meta.byGuid){
    const book=JSON.parse(require("node:zlib").gunzipSync(Buffer.from(meta.reviewBook,"base64")));
    meta.byGuid=new Map(Object.values(book.people).map(r=>[String(r[0]).toLowerCase(),r]));
  }
  const row=meta.byGuid.get(String(id).toLowerCase());
  if(!row||String(row[4])!==key)return null;
  return {id,manifest:meta.manifest,name:row[1],company:row[2],email:row[5],
    conflicts:address=>{
      const other=meta.exact.get(address);
      return !!((other&&other.crd!==key)||(meta.roster[address]&&String(meta.roster[address])!==key)||meta.email[address]||
        Object.entries(meta.approved).some(([k,v])=>k!==key&&v===id));
    }};
}
let recentlyRead;
async function corrections(force=false) {
  if(process.env.ACT_SYNC!=="1"||!process.env.AZURE_STORAGE_CONNECTION_STRING)return new Map();
  if(!force && recentlyRead?.until>Date.now())return recentlyRead.value;
  const meta=keys();
  if(!meta.manifest)return new Map();
  const value=(async()=>{
    const db=await require("./address-change-store").table(), result=new Map();
    const tag="overlay-"+meta.manifest;
    if(!/^overlay-[a-f0-9]{64}$/i.test(tag))throw Error("Invalid ACT! release.");
    for await(const r of db.listEntities({queryOptions:{filter:"PartitionKey eq '"+tag+"'"}})){
      const id=meta.approved[r.rowKey]||meta.ids[r.rowKey];
      if(id && String(id).toLowerCase()===String(r.contactId).toLowerCase())result.set(r.rowKey,r);
    }
    return result;
  })();
  recentlyRead={value,until:Date.now()+15000};
  try{return await value;}catch(e){recentlyRead=null;throw e;}
}
module.exports = { emailEvidence, invalidate:()=>{recentlyRead=null;}, firmFor, corrections, roles, bounceContact, assetAddresses, isContactKey, indexDirectory, get, idFor, observedAddress };
