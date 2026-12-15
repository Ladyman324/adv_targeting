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
    snapshot = { roles:payload.act_roles || {}, assetHashes:payload.asset_email_hashes || {}, contacts: indexDirectory(payload.crm_directory),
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

function assetAddresses() {
  try { return keys().assetHashes; }
  catch { return {}; } // Missing proof always consumes capacity.
}

function roles() {
  try { return keys().roles; }
  catch { return {}; }
}

module.exports = { roles, assetAddresses, isContactKey, indexDirectory, get, idFor, observedAddress };
