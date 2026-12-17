const {chromium}=require(process.env.PLAYWRIGHT_MODULE||"playwright");
const assert=require("node:assert/strict");
const fs=require("node:fs");
(async()=>{
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_EXECUTABLE});
try{
for(const width of [1440,390,320]){
 const page=await browser.newPage({viewport:{width,height:820}});
 const errors=[],writes=[];
 page.setDefaultTimeout(4500);
 page.on("pageerror",e=>errors.push(e.message));
 await page.route("**/*",async route=>{
   const req=route.request(),url=new URL(req.url());
   assert.equal(url.origin,"https://test.invalid");
   if(url.pathname==="/")return route.fulfill({body:'<html><head><style>:root{--panel:#151c23;--text:#fff;--accent:#51d3bd}</style></head><body></body></html>',contentType:"text/html"});
   const b=req.postDataJSON()||{};
   const options={user5:[["RJ","Raymond James"]],product_interest:[["Large","Large Cap"],["All","All Cap"]]};
   const item={name:"Example Advisor",company:"ABC",crd:"12345",town:"Boston",state:"MA",strong:true,reasons:["Firm","Name"],
     details:{direct:true,businessPhone:"6175550101",businessAddress:{line1:"1 Example St",city:"Boston",state:"MA",postalCode:"02101"}}};
   if(b.quality==="flag")return route.fulfill({json:{saved:true}});
   if(b.quality==="flags")return route.fulfill({json:{rows:[{name:item.name,advisor:"12345",actor:"Example",fields:"Address",note:"Moved",state:"Open",at:new Date().toISOString()}]}});
   if(b.quality==="accounts")return route.fulfill({json:{rows:[{key:"x",code:"Demo",spread:120,copies:[{name:"Advisor",amounts:[120,120,0]},{name:"Other",amounts:[0,0,0]}]}]}});
   if(b.quality==="reviewAccount")return route.fulfill({json:{reviewed:b.reviewed,by:"Tester",at:new Date().toISOString()}});
   if(b.quality==="report")return route.fulfill({json:{totals:[10000,9000,8000],owners:["MK"],firms:["ABC"],count:1,source:"December",rows:[{key:"test",name:item.name,firm:"ABC",owner:"MK",reason:"No CRD",review:{status:"Open"},value:10000,linked:0,gap:10000}]}});
   if(b.quality==="detail"&&b.key==="67890")return route.fulfill({json:{admin:true,options,name:item.name,crd:b.key,fields:{businessPhone:"+1 (617) 555-0101"},match:item}});
   if(b.quality==="detail")return route.fulfill({json:{admin:true,options,name:item.name,fields:{firstName:"Example",lastName:"Advisor",businessPhone:"6175550123"},matches:{total:1,items:[item]}}});
   if(b.quality==="options")return route.fulfill({json:options});
   if(b.quality==="save"||b.action==="add_contact"){writes.push(b);return route.fulfill({json:{verified:true,fields:b.fields}});}
   return route.fulfill({json:{}});
 });
 await page.goto("https://test.invalid/");
 for(const file of [width>600?"style":"field","act-quality"])await page.addStyleTag({content:fs.readFileSync("webapp/"+file+".css","utf8")});
 await page.addScriptTag({path:"webapp/act-quality.js"});
 await page.evaluate(()=>ActQuality.edit("67890"));
 await page.getByText("Compare with firm roster").waitFor();
 assert.equal(await page.locator('[data-use="businessPhone"]').count(),0);
 await page.keyboard.press("Escape");
 await page.evaluate(()=>ActQuality.dashboard());
 const fit=async()=>assert.ok(await page.locator(".dq main").last().evaluate(m=>m.scrollWidth<=m.clientWidth+1),"overflow "+width);
 await page.getByText("Flagged contacts",{exact:true}).click();
 await page.getByText("1 open flags").waitFor();await fit();
 await page.evaluate(()=>ActQuality.flag("12345","Example Advisor"));
 await page.getByText("Address",{exact:true}).last().click();
 await fit();
 await page.getByText("Send for review",{exact:true}).click();
 await page.getByText("Done",{exact:true}).click();
 await page.getByText("Asset coverage",{exact:true}).first().click();
 await page.locator(".dq-conflicts>summary").click();
 await page.locator(".dq-conflicts details summary").click();await fit();
 await page.getByText("Mark reviewed").click();await page.getByText("Reopen",{exact:true}).click();
 await page.getByText("Mark reviewed").waitFor();
 await page.locator(".dq-record summary").click();await fit();
 await page.locator("[data-edit]").click();
 await page.locator(".dq-row").click();await fit();
 await page.locator('[data-use="businessPhone"]').click();
 await page.locator('[data-use="businessAddress"]').click();
 await page.locator("[data-link]").check();
 await page.locator(".dq-interest button").click();
 await page.getByLabel("Large Cap").check();
 page.once("dialog",d=>d.accept());
 await page.getByText("Save to ACT!",{exact:true}).click();
 await page.locator("form").waitFor({state:"detached"});
 assert.equal(writes[0].link,"12345");
 assert.equal(writes[0].fields["2nd_phone"],"6175550123");
 assert.equal(writes[0].fields.product_interest,"Large");
 assert.equal(writes[0].fields.businessAddress.city,"Boston");
 await page.keyboard.press("Escape");
 await page.evaluate(()=>ActQuality.edit("12345",{firstName:"James",lastName:"Test",fullName:"James Test",salutation:"Jay",company:"Raymond James",customFields:{email__y_n:"2"}}));
 assert.equal(await page.locator('[name="user5"]').inputValue(),"RJ");
 const program=page.locator('[name="user5"]'),interest=page.locator(".dq-interest button");
 const p=await program.boundingBox(),i=await interest.boundingBox();
 assert.equal(p.y,i.y);assert.equal(p.height,i.height);
 assert.equal(await program.evaluate(el=>el.classList.contains("dq-unfilled")),false);
 assert.equal(await interest.evaluate(el=>el.classList.contains("dq-unfilled")),true);
 await interest.click();
 await page.getByLabel("Large Cap").check();
 await page.getByLabel("All Cap").check();
 assert.equal(await interest.textContent(),"2 selected");
 assert.equal(await interest.evaluate(el=>el.classList.contains("dq-unfilled")),false);
 await fit();
 assert.deepEqual(errors,[]);
 console.log("PASS",width);
 await page.close();
}
}finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
