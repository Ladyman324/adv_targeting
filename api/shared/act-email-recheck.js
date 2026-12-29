"use strict";
const core=require("./email-core");
const norm=x=>String(x||"").trim().toLowerCase();
const same=(a,b)=>norm(a)===norm(b);
const word=s=>norm(s).replace(/[^a-z0-9]/g,"");
const review=(reason,extra={})=>({reason,nextStep:"Send this to an administrator for identity review.",...extra});
const codes={N:"ACT! still marks this address unreachable.",U:"This contact unsubscribed in ACT!.",NC:"Do not email in ACT!.",BB:"ACT! previously recorded a bounce."};
async function recheck(who,key,issue,deps={}){
  if(!who.id||who.dev||!/^\d{3,12}$/.test(key))return review("No approved advisor link is available.");
  const directory=deps.directory||require("./act-directory"),journal=deps.journal||require("./address-change-store");
  const act=deps.act||require("./act"),suppress=deps.suppress||require("./email-suppress");
  const proof=directory.emailEvidence(key);
  if(!proof || !/^[a-f0-9]{64}$/i.test(proof.manifest))return review("ACT! has no verified link to this CRD.");
  const {id}=proof;
  return journal.lock(id,async()=>{
    const record=await act.qualityRequest(key,"GET","api/contacts/"+encodeURIComponent(id));
    if(!record||!same(record.id,id)||record.isPrivate||record.isUser||record.isActive===false||
      String(record.customFields?.crd||"").trim()!==key)return review("The current ACT! record could not be verified against this CRD.");
    const address=norm(record.emailAddress),code=String((process.env.ACT_MAIL_CODE_FIELD||"customFields.email__y_n")
      .split(".").reduce((v,k)=>v?.[k],record)??"").trim().toUpperCase();
    if(address.endsWith("@eicatlanta.com")||!core.isExternal(address))return review("Internal contacts need administrator review.");
    const table=await journal.table();
    const save=async fields=>{
      await table.upsertEntity({partitionKey:"overlay-"+proof.manifest,rowKey:key,contactId:id,
        checkedAt:new Date().toISOString(),checkedBy:String(who.id),...fields},"Merge");
      directory.invalidate();
    };
    if(Object.hasOwn(codes,code)){
      await save({actMailBlock:code,checkedCode:"",checkedAddress:"",verifiedRecipient:""});
      return {reason:codes[code],nextStep:"Excluded. Review the mail preference in ACT!."};
    }
    if(!core.validEmail(address))return {reason:"ACT! is missing a valid primary email.",nextStep:"Edit the primary email, then recheck.",edit:true};
    if(code!=="2")return review("ACT! email permission could not be confirmed.",{nextStep:"Have an administrator verify the mail code."});
    const first=String(record.firstName||"").trim(),last=String(record.lastName||"").trim();
    const name=norm(proof.name).replace(/^(mr|mrs|ms|miss|dr)\.?\s+/,"").split(/\s+/);
    if(!word(first)||!word(last)||word(first)!==word(name[0])||word(last)!==word(name.at(-1))||
      !word(record.company)||word(record.company)!==word(proof.company))
      return review("The name or firm in ACT! differs from the verified record.");
    const stable=same(proof.email,address);
    if(issue==="act_identity_not_approved" && core.validEmail(proof.email))
      return review("The email alone does not resolve the ACT! identity hold.");
    if(issue==="act_identity_not_approved" && (!proof.email || norm(proof.email).split("@")[0]!==address.split("@")[0]))
      return review("The corrected email needs a separate identity check.");
    if(proof.conflicts(address))return review("Another Map contact may share this address or ACT! link.");
    const filter=["EmailAddress","AltEmailAddress","PersonalEmailAddress"].map(k=>k+" eq '"+address.replace(/'/g,"''")+"'").join(" or ")+" or customFields/crd eq "+key;
    const data=await act.qualityRequest(key,"GET","api/contacts?"+new URLSearchParams({$top:"2",$filter:filter}));
    const hits=Array.isArray(data)?data:data?.value;
    if(hits?.length!==1||!same(hits[0].id,id)||!same(hits[0].emailAddress,address)||data?.["@odata.nextLink"])
      return review("ACT! could not verify one unique contact for this email and CRD.");
    const prior=await journalDecision(table,key);
    if(prior==="rejected")return review("An administrator rejected this ACT! match.");
    const floor=suppress.floorCodeFor({contactId:key,email:address});
    if(floor && !(floor==="N"&&stable))return review("A separate mail restriction still applies.");
    const greeting=String(record.salutation||first).trim();
    if(!greeting||/[<>\r\n]/.test(greeting+first+last))return review("The contact name or greeting needs review.");
    const verifiedRecipient=issue==="act_identity_not_approved"?JSON.stringify({email:address,name:first+" "+last,
      greetingName:greeting,lastName:last,firm:record.company,tier:"confirmed",source:"CRM",actContactId:id}):"";
    await save({emailAddress:JSON.stringify(address),salutation:JSON.stringify(greeting),
      checkedAddress:address,checkedCode:code,verifiedRecipient,actMailBlock:""});
    return {address};
  });
}
async function journalDecision(table,key){
  try{return (await table.getEntity("advisor-match",key)).state;}
  catch(e){if(e.statusCode!==404)throw e;}
}
module.exports={recheck};