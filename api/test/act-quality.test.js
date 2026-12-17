const test=require("node:test"),assert=require("node:assert/strict");
const q=require("../shared/act-quality");
const crypto=require("node:crypto"),zlib=require("node:zlib");
const id="abcd",key="act-"+crypto.createHash("sha256").update(id).digest("hex").slice(0,26);
const who={id:"u",name:"Admin",roles:["EmailAdministrator"]};
const pack=x=>zlib.gzipSync(JSON.stringify(x)).toString("base64");
const record={id,firstName:"Lee",lastName:"Test",fullName:"Lee Test",company:"ABC",emailAddress:"lee@example.org",
 businessPhone:"2125550101",businessAddress:{city:"Boston"},customFields:{email__y_n:"NC",comments:"old"}};
const index={"12345":["Lee Test","ABC","Boston","MA",{businessPhone:"2125550101",direct:true}]};
test("coverage counts each account once, retains stale records, reports map versus identity",()=>{
 const book={people:{a:["a","A","ABC","MK","","","Boston","MA",true],b:["b","B","ABC","MK"]},
 accounts:[[[100], [100],true,["a","b"]],[[20],[20],false,["b"]],[[50],[],false,["a"]]]};
 const d=q.report(book,{contacts:{}});
 assert.deepEqual(d.totals,[17000,12000,10000]);
 assert.equal(d.rows[0].reason,"Stale attribution");
 assert.equal(d.rows[0].gap,5000);
 assert.equal(d.rows[0].shared,1);
});
test("only direct numbers provide matching evidence",()=>{
 assert.ok(q.suggest(index,record).items[0].reasons.includes("Direct phone"));
 const other=structuredClone(index);other["12345"][4].direct=false;
 assert.ok(!q.suggest(other,record).items[0].reasons.includes("Direct phone"));
 assert.equal(q.suggest(index,record,"12345").items[0].crd,"12345");
});
test("independent roster email outranks a map-only match and requires the current address",()=>{
 const idx={...index,"98765":["New Name","Other","Portland","OR",{emailAddress:"LEE@example.org"}],"98766":["Other Person","Other","Portland","OR"]};
 const match=q.suggest(idx,record,"",3,"98766","98765").items[0];
 assert.equal(match.crd,"98765");
 assert.ok(match.reasons.includes("Unique ACT! and firm roster email"));
 assert.ok(!q.suggest(idx,{...record,emailAddress:"changed@example.org"},"",3,"","98765").items.some(m=>m.crd==="98765"));
});
test("a unique email surfaces even when names changed without automatic approval",()=>{
 const matches=q.suggest({...index,"98765":["New Name","Other","Portland","OR"]},record,"",3,"98765");
 assert.equal(matches.items[0].crd,"98765");
 assert.equal(matches.items[0].strong,false);
 assert.ok(matches.items[0].reasons.includes("Unique ACT! and map email"));
});
function fixture(){
 let r=structuredClone(record);const writes=[];
 const act={qualityRequest:async(k,m,path,next)=>{
   if(path.startsWith("api/metadata/"))return [{value:"Large",description:"Large Cap"}];
   if(path.startsWith("api/contacts?"))return [];
   if(m==="PUT"){writes.push(next);r=next;}
   return structuredClone(r);
 }};
 const journal={lock:async(_,f)=>f(),begin:async()=>1,finish:async()=>{},table:async()=>({upsertEntity:async()=>{}})};
 const api=q.service({contacts:{},crm_contact_ids:{[key]:id},quality_candidates:pack(index)},act,journal);
 return {api,writes,r,act};
}
test("confirmed sparse edits preserve unrelated fields, reject stale and unauthorized links",async()=>{
 const {api,writes}=fixture();
 const d=await api(who,{quality:"detail",key});
 const req={key,quality:"save",revision:d.revision,confirmed:true,link:"12345",fields:{comments:"New",product_interest:"Large"}};
 await assert.rejects(api({...who,roles:[]},req));
 await assert.rejects(api(who,{...req,fields:{email__y_n:"2"}}));
 await assert.rejects(api(who,{...req,confirmed:false}));
 await assert.rejects(api(who,{...req,fields:{product_interest:"Other"}}));
 assert.equal(writes.length,0);
 await api(who,req);
 assert.equal(writes[0].customFields.crd,12345);
 assert.equal(writes[0].customFields.email__y_n,"NC");
 assert.equal(writes[0].customFields.comments,"New");
 await assert.rejects(api(who,{...req,link:""}));
 assert.equal(writes.length,1);
});
test("blocks duplicate address and existing CRD, admin report requires role",async()=>{
 const {api,act,writes}=fixture();
 const d=await api(who,{quality:"detail",key});
 const req={key,quality:"save",revision:d.revision,confirmed:true};
 act.qualityRequest=async(k,m,path)=>path.startsWith("api/contacts?")?[{id:"other"}]:record;
 await assert.rejects(api(who,{...req,fields:{emailAddress:"other@example.org"}}),/Another ACT/);
 await assert.rejects(api(who,{...req,link:"12345",fields:{}}),/existing CRD/);
 await assert.rejects(api({id:"u"},{quality:"report"}),/Administrator/);
 assert.equal(writes.length,0);
});

