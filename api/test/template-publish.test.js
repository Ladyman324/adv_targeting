"use strict";

/* A template may exist without being sendable.
 *
 * `retired` already existed and hides a template from EVERYONE, admins
 * included -- a soft delete with no way back. What was missing is the state in
 * between: written, in the library, not yet cleared for the sales team.
 *
 * Held templates are REMOVED for a rep rather than disabled, and the removal
 * happens on the server. A greyed-out row still ships the wording to anyone who
 * opens developer tools, and unapproved wording reaching the sales team is the
 * whole thing this is meant to prevent.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("module");

process.env.AZURE_STORAGE_CONNECTION_STRING =
  "DefaultEndpointsProtocol=https;AccountName=test;AccountKey=dGVzdA==;EndpointSuffix=core.windows.net";

const TEMPLATES = [
  { id: "live", name: "Case for Value", subject: "s", bodyText: "b", version: 3,
    published: true, requiredDocumentIds: [] },
  { id: "held", name: "Draft wording", subject: "s", bodyText: "b", version: 1,
    published: false, requiredDocumentIds: [] },
  { id: "legacy", name: "Written before this existed", subject: "s", bodyText: "b",
    version: 9, requiredDocumentIds: [] },
];

function load(capture) {
  const servicePath = require.resolve("../shared/email-service.js");
  const storeStub = {
    listTemplates: async () => TEMPLATES.map((t) => ({ ...t })),
    getTemplate: async (id) => TEMPLATES.map((t) => ({ ...t })).find((t) => t.id === id) || null,
    listDocuments: async () => [],
    policy: async () => ({ killed: false }),
    rollingExternalCount: async () => 0,
  };
  const profile = { id:"user",displayName:"Test Admin",mail:"rep@eicatlanta.com" };
  const authStub = { status: async () => ({ connected:true, mailbox:profile.mail, profile:capture ? profile : null }),
    refreshProfile:async()=>profile };
  if(capture)Object.assign(storeStub,{
    id:()=>"test", createBatch:async(who,batch)=>(capture.batch=batch),
    createMessage:async(user,id,message)=>{capture.message=message;},
    audit:async()=>{}, getBatch:async()=>{throw new Error("reached validation");}
  });
  delete require.cache[servicePath];
  const realLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (parent && parent.filename === servicePath) {
      if (request === "./email-store") return storeStub;
      if(capture){
        if(request==="./recipient-registry")return {load:async()=>{},policy:()=>({version:"1"})};
        if(request==="./email-suppress")return {blockedAmong:async()=>new Map(),manageUrl:()=>""};
        if(request==="./store")return {getSettings:async()=>({copyInternal:"cc",copyInternalTo:"other@eicatlanta.com",copySelf:"bcc"})};
        if(request==="./email-signature")return {bundle:async()=>({signatureHtml:"",images:[]})};
        if(request==="./email-campaign")return {hold:async()=>{}};
      }
      if (request === "./email-auth") return authStub;
    }
    return realLoad.call(this, request, parent, isMain);
  };
  try { return require(servicePath); }
  finally { Module._load = realLoad; delete require.cache[servicePath]; }
}

test("a rep never receives a held template, and an admin sees all of them", async () => {
  const service = load();
  const rep = await service.catalog({ id: "u1", name: "Rep" }, { isAdmin: false });
  const admin = await service.catalog({ id: "u2", name: "Admin" }, { isAdmin: true });

  assert.deepEqual(rep.templates.map((t) => t.id), ["live", "legacy"],
    "the held template is absent from the payload, not merely flagged in it");
  assert.deepEqual(admin.templates.map((t) => t.id), ["live", "held", "legacy"]);
});

test("a template written before this existed stays live", async () => {
  // Absent means published. Anything else would silently withdraw every
  // template in the library the moment this shipped.
  const service = load();
  const rep = await service.catalog({ id: "u1", name: "Rep" }, { isAdmin: false });
  assert.ok(rep.templates.some((t) => t.id === "legacy"),
    "no published field means published; an existing library must not go dark");
});

test("catalog with no options is treated as a rep, not an admin", async () => {
  // Fail closed: a caller that forgets to say who is asking must not be handed
  // unapproved wording.
  const service = load();
  const anon = await service.catalog({ id: "u1", name: "Rep" });
  assert.equal(anon.templates.some((t) => t.id === "held"), false);
});

test("template tests use the admin mailbox only and cannot allow unpublished normal batches",async()=>{
  const capture={}, svc=load(capture),who={id:"u2",roles:["EmailAdministrator"]};
  const input={templateId:"held",version:1,mailbox:"rep@eicatlanta.com",
    recipients:[{email:"other@eicatlanta.com"}],ccColleague:"other@eicatlanta.com",followUpDays:12};
  await assert.rejects(svc.createTemplateTest({id:"u2",roles:["authenticated"]},input),e=>e.statusCode===403);
  await assert.rejects(svc.createBatch(who,{...input,recipients:[{email:input.mailbox}],templateTest:true}),
    e=>e.code==="template_not_published");
  await assert.rejects(svc.createTemplateTest(who,{...input,version:2}),/changed/);
  await assert.rejects(svc.createTemplateTest(who,{...input,mailbox:"other@eicatlanta.com"}),/mailbox changed/);
  assert.equal(capture.batch,undefined);
  await assert.rejects(svc.createTemplateTest(who,input),/reached validation/);
  assert.equal(capture.batch.templateTest,true);
  assert.equal(capture.batch.recipientCount,1);
  assert.equal(capture.batch.followUpDays,0);
  for(const key of ["copySelf","copyInternal","copyInternalTo","ccColleague"])assert.equal(capture.batch[key],"");
  assert.equal(capture.message.recipientEmail,input.mailbox);
  assert.equal(capture.message.teammateCcJson,"[]");
});
