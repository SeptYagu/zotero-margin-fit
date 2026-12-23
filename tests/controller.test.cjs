const {test}=require('node:test');
const assert=require('node:assert/strict');
global.MarginFitCore=require('../src/core.js');
const {Controller,Plugin}=require('../src/runtime.js');
function setup(count=1,diagnostics=true) {
  const listeners=new Map();
  const emitter={addEventListener(type,fn){listeners.set(type,fn);},removeEventListener(type){listeners.delete(type);}};
  const container={...emitter,clientWidth:640,clientHeight:800,scrollWidth:2000,scrollHeight:3000,scrollLeft:0,scrollTop:0,
    getBoundingClientRect:()=>({left:0,right:640,top:0,bottom:800})};
  const vp={scale:4/3,rotation:0,width:800,height:1066.67,clone:()=>({...vp,scale:1,width:600,height:800})};
  const page={viewport:vp,div:{getBoundingClientRect:()=>({left:-container.scrollLeft,right:600*vp.scale-container.scrollLeft,
    top:-container.scrollTop,bottom:800*vp.scale-container.scrollTop})}};
  const viewer={container,currentScale:1,currentPageNumber:1,getPageView:()=>page,
    _getVisiblePages:()=>({views:[{id:1,view:page}]})};
  Object.defineProperty(viewer,'currentScaleValue',{set(value){viewer.currentScale=value;page.viewport.scale=value*4/3;}});
  const events=new Map();
  const bus={on(type,fn){events.set(type,fn);},off(type){events.delete(type);},
    emit(type,data){events.get(type)?.(data);}};
  const win={...emitter,Object,PDFViewerApplication:{pdfViewer:viewer,eventBus:bus}};
  const nativeWidth=()=>{viewer.native='width';},nativeHeight=()=>{viewer.native='height';};
  let lastStats;
  const stats=data=>{lastStats=data;};
  const view={_iframeWindow:win,zoomPageWidth:nativeWidth,zoomPageHeight:nativeHeight,
    _onManualNavigation(){viewer.manualNavigations=(viewer.manualNavigations||0)+1;},
    navigateToNextPage(){viewer.nativeNext=(viewer.nativeNext||0)+1;},
    navigateToPreviousPage(){viewer.nativePrevious=(viewer.nativePrevious||0)+1;},
    _onChangeViewStats:stats,_updateViewStats(){this._onChangeViewStats({canZoomReset:false});}};
  let time=1000,enabled=false;
  const errors=[];
  let savedMode="width";
  const host={diagnostics,mode:()=>savedMode,setMode(value){savedMode=value;},
    enabled:()=>enabled,now:()=>time,
    setTimeout:(fn,ms)=>setTimeout(fn,ms),clearTimeout:clearTimeout,status(){},error:e=>errors.push(e)};
  const record={raw:[100,150,400,650],width:600,height:800,rotation:0,quality:'reliable'};
  const session=new global.MarginFitCore.Session(count,async()=>record,{diagnostics});
  const controller=new Controller(view,session,host);
  return {controller,host,viewer,bus,session,record,view,nativeWidth,nativeHeight,stats,errors,
    emitDom:(type,event)=>listeners.get(type)?.(event),
    enable(value=true){enabled=value;session.setEnabled(value);},advance(ms){time+=ms;},getStats:()=>lastStats};
}
test('idle discovery tolerates an empty or unfocused reader list',()=>{
  const Zotero={Reader:{_readers:[]},getMainWindows:()=>[]};
  const Services={prefs:{getBoolPref:()=>true}};
  const plugin=new Plugin({Zotero,Services,timers:{}});
  plugin.active=true;
  assert.doesNotThrow(()=>plugin.discover());
  const view={};
  Zotero.Reader._readers.push({_internalReader:{_primaryView:view}});
  const controller={session:{count:2,cache:new Map()}};
  plugin.controllers.set(view,controller);
  assert.equal(plugin.preferredIndexerController(),controller);
});
test('ordinary reading fits and caches bounds with trace recording disabled',async t=>{
  const f=setup(1,false);
  t.after(()=>f.controller.close());
  f.enable();
  await f.controller.request('width');
  assert.equal(f.controller.metrics.writes,null);
  assert.equal(f.session.metrics.analyzed,null);
  assert.equal(f.session.visitedPages,null);
  assert.ok(f.session.cache.has(1));
  assert.ok(f.viewer.currentScale>1);
  assert.ok(f.viewer.container.scrollLeft>0);
});
test('original native width/height pass through when disabled; stats and methods restore',()=>{
  const f=setup();f.view.zoomPageWidth();assert.equal(f.viewer.native,'width');
  f.view.zoomPageHeight();assert.equal(f.viewer.native,'height');
  assert.equal(f.getStats().canZoomReset,false);
  f.enable();f.view._updateViewStats();assert.equal(f.getStats().canZoomReset,true);
  f.controller.close();assert.equal(f.view.zoomPageWidth,f.nativeWidth);assert.equal(f.view.zoomPageHeight,f.nativeHeight);
  assert.equal(f.view._onChangeViewStats,f.stats);assert.equal(f.getStats().canZoomReset,false);
});
test('native PDF.js units fit the real 96/72 CSS conversion and asymmetric offset',async()=>{
  const f=setup();f.enable();
  await f.controller.apply(f.record,1,0,true);
  assert.ok(Math.abs(f.viewer.currentScale-(624/(332*4/3)))<1e-6);
  assert.ok(f.viewer.container.scrollLeft>0);
  assert.equal(f.controller.metrics.writes.length,2);f.controller.close();
});
test('no automatic scale or position writes before 500ms or after a newer input epoch',async()=>{
  const f=setup();f.enable();
  await f.controller.apply(f.record,1,0);
  assert.equal(f.controller.metrics.writes.length,0);
  f.advance(500);f.controller.input();
  await f.controller.apply(f.record,1,0);
  assert.equal(f.controller.metrics.writes.length,0);f.controller.close();
});
test('idle auto fitting preserves a reading coordinate and writes once without a helper failure',async()=>{
  const f=setup();f.enable();f.advance(500);
  await f.controller.apply(f.record,1,0);
  assert.equal(f.controller.metrics.writes.length,2);
  assert.equal(f.errors.length,0);f.controller.close();
});
test('closing or switching off during an async explicit request discards the late result',async()=>{
  const f=setup();f.enable();let release;
  f.session.detect=()=>new Promise(r=>{release=r;});
  const pending=f.controller.request('width');
  await new Promise(r=>setTimeout(r,0));f.controller.close();release(f.record);
  await pending;assert.equal(f.controller.metrics.writes.length,0);
});
test('initial width fitting retains a restored PDF coordinate instead of aligning the content top',async()=>{
  const f=setup();f.enable();f.viewer.container.scrollTop=200;
  const before=(200+400)/f.viewer.getPageView(0).viewport.scale;
  await f.controller.apply(f.record,1,0,false,true);
  const after=(f.viewer.container.scrollTop+400)/f.viewer.getPageView(0).viewport.scale;
  assert.ok(Math.abs(after-before)<1e-6);f.controller.close();
});
test('idle width fitting does not assign scrollTop when scale stays unchanged, including page margins',async()=>{
  const f=setup();f.enable();f.advance(500);
  f.viewer.currentScaleValue=624/(332*4/3);f.controller.anchor=f.viewer.currentScale;
  let top=25,writes=0;
  Object.defineProperty(f.viewer.container,'scrollTop',{get:()=>top,set(v){top=v;writes++;}});
  await f.controller.apply(f.record,1,0);
  assert.equal(writes,0);assert.equal(top,25);f.controller.close();
});
test('necessary idle zoom preserves the reading coordinate without clamping it to the content box',async()=>{
  const f=setup();f.enable();f.advance(500);
  f.record.raw=[100,400,400,700];
  f.viewer.container.scrollTop=10;
  const before=(10+400)/f.viewer.getPageView(0).viewport.scale;
  await f.controller.apply(f.record,1,0);
  const after=(f.viewer.container.scrollTop+400)/f.viewer.getPageView(0).viewport.scale;
  assert.ok(f.viewer.currentScale>1);assert.ok(Math.abs(after-before)<1e-6);f.controller.close();
});
test('enabled Height Fit uses 5 units of top and bottom safety without reserving 16 CSS pixels',async()=>{
  const f=setup();f.enable();f.controller.mode='height';
  await f.controller.apply(f.record,1,0,true);
  const expected=798/(510*4/3); // 500 ink height + 5 on each side; 2 CSS pixels rounding guard
  assert.ok(Math.abs(f.viewer.currentScale-expected)<1e-8,`scale ${f.viewer.currentScale}, expected ${expected}`);
  f.controller.close();
});

