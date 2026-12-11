"use strict";

const calls = require("./store");
const emails = require("./email-store");

const CALL_ATTEMPTS = new Set([
  "connected", "attempted", "voicemail", "no-answer", "gatekeeper", "callback", "wrong-number",
]);

function summarize(callEvents, batches) {
  const runs = new Map();
  const lists = Object.create(null);
  for (const event of callEvents) {
    const { outreachListId:id, outreachRun:cycle, outreachTotal:total, atUtc:at } = event;
    if (!id || !cycle || !total) continue;
    const key = id + "/" + cycle;
    if (!runs.has(key)) runs.set(key, { id, at:"", total, contacts:new Set() });
    const run = runs.get(key);
    run.total = Math.max(run.total, total);
    if (!CALL_ATTEMPTS.has(event.disposition)) continue;
    run.contacts.add(event.crd);
    if (at > run.at) run.at = at;
  }
  for (const { id, at, total, contacts } of runs.values()) {
    if (!at) continue;
    const list = lists[id] ||= {};
    const count = contacts.size;
    if (!list.call || at > list.call.at) list.call = { at, count, total:Math.max(total, count) };
  }
  for (const batch of batches) {
    const { sourceListId:id, sourceListSize:total, listLastSentUtc:at, sentCount:count } = batch;
    if (!id || !at || !count || !total || count > total) continue;
    const list = lists[id] ||= {};
    if (!list.email || at > list.email.at) list.email = { at, count, total };
  }
  return lists;
}

async function forUser(who) {
  const [callResult, emailResult] = await Promise.allSettled([
    calls.recentListCalls(who), emails.listBatches(who.id, 100),
  ]);
  return { lists:summarize(callResult.value || [], emailResult.value || []) };
}

module.exports = { forUser, summarize };
