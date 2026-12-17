const {chromium}=require(process.env.PLAYWRIGHT_MODULE),fs=require('fs'),path=require('path'),assert=require('assert/strict');
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_EXECUTABLE});
 try{
 const page=await browser.newPage({viewport:{width:1440,height:980},colorScheme:'dark',serviceWorkers:'block'});
 async function waitFor(read){
   for (let i=0;i<80;i++){if(await read()) return;await page.waitForTimeout(75)}
   throw Error("Timed out: "+read);
 }
 const errors=[];page.on("pageerror",e=>{errors.push(e.message);console.log(e.stack.slice(0,400))});
 page.setDefaultTimeout(5500);
 const data=process.env.MAP_FIXTURE;
 const app=path.resolve(__dirname,'../webapp');
 const now=new Date().toISOString(), key='1234567';
 await page.route("**/*",route=>{
 const r=route.request(),u=new URL(r.url());
 if(u.hostname!=='fixture.test'||r.method()!=='GET') return route.abort();
 const name=u.pathname.slice(1)||'index.html';
 if(name.startsWith('api/')||name.startsWith('.auth')){
 const obj=u.searchParams.get('mode')==='person'?{contacts:[{
   contactKey:'act-0123456789abcdef0123456789',name:'Mr. Example Person',company:'Sample Advisors',
   email:'example@sample.test',emailApproved:true,primary:{city:'Atlanta',state:'GA'}
 }]}:name==='.auth/me'?{clientPrincipal:{userDetails:'rep@example.test'}}:
 u.searchParams.has("staff")?{self:{id:"rep@eicatlanta.com"},people:[
   {id:"rep@eicatlanta.com",name:"Example Rep"},{id:"owner@eicatlanta.com",name:"External Rep"},
   {id:"desk@eicatlanta.com",name:"Sales Desk",aliases:["Desk User"]}]}:
 u.searchParams.has("delegated")?{owners:[{id:"owner-id",email:"owner@eicatlanta.com"}]}:
 u.searchParams.has("field_history")?{events:[
   {kind:"call",name:"Test advisor",at:now,label:"Connected",note:"Call note"},
   {kind:"meeting",name:"Test advisor",at:now,note:"Meeting note"},
   {kind:"email",name:"Test batch",at:now,batchId:"sample",status:"paused",sent:3,recipients:10}
 ]}:
 u.searchParams.has("relationships")?{connected:[[key,now]],meetings:[["999",now]]}:
 u.searchParams.has("timeline")?{rows:[{kind:"call",at:now,id:"abc",label:"Call · Voicemail",by:"Matt Keeter",source:"Map",note:"Example message"}],last:now}:
 {entries:[[key,now]],replyEntries:[[key,now],["999",now]],events:[],items:[],settings:{},lists:[],audiences:[]};
 return route.fulfill({json:obj});
 }
 const file=path.join(name.startsWith('data/')||name.startsWith('vendor/')?data:app,name);
 return fs.existsSync(file)?route.fulfill({path:file}):route.fulfill({status:404,body:''});
 });
 await page.goto("https://fixture.test/",{waitUntil:'domcontentloaded'});
 await page.waitForSelector("#geoKind",{state:"attached"});
 await page.waitForTimeout(1300);
 assert.equal(await page.locator("#selectsOnly").isChecked(),true);
 assert.equal(await page.locator("#filterPane > summary").count(),0);
 if(await page.locator('[data-training-video="dismiss"]').isVisible())await page.locator('[data-training-video="dismiss"]').click();
 const firmSummary=page.locator('#filterPane details:has(#firmPanel)>summary');
 assert.equal(await page.locator("#filterPane details.filter-group[open]").count(),0);
 await firmSummary.click();
 assert.equal(await page.locator("#firmPanel").isVisible(),true);
 const origin=await firmSummary.boundingBox();
 await firmSummary.click();
 assert.deepEqual(await firmSummary.boundingBox(),origin);
 await firmSummary.click();
 assert.deepEqual(await firmSummary.boundingBox(),origin);
 await page.fill('#globalSearch','example@sample.test');
 const hit=page.locator('#advisorResults [data-act-hit]');
 await hit.waitFor();
 assert.equal(await hit.locator('.roster-act.linked').textContent(),'ACT!');
 assert.equal(await hit.locator('.no-crd').textContent(),'No CRD');
 assert.equal(await page.getByText(/No advisor match/).count(),0);
 await hit.click();
 await page.locator('#firmOverview .desk-act-contact [data-act-email]').waitFor();
 assert.equal(await page.locator('#firmOverviewName .no-crd').textContent(),'No linked CRD');
 assert.equal(await page.locator('dialog.act-dialog').count(),0);
 await page.locator('#firmOverviewClose').click();
 await page.fill('#globalSearch','');
 assert.equal(await page.locator('[data-clear-filter="selects"]').count(),1);
 await page.evaluate(async()=>{
   document.querySelector("#geoControls").closest("details").open=true;
   await switchScope("GA");
 });
 await page.waitForTimeout(1100);
 if(await page.locator('[data-training-video="dismiss"]').isVisible())await page.locator('[data-training-video="dismiss"]').click();
 assert.equal(await page.isVisible("#resetAll"),false);
 for(const width of [1366,1024,1100,1241,1381,1440]){
   await page.setViewportSize({width,height:900});
   const layout=await page.evaluate(()=>{
     const bounds=s=>document.querySelector(s).getBoundingClientRect();
     const map=bounds("#map"),stats=bounds("#statsBar");
     return [map.top,stats.left>=map.left,stats.right<bounds(".nav-end").left,Math.abs(map.left+map.right-stats.left-stats.right)];
   });
   assert.deepEqual(layout.slice(0,3),[58,true,true]);
   if(width>1200)assert(layout[3]<2);
 }
 await page.click("#activityHistory");
 await page.click('#activityDrawer [data-kind="email"]');
 assert.match(await page.innerText(".activity-stream"),/Partially sent.*Paused/);
 assert(await page.evaluate(()=>{
   const stream=document.querySelector(".activity-stream"),drawer=document.querySelector("#activityDrawer");
   stream.innerHTML=stream.innerHTML.repeat(40);
   return drawer.getBoundingClientRect().width===480 && stream.scrollHeight>stream.clientHeight &&
     stream.scrollWidth===stream.clientWidth && stream.querySelector("time").getBoundingClientRect().right<=stream.getBoundingClientRect().right-9;
 }));
 await page.fill('#activityDrawer input[type="search"]','Partially sent');
 assert.equal(await page.locator(".activity-stream button").count(),1);
 await page.fill('#activityDrawer input[type="search"]','');
 assert.equal(await page.locator(".activity-stream details").count(),0);
 await page.click('#activityDrawer [data-kind="meeting"]');
 assert.match(await page.innerText(".activity-stream"),/Meeting note/);
 await page.keyboard.press("Escape");
 for(const target of ['[data-email="history"]','[data-email="open-batch"]']){
   await page.click("#activityHistory");
   await page.click("#activityDrawer "+target);
   await page.locator("#emailComposerBack").waitFor();
   assert.equal(await page.locator("#activityDrawer[open]").count(),0);
   await page.click("#emailComposerBack .email-head button");
   await page.locator("#emailComposerBack").waitFor({state:"hidden"});
   assert.equal(await page.locator("#activityDrawer[open]").count(),0);
   assert.equal(await page.evaluate(()=>document.activeElement.id),"activityHistory");
 }
 await page.click('#quickFilters [data-quick="crm"]');
 assert(await page.evaluate(()=>quickAct && ALL.every(f=>!passesFilters(f.properties)||linkedToAct(f.properties.id))));
 await page.click('#quickFilters [data-quick="crm"]');
 assert.deepEqual(await page.locator("#quickFilters button").allTextContents(),["Email","Phone","In ACT!","EIC Assets","Ranked"]);
 assert.deepEqual(await page.locator("#filterPane .filter-group>summary div").evaluateAll(nodes=>nodes.map(n=>n.firstChild.textContent)),
  ["Firms in view","Sales activity","EIC relationships","Advisors and rankings","Firm AUM","Saved filters"]);
 await page.click('[data-quick="email"]');
 assert(await page.evaluate(()=>quickEmail && ALL.every(f=>!passesFilters(f.properties)||contactFor(f.properties.id)?.e)));
 await page.click('[data-quick="phone"]');
 assert(await page.evaluate(()=>quickPhone && quickEmail && captureAudienceDefinition().version===5 &&
  ALL.every(f=>{const c=contactFor(f.properties.id);return !passesFilters(f.properties)||!!(c?.e&&(c.w||c.c))})));
 await page.click('[data-quick="email"]');
 assert(await page.evaluate(()=>quickPhone && !quickEmail && ALL.every(f=>{const c=contactFor(f.properties.id);return !passesFilters(f.properties)||!!(c?.w||c?.c)})));
 await page.click('[data-quick="phone"]');
 const peopleSummary=page.locator('#filterPane details:has(#directOnly)>summary');
 await peopleSummary.click();
 await page.locator('label:has(#directOnly)').click();
 assert(await page.evaluate(()=>quickDirect && !dynamicAudienceIssue() && captureAudienceDefinition().filters.quickDirect));
 await page.locator('label:has(#directOnly)').click();
 await peopleSummary.click();
 await page.locator("#panel").evaluate(p=>p.scrollTop=0);
 assert.equal(await page.locator("#firms .frow").count(),6);
 await page.click("#showMoreFirms");
 assert(await page.locator("#firms .frow").count()>6);
 await page.locator("#panel").evaluate(p=>p.scrollTop=1500);
 await page.locator("#collapseFirms").click({trial:true});
 assert(await page.evaluate(()=>document.querySelector("#collapseFirms").getBoundingClientRect().bottom<innerHeight));
 await page.click("#collapseFirms");
 assert.equal(await page.locator("#panel").evaluate(p=>p.scrollTop),0);
 const first=page.locator("#firms .firm-line").first();
 const id=await first.locator(".firm-exclude").getAttribute("data-exclude-firm");
 const initialRow=await first.boundingBox();
 assert.equal(await first.locator(".firm-exclude").textContent(),"\u00d7");
 await first.locator(".frow").click();
 assert.deepEqual(await first.boundingBox(),initialRow);
 assert(await page.evaluate(id=>selectedFirms.includes(id),id));
 await first.locator(".firm-exclude").click();
 assert(await page.evaluate(id=>!selectedFirms.length && excludedFirms.has(id),id));
 assert.equal(await page.locator('#firms [data-exclude-firm="'+id+'"]').count(),0);
 assert(await page.evaluate(id=>!visibleFeatures().some(f=>String(f.properties.fc)===id),id));
 await page.click('#excludedFirms [data-include-firm]');
 await page.locator('#firms [data-exclude-firm="'+id+'"]').waitFor();
 assert(await page.evaluate(()=>!excludedFirms.size));
 await first.locator(".firm-exclude").click();
 await first.locator(".firm-exclude").click();
 assert(await page.evaluate(()=>excludedFirms.size===2));
 await page.click("#clearExcluded");
 assert(await page.evaluate(()=>!excludedFirms.size));
 await first.locator(".firm-exclude").click();
 await page.click('[data-clear-filter="excluded"]');
 assert(await page.evaluate(()=>!excludedFirms.size));
 const outside=await page.evaluate(()=>[...NAT_FIRM_BY_CRD.keys()].find(id=>!FIRMS.some(f=>String(f.crd)===id)));
 assert(outside);
 await page.fill("#search",outside);
 await page.locator('#firms .firm-outside').waitFor();
 await page.click('#firms [data-exclude-firm="'+outside+'"]');
 assert(await page.evaluate(id=>excludedFirms.has(id),outside));
 await page.fill("#search","");
 assert(await page.evaluate(()=>{
   mapSelectedIds.add("1234567");resetAllFilters();
   return mapSelectedIds.size===0 && !excludedFirms.size;
 }));
 await firmSummary.click();
 console.log("Header, combined history, quick filters and firm selection verified");
 await page.evaluate(async()=>{
   const original=window.fetch, state=Dial.state;
   const before={ready:state.ready,problem:state.problem,listId:state.listId,listName:state.listName,
     lists:state.lists,cursor:state.cursor,items:state.items,defaultId:state.defaultId};
   Object.assign(state,{ready:true,problem:"",listId:"existing",listName:"Existing",lists:[{id:"existing",name:"Existing",count:6}],items:[],cursor:4});
   renderDialer();
   let created;
   window.fetch=async(url,options={})=>{
     if(!String(url).includes("/api/queue"))return original(url,options);
     if(options.method==="PUT"){
       created=JSON.parse(options.body);created.count=created.items.length;
       return Response.json(created);
     }
     return Response.json({lists:[...state.lists,created]});
   };
   try{
     const contacts=Array.from({length:498},(_,n)=>({crd:String(8000000+n),name:"Sample "+n,unconfirmed:n===497}));
     await saveListSelection("Southeast EIC",contacts.filter(c=>!c.unconfirmed));
     const picker=document.querySelector('#dialer select[data-dial="pick"]');
     if(!picker || ![...picker.options].some(o=>o.textContent==="Southeast EIC (497)") ||
       picker.value!=="existing" || state.listId!=="existing" || state.cursor!==4)
       throw Error("The new saved list did not reach the picker with queue progress intact");
   }finally{window.fetch=original;Object.assign(state,before);renderDialer();}
 });
 console.log("497-person list appears immediately with existing queue preserved");
 await page.locator("#geoKind").selectOption("both");
 await waitFor(()=>page.evaluate(()=>document.querySelector('[data-filter-count="sales"]').textContent===" (1)"));
 await page.locator("#geoKind").selectOption("all");
 await waitFor(()=>page.evaluate(()=>document.querySelector('[data-filter-count="sales"]').textContent===""));
 assert.equal(await page.locator("#selectsOnly").isChecked(),true);
 const interaction=key=>page.locator('#geoControls [data-interaction="'+key+'"] select');
 assert(await page.evaluate(()=>{
   const boxes=["geo-meeting","geo-reply","lastEmailed","lastCalled"].map(id=>document.getElementById(id).getBoundingClientRect());
   return boxes.every(b=>b.width>0 && b.left===boxes[0].left && b.width===boxes[0].width);
 }));
 assert.doesNotMatch(await page.innerText("#geoControls"),/Meetings and replies are yours/);
 await interaction("meeting").selectOption("none-365");
 await interaction("reply").selectOption("within-90");
 await waitFor(()=>page.evaluate(()=>mapOutreach?.checks?.length===2));
 assert(await page.evaluate(async()=>{
   const definition=captureAudienceDefinition();
   if(definition.version!==4 || !matchesOutreach(mapOutreach,"1234567") || matchesOutreach(mapOutreach,"999"))return false;
   resetMapOutreach();
   await applyAudienceDefinition({definition});
   return mapOutreach.interactions.meeting.days===365 && matchesOutreach(mapOutreach,"1234567");
 }));
 await page.click('[data-clear-filter="reply"]');
 await waitFor(()=>page.evaluate(()=>mapOutreach?.checks?.length===1));
 await page.click('[data-clear-filter="meeting"]');
 await waitFor(()=>page.evaluate(()=>!mapOutreach));
 await page.locator("#geoDays").selectOption("365");
 await page.locator("#geoKind").selectOption("both");
 await waitFor(()=>page.evaluate(()=>mapOutreach?.kind==="both"));
 const restored=await page.evaluate(async()=>{
   quickAct=true;
   const definition=captureAudienceDefinition();
   resetAllFilters();
   await applyAudienceDefinition({definition});
   return [definition.version,quickAct,mapOutreach.kind,mapOutreach.days,Object.keys(definition.filters.outreach).sort()];
 });
 assert.deepEqual(restored,[3,true,"both",365,["days","kind","scope"]]);
 await page.evaluate(()=>{quickAct=false;redraw()});
 for(const v of ["assets","opportunity","touch","standard"]){
   await page.locator("#mapColor").selectOption(v);
   await waitFor(()=>page.evaluate(v=>colorMode===v,v));
 }
 if(await page.locator('[data-training-video="dismiss"]').isVisible()) await page.locator('[data-training-video="dismiss"]').click();
 await page.evaluate(()=>{
   Dial.saveListDelegates=async value=>window.savedGrant=value;
   openSettings();
 });
 const grants=page.locator("[data-delegates]");
 await grants.locator("[data-set=add-delegate]").click();
 const directory=page.locator(".delegate-picker");
 await directory.getByRole("searchbox").fill("desk user");
 await directory.getByRole("button",{name:/Sales Desk/}).click();
 await grants.getByText("Sales Desk").waitFor();
 await grants.locator("[data-set=save-list-delegates]").click();
 assert.equal(await page.evaluate(()=>window.savedGrant),"desk@eicatlanta.com");
 await grants.locator("[data-set=add-delegate]").click();
 assert.equal(await directory.locator("[data-add]").count(),1);
 await directory.getByRole("searchbox").fill("outside@example.org");
 assert.equal(await directory.locator("[data-add]").count(),0);
 await directory.getByRole("button",{name:"Close"}).click();
 await grants.getByLabel("Remove Sales Desk").click();
 await grants.locator("[data-set=save-list-delegates]").click();
 assert.equal(await page.evaluate(()=>window.savedGrant),"");
 await page.locator("[data-set=close]").click();
 await page.evaluate(()=>openListManager());
 assert.equal(await page.locator("#listWorkspace option").last().textContent(),"External Rep");
 await page.locator("#listWorkspace").selectOption("owner-id");
 await page.getByText("Managing lists for External Rep").waitFor();
 await page.locator("#listWorkspace").selectOption("");
 await page.locator(".managing-lists").waitFor({state:"detached"});
 await page.evaluate(()=>closeListManager());
 console.log("Delegate search, grants, removal, owner labels and workspace switching verified");
 assert(await page.evaluate(()=>document.querySelector("#showAdvisors").onclick===document.querySelector(".stat-advisors").onclick));
 await page.locator("#showAdvisors").click();
 assert.equal(await page.evaluate(()=>document.querySelector("#firmOverview").getBoundingClientRect().width),480);
 await page.evaluate(()=>{
   const blocked=rosterContactActions("1234567","Test",{t:"review",w:"5550100",e:"test@example.com"});
   if (blocked) throw Error("Review-only contact received outreach controls");
   const enabled=rosterContactActions("1234567","Test",{t:"confirmed",w:"5550100",wx:"123"});
   if (!enabled.includes("tel:5550100,123")) throw Error("Phone extension lost");
 });
 await page.locator("[data-freeze]").click();
 assert.equal(await page.evaluate(()=>detailsCurrent.roster.frozen),true);
 assert.equal(await page.evaluate(()=>detailsCurrent.roster.shown.length===mapListScopes().inView.length),true);
 await page.locator("[data-filter-label]").click();
 await page.locator("[data-coverage]").click();
 await page.getByText("Mapped advisors",{exact:false}).first().waitFor();
 await page.locator("#populationSummary button").click();
 await page.locator("#firmOverviewClose").click();
 await page.setViewportSize({width:390,height:844});
 await page.evaluate(()=>{map.invalidateSize({pan:false});refreshPanel()});
 await page.click("#mobileFilters");
 assert(await page.locator("#scope").isVisible());
 assert.equal(await page.locator("#firmPanel").isVisible(),false);
 assert(await page.locator("#quickFilters button").evaluateAll(bs=>bs.every(b=>b.scrollWidth<=b.clientWidth+1)));
 await firmSummary.click();
 await page.waitForSelector('#firms .firm-line');
 assert((await page.locator('#firms .firm-exclude').first().boundingBox()).height>=44);
 await page.locator('#firms .firm-exclude').first().click();
 await page.click('#excludedFirms [data-include-firm]');
 assert(await page.evaluate(()=>!excludedFirms.size));
 const tools=page.locator('.map-search-tools');
 const top=(await tools.boundingBox()).y;
 await page.locator('#panel').evaluate(p=>{p.scrollTop=p.scrollHeight/2;});
 assert.equal((await tools.boundingBox()).y,top);
 assert(await page.locator('#panel').evaluate(p=>p.scrollTop>0));
 assert(await page.locator('#firms').evaluate(n=>n.clientHeight>=n.scrollHeight-1));
 assert(await page.locator('#mobileDone').evaluate(el=>el.getBoundingClientRect().bottom<=786));
 await page.click("#mobileDone");
 assert(await page.locator("#mobileMapTabs").evaluate(n=>n.getBoundingClientRect().bottom===844));
 const state=()=>page.evaluate(()=>[map.getCenter(),map.getZoom(),mapListScopes().inView]);
 const before=await state();
 assert(before[2].length>0);
 for(const mode of ["count","show"]){
   if(mode==="count") await page.click("#mobileCount");
   else {
     await page.click("#mobileActions");
     assert.deepEqual(await page.locator("#mapActionSheet button:visible").allTextContents(),["Show advisors","Call advisors","Email advisors","Add to list","Cancel"]);
     await page.click('#mapActionSheet [value=show]');
   }
   await page.waitForSelector(".map-directory .rrow");
   assert.equal(await page.evaluate(()=>detailsCurrent.roster.shown.length),before[2].length);
   await page.fill("[data-roster-search]","zzznonexistent");
   assert.equal(await page.locator(".rrow").count(),0);
   await page.click("#backToMap");
   assert.deepEqual(await state(),before);
 }
 for(const action of ["add","call","email"]){
   await page.click("#mobileActions");
   await page.click("#mapActionSheet [value="+action+"]");
   await page.waitForSelector(".map-list-action[open]");
   await page.keyboard.press("Escape");
 }
 await page.setViewportSize({width:1440,height:980});
 await page.evaluate(()=>map.invalidateSize());
 console.log("Mobile Map directory, search isolation, return and actions verified");
 await page.evaluate(()=>{
   const items=[{crd:"1234567",name:"Sample Advisor",firm:"Example",city:"Atlanta",state:"GA"},{crd:"2234567",name:"Another Advisor",firm:"Sample Inc"}];
   mountListWorkspace();
   listDetail={id:"fixture",items,query:"",name:"Office visits",order:"saved",selected:new Set(),scroll:0};
   paintListEdit();
 });
 await page.locator(".member-filters summary").click();
 const originalSize=page.viewportSize();
 await page.locator("#memberFilters").waitFor();
 for (const height of [500,650,720,750,768,900]){
   await page.setViewportSize({width:1280,height});
   const fits=await page.locator("#memberFilters").evaluate(panel=>{
     const next=panel.parentElement.querySelector(".list-selection");
     return panel.scrollHeight<=panel.clientHeight+1 && panel.scrollWidth<=panel.clientWidth+1
       && panel.getBoundingClientRect().bottom<=next.getBoundingClientRect().top;
   });
   assert(fits,`List filters clipped at ${height}px`);
 }
 await page.setViewportSize(originalSize);
 await page.locator("[data-list-member-select]").first().check();
 await page.locator('[data-member-option="ranked"]').evaluate(n=>n.click());
 assert.equal(await page.evaluate(()=>listDetail.selected.size),0);
 assert.equal(await page.locator(".member-filters summary").textContent(),"Filters (1)");
 await page.locator("[data-clear-member]").click();
 assert.equal(await page.locator(".list-member-row").count(),2);
 assert.equal(await page.locator("#membersDays").isVisible(),false);
 await page.locator("#membersKind").selectOption("both");
 await waitFor(()=>page.evaluate(()=>listDetail.shown?.length===1));
 assert.equal(await page.locator(".list-member-row").count(),1);
 await page.locator('[data-lists="activity-view"]').click();
 assert.equal(await page.locator('[data-lists="email-shown"]').count(),1);
 await page.locator("#listMemberSort").selectOption("touch");
 await page.locator('[data-lists="preview"]').first().click();
 await page.locator('.member-preview .ca-compact-item').first().waitFor();
 await page.evaluate(()=>{
   closeListManager(false);
   const el=document.createElement("section");
   el.id="deskfixture";el.style="position:fixed;top:50px;left:550px;width:400px;background:var(--panel);padding:14px;z-index:100000";
   document.body.append(el);
   el.innerHTML=ContactActivityView.assets([{label:"INDIV.",book:{lcv:450000},total:450000,detail:"One account"}],money,true)+ContactActivityView.slot;
   ContactActivityView.mount(el.querySelector("[data-contact-activity]"),{inline:true,crd:"1234567",name:"Sample Advisor"});
 });
 await page.locator("#deskfixture .ca-compact-item").waitFor();
 await page.locator('#deskfixture [data-ca-filter="meeting"]').click();
 assert.equal(await page.locator("#deskfixture .ca-compact-item").count(),0);
 const sizes=await page.locator("#deskfixture [data-ca-open]").evaluateAll(buttons=>buttons.map(b=>[b.offsetWidth,b.offsetHeight]));
 assert.deepEqual(sizes[0],sizes[1]);
 assert.deepEqual(sizes[1],sizes[2]);
 await page.locator('#deskfixture [data-ca-open="email"]').click();
 await page.locator('#deskfixture [data-ca-note]').fill("Sent the requested commentary");
 assert.equal(await page.locator('#deskfixture .ca-save').isEnabled(),true);
 await page.locator('#deskfixture [data-ca-note]').fill("");
 await page.locator('#deskfixture .ca-cancel').click();
 await page.locator('#deskfixture [data-ca-open="call"]').click();
 await page.locator("#deskfixture textarea").first().waitFor();
 const logSizes=await page.locator("#deskfixture .ca-log-fields :is(select,input)").evaluateAll(nodes=>nodes.map(el=>{
   const box=el.getBoundingClientRect();
   return [box.x,box.width,box.height,getComputedStyle(el).fontSize];
 }));
 assert.equal(logSizes.length,3);
 assert(logSizes.every(([x,w,h,f])=>x===logSizes[0][0] && w===logSizes[0][1] && h===34 && f==="13px"),JSON.stringify(logSizes));
 if(process.env.CHECK_NY){
 await page.evaluate(async()=>{
   document.getElementById("deskfixture").remove();
   resetMapOutreach();await switchScope("NY");
   const f=ALL.find(f=>String(f.properties.id)==="2066775");
   openAdvisorDetails(f);
 });
 const drawer=page.locator("#firmOverview");
 for (const width of [360,480]){
   await drawer.evaluate((node,width)=>node.style.width=width+"px",width);
   assert(await drawer.evaluate(node=>[node,...node.querySelectorAll(".firm-overview-head,.firm-overview-body,.contact-actions,.desk-contact-lines,.desk-marks")].every(el=>el.scrollWidth<=el.clientWidth+1)));
 }
 await drawer.evaluate(node=>node.style.removeProperty("width"));
 assert.equal(await drawer.locator(".desk-jump").count(),0);
 assert.equal(await drawer.locator(".desk-warning").count(),0);
 assert.equal(await drawer.locator(".desk-disclosures summary .profile-warn").count(),1);
 await drawer.locator(".desk-disclosures summary").click();
 assert(await drawer.locator(".desk-disclosures").evaluate(el=>el.open));
 await drawer.locator(".desk-registration summary").first().click();
 assert(await drawer.locator(".desk-registration").first().evaluate(el=>el.open));
 assert.equal(await drawer.locator(".ca-desk-result").first().innerText(),"· Voicemail");
 assert.match(await drawer.locator(".ca-compact-item time").first().innerText(),/Matt Keeter/);
 assert.equal(await drawer.locator("[data-ca-last]").first().isVisible(),false);
 await drawer.locator('[data-ca-filter="meeting"]').click();
 await page.evaluate(()=>{
   let added=false;
   Dial.inQueue=()=>added;
   Dial.add=async()=>{added=true;return {blocked:false}};
   Dial.remove=async()=>{added=false};
   Dial.setFlag=async()=>{};
   Object.defineProperty(navigator,"clipboard",{value:{writeText:async value=>window.copied=value}});
 });
 await drawer.locator('.desk-copy[aria-label="Copy email address"]').click();
 assert(await page.evaluate(()=>window.copied===document.querySelector(".desk-contact-lines .contact-mailto").textContent));
 await drawer.locator("[data-desk-list]").click();
 assert.equal(await page.locator("#mapListScope").inputValue(),"selected");
 await page.locator('[data-map-list-action="close"]').click();
 await drawer.locator("[data-person-actions]").first().click();
 const queue=page.locator(".person-action-back [data-queue-toggle]");
 await queue.click();
 await waitFor(async()=>await queue.getAttribute("aria-pressed")==="true");
 await queue.click();
 await waitFor(async()=>await queue.getAttribute("aria-pressed")==="false");
 await page.locator("[data-person-close]").click();
 await drawer.locator('[data-flag="key"]').click();
 assert.equal(await drawer.locator('[data-ca-filter="meeting"]').getAttribute("aria-pressed"),"true");
 console.log("Advisor details, copy, queue, flags and activity selection verified");
 await page.locator("[data-open-team]").first().click();
 assert.equal(await page.locator(".rrow").count(),12);
 const checkRosterIcons=async()=>{
   const original=await page.evaluate(()=>matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light");
   for(const colorScheme of ["light","dark"]){
     await page.emulateMedia({colorScheme});
     const icons=await drawer.locator(".roster-outreach svg").evaluateAll(nodes=>nodes.map(node=>{
       const css=getComputedStyle(node);
       return [css.fill,css.stroke===getComputedStyle(node.closest("button")).color,css.width,css.height,css.strokeLinecap];
     }));
     assert.deepEqual(icons,Array(3).fill(["none",true,"15px","15px","round"]));
   }
   await page.emulateMedia({colorScheme:original});
 };
 await checkRosterIcons();
 await page.click(".roster-outreach [data-roster-action=email]");
 const groupPicker=page.locator(".outreach-picker");
 await groupPicker.locator("[type=search]").fill("tolman");
 await groupPicker.locator("[data-people] input").first().uncheck();
 await groupPicker.locator("[type=search]").fill("");
 assert.equal(await groupPicker.locator("[data-people] input:checked").count(),11);
 await page.keyboard.press("Escape");
 await groupPicker.waitFor({state:"hidden"});
 assert.equal(await page.locator(".rrow").count(),12);
 const checkProfileAction=async()=>{
   const button=page.locator(".desk-preview .roster-open");
   assert.equal(await button.innerText(),"Open advisor ›");
   assert.ok(await button.evaluate(btn=>{
     const head=btn.parentElement, marks=head.querySelector(".roster-marks");
     const action=btn.getBoundingClientRect(), area=head.getBoundingClientRect();
     return Math.abs(area.right-action.right)<1 && Math.abs(area.top-action.top)<1 &&
       marks.getBoundingClientRect().right<=action.left && marks.scrollWidth<=marks.clientWidth+1;
   }));
 };
 const teamRow=page.locator(".roster-name").filter({hasText:"Tolman"}).first();
 await teamRow.click();
 await checkProfileAction();
 await teamRow.click();
 await page.evaluate(()=>{
   const s=Dial.state;
   s.lists=[{id:"queue",name:"Existing queue",count:6},{id:"target",name:"Office prospects",count:0}];
   s.listId="queue"; s.cursor=4;
   Dial.readList=async id=>({id,items:[]});
   Dial.addToList=async (id,item)=>{window.lastAdded=[id,item.crd];return {added:true}};
   Dial.removeFromList=async (id,crd)=>{window.lastRemoved=[id,crd]};
   syncQuickButtons();
 });
 await drawer.locator("[data-quick-list]").selectOption("target");
 const plus=drawer.locator('[data-quick-id="2066775"]');
 await plus.click();
 await waitFor(()=>page.evaluate(()=>!!window.lastAdded));
 assert.deepEqual(await page.evaluate(()=>window.lastAdded),["target","2066775"]);
 assert.equal(await plus.textContent(),"✓");
 assert.equal(await plus.getAttribute("aria-pressed"),"true");
 assert.match(await plus.getAttribute("aria-label"),/Remove from Office prospects/);
 await page.locator(".quick-notice button").click();
 await waitFor(()=>page.evaluate(()=>!!window.lastRemoved));
 assert.deepEqual(await page.evaluate(()=>window.lastRemoved),["target","2066775"]);
 await page.evaluate(()=>{
   Dial.state.lists.push(...Array.from({length:8},(_,i)=>({id:"t"+i,name:"Team "+i,count:i})));
   syncQuickButtons();
 });
 await drawer.locator("[data-find-list]").click();
 await page.getByRole("searchbox",{name:"Find a list"}).fill("team 5");
 assert.equal(await page.locator(".target-picker [data-target-id]").count(),1);
 await page.locator(".target-picker [data-target-id]").click();
 await waitFor(()=>page.evaluate(()=>quickList()?.id==="t5"));
 assert.deepEqual(await page.evaluate(()=>[Dial.state.listId,Dial.state.cursor]),["queue",4]);
 for(const sort of ["team","firm","assets","touch","oldest","name"]){
   await drawer.locator("[data-directory-order]").selectOption(sort);
   assert.equal(await drawer.locator(".rrow").count(),12);
 }
 await page.evaluate(()=>goBackDetails());
 await waitFor(()=>drawer.locator('[data-ca-filter="meeting"][aria-pressed="true"]').count());
 assert(await drawer.locator(".desk-registration").first().evaluate(el=>el.open));
 assert(await drawer.locator(".desk-disclosures").evaluate(el=>el.open));
 await page.locator(".desk-building").click();
 await waitFor(()=>page.evaluate(()=>!detailsCurrent.roster.loading));
 if(await page.locator("[data-match-toggle]").isVisible()) await page.locator("[data-match-toggle]").click();
 // The count changes with each data refresh. Check membership against the office index.
 await checkRosterIcons();
 const buildingCheck=await page.evaluate(()=>{
   const site=ALL.find(f=>String(f.properties.id)==="2066775");
   const expected=new Set([...BLDG.get(bldgKey(site)).ids].map(String));
   const shown=detailsCurrent.roster.shown.map(r=>String(r.feature.properties.id));
   return {expected:expected.size,count:shown.length,unique:new Set(shown).size,allPresent:shown.every(id=>expected.has(id))};
 });
 console.log("Building coverage",buildingCheck);
 assert(buildingCheck.expected>100 && buildingCheck.allPresent);
 assert.equal(buildingCheck.count,buildingCheck.expected);
 assert.equal(buildingCheck.unique,buildingCheck.expected);
 assert.equal(await page.locator(".rrow").count(),100);
 await page.locator("[data-roster-add]").click();
 assert.equal(await groupPicker.locator("[data-people] input:checked").count(),buildingCheck.expected);
 await groupPicker.locator("input[type=search]").fill("advocate partners");
 const teamSize=await groupPicker.locator("[data-people] input").count();
 assert(teamSize>1 && teamSize<buildingCheck.expected);
 await groupPicker.locator("[data-all]").click();
 await groupPicker.locator("[data-people] input").first().check();
 await groupPicker.locator("input[type=search]").fill("");
 assert.equal(await groupPicker.locator("[data-people] input:checked").count(),buildingCheck.expected-teamSize+1);
 await groupPicker.locator("[data-cancel]").click();
 await page.evaluate(()=>{
   window.selectionTest=Dial.chooseRoster([
     {crd:"1",name:"Alice",firm:"UBS Financial Services Inc.",team:"A"},
     {crd:"2",name:"Bob",firm:"UBS",team:"B"},
     {crd:"3",name:"Chris",firm:"Morgan Stanley"}
   ],"Example","email");
 });
 await groupPicker.locator("select[data-firm]").selectOption("ubs");
 assert.equal(await groupPicker.locator("[data-all]").innerText(),"Exclude firm (2)");
 await groupPicker.locator("[data-all]").click();
 await groupPicker.locator("select[data-firm]").selectOption("");
 assert.equal(await groupPicker.locator("[data-people] input:checked").count(),1);
 await groupPicker.locator("[data-go]").click();
 assert.deepEqual(await page.evaluate(async()=>(await window.selectionTest).excludedIds),["1","2"]);
 assert.deepEqual(await page.evaluate(()=>{
   const group=[{firm:"UBS Financial Services Inc.",state:"NY"}];
   return [Dial.rosterName(true,"Advocate Partners","",group),Dial.rosterName(false,"1285 Avenue of the Americas","New York",group)];
 }),["Team · Advocate Partners · UBS · NY","Building · New York, NY · 1285 Avenue of the Americas · UBS"]);
 await page.locator("[data-roster-add]").click();
 await groupPicker.locator("[data-cancel]").click();
 await page.locator("[data-roster-search]").fill("Tolman");
 assert.equal(await page.locator(".rrow").count(),1);
 await page.locator(".roster-name").first().click();
 await checkProfileAction();
 await page.locator("[data-open-profile]").click();
 await page.evaluate(()=>goBackDetails());
 assert.equal(await page.locator("[data-roster-search]").inputValue(),"Tolman");
 assert.equal(await page.locator(".desk-preview").count(),1);
 await page.locator("[data-roster-add]").click();
 assert.equal(await page.locator("#mapListScopeLabel").evaluate(n=>n.hidden),true);
 await page.click('[data-map-list-action="close"]');
 await page.waitForSelector('.map-list-action[open]',{state:'hidden'});
 assert.equal(await page.evaluate(()=>detailsCurrent.roster.shown.length),1);
 await page.evaluate(()=>{
   Dial.state.lists=[{id:"directory",name:"Test directory",count:2}];
   Dial.readList=async id=>({id,items:[{crd:"2066775"},{crd:"2066775"}]});
   listDetail=null;
   mountListWorkspace();
   listDirectory.loading=false;
   paintListManager();
 });
 await waitFor(()=>page.locator("[data-list-book]").first().textContent());
 assert.equal(await page.locator("[data-list-book]").first().textContent(),
   await page.evaluate(()=>" · "+money(teamBook(["2066775"]).total)+" EIC assets"));
 await page.evaluate(()=>closeListManager());
 console.log("NY team, building, preview, deduplicated directory totals, Back and filtered list scope verified");
 }
 assert.deepEqual(errors,[]);
 assert(await page.evaluate(()=>{
   const fixture=document.createElement("div");
   fixture.style.width="316px";
   fixture.innerHTML='<p class="dial-mail"><a class="contact-mailto">long.email.address.for.testing@example.test</a></p><p class="dial-hist"></p><div class="dial-acts"><button>Call</button></div>';
   document.body.append(fixture);
   const gap=fixture.querySelector("button").getBoundingClientRect().top-fixture.querySelector("a").getBoundingClientRect().bottom;
   fixture.remove();return gap>=8;
 }));
 await page.evaluate(()=>{
   closeListManager(false);
   closeDetails();
   Object.assign(Dial.state,{ready:true,problem:"",contactRouteVersion:"fixture",running:true,
     listId:"saved",listName:"Saved queue",cursor:0,items:[{crd:"789",name:"Saved"}],
     done:new Map(),dnc:new Map([["4",{}]]),lists:[{id:"saved",name:"Saved queue",count:1}]});
   mapListScopes=()=>({inView:["1","2","3","4"],matches:["1","2","3","4","5"],selected:["5"]});
   const sample=crd=>({crd,name:"Advisor "+crd,phone:"+14045550100",email:crd+"@example.test",
     contactRouteVersion:"fixture",identityApproved:crd!=="3",unconfirmed:crd==="3",
     emailConfirmed:crd==="1",emailEligibilityKnown:true,contactTier:"confirmed"});
   loadActionContacts=async ids=>({items:ids.map(sample),currentAct:new Map()});
   contactFor=sample;
   dialSnapshot=sample;
   EmailComposer.open=async recipients=>{window.testReview=recipients.map(r=>r.crd)};
 });
 assert.deepEqual(await page.locator(".stat-actions button").allTextContents(),["Call","Email","Add to List","CSV"]);
 await page.click("#addMapToList");
 assert.equal(await page.locator("#mapListScope").inputValue(),"inView");
 assert.equal(await page.locator('[data-map-list-action="call"],[data-map-list-action="email"]').count(),0);
 await page.click('[data-map-list-action="close"]');
 await page.click("#emailMapView");
 const review=page.locator(".map-list-action[open]");
 await waitFor(()=>review.locator('[type="submit"]').isEnabled());
 assert.match(await review.innerText(),/1 of 4 available for email review.*3 excluded/);
 await review.locator('[type="submit"]').click();
 assert.deepEqual(await page.evaluate(()=>window.testReview),["1"]);
 for(const choice of ["continue","switch"]){
   await page.click("#callMapView");
   await waitFor(()=>review.locator('[type="submit"]').isEnabled());
   assert.equal(await review.locator("select").inputValue(),"inView");
   assert.match(await review.innerText(),/2 of 4 available to call.*2 excluded/);
   if(choice==="continue"){
     await review.locator("select").selectOption("selected");
     await waitFor(async()=>/1 of 1 available to call/.test(await review.innerText()));
     await review.locator("select").selectOption("matches");
     await waitFor(async()=>/3 of 5 available to call/.test(await review.innerText()));
   }
   await review.locator('[type="submit"]').click();
   await page.click('.queue-switch button[value="'+choice+'"]');
   await review.waitFor({state:"hidden"});
   if(choice==="continue")assert.equal(await page.evaluate(()=>Dial.state.listId),"saved");
 }
 assert.deepEqual(await page.evaluate(async()=>{
   const id=Dial.state.listId;
   await Dial.advance();
   Dial.pause();
   await Dial.startTemporaryQueue([dialSnapshot("5")],"Next");
   await Dial.openList(id,{resume:true});
   return [Dial.current()?.crd,Dial.state.lists.map(l=>l.id),Dial.state.items.map(i=>i.crd),Dial.isTemporaryQueue()];
 }),["2",["saved"],["1","2"],true]);
 assert.deepEqual(errors,[]);
 console.log("Map outreach scopes, review, exclusions, temporary queue and switching verified");
 for(const width of [320,390,760]){
   await page.setViewportSize({width,height:810});
   const tabs=page.locator("#mobileMapTabs");
   assert.equal(await tabs.locator("a").count(),3);
   assert.equal(await tabs.locator("[aria-current]").innerText(),"Map");
   assert.equal(await tabs.evaluate(el=>el.getBoundingClientRect().bottom),810);
   assert((await page.locator("#settingsBtn").boundingBox()).y>=10);
   assert.equal(await page.locator("#fieldLink").isVisible(),false);
   assert.equal(await page.locator("#firmPanel").isVisible(),false);
   assert.equal(await page.locator("#statsBar").isVisible(),false);
   assert.equal(await page.locator("#dialer").isVisible(),true);
   assert.equal(await page.locator("#desktopNav").evaluate(n=>n.offsetHeight===parseFloat(getComputedStyle(n.parentElement).paddingTop)),true);
   assert((await page.locator("#settingsBtn").boundingBox()).x+32<=width);
 }
 console.log("Desktop summary, color modes, lists, timeline and call form verified");
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