test('idle height fitting retains vertical position instead of centering the page again',async()=>{
  const f=setup();f.enable();f.advance(500);f.controller.mode='height';
  f.viewer.currentScaleValue=798/(510*4/3);f.controller.anchor=f.viewer.currentScale;
  f.viewer.container.scrollTop=45;
  await f.controller.apply(f.record,1,0);
  assert.equal(f.viewer.container.scrollTop,45);f.controller.close();
});
test('a viewport center in the inter-page gap defers automatic fitting without snapping to content',async()=>{
  const f=setup();f.enable();f.advance(500);
  const page=f.viewer.getPageView(0);
  page.div.getBoundingClientRect=()=>({left:0,right:800,top:-660,bottom:390});
  f.viewer.container.scrollTop=660;
  await f.controller.apply(f.record,1,0);
  assert.equal(f.viewer.currentScale,1);assert.equal(f.viewer.container.scrollTop,660);
  assert.equal(f.controller.metrics.writes.length,0);f.controller.close();
});
test('explicit fitting still warms missing neighbors after idle without another view adjustment',async()=>{
  const f=setup(24);f.enable();f.viewer.currentPageNumber=8;
  f.viewer._getVisiblePages=()=>({views:[{id:8,view:f.viewer.getPageView(7)}]});
  await f.controller.request('width');const writes=f.controller.metrics.writes.length;
  f.advance(500);await f.controller.refine();
  assert.deepEqual(f.session.metrics.analyzed,[8,9,7]);
  assert.equal(f.controller.metrics.writes.length,writes);f.controller.close();
});
test('spread fit keeps its first position when folio recognition finishes during idle',async t=>{
  const f=setup(24);
  t.after(()=>f.controller.close());
  f.enable();
  f.viewer.spreadMode=0;
  f.session.detect=async page=>({
    ...f.record,raw:[20,150,400,770],fastPath:true,
    folio:{ordinal:page,edge:'bottom',box:[20,760,27,770],body:[100,150,400,650]}
  });
  await f.controller.changeSpread(1,()=>{f.viewer.spreadMode=1;});
  const scale=f.viewer.currentScale, writes=f.controller.metrics.writes.length;
  f.advance(500);
  await f.controller.refine();
  assert.ok(f.session.folioPattern,'background recognition still verifies the folio');
  assert.equal(f.controller.metrics.writes.length,writes,'background results do not move the newly fitted spread');
  await f.controller.request('width');
  assert.ok(f.viewer.currentScale>scale,'an explicit fit uses the verified bounds');
});
test('switching detection off finishes only the in-flight page and resumes nearby prefetch on enable',async()=>{
  const f=setup(24);let release,started=[];
  f.session.detect=async p=>{started.push(p);if(started.length===1)await new Promise(r=>release=r);return f.record;};
  f.enable();const pending=f.controller.begin();
  await new Promise(r=>setTimeout(r,0));f.enable(false);f.controller.toggle();release();await pending;
  assert.deepEqual(started,[1]);
  assert.equal(f.session.cache.has(1),true);
  f.enable();await f.session.local(1,0,()=>true,()=>{});
  assert.deepEqual(started,[1,2]);f.controller.close();
});

