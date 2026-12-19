// Uses the real composer UI with mocked recipient, attachment and draft APIs.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const web = path.join(__dirname, "../webapp");
const origin = "https://preparation-test.invalid";
const contacts = Array.from({ length: 9 }, (_, i) => ({
  crd: String(100 + i), name: "Advisor " + (i + 1),
  email: "person" + i + "@" + (i % 8) + ".example.test", firstName: "Advisor", lastName: "Test",
}));
const template = { id: "intro", name: "Introduction", subject: "Visit [[city]]", bodyText: "Hello {{first_name}} in [[city]]",
  requiredMaterialFamilyIds: ["commentary"], requiredDocumentIds: [] };
const doc = { id: "series-june", familyId: "commentary", familyName: "Quarterly commentary",
  name: "June commentary", periodKind: "quarter", periodKey: "2026-Q2", asOfDate: "2026-06-30",
  channel: "generic", approved: true };
const documents = [doc, { ...doc, id: "ms-march", channel: "mswm", name: "March commentary",
  periodKey: "2026-Q1", asOfDate: "2026-03-31" }];
for(const kind of ["fact-sheet","presentation"])for(const s of ["acv","lcv"]){
  const id="eic-"+s+"-"+kind;
  documents.push({...doc,id,familyId:id,familyName:id});
}
const materialSeries=documents.map(require("../api/shared/email-materials").seriesDocument);
const materialAvailability = require("../api/shared/email-materials")
  .materialAvailability(documents, Date.UTC(2026, 7, 10));

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_EXECUTABLE });
  try {
    for (const [width,field] of [[1440,false],[390,false],[390,true]]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      page.setDefaultTimeout(10000);
      const calls = [], errors = [], dialogs = [];
      let missing = 4, failSave = false, batch;
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("dialog", async (dialog) => { if(dialog.message().startsWith("Copy these teammates on your future"))return dialog.accept(); dialogs.push(dialog.message()); await dialog.dismiss(); });
      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        assert.equal(url.origin, origin);
        if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body:
          '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/'+(field?"field":"style")+'.css"><link rel="stylesheet" href="/email.css"><body><button id="workQueueBtn"></button><script src="/email.js"></script>' });
        if (["/email.js", "/email.css", "/style.css","/field.css"].includes(url.pathname))
          return route.fulfill({ contentType: url.pathname.endsWith(".js") ? "application/javascript" : "text/css",
            body: fs.readFileSync(path.join(web, url.pathname.slice(1))) });
        const input = route.request().postDataJSON();
        if (url.pathname === "/api/queue") {
          if (route.request().method() === "PATCH") {
            calls.push({ op: "remove_from_list", input });
            return route.fulfill({ json: { id: "rotation", removed: true, items: [] } });
          }
          assert.equal(route.request().method(), "PUT");
          calls.push({ op: "save_list", input });
          return failSave
            ? route.fulfill({ status: 503, json: { error: "Lists are unavailable." } })
            : route.fulfill({ json: { items: input.items } });
        }
        assert.equal(url.pathname, "/api/email");
        const op = url.searchParams.get("op");
        calls.push({ op, input });
        if (op === "notifications") return route.fulfill({json:{items:[
          {id:"pause",group:"Attention",kind:"batch",batchId:"paused",reason:"batch_delivery_warning",reasonLabel:"Email batch paused"},
          {id:"sync",group:"Attention",reason:"mailbox_sync_failed",reasonLabel:"Mailbox unavailable"},
          {id:"a",batchId:"a",group:"Due",batchName:"Reminder",reasonLabel:"Follow-up due"},
          {id:"b",batchId:"b",group:"Ready",batchName:"Ready list",reasonLabel:"Two ready"}]}});
        if (op === "notification_preference") return route.fulfill({json:{ok:true}});
        if (op === "catalog") return route.fulfill({ json: { signatureHtml:"<strong>Sample sender</strong>",templates: [template], documents, materialSeries, materialAvailability,
          connection: { connected: true, mailbox: "rep@example.test", profile: {} }, limits: {dailyExternalLimit:50}, policy: {directSendAvailable:true}, isAdmin: true } });
        if (op === "daily_caps") return route.fulfill({ json: {
          defaultLimit: 50, maxLimit: 300, defaultIntervalSeconds: 10, maxIntervalSeconds: 300,
          reps: Array.from({ length: 16 }, (_, i) => ({ userId: String(i), mailbox: "rep" + i + "@example.test",
            limit: 50, intervalSeconds: 10 })),
        } });
        if (op === "set_daily_cap") return route.fulfill({ json: { limit: input.limit, override: input.limit } });
        if (op === "set_mailbox_interval") return input.seconds === 37
          ? route.fulfill({ status: 503, json: { error: "Pacing could not be saved." } })
          : route.fulfill({ json: { seconds: input.seconds, override: input.seconds } });
        if (op === "check_recipients")
          return route.fulfill({ json: { checkedCount: 9, eligibleCount: 9, excluded: [] } });
        if (op === "preview_materials") {
          const rows = input.recipients.map((r, i) => ({
            contactId: r.contactId, email: r.email, name: r.name, channel: ["rj","rj","rj","ubs","mswm","rj"][i]||"generic", signature: "material-" + i,
            ...(i===3?{commentary:{choice:"both",reason:"Team holdings"}}:{}),
            documents: i < missing ? [] : [{ ...doc, periodKey: i === missing ? "2026-Q1" : "2026-Q2" }],
            unavailable: i < missing ? [{ familyId: "commentary", reason: "Commentary is unavailable for this platform." }] : [],
            older: i === missing,
          }));
          return route.fulfill({ json: { rows, unavailableCount: missing, olderCount: 1 } });
        }
        if (op === "create_batch") {
          const messages = input.recipients.map((r, i) => ({ id: String(i), recipientName: r.name,
            recipientEmail: r.email, subject: "Visit Nashville", bodyText: "Hello in Nashville", bodyHtml: "<p>Hello</p>", signatureHtml:"<strong>Saved sender</strong>",
            state: "editing", reviewed: true, attachments: [], validation: { errors: [], warnings: [] } }));
          batch = { batch: { id: "test-batch", name: "Preview", status: "editing",
            recipientCount: messages.length, externalCount: messages.length, commonSubject: "Example",
            commonBodyText: "Hello", heldCount:input.held?.length, attachmentIds: [], attachmentSummary:[], commonRevision: 1 }, messages, approvedText: template };
          if(messages[4])messages[4].teammatesAvailable=[{name:"Batch Mate",email:messages[1].recipientEmail},
            ...Array.from({length:20},(_,i)=>({name:"Person "+i,email:"mate"+i+"@example.test"}))];
          messages[0].contactId="12345";
          messages[0].commentaryReason="Individual holdings";
          messages[0].materialStrategies=["acv"];
          messages[0].teammatesAvailable=[{name:"Dana Adams",email:"dana@example.test"},{name:"Lee Patel",email:"lee@example.test"}];
          return route.fulfill({json:batch});
        }
        if(op==="advisor_cc_search"){
          const m=batch.messages.find(x=>x.id===input.messageId);
          const people=(m.teammatesAvailable||[]).map(t=>({...t,teammate:true,same:true}));
          const nearby={name:"Dane Allen",email:"dane@example.test",crd:"992",same:true,sameBuilding:true,associate:true,linked:true};
          const copies=m.teammateCcCrds?.includes("992")?[nearby]:[];
          if(input.query==="Dane"||copies.length)people.push(nearby);
          if(input.query==="Other")people.push({crd:"991",name:"Other Advisor",email:"other@example.test",firm:"Other Firm",same:false});
          return route.fulfill({json:{teamName:"Example Group",copies,people:people.filter(t=>t.name.toLowerCase().includes(input.query.toLowerCase()))}});
        }
        if(op==="update_message_cc"){
          if(input.saveDefault)return route.fulfill({json:{saved:input.teammates.length}});
          const m=batch.messages.find(m=>m.id===input.messageId);
          await new Promise(resolve=>setTimeout(resolve,125));
          m.cc=m.teammateCc=input.teammates.map(t=>t.email||t);
          m.teammateCcCrds=input.teammates.map(t=>t.crd).filter(Boolean);
          batch.messages=batch.messages.filter(x=>!m.cc.includes(x.recipientEmail));
          batch.batch.recipientCount=batch.messages.length;
          return route.fulfill({json:batch});
        }
        if (op === "capacity_plan") return route.fulfill({ json: { deliveryPlan: { fit:true,hash:"fixture",externalUnits:5,days:[{day:"2027-02-03",units:5,messageCount:5}] } } });
        if (op === "lint_template") return route.fulfill({ json: { ok: true, errors: [], warnings: [] } });
        throw new Error("Unexpected operation " + op);
      });
      await page.goto(origin);
      if(field)await page.evaluate(()=>document.body.classList.add("field-app"));
      await page.locator("#workQueueBtn").click();
      await page.locator('.campaign-inbox [data-group=Attention]').click();
      await page.getByRole("button",{name:"Review paused batch"}).waitFor();
      assert.equal(await page.locator(".campaign-inbox [data-inbox=later],.campaign-inbox [data-inbox=dismiss]").count(),0);
      await page.locator('.campaign-inbox [data-group=Sync]').click();
      await page.locator(".campaign-inbox").getByText("Mailbox unavailable").waitFor();
      assert.equal(await page.locator(".campaign-inbox [data-inbox=dismiss]").count(),0);
      await page.locator('.campaign-inbox [data-group=Ready]').click();
      await page.locator(".campaign-inbox").getByText("Ready list").waitFor();
      await page.locator(".campaign-inbox").getByText("Tomorrow").click();
      await page.locator(".campaign-inbox").getByText("Later 1").waitFor();
      assert.equal(calls.find(c=>c.op==="notification_preference").input.id,"b");
      if(field){
        const close=page.locator(".campaign-inbox [data-inbox=close]");
        const top=(await close.boundingBox()).y;
        await page.locator(".campaign-inbox main").evaluate(el=>{
          el.append(...Array.from({length:30},()=>{
            const row=document.createElement("article");row.textContent="Test notification";return row;
          }));
          el.scrollTop=el.scrollHeight;
        });
        assert.ok(top>=10 && (await close.boundingBox()).y===top);
      }
      await page.locator(".campaign-inbox [data-inbox=close]").click();
      await page.locator(".campaign-inbox").waitFor({state:"hidden"});
      const pick = async (allExcluded = false) => page.evaluate(({ contacts, allExcluded }) => {
        const selected = allExcluded ? [] : contacts;
        selected.sourceList = { id: "rotation", name: "Rotation" };
        selected.eligibilitySummary = { excluded: 1,
          excludedContacts: [{ crd: "999", name: "Needs Review", reasonCode: "email" }] };
        return EmailComposer.open(selected);
      }, { contacts, allExcluded });
      const review = page.locator("#emailPreparationReview");
      const reviewButton = page.getByRole("button", { name: "Review recipients" });
      await pick();
      await reviewButton.click();
      await page.locator(".platform-summary").getByText(/4 current · 1 older · 4 unavailable · 1 excluded/).waitFor();
      assert.equal(await review.isVisible(),false);
      assert.deepEqual(await page.locator(".platform-count").allTextContents(),["3","0","1","4","1"]);
      const mixed=page.locator('.email-attachment-chip[data-platform="rj"]');
      assert.equal(await mixed.getAttribute("data-status"),"partial");
      await mixed.click();
      const breakdown=page.locator(".edition-popover");
      await breakdown.getByText("Unavailable · 3",{exact:true}).waitFor();
      await breakdown.getByText("Current · 1",{exact:true}).waitFor();
      assert.equal(await breakdown.locator("li").count(),4);
      await breakdown.getByText("Advisor 6",{exact:true}).waitFor();
      await breakdown.getByRole("button",{name:"Done"}).click();
      const changeDomain=()=>page.locator('[data-email="dom-toggle"][data-domain="7.example.test"]').evaluate(el=>el.click());
      await page.locator(".mail-signature:visible").getByText("Sample sender").first().waitFor();
      await changeDomain();
      await page.locator(".platform-summary").getByText(/3 current · 1 older · 4 unavailable/).waitFor();
      assert.deepEqual(await page.locator(".platform-count").allTextContents(),["2","0","1","4","1"]);
      await changeDomain();
      await page.locator(".platform-summary").getByText(/4 current · 1 older · 4 unavailable/).waitFor();
      await page.locator("[data-field=city]").fill("Nashville");
      assert.equal(await page.locator("#sharedSubject").inputValue(),"Visit Nashville");
      assert.match(await page.locator("#sharedBodyEditor").innerText(),/Nashville/);
      const readiness = page.locator("#emailTemplateReadiness");
      const chips = readiness.locator(".email-attachment-chip");
      assert.ok(await chips.first().isVisible());
      assert.equal(await chips.count(), 5);
      assert.equal(await chips.nth(0).getAttribute("data-status"), "current");
      assert.equal(await chips.nth(2).getAttribute("data-status"), "older");
      assert.equal(await chips.nth(4).getAttribute("data-status"), "unavailable");
      assert.equal(await chips.first().evaluate(el=>getComputedStyle(el).backgroundColor),"rgba(0, 0, 0, 0)");
      for(const kind of ["fact-sheet","presentation"]){
        assert.equal(await page.locator('.email-material-row [data-family="eic-'+kind+'"]').count(),1);
        assert.equal(await page.locator('.email-material-row [data-family="eic-acv-'+kind+'"]').count(),0);
      }
      const matrix=page.locator(".email-material-row").first();
      const selected=await matrix.locator("input").isChecked();
      const columns=page.locator(".paper-columns span");
      for(let i=0;i<5;i++){
        const cell=await matrix.locator(".email-attachment-chip").nth(i).boundingBox();
        const heading=await columns.nth(i+1).boundingBox();
        assert.ok(Math.abs(cell.x+cell.width/2-heading.x-heading.width/2)<3,"status column alignment");
      }
      for(const status of [chips.nth(2),matrix.locator(".email-attachment-chip").nth(2)]){
        await status.click();
        const dialog=page.getByRole("dialog",{name:/Morgan Stanley/});
        await dialog.getByText(/2026-Q1/).first().waitFor();
        await dialog.getByRole("button",{name:"Done"}).click();
      }
      assert.equal(await matrix.locator("input").isChecked(),selected);
      await readiness.getByText("Selected attachment versions and dates").click();
      await readiness.getByText("June commentary - 2026-Q2 / 2026-06-30").waitFor();
      assert.match(await page.locator(".email-material-row .email-attachment-chip").nth(2).getAttribute("title"),/2026-Q1/);
      await review.getByRole("button",{name:/Personalize 5 emails/}).waitFor();
      await review.locator(".ubs-summary summary").waitFor({timeout:3000});
      assert.equal(await review.locator(".paper-breakdown").isVisible(),false);
      await review.locator(".recipient-summary").getByText("4 held").click();
      assert.equal(await page.locator(".recipient-group li").count(),4);
      await page.locator(".recipient-group button").click();
      await review.locator(".recipient-summary").getByText("1 older").click();
      assert.equal(await page.locator(".recipient-group li").count(),1);
      await page.locator(".recipient-group button").click();
      assert.equal(await page.locator("#sharedBodyEditor [data-token]").first().innerText(),"{First name}");
      if(field){
        assert.ok((await page.getByLabel("Choose template").boundingBox()).height>=44);
        const scroller=page.locator("#emailBody");
        const sticky=async(selector)=>{
          const el=page.locator(selector);
          await el.evaluate(node=>{
            const body=document.getElementById("emailBody");
            body.scrollTop+=node.getBoundingClientRect().top-body.getBoundingClientRect().top+220;
          });
          await page.waitForFunction(sel=>Math.abs(document.querySelector(sel).getBoundingClientRect().top-
            document.getElementById("emailBody").getBoundingClientRect().top)<2,selector);
        };
        await page.locator("#sharedBodyEditor").evaluate(el=>el.style.minHeight="1600px");
        assert.equal(await page.locator("#sharedBodyEditor").evaluate(el=>getComputedStyle(el).overflowY),"visible");
        await sticky("#emailSetupPreview .email-rich-toolbar");
        await scroller.evaluate(el=>el.scrollTop=0);
        await review.getByLabel(/Include 1 recipient with older/).uncheck();
        await review.getByText(/alert you in Notifications → Ready when current/).waitFor();
        await review.getByRole("button",{name:/Personalize 4 emails/}).click();
        await page.locator(".field-recipient").waitFor();
        const created=calls.find(c=>c.op==="create_batch").input;
        assert.equal(created.waitForCurrent,true);
        assert.equal(created.held.length,5);
        assert.equal(created.recipients.length,4);
        await page.locator(".email-individual .mail-signature").getByText("Saved sender").waitFor();
        await page.locator(".email-individual .ubs-line select").waitFor({timeout:3000});
        await page.locator("#emailOneBodyEditor").evaluate(el=>el.style.minHeight="1600px");
        await sticky(".email-pager");
        const subjectOffset=()=>page.locator("#emailOneSubject").evaluate(el=>{
          const scroller=document.getElementById("emailBody");
          return Math.round(el.getBoundingClientRect().top+scroller.scrollTop);
        });
        const originalTop=await subjectOffset();
        assert.equal(await page.locator(".field-recipient-status .email-fine").count(),1);
        assert.equal(await page.locator(".field-recipient-status .email-drop").textContent(),"Remove");
        const pager=page.locator(".email-pager");
        const next=pager.getByRole("button",{name:"Next recipient"});
        assert.ok((await next.boundingBox()).width>=44);
        await next.click();
        await pager.getByText(created.recipients[1].email,{exact:true}).waitFor();
        await pager.getByText(created.recipients[1].name,{exact:true}).waitFor();
        assert.equal(await subjectOffset(),originalTop,"Changing recipient moved the subject");
        await pager.getByRole("button",{name:"Previous recipient"}).click();
        await pager.getByText(created.recipients[0].email,{exact:true}).waitFor();
        await page.locator(".paper-team").click();
        const sheet=page.locator(".field-mate-sheet[open]");
        await sheet.getByRole("checkbox",{name:/Dana Adams/}).check();
        await page.waitForFunction(()=>!document.querySelector(".mate-tools span")?.textContent.includes("Saving"));
        await sheet.getByRole("button",{name:"Done"}).click();
        await page.locator(".paper-cc").getByText("Dana Adams").waitFor();
        assert.equal(await subjectOffset(),originalTop,"Adding a CC moved the subject");
        assert.equal(await page.locator('[data-email="approve-send"]').isVisible(),false);
        await page.locator(".field-step").click();
        await page.locator(".email-preview").waitFor();
        await page.locator('[data-email="approve-send"]').click();
        const approval=page.locator("#emailApprovalBack");
        await approval.getByText("Last planned day").waitFor();
        await approval.getByText("Held separately").waitFor();
        assert.equal(await approval.locator(".email-approval-plan i").evaluate(el=>el.style.getPropertyValue("--used")),"10%");
        await approval.locator('[data-email="approval-cancel"]').first().click();
        assert.equal(calls.some(row=>row.op==="approve"),false);
        await page.locator(".field-step").click();
        await page.locator(".field-recipient").waitFor();
        assert.deepEqual(errors,[]);
        console.log("PASS Field private holds, teammate bottom sheet and review step");
        await page.close();
        continue;
      }
      await page.locator(".email-summary .paper-review").click();
      await reviewButton.waitFor({ state: "hidden" });
      await review.getByRole("heading", { name: "10 contacts selected" }).waitFor();
      await review.getByText("1 need contact review").click();
      await review.getByText("Needs Review", { exact: true }).waitFor();
      await review.getByText("4 waiting for approved material").click();
      await review.locator(".paper-breakdown").getByText("Commentary is unavailable for this platform.").first().waitFor();
      await review.getByRole("button", { name: /Personalize 5 emails/ }).waitFor();
      await review.getByText("Ready recipients by email domain").click();
      await review.getByText("4.example.test", { exact: false }).last().waitFor();
      await review.getByLabel(/Include 1 recipient with older/).uncheck();
      await review.getByText(/alert you in Notifications → Ready when current/).waitFor();
      await review.getByRole("button", { name: /Personalize 4 emails/ }).waitFor();
      assert.equal(calls.some((item) => item.op === "save_list" || item.op === "create_batch"), false);
      // A changed server result must be shown before any list or draft is saved.
      missing = 3;
      await review.getByRole("button", { name: /Personalize 4 emails/ }).click();
      await page.getByText("The results changed.", { exact: false }).waitFor();
      await review.getByRole("button", { name: /Personalize 5 emails/ }).waitFor();
      assert.equal(calls.some((item) => item.op === "save_list" || item.op === "create_batch"), false);

      // A change to attachments invalidates the selection while keeping the user's choices.
      const material = page.locator('.email-family[value="commentary"]');
      await material.uncheck();
      assert.equal(await page.locator(".platform-count").count(),0);
      await review.waitFor({ state: "hidden" });
      await material.check();
      missing = 4;
      await review.getByRole("button",{name:/Personalize 4 emails/}).waitFor();
      await review.getByLabel(/Include 1 recipient with older/).check();
      await review.getByRole("button", { name: /Personalize 5 emails/ }).click();
      await page.getByText("4 waiting for materials.",{exact:false}).waitFor();
      await page.locator(".email-individual .mail-signature").getByText("Saved sender").waitFor();
      const writeOps = calls.filter((item) => ["save_list", "create_batch"].includes(item.op));
      assert.deepEqual(writeOps.map((item) => item.op), ["create_batch"]);
      assert.equal(writeOps[0].input.fieldValues.city,"Nashville");
      assert.equal(await page.evaluate(()=>document.activeElement?.dataset.index),"0");
      const headerPositions = () => page.locator(".mail-paper .paper-to").evaluate(to => {
        const paper = to.closest(".mail-paper");
        return [to.getBoundingClientRect().height, ...["label.paper-row",".email-rich-toolbar"]
          .map(selector => paper.querySelector(selector).getBoundingClientRect().top)];
      });
      const withTeammate = await headerPositions();
      await page.keyboard.press("ArrowDown");
      await page.locator('[data-email="pick"][data-index="1"]').locator("..").filter({has:page.locator("button")}).waitFor();
      assert.equal(await page.locator(".email-jump li.on [data-email=pick]").getAttribute("data-index"),"1");
      await page.locator(".paper-to small").waitFor();
      assert.deepEqual(await headerPositions(), withTeammate, "Teammate availability must not move the message");
      await page.locator('.email-jump [data-index="2"]').click();
      await page.waitForFunction(()=>document.activeElement?.dataset.index==="2");
      await page.keyboard.press("ArrowDown");
      await page.locator('.email-jump li.on [data-index="3"]').waitFor();
      await page.locator(".paper-to").getByText("No eligible teammates").waitFor();
      await page.locator('.email-jump [data-index="0"]').click();
      await page.getByRole("button",{name:"+ Add CC"}).click();
      await page.evaluate(()=>window.ActQuality={associate:(id,team)=>{window.testAssociate=[id,team];}});
      const advisorQuery=page.getByRole("searchbox",{name:"Search advisors or firms"});
      await advisorQuery.fill("Other");
      await page.getByRole("checkbox",{name:/Other Advisor/}).click();
      assert.match(dialogs.pop(),/Other Firm/);
      assert.equal(await page.getByRole("checkbox",{name:/Other Advisor/}).isChecked(),false);
      await advisorQuery.fill("Dane");
      await page.getByText("Same firm & same building",{exact:true}).waitFor();
      await page.getByRole("checkbox",{name:/Dane Allen/}).check();
      await page.locator(".paper-cc").getByText("Dane Allen").waitFor();
      await page.waitForFunction(()=>!document.querySelector(".mate-tools span").textContent.includes("Saving"));
      await page.locator(".paper-team").click();
      assert.equal(await page.locator(".email-mates-list").isVisible(),false);
      await page.getByRole("button",{name:"+ Add as teammate"}).click();
      assert.deepEqual(await page.evaluate(()=>window.testAssociate),["992","Example Group"]);
      await page.getByRole("button",{name:"Edit CC"}).click();
      await page.getByRole("checkbox",{name:/Dane Allen/}).uncheck();
      await page.locator(".paper-cc").waitFor({state:"hidden"});
      await page.waitForFunction(()=>!document.querySelector(".mate-tools span").textContent.includes("Saving"));
      assert.deepEqual(calls.filter(c=>c.op==="update_message_cc").map(c=>c.input.teammates),[[{email:"dane@example.test",crd:"992"}],[]]);
      await advisorQuery.fill("");
      const settled=async()=>page.waitForFunction(()=>!document.querySelector(".mate-tools span")?.textContent.includes("Saving"));
      await settled();
      await page.getByRole("button",{name:"Add all (2)"}).click();
      await settled();
      assert.equal(await page.locator(".paper-cc button").count(),2);
      await page.locator(".paper-team").click();
      await page.getByRole("button",{name:"Remove Lee Patel from Cc"}).click();
      await settled();
      assert.deepEqual(batch.messages[0].teammateCc,["dana@example.test"]);
      await page.locator(".paper-team").click();
      await page.getByRole("button",{name:"Remember these Ccs"}).click();
      await page.getByText("Saved for future eligible batches. No send needed.").waitFor();
      assert.deepEqual(calls.find(c=>c.input?.saveDefault)?.input.teammates,["dana@example.test"]);
      await page.locator(".paper-team").click();
      await page.locator('.email-jump [data-index="4"]').click();
      await page.locator(".paper-team").click();
      const options=page.locator(".email-mates-list");
      assert.equal(await page.locator(".mate-tools button").isVisible(),false);
      await options.evaluate(el=>el.scrollTop=el.scrollHeight);
      const offset=await options.evaluate(el=>el.scrollTop);
      assert.ok(offset>0);
      await page.getByLabel(/Person 18/).check();
      await page.getByLabel(/Person 19/).check();
      await settled();
      assert.equal(await options.evaluate(el=>el.scrollTop),offset);
      assert.equal(await page.locator(".paper-cc button").count(),2);
      const filter=page.getByRole("searchbox",{name:"Search advisors or firms"});
      await filter.fill("batch mate");
      const clash=page.getByLabel(/Batch Mate/);
      await clash.click();
      assert.equal(await clash.isChecked(),false);
      assert.match(dialogs.pop(),/removes their separate/);
      await page.evaluate(()=>window.confirm=()=>true);
      await clash.check();
      await settled();
      assert.equal(await filter.inputValue(),"batch mate");
      assert.equal(await page.locator(".email-jump [data-email=pick]").count(),4);
      assert.equal(await page.locator(".email-jump li.on [data-email=pick]").getAttribute("data-index"),"3");
      await page.getByRole("button",{name:"Remove Batch Mate from Cc"}).click();
      await settled();
      assert.equal(batch.messages.length,4);
      assert.deepEqual(writeOps[0].input.held.map(row=>row.contactId), ["100","101","102","103"]);
      assert.deepEqual(writeOps[0].input.recipients.map((row) => row.contactId), ["104", "105", "106", "107", "108"]);
      assert.equal(Object.keys(writeOps[0].input.expectedMaterialSignatures).length, 5);

      await page.evaluate(() => {
        window.Dial = {
          removeFromList: async (id, crd) => (await fetch("/api/queue", {
            method: "PATCH", headers: { "content-type": "application/json" },
            body: JSON.stringify({ id, crd, operation: "remove" }),
          })).json(),
        };
        window.confirm = (message) => (window.removePrompt = message, true);
      });
      await pick(true);
      await review.getByText("0 ready to prepare").waitFor();
      assert.equal(await review.getByRole("button", { name: /^Prepare/ }).count(), 0);
      await review.getByText("1 need contact review").click();
      await review.getByRole("button", { name: "Remove from Rotation" }).click();
      await page.getByText('Removed Needs Review from "Rotation".').waitFor();
      assert.equal(await page.evaluate(() => window.removePrompt), 'Remove Needs Review from "Rotation"?');
      assert.deepEqual(calls.find((item) => item.op === "remove_from_list").input,
        { id: "rotation", crd: "999", operation: "remove" });
      await page.evaluate(() => { delete window.Dial; });
      await page.evaluate(() => EmailComposer.openAdmin("caps"));
      const row = page.locator('[data-cap-user="12"]');
      const nextRow = page.locator('[data-cap-user="13"]');
      const getScroll = () => page.locator("#emailBody").evaluate((el) => el.scrollTop);
      await nextRow.getByLabel("Recipients per day").fill("73");
      await row.getByLabel("Recipients per day").fill("80");
      const saveLimit = row.getByRole("button", { name: "Save limit" });
      await saveLimit.scrollIntoViewIfNeeded();
      const limitScroll = await getScroll();
      assert.ok(limitScroll > 0);
      await saveLimit.click();
      await row.getByRole("status").filter({ hasText: "Daily limit saved." }).waitFor();
      assert.equal(await getScroll(), limitScroll);
      assert.equal(await nextRow.getByLabel("Recipients per day").inputValue(), "73");
      assert.equal(await saveLimit.evaluate((button) => button === document.activeElement), true);
      const gap = row.getByLabel("Minimum seconds between sends");
      const savePacing = row.getByRole("button", { name: "Save pacing" });
      await gap.fill("37");
      await savePacing.scrollIntoViewIfNeeded();
      const paceScroll = await getScroll();
      await savePacing.click();
      await row.getByRole("status").filter({ hasText: "Pacing could not be saved." }).waitFor();
      assert.equal(await getScroll(), paceScroll);
      assert.equal(await gap.inputValue(), "37");
      await gap.fill("25");
      await savePacing.click();
      await row.getByRole("status").filter({ hasText: "Minimum sending gap saved." }).waitFor();
      assert.equal(await getScroll(), paceScroll);
      assert.equal(await nextRow.getByLabel("Recipients per day").inputValue(), "73");
      assert.equal(calls.filter(({ op }) => op === "daily_caps").length, 1);
      assert.deepEqual(dialogs, []);
      assert.deepEqual(errors, []);
      console.log("PASS " + width + "px preparation review, stale results, private holds and in-place sending limit saves");
      await page.close();
    }
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
