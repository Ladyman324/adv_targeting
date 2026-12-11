// Local Field browser regression. Every request is intercepted.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const origin = "https://field-fixture.invalid";
const web = path.join(__dirname, "../webapp");
const columns = ["crd", "name", "title", "firm", "city", "state", "phone", "phone_kind",
  "email", "tier", "source", "owner", "ranked", "ranked_year", "team", "team_key", "team_size", "linkedin",
  "working_address", "office", "mobile"];
const title = "Senior Vice President and Managing Director of a Very Long Advisory Practice";
const advisor = ["2612169", "Christopher (Andrew) Harbour", title, "Morgan Stanley", "Atlanta", "GA",
  "4045550101", "direct", "andrew@example.test", "confirmed", "crm", "MK", 1, 2026,
  "Harbour Team", "harbour-team", 2, "https://www.linkedin.com/in/example-advisor",
  "100 Peachtree Street, Suite 200, Atlanta, GA 30309", "100 PEACHTREE STREET|ATLANTA|30309", "4045550103"];
const prospect = ["1234567", "Jane Prospect", "Financial Advisor", "Firm", "Atlanta", "GA"];
const remote = ["2234567", "Avery Faraway", "Advisor", "Remote Advisory", "Seattle", "WA",
  "2065550101", "direct", "avery@example.test", "confirmed", "crm"];
const blocked = ["3234567", "Casey Faraway", "Advisor", "Separated Financial", "Seattle", "WA",
  "2065550102", "direct", "", "confirmed"];
const offscreen = ["4234567", "Zoe Faraway", "Advisor", "Travel Financial", "Denver", "CO",
  "7205550101", "direct", "zoe@example.test", "confirmed"];
const filler = Array.from({ length: 15 }, (_, i) =>
  [String(5500000 + i), "Distant Faraway " + i, "Advisor", "Other Firm", "Seattle", "WA"]);