test("reps flag without corrections and only admins can review",async()=>{
 const entries=[];
 const journal={table:async()=>({createEntity:async e=>entries.push(e),listEntities:()=>entries,
  updateEntity:async e=>Object.assign(entries[0],e)})};
 const rep={id:"r",name:"Sales",roles:[]};
 const api=q.service({contacts:{},crm_contact_ids:{},quality_candidates:pack(index)}, {},journal);
 await assert.rejects(api(rep,{quality:"flag",key:"12345"}));
 await api(rep,{quality:"flag",key:"12345",fields:["Address"],requestId:"test"});
 assert.equal(entries.length,1);
 await assert.rejects(api(rep,{quality:"flags"}));
 const update={quality:"resolveFlag",key:entries[0].rowKey,etag:"1",state:"Reviewed"};
 await assert.rejects(api(rep,update));
 await api(who,update);
 assert.equal((await api(who,{quality:"flags"})).rows[0].state,"Reviewed");
});

test("broker conflicts restrict review to admins and reopen for a revised allocation",async()=>{
 const book={people:{a:["1","Advisor"]},discrepancies:[{code:"example",copies:[
  {key:"a",amounts:[900,500,400]},{key:"",amounts:[900,400,500]}]}]};
 const entries=[];
 const db={async *listEntities(){yield* entries},async createEntity(row){entries.push({...row,etag:"v1"})},
 async getEntity(){return entries[0]},async updateEntity(row,mode,opts){assert.equal(opts.etag,"v1");entries[0]=row}};
 const api=q.service({quality:pack(book)},{},{table:async()=>db});
 const fetch=()=>api(who,{quality:"accounts"});
 await assert.rejects(api({id:"rep"},{quality:"accounts"}));
 const [r]=(await fetch()).rows;
 assert.equal(r.spread,0);
 assert.equal(r.copies[1].name,"Restricted contact");
 const change={quality:"reviewAccount",key:r.key,reviewed:true};
 await assert.rejects(api({id:"rep"},change));
 await api(who,change);
 assert.equal((await fetch()).rows[0].reviewed,true);
 await api(who,{...change,etag:"v1",reviewed:false});
 assert.equal((await fetch()).rows[0].reviewed,false);
 book.discrepancies[0].copies[1].amounts=[900,399,501];
 assert.notEqual(q.discrepancies(book)[0].key,r.key);
});

test("phone verification accepts ACT! formatting while rejecting changed digits",async()=>{
 for(const same of [true,false]){
   const {api,act}=fixture(), original=act.qualityRequest;
   act.qualityRequest=async(...args)=>{
     const r=await original(...args);
     if(r.businessPhone==="2125550199")r.businessPhone=same?"+1 (212) 555-0199":"212-555-0198";
     return r;
   };
   const d=await api(who,{quality:"detail",key});
   const save=api(who,{quality:"save",key,revision:d.revision,confirmed:true,fields:{businessPhone:"2125550199"}});
   if(same)await save;
   else await assert.rejects(save,/did not confirm/);
 }
});
