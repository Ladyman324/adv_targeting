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
 const obj=name==='.auth/me'?{clientPrincipal:{userDetails:'rep@example.test'}}:
 u.searchParams.has("relationships")?{connected:[[key,now]],meetings:[]}:
 u.searchParams.has("timeline")?{rows:[{kind:"call",at:now,id:"abc",label:"Call · Voicemail",source:"Map",note:"Example message"}],last:now}:
 {entries:[[key,now]],replyEntries:[],events:[],items:[],settings:{},lists:[],audiences:[]};
 return route.fulfill({json:obj});
 }
 const file=path.join(name.startsWith('data/')||name.startsWith('vendor/')?data:app,name);
 return fs.existsSync(file)?route.fulfill({path:file}):route.fulfill({status:404,body:''});
 });
 await page.goto("https://fixture.test/",{waitUntil:'domcontentloaded'});
 await page.waitForSelector("#geoKind",{state:"attached"});
 await page.waitForTimeout(1300);
 await page.evaluate(async()=>{
   document.querySelector("#filterPane").open=true;
   document.querySelector("#geoControls").closest("details").open=true;
   await switchScope("GA");
 });
 await page.waitForTimeout(1100);
 await page.locator("#geoDays").selectOption("365");
 await page.locator("#geoKind").selectOption("both");
 await waitFor(()=>page.evaluate(()=>mapOutreach?.kind==="both"));
 for(const v of ["assets","opportunity","touch","standard"]){
   await page.locator("#mapColor").selectOption(v);
   await waitFor(()=>page.evaluate(v=>colorMode===v,v));
 }
 if(await page.locator('[data-training-video="dismiss"]').isVisible()) await page.locator('[data-training-video="dismiss"]').click();
 await page.locator(".stat-advisors").click();
 await page.getByText("Mapped advisors",{exact:false}).first().waitFor();
 await page.locator("#populationSummary button").click();
 await page.evaluate(()=>{
   const items=[{crd:"1234567",name:"Sample Advisor",firm:"Example",city:"Atlanta",state:"GA"},{crd:"2234567",name:"Another Advisor",firm:"Sample Inc"}];
   mountListWorkspace();
   listDetail={id:"fixture",items,query:"",name:"Office visits",order:"saved",selected:new Set(),scroll:0};
   paintListEdit();
 });
 await page.locator("#membersKind").selectOption("both");
 await waitFor(()=>page.evaluate(()=>listDetail.shown?.length===1));
 assert.equal(await page.locator(".list-member-row").count(),1);
 await page.locator('[data-lists="expand"]').click();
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
 await page.locator('#deskfixture [data-ca-open="call"]').click();
 await page.locator("#deskfixture textarea").first().waitFor();
 if(process.env.CHECK_NY){
 await page.evaluate(async()=>{
   document.getElementById("deskfixture").remove();
   resetMapOutreach();await switchScope("NY");
   const f=ALL.find(f=>String(f.properties.id)==="2066775");
   openAdvisorDetails(f);
 });
 await page.locator("[data-open-team]").first().click();
 assert.equal(await page.locator(".rrow").count(),12);
 await page.evaluate(()=>goBackDetails());
 await page.locator(".desk-building").click();
 await waitFor(()=>page.evaluate(()=>!detailsCurrent.roster.loading));
 assert.equal(await page.locator(".rrow").count(),657);
 await page.locator("[data-roster-search]").fill("Tolman");
 assert.equal(await page.locator(".rrow").count(),1);
 await page.locator(".roster-name").first().click();
 await page.locator("[data-open-profile]").click();
 await page.evaluate(()=>goBackDetails());
 assert.equal(await page.locator("[data-roster-search]").inputValue(),"Tolman");
 assert.equal(await page.locator(".desk-preview").count(),1);
 await page.locator("[data-roster-add]").click();
 assert.equal(await page.locator("#mapListScopeLabel").evaluate(n=>n.hidden),true);
 assert.equal(await page.evaluate(()=>detailsCurrent.roster.shown.length),1);
 console.log("NY team, building, preview, Back and filtered list scope verified");
 }
 assert.deepEqual(errors,[]);
 console.log("Desktop summary, color modes, lists, timeline and call form verified");
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
