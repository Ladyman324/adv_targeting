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
prospect[columns.indexOf("office")] = advisor[columns.indexOf("office")];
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
        isMobile: true, colorScheme: "dark", reducedMotion:"reduce", serviceWorkers: "block" });
      page.setDefaultTimeout(8000);
      const errors = [], writes = [], tiles = [], activities = [];
      const history = [
        ["meeting","Allocation discussion","Unique ETF meeting note."],
        ["call","Connected","Called about the equity strategy."],
        ["email","Email","Sharing updated materials."],
        ["meeting","Portfolio review","Reviewed long-term allocations."],
        ["call","Voicemail","Left a callback number."],
        ["email","Email","Consolidated follow-up."],
      ].map(([kind,label,note], i) => ({id:"prior-"+i,kind,label,note,source:"Map",by:"Bo Ladyman",
        at:new Date(Date.now()-(i+1)*86400000).toISOString()}));
      let queue = [entry];
      const queues = [{id:"custom",name:"Atlanta Rotation",
        items:[{crd:advisor[0],name:advisor[1],firm:advisor[3],phone:advisor[6],email:advisor[8]}]},
        {id:"visit",name:"Office Visits",items:[]}];
      const queueWrites = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.route("**/*", async route => {
        const request = route.request(), url = new URL(request.url());
        assert.equal(url.origin, origin);
        const json = data => route.fulfill({ json: data });
        if (url.pathname === "/api/queue" && ["PATCH","PUT"].includes(request.method())) {
          const payload = request.postDataJSON();
          const list = queues.find(row => row.id === payload.id);
          queueWrites.push(request.method() === "PUT" ? "save" : payload.operation);
          if (request.method() === "PUT") Object.assign(list, {items:payload.items,cursor:payload.cursor});
          else if (payload.operation === "add") list.items.push(payload.item);
          else list.items = list.items.filter(row => row.crd !== payload.crd);
          return json({...list,count:list.items.length,cursor:list.cursor || 0,added:true,removed:true});
        }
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
            const id = url.searchParams.get("id");
            return json(id ? queues.find(row => row.id === id) : {
              defaultId:"custom",lists:queues.map(({id,name,items}) => ({id,name,count:items.length})) });
          }
          case "/api/email":
            if (url.searchParams.get("op") === "activity_filter_summary") return json({entries:[[remote[0],new Date(Date.now()-35*86400000).toISOString()]],replyEntries:[[remote[0],new Date().toISOString()]]});
            if (url.searchParams.get("op") === "batches") return json({ batches:[{id:"fixture-batch",
              name:"Portfolio update",status:"completed",sentCount:1,recipientCount:1}] });
            return url.searchParams.get("op") === "queue_work"
              ? json({ count: queue.length, entries: queue }) : json({ reps: [] });
          case "/data/pins_GA.json": {
            // The most common pin is far away. Two advisors still share an exact office.
            const pin=(id,lat)=>[-84,lat,0,0,0,"30309",id,"Fixture"];
            return json({cities:["Atlanta"],addrs:["100 Peachtree Street"],firms:[["Firm"]],
              pins:[pin(advisor[0],33.8),pin(prospect[0],33.8),pin("11",34),pin("12",34),pin("13",34),pin("7770001",34)]});
          }
          case "/data/tile_index.json": return json({ columns, cells: ["seattle", "denver"] });
          case "/data/advisor_search.json": return json({prefix:2,crdPrefix:3,split:["qu"],shards:["qui","fa"],
            crdShards:["777"],firms:["National Firm"],cities:["Atlanta"]});
          case "/data/contacts_4.json":return json({advisors:{"7770002":{t:"confirmed",src:"CRM",w:"+14045550123",e:"test@example.com"}}});
          case "/data/field_directory.json":return json({"7770002":{tier:"confirmed",source:"CRM",phone:"+14045550123",email:"test@example.com"}});
          case "/data/search/qui.json":
          case "/data/search/crd/777.json":
            return json({rows:[["7770002","Lee Quill",0,"GA",0,"GA","Lee Quill",""],["7770001","Robin Quill",0,"GA",0,"GA","Robin Quill","rob"]]});
          case "/data/search/fa.json":
            return json({rows:[[remote[0],remote[1],0,"WA",0,"WA","",""]]});
          case "/data/forbes.json":return json({advisors:{"7770001":[]},latestYear:{"7770001":2026}});
          case "/data/barrons.json":return json({advisors:{}});
          case "/data/name_index.json": return json({
            columns: ["name", "crd", "cell", "city", "state", "alt"], shards: ["fa","al"], split: [],
          });
          case "/data/names/al.json": return json({rows:[["Alex Advisor","5555421","alex","Athens","GA",""]]});
          case "/data/tiles/alex.json": return json({rows:[["5555421","Alex Advisor","Advisor","Morgan Stanley","Athens","GA","4045550199","direct","alex@example.test","confirmed","crm"]]});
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
            if (url.searchParams.has("relationships")) return json({meetings:[[advisor[0],new Date().toISOString()]],connected:[]});
            if (url.searchParams.has("summary")) return json({entries:[[remote[0],new Date().toISOString()]]});
            if (url.searchParams.has("list_outreach")) {
              const at = new Date().toISOString();
              return json({ lists:{ custom:{ call:{at,count:1,total:3}, email:{at,count:3,total:3} } } });
            }
            if (url.searchParams.has("field_history")) return json({ events:[
              {kind:"call", name:"Sample call contact", at:new Date(Date.now()-86400000).toISOString(),note:"Call note"},
              {kind:"meeting", name:"Sample meeting contact", at:new Date(Date.now()-5*86400000).toISOString(),note:"Meeting note"},
              {kind:"email", batchId:"fixture-batch", name:"Portfolio update", at:new Date(Date.now()-9*86400000).toISOString(),status:"completed",sent:1,recipients:1},
              {kind:"email", batchId:"fixture-review", name:"Quarterly follow-up", at:new Date(Date.now()-10*86400000).toISOString(),status:"editing",sent:0,recipients:2},
              {kind:"email", batchId:"fixture-partial", name:"Regional outreach", at:new Date(Date.now()-10*86400000).toISOString(),status:"completed",sent:3,recipients:5},
            ] });
            if (url.searchParams.has("discussionMaterials")) return json({names:["All-Cap Value Portfolio Discussion","All-Cap Value Portfolio Details"]});
            if (url.searchParams.has("staff")) return json({ self: { name: "Bo Ladyman", id: "bo@eicatlanta.com" },
              people: [{name:"Allen White",id:"allen@eicatlanta.com",kind:"internal_user"}, { name: "Julia Colleague", id: "julia@eicatlanta.com", kind: "internal_user", subtitle: "Associate" }] });
            if (url.searchParams.has("attendee_recents")) return json({ teammates: [], colleagues: [] });
            if (url.searchParams.get("crd") === remote[0]) {
              const longHistory = Array.from({ length:11 }, (_, i) => ({
                ...history[i % history.length], id:"long-" + i,
                at:i === 0 ? new Date(Date.UTC(new Date().getFullYear()-1, 11, 11, 12)).toISOString() : history[i % history.length].at,
              }));
              return json({ rows:longHistory, last:longHistory[0].at });
            }
            if (url.searchParams.get("crd") === prospect[0]) return json({rows:[]});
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
      await page.locator("#fieldListDock").waitFor().catch(error => { throw new Error(errors.join(" | ") || error.message); });
      for (let attempt=0; attempt<80 && !await page.evaluate(() => BOOK_STATE === "ready"); attempt++)
        await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal(await page.evaluate(() => BOOK_STATE), "ready");
      const navPosition = () => page.locator(".field-nav").evaluate(el => el.getBoundingClientRect().bottom);
      const dock = page.locator("#fieldListDock");
      await dock.evaluate(el => { el.hidden = true; });
      assert.equal(await dock.isVisible(),false);
      const navBeforeLocation = await navPosition();
      assert.equal(await page.locator("#list > li").count(),0);
      assert.equal(navBeforeLocation,750);
      // Force the installed-app branch with a status-bar-short dynamic viewport.
      const simulateHomeScreen = await page.evaluateHandle(() => {
        const sheet = [...document.styleSheets].find(s=>s.href?.includes("mobile-nav.css"));
        const style = document.createElement("style");
        style.textContent = [...sheet.cssRules].map(r=>r.cssText).join("\n")
          .replace(/100dvh/g,"691px").replace(/\(display-mode:\s*standalone\)/g,"(min-width:1px)");
        return document.head.appendChild(style);
      });
      assert.equal(await page.evaluate(()=>getComputedStyle(document.documentElement).getPropertyValue("--field-screen").trim()),"100vh");
      assert.equal(await navPosition(),750);
      await simulateHomeScreen.evaluate(el=>el.remove());
      // Simulate a stale fixed-position anchor on return, before any scroll.
      await page.evaluate(() => {
        document.querySelector(".field-nav").style.marginBottom = "40px";
        window.dispatchEvent(new Event("pageshow"));
      });
      // Top anchoring must work on first paint without timers or scrolling.
      assert.equal(await page.locator(".field-nav").evaluate(el=>getComputedStyle(el).top),"692px");
      await page.setViewportSize({width,height:680});
      assert.equal(await navPosition(),680);
      await page.setViewportSize({width,height:750});
      assert.equal(await navPosition(),750);
      await page.evaluate(() => {
        document.querySelector(".field-nav").style.marginBottom = "";
        visualViewport.dispatchEvent(new Event("resize"));
      });
      assert.equal(await navPosition(),750);
      await page.evaluate(() => {
        Object.defineProperty(visualViewport,"height",{configurable:true,value:710});
        visualViewport.dispatchEvent(new Event("resize"));
      });
      // Safari can report a shorter visual viewport on entry from Map.
      // No keyboard is open, so the browser already anchors the fixed bar.
      assert.equal(await navPosition(),750);
      await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
      assert.equal(await navPosition(),750);
      await page.locator("#q").focus();
      assert.equal(await navPosition(),750);
      await page.evaluate(() => {
        Object.defineProperty(visualViewport,"height",{configurable:true,value:450});
        visualViewport.dispatchEvent(new Event("resize"));
      });
      assert.equal(await navPosition(),450);
      await page.locator("#q").blur();
      assert.equal(await navPosition(),750);
      await page.evaluate(() => {
        delete visualViewport.height;
        visualViewport.dispatchEvent(new Event("resize"));
      });
      await page.evaluate(rows => { TILE_CACHE.set("sample", rows); render(rows, "Fixture"); renderDial(); }, [advisor, prospect]);
      assert.equal(await navPosition(),navBeforeLocation);
      assert.ok((await page.locator("#fieldListDock").boundingBox()).y < (await page.locator(".field-nav").boundingBox()).y);
      const nav = page.getByRole("navigation", { name: "Field navigation" });
      assert.equal(await nav.getByRole("link", { name:"Advisors" }).getAttribute("aria-current"), "page");
      await nav.getByRole("button", { name:"Lists and saved audiences" }).waitFor();
      const listsTab = nav.getByRole("button", { name:"Lists and saved audiences" });
      const historyTab = nav.getByRole("button", { name:"History", exact:true });
      await listsTab.tap();
      await page.getByRole("heading", {name:"Lists", exact:true}).waitFor();
      assert.equal(await listsTab.getAttribute("aria-current"),"page");
      const listsPage=page.locator("#lists");
      await listsPage.getByRole("button",{name:"Smart views",exact:true}).tap();
      const rolePaths = await page.evaluate(() => [
        ["Key People",[KEY_PATH]], ["Research",[SEARCH_PATH,SEARCH_HANDLE_PATH]],
        ["Schedulers",[CALENDAR_PATH,CLOCK_PATH]],
      ]);
      for (const [name, paths] of rolePaths) {
        const smartRow = listsPage.getByRole("button",{name:new RegExp(name + " Smart view")});
        assert.deepEqual(await smartRow.locator("svg path").evaluateAll(nodes => nodes.map(node => node.getAttribute("d"))),paths);
      }
      assert.equal(await listsPage.getByRole("button",{name:/Atlanta Rotation/}).count(),0);
      await listsPage.getByRole("button",{name:"All",exact:true}).tap();
      await listsPage.getByRole("combobox",{name:"Sort lists"}).selectOption("name");
      const listActions = name => listsPage.getByRole("group", {name:`Actions for ${name}`});
      const activate = async name => {
        await listActions(name).getByRole("button",{name:"Make active"}).tap();
        await listActions(name).getByRole("button",{name:"Active",exact:true}).waitFor();
      };
      await activate("Office Visits");
      await activate("Atlanta Rotation");
      await listsPage.getByText("◐ 1/3",{exact:true}).waitFor();
      await listsPage.getByText("✓ 3/3",{exact:true}).waitFor();
      await page.evaluate(() => {
        window.originalComposerOpen = EmailComposer.open;
        EmailComposer.open = async recipients => { document.body.dataset.testEmailList = recipients.sourceList?.id + ":" + recipients.sourceList?.size; };
      });
      await listActions("Atlanta Rotation").getByRole("button",{name:"Email",exact:true}).tap();
      await page.locator('body[data-test-email-list="custom:1"]').waitFor();
      await page.evaluate(() => {
        EmailComposer.open = window.originalComposerOpen;
        window.originalDialStart = Dial.start;
        Dial.start = () => { document.body.dataset.testCallList = Dial.state.listId; };
      });
      await listActions("Atlanta Rotation").getByRole("button",{name:"Call",exact:true}).tap();
      await page.locator('body[data-test-call-list="custom"]').waitFor();
      await page.evaluate(() => { Dial.start = window.originalDialStart; });
      await listsTab.tap();
      await page.getByRole("searchbox",{name:"Search lists"}).fill("Atlanta");
      assert.equal(await page.getByRole("button",{name:/Atlanta Rotation/}).count(),1);
      const [listBounds, footerBounds] = await Promise.all([page.locator("#lists").boundingBox(),nav.boundingBox()]);
      assert.ok(listBounds.y + listBounds.height <= footerBounds.y);
      await historyTab.tap();
      assert.equal(await historyTab.getAttribute("aria-current"),"page");
      const historyPage=page.locator("#fieldHistory");
      await historyPage.getByText("Sample call contact").waitFor();
      await historyPage.getByRole("button",{name:/Portfolio update/}).waitFor();
      await historyPage.getByRole("button",{name:/Portfolio update/})
        .locator(".field-batch-status").getByText("Fully sent",{exact:true}).waitFor();
      await historyPage.getByRole("button",{name:/Quarterly follow-up/})
        .locator(".field-batch-status").getByText("In review",{exact:true}).waitFor();
      await historyPage.getByRole("button",{name:/Regional outreach/})
        .locator(".field-batch-status").getByText("Partially sent",{exact:true}).waitFor();
      await historyPage.getByRole("button",{name:"All 5",exact:true}).waitFor();
      await historyPage.getByText("Yesterday",{exact:true}).waitFor();
      await historyPage.getByRole("searchbox",{name:"Search history"}).fill("Portfolio");
      await historyPage.getByRole("button",{name:"All 1",exact:true}).waitFor();
      assert.equal(await historyPage.getByText("Sample call contact").count(),0);
      await historyPage.getByRole("searchbox",{name:"Search history"}).fill("");
      await historyPage.getByRole("button",{name:"Meetings 1",exact:true}).tap();
      assert.equal(await historyPage.getByText("Sample call contact").count(),0);
      await historyPage.getByText("Sample meeting contact").waitFor();
      assert.equal(await historyPage.getByRole("button",{name:/Portfolio update/}).isVisible(),false);
      await historyPage.getByRole("button",{name:"Emails 3",exact:true}).tap();
      await historyPage.getByRole("button",{name:/Portfolio update/}).waitFor();
      await historyPage.getByRole("button",{name:"Change date range",exact:true}).tap();
      const dates=page.getByRole("dialog",{name:"Date range",exact:true});
      await dates.getByRole("button",{name:"Last 7 days",exact:true}).tap();
      await historyPage.getByText("No email batches in the last 7 days",{exact:true}).waitFor();
      await historyPage.getByRole("button",{name:"Emails 0",exact:true}).waitFor();
      assert.equal(await page.locator("#emailComposerBack").isVisible(),false);
      await page.evaluate(()=>window.dispatchEvent(new Event("offline")));
      await page.locator("#fieldConnection").getByText(/Retry/).waitFor();
      await page.evaluate(()=>window.dispatchEvent(new Event("online")));
      await page.locator("#fieldConnection").waitFor({state:"hidden"});
      await listsTab.tap();
      assert.equal(await page.getByRole("searchbox",{name:"Search lists"}).inputValue(),"Atlanta");
      await nav.getByRole("link",{name:"Advisors",exact:true}).tap();
      assert.equal(await nav.getByRole("link",{name:"Advisors",exact:true}).getAttribute("aria-current"),"page");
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
      const personal=page.locator('[data-rules="find"]');
      await personal.locator("summary").tap();
      await personal.getByLabel("Last meeting condition").selectOption("within");
      await page.getByText("1 advisor",{exact:true}).waitFor();
      assert.match(await page.locator("#list").innerText(),/Harbour/);
      await personal.getByLabel("Email reply condition").selectOption("within");
      await page.getByText("0 advisors",{exact:true}).waitFor();
      await personal.getByLabel("Email reply condition").selectOption("");
      await personal.getByLabel("Last meeting condition").selectOption("");
      await page.getByText("2 advisors",{exact:true}).waitFor();
      await personal.locator("summary").tap();
      await page.evaluate(() => render([...ROWS].reverse()));
      await page.getByRole("combobox", { name:"Sort advisors" }).selectOption("name");
      assert.match(await page.locator("#list li").first().innerText(), /Christopher/);
      await page.getByRole("combobox", { name:"Sort advisors" }).selectOption("distance");
      assert.match(await page.locator("#list li").first().innerText(), /Jane Prospect/);
      await page.evaluate(() => render([...ROWS].reverse()));

      const activeList = page.getByRole("complementary", { name:"Active list" });
      await activeList.getByText("Atlanta Rotation", { exact:true }).waitFor();
      assert.equal(await activeList.getByText("Swipe right to add to").count(), 1);
      await page.locator("#list > li").first().getByRole("img", { name:"In Atlanta Rotation" }).waitFor();
      const [dockBox,navBox] = await Promise.all([activeList.boundingBox(),nav.boundingBox()]);
      assert.ok(dockBox.y + dockBox.height <= navBox.y, "active list nests above the footer");
      await activeList.getByRole("button", { name:"Actions for Atlanta Rotation" }).tap();
      await activeList.getByRole("button", { name:"Start calling" }).waitFor();
      await activeList.getByRole("button", { name:"Actions for Atlanta Rotation" }).tap();
      await page.evaluate(() => {
        for (let i = 0; i < 24; i++) Dial.state.lists.push({
          id:"picker-fixture-" + i, name:"Long sample list for viewport sizing " + i, count:i,
        });
      });
      const changeList = activeList.getByRole("button", { name:"Change active list" });
      const listPicker = page.getByRole("dialog", {name:"Change active list"});
      await changeList.tap();
      await listPicker.getByRole("button",{name:/Atlanta Rotation/}).waitFor();
      assert.equal(await listPicker.getByRole("button",{name:/Atlanta Rotation/}).getAttribute("aria-current"),"true");
      const pickerBox = await listPicker.boundingBox();
      assert.ok(pickerBox.x >= 0 && pickerBox.x + pickerBox.width <= width);
      assert.ok(pickerBox.y >= 0 && pickerBox.y + pickerBox.height <= navBox.y);
      const scrollList = listPicker.locator("#fieldListChoices");
      assert.ok(await scrollList.evaluate(el => el.scrollHeight > el.clientHeight));
      const pickerSearch=listPicker.getByRole("searchbox");
      await pickerSearch.fill("office visits");
      assert.equal(await scrollList.locator("li:visible").count(),2);
      await pickerSearch.fill("");
      await listPicker.getByRole("button",{name:"+ New list",exact:true}).scrollIntoViewIfNeeded();
      assert.ok(await scrollList.evaluate(el => el.scrollTop > 0));
      await page.keyboard.press("Escape");
      await listPicker.waitFor({state:"hidden"});
      await changeList.tap();
      await listPicker.getByRole("button",{name:/Office Visits/}).tap();
      await activeList.getByText("Office Visits", { exact:true }).waitFor();
      assert.equal(await page.locator("#list .badge.queued").count(), 0);
      await changeList.tap();
      assert.match(await scrollList.locator("button").first().textContent(),/Office Visits/);
      await listPicker.getByRole("button",{name:/Atlanta Rotation/}).tap();
      await page.locator("#list > li").first().getByRole("img", { name:"In Atlanta Rotation" }).waitFor();
      const swipeRight = locator => locator.evaluate(li => {
        function point(x) { return new Touch({identifier:1,target:li,clientX:x,clientY:100}); }
        li.dispatchEvent(new TouchEvent("touchstart",{bubbles:true,touches:[point(10)]}));
        li.dispatchEvent(new TouchEvent("touchmove",{bubbles:true,touches:[point(110)]}));
        li.dispatchEvent(new TouchEvent("touchend",{bubbles:true,changedTouches:[point(110)]}));
      });
      await swipeRight(page.locator("#list > li").first());
      await page.getByText("Already in list", { exact:true }).waitFor();
      assert.equal(queueWrites.length, 0, "swiping a member keeps it in the active list");
      const newcomer = page.locator("#list > li").last();
      await swipeRight(newcomer);
      const newBadge = newcomer.getByRole("img", {name:"In Atlanta Rotation"});
      await newBadge.waitFor();
      await newcomer.getByRole("button",{name:"Undo"}).tap();
      await newBadge.waitFor({state:"hidden"});
      assert.deepEqual(queueWrites,["save","remove"]);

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
      assert.ok(rowBox.height <= 141, "representative contact fits a compact row with divider spacing");
      assert.equal(await row.locator(".field-inline-divider:visible").count(),0);
      assert.deepEqual(await page.locator("#list > li").first().evaluate(item => {
        const style = getComputedStyle(item);
        return [style.borderBottomWidth, style.borderBottomColor,
          parseInt(style.paddingBottom) + parseInt(getComputedStyle(item.querySelector(".field-advisor-summary")).paddingBottom)];
      }), ["1px","rgb(43, 58, 68)",16]);
      assert.ok(nameBox.x + nameBox.width <= dotsBox.x + 5, "name has its own space beside the menu");
      assert.equal(callBox.y, emailBox.y, "actions share the bottom row");
      for (const box of [callBox, emailBox]) assert.ok(box.width >= 44 && box.height >= 44);
      const badges = row.locator(".contact-badges .badge");
      assert.equal(await badges.count(), 4);
      // The same signed-in account can support multiple reps without taking on their identity.
      await page.evaluate(()=>{
        window.priorGuide=fieldGuide;
        const mk={n:"Matt K.",c:"MK",e:"mk@example.test"},kt={n:"Keith T.",c:"KT",e:"kt@example.test"};
        const data={states:{GA:mk,PA:kt}},grants=[{email:mk.e},{email:kt.e}];
        window.repGuide=Dial.territoryGuide(data,{userDetails:mk.e},grants);
        window.singleGuide=Dial.territoryGuide(data,ME,grants.slice(1));
        fieldGuide=Dial.territoryGuide(data,ME,grants,refreshTerritoryBadges);
        fieldGuide.select("KT");
      });
      assert.equal(await row.locator(".territory-tag").textContent(),"Outside KT · MK");
      assert.equal(await page.evaluate(()=>repGuide.badge("KT","GA").text),"Outside territory · KT");
      assert.equal(await page.evaluate(()=>repGuide.badge("MK","PA")),null);
      assert.equal(await page.evaluate(()=>singleGuide.badge("","GA").text),"Outside KT · MK");
      const startCheck=()=>page.evaluate(()=>{
        const people=[{crd:"11",state:"GA",name:"Jane"},{crd:"12",state:"PA",name:"Joe"}];
        people.sourceList={id:"fixture",excludedIds:["13"]};
        window.territoryResult=fieldEmailReview(people).then(r=>r&&[r.length,r.sourceList.excludedIds]);
      });
      await startCheck();
      const review=page.locator("dialog.territory-review");
      await review.waitFor();
      assert(await review.evaluate(d=>d.scrollWidth<=d.clientWidth+1));
      await review.locator('[value="exclude"]').tap();
      assert.deepEqual(await page.evaluate(()=>territoryResult),[1,["13","11"]]);
      await startCheck();
      await review.locator('[value="all"]').tap();
      assert.deepEqual(await page.evaluate(()=>territoryResult),[2,["13"]]);
      await startCheck();
      await review.locator('section [value="cancel"]').tap();
      assert.equal(await page.evaluate(()=>territoryResult),null);
      assert.equal(await page.evaluate(async()=> (await fieldReview([{state:"GA"}],"call")).length),1);
      await page.evaluate(()=>{fieldGuide.select("");fieldGuide=priorGuide;refreshTerritoryBadges();});
      const [badgeBox,groupBox] = await Promise.all([row.locator(".contact-badges").boundingBox(),
        row.locator(".field-row-actions").boundingBox()]);
      assert.equal(groupBox.width,76);
      assert.ok(badgeBox.x + badgeBox.width <= callBox.x, "wrapped badges have room beside fixed actions");
      assert.equal(await row.locator(".acts svg").count(), 2);

      const sheet = page.locator("#sheet");
      const trigger = row.locator(".who");
      const chevron = row.getByRole("button", {name:"Expand " + advisor[1]});
      const rowTop = row.locator(".field-advisor-summary");
      const metrics = locator => locator.evaluate(el => {
        const rowRect = el.closest(".field-advisor-summary").getBoundingClientRect();
        const rect = el.getBoundingClientRect();
        return [rect.x - rowRect.x, rect.y - rowRect.y, rect.width, rect.height];
      });
      const before = await Promise.all([name,call,email].map(metrics));
      const {height:summaryHeight,y:anchorY} = await rowTop.boundingBox();
      await chevron.tap();
      assert.equal(await trigger.getAttribute("aria-expanded"), "true");
      await row.getByRole("button", {name:"Collapse " + advisor[1]}).waitFor();
      assert.deepEqual(await Promise.all([name,call,email].map(metrics)), before);
      assert.equal((await rowTop.boundingBox()).height, summaryHeight);
      assert.ok(Math.abs((await rowTop.boundingBox()).y - anchorY) <= 2, "the expanded advisor stays at the same height");
      assert.equal(await sheet.isVisible(), false);
      const finderControls = page.locator("#fieldFinderControls");
      const hiddenFinder = () => finderControls.evaluate(el => el.getBoundingClientRect().bottom <= 1);
      assert.equal(await hiddenFinder(), false);
      await page.setViewportSize({width,height:540});
      await page.evaluate(() => scrollBy(0, 40));
      await page.locator("#fieldFinderControls.field-finder-hidden").waitFor({state:"attached"});
      await page.evaluate(() => scrollBy(0, -40));
      await page.locator("#fieldFinderControls:not(.field-finder-hidden)").waitFor({state:"attached"});
      await page.locator("#q").evaluate(input => input.focus({ preventScroll:true }));
      await page.evaluate(() => scrollBy(0, -32));
      await page.evaluate(() => scrollBy(0, 32));
      assert.equal(await hiddenFinder(), false, "focused search keeps the controls visible");
      await page.locator("#q").evaluate(input => input.blur());
      await page.evaluate(() => scrollTo(0, 0));
      await page.setViewportSize({width,height:750});

      const detail = row.locator(".field-advisor-detail");
      const dividers = detail.locator(".field-inline-divider");
      assert.equal(await dividers.count(),0);
      const contactLine = detail.locator(".field-inline-contact");
      const addAct=detail.getByRole("button",{name:"Add to ACT!",exact:true});
      await addAct.waitFor();
      assert(await addAct.evaluate(el=>el.offsetHeight>=44 && el.getBoundingClientRect().bottom<=el.closest(".field-advisor-detail").querySelector(".field-inline-contact").getBoundingClientRect().top));
      const numberLink = contactLine.getByRole("link", {name:"(404) 555-0101", exact:true});
      assert.equal(await numberLink.getAttribute("href"), "tel:4045550101");
      const addressLink = contactLine.getByRole("link", {name:"andrew@example.test", exact:true});
      assert.equal(await addressLink.getAttribute("href"), "mailto:andrew@example.test");
      assert.equal(await addressLink.getAttribute("data-mail"), null);
      const building = detail.getByRole("button",{name:"1 other advisor in this building",exact:true});
      await building.waitFor();
      const buildingY = (await building.boundingBox()).y;
      assert.ok((await contactLine.boundingBox()).y < buildingY);
      assert.ok(buildingY > (await detail.locator(".field-office").boundingBox()).y);
      assert.ok((await numberLink.boundingBox()).y < (await addressLink.boundingBox()).y);
      await building.tap();
      const buildingRoster = page.getByRole("dialog",{name:"Other advisors in this building"});
      await buildingRoster.getByText("Jane Prospect",{exact:true}).waitFor();
      assert.equal(await buildingRoster.getByText(advisor[1],{exact:true}).count(),0);
      await buildingRoster.locator(".who").tap();
      assert.equal(await sheet.isVisible(),false);
      await buildingRoster.getByRole("button",{name:"Log meeting"}).tap();
      const logSheet = page.getByRole("dialog",{name:"Log meeting"});
      const activityDay=logSheet.locator("select[data-ca-day]");
      const activityDates=await activityDay.locator("option").evaluateAll(nodes=>nodes.map(n=>n.value));
      assert.equal(activityDates.length,15);
      assert.equal(Date.parse(activityDates[0])-Date.parse(activityDates[14]),14*86400000);
      await activityDay.selectOption(activityDates[14]);
      const materials=logSheet.locator("[data-ca-material]");
      await materials.locator("option").nth(2).waitFor({state:"attached"});
      assert.equal(await materials.locator("option").nth(1).textContent(),"All-Cap Value Portfolio Discussion");
      await materials.selectOption({index:1});
      assert.equal(await logSheet.locator("[data-remove-material] span").first().textContent(),"All-Cap Value Portfolio Discussion");
      await logSheet.locator("[data-ca-follow]").selectOption("date");
      const sizesLog=await logSheet.locator(".ca-log-fields :is(select,input)").evaluateAll(nodes=>nodes.map(el=>{
        const box=el.getBoundingClientRect();
        return [box.x,box.width,box.height,getComputedStyle(el).fontSize];
      }));
      assert.equal(sizesLog.length,4);
      assert.equal(await activityDay.inputValue(),activityDates[14]);
      assert.deepEqual(await logSheet.locator(".ca-log-fields input[type=date]").evaluateAll(nodes=>
        nodes.map(n=>getComputedStyle(n).alignItems)),["center"]);
      assert(sizesLog.every(([x,w,h,f])=>x===sizesLog[0][0] && w===sizesLog[0][1] && h===44 && f==="16px"),JSON.stringify(sizesLog));
      assert(await logSheet.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
      await logSheet.locator("[data-remove-material]").tap();
      await logSheet.locator("[data-ca-follow]").selectOption("");
      await logSheet.getByRole("button",{name:"Cancel",exact:true}).tap();
      await buildingRoster.getByRole("button",{name:"Ranked"}).tap();
      await buildingRoster.getByText("No matching advisors").waitFor();
      assert.equal(await page.locator("#chips [data-chip=ranked]").getAttribute("aria-pressed"),"false");
      await buildingRoster.getByRole("button",{name:"Close",exact:true}).tap();
      assert.equal(await building.evaluate(node => node === document.activeElement),true);
      await detail.getByRole("button", {name:/Harbour Team/}).tap();
      const roster = page.getByRole("dialog", {name:"Harbour Team"});
      await roster.getByText("Alex Advisor", {exact:true}).waitFor();
      await roster.locator("[data-outreach]").tap();
      const outreachMenu = page.locator(".outreach-picker");
      assert.deepEqual(await outreachMenu.locator("[data-actions] svg").evaluateAll(nodes=>nodes.map(el=>{
        const style=getComputedStyle(el);
        return [style.fill,style.stroke===getComputedStyle(el.parentElement).color,style.width];
      })),Array(3).fill(["none",true,"18px"]));
      await outreachMenu.locator("[data-actions] button").nth(1).tap();
      await outreachMenu.locator("input[type=search]").fill("harbour team");
      assert.equal(await outreachMenu.locator("[data-people] input").count(),2);
      await outreachMenu.locator("[data-all]").tap();
      assert(await outreachMenu.locator("[data-go]").isDisabled());
      await outreachMenu.locator("[data-all]").tap();
      await outreachMenu.locator("input[type=search]").fill("");
      await outreachMenu.locator("[data-people] input").first().uncheck();
      assert.equal(await outreachMenu.locator("[data-go]").innerText(),"Review email (1)");
      assert(await outreachMenu.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
      await outreachMenu.locator("[data-cancel]").tap();
      assert(await roster.isVisible());
      assert.deepEqual(await roster.locator(".nm").allTextContents(),["Alex Advisor",advisor[1]]);
      assert.match(await roster.locator("[data-team-book]").innerText(),/\$3\.5M/);
      assert.equal(await roster.locator(".call").first().getAttribute("href"),"tel:4045550199");
      assert.equal(await roster.locator(".mail").first().getAttribute("data-mail"),"5555421");
      const teammateRow = roster.locator(".roster-rows > li").first();
      await swipeRight(teammateRow);
      const teammateBadge = teammateRow.getByRole("img",{name:"In Atlanta Rotation"});
      await teammateBadge.waitFor();
      assert.equal(queues[0].items.at(-1).crd,"5555421");
      await teammateRow.getByRole("button",{name:"Undo"}).tap();
      await teammateBadge.waitFor({state:"hidden"});
      await roster.locator(".who").first().tap();
      await roster.getByRole("button",{name:"Log call"}).waitFor();
      await roster.getByRole("searchbox").fill("Harbour");
      assert.equal(await roster.locator(".nm").count(),1);
      await roster.locator(".who").tap();
      await roster.getByRole("button",{name:/other advisor in this building/}).tap();
      await buildingRoster.getByRole("button",{name:/Back/}).tap();
      assert.equal(await roster.getByRole("searchbox").inputValue(),"Harbour");
      assert.equal(await roster.locator(".who").getAttribute("aria-expanded"),"true");
      await roster.getByRole("button", {name:"Close",exact:true}).tap();
      assert.equal(await trigger.getAttribute("aria-expanded"), "true");
      const table = detail.getByRole("table", {name:"EIC assets"});
      await table.getByRole("columnheader",{name:"Team"}).waitFor();
      assert.deepEqual(await table.locator("thead th").allTextContents().then(v => v.map(t => t.trim())),
        ["EIC Assets","Individual","Team"]);
      assert.equal(await table.locator("tbody tr").count(),3);
      assert.ok(!(await table.innerText()).includes("ⓘ"));
      await table.getByRole("button",{name:/\$3\.5M.*2 accounts/}).tap();
      await page.locator(".ca-icon-tip").getByText(/2 accounts across 2 members/).waitFor();
      await page.keyboard.press("Escape");
      assert.deepEqual(await table.locator("tbody th").allTextContents(),["ACV","LCV","Total"]);
      assert.match(await table.locator("tbody tr").last().innerText(),/Total.*\$1\.5M.*\$3\.5M/);
      const fieldHistory = detail.locator("[data-contact-activity]");
      const logCallBox=await fieldHistory.locator('[data-ca-open="call"]').boundingBox();
      const meetingBox=await fieldHistory.locator('[data-ca-open="meeting"]').boundingBox();
      assert.ok(Math.abs(logCallBox.width-meetingBox.width)<0.1,"equal columns within browser subpixel rounding");
      assert.equal(logCallBox.height,meetingBox.height);
      assert.ok(logCallBox.height>=44);
      const logEmail=fieldHistory.locator('[data-ca-open="email"]');
      assert.equal((await logEmail.boundingBox()).height,meetingBox.height);
      await logEmail.click();
      const logPane=page.locator(".ca-sheet[open]");
      assert.equal(await logPane.locator("select[data-ca-day] option").count(),15);
      await logPane.locator("[data-ca-note]").fill("Discussed portfolio priorities");
      assert.equal(await logPane.locator(".ca-save").isEnabled(),true);
      assert.equal(await logPane.locator(".ca-save").innerText(),"Log to ACT!");
      assert.equal(await logPane.locator("[data-ca-product]").count(),5);
      assert.equal(await logPane.locator("[data-ca-follow],[data-ca-picker]").count(),0);
      await logPane.locator('[data-ca-product="LCV"]').tap();
      await logPane.locator("[data-ca-material]").selectOption({index:1});
      assert.equal(await logPane.locator("[data-remove-material]").count(),1);
      assert.equal(await logPane.locator('[data-ca-product="LCV"]').getAttribute("aria-pressed"),"true");
      assert.equal(await logPane.locator("[data-ca-note]").inputValue(),"Discussed portfolio priorities");
      await logPane.locator("[data-ca-note]").fill("");
      assert.equal(await logPane.locator(".ca-save").isDisabled(),true);
      page.once("dialog",dialog=>dialog.accept());
      await logPane.locator(".ca-cancel").click();
      await logPane.waitFor({state:"hidden"});
      const tabs = fieldHistory.getByRole("group",{name:"Filter activity"});
      assert.equal(await tabs.evaluate(node => getComputedStyle(node).borderBottomWidth),"0px");
      assert.equal(await tabs.getByRole("button",{name:/^All /}).evaluate(node =>
        getComputedStyle(node).borderBottomColor),"rgb(80, 212, 188)");
      const entries = fieldHistory.locator(".ca-compact-item");
      await fieldHistory.getByRole("button", {name:/View all 6/}).waitFor();
      assert.equal(await entries.count(),3);
      for (const stamp of await entries.locator("summary time").allTextContents())
        assert.match(stamp, /\b\d{4}\b/);
      assert.equal(await row.locator(".field-touch").count(),1);
      assert.ok((await fieldHistory.boundingBox()).height <= 450);
      assert.ok((await detail.boundingBox()).height <= 800);
      assert.equal(await entries.first().locator(".ca-compact-detail").isVisible(),false);
      await entries.first().locator("summary").tap();
      await entries.first().locator(".ca-compact-detail").getByText("Unique ETF meeting note.").waitFor();
      await entries.first().locator("summary").tap();
      await fieldHistory.getByRole("button", {name:/View all 6/}).tap();
      assert.equal(await entries.count(),6);
      await fieldHistory.getByRole("button", {name:/Show less/}).tap();
      assert.equal(await entries.count(),3);

      const other = page.locator("#list > li").nth(1).locator(".who");
      await other.tap();
      await page.getByText("No activity yet", {exact:true}).waitFor();
      assert.equal(await trigger.getAttribute("aria-expanded"), "false");
      assert.equal(await other.getAttribute("aria-expanded"), "true");
      assert.equal(await page.locator("#list .field-advisor-detail:visible").count(), 1);
      await trigger.tap();
      const scrollBefore = await page.evaluate(() => scrollY);
      await dots.tap();
      const picker = page.getByRole("dialog", { name: advisor[1] });
      await picker.getByRole("button",{name:/Remove from Atlanta Rotation/}).tap();
      await row.getByRole("img",{name:"In Atlanta Rotation"}).waitFor({state:"hidden"});
      await picker.getByRole("button",{name:/Add to Atlanta Rotation/}).tap();
      await row.getByRole("img",{name:"In Atlanta Rotation"}).waitFor();
      assert.deepEqual(queueWrites,["save","remove","save","remove","remove","add"]);
      await picker.getByRole("button",{name:"Choose list…"}).tap();
      await picker.getByRole("button", { name: "Atlanta Rotation 1" }).waitFor();
      await picker.getByRole("link",{name:"Credentials"}).waitFor();
      await picker.getByRole("button", { name: "Close list picker" }).tap();
      await picker.waitFor({ state: "hidden" });
      assert.equal(await page.evaluate(() => scrollY), scrollBefore);
      assert.equal(await trigger.getAttribute("aria-expanded"), "true");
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
      assert.equal(await sheet.isVisible(),false);

      await call.tap();
      await prompt.getByRole("button", { name: "Connected", exact:true }).tap();
      const connectedForm = page.getByRole("dialog", { name: "Call · Connected", exact: true });
      const callNote = connectedForm.getByRole("textbox", { name: "Note on call" });
      assert.equal(await callNote.evaluate(note => getComputedStyle(note).backgroundColor), "rgb(16, 23, 29)");
      await connectedForm.getByRole("button", { name:"Remove Bo Ladyman" }).tap();
      await connectedForm.getByRole("button", { name:"Remove Christopher (Andrew) Harbour" }).tap();
      assert.equal(await connectedForm.getByRole("button", { name:/Remove Bo Ladyman/ }).count(), 0);
      assert.equal(await connectedForm.locator("[data-ca-dictate]").count(),0);
      await connectedForm.getByText(/microphone on your keyboard/).waitFor();
      await callNote.tap();
      assert.equal(await callNote.evaluate(note=>note===document.activeElement),true);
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
      await attendees.getByRole("button",{name:/Alex Advisor/}).waitFor();
      assert.equal(await attendees.locator("h5").first().textContent(),"Teammates");
      assert.ok(await attendees.evaluate(p => p.querySelector("input").getBoundingClientRect().bottom <= p.querySelector(".ca-picker-results").getBoundingClientRect().top));
      await attendees.getByRole("button",{name:"Allen White"}).waitFor();
      assert.ok(await attendees.locator(".ca-picker-results").evaluate(node => node.clientHeight >= 88));
      await attendees.getByRole("button",{name:/Show more/}).tap();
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
      await detail.locator(".ca-row-fresh .ca-compact-note").getByText("Send the material on Thursday.").waitFor({state:"attached"});
      await detail.locator(".ca-confirmation").getByText(/Call logged/).waitFor();
      assert.deepEqual([...activities[0].omitDefaultAttendees].sort(), ["contact","self"]);
      assert.equal(activities[0].source, "dialer_prompt");
      assert.deepEqual(activities[0].products, ["LCV", "ACV", "ETF"]);
      assert.deepEqual(activities[0].attendees.map(person => person.id), ["julia@eicatlanta.com"]);
      assert.equal(activities[0].note, "Send the material on Thursday.");

      await detail.getByRole("button", { name: "Log meeting", exact:true }).tap();
      const meeting = page.getByRole("dialog", { name:"Log meeting", exact:true });
      await meeting.waitFor();
      assert.equal(await activeList.isVisible(), false);
      assert.equal(await detail.locator("[data-ca-recent]").isVisible(),true);
      assert.equal(await sheet.isVisible(), false);
      assert.equal(await meeting.getByRole("group", { name: "Call result" }).count(), 0);
      const meetingNote = meeting.getByRole("textbox", { name:"Note on meeting" });
      assert.equal(await meeting.locator("[data-ca-dictate]").count(),0);
      await meeting.getByText(/microphone on your keyboard/).waitFor();
      await meetingNote.tap();
      await meetingNote.fill("Reviewed");
      await meetingNote.blur();
      await meetingNote.tap();
      assert.equal(await meetingNote.inputValue(),"Reviewed");
      assert.equal(await meetingNote.evaluate(note => getComputedStyle(note).backgroundColor), "rgb(16, 23, 29)");
      await meetingNote.fill("Reviewed the portfolio.");
      await meeting.getByRole("button", { name: "Save meeting" }).tap();
      await meeting.waitFor({ state:"hidden" });
      await activeList.waitFor({state:"visible"});
      assert.equal(await trigger.getAttribute("aria-expanded"), "true");
      await detail.locator(".ca-row-fresh .ca-compact-note").getByText("Reviewed the portfolio.").waitFor();
      assert.equal(activities[1].activityType, "meeting");
      assert.equal(activities[1].note, "Reviewed the portfolio.");

      await detail.getByRole("button", { name: "Log call", exact:true }).tap();
      await prompt.waitFor();
      assert.doesNotMatch(await prompt.innerText(), /Dialed /);
      await prompt.getByRole("button", { name:"Connected", exact:true }).tap();
      await connectedForm.waitFor();
      assert.equal(await callNote.evaluate(note => getComputedStyle(note).backgroundColor), "rgb(16, 23, 29)");
      assert.equal(await connectedForm.getByRole("group", { name:"Products" }).getByRole("button").count(), 5);
      await connectedForm.getByRole("button", { name:"Cancel", exact:true }).tap();
      await connectedForm.waitFor({ state:"hidden" });
      assert.equal(await trigger.getAttribute("aria-expanded"), "true");
      assert.equal(await sheet.isVisible(), false);
      await detail.getByRole("button", { name: "Log call", exact:true }).tap();
      await prompt.getByRole("button", { name:"Voicemail", exact:true }).tap();
      await prompt.waitFor({state:"hidden"});
      await activeList.waitFor({state:"visible"});
      assert.equal(activities.length, 3);
      assert.equal(activities[2].result, "voicemail");
      await detail.locator(".ca-row-fresh .ca-compact-result").getByText("Voicemail").waitFor();
      await email.tap();
      await page.waitForFunction(crd => window.testEmailCrd === crd, advisor[0]);
      assert.equal(await sheet.isVisible(), false);
      assert.equal(writes.length, 0);

      await page.locator("#settingsBtn").tap();
      for(const [id,control] of [["preferences","#setRadius"],["calling","#setAuto"],["email","[data-signature-settings]"],["account","#setSignOut"]]){
        await page.locator(`[data-settings-to="${id}"]`).tap();
        assert.equal(await page.locator(control).evaluate(n=>!!n.closest("[data-settings-page]:not([hidden])")),true);
        assert(await page.locator("#settings").evaluate(n=>n.scrollWidth<=n.clientWidth+1));
        await page.locator("[data-settings-back]").tap();
      }
      await page.locator("[data-field-work-open]").tap();
      const work = page.getByRole("dialog", { name: "Needs attention" });
      await work.getByText("Mark done", { exact: true }).tap();
      await work.getByText(/Nothing waiting/).waitFor();
      assert.deepEqual(writes, [["/api/email", { op: "reply_state", crd: advisor[0], state: "done" }]]);
      await work.getByRole("button", { name: "Close Needs attention" }).tap();
      await page.locator("#settingsClose").tap();

      const search = page.locator("#q");
      await page.evaluate(crd => Dial.state.dnc.set(crd, { by: "fixture" }), blocked[0]);
      await search.fill("lee quill");
      const unplaced=page.locator("#list > li").filter({hasText:"Lee Quill"});
      await unplaced.locator("[data-call]").waitFor();
      await unplaced.locator("[data-mail]").waitFor();
      await search.fill("rob quill");
      const extra=page.locator("#list > li").filter({hasText:"Robin Quill"});
      await extra.getByText("National Firm").waitFor();
      await extra.locator(".badge.rank").waitFor();
      assert.equal(await extra.locator(".acts:visible").count(),0);
      await extra.locator(".who").tap();
      await extra.getByText(/No phone or email available/).waitFor();
      await extra.getByRole("link",{name:/Directions to 100 Peachtree Street/i}).waitFor();
      assert(await page.evaluate(async()=>{
        const row=await resolveFieldRow({crd:"7770001",name:"Robin Quill"});
        return row?.directoryOnly && !snapshotOf(row).emailConfirmed && !snapshotOf(row).phone;
      }));
      await search.fill("faraway");
      const remoteRow = page.locator("#list > li").filter({ hasText: remote[1] });
      await remoteRow.getByRole("link", { name: "Call " + remote[1] }).waitFor();
      assert.equal(await remoteRow.count(),1,"a directory hit and Field tile share one advisor");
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
      const remoteDetail = remoteRow.locator(".field-advisor-detail");
      assert.equal(await remoteDetail.getByRole("button",{name:/advisor.*in this building/}).count(),0);
      assert.equal(await remoteDetail.locator("table.ca-assets-inline").count(),0);
      const showAll = remoteDetail.getByRole("button", {name:/View all 11/});
      await showAll.waitFor();
      await remoteDetail.getByRole("button", {name:/^Meetings /}).tap();
      assert.equal(await remoteDetail.locator(".ca-compact-item").count(),3);
      assert.doesNotMatch(await remoteDetail.locator("[data-ca-recent]").innerText(), /Call|Email/);
      await remoteDetail.getByRole("button", {name:/^All /}).tap();

      assert.match(await remoteDetail.locator(".ca-compact-item time").first().textContent(), /Dec 11, \d{4}/);
      await showAll.tap();
      const fullHistory = page.getByRole("dialog", {name:"Activity history for " + remote[1]});
      assert.equal(await fullHistory.locator(".ca-row").count(),11);
      await fullHistory.getByRole("button", {name:"Done"}).tap();
      await remoteRow.locator("[data-person-actions]").tap();
      await page.getByRole("button",{name:"Open in ACT!"}).tap();
      const actContact = page.getByRole("dialog",{name:"ACT! contact · " + remote[1]});
      await actContact.getByText("540 Verified Way, Suite 2, Seattle, WA 98101").waitFor();
      await actContact.getByRole("button",{name:"Close",exact:true}).tap();
      assert.equal(await remoteRow.locator(".who").getAttribute("aria-expanded"),"true");
      await listsTab.tap();
      await page.getByRole("searchbox",{name:"Search lists"}).fill("Office Visits");
      await listsPage.locator(".field-directory-row").filter({hasText:"Office Visits"}).tap();
      await listsPage.getByRole("button",{name:"Add people"}).tap();
      const people = page.getByRole("dialog",{name:"Add people to Office Visits"});
      const addSearch = people.getByRole("searchbox");
      assert.equal(await addSearch.evaluate(node => node === document.activeElement), true);
      const [dialogBox, addSearchBox] = await Promise.all([people.boundingBox(), addSearch.boundingBox()]);
      assert.ok(dialogBox.x >= 0 && dialogBox.x + dialogBox.width <= width);
      assert.ok(addSearchBox.width >= dialogBox.width - 36);
      await addSearch.fill("Avery");
      const addResult = people.getByRole("button",{name:/Avery Faraway.*Add/});
      await addResult.waitFor();
      assert.ok((await addResult.boundingBox()).height >= 44);
      await addResult.tap();
      assert.equal(await people.getByRole("button",{name:/Avery Faraway.*Added/}).isDisabled(),true);
      await people.getByRole("status").getByText("Avery Faraway is on Office Visits.").waitFor();
      await people.getByRole("button",{name:"Close",exact:true}).tap();
      await listsPage.getByRole("searchbox",{name:"Search members"}).fill("Avery");
      await listsPage.getByRole("button",{name:/Avery Faraway.*Remote Advisory/}).waitFor();
      assert.equal(await page.evaluate(() => Dial.state.listId),"custom");
      const rules=listsPage.locator('[data-rules="members"]');
      await rules.locator("summary").tap();
      await rules.getByLabel("Email reply condition").selectOption("within");
      await rules.getByLabel("Last meeting condition").selectOption("none");
      await listsPage.locator("#fieldMemberRows .who").waitFor();
      await rules.getByLabel("Last meeting condition").selectOption("within");
      await listsPage.getByText("No matching members.").waitFor();
      await rules.getByLabel("Last meeting condition").selectOption("");
      await rules.getByLabel("Email reply condition").selectOption("");
      await rules.locator("summary").tap();
      await listsPage.locator('[data-member-filter="call"]').tap();
      await listsPage.getByText("No matching members.").waitFor();
      await listsPage.locator('[data-member-filter="email"]').tap();
      await listsPage.locator("#fieldMemberRows .who").waitFor();
      await listsPage.locator("#memberDays").selectOption("60");
      await listsPage.getByText("No matching members.").waitFor();
      await listsPage.locator("#memberScope").selectOption("team");
      await listsPage.locator('[data-member-filter="both"]').tap();
      await listsPage.getByText("No matching members.").waitFor();
      await listsPage.locator("#memberDays").selectOption("30");
      await listsPage.locator('[data-member-filter="email"]').tap();
      await listsPage.locator("#fieldMemberRows .who").waitFor();
      assert.match(await listsPage.locator('[data-lists="email"]').first().textContent(),/Email 1/);
      await listsPage.locator("#memberSort").selectOption("assets");
      await listsPage.locator("#fieldMemberRows .who").tap();
      await listsPage.getByRole("link",{name:/Directions to 540 Verified Way/}).waitFor();
      await listsPage.getByRole("button",{name:"Log call",exact:true}).waitFor();
      assert.equal(await page.evaluate(() => Dial.state.listId),"custom");
      const practiceItems = [advisor, remote].map(person => ({
        crd:person[0], name:person[1], firm:person[3], phone:person[6], email:person[8],
      }));
      queues.push({id:"practice",name:"Practice calls",items:practiceItems,cycle:1,
        cycleStartedUtc:new Date().toISOString()});
      await listsPage.locator('[data-ledit="back"]').tap();
      await page.getByRole("searchbox",{name:"Search lists"}).fill("Practice calls");
      await page.evaluate(async () => { await Dial.loadLists(); renderLists(); });
      await listsPage.getByRole("group",{name:"Actions for Practice calls"}).getByRole("button",{name:"Call",exact:true}).tap();
      const queuePanel = page.locator("#session");
      await queuePanel.getByText("0 of 2 worked",{exact:true}).waitFor();
      await queuePanel.getByRole("heading",{name:advisor[1],exact:true}).waitFor();
      const beforeSave = writes.length;
      await queuePanel.locator(".sess-information .ca-compact-item").first().waitFor();
      assert.equal(await queuePanel.locator(".contact-badges .queued").count(),0);
      const queueConnected = queuePanel.getByRole("button",{name:"Connected",exact:true});
      const queueNoAnswer = queuePanel.getByRole("button",{name:"No answer",exact:true});
      const skip = queuePanel.getByRole("button",{name:"Skip",exact:true});
      assert.equal(await queueConnected.evaluate(button => getComputedStyle(button).backgroundColor),
        await queueNoAnswer.evaluate(button => getComputedStyle(button).backgroundColor));
      assert.equal((await skip.boundingBox()).height,(await queueNoAnswer.boundingBox()).height);
      await queuePanel.getByText("More options",{exact:true}).tap();
      assert.deepEqual(await queuePanel.locator(".sess-more button").allTextContents().then(labels => labels.map(s => s.trim())),
        ["Wrong number","Do not call"]);
      await queuePanel.locator("#autoDial").check();
      await queueConnected.tap();
      const queueForm = page.getByRole("dialog",{name:/Call.*Connected/});
      await queueForm.waitFor();
      assert.equal(await queueForm.getByRole("heading").evaluate(heading => getComputedStyle(heading).outlineStyle),"none");
      assert.equal(await queuePanel.locator(".sess-count").count(),0);
      assert.equal(writes.length,beforeSave);
      await queueForm.getByRole("button",{name:/All-Cap Value/}).tap();
      assert.equal(await queueForm.locator("[data-ca-dictate]").count(),0);
      await queueForm.getByText(/microphone on your keyboard/).waitFor();
      await queueForm.locator("[data-ca-follow]").selectOption("0");
      await queueForm.getByRole("textbox",{name:"Note on call"}).fill("Sample dictation");
      await queueForm.getByRole("button",{name:"Save call"}).tap();
      await queuePanel.getByRole("heading",{name:remote[1],exact:true}).waitFor();
      assert.equal(writes.length,beforeSave+1);
      assert.equal(writes.at(-1)[1].disposition,"connected");
      assert.deepEqual(writes.at(-1)[1].products,["ACV"]);
      assert.doesNotMatch(writes.at(-1)[1].note,/Products discussed:/);
      assert.match(writes.at(-1)[1].note,/Sample dictation/);
      await queuePanel.getByText("1 of 2 worked",{exact:true}).waitFor();
      await queuePanel.locator(".sess-count").waitFor();
      await queuePanel.getByRole("button",{name:"Voicemail",exact:true}).tap();
      await queuePanel.waitFor({state:"hidden"});
      assert.equal(writes.at(-1)[1].disposition,"voicemail");
      assert.deepEqual(errors, []);
      console.log("Field layout and queue actions verified at " + width
        + " px (sample row height " + Math.round(rowBox.height) + " px)");
      await page.close();
    }
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
