"use strict";

/* The bulk follow-up: who is left after a campaign, and who must not be.
 *
 * The rep's rule is "everyone who did not reply". These pin the three
 * exclusions that rule does not cover, each of which is a different failure:
 *
 *   an OUT-OF-OFFICE is not a reply     following up is exactly right
 *   a BOUNCE is not a candidate         a second send buys a second bounce
 *   an OPT-OUT since the send           compliance, not preference
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("node:fs");
const Module = require("module");

function load(stubs) {
  const target = require.resolve("../shared/email-service.js");
  delete require.cache[target];
  const realLoad = Module._load;
  Module._load = function (request, parent) {
    if (parent && parent.filename === target) {
      const key = path.basename(String(request));
      if (stubs[key]) return stubs[key];
    }
    return realLoad.apply(this, arguments);
  };
  let mod;
  try { mod = require(target); } finally { Module._load = realLoad; }
  return mod;
}

const WHO = { id: "u-1", name: "bo@eicatlanta.com" };

function contactLoaderFixture(fetch) {
  const vm = require("node:vm");
  const source = fs.readFileSync(path.join(__dirname, "../../webapp/app.js"), "utf8");
  const start = source.indexOf("async function fetchContactJson");
  const end = source.indexOf("\nfunction contactFor", start);
  const notices = [];
  const ctx = vm.createContext({
    fetch, TypeError, DOMException, AbortController, setTimeout: (fn) => setTimeout(fn, 0), clearTimeout,
    CONTACTS_READY: false, CONTACTS_ERROR: "", CONTACTS: null, contactsPromise: null,
    dataUrl: (name) => name, showNotice: (text) => notices.push(text),
    syncContactSwitches() {}, redraw() {}, ALL: [], detailsCurrent: null, advQuery: "",
    reconcileDesktopDialRoutes: async () => {},
  });
  vm.runInContext(source.slice(start, end), ctx);
  return { ctx, notices, run: (expression) => vm.runInContext(expression, ctx) };
}

test("contact loader retries a transient failed shard without refetching healthy files", async () => {
  const calls = {};
  const f = contactLoaderFixture(async (name) => {
    calls[name] = (calls[name] || 0) + 1;
    if (name === "bad.json" && calls[name] === 1) throw new TypeError("Failed to fetch");
    return { ok: true, json: async () => name === "contacts_base.json"
      ? { shards: ["good.json", "bad.json"] } : { advisors: { [name]: { e: "test@example.com" } } } };
  });
  const result = await f.run("loadContacts()");
  assert.equal(Object.keys(result.advisors).length, 2);
  assert.equal(f.ctx.CONTACTS_READY, true);
  assert.equal(f.ctx.CONTACTS_ERROR, "");
  assert.deepEqual(calls, { "contacts_base.json": 1, "good.json": 1, "bad.json": 2 });
  assert.equal(f.notices.length, 0);
});

test("exhausted contact retries stay unready and an explicit retry can recover", async () => {
  let down = true, calls = 0;
  const f = contactLoaderFixture(async () => {
    calls++;
    if (down) throw new TypeError("Failed to fetch");
    return { ok: true, json: async () => ({ shards: [], advisors: {} }) };
  });
  await f.run("loadContacts()");
  assert.equal(calls, 3);
  assert.equal(f.ctx.CONTACTS_READY, false);
  assert.equal(f.ctx.contactsPromise, null);
  assert.match(f.notices[0], /retry/i);
  down = false;
  await f.run("loadContacts()");
  assert.equal(f.ctx.CONTACTS_READY, true);
  assert.equal(f.ctx.CONTACTS_ERROR, "");
});

test("contact requests retry server errors but not missing files, bad JSON, or cancellation", async () => {
  let calls = 0;
  const f = contactLoaderFixture(async () => {
    calls++;
    return { ok: calls > 1, status: 503, json: async () => ({}) };
  });
  await f.run('fetchContactJson("test.json")');
  assert.equal(calls, 2);
  calls = 0;
  f.ctx.fetch = async () => { calls++; return { ok: false, status: 404 }; };
  await assert.rejects(() => f.run('fetchContactJson("test.json")'), /404/);
  assert.equal(calls, 1);
  calls = 0;
  f.ctx.fetch = async () => { calls++; return { ok: true, json: async () => { throw new SyntaxError("bad JSON"); } }; };
  await assert.rejects(() => f.run('fetchContactJson("test.json")'), /bad JSON/);
  assert.equal(calls, 1);
  f.ctx.controller = new AbortController();
  f.ctx.controller.abort();
  await assert.rejects(() => f.run('loadContacts(controller.signal)'), { name: "AbortError" });
  assert.equal(calls, 1);
  assert.equal(f.ctx.contactsPromise, null);
});

test("scope cancellation interrupts contact retry backoff without issuing another fetch", async () => {
  const controller = new AbortController();
  let calls = 0;
  const f = contactLoaderFixture(async () => {
    calls++;
    queueMicrotask(() => controller.abort());
    throw new TypeError("Failed to fetch");
  });
  f.ctx.controller = controller;
  await assert.rejects(() => f.run("loadContacts(controller.signal)"), { name: "AbortError" });
  assert.equal(calls, 1);
  assert.equal(f.ctx.CONTACTS_READY, false);
  assert.equal(f.notices.length, 0);
});

function desktopEmailListFixture() {
  const vm = require("node:vm");
  const source = fs.readFileSync(path.join(__dirname, "../../webapp/app.js"), "utf8").replace(/\r\n/g, "\n");
  const start = source.indexOf("  list: async () => {", source.indexOf("window.AdvisorEmailData ="));
  const end = source.indexOf("\n  },\n};", start);
  let finishLoad, finishReconcile;
  const ctx = vm.createContext({
    CONTACTS_READY: false,
    loadContacts: () => new Promise((resolve) => { finishLoad = resolve; }),
    reconcileDesktopDialRoutes: () => new Promise((resolve) => { finishReconcile = resolve; }),
    Dial: { currentRoute: (_, current) => current, state: { items: [{ crd: "1", email: "one@example.com" }], listId: "L", listName: "Leaders" },
      emailRouteStatus: () => ({ ok: ctx.CONTACTS_READY }), identityTierLabel: () => "Approved" },
    ActAddresses: { current: () => null, emailSelection: rows => ({rows, excludedContacts:[]}) },
    contactFor: () => true, dialSnapshot: () => ctx.Dial.state.items[0],
    greetingFor: () => "One", materialStrategiesFor: () => [], teammateEmails: () => [], teammatesOf: () => [],
  });
  vm.runInContext(source.slice(source.indexOf("function prepareListEmail("), source.indexOf("async function openPreparedEmail(")), ctx);
  vm.runInContext("async function list() {" + source.slice(start + "  list: async () => {".length, end) + "\n}", ctx);
  return { ctx, run: () => vm.runInContext("list()", ctx),
    loaded: () => finishLoad(), reconciled: () => finishReconcile() };
}

test("Email list waits for loading and revalidation before counting saved recipients", async () => {
  const f = desktopEmailListFixture();
  let finished = false;
  const pending = f.run().then((value) => { finished = true; return value; });
  await Promise.resolve();
  assert.equal(finished, false);
  f.ctx.CONTACTS_READY = true;
  f.loaded();
  await new Promise(setImmediate);
  assert.equal(finished, false);
  f.reconciled();
  const selected = await pending;
  assert.equal(selected.length, 1);
  assert.equal(selected.eligibilitySummary.excluded, 0);
});

test("Email list blocks loading/revalidation outages without inventing identity exclusions", async () => {
  const f = desktopEmailListFixture();
  f.ctx.loadContacts = async () => {};
  await assert.rejects(f.run, /Contact data is unavailable.*No recipients have been excluded/);
  f.ctx.CONTACTS_READY = true;
  f.ctx.reconcileDesktopDialRoutes = async () => { throw new Error("Storage outage"); };
  await assert.rejects(f.run, /saved list could not be refreshed.*No recipients have been excluded/);
});

test("Email list restarts a background contact load cancelled by a scope change", async () => {
  const f = desktopEmailListFixture();
  let calls = 0;
  f.ctx.loadContacts = async () => {
    if (++calls === 1) throw Object.assign(new Error("Cancelled"), { name: "AbortError" });
    f.ctx.CONTACTS_READY = true;
  };
  f.ctx.reconcileDesktopDialRoutes = async () => {};
  assert.equal((await f.run()).length, 1);
  assert.equal(calls, 2);
});

test("shared Email list button exposes loading, catches failures, and restores itself", async () => {
  const vm = require("node:vm");
  const source = fs.readFileSync(path.join(__dirname, "../../webapp/email.js"), "utf8");
  const start = source.indexOf('    if (action === "open-list") {');
  const end = source.indexOf('    if (action === "history")', start);
  const alerts = [];
  let opens = 0, release;
  const button = { disabled: false, textContent: "Email list" };
  const ctx = vm.createContext({ action: "open-list", button,
    global: { AdvisorEmailData: { list: () => new Promise((resolve) => { release = resolve; }) },
      alert: (text) => alerts.push(text) }, open: () => { opens++; } });
  const run = () => vm.runInContext("(async()=>{" + source.slice(start, end) + "})()", ctx);
  const pending = run();
  assert.equal(button.disabled, true);
  assert.match(button.textContent, /Loading/);
  await run();
  release([]);
  await pending;
  assert.equal(opens, 1);
  ctx.global.AdvisorEmailData.list = async () => { throw new Error("Contact data is unavailable"); };
  await run();
  assert.equal(opens, 1);
  assert.deepEqual(alerts, ["Contact data is unavailable"]);
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, "Email list");
});

test("recipient precheck reports name exclusions without creating drafts and does not skip outages", async () => {
  let failure = Object.assign(new Error("Not approved"), {
    code: "recipient_not_approved", detail: "contact_presentation_not_approved" });
  const svc = load({
    "email-auth": { status: async () => ({ connected: true, mailbox: "rep@eicatlanta.com", profile: {} }) },
    "email-suppress": { blockedAmong:async()=>new Map(),floorCodeFor:()=>null },
    "email-store": { createBatch: () => assert.fail("Precheck must be read-only") },
    "recipient-registry": { load: async () => {}, policy: () => ({ version: "test" }),
      resolve: async (id) => {
        if (id === "BAD") throw failure;
        return { crd: id, email: "jl.sumpter@edwardjones.com", name: "J. L. Sumpter",
          greetingName: "J. L.", lastName: "Sumpter" };
      },
      allowedTeammates: () => assert.fail("Precheck does not need teammate hydration"),
    },
  });
  const recipients = [{ crd: "6915922", name: "J. L. Sumpter", email: "jl.sumpter@edwardjones.com" },
    { crd: "BAD", name: "Other Advisor", email: "other@example.com" }];
  const r = await svc.checkRecipients(WHO, { recipients });
  assert.equal(r.eligibleCount, 1);
  assert.equal(r.excluded.length, 1);
  assert.equal(r.excluded[0].crd, "BAD");
  assert.match(r.excluded[0].reason, /greeting/);
  const large = await svc.checkRecipients(WHO, { recipients: [
    ...Array.from({ length: 599 }, (_, index) => ({
      crd: String(1000000 + index), email: "test@example.com",
    })), recipients[1],
  ] });
  assert.equal(large.checkedCount, 600);
  assert.equal(large.eligibleCount, 599);
  assert.equal(large.excluded.length, 1);
  for (const code of ["missing_or_invalid_email", "contact_identity_not_approved", "act_identity_not_approved", "approved_email_not_unique", "unrecognized_future_reason"]) {
    failure.detail = code;
    const reviewed = await svc.checkRecipients(WHO, { recipients });
    assert.equal(reviewed.eligibleCount, 1, "explanations must not change eligibility");
    assert.equal(reviewed.excluded[0].reasonCode, code);
    assert.ok(reviewed.excluded[0].nextStep.length > 20);
    assert.equal(reviewed.excluded[0].crd, "BAD");
  }
  failure = Object.assign(new Error("Storage down"), { code: "recipient_registry_unavailable" });
  await assert.rejects(() => svc.checkRecipients(WHO, { recipients }), /Storage down/);
});

test("preparation reviews exclusions before writing, rechecks changed results, and fails closed", async () => {
  const vm = require("node:vm");
  const ui = fs.readFileSync(path.resolve(__dirname, "../../webapp/email.js"), "utf8");
  const excerpt = (start, end) => ui.slice(ui.indexOf(start), ui.indexOf(end));
  const calls = [], notices = [];
  const inputs = {
    recipients: [{ crd: "GOOD", email: "good@example.com" }, { crd: "BAD", email: "bad@example.com" }],
    materialFamilyIds: [], sourceListName: "Rotation",
  };
  const setup = { dataset: {} }, button = { isConnected: true, closest: () => setup };
  let reject = true, outage = false;
  const ctx = vm.createContext({
    preparationReview: null, preparationBusy: false, preparationWriting: false,
    savedListExclusions: [{ name: "Saved contact", reasonCode: "stale" }],
    preparationInputs: () => inputs, button,
    notice: (message) => notices.push(message),
    document: { querySelectorAll:()=>[], getElementById: () => ({ hidden: false }), querySelector: () => ({ focus() {} }) },
    requestCapacityPlan: async () => {}, composerView: () => {},
    api: async (op, input) => {
      calls.push([op, input]);
      if (outage) throw new Error("Storage unavailable");
      if (op === "check_recipients") return { excluded: reject
        ? [{ crd: "BAD", name: "Bad Advisor", reason: "No usable greeting" }] : [] };
      return {};
    },
  });
  vm.runInContext([
    excerpt("  async function checkPreparation(", "  function showPreparationReview("),
    excerpt("  async function prepareEmail(", "  function setupView("),
    "function showPreparationReview(review) { preparationReview = review; }",
    "function clearPreparationReview() { preparationReview = null; }",
  ].join("\n"), ctx);
  const run = (confirmed) => vm.runInContext("prepareEmail(button, " + confirmed + ")", ctx);
  await run(false);
  assert.deepEqual(calls.map(([op]) => op), ["check_recipients"]);
  assert.equal(ctx.preparationReview.selected, 3);
  assert.equal(ctx.preparationReview.blocked.length, 2);
  reject = false;
  await run(true);
  assert.deepEqual(calls.map(([op]) => op), ["check_recipients", "check_recipients"]);
  assert.equal(ctx.preparationReview.eligible.length, 2);
  assert.match(notices.at(-1), /results changed/);
  reject = true;
  await run(false);
  await run(true);
  assert.deepEqual(Array.from(calls.at(-1)[1].recipients, (row) => row.crd), ["GOOD"]);
  assert.equal(calls.at(-1)[0], "create_batch");
  outage = true;
  await run(true);
  assert.equal(calls.at(-1)[0], "check_recipients");
  assert.equal(ctx.preparationReview, null);
  assert.equal(button.disabled, false);
});

function editingFixture(followUp = true) {
  const parent = { id: "P", status: "completed" };
  let batch = { id: "F", parentBatchId: followUp ? "P" : "", status: "editing",
    commonSubject: followUp ? "" : "Intro", commonBodyText: "Checking in.",
    commonRevision: 1, attachmentIds: [], graphMailbox: "rep@eicatlanta.com" };
  let message = { id: "M", state: "editing", contactId: "", recipientEmail: "rep@eicatlanta.com",
    subject: "RE: Sent subject", bodyText: "Checking in.", bodyHtml: "Checking in.",
    followUpOfGraphId: "G", attachments: [], baseRevision: 1, etag: "m" };
  const original = { id: "O", state: "sent", graphMessageId: "G", subject: "Sent subject",
    bodyText: "Original saved wording", recipientEmail: "rep@eicatlanta.com", attachments: [] };
  const st = {
    getBatch: async (u, id) => { assert.equal(u, WHO.id); return id === "P" ? parent : batch; },
    getMessage: async () => message,
    listMessages: async (u, id) => { assert.equal(u, WHO.id); return id === "P" ? [original] : [message]; },
    patchMessage: async (_u, _b, _m, p) => (message = { ...message, ...p }),
    patchBatch: async (_u, _b, p) => (batch = { ...batch, ...p }),
    getDocuments: async () => [], getTemplate: async () => null,
    getSuppression: async () => null, audit: async () => {},
  };
  const svc = load({ "email-store": st, "recipient-registry": { load: async () => {} },
    "email-auth": { status: async () => ({ profile: { mail: "rep@eicatlanta.com" } }) } });
  return { svc, original, parent, get batch() { return batch; }, get message() { return message; } };
}

test("common follow-up body edits preserve the original subject despite a blank shared subject", async () => {
  const f = editingFixture();
  const r = await f.svc.updateCommon(WHO, { batchId: "F", subject: "", bodyText: "Another note." });
  assert.equal(r.messages[0].subject, "RE: Sent subject");
  assert.equal(r.messages[0].bodyText, "Another note.");
  assert.equal(r.batch.commonSubject, "");
  assert.equal(r.originals[0].bodyText, "Original saved wording");
  assert.equal(r.valid, true);
});

test("follow-up detail preserves the original sent HTML and signature for the thread preview", async () => {
  const f = editingFixture();
  f.parent.senderMail = "rep@eicatlanta.com";
  f.parent.templateId = "intro";
  f.original.bodyHtml = "<p>Saved original wording</p>";
  f.original.signatureHtml = "<p>Original signature</p>";
  f.original.inlineImages = [{ id: "chart", cid: "original-chart" }];
  const r = await f.svc.validateBatch(WHO, "F");
  assert.equal(r.originals[0].bodyHtml, f.original.bodyHtml);
  assert.equal(r.originals[0].signatureHtml, f.original.signatureHtml);
  assert.equal(r.originals[0].senderMail, f.parent.senderMail);
  assert.equal(r.originals[0].templateId, "intro");
  assert.deepEqual(r.originals[0].inlineImages, f.original.inlineImages);
});

test("individual edits and resets cannot replace or erase a follow-up's inherited subject", async () => {
  const f = editingFixture();
  await f.svc.updateMessage(WHO, { batchId: "F", messageId: "M", subject: "Wrong subject", bodyText: "Personal note." });
  assert.equal(f.message.subject, "RE: Sent subject");
  await f.svc.updateMessage(WHO, { batchId: "F", messageId: "M", resetSubject: true, resetBody: true });
  assert.equal(f.message.subject, "RE: Sent subject");
  assert.equal(f.message.bodyText, "Checking in.");
  assert.equal(f.message.bodyOverridden, false);
});

test("a reply prefix alone is not accepted as an original subject", async () => {
  const f = editingFixture(); f.original.subject = "RE: ";
  await assert.rejects(() => f.svc.updateMessage(WHO, { batchId: "F", messageId: "M", bodyText: "Note" }),
    (e) => e.code === "original_subject_unavailable");
});

test("validation repairs an older follow-up's blank subject from its saved original", async () => {
  const f = editingFixture();
  f.message.subject = "";
  const r = await f.svc.validateBatch(WHO, "F");
  assert.equal(r.messages[0].subject, "RE: Sent subject");
  assert.equal(r.valid, true);
});

test("older follow-up drafts missing original copies cannot validate silently", async () => {
  const f = editingFixture();
  f.parent.ccColleague = "holly@eicatlanta.com";
  const r = await f.svc.validateBatch(WHO, "F");
  assert.equal(r.valid, false);
  assert.match(r.copyRetentionWarning, /missing original copied recipients/);
});

test("copy-aware follow-up drafts do not override deliberate copy edits", async () => {
  const f = editingFixture();
  f.parent.ccColleague = "holly@eicatlanta.com";
  f.batch.followUpCopiesVersion = 1;
  const r = await f.svc.validateBatch(WHO, "F");
  assert.equal(r.valid, true);
  assert.equal(r.copyRetentionWarning, "");
});

test("ordinary batch edits still require a subject", async () => {
  const f = editingFixture(false);
  await assert.rejects(() => f.svc.updateCommon(WHO, { batchId: "F", subject: "", bodyText: "Note" }),
    (e) => e.code === "common_text_invalid");
});

test("follow-up preparation is a summary; drafting uses the shared three-step editor", () => {
  const ui = fs.readFileSync(path.resolve(__dirname, "../../webapp/email.js"), "utf8");
  const view = ui.split("function followUpView()")[1].split("const FOLLOW_UP_DEFAULT")[0];
  assert.doesNotMatch(view, /scheduleHtml|textarea/);
  assert.match(view, /batchSummaryHtml/);
  assert.match(view, /follow-up-discard/);
  assert.match(view, /Prepare follow-up/);
  assert.doesNotMatch(ui, /function followUpDraftView|function followUpDeliveryView/);
  const editor = ui.split("function composerView()")[1].split("let swipeFrom")[0];
  assert.match(editor, /Step 1/); assert.match(editor, /Step 2/); assert.match(editor, /Step 3/);
  assert.equal((editor.match(/parentBatchId \? "readonly"/g) || []).length, 2);
  assert.ok(editor.indexOf("originalEmailHtml(") > editor.indexOf("Step 3"));
});

test("follow-up attachment picker separates old PDFs from new routed material", () => {
  const ui = fs.readFileSync(path.resolve(__dirname, "../../webapp/email.js"), "utf8");
  const screen = ui.slice(ui.indexOf("  function followUpView()"), ui.indexOf("  const FOLLOW_UP_DEFAULT"));
  const create = ui.slice(ui.indexOf('    if (action === "follow-up-create")'),
    ui.indexOf('    if (action === "follow-up-discard")'));
  assert.match(screen, /Reattach the exact original PDFs/);
  assert.match(screen, /follow-up-family/);
  assert.match(screen, /follow-up-document/);
  assert.match(create, /materialFamilyIds = .*follow-up-family:checked/);
  assert.match(create, /attachmentIds = .*follow-up-document:checked/);
  assert.match(create, /materialFamilyIds, attachmentIds, messageIds, expectedMaterialSignatures/);
});

test("batch summaries keep source names, prefer a single person, and collapse their disclosures", () => {
  const vm = require("node:vm");
  const ui = fs.readFileSync(path.resolve(__dirname, "../../webapp/email.js"), "utf8");
  const start = ui.indexOf("  function batchAudience(");
  const end = ui.indexOf('  document.addEventListener("toggle"', start);
  const ctx = vm.createContext({ esc: (s) => String(s || "").replace(/</g, "&lt;").replace(/"/g, "&quot;") });
  vm.runInContext(ui.slice(start, end), ctx);
  const b = { id: "B", recipientCount: 40, sourceListName: "Deleted list - SH", commonSubject: "<unsafe>" };
  ctx.b = b;
  const html = vm.runInContext("batchSummaryHtml(b)", ctx);
  assert.match(html, /Deleted list - SH/);
  assert.match(html, /&lt;unsafe>/);
  assert.doesNotMatch(html, /<details[^>]* open/);
  assert.match(html, /Show original email/); assert.match(html, /Show list emails/);
  ctx.b = { ...b, recipientCount: 1, sourceRecipientName: "Bo Ladyman" };
  assert.equal(vm.runInContext("batchAudience(b)", ctx), "Bo Ladyman");
  const row = ui.split("function historyRow(")[1].split("function historyView")[0];
  assert.ok(row.indexOf('email-history-chip') < row.indexOf('<b>'));
});

test("Step 3 presents one continuous reply with an Outlook-style quoted original", () => {
  const vm = require("node:vm");
  const ui = fs.readFileSync(path.resolve(__dirname, "../../webapp/email.js"), "utf8");
  const start = ui.indexOf("  function originalEmailHtml(");
  const end = ui.indexOf("  async function openFollowUp(", start);
  const ctx = vm.createContext({
    esc: (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;"),
    previewWithImages: (html) => html,
    original: { senderMail: "rep@example.com", email: "advisor@example.com",
      subject: "<Original subject>", bodyHtml: "<p>Saved message</p>",
      signatureHtml: "<p>Saved signature</p>", sentUtc: "2026-09-25T14:00:00Z" },
  });
  vm.runInContext(ui.slice(start, end), ctx);
  const html = vm.runInContext("originalEmailHtml(original)", ctx);
  assert.match(html, /blockquote class="email-thread-quote"/);
  for (const header of ["From:", "Sent:", "To:", "Subject:"]) assert.ok(html.includes(header));
  assert.match(html, /&lt;Original subject>/);
  assert.match(html, /<p>Saved message<\/p><p>Saved signature<\/p>/);
  assert.doesNotMatch(html, /<section|<h3>|Original attachments:/);
  ctx.original = { bodyText: "<script>old plain text</script>", sentUtc: "invalid" };
  const legacy = vm.runInContext("originalEmailHtml(original)", ctx);
  assert.match(legacy, /&lt;script>/);
  assert.doesNotMatch(legacy, /Invalid Date|<script>/);
  const preview = ui.slice(ui.indexOf('<section class="email-preview">'), ui.indexOf('<aside id="emailDeliveryPlan"'));
  assert.match(preview, /originalEmailHtml\([\s\S]*?<\/div><\/section>/);
  assert.doesNotMatch(preview, /signatureHtml \|\| ""\}<\/div>/);
});

test("desktop keeps Lists and email history beside Settings in the header", () => {
  const desktop = fs.readFileSync(path.resolve(__dirname, "../../webapp/index.html"), "utf8");
  const map = fs.readFileSync(path.resolve(__dirname, "../../webapp/app.js"), "utf8");
  assert.match(desktop, /id="desktopNav"[\s\S]*?id="listsBtn"[\s\S]*?id="activityHistory"[\s\S]*?id="settingsBtn"/);
  assert.match(map, /getElementById\("activityHistory"\).onclick[\s\S]*?data-email="history"/);
  assert.equal((desktop.match(/id="settingsBtn"/g) || []).length, 1);
  const field = fs.readFileSync(path.resolve(__dirname, "../../webapp/field.html"), "utf8");
  assert.match(field, /<header[^>]*>[\s\S]*?id="settingsBtn"[\s\S]*?<\/header>/);
  assert.match(field, /<nav[^>]*aria-label="Field navigation"[\s\S]*?id="listsBtn"[\s\S]*?data-field-tab="history"[\s\S]*?<\/nav>/);
  assert.equal((field.match(/id="settingsBtn"/g) || []).length, 1);
});

test("follow-up editor and history expose setup and draft-discard routes", () => {
  const ui = fs.readFileSync(path.resolve(__dirname, "../../webapp/email.js"), "utf8");
  const editor = ui.split("function composerView()")[1].split("let swipeFrom")[0];
  assert.match(editor, /data-email="follow-up-options"/);
  assert.match(editor, /!locked && !b.mode && !b.approvedUtc/);
  assert.match(editor, /data-email="follow-up-discard"/);
  const summary = ui.split("function followUpView()")[1].split("const FOLLOW_UP_DEFAULT")[0];
  assert.match(summary, /Change attachment choice/);
  assert.match(summary, /data-restart="1"/);
  const history = ui.split("function historyRow(")[1].split("function historyView")[0];
  assert.match(history, /b.parentBatchId[\s\S]*?Follow-up options/);
});

test("discard from the follow-up editor confirms, uses safe discard, and returns to attachment setup", async () => {
  const vm = require("node:vm");
  const ui = fs.readFileSync(path.resolve(__dirname, "../../webapp/email.js"), "utf8");
  const start = ui.indexOf('    if (action === "follow-up-discard")');
  const end = ui.indexOf('    if (action === "connect")', start);
  const calls = [];
  const ctx = vm.createContext({
    action: "follow-up-discard", button: { dataset: { id: "CHILD", parent: "PARENT" } },
    followUpChild: null, followUp: null, saving: false, dirty: true, commonBaseline: {},
    batchPreviewCache: new Map([["CHILD", {}]]),
    confirm: () => false, notice: () => {},
    api: async (op, data) => calls.push([op, data.batchId]),
    openFollowUp: async (id) => calls.push(["setup", id]),
  });
  const execute = () => vm.runInContext("(async()=>{" + ui.slice(start, end) + "})()", ctx);
  await execute();
  assert.deepEqual(calls, []);
  ctx.confirm = (message) => { assert.match(message, /edits/); return true; };
  await execute();
  assert.deepEqual(calls, [["discard_draft", "CHILD"], ["setup", "PARENT"]]);
  assert.equal(ctx.dirty, false);
  assert.equal(ctx.batchPreviewCache.size, 0);
  calls.length = 0;
  ctx.api = async () => { throw new Error("Already approved"); };
  await execute();
  assert.deepEqual(calls, [], "failed discard must not show fresh attachment setup");
  assert.equal(ctx.button.disabled, false);
});

test("history separates sent batches and editing drafts, with a linked follow-up and discard action", () => {
  const ui = fs.readFileSync(path.resolve(__dirname, "../../webapp/email.js"), "utf8");
  const view = ui.split("function historyView(")[1].split("async function loadFieldHistory(")[0];
  assert.match(view, /Sent batches/);
  assert.match(view, /Drafts in progress/);
  assert.match(ui, /function historyFollowUp\(/);
  assert.match(ui, /b\.status === "completed" && sent\) return \["SENT", "sent"\]/);
  assert.match(ui, /b\.status === "drafts_ready"\) return \["OUTLOOK DRAFT", "draft"\]/);
  assert.match(ui, /Follow up with non-responders/);
  assert.match(ui, /data-email="history-discard"/);
  assert.match(ui, /data-email="history-toggle-discarded"/);
  assert.match(ui, /await api\("discard_draft", \{ batchId: batch\.id \}\)/);
});

function build({ messages, activity = {}, blocked = [], batch = {} }) {
  const store = {
    getBatch: async () => ({ id: "B1", name: "Intro", status: "completed", mode: "send",
                             parentBatchId: "", followUpSentUtc: "",
                             attachmentIds: [], etag: "e", ...batch }),
    listMessages: async () => messages,
    listActivity: async (crd) => activity[crd] || [],
    id: () => "new-id",
  };
  const suppress = {
    blockedAmong: async (rs) => new Set(rs.map(r => r.email).filter(e => blocked.includes(e))),
    manageUrl: () => "https://x/manage",
  };
  return load({ "email-store": store, "email-suppress": suppress });
}

const msg = (over) => ({ id: "m", state: "sent", contactId: "1", recipientEmail: "a@x.com",
  recipientName: "A", graphConversationId: "conv", graphMessageId: "g", subject: "Intro",
  bounceKind: "", ...over });

test("somebody who replied comes off the list", async () => {
  const svc = build({
    messages: [msg({ id: "m1", contactId: "1", recipientEmail: "one@x.com" })],
    activity: { "1": [{ direction: "inbound", classification: "reply", conversationId: "conv" }] },
  });
  const r = await svc.followUpCandidates(WHO, "B1");
  assert.equal(r.counts.replied, 1);
  assert.equal(r.counts.remaining, 0);
});

test("an unavailable activity table does not turn an unknown reply into no reply", async () => {
  const svc = build({ messages: [msg({})] });
  await assert.rejects(() => svc.followUpCandidates(WHO, "B1", {
    store: { getBatch: async () => ({ id: "B1", status: "completed", mode: "send" }),
      listMessages: async () => [msg({})],
      listActivity: async () => { throw new Error("activity table unavailable"); } },
  }), /activity table unavailable/);
});

test("an OUT-OF-OFFICE is not a reply, so they stay on the list", async () => {
  const svc = build({
    messages: [msg({ id: "m1", contactId: "1", recipientEmail: "one@x.com" })],
    activity: { "1": [{ direction: "inbound", classification: "auto_reply", conversationId: "conv" }] },
  });
  const r = await svc.followUpCandidates(WHO, "B1");
  assert.equal(r.counts.replied, 0);
  assert.equal(r.counts.remaining, 1, "an auto-responder says nothing about whether they read it");
});

test("a hard bounce is excluded rather than mailed again", async () => {
  const svc = build({ messages: [msg({ bounceKind: "hard" })] });
  const r = await svc.followUpCandidates(WHO, "B1");
  assert.equal(r.counts.bounced, 1);
  assert.equal(r.counts.remaining, 0);
});

test("somebody who opted out after the send is excluded", async () => {
  const svc = build({
    messages: [msg({ recipientEmail: "gone@x.com" })],
    blocked: ["gone@x.com"],
  });
  const r = await svc.followUpCandidates(WHO, "B1");
  assert.equal(r.counts.suppressed, 1);
  assert.equal(r.counts.remaining, 0);
});

test("a message that never sent is not a first touch", async () => {
  const svc = build({ messages: [msg({ state: "failed" }), msg({ id: "m2", state: "sent",
    contactId: "2", recipientEmail: "two@x.com" })] });
  const r = await svc.followUpCandidates(WHO, "B1");
  assert.equal(r.counts.notSent, 1);
  assert.equal(r.counts.remaining, 1);
});

test("a reply on a DIFFERENT conversation does not silence this one", async () => {
  const svc = build({
    messages: [msg({ contactId: "1", recipientEmail: "one@x.com", graphConversationId: "conv-A" })],
    activity: { "1": [{ direction: "inbound", classification: "reply",
                        conversationId: "conv-B", batchId: "OTHER" }] },
  });
  const r = await svc.followUpCandidates(WHO, "B1");
  assert.equal(r.counts.remaining, 1);
});

test("outbound activity is not mistaken for a reply", async () => {
  const svc = build({
    messages: [msg({ contactId: "1", recipientEmail: "one@x.com" })],
    activity: { "1": [{ direction: "outbound", classification: "sent", conversationId: "conv" }] },
  });
  const r = await svc.followUpCandidates(WHO, "B1");
  assert.equal(r.counts.remaining, 1);
});

test("a message without its Outlook original is excluded rather than creating a broken follow-up", async () => {
  const svc = build({ messages: [msg({ graphMessageId: "" })] });
  const r = await svc.followUpCandidates(WHO, "B1");
  assert.equal(r.counts.unthreadable, 1);
  assert.equal(r.counts.remaining, 0);
});

test("an unfinished or draft-only campaign cannot be followed up", async () => {
  const svc = build({ messages: [msg({})], batch: { status: "sending" } });
  await assert.rejects(() => svc.followUpCandidates(WHO, "B1"),
    (err) => err.code === "batch_not_completed");
});

function creationFixture({ conflict = false, failMessage = false } = {}) {
  const calls = [], batches = new Map(), messages = new Map();
  batches.set("B1", { id: "B1", name: "Intro", status: "completed", mode: "send",
    parentBatchId: "", followUpSentUtc: "", followUpBatchId: "", attachmentIds: [], etag: "e1" });
  messages.set("B1", [msg({ id: "m1", submittedUtc: "2026-08-20T12:00:00Z" })]);
  let ids = 0;
  const store = {
    materialRoutes: async () => ({rules:[]}),
    id: () => (++ids === 1 ? "F1" : `M${ids}`),
    getBatch: async (_u, id) => batches.get(id) || null,
    listMessages: async (_u, id) => messages.get(id) || [],
    listActivity: async () => [], getDocuments: async () => [],
    createBatch: async (_who, row) => {
      calls.push(["create_batch", row.status]);
      const saved = { ...row, userId: WHO.id, mode: "", etag: "c1" };
      batches.set(row.id, saved); messages.set(row.id, []); return saved;
    },
    createMessage: async (_u, id, row) => {
      calls.push(["create_message", id]);
      if (failMessage) throw Object.assign(new Error("write failed"), { statusCode: 503 });
      messages.get(id).push({ ...row, state: "editing", etag: "m1" });
    },
    patchMessage: async (_u,id,mid,patch)=>Object.assign(messages.get(id).find(m=>m.id===mid),patch),
    patchBatch: async (_u, id, patch, etag) => {
      calls.push(["patch_batch", id, { ...patch }, etag]);
      if (conflict && id === "B1" && patch.followUpBatchId)
        throw Object.assign(new Error("etag conflict"), { statusCode: 412 });
      const current = batches.get(id);
      const saved = { ...current, ...patch, etag: id === "B1" ? "e2" : "c2" };
      batches.set(id, saved); return saved;
    },
    audit: async () => {},
  };
  const registry = {
    load: async () => {},
    verify: async (crd, email) => ({ crd, email, name: "Advisor One", firm: "Firm",
      greetingName: "Advisor", lastName: "One", tier: "approved", source: "roster",
      matchScore: 100, matchGap: 100, registryHash: "rh", routingHash: "route" }),
    allowedTeammates: async () => [], verifyTeammates: async (_crd, rows) => rows,
    policy: () => ({ version: "v1" }),
  };
  const svc = load({
    "email-store": store,
    "email-suppress": { blockedAmong: async () => new Set(), manageUrl: () => "https://x/manage" },
    "recipient-registry": registry,
    "email-auth": { status: async () => ({ connected: true, mailbox: "rep@eicatlanta.com",
      profile: { id: "mailbox", mail: "rep@eicatlanta.com" } }) },
    "email-materials": { ...require("../shared/email-materials"), currentDocument: () => true, sendableDocument: () => true },
    "email-core": { config: () => ({ maxBodyChars: 50000, internalRecipients: [
      { address: "holly@eicatlanta.com" }, { address: "hannah@eicatlanta.com" }] }),
      splitName: () => ({ first: "Rep", last: "Test" }),
      plainTextToSafeHtml: (value) => value, corporateSignature: () => "<sig>",
      extraRecipients: () => ({ cc: [], bcc: [] }) },
  });
  return { svc, store, calls, batches, messages };
}

test("only selected still-eligible recipients are created, with their personal wording", async () => {
  const f = creationFixture();
  const original = f.messages.get("B1")[0];
  f.messages.get("B1").push({ ...original, id: "other", contactId: "2", recipientEmail: "other@x.com", graphMessageId: "other-g" });
  const r = await f.svc.createFollowUp(WHO, { batchId: "B1", text: "Shared note.",
    messageIds: [original.id], personalized: { [original.id]: "Personal note." } });
  assert.equal(r.messages.length, 1);
  assert.equal(r.messages[0].signatureHtml, "", "follow-ups do not append a new signature or footer");
  assert.equal(r.messages[0].bodyText, "Personal note.");
  assert.equal(r.messages[0].bodyOverridden, true);
  assert.equal(r.batch.mode, "", "preparation does not approve sending");
});

test("reattachment preserves each recipient's original document variant", async () => {
  const f = creationFixture();
  const first = f.messages.get("B1")[0];
  const a = { id: "a", name: "UBS version", version: 1, sha256: "aaa" };
  const b = { id: "b", name: "RJ version", version: 1, sha256: "bbb" };
  first.attachments = [a];
  f.messages.get("B1").push({ ...first, id: "second", graphMessageId: "second-g",
    contactId: "2", recipientEmail: "two@x.com", attachments: [b] });
  f.store.getDocuments = async () => [a, b];
  const r = await f.svc.createFollowUp(WHO, { batchId: "B1", text: "Note.", includeAttachments: true });
  assert.deepEqual(r.messages.map((m) => m.attachments.map((d) => d.id)), [["a"], ["b"]]);
});

test("changed original documents block reattachment before claiming a follow-up", async () => {
  const f = creationFixture();
  f.messages.get("B1")[0].attachments = [{ id: "a", version: 1, sha256: "old" }];
  f.store.getDocuments = async () => [{ id: "a", version: 2, sha256: "new" }];
  await assert.rejects(() => f.svc.createFollowUp(WHO, { batchId: "B1", text: "Note.", includeAttachments: true }),
    (e) => e.code === "attachment_unavailable");
  assert.equal(f.calls.length, 0);
});

test("follow-up adds a newly selected approved standalone PDF without reattaching the original", async () => {
  const f = creationFixture();
  f.messages.get("B1")[0].attachments = [{ id: "old", name: "Q2", version: 1, sha256: "old" }];
  const newer = { id: "new", name: "Q3", approved: true, familyId: "", version: 1 };
  f.store.listDocuments = async () => [newer];
  const result = await f.svc.createFollowUp(WHO, {
    batchId: "B1", text: "The new report is attached.", attachmentIds: ["new"],
  });
  assert.deepEqual(result.messages[0].attachments.map((doc) => doc.id), ["new"]);
  assert.deepEqual(result.batch.attachmentIds, ["new"]);
});

test("follow-up material series routes the current variant for each advisor", async () => {
  const f = creationFixture();
  const first = f.messages.get("B1")[0];
  first.materialStrategies = ["acv"];
  f.messages.get("B1").push({ ...first, id: "second", graphMessageId: "second-g",
    contactId: "2", recipientEmail: "two@x.com", materialStrategies: ["lcv"] });
  const docs = [
    { id: "acv", name: "Q3 ACV", familyId: "commentary", strategy: "acv", approved: true },
    { id: "lcv", name: "Q3 LCV", familyId: "commentary", strategy: "lcv", approved: true },
  ];
  f.store.listDocuments = async () => docs;
  f.store.materialRoutes = async () => ({ rules: [] });
  const svc = load({
    "email-store": f.store,
    "email-suppress": { blockedAmong: async () => new Set(), manageUrl: () => "https://x/manage" },
    "recipient-registry": {
      load: async () => {}, verify: async (crd, email) => ({ crd, email, name: "Advisor",
        firm: "Firm", tier: "approved", source: "roster", registryHash: "rh", routingHash: "route" }),
      allowedTeammates: async () => [], verifyTeammates: async () => [],
      policy: () => ({ version: "v1" }),
    },
    "email-auth": { status: async () => ({ connected: true, mailbox: "rep@eicatlanta.com",
      profile: { id: "mailbox", mail: "rep@eicatlanta.com" } }) },
    "email-materials": {
      ...require("../shared/email-materials"),
      currentDocument: () => true, sendableDocument: () => true,
      resolveFamilies: (_docs, _families, _email, _policy, options) => ({
        documents: [docs.find((doc) => doc.strategy === options.strategies[0])],
      }),
    },
    "email-core": { config: () => ({ maxBodyChars: 50000, internalRecipients: [] }),
      splitName: () => ({ first: "Rep", last: "Test" }),
      plainTextToSafeHtml: (value) => value, corporateSignature: () => "<sig>",
      extraRecipients: () => ({ cc: [], bcc: [] }) },
  });
  const result = await svc.createFollowUp(WHO, {
    batchId: "B1", text: "New commentary attached.", materialFamilyIds: ["commentary"],
  });
  assert.deepEqual(result.messages.map((m) => m.attachments.map((doc) => doc.id)), [["acv"], ["lcv"]]);
  assert.deepEqual(result.batch.attachmentIds, ["acv", "lcv"]);
});

test("unavailable follow-up attachment is rejected before parent claim", async () => {
  const f = creationFixture();
  f.store.listDocuments = async () => [];
  await assert.rejects(() => f.svc.createFollowUp(WHO, {
    batchId: "B1", text: "Report attached.", attachmentIds: ["withdrawn"],
  }), (error) => error.code === "attachment_unavailable");
  assert.equal(f.calls.length, 0);
});

test("follow-up creation claims the parent before exposing an editable child", async () => {
  const f = creationFixture();
  const result = await f.svc.createFollowUp(WHO, { batchId: "B1", text: "Checking in." }, {
    store: f.store,
    recipientRegistry: {
      load: async () => {}, verify: async (crd, email) => ({ crd, email, name: "Advisor One",
        firm: "Firm", greetingName: "Advisor", lastName: "One", tier: "approved",
        source: "roster", matchScore: 100, matchGap: 100, registryHash: "rh", routingHash: "route" }),
      allowedTeammates: async () => [], policy: () => ({ version: "v1" }),
    },
    auth: { status: async () => ({ connected: true, mailbox: "rep@eicatlanta.com",
      profile: { id: "mailbox", mail: "rep@eicatlanta.com" } }) },
  });
  assert.equal(f.calls[0][0], "patch_batch");
  assert.equal(f.calls[0][1], "B1", "the parent claim must win before a child can be approved");
  assert.equal(result.batch.status, "editing");
  assert.equal(result.batch.parentBatchId, "B1");
  assert.equal(f.batches.get("B1").followUpBatchId, "F1");
});

test("follow-ups inherit the source list and all original configured colleague and teammate copies", async () => {
  const f = creationFixture();
  Object.assign(f.batches.get("B1"), { sourceListId: "deleted-list", sourceListName: "Leaders-SH",
    ccColleague: "holly@eicatlanta.com", copySelf: "bcc", copyInternal: "cc",
    copyInternalTo: "hannah@eicatlanta.com" });
  Object.assign(f.messages.get("B1")[0], { teammateCc: ["mate@example.com"], teammateCcCrds: ["123"],
    attachments: [{ id: "doc", name: "Original material" }] });
  const result = await f.svc.createFollowUp(WHO, { batchId: "B1", text: "Following up." });
  assert.equal(result.batch.sourceListName, "Leaders-SH");
  assert.equal(result.batch.ccColleague, "holly@eicatlanta.com");
  assert.equal(result.batch.copySelf, "bcc");
  assert.equal(result.batch.copyInternalTo, "hannah@eicatlanta.com");
  assert.deepEqual(JSON.parse(result.messages[0].teammateCcJson), ["mate@example.com"]);
  assert.deepEqual(JSON.parse(result.messages[0].teammateCcCrdsJson), ["123"]);
  assert.equal(result.messages[0].originalAttachmentCount, 1);
});

test("discarding an unapproved follow-up preserves the original and allows a replacement", async () => {
  const f = creationFixture();
  const first = await f.svc.createFollowUp(WHO, { batchId: "B1", text: "Draft." });
  await f.svc.control(WHO, { batchId: first.batch.id, action: "discard_draft" });
  assert.equal(f.batches.get(first.batch.id).status, "canceled");
  assert.equal(f.batches.get("B1").status, "completed");
  assert.equal(f.batches.get("B1").followUpBatchId, "");
  const next = await f.svc.createFollowUp(WHO, { batchId: "B1", text: "Replacement." });
  assert.notEqual(next.batch.id, first.batch.id);
  assert.equal(next.batch.status, "editing");
});

test("scheduled discard only hides untouched scheduled messages", async () => {
  const f=creationFixture();
  const batch=f.batches.get("B1");
  Object.assign(batch,{status:"scheduled",sentCount:0,followUpDays:14});
  const cancel=()=>f.svc.control(WHO,{batchId:"B1",action:"cancel",discardScheduled:true});
  await assert.rejects(cancel,/activity changed/);
  const message=f.messages.get("B1")[0];
  Object.assign(message,{state:"scheduled_pending",graphMessageId:"",submittedUtc:"",sentUtc:""});
  await cancel();
  assert.ok(f.batches.get("B1").discardedUtc);
  assert.equal(f.batches.get("B1").followUpDays,0);
  assert.equal(message.state,"canceled");
});

test("draft discard refuses approved or Outlook-created follow-ups", async () => {
  const f = creationFixture();
  const first = await f.svc.createFollowUp(WHO, { batchId: "B1", text: "Draft." });
  f.batches.get(first.batch.id).approvedUtc = "2026-09-26T12:00:00Z";
  await assert.rejects(() => f.svc.control(WHO, { batchId: first.batch.id, action: "discard_draft" }),
    (e) => e.code === "not_unapproved_draft");
  f.batches.get(first.batch.id).approvedUtc = "";
  f.messages.get(first.batch.id)[0].graphMessageId = "outlook-draft";
  await assert.rejects(() => f.svc.control(WHO, { batchId: first.batch.id, action: "discard_draft" }),
    (e) => e.code === "not_unapproved_draft");
  assert.equal(f.batches.get("B1").followUpBatchId, first.batch.id);
});

test("connected-mailbox self-test follow-up needs no fabricated advisor CRD", async () => {
  const f = creationFixture();
  Object.assign(f.messages.get("B1")[0], { contactId: "", recipientEmail: "rep@eicatlanta.com" });
  let verified = 0;
  const result = await f.svc.createFollowUp(WHO, { batchId: "B1", text: "Checking in." }, {
    store: f.store,
    recipientRegistry: { load: async () => {}, verify: async () => { verified++; throw new Error("not an advisor"); },
      allowedTeammates: async () => [], policy: () => ({ version: "v1" }) },
    auth: { status: async () => ({ connected: true, mailbox: "rep@eicatlanta.com",
      profile: { id: "mailbox", mail: "rep@eicatlanta.com", displayName: "Rep Test" } }) },
  });
  assert.equal(verified, 0);
  assert.equal(result.messages[0].contactId, "");
  assert.equal(result.messages[0].recipientEmail, "rep@eicatlanta.com");
  assert.equal(result.batch.parentBatchId, "B1");
});

test("a finished batch cannot be relabeled canceled when tidying history", async () => {
  const f = creationFixture();
  await assert.rejects(() => f.svc.control(WHO, { batchId: "B1", action: "cancel" }),
    (error) => error.code === "batch_already_finished");
  assert.equal(f.batches.get("B1").status, "completed");
});

test("an ETag race refuses a duplicate follow-up before creating a child", async () => {
  const f = creationFixture({ conflict: true });
  await assert.rejects(() => f.svc.createFollowUp(WHO, { batchId: "B1", text: "Checking in." }, {
    store: f.store,
    recipientRegistry: { load: async () => {}, verify: async () => ({}), allowedTeammates: async () => [],
      policy: () => ({ version: "v1" }) },
    auth: { status: async () => ({ connected: true, profile: { id: "mailbox", mail: "rep@eicatlanta.com" } }) },
  }), (err) => err.code === "follow_up_exists");
  assert.equal(f.calls.some((call) => call[0] === "create_batch"), false);
});

test("a partial follow-up build is canceled and releases its parent claim", async () => {
  const f = creationFixture({ failMessage: true });
  await assert.rejects(() => f.svc.createFollowUp(WHO, { batchId: "B1", text: "Checking in." }, {
    store: f.store,
    recipientRegistry: { load: async () => {}, verify: async (crd, email) => ({ crd, email,
      name: "Advisor", firm: "Firm", greetingName: "Advisor", lastName: "One",
      registryHash: "rh", routingHash: "route" }), allowedTeammates: async () => [],
      policy: () => ({ version: "v1" }) },
    auth: { status: async () => ({ connected: true, profile: { id: "mailbox", mail: "rep@eicatlanta.com" } }) },
  }), /write failed/);
  assert.equal(f.batches.get("F1").status, "canceled");
  assert.equal(f.batches.get("B1").followUpBatchId, "");
  assert.equal(f.batches.get("B1").followUpSentUtc, "");
});

test("a stale interrupted build is retired so the rep can prepare the follow-up again", async () => {
  const f = creationFixture();
  f.batches.set("stale-child", { id: "stale-child", status: "building", etag: "stale-etag" });
  f.batches.set("B1", { ...f.batches.get("B1"),
    followUpSentUtc: "2026-08-01T12:00:00Z", followUpBatchId: "stale-child" });
  const registry = { load: async () => {}, verify: async (crd, email) => ({ crd, email,
    name: "Advisor", firm: "Firm", greetingName: "Advisor", lastName: "One",
    registryHash: "rh", routingHash: "route" }), allowedTeammates: async () => [],
    policy: () => ({ version: "v1" }) };
  const result = await f.svc.createFollowUp(WHO, { batchId: "B1", text: "Checking in." }, {
    store: f.store, recipientRegistry: registry,
    auth: { status: async () => ({ connected: true, profile: { id: "mailbox", mail: "rep@eicatlanta.com" } }) },
  });
  assert.equal(f.batches.get("stale-child").status, "canceled");
  assert.equal(result.batch.id, "F1");
  assert.equal(result.batch.status, "editing");
  assert.equal(f.batches.get("B1").followUpBatchId, "F1");
});


test("recipient precheck explains exact review codes while keeping the same exclusions", async () => {
  for (const code of ["contact_identity_not_approved", "act_identity_not_approved", "missing_or_invalid_email",
      "approved_email_not_unique", "act_email_does_not_match_approved_identity", "roster_current_firm_conflict", "unknown_code"]) {
    const svc = load({
      "email-auth": { status: async () => ({ connected: true, profile: {} }) },
      "email-suppress": { blockedAmong:async()=>new Map(),floorCodeFor:()=>null },
    "email-store": { createBatch: () => assert.fail("No drafts may be created") },
      "recipient-registry": { load: async () => {},
        resolve: async () => { throw Object.assign(new Error("Not approved"), { code: "recipient_not_approved", detail: code }); },
      },
    });
    const result = await svc.checkRecipients(WHO, { recipients: [{ crd: "123", name: "A Person", email: "a@example.com" }] });
    assert.equal(result.eligibleCount, 0);
    assert.equal(result.excluded.length, 1);
    assert.equal(result.excluded[0].reasonCode, code);
    assert.ok(result.excluded[0].nextStep.length > 30);
    assert.equal(result.excluded[0].crd, "123");
  }
});

test("ACT! opt-out explains exclusion before identity resolution", async () => {
  const svc = load({
    "email-auth":{status:async()=>({connected:true,profile:{}})},
    "email-suppress":{floorCodeFor:()=>"U",blockedAmong:async()=>new Map()},
    "recipient-registry":{load:async()=>{},resolve:async()=>assert.fail("opted out")},
  });
  const report = await svc.checkRecipients(WHO,{recipients:[{crd:"999",email:"test@example.org"}]});
  assert.equal(report.eligibleCount,0);
  assert.match(report.excluded[0].reason,/Unsubscribed/);
});

test("ACT-only selection uses a verified advisor once and leaves the list untouched", () => {
  const context = {Dial:{tierCanEmail:()=>true,state:{contactRouteVersion:"v"}}};
  require("node:vm").runInNewContext(fs.readFileSync(path.join(__dirname,"../../webapp/act-addresses.js"),"utf8"),context);
  const item = {crd:"act-"+"a".repeat(26),email:"sam@firm.test"};
  const contacts = new Map([[item.crd,{email:item.email,emailAdvisor:{crd:"123",contactTier:"high"}}]]);
  const choose = items => context.ActAddresses.emailSelection(items,contacts);
  assert.equal(choose([item]).rows[0].crd,"123");
  assert.equal(choose([item,{crd:"123"}]).rows.length,1);
  assert.equal(choose([{...item,email:"different@firm.test"}]).rows.length,0);
  assert.match(item.crd,/^act-/);
});

test("manual do not email is explained at precheck before building messages",async()=>{
 const svc=load({
  "email-auth":{status:async()=>({connected:true,profile:{}})},
  "email-suppress":{MAP_BLOCK:"Firm-wide restriction",blockedAmong:async()=>new Map([["a@example.org","Firm-wide restriction"]])},
  "recipient-registry":{load:async()=>{},resolve:()=>assert.fail("already excluded")}
 });
 const result=await svc.checkRecipients(WHO,{recipients:[{crd:"123456",email:"a@example.org"}]});
 assert.equal(result.excluded[0].reasonCode,"do_not_email");
 assert.equal(result.eligibleCount,0);
});
