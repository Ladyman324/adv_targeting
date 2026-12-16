// Local-only browser smoke test. All APIs are mocked; never contacts Azure/Graph.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const root = path.resolve(__dirname, "..");
const batchId = "11111111-1111-4111-8111-111111111111";
const childId = "22222222-2222-4222-8222-222222222222";
(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_EXECUTABLE });
  try {
    for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
      const context = await browser.newContext({ viewport });
      const page = await context.newPage(), errors = [], requests = [];
      const data = { batch: { id: batchId, name: "Local safety test", status: "partial_failure", mode: "send", recipientCount: 2 },
        messages: [1, 2].map(i => ({ id: "m" + i, recipientName: "Example " + i, recipientEmail: `example${i}@example.test`,
          bodyHtml:"<p>Saved wording</p>",signatureHtml:"<strong>Example signature</strong>",state: "failed", retryEligibility: { reason: "Check Outlook status first." } })) };
      let child,discarded=false;
      page.on("pageerror", e => errors.push(e.message));
      await page.route("**/*", async route => {
        const url = new URL(route.request().url());
        if (url.origin !== "https://email-test.invalid") throw new Error("Unexpected external request");
        if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: '<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/' + (viewport.width < 500 ? 'field.css' : 'style.css') + '"><link rel="stylesheet" href="/email.css"></head><body><script src="/email.js"></script></body></html>' });
        if (["/style.css", "/field.css", "/email.css", "/email.js"].includes(url.pathname)) return route.fulfill({
          contentType: url.pathname.endsWith("js") ? "text/javascript" : "text/css",
          body: fs.readFileSync(path.join(root, "webapp", url.pathname.slice(1)), "utf8") });
        if (url.pathname !== "/api/email") throw new Error("Unexpected path " + url.pathname);
        const op = url.searchParams.get("op"), body = route.request().postDataJSON();
        requests.push({ op, body });
        if(op==="discard_draft"){assert.equal(body.batchId,"draft");discarded=true;return route.fulfill({json:{}});}
        if (op==="batches") {
          const saved={createdUtc:new Date().toISOString(),mode:"send",commonSubject:"Quarterly market commentary",recipientCount:2};
          return route.fulfill({json:{batches:[
            {...saved,id:batchId,status:"canceled",sentCount:1,sourceListName:"Atlanta prospects"},
            {...saved,id:"scheduled",status:"scheduled",sourceListName:"Edward Jones",scheduledForUtc:new Date().toISOString()},
            {...saved,id:"paused",status:"paused",sourceListName:"Paused campaign"},
            {...saved,id:"finished",status:"completed",sentCount:2,sourceListName:"Merrill Lynch",hardBounceCount:1},
            {...saved,id:"outlook",status:"drafts_ready",mode:"draft",sourceListName:"Advisory team"},
            {...saved,id:"draft",mode:"",status:discarded?"canceled":"editing",sourceListName:"Unsent"},
            {...saved,id:"discarded",mode:"",status:"canceled",sourceListName:"Discarded draft"}
          ]}});
        }
        if (op === "catalog") return route.fulfill({ json: { templates: [], documents: [], config: {},
          policy: { directSendAvailable: true }, limits: {}, connection: { connected: true, profile: {} } } });
        if (op === "batch" && url.searchParams.get("id") === childId) return route.fulfill({ json: child });
        if (op === "update_message" && body.batchId === childId) {
          child.messages[0].reviewed = true; return route.fulfill({ json: child });
        }
        if (op === "prepare_retry") {
          assert.equal(body.confirmNotSentElsewhere, true);
          assert.deepEqual(body.messageIds, ["m1"]);
          child = { batch: { id: childId, name: "Retry review", status: "editing", mode: "", recipientCount: 1,
            attachmentIds: [], warningMessage: "Prepared for retry. Nothing has been sent." },
            messages: [{ id: "new1", state: "editing", recipientEmail: "example1@example.test",
              recipientName: "Example 1", subject: "Preserved subject", bodyText: "Preserved wording",
              bodyHtml: "<p>Preserved wording</p>", attachments: [], validation: { errors: [], warnings: [] } }] };
          return route.fulfill({ json: child });
        }
        if(op==="edit_remaining"){
          assert.equal(body.batchId,batchId);
          return route.fulfill({json:{originalCount:2,recipients:[{contactId:"123456",name:"Example 2",email:"example2@example.test"}],
            sourceList:{name:"Remaining · Test",remainingFrom:batchId,size:1}}});
        }
        if (op === "resume") data.batch.status="sending";
        if (op === "check_status") {
          const m = data.messages.find(m => m.id === body.messageId);
          Object.assign(m, { outlookCheckStatus: "draft", outlookCheckedUtc: new Date().toISOString(), retryEligibility: { phase: "draft", reason: "Original draft found; retry preparation." } });
        }
        if (op === "retry_selected") {
          assert.equal(body.confirmNotSentElsewhere, true);
          assert.deepEqual(body.messageIds, ["m1"]);
          data.messages[0].state = "draft_pending";
          data.messages[0].retryEligibility = { reason: "Active work" };
          data.retryResults = [{ messageId: "m1", result: "queued" }];
        }
        if (op === "handled_manually") {
          assert.equal(body.confirmHandledManually, true);
          const m = data.messages.find(m => m.id === body.messageId);
          Object.assign(m, { state: "canceled", handledManuallyUtc: new Date().toISOString(), retryEligibility: { reason: "Handled manually; excluded from sending." } });
        }
        return route.fulfill({ json: data });
      });
      await page.goto("https://email-test.invalid/");
      if (viewport.width>760) {
        await page.evaluate(()=>window.EmailComposer.openHistory());
        const draft=page.locator('.eh-row:has([data-batch="draft"])');
        assert.equal(await page.locator(".eh-row>.batch-discard").count(),2);
        for(const id of ["finished","paused","outlook",batchId])
          assert.equal(await page.locator(`.eh-row:has([data-batch="${id}"]) .batch-discard`).count(),0);
        const discard=draft.getByRole("button",{name:/Discard unsent batch/});
        page.once("dialog",d=>d.dismiss());
        await discard.click();
        assert.equal(discarded,false);
        page.once("dialog",d=>d.accept());
        await discard.click();
        await page.locator(".eh-open").first().waitFor();
        await draft.waitFor({state:"detached"});
        assert.equal(discarded,true);
        assert.equal(await page.locator(".eh-open").count(),5);
        assert.deepEqual(await page.locator(".eh-chip").allTextContents(),["Partially sent","Scheduled","Paused","Fully sent","Outlook drafts"]);
        await page.locator('.eh-tabs [data-kind="attention"]').click();
        assert.equal(await page.locator(".eh-open").count(),3);
        await page.locator('.eh-tools input').fill("atlanta");
        await page.locator(".eh-open").click();
        await page.locator(".eh-people summary").first().waitFor();
        await page.locator('.eh-inspect input').fill("example1@");
        assert.equal(await page.locator(".eh-people summary").count(),1);
        await page.locator(".eh-people summary").click();
        await page.locator(".eh-text").getByText("Example signature").waitFor();
        const download=page.waitForEvent("download");
        await page.locator("[data-export]").click();
        const csv=fs.readFileSync(await (await download).path(),"utf8");
        assert(csv.includes("example1@")&&!csv.includes("example2@"));
        assert(requests.every(r=>["batches","batch","discard_draft"].includes(r.op)));
        await page.locator("[data-check]").click();
        await page.locator(".email-review-table").waitFor();
        assert.equal(await page.locator(".email-review-table input:checked").count(),0);
        await page.locator('[data-email="close"]').click();
      }
      await page.evaluate(id => window.EmailComposer.openBatch(id), batchId);
      await page.getByRole("button", { name: "Check status & retry", exact: true }).click();
      await page.getByRole("button", { name: "Retry selected", exact: true }).click();
      assert.equal(requests.filter(r => r.op === "retry_selected").length, 0);
      await page.locator('input[value="m1"]').check();
      await page.getByRole("button", { name: "Check sent status", exact: true }).click();
      await page.getByRole("status").filter({ hasText: "No emails were sent" }).waitFor();
      assert.equal(requests.filter(r => r.op === "retry_selected").length, 0);
      page.once("dialog", dialog => dialog.dismiss());
      await page.getByRole("button", { name: "Retry selected", exact: true }).click();
      assert.equal(requests.filter(r => r.op === "retry_selected").length, 0);
      page.once("dialog", dialog => dialog.accept());
      await page.getByRole("button", { name: "Retry selected", exact: true }).click();
      await page.getByRole("status").filter({ hasText: "1 accepted for retry" }).waitFor();
      assert.equal(requests.filter(r => r.op === "retry_selected").length, 1);
      await page.locator('input[value="m2"]').check();
      page.once("dialog", dialog => dialog.accept());
      await page.getByRole("button", { name: "Already sent manually", exact: true }).click();
      await page.getByRole("status").filter({ hasText: "Marked messages" }).waitFor();
      assert.match(await page.locator(".email-review-table").innerText(), /Handled manually/);
      assert.deepEqual(errors, []);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      assert.equal(overflow, false, "table scroll must not overflow the page");
      await page.locator('input[value="m2"]').uncheck();
      await page.locator('input[value="m1"]').check();
      page.once("dialog", dialog => dialog.dismiss());
      await page.getByRole("button", { name: "Prepare selected for retry", exact: true }).click();
      assert.equal(requests.filter(r => r.op === "prepare_retry").length, 0);
      page.once("dialog", dialog => dialog.accept());
      await page.getByRole("button", { name: "Prepare selected for retry", exact: true }).click();
      await page.locator("#emailOneBodyEditor").filter({ hasText: "Preserved wording" }).waitFor();
      if(await page.locator(".mail-next:visible").count()) await page.locator(".mail-next button.primary").click();
      await page.locator(".email-rendered").filter({ hasText: "Preserved wording" }).waitFor({ timeout: 10000 })
        .catch(async error => { console.error(await page.locator("body").innerText(), errors, requests.map(r => r.op)); throw error; });
      assert.equal(requests.filter(r => r.op === "prepare_retry").length, 1);
      assert.equal(requests.filter(r => r.op === "approve").length, 0);
      assert.equal(requests.filter(r => r.op === "retry_selected").length, 1, "preparation must not queue retry");
      assert.ok(requests.some(r => r.op === "capacity_plan" && r.body.batchId === childId));
      assert.equal(await page.evaluate(() => new URL(location.href).searchParams.get("emailBatch")), childId);
      data.batch.status="paused";
      data.batch.pauseReason="bounces";
      data.batch.approvedUtc=new Date().toISOString();
      data.batch.warningMessage="Review these addresses before resuming.";
      data.messages[0].state="sent";
      data.messages[0].bounceKind="hard";
      data.messages[1].state="send_scheduled";
      await page.evaluate(id=>window.EmailComposer.openBatch(id),batchId);
      await page.getByText("Sending paused · 1 of 2 submitted").waitFor();
      assert.match(await page.locator(".email-pager-who").innerText(),/Hard bounce/);
      await page.getByRole("button",{name:"Review 1 bounced address"}).click();
      await page.locator(".recipient-group").getByText("example1@example.test",{exact:false}).waitFor();
      assert.equal(await page.locator(".recipient-group li").count(),1);
      await page.locator(".recipient-group button").click();
      page.once("dialog",d=>d.dismiss());
      await page.getByRole("button",{name:"Resume remaining"}).click();
      assert.equal(requests.filter(r=>r.op==="resume").length,0);
      page.once("dialog",d=>d.accept());
      await page.getByRole("button",{name:"Resume remaining"}).click();
      await page.getByRole("button",{name:"Pause remaining"}).waitFor();
      assert.equal(requests.find(r=>r.op==="resume").body.reviewedHardBounces,1);
      page.once("dialog",d=>d.accept());
      await page.getByRole("button",{name:"Edit remaining"}).click();
      await page.locator("#emailKeptCount").waitFor({state:"attached",timeout:5000});
      assert.equal(await page.locator("#emailKeptCount").textContent(),"1");
      assert.equal(requests.filter(r=>r.op==="edit_remaining").length,1);
      assert.equal(requests.filter(r=>["approve","create_batch","cancel"].includes(r.op)).length,0);
      assert.deepEqual(errors, []);
      console.log(`PASS ${viewport.width}px: selection, check-only, confirmation, selective retry, manual handling, prepare unapproved review, layout`);
      await context.close();
    }
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
