from pathlib import Path
from playwright.sync_api import sync_playwright
web=Path(__file__).resolve().parents[1]/'webapp'
s=(web/'app.js').read_text(encoding='utf8')
def part(a,b):
 i=s.index(a)
 return s[i:s.index(b,i+len(a))]
assert "Full view" not in part("function paintListManager()", 'document.addEventListener("input"')
with sync_playwright() as p:
 b=p.chromium.launch(channel="chrome")
 page=b.new_page(color_scheme='dark')
 page.set_default_timeout(2500)
 errors=[]
 page.on('pageerror',lambda e:errors.append(str(e)))
 page.set_content('<aside id="dialer"></aside><div class="list-drawer" id="lists"></div>')
 for file in ['style.css','email.css']:page.add_style_tag(path=str(web/file))
 page.add_script_tag(path=str(web/"dial.js"))
 page.add_script_tag(content="""
 const ACT_ASSETS={accounts:{}},teamBook=ids=>({total:ids.length*1000}),money=n=>'$'+n;
 const listsBack=document.querySelector('#lists'),listWorkspace=null,listImport=null,esc=String,
 listUsageBadges=()=>'',runPreview=()=>'',directorySortOptions=()=>'',historyControls=()=>'',quickBar=()=>'',memberPreview=()=>{},
 contactFor=()=>null,ActAddresses={isContactKey:()=>false},matchesOutreach=()=>true,advisorSignals=()=>'',memberQuickActions=()=>'<span>Call Email</span>',quickButton=()=>'<button>+</button>',
 ACTIVITY={call:{me:{state:'ready',rows:new Map([['1',1600000000000],['2',1700000000000]])}},email:{me:{state:'ready',rows:new Map([['3',1700000000000]]),replies:new Map([['4',1700000000000]])}}};
 const listDetail={id:'x',name:'Prospects',items:Array.from({length:80},(_,i)=>({name:'Test Person '+i,crd:String(i),firm:'Advisory firm',city:'Atlanta',state:'GA'})),query:'Test',order:'saved',selected:new Set(['3']),scroll:0};
 """+part('function listDates(id)','function memberPreview(')+part('function shortDate(at)','function relationshipBadge')+part('function captureListScroll()', 'async function readSelectedMembers')+part('function listAction(label', 'async function selectSavedList')+part('function focusListDialog','function mountListWorkspace')+"""
 document.addEventListener('click',e=>{
 const b=e.target.closest('[data-lists]');if(!b)return;
 const act=b.dataset.lists,detail=listDetail;
 """+part('    if (act === "activity-view"','    if (act === "edit-back"')+'});paintListEdit();')
 assert not errors,errors
 assert "$80000" in page.inner_text("[data-member-assets]")
 for width in [1600,1366,1280,1024,390]:
  page.set_viewport_size(dict(width=width,height=900))
  page.evaluate('document.querySelector(".list-scroll").scrollTop=650')
  page.click('.list-view-toggle')
  assert not errors,errors
  assert page.input_value('#listMemberSearch')=='Test'
  assert page.locator('input[data-list-member-select="3"]').is_checked()
  assert page.locator('.list-scroll').evaluate('e=>e.scrollTop>200')
  for key,expected in [('call','2'),('email','3'),('reply','4')]:
   btn=page.locator('[data-key='+key+']')
   btn.click()
   assert page.locator('.member-wide .list-open').first.get_attribute("data-id")==expected,errors
   btn.click()
   assert page.input_value('#listMemberSort')==key+'-asc'
   assert page.locator('.member-wide .list-open').first.get_attribute('data-id')=='0'
  print(width,page.locator('.list-scroll').evaluate('e=>[e.scrollWidth,e.clientWidth]'))
  assert page.locator('.list-scroll').evaluate('e=>e.scrollWidth<=e.clientWidth+1')
  assert page.locator('.member-wide .list-dates').first.is_visible()
  page.evaluate("ACTIVITY.email.me.state='failed';paintListMemberRows()")
  assert page.locator(".member-wide").first.locator(".list-dates span").last.inner_text()=="Unavailable"
  page.evaluate("ACTIVITY.email.me.state='ready';paintListMemberRows()")
  page.click('.list-view-toggle')
  assert not page.locator('.list-dates').count()
 assert not errors,errors
 b.close()