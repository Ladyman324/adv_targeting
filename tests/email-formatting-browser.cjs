// Local browser checks only. All API calls are mocked; never sends mail.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const core = require("../api/shared/email-core");
const root = path.resolve(__dirname, "..");
const clone = value => JSON.parse(JSON.stringify(value));
const batchId = "11111111-1111-4111-8111-111111111111";
const recipient = { firstName: "Dana", lastName: "Whitfield", firm: "UBS", nameFallback: false };
async function select(page, id, phrase) {
  await page.locator("#" + id + "Editor").scrollIntoViewIfNeeded();
  await page.locator('#' + id + 'Editor').evaluate((editor, phrase) => {
    editor.focus();
    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const start = node.textContent.indexOf(phrase);
      if (start < 0) continue;
      const range = document.createRange(); range.setStart(node, start); range.setEnd(node, start + phrase.length);
      const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
      editor.dispatchEvent(new MouseEvent("mouseup", { bubbles: true })); return;
    }
    throw new Error("Phrase missing: " + phrase);
  }, phrase);
}
async function saveIndividual(page) {
  const saved = page.waitForResponse(response => response.url().includes("op=update_message")
    && response.request().postDataJSON()?.bodyRichHtml != null);
  await page.locator("#emailOneSubject").click();
  await saved;
  await page.locator("#emailSaveState").filter({ hasText: "Saved" }).waitFor();
}
(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_EXECUTABLE });
  try {
    for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
      const context = await browser.newContext({ viewport });
      const page = await context.newPage(), errors = [], requests = [];
      page.on("pageerror", e => errors.push(e.message));
      let rejectDraft=false;
      let template = { id: "formatting", name: "Formatting", subject: "Example", bodyText: "Hi {{first_name}},\n\nThe common phrase stays here.",
        bodyRichHtml: core.normalizeRichBody('<p>Hi {{first_name}},</p><p>The <span style="color:#006699">common phrase</span> stays here.</p>').bodyRichHtml,
        documentNumber: "", author: "", approvalDate: "", repNotes: "", images: [], requiredDocumentIds: [], requiredMaterialFamilyIds: [], published: true, version: 1 };
      let data = { batch: { id: batchId, name: "Formatting check", templateId: template.id, status: "editing", mode: "", commonSubject: "Example",
        commonBodyText: template.bodyText, commonBodyRichHtml: "", attachmentIds: [], recipientCount: 1, commonRevision: 1, graphMailbox: "rep@example.test" },
        messages: [{ id: "m1", recipientName: "Dana Whitfield", recipientEmail: "dana@example.test", greetingName: "Dana", state: "editing", subject: "Example",
          bodyText: "Hello Dana. The selected phrase stays here. Plain ending.", bodyHtml: "<p>Hello Dana. The selected phrase stays here. Plain ending.</p>",
          bodyRichHtml: "", attachments: [], validation: { errors: [], warnings: [] }, reviewed: true }], approvedText: template, templateImages: [] };
      await page.route("**/*", async route => {
        const url = new URL(route.request().url());
        assert.equal(url.origin, "https://email-test.invalid");
        if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: '<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/' + (viewport.width < 500 ? 'field.css' : 'style.css') + '"><link rel="stylesheet" href="/email.css"></head><body><script src="/email.js"></script></body></html>' });
        if (["/style.css", "/field.css", "/email.css", "/email.js"].includes(url.pathname)) return route.fulfill({ contentType: url.pathname.endsWith(".js") ? "text/javascript" : "text/css", body: fs.readFileSync(path.join(root, "webapp", url.pathname.slice(1)), "utf8") });
        assert.equal(url.pathname, "/api/email");
        const op = url.searchParams.get("op"), body = route.request().postDataJSON() || {};
        requests.push({ op, body });
        if(op==="browse_templates")return route.fulfill({json:{templates:[template]}});
        if(op==="template_image") return route.fulfill({contentType:"image/svg+xml",body:'<svg xmlns="http://www.w3.org/2000/svg" width="900" height="450"><rect width="900" height="450" fill="#147c78"/></svg>'});
        if (op === "catalog") return route.fulfill({ json: { templates: [template], documents: [], isAdmin: true, config: {}, limits: {}, internalRecipients: [],
          policy: { directSendAvailable: false }, connection: { connected: true, mailbox:"admin@example.test", profile: { displayName: "Example Sender", jobTitle: "Director" } } } });
        if (op === "lint_template") return route.fulfill({ json: { ok: true, errors: [], warnings: [] } });
        if (op === "capacity_plan") return route.fulfill({ json: { deliveryPlan: { fit: true, hash: "mock", days: [], externalUnits: 1 } } });
        if (op === "sender_health") return route.fulfill({json:{totals:{sends:12,events:1},reps:[{userName:"Example",sent:12,domains:[],levels:{},rates:{hard:0,soft:0,policy:0,unsubscribe:0}}]}});
        if (op === "daily_caps") return route.fulfill({json:{defaultLimit:50,maxLimit:500,defaultIntervalSeconds:3,maxIntervalSeconds:60,reps:[{userId:"example",mailbox:"admin@example.test",limit:100,intervalSeconds:5}]}});
        if (op === "put_template") {
          if(rejectDraft) {
            await new Promise(r=>setTimeout(r,300));
            return route.fulfill({status:409,json:{error:"Version conflict"}});
          }
          template = { ...template, ...body, ...core.normalizeRichBody(body.bodyRichHtml), version: 2 };
          for(const i of template.images||[]){ const edit=body.imageEdits.find(x=>x.id===i.id); if(edit)Object.assign(i,{displayWidth:edit.width,alignment:edit.alignment}); }
          return route.fulfill({ json: {saved:{id:template.id,version:2},templates:[template]} });
        }
        if (op === "update_message") {
          const m = data.messages.find(x=>x.id===body.messageId);
          if(data.messages.length===165){
            m.reviewed=true;
            const snapshot=clone(data);
            await new Promise(resolve=>setTimeout(resolve,body.messageId==="recipient-20"?120:35));
            return route.fulfill({json:snapshot});
          }
          if (body.bodyText != null || body.bodyRichHtml != null) Object.assign(m, core.renderBody(body.bodyText, body.bodyRichHtml, null, null), { bodyOverridden: true });
          if (body.resetBody) Object.assign(m, core.renderBody(data.batch.commonBodyText, data.batch.commonBodyRichHtml, recipient, null), { bodyOverridden: false });
        }
        if (op === "update_common") {
          const saved = core.normalizeRichBody(body.bodyRichHtml);
          Object.assign(data.batch, { commonBodyText: saved.bodyText, commonBodyRichHtml: saved.bodyRichHtml });
          if (!data.messages[0].bodyOverridden) Object.assign(data.messages[0], core.renderBody(saved.bodyText, saved.bodyRichHtml, recipient, null));
        }
        return route.fulfill({ json: clone(data) });
      });
      await page.goto("https://email-test.invalid/");
      await page.evaluate(()=>window.EmailComposer.browseTemplates());
      const library=page.locator(".template-library");
      assert.match(await library.locator("article").innerText(),/common phrase/);
      assert.equal(await library.locator("textarea,[contenteditable=true]").count(),0);
      await library.locator("input").fill("unmatched");
      assert.equal(await library.locator("nav").innerText(),"No matching templates");
      await library.getByText("Close",{exact:true}).click();
      await library.waitFor({state:"detached"});
      await page.evaluate(id => window.EmailComposer.openBatch(id), batchId);
      await page.locator("#emailOneBodyEditor").waitFor();
      const tools = page.locator("#emailOneBody").locator("..");
      await select(page, "emailOneBody", "selected phrase");
      for (const label of ["Bold", "Italic", "Underline"]) await tools.getByRole("button", { name: label, exact: true }).click();
      await tools.getByLabel("Dark red").click();
      const rich = await page.locator("#emailOneBody").evaluate(box => box._richHtml);
      assert.match(rich, /font-weight: bold|font-weight:bold/); assert.match(rich, /font-style: italic|font-style:italic/);
      assert.match(rich, /text-decoration: underline|text-decoration:underline/); assert.match(rich, /152, 27, 46/);
      assert.match(rich, /<\/span> stays here\. Plain ending\./);
      await saveIndividual(page);
      await page.waitForFunction(() => document.querySelector(".email-rendered").innerHTML.includes("152, 27, 46"));
      assert.ok(requests.some(r => r.op === "update_message" && r.body.bodyRichHtml));
      await page.evaluate(id => window.EmailComposer.openBatch(id), batchId);
      assert.match(await page.locator("#emailOneBody").evaluate(box => box._richHtml), /152, 27, 46/);
      await select(page, "emailOneBody", "selected phrase");
      await page.locator("#emailOneBody").locator("..").getByRole("button", { name: "Clear formatting", exact: true }).click();
      assert.doesNotMatch(await page.locator("#emailOneBody").evaluate(box => box._richHtml), /font-weight|font-style|text-decoration|152, 27, 46/);
      await page.locator("#emailOneBodyEditor").press("Control+z");
      assert.match(await page.locator("#emailOneBody").evaluate(box => box._richHtml), /152, 27, 46/, "native Undo restores the selected formatting");
      await saveIndividual(page);
      await page.waitForFunction(() => document.querySelector(".email-rendered").innerHTML.includes("152, 27, 46"));
      if(await page.locator(".mail-steps").count()) await page.locator('button[data-stage="0"]').click();
      await select(page, "emailCommonBody", "common phrase");
      await page.locator("#emailCommonBody").locator("..").getByRole("button", { name: "Bold", exact: true }).click();
      assert.equal(await page.locator("#emailApply").isEnabled(), true, "format-only common changes must enable Apply");
      let closePrompt="";
      page.once("dialog",async dialog=>{closePrompt=dialog.message();await dialog.dismiss();});
      await page.evaluate(()=>{
        history.replaceState(null,"",location.pathname);
        dispatchEvent(new PopStateEvent("popstate"));
      });
      assert.match(closePrompt,/discard unapplied edits/i);
      assert.equal(await page.locator("#emailApply").isVisible(),true);
      await page.locator("#emailApply").click();
      await page.waitForFunction(() => document.querySelector("#emailCommonBody")._richHtml.includes("font-weight"));
      assert.ok(requests.some(r => r.op === "update_common" && r.body.bodyRichHtml));
      assert.match(data.messages[0].bodyHtml, /152, 27, 46/, "common edits must preserve individual override");
      // An administrator can save formatting-only template changes, too.
      await page.evaluate(() => window.EmailComposer.openAdmin("templates"));
      await page.locator('[data-email="tpl-edit"]').first().click();
      await page.locator("#tplBodyEditor").waitFor();
      assert.equal(await page.locator("#tplSave").isDisabled(), true, "opening a formatted template must not mark it unsaved");
      await select(page, "tplBody", "first_name");
      await page.locator("#tplBody").locator("..").getByRole("button", { name: "Bold", exact: true }).click();
      const merged = await page.locator("#tplBody").evaluate(box => box._richHtml);
      assert.match(merged, /\{\{first_name\}\}/, "a partial token selection must stay intact");
      core.normalizeRichBody(merged);
      assert.equal(await page.locator("#tplSave").isEnabled(), true);
      await page.locator("#tplSave").click();
      await page.waitForFunction(() => document.querySelector("#tplSave")?.textContent === "Saved");
      assert.ok(requests.some(r => r.op === "put_template" && r.body.bodyRichHtml));
      const chart={id:"test",cid:"test@map",sha256:"abc",name:"Test chart",size:512,displayWidth:600};
      template.images=[chart];template.bodyText+="\n{{image:test}}";template.bodyRichHtml+="<p>{{image:test}}</p>";
      await page.evaluate(()=>window.EmailComposer.openAdmin("templates"));
      await page.locator('[data-email="tpl-edit"]').first().click();
      const img=page.locator("#tplPrev1 img").first();
      await img.click();
      await page.locator(".chart-tools output").filter({hasText:"900 × 450"}).waitFor();
      if(viewport.width>1000){
        assert.equal((await img.boundingBox()).width,600);
        await page.locator("button[data-screen=mobile]").click();
        assert.equal((await img.boundingBox()).width,375);
        await page.locator("button[data-screen=desktop]").click();
        await page.locator("[data-edge='1']").scrollIntoViewIfNeeded();
        const handle=await page.locator("[data-edge='1']").boundingBox();
        await page.mouse.move(handle.x+5,handle.y+5);await page.mouse.down();await page.mouse.move(handle.x-95,handle.y+5);await page.mouse.up();
        assert.equal((await img.boundingBox()).width,500);
      }
      const replacement=await page.evaluate(()=>{const c=document.createElement("canvas");c.width=180;c.height=90;return c.toDataURL().split(",")[1];});
      await page.locator('.chart-tools input[type=file]').setInputFiles({name:"small.png",mimeType:"image/png",buffer:Buffer.from(replacement,"base64")});
      await page.locator(".chart-tools output").filter({hasText:"Enlarging"}).waitFor({timeout:5000});
      await page.locator("[data-tool=reset]").click();
      assert.equal((await img.boundingBox()).width,180);
      await page.locator("[aria-label='Image width in pixels']").fill("150");
      assert.equal((await img.boundingBox()).width,150);
      await page.locator("button[data-width='200']").click();
      assert.equal((await img.boundingBox()).height,100);
      await page.locator("[data-align=center]").click();
      await page.locator("#tplSave").click();
      await page.waitForFunction(()=>document.querySelector("#tplSave")?.textContent==="Saved");
      assert.equal(template.images[0].displayWidth,200);
      assert.equal(template.images[0].alignment,"center");
      await page.evaluate(()=>window.EmailComposer.open([{crd:"123",name:"Dana",email:"dana@example.test"}]));
      await page.locator("#sharedBodyEditor img").waitFor();
      data.messages[0].inlineImages=template.images;
      data.messages[0].bodyText="Test {{image:test}}\n\nBelow the first chart";
      data.messages[0].bodyRichHtml="";
      data.messages[0].bodyHtml=core.renderBody("Test {{image:test}}","",null,null,template.images).bodyHtml;
      await page.evaluate(id=>window.EmailComposer.openBatch(id),batchId);
      await page.locator('.mail-steps [data-stage="1"]').click();
      await page.locator("#emailOneBodyEditor img").waitFor({timeout:5000});
      await select(page,"emailOneBody","Below the first chart");
      await page.locator(".email-individual [data-format=foreColor][aria-label=Blue]").click();
      assert.ok(await page.locator("#emailOneBodyEditor").evaluate(el=>{
        const range=getSelection().getRangeAt(0);
        return !range.intersectsNode(el.querySelector(".mail-chart")) &&
          [...el.querySelectorAll("span")].some(s=>s.textContent==="Below the first chart"&&s.style.color);
      }),"Formatting the next paragraph must leave the chart outside the selection");
      assert.match(await page.locator("#emailOneBody").inputValue(),/\{\{image:test\}\}/);
      assert.doesNotMatch(await page.locator("#emailOneBody").evaluate(el=>el._richHtml),/img src|template_image/);
      assert.equal(await page.locator(".email-preview img[width='200']").count(),1);
      if(viewport.width===1440){
        data.messages=Array.from({length:165},(_,i)=>({...data.messages[0],id:"recipient-"+i,
          recipientName:"Advisor "+i,recipientEmail:"advisor"+i+"@example.test",reviewed:false}));
        await page.evaluate(id=>window.EmailComposer.openBatch(id),batchId);
        const focused=()=>page.evaluate(()=>document.activeElement?.dataset.index);
        const first=await focused();
        assert.equal(first,"0","ArrowDown works immediately on entry");
        for(let i=1;i<=164;i++){
          await page.keyboard.press("ArrowDown");
          if(i===20||i===100)await page.waitForTimeout(350);
          assert.equal(await focused(),String(i),"Focus lost at recipient "+(i+1));
        }
        assert.equal(await page.locator(".email-jump li.on").evaluate(el=>el.getBoundingClientRect().bottom<=el.closest(".email-jump").getBoundingClientRect().bottom+1),true);
        const scroll=await page.locator(".email-jump").evaluate(el=>el.scrollTop);
        await page.keyboard.press("ArrowUp");
        assert.equal(await focused(),"163");
        assert.equal(await page.locator(".email-jump").evaluate(el=>el.scrollTop),scroll);
        await page.locator("#emailOneBodyEditor").focus();
        await page.keyboard.press("ArrowDown");
        assert.equal(await page.evaluate(()=>document.activeElement.id),"emailOneBodyEditor");
        assert.equal(await page.locator(".email-jump li.on [data-email=pick]").getAttribute("data-index"),"163");
        await page.locator(".mail-next .inspect-count").first().click();
        await page.locator(".recipient-group").waitFor();
        assert.equal(await page.locator(".recipient-group li").count(),165);
        await page.locator(".recipient-group button").click();
        console.log("PASS 165 recipients with inline charts and delayed read acknowledgements");
      }
      // A failed write must leave the actual form and the draft intact.
      template.published=false;
      await page.evaluate(()=>window.EmailComposer.openAdmin("templates"));
      await page.locator("#templateVisibility").selectOption("held");
      await page.locator('[data-email="tpl-edit"]').first().click();
      await page.locator("#tplSubject").fill("Unsaved draft");
      const original=await page.locator("#tplSubject").elementHandle();
      rejectDraft=true;
      await page.locator("#tplSave").click();
      await page.locator(".chart-workspace[inert]").waitFor({state:"attached"});
      await page.locator("#tplStatus").filter({hasText:"Version conflict"}).waitFor();
      assert(await original.evaluate(el=>el.isConnected && el.value==="Unsaved draft"));
      page.once("dialog",d=>d.dismiss());
      await page.locator('[data-email="tpl-back"]').click();
      assert(await page.locator("#tplSubject").isVisible());
      page.once("dialog",d=>d.accept());
      await page.locator('[data-email="tpl-back"]').click();
      await page.reload();
      await page.evaluate(()=>window.EmailComposer.openAdmin("templates"));
      page.once("dialog",d=>d.accept());
      await page.locator('[data-email="tpl-edit"]').first().click();
      assert.equal(await page.locator("#tplSubject").inputValue(),"Unsaved draft");
      rejectDraft=false;
      await page.locator("#tplSave").click();
      await page.waitForFunction(()=>document.querySelector("#tplSave")?.textContent==="Saved");
      page.once("dialog",d=>d.accept());
      await page.locator('[data-email="tpl-test"]').click();
      await page.waitForRequest(r=>r.url().includes("op=test_template"),{timeout:1500}).catch(()=>{});
      const test=requests.find(r=>r.op==="test_template");
      assert(test && test.body.mailbox==="admin@example.test" && !test.body.recipients);
      assert.equal(requests.some(r=>r.op==="publish_template"),false);
      for(const [tool,selector] of [["health",".email-health-rep"],["caps","[data-cap-user]"],["docs",".email-materials"],["templates",".template-library"]]){
        await page.evaluate(t=>window.EmailComposer.openAdmin(t),tool);
        await page.locator(selector).first().waitFor();
        assert(await page.locator("#emailBody").evaluate(n=>n.scrollWidth<=n.clientWidth+1),tool+" overflows");
      }
      assert.equal(requests.filter(r => ["approve", "send", "direct_send"].includes(r.op)).length, 0);
      assert.deepEqual(errors, []);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      console.log(`PASS ${viewport.width}px: selected-text B/I/U/color, save/reopen, common formatting-only edit, override preservation, template save, whole merge token, no sends`);
      await context.close();
    }
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