test('actual page turns prioritize prefetch in the reading direction',async()=>{
  const f=setup(4);f.enable();
  f.viewer.currentPageNumber=3;
  f.viewer._getVisiblePages=()=>({views:[{id:3,view:f.viewer.getPageView(2)}]});
  f.controller.input(false);
  await new Promise(r=>setTimeout(r,130));
  assert.equal(f.controller.readingDirection,1);
  f.viewer.currentPageNumber=2;
  f.viewer._getVisiblePages=()=>({views:[{id:2,view:f.viewer.getPageView(1)}]});
  // The unit mock uses the same page rectangle for all pages; fall back to
  // PDF.js's visible-page selection when the previous cached page is absent.
  f.session.cache.clear();
  f.controller.input(false);
  await new Promise(r=>setTimeout(r,130));
  assert.equal(f.controller.readingDirection,-1);
  f.controller.close();
});
test('scroll bursts coalesce expensive visible-page geometry reads',async()=>{
  const f=setup();f.enable();
  let calls=0;
  const original=f.controller.page.bind(f.controller);
  f.controller.page=(...args)=>{calls++;return original(...args);};
  for(let i=0;i<80;i++) f.controller.input();
  assert.equal(calls,0,'no synchronous geometry read per input');
  await new Promise(r=>setTimeout(r,115));
  assert.ok(calls<=2,'coalesced geometry read once per burst');
  f.controller.close();
});
test('OFF scroll path does not inspect visible-page geometry',async()=>{
  const f=setup();
  let calls=0;
  f.controller.page=()=>{calls++;return 1;};
  for(let i=0;i<50;i++) f.controller.input();
  await new Promise(r=>setTimeout(r,90));
  assert.equal(calls,0);
  f.controller.close();
});

test('scroll geometry is throttled without waiting for an endless input burst',()=>{
 const f=setup();f.enable();
 // Virtual clock avoids host scheduling delays making synthetic input look idle.
 let now=0,nextId=0;
 const timers=new Map();
 f.host.setTimeout=(fn,ms)=>{
   const id=++nextId;timers.set(id,{at:now+ms,fn});return id;
 };
 f.host.clearTimeout=id=>timers.delete(id);
 const advance=ms=>{
   const end=now+ms;
   while(true){
     const next=[...timers].sort((a,b)=>a[1].at-b[1].at)[0];
     if(!next||next[1].at>end)break;
     now=next[1].at;timers.delete(next[0]);next[1].fn();
   }
   now=end;
 };
 let calls=0;
 const old=f.controller.page.bind(f.controller);
 f.controller.page=(...args)=>{calls++;return old(...args)};
 for(let n=0;n<12;n++) {
   f.controller.input();
   advance(19);
 }
 assert.ok(calls>=1 && calls<=3,'checks boundaries at most once per 75ms during a burst');
 advance(180);
 assert.ok(calls<=4,'no unbounded reads after the burst');
 f.controller.close();
});

