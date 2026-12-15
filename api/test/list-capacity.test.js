// Offline tests. Never load application credentials or contact a live service.
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"), path=require("node:path"), vm=require("node:vm");
const source=name=>fs.readFileSync(path.resolve(__dirname,"../../webapp",name+".js"),"utf8");
const dial=source("dial"), app=source("app");
const rows=(n,start=1)=>Array.from({length:n},(_,i)=>({crd:String(start+i),name:"Example"}));
function fixture(){
  const writes=[], prompts=[];
  const ctx=vm.createContext({URLSearchParams,crypto:require("node:crypto").webcrypto,confirm:msg=>{prompts.push(msg);return true;},
    fetch:()=>{throw Error("Unexpected request");}});
  ctx.window=ctx;
  vm.runInContext(dial,ctx);
  vm.runInContext(app.slice(app.indexOf("function mergeListContacts("),app.indexOf("function visibleAdvisorIds(")),ctx);
  const D=ctx.Dial;
  D.loadLists=async()=>[];
  D.readLists=async owner=>[];
  D.saveNewList=async(name,items,owner)=>{writes.push([name,items.length,owner]);return {name,items,count:items.length};};
  D.updateSavedList=async(target,{items},owner)=>D.saveNewList(target.name,items,owner);
  return {ctx,D,writes,prompts};
}
test("Capacity and size boundaries",()=>{
 const {D}=fixture();
 assert.equal(D.capacity(799),"");
 assert.match(D.capacity(800),/200 remaining/);
 assert.match(D.capacity(1000),/Full/);
 assert.equal(D.listParts("A",rows(1000)).length,1);
 const rich=rows(1000).map(x=>({...x,firm:"F".repeat(115),email:"a".repeat(110)}));
 const split=D.listParts("A".repeat(60),rich);
 assert(split.length>1 && split.every(p=>p.name.length<=60));
 assert.equal(split.reduce((n,p)=>n+p.added,0),1000);
});
test("2,347 unique contacts split in order after review, in the correct workspace",async()=>{
 const {ctx,writes,prompts}=fixture();
 const result=await ctx.saveListSelection("Prospects",rows(2347).concat(rows(10)),null,"owner");
 assert.equal(result.duplicates,10);
 assert.equal(prompts.length,1);
 assert.deepEqual(writes,[["Prospects (1)",1000,"owner"],["Prospects (2)",1000,"owner"],["Prospects (3)",347,"owner"]]);
});
test("Existing members are deducted first, cancel writes nothing",async()=>{
 const {ctx,writes,prompts}=fixture();
 const target={name:"A",items:rows(999)};
 await ctx.saveListSelection("A",rows(2,999),target);
 assert.equal(prompts.length,0);
 assert.deepEqual(writes,[["A",1000,null]]);
 writes.length=0;
 await ctx.saveListSelection("A",rows(4,999),target);
 assert.deepEqual(writes,[["A",1000,null],["A (2)",2,null]]);
 writes.length=0;
 ctx.confirm=()=>false;
 assert.equal(await ctx.saveListSelection('A',rows(2,999),target,null,true),null);
 assert.equal(await ctx.saveListSelection("A",rows(4,999),target),null);
 assert.equal(writes.length,0);
});
test("Name collisions and failures between parts never silently succeed",async()=>{
 const {ctx,D,writes}=fixture();
 D.readLists=async()=>[{name:"A (2)"}];
 await assert.rejects(ctx.saveListSelection("A",rows(1001)),/already exists/);
 assert.equal(writes.length,0);
 D.readLists=async()=>[];
 const save=D.saveNewList;
 D.saveNewList=(name,...args)=>{if(writes.length) throw Error("offline");return save(name,...args);};
 await assert.rejects(ctx.saveListSelection("A",rows(1001)),/Stopped after saving A \(1\)/);
});
test("A full Field list offers a continuation without changing the queue",async()=>{
 const {ctx,D,prompts}=fixture();
 const items=rows(1000);
 Object.assign(D.state,{listId:"current",items,listName:"Atlanta",cursor:17,ready:true,problem:""});
 const saved=[];
 ctx.fetch=async(url,opts)=>({ok:true,headers:{get:()=>"application/json"},json:async()=>{
   if(opts.method==="PUT"){saved.push(JSON.parse(opts.body));return saved[0];}
   return url.includes("id=")?{name:"Atlanta",items}:{lists:[]};
 }});
 const result=await D.add(rows(1,1001)[0]);
 assert.equal(prompts.length,1);
 assert.equal(result.continuation,true);
 assert.equal(saved[0].name,"Atlanta (2)");
 assert.equal(saved[0].items.length,1);
 assert.equal(D.state.listId,"current");
 assert.equal(D.state.cursor,17);
 assert.equal(D.state.items.length,1000);
});

test("A storage rejection rolls back the pending contact and offers a continuation",async()=>{
 const {ctx,D,prompts}=fixture();
 const items=rows(900).map(r=>({...r,firm:"A".repeat(115),email:"B".repeat(110)}));
 Object.assign(D.state,{listId:"current",items,listName:"Test",cursor:12,ready:true,problem:""});
 ctx.confirm=msg=>{prompts.push(msg);return false;};
 ctx.fetch=async(url,opts)=>{
   const write=["PUT","PATCH"].includes(opts.method);
   return {ok:!write,status:write?413:200,headers:{get:()=>"application/json"},json:async()=>write
     ? {error:"This list exceeds its storage budget; narrow the selection."}
     : url.includes("id=")?{name:"Test",items}:{lists:[]}};
 };
 const item=rows(1,901)[0];
 assert.equal((await D.add(item)).cancelled,true);
 assert.equal((await D.addToList("current",item)).cancelled,true);
 assert.equal(prompts.length,2);
 assert.equal(D.state.items.length,900);
 assert.equal(D.state.cursor,12);
});
