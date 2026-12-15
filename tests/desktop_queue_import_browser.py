"""Offline browser regression for the desktop calling dock and import review."""
from pathlib import Path
from io import BytesIO
from zipfile import ZipFile, ZIP_DEFLATED
from playwright.sync_api import sync_playwright

WEB = Path(__file__).resolve().parents[1] / "webapp"


def spreadsheet():
    data = BytesIO()
    with ZipFile(data, "w", ZIP_DEFLATED) as archive:
        archive.writestr("xl/workbook.xml", '<workbook xmlns:r="urn:rels"><sheets><sheet name="East" r:id="a"/><sheet name="West" r:id="b"/></sheets></workbook>')
        archive.writestr("xl/_rels/workbook.xml.rels", '<Relationships><Relationship Id="a" Type="r/worksheet" Target="worksheets/one.xml"/><Relationship Id="b" Type="r/worksheet" Target="/xl/worksheets/two.xml"/></Relationships>')
        archive.writestr("xl/sharedStrings.xml", "<sst><si><t>Business Email</t></si><si><t>a@example.test</t></si></sst>")
        archive.writestr("xl/worksheets/one.xml", '<worksheet><sheetData><row><c r="A1" t="inlineStr"><is><t>Name</t></is></c><c r="C1" t="s"><v>0</v></c></row><row><c r="C2" t="s"><v>1</v></c></row></sheetData></worksheet>')
        archive.writestr("xl/worksheets/two.xml", '<worksheet><sheetData><row><c r="A1" t="inlineStr"><is><t>b@example.test</t></is></c></row></sheetData></worksheet>')
    return data.getvalue()