test('horizontal fit diagnostics retain actual left/right space and scroll clamp evidence',async()=>{
  const f=setup();f.enable();
  f.controller.metrics.captureHorizontalFit=true;
  await f.controller.apply(f.record,1,0,true);
  const g=f.controller.metrics.lastHorizontalFit;
  assert.ok(g && Number.isFinite(g.leftMargin) && Number.isFinite(g.rightMargin));
  assert.ok(Number.isFinite(g.delta));
  assert.ok(Math.abs(g.delta-(g.leftMargin-g.rightMargin))<1e-7);
  assert.equal(g.fittingSource,'full');
  assert.ok(g.actualScrollLeft>=0);
  f.controller.close();
});

test('user pan on a page suppresses automatic recenter, explicit fit can override',async()=>{
  const f=setup();f.enable();
  await f.controller.apply(f.record,1,0,true);
  const x=f.viewer.container.scrollLeft+36;
  const y=f.viewer.container.scrollTop+19;
  f.viewer.container.scrollLeft=x;f.viewer.container.scrollTop=y;
  f.controller.input(true);f.advance(600);
  const writes=f.controller.metrics.writes.length;
  await f.controller.apply(f.record,1,f.controller.epoch);
  assert.equal(f.controller.userHeldPage,1);
  assert.equal(f.viewer.container.scrollLeft,x);
  assert.equal(f.viewer.container.scrollTop,y);
  assert.equal(f.controller.metrics.writes.length,writes);
  await f.controller.request('width');
  assert.equal(f.controller.userHeldPage,null,'manual fit explicitly releases position hold');
  assert.ok(Math.abs(f.viewer.container.scrollLeft-x)>10,'explicit button recenters');
  f.controller.close();
});
test('leaving a held page enables automatic fitting on the next page',async()=>{
  const f=setup(3);f.enable();
  await f.controller.apply(f.record,1,0,true);
  const old=f.viewer.container.scrollLeft;
  f.viewer.container.scrollLeft=old+36;
  f.controller.input(true);f.advance(600);
  const before=f.controller.metrics.writes.length;
  await f.controller.apply(f.record,1,f.controller.epoch);
  assert.equal(f.controller.metrics.writes.length,before);
  f.viewer.currentPageNumber=2;
  f.viewer._getVisiblePages=()=>({views:[{id:2,view:f.viewer.getPageView(1)}]});
  f.controller.input(false);
  // Two close input epochs coalesce into a trailing 75ms+75ms flush.
  await new Promise(r=>setTimeout(r,215));
  assert.equal(f.controller.lastPage,2);
  assert.equal(f.controller.userHeldPage,null);
  f.advance(600);
  await f.controller.apply(f.record,2,f.controller.epoch);
  assert.ok(Math.abs(f.viewer.container.scrollLeft-old)<5,'automatic centering resumes after page turn');
  f.controller.close();
});
test('tiny per-page center changes do not write scrollLeft or schedule settling delay',async()=>{
  const f=setup(3);f.enable();
  await f.controller.apply(f.record,1,0,true);
  const container=f.viewer.container;
  let x=container.scrollLeft,assignments=0;
  Object.defineProperty(container,'scrollLeft',{get(){return x;},set(v){x=v;assignments++;},configurable:true});
  x+=2.5; // simulate very slightly different adjacent-page content margins
  f.viewer.currentPageNumber=2;
  f.viewer._getVisiblePages=()=>({views:[{id:2,view:f.viewer.getPageView(1)}]});
  f.controller.input(false);
  await new Promise(r=>setTimeout(r,115));
  f.advance(600);
  const old=f.controller.metrics.writes.length;
  const skipped=f.controller.metrics.skippedPositionWrites||0;
  const started=Date.now();
  await f.controller.apply(f.record,2,f.controller.epoch);
  assert.equal(assignments,0,'no scrollLeft assignment within 4px automatic deadband');
  assert.equal(f.controller.metrics.writes.length,old,'no synthetic position write record');
  assert.ok(f.controller.metrics.skippedPositionWrites>skipped);
  assert.ok(Date.now()-started<250,'no unconditional 50ms scroll-settling timer');
  f.controller.close();
});