const nationalHit = (row, cell) => [row[1], row[0], cell, row[4], row[5], ""];
const entry = { advisorCrd: advisor[0], advisorEmail: advisor[8], reason: "reply_followup",
  reasonLabel: "Follow-up needed", actions: ["follow_up", "done", "snooze"] };

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_EXECUTABLE });
  try {
    for (const width of [320, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 750 }, hasTouch: true,
        isMobile: true, colorScheme: "dark", serviceWorkers: "block" });
      page.setDefaultTimeout(8000);
      const errors = [], writes = [], tiles = [], activities = [];
      const history = [
        ["meeting","Allocation discussion","Unique ETF meeting note."],
        ["call","Call ? Connected","Called about the equity strategy."],
        ["email","Email","Sharing updated materials."],
        ["meeting","Portfolio review","Reviewed long-term allocations."],
        ["call","Call ? Voicemail","Left a callback number."],
        ["email","Email","Consolidated follow-up."],
      ].map(([kind,label,note], i) => ({id:"prior-"+i,kind,label,note,source:"Map",by:"Bo Ladyman",
        at:new Date(Date.now()-(i+1)*86400000).toISOString()}));
      let queue = [entry];
      page.on("pageerror", error => errors.push(error.message));
      await page.route("**/*", async route => {
        const request = route.request(), url = new URL(request.url());
        assert.equal(url.origin, origin);
        const json = data => route.fulfill({ json: data });
        if (request.method() === "POST") {
          const payload = request.postDataJSON();
          if (url.pathname === "/api/log" && payload.op === "contact_activity") {
            activities.push(payload);
            const activity = { id: payload.id, kind: payload.activityType, at: new Date().toISOString(),
              by: "fixture@example.test", syncStatus: "written" };
            history.unshift({ id: "activity:" + activity.id, kind: activity.kind, at: activity.at,
              by: activity.by, label: payload.result ? payload.result.replace("-", " ") : "Meeting",
              note: payload.note, products: payload.products, source: "Map" });
            return json({ activity });
          }
          writes.push([url.pathname, payload]);
          if (url.pathname === "/api/email" && payload.op === "reply_state") queue = [];
          return json({ ok: true, added: true });
        }
        switch (url.pathname) {
          case "/.auth/me": return json({ clientPrincipal: { userDetails: "fixture@example.test" } });
          case "/api/health": return json({ configured: true, storageOk: true });
          case "/api/queue": {
            const queues = [{ id:"custom", name:"Atlanta Rotation",
              items:[{crd:advisor[0],name:advisor[1],firm:advisor[3],phone:advisor[6],email:advisor[8]}] },
              { id:"visit", name:"Office Visits", items:[] }];
            const id = url.searchParams.get("id");
            return json(id ? queues.find(row => row.id === id) : {
              defaultId:"custom",lists:queues.map(({id,name,items}) => ({id,name,count:items.length})) });
          }
          case "/api/email": return url.searchParams.get("op") === "queue_work"
            ? json({ count: queue.length, entries: queue }) : json({ reps: [] });
          case "/data/tile_index.json": return json({ columns, cells: ["seattle", "denver"] });
          case "/data/name_index.json": return json({
            columns: ["name", "crd", "cell", "city", "state", "alt"], shards: ["fa"], split: [],
          });
          case "/data/names/fa.json": return json({
            rows: [remote, blocked, ...filler].map(row => nationalHit(row, "seattle"))
              .concat([nationalHit(offscreen, "denver")]),
          });
          case "/data/tiles/seattle.json":
            tiles.push("seattle");
            return json({ rows: [remote, blocked, ...filler] });
          case "/data/tiles/denver.json":
            tiles.push("denver");
            return json({ rows: [offscreen] });
          case "/data/territories.json": return json({ states:{}, national:{} });
          case "/data/act_assets.json": return json({
            advisors: { [advisor[0]]: { acv:1500000, ix:[0] }, "5555421": { lcv:2000000, ix:[1] } },
            accounts: [[1500000,0,0,0,1500000],[0,2000000,0,0,2000000]],
          });
          case "/data/practices/GA.json": return json({
            "harbour-team": { n:"Harbour Team", sz:2, m:[[advisor[0],advisor[1],"GA"],["5555421","Alex Advisor","GA"]] },
          });
          case "/api/contact-address":
            if (url.searchParams.get("crd") === remote[0]) return json({ status:"linked",
              primary:{ line1:"540 Verified Way",line2:"Suite 2",city:"Seattle",state:"WA",postalCode:"98101" },
              candidates:[] });
            return json({ status: "unlinked", draft: {} });
          case "/api/log":
            if (url.searchParams.has("staff")) return json({ self: { name: "Bo Ladyman", id: "bo@eicatlanta.com" },
              people: [{ name: "Julia Colleague", id: "julia@eicatlanta.com", kind: "internal_user", subtitle: "Associate" }] });
            if (url.searchParams.has("attendee_recents")) return json({ teammates: [], colleagues: [] });
            return json({ rows: history, last: history[0]?.at || "", partial: false });
          default: {
            const ext = path.extname(url.pathname);
            const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" }[ext];
            if (mime) return route.fulfill({ contentType: mime,
              body: fs.readFileSync(path.join(web, path.basename(url.pathname))) });
            return json({});
          }
        }
      });

      await page.addInitScript(() => {
        addEventListener("DOMContentLoaded", () => { TrainingVideo.maybePrompt = () => {}; });
      });
      await page.goto(origin + "/field.html");
      await page.waitForFunction(() => BOOK_STATE === "ready" && Dial.state.lists.length);
      await page.evaluate(rows => { TILE_CACHE.set("sample", rows); render(rows, "Fixture"); }, [advisor, prospect]);
      const nav = page.getByRole("navigation", { name: "Field navigation" });
      assert.equal(await nav.getByRole("link", { name:"Advisors" }).getAttribute("aria-current"), "page");
      await nav.getByRole("button", { name:"Lists and saved audiences" }).waitFor();
      await nav.getByRole("button", { name:"Email history" }).waitFor();
      assert.equal(await nav.getByRole("link", { name:"Open the full map" }).getAttribute("href"), "index.html");
      const finder = page.locator("#bar");
      const finderSearch = finder.getByRole("searchbox");
      assert.equal(await finderSearch.getAttribute("placeholder"), "Search advisors or firms");
      const [searchBox,settingsBox] = await Promise.all([
        finderSearch.boundingBox(),finder.getByRole("button", { name:"Settings" }).boundingBox()]);
      assert.ok(settingsBox.x > searchBox.x + searchBox.width);
      await page.locator("#fieldLocation summary").tap();
      await page.getByRole("button", { name:"Choose a city or ZIP" }).waitFor();
      await page.locator("#fieldLocation summary").tap();
      assert.equal(await page.locator("#fieldResultCount").innerText(), "2 advisors");
      await page.evaluate(() => render([...ROWS].reverse()));
      await page.getByRole("combobox", { name:"Sort advisors" }).selectOption("name");
      assert.match(await page.locator("#list li").first().innerText(), /Christopher/);
      await page.getByRole("combobox", { name:"Sort advisors" }).selectOption("distance");
      assert.match(await page.locator("#list li").first().innerText(), /Jane Prospect/);
      await page.evaluate(() => render([...ROWS].reverse()));

      const activeList = page.getByRole("complementary", { name:"Active list" });
      await activeList.getByText("Atlanta Rotation", { exact:true }).waitFor();
      assert.equal(await activeList.getByText("Swipe right to add to").count(), 1);
      assert.match(await page.locator("#list li").first().innerText(), /In list/);
      const [dockBox,navBox] = await Promise.all([activeList.boundingBox(),nav.boundingBox()]);
      assert.ok(dockBox.y + dockBox.height <= navBox.y, "active list nests above the footer");
      await activeList.getByRole("button", { name:"Actions for Atlanta Rotation" }).tap();
      await activeList.getByRole("button", { name:"Start calling" }).waitFor();
      await activeList.getByRole("button", { name:"Actions for Atlanta Rotation" }).tap();
      await activeList.getByRole("combobox", { name:"Change active list" }).selectOption("visit");
      await activeList.getByText("Office Visits", { exact:true }).waitFor();
      assert.equal(await page.locator("#list .badge.queued").count(), 0);
      await activeList.getByRole("combobox", { name:"Change active list" }).selectOption("custom");
      await page.locator("#list li").first().getByText(/In list/).waitFor();
      await page.locator("#list li").first().evaluate(li => {
        function point(x) { return new Touch({identifier:1,target:li,clientX:x,clientY:100}); }
        li.dispatchEvent(new TouchEvent("touchstart",{bubbles:true,touches:[point(10)]}));
        li.dispatchEvent(new TouchEvent("touchmove",{bubbles:true,touches:[point(110)]}));
        li.dispatchEvent(new TouchEvent("touchend",{bubbles:true,changedTouches:[point(110)]}));
      });
      await page.getByText("Already in list", { exact:true }).waitFor();
      assert.equal(writes.length, 0, "swiping a member keeps it in the active list");

      const chipBoxes = await page.locator("#chips button").evaluateAll(chips =>
        chips.map(chip => ({ top: chip.offsetTop, scroll: chip.scrollWidth, width: chip.clientWidth })));
      assert.equal(new Set(chipBoxes.map(chip => chip.top)).size, 1);
      assert.ok(chipBoxes.every(chip => chip.scroll <= chip.width));
      const assets = page.getByRole("button", { name: "EIC Assets" });
      await assets.tap();
      assert.equal(await page.locator("#list > li").count(), 1);
      await assets.tap();
      assert.equal(await page.locator("#list > li").count(), 2);

      const row = page.locator("#list > li").first();
      const name = row.locator(".nm"), dots = row.locator("[data-person-actions]");
      const call = row.locator("a.call"), email = row.locator("a.mail");
      const [rowBox, nameBox, dotsBox, callBox, emailBox] = await Promise.all(
        [row, name, dots, call, email].map(locator => locator.boundingBox()));
      assert.ok(rowBox.height <= 125, "representative contact fits a compact row");
      assert.ok(nameBox.x + nameBox.width <= dotsBox.x + 5, "name has its own space beside the menu");
      assert.equal(callBox.y, emailBox.y, "actions share the bottom row");
      for (const box of [callBox, emailBox]) assert.ok(box.width >= 44 && box.height >= 44);
      const badgeTops = await row.locator(".contact-badges .badge").evaluateAll(badges =>
        badges.map(badge => badge.getBoundingClientRect().top));
      assert.equal(badgeTops.length, 4);
      assert.ok(Math.max(...badgeTops) - Math.min(...badgeTops) <= 1);
      assert.equal(await row.locator(".acts svg").count(), 2);

      const sheet = page.locator("#sheet");
      await page.touchscreen.tap(rowBox.x + 24, callBox.y + 20);
      await sheet.waitFor({ state: "visible" });
      assert.ok(await sheet.getByText(title, { exact: true }).isVisible());
      assert.equal(await sheet.getByRole("link", { name:"LinkedIn" }).getAttribute("href"),
        "https://www.linkedin.com/in/example-advisor");
      const actions = await sheet.locator(".sheet-acts").innerText();
      assert.match(actions, /Call.*Email.*On call list/s);
      const numberMenu = sheet.locator(".field-call-menu");
      await numberMenu.locator("summary").tap();
      await numberMenu.getByRole("link", { name: "Direct line" }).waitFor();
      await numberMenu.getByRole("link", { name: "Mobile" }).waitFor();
      await numberMenu.locator("summary").tap();
      const assetsTable = sheet.getByRole("table", { name:"EIC assets" });
      await assetsTable.getByRole("rowheader", { name:"Team" }).waitFor();
      await assetsTable.getByRole("rowheader", { name:"Indiv." }).waitFor();
      assert.deepEqual(await assetsTable.getByRole("columnheader").allInnerTexts(),
        ["Assets","Total","ACV","LCV","EICIX","MCV"]);
      const tableRows = await assetsTable.locator("tbody tr").allInnerTexts();
      assert.match(tableRows[0], /Team\s+\$3\.5M\s+\$1\.5M\s+\$2\.0M/);
      assert.match(tableRows[1], /Indiv\.\s+\$1\.5M\s+\$1\.5M/);
      const phone = sheet.locator(".field-sheet-phone");
      const addressLink = sheet.getByText("andrew@example.test", { exact:true });
      assert.match(await phone.innerText(), /\(404\) 555-0101/);
      const [phoneBox,emailLineBox] = await Promise.all([phone.boundingBox(),addressLink.boundingBox()]);
      assert.ok(Math.abs(phoneBox.y - emailLineBox.y) <= 1, "the phone and email fit together");
      assert.equal(await sheet.locator(".ca-source").count(), 0);
      const address = sheet.getByRole("region", { name:"Office address" });
      await address.getByText("100 Peachtree Street, Suite 200, Atlanta, GA 30309").waitFor();
      assert.equal(await page.evaluate(() => Boolean(document.querySelector("[data-contact-activity]")
        .compareDocumentPosition(document.querySelector(".field-sheet-address")) & Node.DOCUMENT_POSITION_FOLLOWING)), true);
      const actBadge = sheet.getByRole("img", { name:"Not in ACT!" });
      const addAct = sheet.getByRole("button", { name:"Add contact to ACT!" });
      const [badgeBox,addBox] = await Promise.all([actBadge.boundingBox(),addAct.boundingBox()]);
      assert.ok(addBox.x >= badgeBox.x + badgeBox.width && Math.abs(addBox.y - badgeBox.y) < 1);
      const keyIcon = sheet.locator('[data-flag="key"]');
      const keyBox = await keyIcon.boundingBox();
      assert.equal(badgeBox.width, keyBox.width);
      assert.equal(badgeBox.height, keyBox.height);
      assert.equal(addBox.height, keyBox.height);
      assert.equal(await addAct.evaluate(el => getComputedStyle(el).boxShadow), "none");
      for (const item of [keyIcon, actBadge, addAct]) {
        const outline = await item.evaluate(el => {
          const css = getComputedStyle(el,"::before");
          return [css.borderTopStyle, css.top, css.bottom];
        });
        assert.deepEqual(outline, ["solid", "5px", "5px"]);
      }
      const fieldHistory = sheet.locator("[data-contact-activity]");
      await fieldHistory.getByRole("button", { name:"All 6", exact:true }).waitFor();
      assert.equal(await fieldHistory.locator(".ca-row").count(), 3);
      const [tabsRect, feedRect] = await Promise.all([
        fieldHistory.locator(".ca-history-tabs").boundingBox(), fieldHistory.locator("[data-ca-recent]").boundingBox(),
      ]);
      assert.ok(tabsRect.y + tabsRect.height <= feedRect.y);
      await fieldHistory.getByRole("button", { name:"Meetings 2", exact:true }).tap();
      assert.equal(await fieldHistory.locator('[data-activity-kind="meeting"]').count(), 2);
      assert.equal(await fieldHistory.locator(".ca-row").count(), 2);
      await fieldHistory.getByRole("button", { name:"All 6", exact:true }).tap();
      await fieldHistory.getByRole("button", { name:/Show all 6/ }).tap();
      assert.equal(await fieldHistory.locator(".ca-row").count(), 6);
      assert.ok(await fieldHistory.locator(".ca-history-month").count() >= 1);
      await fieldHistory.getByRole("searchbox", { name:"Search notes" }).fill("unique ETF");
      assert.equal(await fieldHistory.locator(".ca-row").count(), 1);
      await fieldHistory.getByRole("button", { name:/Show less/ }).tap();
      assert.equal(await fieldHistory.locator(".ca-row").count(), 3);
      const close = sheet.getByRole("button", { name: "Close contact" });
      const scheduler = sheet.locator('[data-flag="scheduler"]');
      const [closeBox, schedulerBox] = await Promise.all([close.boundingBox(), scheduler.boundingBox()]);
      assert.ok(closeBox.x >= schedulerBox.x + schedulerBox.width, "close and scheduler do not overlap");
      await close.tap();
      await sheet.waitFor({ state: "hidden" });
      await row.locator(".who").press("Enter");
      await sheet.waitFor({ state: "visible" });
      await close.tap();

      await dots.tap();
      const picker = page.getByRole("dialog", { name: advisor[1] });
      assert.ok(await picker.getByRole("button", { name: "Atlanta Rotation 1" }).isVisible());
      await picker.getByRole("button", { name: "Close list picker" }).tap();
      await picker.waitFor({ state: "hidden" });
      assert.equal(await dots.getAttribute("aria-expanded"), "false");
      assert.equal(writes.length, 0, "row and close taps do not trigger role, list, or contact actions");

      // Intercept the OS handoff while exercising the real call and email handlers.
      await page.evaluate(() => {
        document.addEventListener("click", event => {
          if (event.target.closest('a[href^="tel:"]')) event.preventDefault();
        }, true);
        AdvisorEmailData.recipientFor = async crd => { window.testEmailCrd = crd; return null; };
      });
      await call.tap();
      const prompt = page.getByRole("dialog", { name: "How did the call go?" });
      await prompt.waitFor();
      assert.match(await prompt.innerText(), /Dialed /);
      const noAnswer = prompt.getByRole("button", { name: "No answer", exact:true });
      const connected = prompt.getByRole("button", { name: "Connected", exact:true });
      assert.ok((await noAnswer.boundingBox()).height >= 44);
      assert.ok((await connected.boundingBox()).width > 1.8 * (await noAnswer.boundingBox()).width);
      const promptBox = await prompt.boundingBox();
      assert.ok(promptBox.y > 0 && Math.abs(promptBox.y + promptBox.height - 750) < 2);
      await prompt.getByRole("button", { name: "More options" }).tap();
      assert.equal(await prompt.getByRole("button", { name: "Do not call", exact: true }).count(), 1);
      await prompt.getByRole("button", { name: "Not now" }).tap();
      await prompt.waitFor({ state: "hidden" });
      assert.equal(activities.length, 0, "dismissing the dial prompt does not log an outcome");
      await close.tap();

      await call.tap();
      await prompt.getByRole("button", { name: "Connected", exact:true }).tap();
      const connectedForm = page.getByRole("dialog", { name: "Call · Connected", exact: true });
      const callNote = connectedForm.getByRole("textbox", { name: "Note on call" });
      const mic = connectedForm.getByRole("button", { name: "Dictate note" });
      assert.equal(await callNote.evaluate(note => getComputedStyle(note).backgroundColor), "rgb(16, 23, 29)");
      await connectedForm.getByRole("button", { name:"Remove Bo Ladyman" }).tap();
      await connectedForm.getByRole("button", { name:"Remove Christopher (Andrew) Harbour" }).tap();
      assert.equal(await connectedForm.getByRole("button", { name:/Remove Bo Ladyman/ }).count(), 0);
      assert.ok((await mic.boundingBox()).height >= 44);
      await mic.tap();
      assert.equal(await callNote.evaluate(note => note === document.activeElement), true);
      await connectedForm.getByText(/tap the microphone on your keyboard/i).waitFor();
      await callNote.fill("Send the material on Thursday.");
      const lcv = connectedForm.getByRole("button", { name: /Large-Cap Value/ });
      assert.equal(await lcv.evaluate(button => getComputedStyle(button).backgroundColor), "rgb(16, 23, 29)");
      await lcv.tap();
      assert.notEqual(await lcv.evaluate(button => getComputedStyle(button).backgroundColor), "rgb(16, 23, 29)");
      await connectedForm.getByRole("button", { name: /All-Cap Value/ }).tap();
      await connectedForm.getByRole("button", { name: /Exchange-traded fund/ }).tap();
      await connectedForm.getByRole("button", { name: "+ Add" }).tap();
      const attendees = page.getByRole("dialog", { name: "Add attendees" });
      await attendees.getByRole("button", { name: "Bo Ladyman", exact:true }).tap();
      await attendees.getByRole("button", { name: "Julia Colleague Associate" }).tap();
      await attendees.getByRole("button", { name: "Done" }).tap();
      await connectedForm.getByRole("button", { name:"Remove Bo Ladyman" }).tap();
      assert.ok((await connectedForm.getByRole("button", { name: "Remove Julia Colleague" }).boundingBox()).height >= 44);
      await connectedForm.getByRole("button", { name: "Change", exact:true }).tap();
      await prompt.getByRole("button", { name: "Connected", exact:true }).tap();
      assert.equal(await callNote.inputValue(), "Send the material on Thursday.");
      const saveCall = connectedForm.getByRole("button", { name: "Save call" });
      await page.setViewportSize({ width, height: 360 });
      const saveBox = await saveCall.boundingBox();
      assert.ok(saveBox.y >= 0 && saveBox.y + saveBox.height <= 360);
      await page.setViewportSize({ width, height: 750 });
      await saveCall.tap();
      await connectedForm.waitFor({ state: "hidden" });
      await sheet.locator(".ca-row-fresh").getByText("Send the material on Thursday.").waitFor({state:"attached"});
      await sheet.locator(".ca-confirmation").getByText(/Call logged/).waitFor();
      assert.match(await sheet.locator(".ca-row-fresh").innerText(), /Just now.*Bo L\./);
      assert.deepEqual([...activities[0].omitDefaultAttendees].sort(), ["contact","self"]);
      assert.doesNotMatch(await sheet.locator(".ca-row-fresh").innerText(), /with Andrew/);
      await page.waitForFunction(() => {
        const logged = document.querySelector(".ca-row-fresh")?.getBoundingClientRect();
        const notice = document.querySelector(".ca-confirmation")?.getBoundingClientRect();
        return logged && notice && logged.bottom <= notice.top + 1;
      });
      assert.equal(activities[0].source, "dialer_prompt");
      assert.deepEqual(activities[0].products, ["LCV", "ACV", "ETF"]);
      assert.deepEqual(activities[0].attendees.map(person => person.id), ["julia@eicatlanta.com"]);
      assert.equal(activities[0].note, "Send the material on Thursday.");

      await sheet.getByRole("button", { name: "Log meeting", exact:true }).tap();
      const meeting = page.getByRole("dialog", { name: "Log meeting", exact:true });
      await meeting.waitFor();
      assert.equal(await meeting.getByRole("group", { name: "Call result" }).count(), 0);
      await meeting.getByRole("button", { name: "Dictate note" }).tap();
      const meetingNote = meeting.getByRole("textbox", { name: "Note on meeting" });
      assert.equal(await meetingNote.evaluate(note => getComputedStyle(note).backgroundColor), "rgb(16, 23, 29)");
      assert.equal(await meetingNote.evaluate(note => note === document.activeElement), true);
      await meetingNote.fill("Reviewed the portfolio.");
      await meeting.getByRole("button", { name: "Save meeting" }).tap();
      await meeting.waitFor({ state:"hidden" });
      assert.equal(activities[1].activityType, "meeting");
      assert.equal(activities[1].note, "Reviewed the portfolio.");
      await sheet.getByRole("button", { name: "Log call", exact:true }).tap();
      await prompt.getByRole("button", { name: "Voicemail", exact:true }).tap();
      await prompt.waitFor({ state:"hidden" });
      assert.equal(activities.length, 3);
      assert.equal(activities[2].result, "voicemail");
      await close.tap();
      await email.tap();
      await page.waitForFunction(crd => window.testEmailCrd === crd, advisor[0]);
      assert.equal(await sheet.isVisible(), false);
      assert.equal(writes.length, 0);

      await page.locator("#workBtn").tap();
      const work = page.getByRole("dialog", { name: "Needs attention" });
      await work.getByText("Mark done", { exact: true }).tap();
      await work.getByText(/Nothing waiting/).waitFor();
      assert.deepEqual(writes, [["/api/email", { op: "reply_state", crd: advisor[0], state: "done" }]]);
      await work.getByRole("button", { name: "Close Needs attention" }).tap();

      const search = page.locator("#q");
      await page.evaluate(crd => Dial.state.dnc.set(crd, { by: "fixture" }), blocked[0]);
      await search.fill("faraway");
      const remoteRow = page.locator("#list > li").filter({ hasText: remote[1] });
      await remoteRow.getByRole("link", { name: "Call " + remote[1] }).waitFor();
      await remoteRow.getByRole("link", { name: "Email " + remote[1] }).waitFor();
      const blockedRow = page.locator("#list > li").filter({ hasText: blocked[1] });
      await blockedRow.locator(".blocked").waitFor();
      assert.equal(await blockedRow.locator("a.call, a.mail").count(), 0);
      assert.deepEqual(tiles, ["seattle"], "visible matches share a tile and offscreen details wait");
      const offscreenRow = page.locator("#list > li").filter({ hasText: offscreen[1] });
      await offscreenRow.scrollIntoViewIfNeeded();
      await offscreenRow.getByRole("link", { name: "Call " + offscreen[1] }).waitFor();
      await offscreenRow.getByRole("link", { name: "Email " + offscreen[1] }).waitFor();
      assert.deepEqual(tiles, ["seattle", "denver"]);

      await search.fill("remote advisory");
      await remoteRow.getByRole("link", { name: "Email " + remote[1] }).waitFor();
      assert.equal(await page.locator("#list > li").count(), 1, "firm result keeps its quick actions");
      assert.ok(await remoteRow.getByRole("link", { name: "Call " + remote[1] }).isVisible());
      await remoteRow.locator(".who").press("Enter");
      await sheet.getByRole("region", { name:"Office address" })
        .getByText("540 Verified Way, Suite 2, Seattle, WA 98101").waitFor();
      assert.equal(await sheet.getByRole("button", { name:"Add contact to ACT!" }).count(), 0);
      assert.deepEqual(errors, []);
      console.log("Field layout and queue actions verified at " + width
        + " px (sample row height " + Math.round(rowBox.height) + " px)");
      await page.close();
    }
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
