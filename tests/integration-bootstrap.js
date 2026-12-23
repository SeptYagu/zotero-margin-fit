/* Privileged driver, refuses to run outside its disposable profile. */
const results = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const ID = 'marginfit@septyagu.local';
const PREF = 'extensions.marginfit.enabled';
let measurements = {};
function startup() {
  if (!Services.prefs.getBoolPref('marginfit.integrationProfile',false)) return;
  Zotero.uiReadyPromise.then(runTests).catch(error=>finish({passed:false,error:String(error),stack:error.stack}));
}
async function finish(result) {
  await IOUtils.writeJSON(Services.prefs.getStringPref('marginfit.integrationResult'),
    {version:Zotero.version,checks:results,measurements,...result});
  Services.startup.quit(Ci.nsIAppStartup.eAttemptQuit);
}
function check(condition,message) {
  if (!condition) throw new Error(message);
  results.push(message);
  IOUtils.writeJSON(Services.prefs.getStringPref('marginfit.integrationResult')+'.progress',{checks:results}).catch(()=>{});
}
async function until(fn,label='condition',maxAttempts=200) {
  for(let i=0;i<maxAttempts;i++){if(await fn())return;await sleep(100);}
  throw new Error('Timeout: '+label);
}
function control(reader) { return Zotero.MarginFit?.controllers.get(reader._internalReader?._primaryView); }
async function open(name,location) {
  const path=PathUtils.join(Services.prefs.getStringPref('marginfit.integrationFixtures'),name);
  const item=await Zotero.Attachments.importFromFile({file:path});
  const reader=await Zotero.Reader.open(item.id,location);
  await until(()=>control(reader),'controller attached');
  return {reader,item,c:control(reader),path};
}
async function runTests() {
  try {
    // UI readiness can precede the initial library load; importing during it races Zotero's item cache.
    await Zotero.Libraries.get(Zotero.Libraries.userLibraryID).waitForDataLoad('item');
    const {AddonManager}=ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs');
    const file=Cc['@mozilla.org/file/local;1'].createInstance(Ci.nsIFile);
    file.initWithPath(Services.prefs.getStringPref('marginfit.integrationXPI'));
    const installer=await AddonManager.getInstallForFile(file);
    await installer.install();
    const addon=await AddonManager.getAddonByID(ID);
    check(addon?.isActive && addon.isCompatible,'XPI installs on Zotero '+Zotero.version);
    measurements.pluginVersion=addon.version;
    check(addon.description.startsWith('Fit PDF content') && addon.description.includes('自动识别 PDF 白边'),
      'Installed plugin description displays English before Chinese');
    Services.prefs.setBoolPref(PREF,true);
    const started=Date.now();
    const book=await open('asymmetric-book.pdf',{position:{pageIndex:7,rects:[[200,390,220,410]]}});
    const {reader,c,item}=book;
    let lastReader=reader;
    const doc=reader._iframeWindow.document;
    const readingCoordinate=controller=>{
      const root=controller.container.getBoundingClientRect();
      const page=controller.viewer.getPageView(controller.page()-1);
      return ((root.top+root.bottom)/2-page.div.getBoundingClientRect().top)/page.viewport.scale;
    };
    const restoredY=readingCoordinate(c);
    await until(()=>c.metrics.writes.some(w=>w.type==='position'),'first visible-page automatic fitting');
    measurements.firstSmartFitFromImportMs=Date.now()-started;
    check(c.session.metrics.analyzed[0]===8,'Restored visible page 8 is detected before unrelated L1 samples');
    await until(()=>c.session.cache.has(7) && c.session.cache.has(9),
      'only adjacent pages are prefetched');
    measurements.folioValidationRenders=c.session.metrics.folioValidationRenders;
    check(doc.querySelectorAll('[data-marginfit]').length===4,'Exactly four toolbar controls including native spread selector');
    const widthButton=doc.querySelector('[data-marginfit="width"]'),heightButton=doc.querySelector('[data-marginfit="height"]'),detectButton=doc.querySelector('[data-marginfit="detect"]');
    check(heightButton.title==='Fit Height / 适合高度' && heightButton.getAttribute('aria-label')===heightButton.title &&
      detectButton.title==='Detect Margins: On / 识别边界：开启' && detectButton.getAttribute('aria-label')==='Detect Margins / 识别边界',
      'Toolbar tooltips and accessible labels display English before Chinese');
    for (const name of ['width','height','spread','detect']) {
      const button=doc.querySelector(`[data-marginfit="${name}"]`);
      check(!reader._iframeWindow.CSS.supports('-moz-window-dragging','no-drag') ||
        reader._iframeWindow.getComputedStyle(button).getPropertyValue('-moz-window-dragging')==='no-drag',
        name+' button opts out of native toolbar window dragging');
      const rect=button.getBoundingClientRect();
      const hit=doc.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2);
      check(button===hit || button.contains(hit),name+' button is reachable at its visible mouse target');
    }
    check(doc.getElementById('zoomAuto') &&
      reader._iframeWindow.getComputedStyle(doc.getElementById('zoomAuto')).display==='none',
      'Native Reset Zoom is hidden and replaced by plugin Width control');
    check(widthButton.getAttribute('aria-pressed')==='true' && heightButton.getAttribute('aria-pressed')==='false',
      'Width selected and Height deselected initially');
    check(JSON.stringify(c.session.metrics.analyzed.slice(0,3))===JSON.stringify([8,9,7]),
      'Only immediate next/previous pages are prefetched before distant L1 samples');
    check([5,6,11,12,17,18].every(p=>!c.session.cache.has(p)),
      'Normal graphics PDF skips all six distant L1 sample pages');
    check(c.metrics.writes[0].page===8,'First fit targets restored page 8');
    await until(()=>c.session.cache.has(8) && c.appliedEpoch>=0,'L2 current page refined');
    await until(()=>c.prefetchedEpoch===c.epoch,'initial L2 prefetch');
    const fittedY=readingCoordinate(c);
    measurements.restoredReadingAnchor={before:restoredY,after:fittedY};
    // Native Zotero bookmark/selection restoration can finish just AFTER reader
    // attachment. In that race the early snapshot (~315 PDF units) is not yet
    // the requested text rect (center 400); the final native target (~386) is.
    // Accept either an unchanged settled coordinate or convergence to the
    // explicitly requested native restoration target, never an arbitrary jump.
    const nativeTargetY=(390+410)/2;
    const scaleY=c.viewer.getPageView(7).viewport.scale;
    check(Math.abs(fittedY-restoredY)*scaleY<2 ||
      (Math.abs(restoredY-nativeTargetY)>25 && Math.abs(fittedY-nativeTargetY)<25),
      'Initial fitting preserves or completes the native restored mid-page reading target');
    const odd=c.session.cache.get(7),even=c.session.cache.get(8);
    check(odd.raw[0]>even.raw[0]+70 && odd.raw[2]>even.raw[2]+70,'Independent left/right detection handles alternating binding margins');
    check(even.raw[1]<150 && even.raw[3]>649,'Four-edge detector includes body and isolated page number');
    check(c.session.metrics.peakConcurrent===1,'L1 and L2 share a single analysis worker');
    measurements.sampleBounds={odd:odd.raw,even:even.raw};
    measurements.detectorMs=[...c.session.cache.values()].map(r=>r.elapsedMs);
    measurements.temporaryRasterBytes=Math.max(...[...c.session.cache.values()].map(r=>r.rasterBytes||0));
    const pdfBefore=await IOUtils.read(await item.getFilePathAsync());
    const scale=c.viewer.currentScale;
    c.viewer.currentScaleValue=scale*0.8;
    await sleep(100);
    widthButton.click();
    await until(()=>c.mode==='off','active Width toolbar click toggles OFF');
    widthButton.click();
    await until(()=>c.mode==='width' && c.viewer.currentScale>scale*0.9,'toolbar smart width');
    check(true,'Dedicated Width toolbar toggles OFF/ON and restores smart fit');
    const ireader=reader._internalReader;
    const heightBefore=c.metrics.writes.length;
    doc.querySelector('[data-marginfit="height"]').click();
    await until(()=>c.mode==='height' && c.metrics.writes.slice(heightBefore).some(w=>w.type==='position' && w.explicit),'height button click');
    check(c.mode==='height','Added height button click uses detected content height');
    const safeHeight=even.raw[3]-even.raw[1]+16; // v0.1.16: 8 PDF units above/below
    const unit=c.viewer.getPageView(7).viewport.scale/c.viewer.currentScale;
    check(Math.abs(c.viewer.currentScale-(c.container.clientHeight-16)/(safeHeight*unit))<0.03,'Height fitting uses native PDF.js CSS units');
    doc.querySelector('[data-marginfit="detect"]').click();
    await until(()=>!Services.prefs.getBoolPref(PREF,true) && doc.querySelector('[data-marginfit="detect"]').getAttribute('aria-pressed')==='false','detect button OFF');
    check(true,'Detect button click switches OFF and updates its visible pressed state');
    check(detectButton.title==='Detect Margins: Off / 识别边界：关闭','OFF tooltip displays English before Chinese');
    ireader.zoomPageWidth();
    check(c.viewer.currentScaleValue==='page-width','Disabled native width restores page-width');
    check(reader._iframeWindow.getComputedStyle(doc.getElementById('zoomAuto')).display==='none',
      'Disabled margin detection keeps native toolbar control hidden');
    ireader.zoomPageHeight();
    check(c.viewer.currentScaleValue==='page-fit','Disabled native height restores page-fit');
    doc.querySelector('[data-marginfit="detect"]').click();
    await until(()=>Services.prefs.getBoolPref(PREF,false) && doc.querySelector('[data-marginfit="detect"]').getAttribute('aria-pressed')==='true','detect button ON');
    check(true,'Detect button click switches ON and updates its visible pressed state');
    await until(()=>!c.manual,'re-enabled');
    await c.request('width');
    await until(()=>c.prefetchedEpoch===c.epoch,'prefetch after explicit fit');
    check([c.page()-1,c.page(),c.page()+1].filter(p=>p>=1 && p<=24).every(p=>c.session.cache.has(p)),
      'Explicit fit is followed by idle immediate-neighbor prefetch');
    measurements.prefetch={rendered:c.session.metrics.prefetchedRenders,
      hits:c.session.metrics.prefetchHits,uniqueVisits:c.session.metrics.distinctVisits};
    const settledTop=c.container.scrollTop;
    c.container.dispatchEvent(new c.win.WheelEvent('wheel',{deltaY:10,bubbles:true}));
    c.container.scrollTop=settledTop+10;
    await sleep(150);
    const stoppedTop=c.container.scrollTop,stoppedScale=c.viewer.currentScale;
    const stoppedBaseline=c.metrics.writes.length;
    await until(()=>c.prefetchedEpoch===c.epoch,'idle on same-size page');
    check(c.viewer.currentScale===stoppedScale && c.container.scrollTop===stoppedTop,
      'Stopping a small vertical scroll keeps exact scrollTop at unchanged scale');
    check(c.metrics.writes.slice(stoppedBaseline).every(w=>w.type!=='position' || !w.verticalWritten),
      'Idle refinement does not write a vertical position at unchanged scale');
    // Put the viewport center in the physical gap between two adjacent pages.
    const gapPage=c.viewer.getPageView(c.page()-1),gapNext=c.viewer.getPageView(c.page());
    const rootRect=c.container.getBoundingClientRect();
    const gapMid=(gapPage.div.getBoundingClientRect().bottom+gapNext.div.getBoundingClientRect().top)/2;
    c.container.dispatchEvent(new c.win.WheelEvent('wheel',{deltaY:30,bubbles:true}));
    c.container.scrollTop+=gapMid-(rootRect.top+rootRect.bottom)/2;
    await sleep(150);
    const gapTop=c.container.scrollTop,gapScale=c.viewer.currentScale,gapWrites=c.metrics.writes.length;
    await until(()=>c.prefetchedEpoch===c.epoch,'idle page-gap detection and prefetch');
    check(c.container.scrollTop===gapTop && c.viewer.currentScale===gapScale && c.metrics.writes.length===gapWrites,
      'Stopping between pages analyzes/cache-warms without snapping or zooming');
    c.viewer.currentPageNumber=8;
    await c.request('width');
    const originalX=c.container.scrollLeft;
    const maxX=Math.max(0,c.container.scrollWidth-c.container.clientWidth);
    const manualX=Math.min(maxX,originalX+36);
    check(manualX-originalX>=12,'Test document permits a visible user horizontal pan');
    c.container.dispatchEvent(new c.win.WheelEvent('wheel',{deltaX:36,bubbles:true}));
    c.container.scrollLeft=manualX;
    await until(()=>c.userHeldPage===8,'same-page user position hold registered');
    const holdWrites=c.metrics.writes.length;
    await sleep(850);
    check(Math.abs(c.container.scrollLeft-manualX)<1 && c.metrics.writes.length===holdWrites,
      'Same-page horizontal pan stays where the reader moved it after idle');
    await c.request('width');
    check(c.userHeldPage===null && Math.abs(c.container.scrollLeft-manualX)>12,
      'Explicit Fit Width intentionally overrides the user position hold');
    let previousWrites=c.metrics.writes.length;
    for(let n=0;n<10;n++) {
      c.container.dispatchEvent(new c.win.WheelEvent('wheel',{deltaY:50,bubbles:true}));
      c.container.scrollTop+=c.viewer.getPageView(c.viewer.currentPageNumber-1).viewport.height+12;
      await sleep(90);
      // Since v0.1.18, Width Fit may align once on a genuine content-page
      // crossing. It must not repeatedly zoom/reposition during the same step.
      const recent=c.metrics.writes.slice(previousWrites);
      check(recent.filter(w=>w.type==='scale').length<=1 &&
        recent.filter(w=>w.type==='position').length<=1,
        'Continuous scroll '+n+' performs no repeated fit writes');
      previousWrites=c.metrics.writes.length;
    }
    // Very slow PDF.js renders can exceed the standard 20s harness limit
    // under heavy native reader load; allow the two idle neighbor renders to finish.
    await until(()=>c.prefetchedEpoch===c.epoch,'idle page analysis after scrolling',600);
    const settledWrites=c.metrics.writes.length;
    await sleep(650);
    check(c.metrics.writes.length===settledWrites,
      'Stopping after a page crossing does not start a repeated fitting loop');
    const once=c.metrics.writes.length;
    await sleep(1000);
    check(c.metrics.writes.length===once,'Plugin own scroll events do not create a fitting loop');
    check(c.page()>=17,'Frozen scrolling crosses ten alternating odd/even pages');
    c.viewer.currentPageNumber=8;
    await until(()=>c.page()===8,'return to page 8');
    await c.request('width');
    const cacheCount=c.session.metrics.analyzed.filter(p=>p===8).length;
    const cachedStarted=Date.now();
    await c.request('height');await c.request('width');
    measurements.twoCachedFitCommandsMs=Date.now()-cachedStarted;
    check(c.session.metrics.analyzed.filter(p=>p===8).length===cacheCount,'Width/height changes reuse exact boundary cache');
    await c.request('height');
    const keyboardBefore=c.metrics.writes.length;
    const keyOptions=new reader._iframeWindow.wrappedJSObject.Object();
    Object.assign(keyOptions,{key:'0',code:'Digit0',keyCode:48,ctrlKey:true,bubbles:true});
    const keyEvent=new reader._iframeWindow.KeyboardEvent('keydown',keyOptions);
    measurements.keyboard={key:keyEvent.key,code:keyEvent.code,ctrlKey:keyEvent.ctrlKey};
    reader._iframeWindow.document.body.dispatchEvent(keyEvent);
    await until(()=>c.mode==='width' && c.metrics.writes.slice(keyboardBefore).some(w=>w.type==='position' && w.explicit),'Ctrl+0 native route');
    check(true,'Ctrl+0 follows native smart-width route and completes positioning');
    const main=Zotero.getMainWindows()[0];
    main.document.getElementById('view-menuitem-zoom-page-height').dispatchEvent(new main.Event('command',{bubbles:true}));
    await until(()=>c.mode==='height','main View menu height');
    main.document.getElementById('view-menuitem-zoom-page-width').dispatchEvent(new main.Event('command',{bubbles:true}));
    await until(()=>c.mode==='width','main View menu width');
    check(true,'Main View menu width/height commands use smart fitting');
    const pdfPage=await c.app.pdfDocument.getPage(8);
    const rawText=await (pdfPage.wrappedJSObject||pdfPage).getTextContent();
    const text=rawText.wrappedJSObject||rawText;
    check(text.items.some(i=>i.str.includes('Body text')),'Native PDF text remains available after fitting');
    await until(()=>c.viewer.getPageView(7).div.querySelector('.textLayer span'),'native text layer');
    const span=[...c.viewer.getPageView(7).div.querySelectorAll('.textLayer span')].find(el=>el.textContent.includes('Body text'));
    const selection=c.win.getSelection(),range=c.win.document.createRange();
    range.selectNodeContents(span);selection.removeAllRanges();selection.addRange(range);
    check(String(selection).includes('Body text'),'Native text-layer selection works after fitting');
    selection.removeAllRanges();
    const annotation=new Zotero.Item('annotation');
    annotation.libraryID=item.libraryID;annotation.parentID=item.id;
    annotation.annotationType='highlight';annotation.annotationText='Body text';
    annotation.annotationComment='MarginFit regression';annotation.annotationColor='#ffd400';
    annotation.annotationPageLabel='8';annotation.annotationSortIndex='00007|000150|00000';
    annotation.annotationPosition=JSON.stringify({pageIndex:7,rects:[[60,610,300,630]]});
    await annotation.saveTx();
    const storedPosition=annotation.annotationPosition;
    await c.request('height');await c.request('width');
    check(annotation.annotationPosition===storedPosition,'Fitting preserves saved highlight PDF coordinates');
    c.viewer.pagesRotation=90;
    await until(()=>c.viewer.getPageView(7).viewport.rotation===90,'native rotation layout');
    check(true,'Native viewer completes page rotation before fit');
    await c.request('width');
    await until(()=>c.session.cache.get(8)?.rotation===90,'rotated boundary');
    check(true,'Manual reader rotation invalidates and remeasures page bounds');
    c.viewer.pagesRotation=0;
    await c.request('width');
    ireader.toggleVerticalSplit(true);
    await until(()=>ireader._secondaryView && Zotero.MarginFit.controllers.has(ireader._secondaryView),'split controller');
    const second=Zotero.MarginFit.controllers.get(ireader._secondaryView);
    await second.session.ready;await sleep(700);
    const primaryScale=c.viewer.currentScale;
    await second.request('height');
    check(second.mode==='height' && c.viewer.currentScale===primaryScale,'Split pane has an independent zoom anchor and direction');
    ireader.disableSplitView();
    await until(()=>second.closed,'split cleanup');
    check(true,'Removing split pane cancels its tasks and restores hooks');
    await c.request('width');
    // Zotero 11 reuses an existing tab for the same item even with
    // allowDuplicate. A different attachment is an actual second window.
    const detachedItem=await Zotero.Attachments.importFromFile({file:book.path});
    const detached=await Zotero.Reader.open(detachedItem.id,{pageIndex:3},{openInWindow:true,allowDuplicate:true});
    check(detached!==reader && detached._window!==reader._window,'Opening a distinct attachment creates an independent reader window');
    // A fresh Zotero detached reader loads its own iframe and database on a separate
    // native window; observed cold startup exceeded the ordinary 20s check.
    await until(()=>control(detached),'detached controller',600);
    const dc=control(detached);
    await dc.request('height');
    detached._window.document.getElementById('view-menuitem-zoom-page-width').dispatchEvent(new detached._window.Event('command',{bubbles:true}));
    await until(()=>dc.mode==='width','detached View menu width');
    check(true,'Detached reader window has smart View menu and toolbar');
    detached.close();
    await until(()=>dc.closed,'detached cleanup');
    await c.request('width');
    check(!c.closed,'Closing detached reader keeps original PDF view usable');
    const pdfAfter=await IOUtils.read(await item.getFilePathAsync());
    check(pdfBefore.length===pdfAfter.length && pdfBefore.every((b,i)=>b===pdfAfter[i]),'Reading and fitting leave PDF bytes unchanged');
    const scan=await open('clean-scan.pdf');
    lastReader=scan.reader;
    await until(()=>scan.c.session.cache.has(1),'scan detector');
    const scanBox=scan.c.session.cache.get(1);
    check(scanBox.quality==='reliable' && scanBox.raw[0]<97 && scanBox.raw[0]>90 && scanBox.raw[3]>=678,'Clean scanned page preserves thin isolated page number');
    measurements.scanBounds=scanBox.raw;
    const wide=await open('wide-figure.pdf');
    lastReader=wide.reader;
    await until(()=>wide.c.session.cache.has(1),'wide figure detector');
    await wide.c.request('height');
    check(wide.c.mode==='height' && wide.c.container.scrollWidth>wide.c.container.clientWidth,'Height fit keeps wide content horizontally scrollable');
    const rotation=await open('rotated.pdf');
    lastReader=rotation.reader;
    await until(()=>rotation.c.session.cache.has(1),'rotated page detector');
    check(rotation.c.session.cache.get(1).width===800 && rotation.c.session.cache.get(1).height===600,'Rotated page uses rotated viewport coordinates');
    for(const name of ['blank.pdf','dark-background.pdf']) {
      const f=await open(name);await until(()=>f.c.session.cache.has(1),'fallback detector');
      lastReader=f.reader;
      const fallbackPage=f.c.session.cache.get(1);
      check(fallbackPage.quality==='fallback' && fallbackPage.boundsKind==='fallback' &&
        fallbackPage.samplingRate<=.255,
        name+' safely retains a full-page fallback without a second full scan');
      await until(()=>f.reader._iframeWindow.document.querySelector('[data-marginfit="detect"]').dataset.status==='fallback','fallback tooltip');
      const tooltip=f.reader._iframeWindow.document.querySelector('[data-marginfit="detect"]').title;
      check(tooltip.startsWith('Detect Margins: On — Uncertain page boundaries') && tooltip.includes(' / 识别边界：开启 — 无法可靠识别'),
        name+' fallback tooltip displays English before Chinese');
    }
    const paperPath=PathUtils.join(Services.prefs.getStringPref('marginfit.integrationFixtures'),'attention-is-all-you-need.pdf');
    if(await IOUtils.exists(paperPath)) {
      const paper=await open('attention-is-all-you-need.pdf');
      lastReader=paper.reader;
      await until(()=>paper.c.session.cache.has(1),'real paper detection');
      const detected=paper.c.session.cache.get(1);
      check(detected.quality==='reliable','Public arXiv paper with text, formulas and figures detects reliably');
      await paper.c.request('width');await paper.c.request('height');
      measurements.publicPaper={source:'https://arxiv.org/pdf/1706.03762',pages:paper.c.app.pdfDocument.numPages,
        raw:detected.raw,elapsedMs:detected.elapsedMs};
    }
    const paused=await open('asymmetric-book-pause.pdf',{pageIndex:12});
    lastReader=paused.reader;
    const pausedDoc=paused.reader._iframeWindow.document;
    const analyzedBeforeOFF=paused.c.session.metrics.analyzed.length;
    const activeBeforeOFF=paused.c.session.metrics.active;
    const writesBeforeOFF=paused.c.metrics.writes.length;
    check(analyzedBeforeOFF<4,'OFF-during-adaptive-prefetch starts with little background work');
    pausedDoc.querySelector('[data-marginfit="detect"]').click();
    await paused.c.session.tail;
    check(paused.c.session.metrics.analyzed.length<=analyzedBeforeOFF+activeBeforeOFF,
      'Switch OFF lets only an in-flight detection finish');
    check(paused.c.metrics.writes.length===writesBeforeOFF,'Switch OFF prevents late fit writes after deactivation');
    pausedDoc.querySelector('[data-marginfit="detect"]').click();
    await until(()=>paused.c.prefetchedEpoch===paused.c.epoch,'resume adaptive immediate-neighbor prefetch');
    const pausedPage=paused.c.page();
    check([pausedPage-1,pausedPage,pausedPage+1].filter(n=>n>=1 && n<=24)
      .every(n=>paused.c.session.cache.has(n)), 'Switch ON resumes nearby detection without global L1');
    const finalC=control(lastReader),finalDoc=lastReader._iframeWindow.document;
    const view=finalC.view,wrappedWidth=view.zoomPageWidth,wrappedStats=view._onChangeViewStats;
    await addon.disable();
    await until(()=>!Zotero.MarginFit,'disable cleanup');
    check(!finalDoc.querySelector('.marginfit-toolbar'),'Disable removes toolbar controls and style');
    check(view.zoomPageWidth!==wrappedWidth && view._onChangeViewStats!==wrappedStats,'Disable restores original methods and stats callback');
    view.zoomPageWidth();check(finalC.viewer.currentScaleValue==='page-width','Native width works after disable');
    await addon.enable();
    await until(()=>Zotero.MarginFit?.controllers.size>0,'re-enable discovery');
    check(finalDoc.querySelectorAll('[data-marginfit]').length===4,'Re-enable does not duplicate controls');
    await addon.uninstall();
    check(!Zotero.MarginFit,'Uninstall removes diagnostic reference');
    await finish({passed:true});
  } catch(error) {
    await finish({passed:false,error:String(error),stack:error.stack,
      diagnostics:[...(Zotero.MarginFit?.controllers.values()||[])].map(c=>({
        epoch:c.epoch,lastInput:c.lastInput,now:Date.now(),page:c.lastPage,manual:c.manual,dragging:c.dragging,
        closed:c.closed,metrics:c.metrics,cache:[...c.session.cache.entries()]
      })),
      logs:Services.console.getMessageArray().map(m=>m.message).filter(m=>/marginfit|TypeError|ReferenceError/i.test(m)).slice(-20)});
  }
}