test('Fit Height uses native continuous scrolling without trapping wheel or keyboard',async()=>{
 const f=setup(20);f.enable();
 f.viewer.scrollMode=3;f.viewer.spreadMode=0;
 await f.controller.request('height');
 assert.equal(f.controller.mode,'height');
 assert.equal(f.viewer.scrollMode,0,'old PAGE mode is cleared, full PDF accessible');
 assert.equal(f.controller.manual,false);
 const original=f.viewer.currentPageNumber;
 f.viewer.currentPageNumber=2;
 f.controller.input(true);
 assert.equal(f.viewer.currentPageNumber,2,'native navigation is not taken over');
 assert.ok(f.controller.epoch>0);
 f.controller.close();
});
test('manual zoom does not switch to one-page mode; next Height Fit stays continuous',async()=>{
 const f=setup(8);f.enable();
 f.viewer.scrollMode=0;f.viewer.spreadMode=0;
 await f.controller.request('height');
 assert.equal(f.viewer.scrollMode,0);
 f.viewer.currentScale=1.3;
 f.bus.emit('scalechanging');
 assert.equal(f.controller.manual,true);
 assert.equal(f.viewer.scrollMode,0);
 await f.controller.request('height');
 assert.equal(f.controller.manual,false);
 assert.equal(f.viewer.scrollMode,0);
 await f.controller.request('width');
 assert.equal(f.viewer.scrollMode,0);
 f.controller.close();
});


test('PageDown and PageUp move exactly one detected content page in continuous view',async()=>{
 const f=setup(6);f.enable();f.controller.mode='height';f.viewer.scrollMode=0;
 // A real PDF.js document keeps every page view in the continuous layout.
 f.viewer.getPageView=i=>({
   viewport:f.viewer.getPageViewOriginal?f.viewer.getPageViewOriginal.viewport:
     {scale:4/3,rotation:0,width:800,height:1066.67},
   div:{getBoundingClientRect:()=>({
     left:0,right:800,
     top:i*1200-f.viewer.container.scrollTop,
     bottom:(i+1)*1200-f.viewer.container.scrollTop
   })}
 });
 f.viewer._getVisiblePages=()=>({views:[{id:f.viewer.currentPageNumber,
   view:f.viewer.getPageView(f.viewer.currentPageNumber-1)}]});
 const key=(name,options={})=>{
   const e={key:name,ctrlKey:false,altKey:false,metaKey:false,
     target:{closest:()=>null},
     preventDefault(){this.blocked=true;},stopImmediatePropagation(){this.stopped=true;},
     ...options};
   f.emitDom('keydown',e);return e;
 };
 // A prior async PDF.js page event may leave the stored lastPage stale;
 // the keyboard command must use the page actually visible in the viewport.
 f.controller.lastPage=3;
 const down=key('PageDown');
 assert.equal(down.blocked,true);
 assert.equal(down.stopped,true);
 await new Promise(r=>setTimeout(r,130));
 assert.equal(f.controller.lastPage,2,'one press lands on exactly the next page');
 assert.ok(f.viewer.container.scrollTop>0,'scrolls to page 2 content, not to a single-page DOM');
 assert.equal(f.viewer.scrollMode,0);
 f.viewer.currentPageNumber=2;
 const up=key('PageUp');
 assert.equal(up.blocked,true);
 await new Promise(r=>setTimeout(r,140));
 assert.equal(f.controller.lastPage,1,'PageUp returns one page');
 const arrow=key('ArrowDown');
 assert.equal(arrow.blocked,undefined,'arrow key retains its normal fine scrolling');
 const excluded=key('PageDown',{target:{closest:()=>({})}});
 assert.equal(excluded.blocked,undefined,'do not take over editor input');
 f.controller.close();
});

test('ordinary movement on the same page is not snapped; entering next page is',async()=>{
 const f=setup(6);f.enable();f.controller.mode='height';f.viewer.scrollMode=0;
 f.viewer.getPageView=i=>({
   viewport:{scale:4/3,rotation:0,width:800,height:1066.67},
   div:{getBoundingClientRect:()=>({
     left:0,right:800,top:i*1200-f.viewer.container.scrollTop,
     bottom:(i+1)*1200-f.viewer.container.scrollTop
   })}
 });
 f.viewer._getVisiblePages=()=>({views:[{id:f.viewer.currentPageNumber,
   view:f.viewer.getPageView(f.viewer.currentPageNumber-1)}]});
 f.viewer.container.scrollTop=25;
 f.controller.input(true);
 await new Promise(r=>setTimeout(r,200));
 assert.equal(f.viewer.container.scrollTop,25,'free scroll within current page');
 f.viewer.currentPageNumber=2;f.viewer.container.scrollTop=1270;
 f.controller.input(true);
 await new Promise(r=>setTimeout(r,240));
 assert.equal(f.controller.lastPage,2);
 assert.notEqual(f.viewer.container.scrollTop,1270,'crossing the page snaps to its content');
 assert.equal(f.viewer.scrollMode,0,'PDF remains a continuous document');
 f.controller.close();
});


