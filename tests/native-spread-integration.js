const checks=[],details={},sleep=ms=>new Promise(r=>setTimeout(r,ms));
const assert=(ok,msg)=>{if(!ok)throw Error(msg);checks.push(msg)};
async function until(fn,ms=18000){const end=Date.now()+ms;while(Date.now()<end){try{if(fn())return true}catch(_){}await sleep(100)}return false}
function startup(){if(!Services.prefs.getBoolPref("marginfit.integrationProfile",false))return;Zotero.uiReadyPromise.then(run).catch(e=>done(false,e))}
async function done(passed,error){await IOUtils.writeJSON(Services.prefs.getStringPref("marginfit.integrationResult"),{passed,checks,details,error:error&&String(error),stack:error?.stack,measurements:{}});Services.startup.quit(Ci.nsIAppStartup.eAttemptQuit)}
async function run(){try{
 await Zotero.Libraries.get(Zotero.Libraries.userLibraryID).waitForDataLoad("item");
 const {AddonManager}=ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
 const f=Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);f.initWithPath(Services.prefs.getStringPref("marginfit.integrationXPI"));await (await AddonManager.getInstallForFile(f)).install();
 const fixture=PathUtils.join(Services.prefs.getStringPref("marginfit.integrationFixtures"),"asymmetric-book.pdf");
 const item=await Zotero.Attachments.importFromFile({file:fixture});
 const reader=await Zotero.Reader.open(item.id,{position:{pageIndex:0}});
 assert(await until(()=>Zotero.MarginFit?.controllers.get(reader._internalReader?._primaryView)),"Plugin controller attached to native Zotero reader");
 const plugin=Zotero.MarginFit,c=plugin.controllers.get(reader._internalReader._primaryView),v=c.viewer;
 const doc=reader._iframeWindow.document;
 const spreadButton=()=>doc.querySelector('.marginfit-toolbar [data-marginfit="spread"]');
 assert(await until(()=>!!spreadButton()),"New native spread button visible next to fit controls");
 let b=spreadButton();
 const bar=doc.querySelector('.marginfit-toolbar');
 assert(bar.querySelectorAll('button').length===4,"Toolbar contains Width, Height, Detect and Spread controls");
 assert(b.previousElementSibling?.dataset.marginfit==="detect" && bar.lastElementChild===b,
   "Paper spread icon is immediately to the right of Detect Margins");
 assert(b.querySelector("svg")?.getAttribute("aria-hidden")==="true",
   "Paper icon is decorative while button retains an accessible label");
 let initial=v.spreadMode;
 details.states=[];
 function save(mark){
   b=spreadButton();
   const sheet=part=>{const node=b.querySelector('[data-sheet="'+part+'"]');
     return {shown:node?.getAttribute("display")!=="none",fill:node?.getAttribute("fill")};};
   const state={mark,spread:v.spreadMode,icon:{single:sheet("single"),left:sheet("left"),right:sheet("right")},
     title:b.title,pressed:b.getAttribute('aria-pressed'),
     spreadGroups:[...v.viewer.querySelectorAll('.spread')].slice(0,3).map(node=>[...node.querySelectorAll('.page')].map(n=>Number(n.dataset.pageNumber)))};
   details.states.push(state);return state;}
 async function switchSpread(mode,mark){
   spreadButton().click();
   assert(await until(()=>v.spreadMode===mode && spreadButton()?.dataset.spreadMode===String(mode),4000),
     "The current toolbar follows native layout "+mode);
   save(mark);
 }
 v.spreadMode=0;await sleep(180);plugin.updateButtons();save('single');
 assert(b.textContent==="" && b.dataset.spreadMode==="0" &&
   details.states.at(-1).icon.single.shown &&
   details.states.at(-1).icon.single.fill==="none" &&
   !details.states.at(-1).icon.left.shown && !details.states.at(-1).icon.right.shown,
   "Single-page mode shows one hollow sheet, no digits");
 await switchSpread(1,'odd');
 assert(v.spreadMode===1 && b.dataset.spreadMode==="1" &&
   details.states.at(-1).icon.left.fill==="currentColor" &&
   details.states.at(-1).icon.right.fill==="none" &&
   details.states.at(-1).icon.left.shown && details.states.at(-1).icon.right.shown &&
   !details.states.at(-1).icon.single.shown,
   "Odd Spreads icon uses filled left sheet and hollow right sheet");
 assert(details.states.at(-1).spreadGroups[0].join(',')==='1,2',"Odd spreads physically render 1-2 together");
 await switchSpread(2,'even');
 assert(v.spreadMode===2 && b.dataset.spreadMode==="2" &&
   details.states.at(-1).icon.left.fill==="none" &&
   details.states.at(-1).icon.right.fill==="currentColor" &&
   details.states.at(-1).icon.left.shown && details.states.at(-1).icon.right.shown,
   "Even Spreads icon uses hollow left sheet and filled right sheet");
 assert(details.states.at(-1).spreadGroups[0].join(',')==='1' &&
 details.states.at(-1).spreadGroups[1].join(',')==='2,3',"Even spreads physically render cover alone then 2-3");
 await switchSpread(0,'single-again');
 assert(v.spreadMode===0 && b.dataset.spreadMode==='0' &&
   details.states.at(-1).icon.single.shown && details.states.at(-1).icon.single.fill==="none",
   "Third click restores single hollow sheet");
 v.spreadMode=2;
 assert(await until(()=>spreadButton()?.dataset.spreadMode==='2' &&
   spreadButton()?.querySelector('[data-sheet="right"]')?.getAttribute("fill")==="currentColor"),
   "Native menu changes update the matching paper silhouette through PDF.js event bus");
 // Height mode and Detect enabled: native spread group navigation should never
 // reduce the viewer to single-page PAGE layout.
 c.viewer.currentPageNumber=2;await sleep(200);
 await c.request('height');await sleep(250);
 assert(c.mode==='height' && v.scrollMode===0 && v.spreadMode===2,"Height Fit retains full continuous PDF and Even Spreads");
 const initialY=c.container.scrollTop;
 await c.snapToContent(4,2);await sleep(300);
 details.navigation={start:2,end:c.lastPage,scrollTop:c.container.scrollTop,
  mode:v.spreadMode,scrollMode:v.scrollMode,documentPages:v.viewer.querySelectorAll('.page').length};
 assert(c.lastPage===4 && v.spreadMode===2,"Height Fit navigates one complete Even Spread 2-3 to 4-5");
 assert(v.viewer.querySelectorAll('.page').length>10,"Native PDF.js pages remain mounted and continuously scrollable");
 v.currentPageNumber=5;await sleep(160);
 assert(c.page()===4,"Second page of Even Spread still identifies the entire 4-5 group");
 // User changes Zotero's native spread setting while Height Fit is active.
 v.spreadMode=1;await sleep(200);
 assert(spreadButton()?.dataset.spreadMode==='1',"Button reflects external Odd Spreads selection");
 // The prior assertion deliberately selected page 5 in an even spread.
 // PDF.js can retain that physical page or its first sheet when switching
 // layout. Explicitly establish the named 3–4 starting spread before the
 // test requests a turn from 3 to 5; a hard-coded previous page is not state.
 v.currentPageNumber=3;
 await until(()=>c.page()===3);
 await c.request('height');
 if(!await until(()=>c.page()===3 && c.lastPage===3,2500))throw Error('Could not establish odd spread 3–4 before navigation');
 await c.snapToContent(5,c.lastPage);await sleep(200);
 assert(c.lastPage===5 && v.spreadMode===1,"Height Fit navigates native Odd Spread 3-4 to 5-6");
 // A layout change must fit the page already on screen, without another Fit click or page turn.
 v.spreadMode=0;await sleep(180);
 v.currentPageNumber=3;await sleep(180);
 for(const page of [2,3,4])await c.session.visible(page,v.getPageView(page-1).viewport.rotation);
 await c.request('height');
 const contentEdges=start=>{
   const box=c.spreadContent(start,c.session.cache.get(start));
   const root=c.container.getBoundingClientRect();
   return [box.left-root.left,box.top-root.top,
     root.left+c.container.clientWidth-box.right,root.top+c.container.clientHeight-box.bottom];
 };
 const nextFrame=measure=>new Promise(resolve=>c.win.requestAnimationFrame(()=>resolve(measure())));
 const viewportPosition=()=>[v.currentScale,c.container.scrollLeft,c.container.scrollTop];
 const assertSettled=async(firstPosition,label)=>{
   await sleep(650);
   assert(viewportPosition().every((value,i)=>value===firstPosition[i]),label);
 };
 details.switchFits=[];
 for(const mode of [1,2,0]){
   const page=v.currentPageNumber;
   const start=mode===1?page-(page%2===0?1:0):mode===2&&page>1?page-(page%2):page;
   const scaleBefore=v.currentScale;
   if(mode===2)reader.spreadMode=mode;
   else spreadButton().click();
   const box=()=>[c.container.clientWidth,c.container.clientHeight];
   const firstFrame=await nextFrame(()=>({mode:v.spreadMode,edges:contentEdges(start),position:viewportPosition(),viewport:box()}));
   details.switchFits.push({mode,page,start,scaleBefore,scaleAfter:v.currentScale,firstFrame});
   assert(firstFrame.mode===mode && firstFrame.edges.every(edge=>edge>=-5),
     "First layout frame keeps all Height Fit content visible in layout "+mode);
   // appliedEpoch also tracks inputs, not just fitting. A native Firefox
   // scroll/resize can advance epoch after a fully fitted first frame; idle
   // refinement deliberately waits 500ms. A 480ms equality timeout therefore
   // does not measure the displayed page. Measure the actual layout on *every*
   // frame for longer than that old deadline, not only at the beginning/end.
   const frameClock=c.win.performance;
   const since=frameClock.now(), proof={frames:0,elapsedMs:0,privateEpochCaughtUp:false,resizeEvents:[],fail:null};
   let previousBox=firstFrame.viewport,expectedPosition=firstFrame.position,awaitingResize=false;
   do {
     const frame=await nextFrame(()=>({mode:v.spreadMode,page:c.lastPage,
       edges:contentEdges(start),position:viewportPosition(),viewport:box(),epoch:c.epoch,applied:c.appliedEpoch}));
     proof.frames++; proof.elapsedMs=frameClock.now()-since;
     if(frame.epoch===frame.applied)proof.privateEpochCaughtUp=true;
     const resized=frame.viewport.some((v,i)=>v!==previousBox[i]);
     const allVisible=frame.edges.every(edge=>edge>=-5);
     if(resized){
       proof.resizeEvents.push({from:previousBox,to:frame.viewport,atMs:proof.elapsedMs});
       previousBox=frame.viewport;expectedPosition=null;
       // rAF runs before ResizeObserver, then painting. Allow the observer
       // this one rendering cycle, not a 500ms idle delay or a clipped next frame.
       awaitingResize=!allVisible;
     } else if(!allVisible){ proof.fail=frame;break; }
     if(frame.mode!==mode || frame.page!==start ||
       (expectedPosition && !frame.position.every((v,i)=>v===expectedPosition[i]))){
       proof.fail=frame;break;
     }
     if(allVisible){
       awaitingResize=false;
       if(!expectedPosition)expectedPosition=frame.position;
     }
   }while(proof.elapsedMs<650 || proof.frames<2 || awaitingResize);
   details.switchFits.at(-1).observed=proof;
   assert(!proof.fail && proof.frames>=2,"Every layout frame keeps the same fitted page or spread visible in layout "+mode);
   assert(!proof.fail && proof.elapsedMs>=650,"Height Fit retains its first-frame position in layout "+mode);
 }
 // Reproduce Zotero 11's late 34px toolbar reflow deterministically in the
 // native PDF reader, even on hosts where loading is faster. Check the same
 // visible page, reduced scale, restored ink and no repeated writes.
 const el=c.container, prior=el.getAttribute('style');
 const fromBox=el.getBoundingClientRect(),origH=el.clientHeight,scaleBefore=v.currentScale;
 const pageBefore=c.lastPage;
 // The plugin's observer was registered when the reader opened. Measure the
 // first paint opportunity *after* Gecko delivers the actual resized geometry,
 // not a 100ms polling timer (e.g., 0 and 100, then no sample if a CPU stall
 // crosses 200). Keep an outer timeout to catch a missing resize notification.
 let observer;
 const delivered=new Promise(resolve=>{
   observer=new c.win.ResizeObserver(()=>{
     if(el.clientHeight>origH-25)return;
     observer.disconnect();
     const at=c.win.performance.now();
     c.win.requestAnimationFrame(()=>resolve({page:c.page(),scale:v.currentScale,
       height:el.clientHeight,edges:contentEdges(pageBefore),fit:c.heightViewportFit,
       held:c.userHeldPage,scrollTop:el.scrollTop,at,delay:c.win.performance.now()-at}));
   });
   observer.observe(el);
 });
 el.style.setProperty('max-height',Math.max(1,fromBox.height-34)+'px','important');
 try{
   const observed=await Promise.race([delivered,sleep(3000).then(()=>null)]);
   assert(observed && observed.page===pageBefore && observed.scale<scaleBefore &&
     observed.edges.every(e=>e>=-5),
     'An actual 34px height shrink restores all ink by the first paint after resize delivery: '+
     JSON.stringify(observed));
   const corrected=viewportPosition();await assertSettled(corrected,"One resize refit remains settled at fixed viewport size");
 }finally{observer.disconnect();if(prior===null)el.removeAttribute('style');else el.setAttribute('style',prior);}
 await sleep(150);
 // Hold the second sheet's bounds as if its foreground detection were still running.
 const page=v.currentPageNumber, start=page%2===0?page-1:page;
 const visible=c.session.visible;
 let awaitingBounds=false, releaseBounds;
 const boundsReady=new Promise(resolve=>{releaseBounds=resolve;});
 c.session.visible=function(target,...args){
   if(target!==start+1)return visible.call(this,target,...args);
   awaitingBounds=true;
   return boundsReady.then(()=>visible.call(this,target,...args));
 };
 const originalPosition=viewportPosition();
 const pending=c.view.setSpreadMode(1);
 try {
   assert(await until(()=>awaitingBounds,480),"Spread change prepares the second sheet's bounds");
   assert(await nextFrame(()=>v.spreadMode===0 && viewportPosition()
     .every((value,i)=>value===originalPosition[i])),"Original layout and position stay visible while bounds are pending");
 } finally {
   c.session.visible=visible;
   releaseBounds();
 }
 assert(await nextFrame(()=>v.spreadMode===1 && contentEdges(start).every(edge=>edge>=-5)),
   "Delayed bounds produce a fully fitted first frame");
 await pending;
 await c.view.setSpreadMode(0);
 await c.request('width');
 c.metrics.captureHorizontalFit=true;
 details.widthSwitchFits=[];
 for(const mode of [1,0]){
   const page=v.currentPageNumber;
   c.metrics.lastHorizontalFit=null;
   if(mode===1)spreadButton().click();else c.view.setSpreadMode(mode);
   const firstFrame=await nextFrame(()=>({mode:v.spreadMode,position:viewportPosition()}));
   assert(firstFrame.mode===mode,"Width Fit shows the selected layout on the first frame "+mode);
   const fits=await until(()=>{
     const fit=c.metrics.lastHorizontalFit;
     return v.spreadMode===mode && fit?.page===page && Math.min(fit.leftMargin,fit.rightMargin)>=-1;
   },480);
   details.widthSwitchFits.push({mode,page,current:v.currentPageNumber,fit:c.metrics.lastHorizontalFit});
   assert(fits,"Width Fit immediately aligns the current page in layout "+mode);
   await assertSettled(firstFrame.position,"Width Fit retains its first-frame position in layout "+mode);
 }
 c.toggleMode('width');
 const writes=c.metrics.writes.length;
 c.view.setSpreadMode(2);await sleep(170);
 assert(c.mode==='off' && c.metrics.writes.length===writes,"Switching spreads with Fit OFF makes no plugin zoom or scroll writes");
 await c.request('height');
 // Detect disabled: still update the native button without detection coupling.
 Services.prefs.setBoolPref('extensions.marginfit.enabled',false);await sleep(170);
 assert(!plugin.enabled(),"Detect switched OFF without losing native spread mode");
 await switchSpread(0,'detection-off');
 assert(v.spreadMode===0 && b.dataset.spreadMode==='0',"Spread selector works with detection OFF");
 v.spreadMode=2;await sleep(160);
 await c.snapToPage(6,4);await sleep(220);
 assert(c.lastPage===6,"Native physical-page height navigation still follows current spread");
 await done(true);
}catch(e){await done(false,e)}}
