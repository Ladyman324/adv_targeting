"use strict";
const zlib=require("node:zlib");
const unpack=s=>JSON.parse(zlib.gunzipSync(Buffer.from(s,"base64")));
const normalize=name=>String(name||"").normalize("NFKC").toLowerCase()
  .replace(/&/g," and ").replace(/['\u2019.]/g,"").replace(/[^\p{L}\p{N}]+/gu," ").trim().replace(/^the /,"");
const key=(firm,name)=>firm && normalize(name) ? firm+":"+normalize(name) : "";
// A code-only release may supply an index bound to the retained contact snapshot.
// Full data builds embed the same index in the ACT lookup.
function teamData(lookup){
  if(lookup.team_directory)return lookup.team_directory;
  const file=require("node:path").join(__dirname,"advisor-team-index.json");
  if(!require("node:fs").existsSync(file))return "";
  const index=require(file);
  if(!lookup.contact_source_sha256||index.source!==lookup.contact_source_sha256)
    throw Error("Team directory does not match the published contact data.");
  return index.data;
}
const cache=new WeakMap();
function directory(lookup){
  if(cache.has(lookup))return cache.get(lookup);
  const people=lookup.quality_candidates?unpack(lookup.quality_candidates):{};
  const teams=lookup.team_directory?unpack(lookup.team_directory):{};
  const groups=new Map(), firmNames=new Map(), search=[];
  for(const [id,[name,firm,city,state,detail]] of Object.entries(people)){
    const [fc,label,group]=teams[id]||[];
    const k=key(fc,label);
    if(k){
      if(!groups.has(k))groups.set(k,{name:label,ids:new Set(),keys:new Set()});
      const g=groups.get(k);
      if(group)g.keys.add(group);
      g.ids.add(id);
      if(!firmNames.has(fc))firmNames.set(fc,new Set());
      firmNames.get(fc).add(label);
    }
    if(fc||detail?.emailAddress||lookup.contacts?.[id])
      search.push([id,normalize([name,firm,city,state,detail?.emailAddress].join(" "))]);
  }
  // Preserve verified ACT! edits through the next snapshot only for identifiable teams.
  const saved={};
  for(const [id,[firm,name,,department]] of Object.entries(teams)){
    if(!department||key(firm,name)===key(firm,department))continue;
    const target=groups.get(key(firm,department));
    if(target&&target.keys.size<=1)saved[id]={department};
  }
  const index={people,teams,groups,firmNames,search,saved,linked:lookup.contacts||{}};
  cache.set(lookup,index);
  return index;
}
function view(lookup,changes={}){
  const idx=directory(lookup), {people,teams,groups}=idx;
  changes={...idx.saved,...changes};
  for(const [id,f] of Object.entries(idx.saved))if(!("department" in changes[id]))changes[id]={...f,...changes[id]};
  const touched=new Set(), edited=new Map(), affected=new Set();
  for(const [id,fields] of Object.entries(changes)){
    if(!Object.hasOwn(fields,"department")||!teams[id])continue;
    const [firm,name]=teams[id], k=key(firm,fields.department);
    touched.add(key(firm,name));touched.add(k);
    edited.set(id,k);affected.add(id);
  }
  touched.delete("");
  const groupFor=id=>edited.get(id)??key(...(teams[id]||[]));
  const members=k=>{
    const g=groups.get(k);
    if(!k||g?.keys.size>1)return [];
    const ids=new Set(g?.ids);
    for(const [id,target] of edited)if(target===k)ids.add(id);else ids.delete(id);
    return [...ids].filter(id=>people[id]).map(id=>[id,people[id][0]]);
  };
  function update(){
    const out={};
    for(const k of touched){
      const g=groups.get(k);
      if(g?.keys.size>1)continue;
      const m=members(k);
      const name=g?.name||changes[m[0]?.[0]]?.department||"";
      for(const [id] of m)out[id]={n:name,m,sz:m.length,key:"live:"+k};
    }
    for(const id of affected)if(!out[id])out[id]=null;
    return out;
  }
  function choices(id){
    const fc=teams[id]?.[0], names=new Set(idx.firmNames.get(fc));
    for(const other of edited.keys())if(teams[other][0]===fc&&changes[other].department)names.add(changes[other].department);
    return [...names].sort();
  }
  return {...idx,groupFor,members,choices,update,edited,changes};
}
function sameFirm(index,a,b){
  const fa=index.teams[a]?.[0],fb=index.teams[b]?.[0];
  if(fa&&fb)return fa===fb;
  const firm=index.people[a]?.[1];
  return !!firm && firm===index.people[b]?.[1];
}

// A shared city, zip or firm is not enough. Ignore suites, but keep street numbers and directions.
function building(address){
  const zip=String(address?.postalCode||"").trim().match(/^(\d{5})(?:-\d{4})?$/)?.[1];
  const line=String(address?.line1||"").toLowerCase().replace(/[.,]/g," ")
    .replace(/\s+(?:(?:suite|ste|unit|fl|floor|room|rm)\s*#?\s*[\w-]+|#\s*[\w-]+|\d+(?:st|nd|rd|th)\s+floor)\s*$/,"")
    .trim().replace(/\s+/g," ");
  if(!zip||!line||!/\d/.test(line)||/\bp\s*o\s*box\b/.test(line))return "";
  const abbreviations={street:"st",avenue:"ave",road:"rd",drive:"dr",boulevard:"blvd",parkway:"pkwy",
    plaza:"plz",lane:"ln",court:"ct",highway:"hwy",north:"n",south:"s",east:"e",west:"w"};
  return zip+" "+line.split(" ").map(w=>Object.hasOwn(abbreviations,w)?abbreviations[w]:w).join(" ");
}
function relation(index,a,b){
  const same=sameFirm(index,a,b);
  const k=index.groupFor(a), group=index.groups.get(k);
  const team=!!(same && k && index.groupFor(b)===k && !(group?.keys.size>1));
  const address=id=>index.changes[id]?.businessAddress||index.people[id]?.[4]?.businessAddress;
  const here=building(address(a));
  const office=!!here && here===building(address(b));
  return {same,team,office};
}
async function search(who,input){
  const store=require("./email-store"),registry=require("./recipient-registry");
  const message=await store.getMessage(who.id,input.batchId,input.messageId);
  if(!message?.contactId)return {people:[]};
  const id=message.contactId;
  const main=await registry.verify(id,message.recipientEmail);
  const index=await require("./act-contact-context").service().teamView(who);
  const q=normalize(input.query).slice(0,96);
  const candidates=new Set(), hints=new Set(main.teammates.map(m=>m.crd));
  if(!q){
    for(const m of index.members(index.groupFor(id)))candidates.add(m[0]);
    for(const hint of hints)if(!index.edited.has(id)&&!index.edited.has(hint))candidates.add(hint);
  }else if(q.length>=2){
    const words=q.split(" "), buckets=[[],[],[],[]];
    for(const [other,text] of index.search){
      if(other===id||(!words.every(w=>text.includes(w))&&other!==q))continue;
      const rel=relation(index,id,other);
      const bucket=buckets[rel.team?0:rel.same?(rel.office?1:2):3];
      if(bucket.length<24)bucket.push(other);
    }
    for(const bucket of buckets)for(const crd of bucket.slice(0,12))candidates.add(crd);
  }
  candidates.delete(id);
  const people=[];
  // Rehydrate selected copies even after the search is cleared or the editor is reopened.
  const chosen=new Set((message.teammateCcCrds||[]).map(String));
  const ids=[...new Set([...chosen,...[...candidates].slice(0,80)])];
  const teamName=index.groups.get(index.groupFor(id))?.name||index.changes[id]?.department;
  const identifiable=!!teamName&&index.members(index.groupFor(id)).length>0;
  for(let i=0;i<ids.length;i+=6){
    const rows=await Promise.all(ids.slice(i,i+6).map(async crd=>{
      let r;
      try{r=await registry.resolve(crd);}catch(e){if(e.statusCode===409)return null;throw e;}
      const rel=relation(index,id,crd);
      const [name,firm,city,state]=index.people[crd]||[];
      const teammate=rel.team||(!index.edited.has(id)&&!index.edited.has(crd)&&hints.has(crd)&&rel.same);
      if(!chosen.has(crd)&&!q&&!teammate)return null;
      const linked=!!index.linked[crd];
      const currentTeam=index.changes[crd]?.department??index.teams[crd]?.[1];
      return {crd,name:r.name||name,email:r.email,firm:firm||r.firm,city,state,teammate,same:rel.same,
        sameBuilding:rel.office, currentTeam,linked,
        associate:rel.same&&!teammate&&linked&&identifiable};
    }));
    people.push(...rows.filter(Boolean));
  }
  const blocked=people.length?await require("./email-suppress").blockedAmong(people.map(p=>({contactId:p.crd,email:p.email}))):new Map();
  const eligible=people.filter(p=>!blocked.has(p.email));
  return {people:eligible.filter(p=>candidates.has(p.crd)),copies:eligible.filter(p=>chosen.has(p.crd)),
    teamName,firm:index.people[id]?.[1]||main.firm};
}
module.exports={teamData,normalize,directory,view,sameFirm,relation,search};