test('Fit Width and Fit Height controls are mutually exclusive on/off toggles',async()=>{
 const f=setup(6);f.enable();
 await f.view.zoomPageHeight();
 assert.equal(f.controller.mode,'height');
 assert.equal(f.host.mode(),'height');
 const heightScale=f.viewer.currentScale,heldY=f.viewer.container.scrollTop;
 await f.view.zoomPageHeight();
 assert.equal(f.controller.mode,'off');
 assert.equal(f.host.mode(),'off');
 assert.equal(f.viewer.currentScale,heightScale,'turning off preserves the current zoom');
 assert.equal(f.viewer.container.scrollTop,heldY,'turning off preserves the reading position');
 assert.equal(f.controller.timer,null,'idle fitting is stopped');
 const writes=f.controller.metrics.writes.length;
 f.advance(700);
 await f.controller.apply(f.record,1,f.controller.epoch,true);
 assert.equal(f.controller.metrics.writes.length,writes,'stale manual fitting cannot run while off');
 await f.controller.toggleMode('width');
 assert.equal(f.controller.mode,'width');
 assert.equal(f.host.mode(),'width');
 await f.controller.toggleMode('width');
 assert.equal(f.controller.mode,'off');
 assert.equal(f.host.mode(),'off');
 await f.view.zoomPageHeight();
 assert.equal(f.controller.mode,'height','switch from off to height works');
 await f.controller.toggleMode('width');
 assert.equal(f.controller.mode,'width','switching active mode is a single click');
 await f.view.zoomPageWidth();
 assert.equal(f.controller.mode,'off','native Zoom Width entry toggles active width off');
 f.controller.close();
});
test('switching fit off cancels a pending foreground detection',async()=>{
 const f=setup(6);f.enable();
 f.controller.toggleMode('width');
 assert.equal(f.controller.mode,'off');
 let resolve;
 f.session.detect=()=>new Promise(r=>resolve=r);
 const job=f.view.zoomPageHeight();
 await new Promise(r=>setTimeout(r,0));
 assert.equal(f.controller.mode,'height');
 f.view.zoomPageHeight();
 assert.equal(f.controller.mode,'off');
 const count=f.controller.metrics.writes.length;
 resolve(f.record);await job;
 assert.equal(f.controller.metrics.writes.length,count,'late result cannot reposition document');
 f.controller.close();
});
test('mode sync cancels other readers without altering their scale',async()=>{
 const f=setup(4);f.enable();
 f.viewer.currentScaleValue=1.31;f.viewer.container.scrollTop=83;
 f.host.setMode('off');
 f.controller.syncMode();
 assert.equal(f.controller.mode,'off');
 assert.equal(f.viewer.currentScale,1.31);
 assert.equal(f.viewer.container.scrollTop,83);
 f.host.setMode('height');
 f.controller.syncMode();
 assert.equal(f.controller.mode,'height');
 f.controller.close();
});


test('margin detection disabled: both fit controls still use native page fitting',async()=>{
 const f=setup(3);
 f.view.zoomPageWidth();
 assert.equal(f.viewer.native,'width');
 assert.equal(f.controller.mode,'width');
 f.controller.toggleMode('width');
 assert.equal(f.controller.mode,'off');
 f.controller.toggleMode('height');
 assert.equal(f.viewer.native,'height');
 assert.equal(f.controller.mode,'height');
 f.controller.toggleMode('height');
 assert.equal(f.controller.mode,'off');
 f.controller.close();
});


test('mode changes arriving from another reader do not refit this inactive pane',async()=>{
 const f=setup(8);f.enable();
 f.viewer.currentScaleValue=1.31;f.viewer.container.scrollTop=83;
 const count=f.controller.metrics.writes.length;
 f.host.setMode('height');
 f.controller.syncMode();
 await new Promise(r=>setTimeout(r,100));
 assert.equal(f.controller.mode,'height');
 assert.equal(f.viewer.currentScale,1.31);
 assert.equal(f.viewer.container.scrollTop,83);
 assert.equal(f.controller.metrics.writes.length,count);
 f.controller.close();
});


test('Width Fit waits for the outgoing content edge, not the physical-page majority',()=>{
 const f=setup(3);f.enable();
 const container=f.viewer.container;
 const pages=Array.from({length:3},(_,i)=>({
   viewport:{scale:4/3,rotation:0},
   div:{getBoundingClientRect:()=>({top:i*1200-container.scrollTop,
     bottom:(i+1)*1200-container.scrollTop,left:0,right:800})}
 }));
 f.viewer.getPageView=i=>pages[i];
 for(let p=1;p<=3;p++)f.session.cache.set(p,{...f.record});
 container.scrollTop=500;
 assert.equal(f.controller.widthPage(),1,'old content is still visible');
 container.scrollTop=910;
 assert.equal(f.controller.widthPage(),2,'old text is gone although the old PDF page remains');
 f.controller.lastPage=2;
 container.scrollTop=550;
 assert.equal(f.controller.widthPage(),1,'reverse scrolling switches when new text has left');
 f.controller.close();
});


