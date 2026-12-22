/* Firm-wide Map restrictions. Adding a restriction is not an activity or a CRM edit. */
"use strict";
const store = require("../shared/store");
const mail = require("../shared/email-suppress");
const registry = require("../shared/recipient-registry");
const core = require("../shared/email-core");

function invalid(message) {
  throw Object.assign(new Error(message),{statusCode:400});
}
async function restrict(who, body, deps={store,mail,registry}) {
  const key=String(body?.crd||"").trim(), mode=body?.mode;
  if(!/^(?:\d{3,12}|act-[a-f0-9]{26})$/.test(key) || !["email","call","both"].includes(mode) ||
     body.confirmed!==true)invalid("Confirm a valid advisor and contact restriction.");
  let address=String(body.email||"").trim().toLowerCase();
  if(mode!=="call"){
    // Never suppress an arbitrary client-supplied address. A contact with no
    // address can still be restricted by ID before an email is added.
    if(address){
      if(!core.validEmail(address)||!core.isExternal(address))invalid("Choose an external advisor address.");
      try{
        const record=await deps.registry.resolve(key,{force:true});
        if(record.email.toLowerCase()!==address)invalid("Email has changed. Refresh the advisor and confirm again.");
      }catch(error){
        // A review-only advisor still gets an ID block. Never trust an
        // unverified address to block a different contact with the same email.
        if(error.code!=="recipient_not_approved")throw error;
        address="";
      }
    }
    await deps.mail.restrictContact(who,key,address);
  }
  let dnc;
  if(mode!=="email"){
    try {
      dnc=await deps.store.ensureActivityDnc(who,{key,note:"Do not call · Advisor Map",
        attendees:[{kind:"contact",id:key,name:String(body.name||"").slice(0,150)}]});
    } catch(err){
      if(mode==="both")return {emailBlocked:true,callFailed:true};
      throw err;
    }
  }
  return {emailBlocked:mode!=="call",idOnly:mode!=="call"&&!address,dnc};
}
module.exports=async function(context,req){
  try{
    const who=store.identity(req);
    if(req.method==="POST"){
      if(!/^application\/json\b/i.test(req.headers["content-type"]||""))invalid("Expected JSON.");
      return store.ok(context,await restrict(who,req.body));
    }
    const [entries,emailIds]=await Promise.all([store.listDnc(),mail.restrictedContacts()]);
    return store.ok(context,{entries,count:entries.length,emailIds});
  }catch(err){return store.fail(context,err);}
};
module.exports.restrict=restrict;
