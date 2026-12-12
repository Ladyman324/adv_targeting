"use strict";
// Salesperson-entered values are separate from per-recipient {{merge}} fields.
const token = /\[\[([a-z][a-z0-9_]{0,39})\]\]/gi;
function fail(message) {
  throw Object.assign(new Error(message), { statusCode: 400, code: "campaign_field" });
}
function definitions(template) {
  const text = [template.subject, template.bodyText].join("\n");
  if (/\[\[|\]\]/.test(text.replace(token, ""))) fail("Use [[field_name]] for a message field.");
  return [...new Set([...text.matchAll(token)].map(m => m[1].toLowerCase()))].map(key => {
    const f = (template.fields || []).find(x => x.key === key) || {};
    const type = f.type || (key.endsWith("date") ? "date" : "text");
    if (!["text","date","time","choice"].includes(type)) fail("Unknown field type.");
    const choices = String(f.choices || "").slice(0,1000).split("|").map(x=>x.trim()).filter(Boolean);
    if (type === "choice" && !choices.length) fail("Enter the choices for " + key);
    return {key, type, choices:choices.join("|"), label:String(f.label || key.replace(/_/g," ")).slice(0,80),
      help:String(f.help || "").slice(0,150), required:f.required !== false, format:f.format || "long"};
  });
}
const day = date => new Intl.DateTimeFormat("sv-SE",{timeZone:"America/New_York"}).format(date);
function guard(message, batch, when = Date.now()) {
  if (/\[\[|\]\]/.test([message.subject,message.bodyText,message.bodyRichHtml].join("\n")))
    fail("Complete the bracketed message fields before sending.");
  if (batch?.visitDate && day(new Date(when)) > batch.visitDate)
    fail("Delivery would be after the visit date. Prepare a new message or change the schedule.");
}
function resolve(template, input, core) {
  const values = new Map();
  let visitDate = "";
  for (const f of definitions(template)) {
    let value = String(input.fieldValues?.[f.key] ?? "").trim();
    if (!value && !f.required) { values.set(f.key,""); continue; }
    if (!value || value.length > 250 || /[\r\n{}\[\]<>]/.test(value)) fail("Complete " + f.label);
    if (f.type === "choice" && !f.choices.split("|").includes(value)) fail("Choose " + f.label);
    if (f.type === "date") {
      const date = new Date(value + "T12:00:00Z");
      if (!/^\d{4}-\d\d-\d\d$/.test(value) || !isFinite(date) || day(date)!==value) fail("Check "+f.label);
      if (f.key==="visit_date") visitDate=value;
      const options = {long:{dateStyle:"long"}, short:{month:"short",day:"numeric"},
        weekday:{dateStyle:"full"}, numeric:{dateStyle:"short"}};
      value = date.toLocaleDateString("en-US",{...options[f.format],timeZone:"UTC"});
    }
    if (f.type==="time") {
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) fail("Check "+f.label);
      value = new Date("2020-01-01T"+value+"Z").toLocaleTimeString("en-US",{timeStyle:"short",timeZone:"UTC"});
    }
    values.set(f.key,value);
  }
  const fill = (v,html=false) => String(v || "").replace(token, (_,k) => {
    const value = values.get(k.toLowerCase());
    if (value===undefined) fail("Unknown message field " + k);
    return html ? value.replace(/&/g,"&amp;") : value;
  });
  const source = input.shared || template;
  const rich = source.bodyRichHtml ? core.normalizeRichBody(fill(source.bodyRichHtml,true)) : null;
  const result = {...template, subject:fill(source.subject), bodyText:rich ? rich.bodyText : fill(source.bodyText),
    bodyRichHtml:rich?.bodyRichHtml || "", visitDate};
  guard(result,result);
  const lint = core.lintTemplate({...result,maxBodyChars:core.config().maxBodyChars});
  if (lint.errors.length) fail(lint.errors[0].message);
  return result;
}
module.exports = {resolve,definitions,guard};
