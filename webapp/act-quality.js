(() => {
"use strict";
const esc=x=>String(x??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const phoneDigits=value=>String(value||"").replace(/\D/g,"").replace(/^1(?=\d{10}$)/,"");
const samePhone=(a,b)=>/^\d{10}$/.test(phoneDigits(a))&&phoneDigits(a)===phoneDigits(b);
const phoneField=k=>["businessPhone","mobilePhone","2nd_phone"].includes(k);
const money=c=>new Intl.NumberFormat("en-US",{style:"currency",currency:"USD",maximumFractionDigits:0}).format(c/100);
const opts=(items,value)=>items.map(v=>'<option '+(v===value?'selected':'')+'>'+esc(v)+'</option>').join("");
const api=async(quality,params={})=>{
  const r=await fetch("/api/contact-address",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({quality,...params})});
  const d=await r.json();
  if(!r.ok)throw Error(d.error||d.message||"ACT! is unavailable. Please try again.");
  return d;
};
function panel(title,wide=false){
  const el=document.createElement("dialog");
  el.setAttribute("aria-label",title);
 el.className="dq"+(wide?" dq-wide":"");
  el.innerHTML=`<header><h2>${esc(title)}</h2><button aria-label="Close">×</button></header>
   <main><p role="status">Loading…</p></main><footer hidden></footer>`;
  document.body.append(el);el.showModal();
  el.querySelector("header button").onclick=()=>el.close();
  el.onclose=()=>el.remove();
  return el;
}
const addressKeys=["line1","line2","line3","city","state","postalCode"];
const labels={firstName:"First name",lastName:"Last name",salutation:"Dear",jobTitle:"Title",department:"Team",
 businessPhone:"Business phone",businessExtension:"Extension","2nd_phone":"Other phone",mobilePhone:"Mobile",emailAddress:"Email",website:"Website",
 line1:"Street",line2:"Suite / unit",line3:"Address line 3",city:"City",state:"State",postalCode:"ZIP",businessAddress:"Business address"};
const display=v=>typeof v==="object"&&v?addressKeys.map(k=>v[k]).filter(Boolean).join(", "):String(v||"");
function input(k,v,locked=false){
 return `<label class="${["department","emailAddress","website","line1"].includes(k)?"dq-full":""}">${labels[k]}<input name="${k}" value="${esc(v)}" ${locked?"readonly":""} ${["firstName","lastName"].includes(k)?"required":""}></label>`;
}
async function showConflicts(slot){
 try{
  const {rows}=await api("accounts");
  if(!slot.isConnected||!rows.length)return;
  const amount=c=>new Intl.NumberFormat("en-US",{style:"currency",currency:"USD"}).format(c/100);
  slot.innerHTML='<details class="dq-conflicts"><summary></summary><p>All broker codes with conflicting ACT! balances. The first copy is used for the ACT! total. Reviewing a discrepancy leaves balances unchanged.</p><div></div></details>';
  const update=()=>slot.querySelector("summary").textContent="Broker code conflicts ("+rows.length+") · "+rows.filter(r=>!r.reviewed).length+" open";
  update();
  const list=slot.querySelector("div");
  for(const r of rows){
    const item=document.createElement("details");
    list.append(item);
    item.innerHTML=`<summary><strong>${esc(r.code)}</strong> · ${r.spread?amount(r.spread)+" difference":"Product mix differs"} <span></span></summary>
     ${r.copies.map((c,i)=>`<div><strong>${esc(c.name)}</strong> ${i?"":"· Selected"} <div class="dq-values">${["Total","ACV","LCV"].map((name,j)=>"<span>"+name+" "+amount(c.amounts[j])+"</span>").join("")}</div></div>`).join("")}
     <button type="button"></button> <small role="status"></small>`;
    const button=item.querySelector("button"),status=item.querySelector("small");
    function paint(){
      item.querySelector("summary span").textContent=r.reviewed?"Reviewed":"Open";
      status.textContent=r.reviewed?[r.by,new Date(r.at).toLocaleDateString()].join(" · "):"";
      button.textContent=r.reviewed?"Reopen":"Mark reviewed";
      update();
    }
    paint();
    button.onclick=async()=>{
      button.disabled=true;
      try{
        const saved=await api("reviewAccount",{key:r.key,etag:r.etag,reviewed:!r.reviewed});
        Object.assign(r,saved);paint();
      }catch{status.textContent="Could not confirm the change. Reopen Asset coverage to refresh.";}
      finally{button.disabled=false;}
    };
  }
 }catch{slot.textContent="Broker code review unavailable. Reopen Asset coverage to retry.";}
}
function teamKey(value){
 return String(value||"").normalize("NFKC").toLowerCase().replace(/&/g," and ")
  .replace(/['\u2019.]/g,"").replace(/[^\p{L}\p{N}]+/gu," ").trim().replace(/^the /,"");
}
async function edit(key,create=null,after=null,suggestedTeam="",reviewCrd=""){
 const el=panel(create?"Add to ACT!":"Edit ACT! contact"),main=el.querySelector("main"),foot=el.querySelector("footer");
 try{
  const data=create?{name:create.fullName,company:create.company,crd:key,fields:{...create,...create.customFields},options:await api("options",{key,company:create.company})}:await api("detail",{key});
  const f=data.fields,fields=["firstName","lastName","salutation","jobTitle","department","businessPhone","businessExtension","2nd_phone","mobilePhone","emailAddress","website"];
  const programs=data.options.user5,interests=data.options.product_interest;
  const chosen=(f.product_interest||"").split(";").filter(Boolean);
  const program=f.user5||(create&&/^raymond james\b/i.test(data.company)?"RJ":"");
  main.innerHTML=`<div class="dq-person"><strong>${esc(data.name)}</strong><span>${esc(data.company)} · ${data.crd?"CRD "+esc(data.crd):"No CRD"}</span></div>
    <small>${data.edited?"ACT! updated "+esc(new Date(data.edited).toLocaleDateString()):""}</small>
    ${reviewCrd?`<p role="status">${data.crd ? (data.crd===reviewCrd?"ACT! already lists this CRD. The published map link may still be pending.":"ACT! lists a different CRD. Ask an administrator to review the identity.") :
    "The published email matches, but ACT! has no CRD. Verify the name, firm and office against CRD "+esc(reviewCrd)+". "+(data.admin?"Select the matching advisor below to link the CRD.":"An administrator can confirm the link.")}</p>`:""}
    <section id="dqMatch"></section><form>
    <h3>Contact details</h3><div class="dq-grid">${fields.map(k=>input(k,f[k],k==="emailAddress"&&(create||/@eicatlanta\.com$/i.test(f.emailAddress)))).join("")}</div>
    <h3>Business address</h3><div class="dq-grid">${addressKeys.map(k=>input(k,f.businessAddress?.[k])).join("")}</div>
    <h3>Relationship</h3><div class="dq-grid dq-relationship"><label>Program Type<select name="user5"><option value="">Choose program</option>
    ${program&&!programs.some(([v])=>v===program)?'<option selected>'+esc(program)+'</option>':""}
    ${programs.map(([code,name])=>`<option value="${esc(code)}" ${program===code?"selected":""}>${esc(code)} · ${esc(name)}</option>`).join("")}</select></label>
    <div class="dq-interest"><span id="dq-interest-label">Interest</span><button type="button" aria-expanded="false" aria-controls="dq-interest-list" aria-labelledby="dq-interest-label dq-interest-value"><span id="dq-interest-value"></span></button></div>
    <div hidden class="dq-full dq-options" id="dq-interest-list" role="group" aria-labelledby="dq-interest-label">${interests.map(([code,name])=>`<label><input type="checkbox" name="interest" value="${esc(code)}" ${chosen.includes(code)?"checked":""}>${esc(name)}</label>`).join("")||"<small>No interest choices available.</small>"}</div>
    <label class="dq-full">Comments<textarea name="comments" maxlength="100" rows="2">${esc(f.comments)}</textarea><small></small></label></div>
    ${create?`<p>Mail Code · ${esc(f.email__y_n==="2"?"Email only":f.email__y_n)}</p>`:""}
    </form>`;
  const form=main.querySelector("form"),control=k=>form.elements.namedItem(k);
  const choices=document.createElement("datalist");
  choices.id="dqTeams";
  const names=[...new Set(data.teams||data.options.teams||[])].sort();
  choices.innerHTML=opts(names);
  const team=control("department");
  const note=document.createElement("small");
  team.after(note);
  if(suggestedTeam&&!team.value)team.value=suggestedTeam;
  const suggest=()=>{
    const k=teamKey(team.value);
    const similar=names.filter(n=>k&&teamKey(n)===k);
    note.textContent=similar.length>1?"Multiple similar names. Verify the team before saving.":similar.length&&team.value!==similar[0]?"Matches "+similar[0]:"";
    const tokens=k.split(" ").filter(w=>w.length>2&&!["team","group","and","management","wealth"].includes(w));
    const matches=names.filter(n=>!k||teamKey(n).includes(k)||tokens.some(w=>teamKey(n).split(" ").includes(w)));
    choices.innerHTML=opts(matches);
    if(!similar.length&&tokens.length&&matches.length){
      note.textContent="Similar teams ";
      for(const n of matches.slice(0,3)){
        const b=document.createElement("button");b.type="button";b.textContent=n;
        b.onclick=()=>{team.value=n;team.dispatchEvent(new Event("input",{bubbles:true}));};
        note.append(b);
      }
    }
  };
  team.addEventListener("input",suggest);suggest();
  form.append(choices);control("department").setAttribute("list",choices.id);
  const direct=data.match?.details?.direct?data.match.details.businessPhone:data.options.directPhone;
  if(direct&&samePhone(direct,f.businessPhone))
    control("businessPhone").parentNode.firstChild.textContent="Direct phone";
  if(create&&direct&&!samePhone(direct,f.businessPhone)&&!f["2nd_phone"]&&!f.businessExtension){
    control("2nd_phone").value=f.businessPhone||"";
    control("businessPhone").value=direct;
    control("businessPhone").parentNode.firstChild.textContent="Direct phone";
  }
  const toggle=form.querySelector(".dq-interest button"),options=form.querySelector(".dq-options");
  toggle.onclick=()=>{
    options.hidden=!options.hidden;
    toggle.setAttribute("aria-expanded",String(!options.hidden));
  };
  options.onkeydown=e=>{
    if(e.key==="Escape"){e.preventDefault();e.stopPropagation();toggle.click();toggle.focus();}
  };
  const hint=()=>{control("comments").nextElementSibling.textContent=control("comments").value.length+" / 100";
    const interest=new FormData(form).getAll("interest");
    const names=interests.filter(([k])=>interest.includes(k)).map(([,v])=>v);
    toggle.firstElementChild.textContent=names.length>1?names.length+" selected":names[0]||"Choose";
    toggle.title=names.join(", ");
    toggle.classList.toggle("dq-unfilled",!!create&&!names.length&&!!interests.length);
    control("user5").classList.toggle("dq-unfilled",!!create&&!control("user5").value&&!!programs.length);
  };
  form.oninput=hint;hint();
  let link="",dirty=!!suggestedTeam&&team.value!==f.department;
  if(suggestedTeam){
    const prompt=document.createElement("div");
    prompt.className="dq-tools";
    const label=document.createElement("span");
    const already=teamKey(f.department)===teamKey(suggestedTeam);
    label.textContent=already?"ACT! already lists this team.":f.department?
      "Current ACT! team: "+f.department:"Proposed team: "+suggestedTeam;
    prompt.append(label);
    if(!already&&f.department){
      const use=document.createElement("button");use.type="button";
      use.textContent="Use "+suggestedTeam;
      use.onclick=()=>{team.value=suggestedTeam;team.dispatchEvent(new Event("input",{bubbles:true}));team.focus();};
      prompt.append(use);
    }
    form.before(prompt);
  }
  form.addEventListener("input",()=>dirty=true);
  const match=main.querySelector("#dqMatch");
  function compare(m){
    const d=m.details||{},rows=["businessPhone","emailAddress","department","jobTitle","businessAddress"].filter(k=>d[k]&&display(d[k])!==display(f[k])&&!(phoneField(k)&&samePhone(d[k],f[k])));
    match.innerHTML=`<h3>${data.crd?"Compare with firm roster":"Review advisor match"}</h3>
      <strong>${esc(m.name)} · CRD ${esc(m.crd)}</strong>
      ${m.reasons?.length?'<small class="dq-exact">'+esc(m.reasons.join(" · "))+'</small>':""}<p>${esc([m.company,m.town,m.state].filter(Boolean).join(" · "))}</p>
      ${rows.length?`<small>${esc(d.source||"Firm roster")} · Select changes individually</small>
        <div class="dq-compare"><b>ACT!</b><b>Roster</b>${rows.map(k=>`<div><small>${labels[k]}</small>${esc(display(f[k])||"—")}</div><button data-use="${k}"><small>Use ${k==="businessPhone"?(d.direct?"direct phone":"office phone"):labels[k]}</small>${esc(display(d[k]))}</button>`).join("")}</div>`:"<p>No distinct roster details available.</p>"}
      ${!data.crd?(data.admin?`<label><input type="checkbox" data-link>Link CRD ${esc(m.crd)} after review</label>`:"<p>Ask an administrator to confirm this link.</p>")+'<button data-back>Back to matches</button>':""}`;
    match.querySelector("[data-back]")?.addEventListener("click",()=>{link="";matches(data.matches);});
    match.querySelector("[data-link]")?.addEventListener("change",e=>{link=e.target.checked?m.crd:"";dirty=true;});
    match.querySelectorAll("[data-use]").forEach(b=>b.onclick=()=>{
      const k=b.dataset.use;
      if(k==="businessAddress")addressKeys.forEach(a=>control(a).value=d[k][a]||"");
      else {
        if(k==="businessPhone"&&control(k).value){
          if(!d.direct&&!confirm("Replace the current business number with an office number?"))return;
          if(!control("2nd_phone").value)control("2nd_phone").value=control(k).value;
          else if(!confirm("The other phone field is occupied. Replace the business number without keeping it?"))return;
          control("businessExtension").value="";
          control(k).parentNode.firstChild.textContent=d.direct?"Direct phone":"Office phone";
        }
        control(k).value=d[k];
      }
      b.disabled=true;b.querySelector("small").textContent="Selected ✓";dirty=true;
    });
  }
  function matches(result,query=""){
    match.innerHTML=`<h3>Find matching advisor</h3><div class="dq-tools"><input aria-label="Advisor search" placeholder="Name, firm or CRD" value="${esc(query)}"><button>Search</button></div>
      ${result.items.map((m,i)=>`<button class="dq-row" data-i="${i}"><strong>${esc(m.name)} · ${esc(m.crd)}</strong><span>${esc([m.company,m.town,m.state].join(" · "))}</span>
        <small>${m.strong?"Strong":"Review"} · ${esc(m.reasons.join(" · ")||"Manual search")}</small></button>`).join("")||"<p>No likely matches. Search by name or CRD.</p>"}
      ${result.total>result.items.length?'<button data-more>Show more matches</button>':""}`;
    const box=match.querySelector("input");
    async function search(n){
      try{const v=box.value.trim();const d=await api("match",{key,query:v,limit:n});if(box.isConnected)matches(d.matches,v);}
      catch(e){error(e);}
    }
    match.querySelector(".dq-tools button").onclick=()=>search(10);
    box.onkeydown=e=>{if(e.key==="Enter")search(10);};
    match.querySelector("[data-more]")?.addEventListener("click",()=>search(result.items.length+10));
    match.querySelectorAll("[data-i]").forEach(b=>b.onclick=()=>compare(result.items[b.dataset.i]));
  }
  if(data.match)compare(data.match);
  else if(data.matches)matches(data.matches);
  foot.hidden=false;
  foot.innerHTML=`<span role="status">${data.inactive?"Inactive record · Review attribution in ACT!":""}</span><button>Cancel</button><button class="dq-primary" ${data.inactive?"disabled":""}>${create?"Add to ACT!":"Save to ACT!"}</button>`;
  const save=foot.lastElementChild,status=foot.firstElementChild,error=e=>status.textContent=e.message;
  const close=()=>{if(!dirty||confirm("Discard your unsaved changes?"))el.close();};
  el.oncancel=e=>{e.preventDefault();close();};foot.querySelector("button").onclick=el.querySelector("header button").onclick=close;
  form.onsubmit=e=>e.preventDefault();
  save.onclick=async()=>{
    if(!form.reportValidity())return;
    const values=new FormData(form),changes={};
    for(const k of [...fields,"user5","comments"])if(values.get(k)!==(f[k]||"")&&!(phoneField(k)&&samePhone(values.get(k),f[k])))changes[k]=values.get(k);
    const interestsNow=values.getAll("interest");
    const known=chosen.filter(v=>interests.some(([k])=>k===v));
    if(interestsNow.slice().sort().join(";")!==known.sort().join(";"))changes.product_interest=interestsNow.join(";");
    if(addressKeys.some(k=>values.get(k)!==(f.businessAddress?.[k]||"")))changes.businessAddress=Object.fromEntries(addressKeys.map(k=>[k,values.get(k)]));
    if(!create&&!link&&!Object.keys(changes).length){status.textContent="No changes selected.";return;}
    if(!confirm((create?"Add ":"Update ")+data.name+" in ACT!?"+(link?" Link CRD "+link+"?":"")+" "+Object.keys(changes).map(k=>labels[k]||({user5:"Program Type",product_interest:"Interest",comments:"Comments"})[k]).join(", ")))return;
    save.disabled=true;status.textContent="Verifying with ACT!…";
    try{
      const result=create?await api(undefined,{action:"add_contact",confirmed:true,crd:key,revision:create.revision,fields:changes}):await api("save",{key,fields:changes,link,confirmed:true,revision:data.revision});
      if(!result.verified)throw Error("Please verify the contact in ACT!.");
      if(result.unverifiedFields?.length)alert("Check in ACT! · "+result.unverifiedFields.join(", "));
      if(!create){
        publish(key,result.visible||changes);
        if(result.canonical&&result.canonical!==key)publish(result.canonical,result.visible||changes);
      }
      if("department" in changes)await refresh();
      el.close();after?.(result);
    }catch(e){error(e);save.disabled=false;}
  };
 }catch(e){main.textContent=e.message;}
}
function flag(key,name,context=""){
 const el=panel("Flag for review"),main=el.querySelector("main"),foot=el.querySelector("footer");
 const requestId=crypto.randomUUID();
 const options=["Email","Phone","Address","Firm or team","Name or title","ACT! or CRD match","Assets","Other"];
 main.innerHTML='<div class="dq-person"><strong>'+esc(name)+'</strong></div><h3>What looks wrong?</h3>'+
   '<div class="dq-flags">'+options.map(s=>'<label><input type="checkbox" value="'+esc(s)+'"> '+esc(s)+'</label>').join("")+
   '</div><label>Note (optional)<textarea maxlength="1000" rows="3" placeholder="What should the admin check?"></textarea></label>'+
   '<small>Select an item or leave a note. You don’t need to know the correction.</small>';
 foot.hidden=false;
 foot.innerHTML='<span role="status"></span><button>Cancel</button><button class="dq-primary">Send for review</button>';
 if(context){
   main.querySelector("textarea").value=context.slice(0,1000);
   for(const input of main.querySelectorAll(".dq-flags input"))input.checked=["Email","ACT! or CRD match"].includes(input.value);
 }
 const [cancel,send]=foot.querySelectorAll("button"),status=foot.querySelector("span");
 cancel.onclick=()=>el.close();
 send.onclick=async()=>{
   const fields=[...main.querySelectorAll(":checked")].map(i=>i.value),note=main.querySelector("textarea").value.trim();
   if(!fields.length&&!note){status.textContent="Choose a field or add a note.";return;}
   send.disabled=true;
   try{
     await api("flag",{key,fields,note,requestId});
     main.textContent="Sent to an administrator for review. No contact details were changed.";
     send.remove();status.textContent="";cancel.textContent="Done";
   }catch(e){status.textContent=e.message;send.disabled=false;}
 };
}
async function showFlags(result,rows,refresh){
 const open=rows.filter(r=>r.state==="Open");
 result.innerHTML='<h3>'+open.length+' open flags</h3>';
 for(const r of rows){
   const box=document.createElement("details");box.className="dq-record";
   box.innerHTML='<summary><span><strong>'+esc(r.name)+'</strong><small>'+esc([r.firm,r.fields||"Note"].filter(Boolean).join(" · "))+'</small></span><span>'+esc(r.state)+'</span></summary>'+
     '<p>'+esc(r.actor)+' · '+esc(new Date(r.at).toLocaleDateString())+' · '+esc(r.advisor)+'</p><p>'+esc(r.note)+'</p>'+
     (r.editable?'<button data-dq="'+esc(r.advisor)+'">Review ACT! contact</button>':'')+
     '<label>Admin note<textarea rows="2" maxlength="1000">'+esc(r.resolution||"")+'</textarea></label>'+
     '<button class="dq-primary">'+(r.state==="Open"?"Mark reviewed":"Reopen")+'</button> <small role="status">'+esc(r.reviewer||"")+'</small>';
   box.querySelector(".dq-primary").onclick=async e=>{
     const b=e.currentTarget;b.disabled=true;
     try{await api("resolveFlag",{key:r.rowKey,etag:r.etag,state:r.state==="Open"?"Reviewed":"Open",resolution:box.querySelector("textarea").value});
       refresh();
     }catch(err){b.disabled=false;box.querySelector("[role=status]").textContent=err.message;}
   };
   result.append(box);
 }
}
function dashboard(){
 const el=panel("Data quality",true),main=el.querySelector("main");
 main.innerHTML=`<nav>${["Asset coverage","Identity matching","Contact details","Email bounces","Sync issues","Flagged contacts"].map((s,i)=>`<button data-tab="${i}">${s}</button>`).join("")}</nav>
 <div class="dq-tools"><input type="search" placeholder="Name, email, firm, CRD or reviewer" aria-label="Search records">
 <select aria-label="Product"><option value="">All products</option>${opts(["ACV","LCV","EICIX","MCV"])}</select>
 <select aria-label="Owner"></select><select aria-label="Firm"></select><select aria-label="Review status"><option value="">All statuses</option></select></div>
 <div class="dq-result"></div>`;
 const statuses=["Open","Researching","Needs research","No match","Stale attribution","Corrected","Reviewed"];
 const [product,owner,firm,state]=main.querySelectorAll("select"),search=main.querySelector("input"),result=main.querySelector(".dq-result");
 state.insertAdjacentHTML("beforeend",opts(statuses));
 let tab=0,ticket=0,limit=50,timer;
 const populate=(el,title,list)=>{if(!el.options.length)el.innerHTML='<option value="">'+title+'</option>'+opts(list);};
 async function refresh(){
  const n=++ticket;
  main.querySelectorAll("nav button").forEach(b=>b.setAttribute("aria-pressed",Number(b.dataset.tab)===tab));
  main.querySelector(".dq-tools").hidden=tab>=4;
  result.innerHTML='<p role="status">Checking records…</p>';
  try{
    if(tab===5){
      const d=await api("flags");if(ticket!==n)return;
      return showFlags(result,d.rows,refresh);
    }
    if(tab===4){
      const d=await api("sync");if(ticket!==n)return;
      result.innerHTML="<h3>Contact updates and your activity sync issues</h3>"+(d.rows.map(r=>`<p>${esc(r.advisorName)} · ${esc(r.detail)} ${r.key?'<button data-dq="'+esc(r.key)+'">Check contact</button>':""}</p>`).join("")||"<p>No pending reviews.</p>");return;
    }
    const data=await api("report",{filter:{product:product.value,owner:owner.value,firm:firm.value},status:state.value,
      limit,tab:["assets","identity","contacts"][tab],search:search.value});
    if(ticket!==n)return;
    populate(owner,"All owners",data.owners);populate(firm,"All firms",data.firms);
    const [a,m,c]=data.totals;
    const metric=(title,v)=>`<div><small>${title}</small><strong title="${money(v)}">${new Intl.NumberFormat("en-US",{style:"currency",currency:"USD",notation:"compact",maximumFractionDigits:2}).format(v/100)}</strong><span>${a?(v/a*100).toFixed(1)+"%":"—"}</span></div>`;
    result.innerHTML=`<div class="dq-stats">${metric("ACT! assets",a)}${metric("On map",m)}${metric("CRD linked",c)}${metric("Map gap",a-m)}</div>
     <p>Snapshot · ${esc(data.source)} · Shared accounts count once in totals. Each holder shows their full balance. Search and status filter the records below.</p>
     ${tab===0?'<div data-conflicts></div>':""}
     <h3>${data.count.toLocaleString()} ${["attribution reviews","identity reviews","contacts"][tab]}</h3>
     ${data.rows.map((r,i)=>`<details class="dq-record"><summary><span><strong>${esc(r.name||"Unnamed contact")}</strong>
       <small>${esc([r.firm,r.city,r.state,r.owner].filter(Boolean).join(" · "))}</small></span><span>${esc(r.reason)}${r.conflict?'<small>Conflicting email matches</small>':r.exact?'<small class="dq-exact">'+(r.roster?'Firm roster':'Map')+' email · CRD '+esc(r.exact)+'</small>':""}<small>${esc(r.review.status)}</small></span>
       <strong>${r.value?money(r.value):"—"}</strong></summary>
       <section data-i="${i}"></section></details>`).join("")||"<p>No matching records.</p>"}
     ${data.count>data.rows.length?(limit<1000?'<button data-more>Show more</button>':"<p>Narrow your search to see more records.</p>"):""}`;
    if(tab===0)showConflicts(result.querySelector("[data-conflicts]"));
    result.querySelector("[data-more]")?.addEventListener("click",()=>{limit+=50;refresh();});
    for(const block of result.querySelectorAll(".dq-record"))block.ontoggle=()=>{
      const box=block.querySelector("section");if(!block.open||box.children.length)return;
      const r=data.rows[box.dataset.i],v=r.review;
      box.innerHTML=`<p>${esc(r.email||"No email")} · ${esc(r.crd?"CRD "+r.crd:"No CRD")}</p>
       ${r.value?`<p>Off map ${money(r.gap)} · CRD linked ${money(r.linked)} · ${r.shared} shared accounts</p>`:""}
       <button class="dq-primary" data-edit>${r.crd?"Compare and edit":"Find match and edit"}</button>
       <div class="dq-grid"><label>Review status<select>${opts(statuses,v.status)}</select></label><label>Assigned reviewer<input maxlength="100" value="${esc(v.assigned)}"></label>
       <label class="dq-full">Review note<textarea maxlength="500">${esc(v.note)}</textarea></label></div>
       <button data-save>Save review</button><small role="status">${esc(v.by)} ${v.at?new Date(v.at).toLocaleString():""}</small>`;
      const info=box.querySelector("small");
      box.querySelector("[data-edit]").onclick=()=>edit(r.key,null,()=>{info.textContent="Verified in ACT! · Coverage updates on refresh.";});
      box.querySelector("[data-save]").onclick=async()=>{
        try{await api("review",{key:r.key,etag:v.etag,status:box.querySelector("select").value,assigned:box.querySelector("input").value,note:box.querySelector("textarea").value});refresh();}
        catch(e){info.textContent=e.message;}
      };
    };
  }catch(e){result.textContent=e.message;}
 }
 main.querySelectorAll("nav button").forEach(b=>b.onclick=()=>{
   tab=Number(b.dataset.tab);limit=50;
   if(tab===3){el.close();window.EmailComposer.openAdmin("bounces",dashboard);return;}
   refresh();
 });
 main.querySelectorAll(".dq-tools select").forEach(s=>s.onchange=()=>{limit=50;refresh();});
 search.oninput=()=>{clearTimeout(timer);timer=setTimeout(()=>{limit=50;refresh();},300);};
 refresh();
}
document.addEventListener("click",e=>{
 const report=e.target.closest("[data-flag-contact]");
 if(report){e.preventDefault();e.stopPropagation();flag(report.dataset.flagContact,report.dataset.name);return;}
 const b=e.target.closest("[data-dq]");if(!b)return;
 e.preventDefault();e.stopPropagation();
 if(b.dataset.dq==="admin")dashboard();else edit(b.dataset.dq,null,null,"",b.dataset.matchCrd);
},true);
const updates=new Map();
function publish(key,fields){
 const prior=updates.get(key)||{};
 const merged={...prior,...fields};
 if(JSON.stringify(merged)===JSON.stringify(prior))return;
 updates.set(key,merged);
 window.dispatchEvent(new CustomEvent("act-updated",{detail:{key,fields:merged}}));
}
function patchContact(c){
 const u=updates.get(c?.contactKey);
 if(!u)return c;
 if(u.emailAddress&&c.email!==u.emailAddress){c.email=u.emailAddress;c.emailApproved=false;}
 if(u.businessAddress)c.primary=u.businessAddress;
 if("businessPhone" in u)c.phone=u.businessPhone;
 if("jobTitle" in u)c.title=u.jobTitle;
 if("department" in u)c.teamName=c.team=u.department;
 if("salutation" in u)c.greeting=u.salutation;
 return c;
}
async function refresh(){
 try{
   const response=await fetch("/api/contact-address?updates=1",{cache:"no-store"});
   if(!response.ok)return;
   const d=await response.json();
   for(const [key,f] of Object.entries(d.changes||{})){
     if("liveKey" in f)f.liveTeam=d.teams?.[f.liveKey]||null;
     publish(key,f);
   }
 }
 catch{/* Static data remains available when offline. */}
}
async function reviewMatch(key,done){
 const el=panel("Review ACT! match"),main=el.querySelector("main"),foot=el.querySelector("footer");
 const buttons=()=>{
   foot.hidden=false;
   foot.innerHTML='<button type="button" data-later>Review later</button><button type="button" data-flag>Flag for review</button>';
   foot.querySelector("[data-later]").onclick=()=>el.close();
   foot.querySelector("[data-flag]").onclick=()=>{el.close();flag(key,"Advisor "+key);};
 };
 try{
   const d=await api("reviewMatch",{key});
   if(!el.isConnected)return;
   buttons();
   if(!d.admin){main.textContent=d.reason;return;}
   const normalize=v=>String(v||"").toLowerCase().replace(/^(mr|mrs|ms|dr)\.?\s+/,"")
      .replace(/\bcorporation\b/g,"corp").replace(/[^a-z0-9]/g,"");
   const rows=[["name","Name"],["company","Firm"],["office","Office"],["email","Email"],["crd","CRD"]];
   main.innerHTML=`<div class="dq-person"><strong>${esc(d.map.name)}</strong><span>${d.staff?"EIC staff":"Advisor"}</span></div>
     <table class="dq-compare"><thead><tr><th>Field</th><th>Advisor Map</th><th>ACT!</th></tr></thead>
     <tbody>${rows.map(([k,label])=>{
       const l=d.map[k],r=d.contact[k],same=l&&r&&(k==="email"?l.toLowerCase()===r.toLowerCase():normalize(l)===normalize(r));
       return '<tr><th>'+label+'</th><td>'+esc(l||"Not listed")+'</td><td class="'+(same?"same":r?"diff":"")+'">'+
         (same?"&#10003; ":"")+esc(r||"Not listed")+'</td></tr>';
     }).join("")}</tbody></table><p role="status"></p>`;
   const status=main.querySelector("[role=status]");
   const explanation=d.staff?"This links the employee in Advisor Map only. ACT! email, account and contact fields stay unchanged.":
     d.contact.crd?"Confirm this existing CRD for activity history.":"This will add CRD "+key+" to the ACT! contact. Other fields stay unchanged.";
   status.textContent=d.reason || (d.confirmed?"Match already confirmed.":(d.rejected?"Previously rejected. ":"")+explanation);
   if(d.confirmed)return;
   foot.querySelector("[data-flag]").remove();
   foot.insertAdjacentHTML("beforeend",'<button type="button" data-reject>Not a match</button>'+
     (d.reason?"":'<button type="button" class="dq-primary" data-confirm>Confirm match</button>'));
   let pending=false;
   el.oncancel=e=>{if(pending)e.preventDefault();};
   async function decide(decision){
     if(pending||!confirm(decision==="confirm"?"Confirm "+d.map.name+" (CRD "+key+")? "+explanation:
        "Reject this match and flag the advisor for administrator review?"))return;
     pending=true;el.querySelectorAll("button").forEach(b=>b.disabled=true);
     status.textContent="Verifying the match...";
     try{
       const result=await api("decideMatch",{key,decision,confirmed:true,revision:d.revision});
       done(result);el.close();
     }catch(e){
       pending=false;status.textContent=e.message;
       el.querySelector("header button").disabled=false;
       buttons();
     }
   }
   foot.querySelector("[data-reject]").onclick=()=>decide("reject");
   const yes=foot.querySelector("[data-confirm]");
   if(yes)yes.onclick=()=>decide("confirm");
 }catch(e){main.textContent=e.message;buttons();}
}
window.ActQuality={reviewMatch,flag,edit,dashboard,updates,patchContact,refresh,
  associate:(id,team,done)=>edit(id,null,done,team)};
window.addEventListener("load",refresh);
window.addEventListener("focus",refresh);
})();