def main():
    app = (WEB/"app.js").read_text(encoding="utf8")

    def section(start, end):
        i = app.index(start)
        return app[i:app.index(end, i+1)]

    with sync_playwright() as p:
        browser = p.chromium.launch(channel="chrome")
        page = browser.new_page(color_scheme="dark")
        page.set_default_timeout(3500)
        page.route("**/*", lambda r: r.fulfill(content_type="text/html", body="""
          <aside id="dialer"><div id="dialerBar"></div><div id="dialerMenu" hidden></div>
          <div id="dialerQueue" hidden></div><div id="dialerSession"></div></aside>
          <div id="fixture" class="list-drawer"></div>"""))
        page.goto("https://app.invalid/")
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        for css in ["style.css","email.css"]:
            page.add_style_tag(path=str(WEB/css))
        page.add_script_tag(path=str(WEB/"list_import.js"))
        page.add_script_tag(path=str(WEB/"dial.js"))
        page.add_script_tag(content="""
          const esc=String,ROLE_META={},standingKindOf=()=>"";let dialHistory={crd:"3",text:""};
          const dialKindLabel=()=>"office",personActionButton=()=>"",advisorSignals=()=>"",mailtoLink=()=>"";
          let dialPurpose="",showNotice=console.log,armAutoDial=()=>{},loadDialHistory=()=>{};
          let dialError="",lastSaved,emailScope;
          const emailSavedList=async saved=>{emailScope=saved};
          const items=["1","2","3"].map(crd=>({crd,name:"Advisor "+crd,firm:"Example",phone:"5550100"}));
          const Dial={capacity:window.Dial.capacity,listParts:window.Dial.listParts,emailTierKey:()=>"test",state:{listName:"Sample list",listId:"x",cursor:2,cycle:1,lists:[{id:"x",name:"Sample list",count:3}],items,auto:{}},
            temporaryLists:()=>[],isTemporaryQueue:()=>false,current:()=>Dial.state.running?items[2]:null,progress:()=>({done:2,left:1}),queueInProgress:()=>true,
            lastOutcome:id=>({1:{disposition:"voicemail"},2:{disposition:"connected"}}[id]),
            start:()=>Dial.state.running=true,canBack:()=>false,isDnc:()=>false,routeStatus:()=>({ok:true}),
            outcomeLabel:s=>s,telHref:()=>"#",OUTCOMES:[],tierCanEmail:()=>true,confirmGrave:()=>true,
            currentListRun:()=>({}),log:async entry=>{lastSaved=entry;return {}},actNotice:()=>"",REQUEUE:new Set(),
            advance:async()=>Dial.state.running=false,MAX_QUEUE:1000,updateSavedList:async (d,p)=>({...d,...p})};
          const listsBack=document.querySelector("#fixture"),CONTACTS_READY=true,ME={},SUPPORT={territories:"ready"},
            CONTACTS={advisors:{"1":{e:"a@example.test"},"2":{e:"b@example.test"}}},
            ADV_INDEX={advisors:[["1","A",0,"GA"],["2","B",0,"GA"]]},STATE_TO_TERRITORY={GA:"South"},
            audienceTerritoryPolicy=({rows})=>({rows,kind:"national",text:"National"}),territoryFor=()=>({c:"GA"}),
            dialReady=true,loadContacts=()=>true,loadAdvisorIndex=()=>true,ensureAudienceIdentity=()=>true,DATA_VERSION="v";
          let listImport={name:"Test",target:{name:"Test",items:[{crd:"1"}]},created:new Set()},appended;
          const updateListDetail=d=>appended=d;
        """ + section("const dialReminders=", "function dialSnapshot") + section("function renderDialer()", "// \"Has anyone")
          + section("async function recordDialOutcome","/* ---- bulk add")
          + section("function mergeListContacts(", "function visibleAdvisorIds")
          + section("function listImportPlan()", "async function saveListImport")
          + """document.addEventListener("click",async e=>{""" + section('  const d = e.target.closest("[data-dial]");','  else if (act === "dialled"')
          + "});renderDialer();paintListImporter();")
        assert not errors, errors
        page.click(".dial-count")
        assert page.locator(".dial-queue li").count()==3
        assert not page.locator(".dial-queue button").count()
        for key, expected in [("remaining",["3"]),("worked",["1","2"]),("missed",["1"]),("all",["1","2","3"])]:
            page.click('[data-dial=email-options]')
            page.click('[data-group='+key+']')
            assert page.evaluate("emailScope.items.map(x=>x.crd)")==expected
        page.click('[data-dial=start]')
        assert not page.locator('[data-dial=email-options]').count()
        page.click('.dial-products button:text("ETF")')
        page.select_option("#dialReminder", "0")
        page.fill("#dialNote","Asked for materials")
        page.click("[data-outcome=connected]")
        assert page.evaluate("lastSaved.note")=="Asked for materials"
        assert page.evaluate("new Date(lastSaved.remindAt).toDateString() === new Date().toDateString()")
        assert page.evaluate("lastSaved.products")==["ETF"]
        page.set_input_files("#listImportFile",dict(name="Sample.xlsx",mimeType="application/octet-stream",buffer=spreadsheet()))
        assert page.input_value("#importColumn")=="2"
        page.click("#importMatch")
        page.click("#importAnother")
        assert not page.is_checked("#importHeader")
        page.click("#importMatch")
        page.set_input_files("#listImportFile",dict(name="Other.csv",mimeType="text/csv",buffer=b"Email,Work\nwrong@example.test,B@example.test\n"))
        page.select_option("#importColumn","1")
        page.click("#importMatch")
        page.wait_for_selector(".list-import-summary")
        page.click(".import-paste summary")
        page.fill(".import-paste textarea","a@example.test\nunknown@example.test")
        page.click("#importPaste")
        page.click("#importMatch")
        page.wait_for_selector(".list-import-summary")
        assert page.evaluate("listImport.parsed.duplicateRows")==2
        assert page.evaluate("listImport.resolved.unmatched")==["unknown@example.test"]
        assert "1 already on this list" in page.inner_text("#fixture")
        await_append = "async()=>appendImported(listImport,listImportPlan().people.map(listImportSnapshot))"
        page.evaluate(await_append)
        assert page.evaluate("appended.items.map(x=>x.crd)")==["1","2"]
        assert not errors, errors
        print("PASS desktop queue, outcomes, email groups, spreadsheet mapping, paste and deduplication")
        browser.close()


if __name__=="__main__":
    main()