test('native page commands use Height Fit hook and restore the originals',async()=>{
 const f=setup(4);f.enable();f.controller.mode='height';f.viewer.spreadMode=0;
 const nativeNext=f.view.navigateToNextPage;
 const page2={...f.record};f.session.cache.set(2,page2);
 f.view.navigateToNextPage();
 await new Promise(r=>setTimeout(r,100));
 assert.equal(f.viewer.manualNavigations,1,'Zotero manual-navigation notification is kept');
 assert.equal(f.viewer.nativeNext,undefined,'height does not perform a redundant native page jump');
 assert.equal(f.controller.lastPage,2);
 f.controller.mode='width';
 f.view.navigateToNextPage();
 assert.equal(f.viewer.nativeNext,1,'width preserves Zotero next-page navigation');
 f.controller.close();
 assert.notEqual(f.view.navigateToNextPage,nativeNext,'plugin hook is removed on close');
 assert.equal(f.view.navigateToNextPage(),undefined);
 assert.equal(f.viewer.nativeNext,2,'native navigation restored after unload');
});

test('Height Fit reads both pages and merges staggered ink bounds in native spread',()=>{
 const f=setup(4);f.enable();f.controller.mode='height';f.viewer.spreadMode=1;
 const scale=4/3;
 f.viewer.getPageView=i=>({viewport:{scale,rotation:0,width:800,height:1066.67},
   div:{getBoundingClientRect:()=>({left:i*820,right:i*820+800,top:10,bottom:1077})}});
 const a={...f.record,raw:[100,30,400,400]};
 const b={...f.record,raw:[100,300,400,750]};
 f.session.cache.set(1,a);f.session.cache.set(2,b);
 const g=f.controller.spreadContent(1,a);
 assert.ok(Math.abs(g.top-(10+25*scale))<1e-6);
 assert.ok(Math.abs(g.bottom-(10+755*scale))<1e-6);
 assert.ok(Math.abs(g.gap-20)<1e-6);
 assert.ok(Math.abs(g.right-(820+416*scale))<1e-6);
 const ratio=global.MarginFitCore.spreadScaleDecision(g,{width:640,height:800},1,1,true);
 assert.ok(ratio.scale<0.65,'combined width caps the zoom even for short ink');
 f.controller.close();
});

test('native full-paper width includes spread gap and viewer padding',()=>{
 const f=setup(4);
 assert.equal(f.controller.paperLayoutWidth(1),838);
 f.viewer.spreadMode=1;
 assert.equal(f.controller.paperLayoutWidth(1),1650);
 f.viewer.spreadMode=2;
 assert.equal(f.controller.paperLayoutWidth(.5),850);
 f.viewer.spreadMode=1;
 f.viewer.getPageView=i=>({viewport:{width:i===3?1300:800}});
 assert.equal(f.controller.paperLayoutWidth(1),2150,'a wider distant spread can trigger the scrollbar');
 f.controller.close();
});
test('Fit Height predicts horizontal scrollbar and writes scale once',async()=>{
 const f=setup();f.enable();f.controller.mode='height';
 f.viewer.container.offsetWidth=653; // 13px vertical scrollbar
 f.viewer.container.offsetHeight=800; // horizontal scrollbar not yet visible
 await f.controller.apply(f.record,1,0,true);
 const expected=(800-13-2)/(510*4/3);
 assert.ok(Math.abs(f.viewer.currentScale-expected)<1e-8);
 assert.equal(f.controller.metrics.writes.filter(x=>x.type==='scale').length,1);
 f.controller.close();
});

test('late native toolbar height change preserves the opening PDF anchor once, not a manual pan',async t=>{
  const f=setup();t.after(()=>f.controller.close());f.enable();f.viewer.container.scrollTop=150;
  let height=800;
  const container=f.viewer.container;
  container.getBoundingClientRect=()=>({left:0,right:640,top:0,bottom:height});
  await f.controller.apply(f.record,1,0,false,true);
  const y=()=> (container.scrollTop+height/2)/f.viewer.getPageView(0).viewport.scale;
  const anchor=y(),top=container.scrollTop;
  f.controller.settleOpeningAnchor();assert.equal(container.scrollTop,top,'scrollbar alone does not reanchor');
  height-=34;f.controller.settleOpeningAnchor();
  assert.ok(Math.abs(anchor-y())<1e-6);assert.ok(Math.abs(container.scrollTop-top-17)<1e-9);
  f.emitDom('scroll',{});assert.equal(f.controller.userHeldPage,null,'own correction is not a manual pan');
  const settled=container.scrollTop;height-=12;f.controller.settleOpeningAnchor();assert.equal(container.scrollTop,settled,'one correction only');
  f.controller.openingAnchor={y:anchor,page:1,at:f.host.now(),zoom:f.viewer.currentScale,top:container.scrollTop,height};
  f.emitDom('wheel',{});height-=20;const manual=container.scrollTop;
  f.controller.settleOpeningAnchor();assert.equal(container.scrollTop,manual,'user input wins');
});
test('opening anchor never overrides native navigation, user zoom or a later resize',async t=>{
  const f=setup(2);t.after(()=>f.controller.close());f.enable();f.viewer.container.scrollTop=150;
  const c=f.controller,v=f.viewer;
  for(const why of ['navigate','zoom','scroll','time']){
    v.currentPageNumber=1;c.openingAnchor={y:500,page:1,at:f.host.now(),zoom:v.currentScale,top:v.container.scrollTop,height:844};
    if(why==='navigate')v.currentPageNumber=2;
    if(why==='zoom')c.openingAnchor.zoom*=2;
    if(why==='scroll')v.container.scrollTop+=30;
    if(why==='time')f.advance(1300);
    const y=v.container.scrollTop;c.settleOpeningAnchor();assert.equal(v.container.scrollTop,y,why);assert.equal(c.openingAnchor,null,why);
  }
});

