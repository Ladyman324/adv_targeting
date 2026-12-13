/* Local CSV reader for list membership. The file stays in the browser; only
 * reviewed advisor snapshots and optional role labels reach the existing API.
 * Email addresses are exact identifiers here: no name or domain guesses. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.ListImport = api;
})(typeof window === "undefined" ? globalThis : window, function () {
  "use strict";

  const EMAIL_HEADER = new Set([
    "email", "emailaddress", "emailaddresses", "primaryemail",
    "primaryemailaddress", "eicemail",
  ]);
  const EMAIL = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
  const MAX_ROWS = 10000;
  const indexCache = new WeakMap();

  function byCrd(index) {
    if (!indexCache.has(index))
      indexCache.set(index, new Map((index.advisors || [])
        .map(row => [String(row[0]), row])));
    return indexCache.get(index);
  }

  function normalizeEmail(value) {
    return String(value || "").trim().toLowerCase();
  }

  function rowsOf(text) {
    const source = String(text || "").replace(/^\uFEFF/, "");
    const first = source.split(/\r?\n/, 1)[0] || "";
    const counts = { ",": 0, "\t": 0, ";": 0 };
    let quoted = false;
    for (let i = 0; i < first.length; i++) {
      if (first[i] === '"') {
        if (quoted && first[i + 1] === '"') i++;
        else quoted = !quoted;
      } else if (!quoted && Object.prototype.hasOwnProperty.call(counts, first[i])) {
        counts[first[i]]++;
      }
    }
    const delimiter = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0];
    const rows = [];
    let row = [], cell = "", inQuotes = false;
    for (let i = 0; i < source.length; i++) {
      const ch = source[i];
      if (ch === '"') {
        if (inQuotes && source[i + 1] === '"') { cell += '"'; i++; }
        else if (!cell.trim() || inQuotes) inQuotes = !inQuotes;
        else cell += ch;
      } else if (ch === delimiter && !inQuotes && counts[delimiter]) {
        row.push(cell); cell = "";
      } else if ((ch === "\n" || ch === "\r") && !inQuotes) {
        if (ch === "\r" && source[i + 1] === "\n") i++;
        row.push(cell);
        if (row.some(value => value.trim())) rows.push(row);
        if (rows.length > MAX_ROWS + 1) throw new Error("Use a file with at most 10,000 rows.");
        row = []; cell = "";
      } else cell += ch;
    }
    if (inQuotes) throw new Error("The CSV has an unclosed quoted value.");
    row.push(cell);
    if (row.some(value => value.trim())) rows.push(row);
    if (rows.length > MAX_ROWS + 1) throw new Error("Use a file with at most 10,000 rows.");
    return rows;
  }

  function parseEmails(text) {
    const rows = rowsOf(text);
    if (!rows.length) throw new Error("The file is empty.");
    const headers = rows[0].map(cell => cell.toLowerCase().replace(/[^a-z]/g, ""));
    const column = headers.findIndex(header => EMAIL_HEADER.has(header));
    const hasHeader = column >= 0;
    if (!hasHeader && rows[0].length !== 1)
      throw new Error("Include a column headed Email or Email Address.");
    const emailColumn = hasHeader ? column : 0;
    return selectedEmails(rows,emailColumn,hasHeader);
  }

  function selectedEmails(rows,emailColumn,hasHeader) {
    const values = hasHeader ? rows.slice(1) : rows;
    const seen = new Set(), emails = [];
    let duplicateRows = 0, invalidRows = 0;
    for (const row of values) {
      const email = normalizeEmail(row[emailColumn]);
      if (!EMAIL.test(email)) { invalidRows++; continue; }
      if (seen.has(email)) { duplicateRows++; continue; }
      seen.add(email); emails.push(email);
    }
    if (!emails.length) throw new Error("No valid email addresses were found.");
    return { emails, rows: values.length, duplicateRows, invalidRows };
  }

  function resolve(emails, advisors, index, territoryFor, canEmail) {
    const byEmail = new Map();
    for (const [crd, contact] of Object.entries(advisors || {})) {
      const email = normalizeEmail(contact && contact.e);
      if (!email) continue;
      if (!byEmail.has(email)) byEmail.set(email, []);
      byEmail.get(email).push({ crd: String(crd), contact });
    }
    const rowsByCrd = byCrd(index);
    const matched = [], unmatched = [], ambiguous = [], ineligible = [], noTerritory = [];
    for (const email of emails) {
      const found = byEmail.get(email) || [];
      if (!found.length) { unmatched.push(email); continue; }
      if (found.length !== 1) { ambiguous.push(email); continue; }
      const { crd, contact } = found[0];
      const row = rowsByCrd.get(crd);
      if (!row || !canEmail(contact)) { ineligible.push(email); continue; }
      const state = String(row[3] || "").toUpperCase();
      const territory = territoryFor(state);
      if (!territory) { noTerritory.push(email); continue; }
      matched.push({
        crd, email, name: String(contact.pn || row[1] || contact.n || ""),
        firm: String(contact.cn || ""), firmCrd: String(contact.fc || ""),
        state, city: String((index.cities || [])[row[4]] || ""),
        territory, phone: String(contact.w || ""),
        phoneKind: String(contact.wk || ""), contactTier: String(contact.t || ""),
        contactSource: String(contact.src || ""), source: "CSV",
      });
    }
    return { matched, unmatched, ambiguous, ineligible, noTerritory };
  }

  function unionRanked(matched, advisors, index, rankingIds, territoryFor, canEmail,
                       allFirms = false) {
    const firms = new Set(matched.map(row => row.firmCrd).filter(Boolean));
    const selected = new Map(matched.map(row => [row.crd, row]));
    const selectedEmails = new Set(matched.map(row => row.email));
    const rowsByCrd = byCrd(index);
    let added = 0, unavailable = 0;
    for (const crd of rankingIds) {
      const key = String(crd), contact = advisors && advisors[key];
      if (selected.has(key) || !contact
          || (!allFirms && !firms.has(String(contact.fc || "")))) continue;
      const row = rowsByCrd.get(key);
      const state = String(row && row[3] || "").toUpperCase();
      const territory = territoryFor(state);
      const email = normalizeEmail(contact.e);
      if (!row || !territory || !email || selectedEmails.has(email)
          || !canEmail(contact)) {
        unavailable++; continue;
      }
      selected.set(key, {
        crd:key, email,
        name:String(contact.pn || row[1] || contact.n || ""),
        firm:String(contact.cn || ""), firmCrd:String(contact.fc || ""),
        state, city:String((index.cities || [])[row[4]] || ""),
        territory, phone:String(contact.w || ""),
        phoneKind:String(contact.wk || ""), contactTier:String(contact.t || ""),
        contactSource:String(contact.src || ""), source:"Ranked",
      });
      selectedEmails.add(email);
      added++;
    }
    return { people:[...selected.values()], added, unavailable };
  }

  // Read only worksheet values. Never follow external relationships or run formulas.
  async function workbook(file) {
    if (!/\.xlsx$/i.test(file.name)) {
      const rows=rowsOf(await file.text());
      return {names:[file.name], read:async()=>rows};
    }
    const data=new Uint8Array(await file.arrayBuffer()), view=new DataView(data.buffer);
    const u16=i=>view.getUint16(i,true), u32=i=>view.getUint32(i,true);
    const decoder=new TextDecoder(), entries=new Map();
    let end=data.length-22;
    while(end>=0 && end>=data.length-65557 && u32(end)!==0x06054b50) end--;
    if(end<0 || end<data.length-65557) throw Error("Choose an unencrypted Excel workbook (.xlsx).");
    let pos=u32(end+16);
    for(let i=0;i<u16(end+10);i++){
      if(u32(pos)!==0x02014b50) throw Error("Invalid workbook directory.");
      const length=u16(pos+28), name=decoder.decode(data.subarray(pos+46,pos+46+length));
      entries.set(name,{offset:u32(pos+42),method:u16(pos+10),size:u32(pos+20),raw:u32(pos+24)});
      pos+=46+length+u16(pos+30)+u16(pos+32);
    }
    async function xml(name) {
      const entry=entries.get(name);
      if(!entry) throw Error("Missing worksheet data. Save the workbook again as .xlsx.");
      const {offset,method,size,raw}=entry, limit=12*1024*1024;
      if(raw>limit || ![0,8].includes(method)) throw Error("Export this sheet as CSV or choose a smaller workbook.");
      const start=offset+30+u16(offset+26)+u16(offset+28);
      let stream=new Blob([data.subarray(start,start+size)]).stream();
      if(method===8) stream=stream.pipeThrough(new DecompressionStream("deflate-raw"));
      const reader=stream.getReader(), bytes=new Uint8Array(raw);
      let cursor=0;
      while(true){
        const {done,value}=await reader.read();
        if(done) break;
        if(cursor+value.length>raw){await reader.cancel();throw Error("Invalid worksheet length.");}
        bytes.set(value,cursor); cursor+=value.length;
      }
      const source=decoder.decode(bytes);
      if(cursor!==raw || /<!DOCTYPE|<!ENTITY/i.test(source)) throw Error("Invalid workbook contents.");
      const doc=new DOMParser().parseFromString(source,"application/xml");
      if(doc.querySelector("parsererror")) throw Error("Invalid worksheet XML.");
      return doc;
    }
    const all=(node,tag)=>Array.from(node.getElementsByTagNameNS("*",tag));
    const rich=node=>all(node,"t").map(t=>t.textContent).join("");
    const relations=new Map();
    for(const rel of all(await xml("xl/_rels/workbook.xml.rels"),"Relationship")){
      if(rel.getAttribute("TargetMode")==="External" || !rel.getAttribute("Type")?.endsWith("/worksheet")) continue;
      const target=rel.getAttribute("Target");
      relations.set(rel.getAttribute("Id"),target.startsWith("/")?target.slice(1):"xl/"+target.replace(/^\.\//,""));
    }
    const sheets=all(await xml("xl/workbook.xml"),"sheet").map(node=>({
      name:node.getAttribute("name"), path:relations.get([...node.attributes].find(a=>a.localName==="id")?.value)
    })).filter(s=>s.path);
    if(!sheets.length) throw Error("This workbook has no readable worksheets.");
    const strings=entries.has("xl/sharedStrings.xml")?all(await xml("xl/sharedStrings.xml"),"si").map(rich):[];
    return {names:sheets.map(s=>s.name),async read(index){
      const rows=[];
      for(const row of all(await xml(sheets[index].path),"row")){
        const values=[];
        for(const c of all(row,"c")){
          const ref=c.getAttribute("r")?.match(/^[A-Z]+/)?.[0];
          const col=ref?[...ref].reduce((n,ch)=>26*n+ch.charCodeAt(0)-64,0)-1:values.length;
          const type=c.getAttribute("t"), raw=all(c,"v")[0]?.textContent || "";
          const value=type==="inlineStr"?rich(c):type==="s"?strings[Number(raw)]||"":raw;
          if(!value) continue;
          if(col>=256) throw Error("Use a worksheet with at most 256 columns.");
          values[col]=value;
        }
        if(values.length) rows.push(Array.from(values,v=>v||""));
        if(rows.length>MAX_ROWS+1) throw Error("Use a worksheet with at most 10,000 rows.");
      }
      return rows;
    }};
  }

  function suggestColumn(rows){
    const sample=rows.slice(0,101);
    const width=rows.reduce((max,row)=>Math.max(max,row.length),0);
    if(width>256) throw Error("Use a sheet with at most 256 columns.");
    const scores=Array.from({length:width},(_,i)=>{
      const name=(rows[0][i]||"").toLowerCase().replace(/[^a-z]/g,"");
      return sample.filter(r=>EMAIL.test(normalizeEmail(r[i]))).length*3+
        (EMAIL_HEADER.has(name)?2:name.includes("email")?1:0);
    });
    const column=Math.max(0,scores.indexOf(Math.max(...scores)));
    return {width,column,header:!!rows.length && !rows[0].some(v=>EMAIL.test(normalizeEmail(v)))};
  }

  return { normalizeEmail, parseEmails, resolve, unionRanked, workbook, rowsOf, suggestColumn, selectedEmails };
});
