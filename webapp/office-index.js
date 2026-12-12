/* Physical office identity shared by desktop and Field. Display addresses are untouched. */
const OfficeIndex = (() => {
  const abbreviations = new Map(Object.entries({
    AVENUE:"AVE",AV:"AVE",STREET:"ST",ROAD:"RD",BOULEVARD:"BLVD",PARKWAY:"PKWY",
    HIGHWAY:"HWY",LANE:"LN",PLACE:"PL",CIRCLE:"CIR",DRIVE:"DR",COURT:"CT",
    TERRACE:"TER",SQUARE:"SQ",PLAZA:"PLZ",CENTER:"CTR",TRAIL:"TRL",WAY:"WAY",
    NORTH:"N",SOUTH:"S",EAST:"E",WEST:"W",NORTHEAST:"NE",NORTHWEST:"NW",
    SOUTHEAST:"SE",SOUTHWEST:"SW"
  }));
  const clean = s => String(s || "").toUpperCase().replace(/[.']/g,"").replace(/\s+/g," ").trim();
  function key(street,city,state) {
    state=clean(state); city=clean(city);
    if (state==="NY" && city==="NEW YORK CITY") city="NEW YORK";
    if (!city || !state) return "";
    const raw=clean(street).replace(/&AMP;/g,"&");
    // Keep house ranges, directionals, route numbers and explicit campus buildings.
    if (!/^\d+(?:-\d+)?[A-Z]?\s+/.test(raw) || /\bP\s*O BOX\b/.test(raw)) return "";
    const building=raw.match(/\b(?:BUILDING|BLDG)\s*#?\s*([A-Z0-9-]+)\b/);
    let base=raw.replace(/,\s*\d+(?:ST|ND|RD|TH)(?:,\s*\d+(?:ST|ND|RD|TH))*\s*&\s*\d+(?:ST|ND|RD|TH)$/,"").replace(/\s*[,;]\s*/g," ").replace(/\s+/g," ")
      .replace(/\s+(?:SUITE|STE|UNIT|ROOM|RM|FLOOR|FLR|LEVEL|APT|BLDG|BUILDING)\b.*$/,"")
      .replace(/\s+#\s*[A-Z0-9-]+.*$/,"")
      .replace(/\s+\d+(?:ST|ND|RD|TH)?(?:\s+(?:(?:&|TO|THRU|THROUGH|AND|\+|-)\s*)?\d+(?:ST|ND|RD|TH)?)*\s*(?:FL|FLOORS?|FLR|FLS)\b.*$/,"")
      .replace(/\s+FL\s+\d+\b.*$/,"").trim();
    if (!base.includes(" ")) return "";
    if (city==="NEW YORK" && state==="NY"){
      base=base.replace(/^(\d+) (?:AVE(?:NUE)? OF THE AMERICAS|(?:6TH|SIXTH) AVE(?:NUE)?)(?: \d+(?:ST|ND|RD|TH)?)?$/,"$1 6TH AVE");
      // Verified misspelling in the published 1285 Avenue of the Americas roster.
      if (base==="1285 AVENE OF THE AMERICAS") base="1285 6TH AVE";
    }
    const words=base.split(" ").map(w=>abbreviations.get(w)||w);
    if (!words.slice(1).some(w=>/[A-Z]/.test(w))) return "";
    return [state,city,words.join(" "),building?.[1]||""].join("|");
  }
  // Find the most frequently reported pin for the same street, independent of filters.
  // A distant point may be a different office or bad geocode. Keep it separate.
  function resolve(records) {
    const groups=new Map();
    for (const item of records) {
      if (!item.streetKey) continue;
      let group=groups.get(item.streetKey);
      if (!group) groups.set(item.streetKey,group={pins:new Map(),best:null});
      const pos=item.lon+","+item.lat;
      let point=group.pins.get(pos);
      if (!point) group.pins.set(pos,point={lon:item.lon,lat:item.lat,count:0});
      point.count++;
      if (!group.best || point.count>group.best.count) group.best=point;
    }
    for (const item of records) {
      const best=groups.get(item.streetKey)?.best;
      const far=best && Math.hypot(item.lat-best.lat,(item.lon-best.lon)*Math.cos(best.lat*Math.PI/180)) > 2/111;
      item.key=item.streetKey && !far ? item.streetKey : "";
      item.point=item.key ? [best.lon,best.lat] : [item.lon,item.lat];
    }
    return records;
  }
  return {key,resolve};
})();
if (typeof module !== "undefined") module.exports=OfficeIndex;