test('a closed Gecko reader window cannot interrupt selection of a new live reader',t=>{
  const dead=Object.defineProperty({},'document',{get(){throw Error('dead wrapper')}}),live={document:{hasFocus:()=>true}};
  const before=global.Components;global.Components={utils:{isDeadWrapper:w=>w===dead}};
  t.after(()=>{if(before===undefined)delete global.Components;else global.Components=before;});
  const obsolete={_window:dead,_iframeWindow:dead,_internalReader:dead},wanted={_window:live,_iframeWindow:live,tabID:'wanted'};
  const plugin=new Plugin({Zotero:{getMainWindows:()=>[live],Reader:{_readers:[obsolete,wanted]}},Services:{prefs:{}},timers:{}});
  assert.equal(plugin.activeReader(),wanted);assert.equal(plugin.preferredIndexerController(),null);
});

test('a 34px shrinking native viewport refits already fitted height without starting a new analysis',async t=>{
  const f=setup();t.after(()=>f.controller.close());f.enable();const c=f.controller,v=f.viewer;
  let h=800;v.container.getBoundingClientRect=()=>({left:0,right:640,top:0,bottom:h,height:h});
  await c.request('height');
  assert.ok(c.heightViewportFit);const inspected=f.session.metrics.analyzed.length;
  const original=v.currentScale;
  assert.equal(c.refitClippedHeight(),false);
  c.pendingSpread={spread:0}; // current spread committed; its 50ms scroll-echo window remains
  h-=34;v.container.clientHeight=h;assert.equal(c.refitClippedHeight(),true);
  assert.ok(v.currentScale<original);
  assert.equal(f.session.metrics.analyzed.length,inspected);
  const ink=c.spreadContent(1,c.session.cache.get(1));
  assert.ok(ink.top>=-2 && ink.bottom<=h+2);
  assert.equal(c.refitClippedHeight(),false,'no repeated changes in the settled viewport');
});
test('a viewport contraction does not refit over manual pan, zoom, disabled mode or navigation',async t=>{
  const f=setup();t.after(()=>f.controller.close());f.enable();const c=f.controller,v=f.viewer;
  await c.request('height');v.container.clientHeight=700;const old=v.currentScale;
  for(const [field,value] of [['manual',true],['dragging',true],['userHeldPage',1],['pendingSpread',{spread:1}],['mode','off'],['lastPage',3]]){
    const previous=c[field];c[field]=value;assert.equal(c.refitClippedHeight(),false,field);c[field]=previous;
  }
  f.enable(false);assert.equal(c.refitClippedHeight(),false);assert.equal(v.currentScale,old);
});
test('a delayed position-identical native scroll does not suppress height fit; real input still does',async t=>{
  const f=setup();t.after(()=>f.controller.close());f.enable();const c=f.controller,v=f.viewer;
  await c.request('height');
  const stamp=c.epoch,fit=c.heightViewportFit;
  f.emitDom('scroll');assert.equal(c.epoch,stamp);assert.equal(c.heightViewportFit,fit);
  f.emitDom('wheel',{});assert.equal(c.heightViewportFit,null);assert.equal(c.userHeldPage,1);
  await c.request('height');v.container.scrollTop+=20;f.emitDom('scroll');
  assert.equal(c.heightViewportFit,null);assert.equal(c.userHeldPage,1);
  await c.request('height');f.emitDom('pointerdown',{});assert.equal(c.heightViewportFit,null);
});
test('explicit Height Fit centers synchronously with its zoom, before native deferred scroll notifications',async t=>{
  const f=setup();t.after(()=>f.controller.close());f.enable();const c=f.controller,v=f.viewer;
  c.mode='height';const original=v.currentScale;
  const landing=c.apply(f.record,1,c.epoch,true);
  assert.ok(v.currentScale!==original);assert.ok(c.heightViewportFit);
  assert.equal(c.heightViewportFit.top,v.container.scrollTop);
  const ink=c.spreadContent(1,f.record),root=v.container.getBoundingClientRect();
  assert.ok(Math.abs((ink.top+ink.bottom)/2-(root.top+root.bottom)/2)<=2);
  await landing;
});
