"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const office=require("../../webapp/office-index");
const {createService}=require("../shared/act-contact-context");

test("suite and floor variants share a street key without merging distinct buildings",()=>{
  const ny=street=>office.key(street,"New York","NY");
  const key=ny("1285 Avenue of the Americas");
  for (const street of ["1285 Sixth Ave","1285 6th Avenue, Suite 1200","1285 Avenue of the Americas, 15th, 16th, 17th & 18th Floors"])
    assert.equal(ny(street),key);
  assert.equal(ny("123 North Main Street Suite 12"),ny("123 N. Main St #444"));
  for (const street of ["123 South Main St","123 Main St","123 N Broadway","123 N Main St Bldg A","123-125 N Main St"])
    assert.notEqual(ny(street),ny("123 N Main St"));
  assert.notEqual(ny("123 Main Street Building 1"),ny("123 Main Street Building 2"));
  assert.equal(ny("PO Box 1285"),"");
  assert.equal(ny(""),"");
  const pins=office.resolve([40.76,40.761,40.761,40.86].map(lat=>({lat,lon:-73.98,streetKey:key})));
  assert.equal(pins[0].key,key);
  assert.equal(pins[0].point[1],40.761);
  assert.equal(pins[3].key,"");
});

test("private lookup restricts ACT! candidates to house and locality and omits other fields",()=>{
  const contacts=["1285 Main St","12850 Main St","1285 Broadway","1285 Broadway"].map((line1,i)=>({
    contactKey:"act-"+String(i).repeat(26),name:"Sample",primary:{line1,state:i===2?"NJ":"NY",city:i===3?"Albany":"New York"}}));
  const service=createService({lookup:{crm_directory:{contacts}}});
  assert.deepEqual(service.officeCandidates("1285","New York City","ny"),[{contactKey:contacts[0].contactKey,primary:contacts[0].primary}]);
  assert.throws(()=>service.officeCandidates("","",""));
});
