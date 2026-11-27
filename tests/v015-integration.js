/* 0.1.4 dedicated fast-path and disk-cache end-to-end checks. */
const checks=[],sleep=ms=>new Promise(r=>setTimeout(r,ms));
const assert=(ok,message)=>{if(!ok)throw Error(message);checks.push(message);};
function startup(){
 if(!Services.prefs.getBoolPref('marginfit.integrationProfile',false))return;
 Zotero.uiReadyPromise.then(run).catch(e=>finish({passed:false,error:String(e),stack:e.stack}));
}
async function finish(result){
 await IOUtils.writeJSON(Services.prefs.getStringPref('marginfit.integrationResult'),
  {version:Zotero.version,checks,measurements:{},...result});
 Services.startup.quit(Ci.nsIAppStartup.eAttemptQuit);
}
async function until(fn,label) {
 for(let i=0;i<250;i++){if(await fn())return;await sleep(90);}
 throw Error('Timeout '+label);
}
async function open(name,item){
 if(!item){const path=PathUtils.join(Services.prefs.getStringPref('marginfit.integrationFixtures'),name);
   item=await Zotero.Attachments.importFromFile({file:path});}
 const reader=await Zotero.Reader.open(item.id);
 await until(()=>Zotero.MarginFit?.controllers.get(reader._internalReader?._primaryView),'controller');
 return {item,reader,c:Zotero.MarginFit.controllers.get(reader._internalReader._primaryView)};
}
async function narrowFolioRight(c,page,record,folio) {
 c.container.style.setProperty('width','155px','important');
 c.container.style.setProperty('min-width','0','important');
 await sleep(160);
 c.cancelTimer();
 c.mode='height';
 await c.apply(record,page,c.epoch,true);
 const view=c.viewer.getPageView(page-1);
 const left=view.div.getBoundingClientRect().left-c.container.getBoundingClientRect().left;
 return c.container.clientWidth-left-folio[2]*view.viewport.scale;
}
async function closeCachedReader(entry) {
 const session=entry.c.session;
 entry.reader.close();
 await until(()=>![...Zotero.MarginFit.sessions.values()].includes(session),'cache session disposed');
 await session.store.writing;
}
async function run(){
 let saved;
 try{
  await Zotero.Libraries.get(Zotero.Libraries.userLibraryID).waitForDataLoad('item');
  const {AddonManager}=ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs');
  const file=Cc['@mozilla.org/file/local;1'].createInstance(Ci.nsIFile);
  file.initWithPath(Services.prefs.getStringPref('marginfit.integrationXPI'));
  await (await AddonManager.getInstallForFile(file)).install();
  const plugin=Zotero.MarginFit;
  assert(plugin.cacheModule,'cache module installed');
  assert(plugin.cacheIO,'profile cache IO interfaces available');

  const pure=await open('pure-text.pdf');
  await until(()=>pure.c.session.cache.has(1),'pure text current-page detection');
  const p=await pure.c.session.serial(()=>pure.c.session.read(1,0));
  assert(p?.quality==='reliable','pure text provides reliable bounds');
  assert(p.fastPath===true && p.rasterBytes===0,'text-only PDF skips offscreen raster');
  const vector=await open('wide-figure.pdf');
  await until(()=>vector.c.session.cache.has(1),'vector L1');
  assert(!vector.c.session.cache.get(1).fastPath,'vector page still rasters to keep graphic');
  const scan=await open('clean-scan.pdf');
  await until(()=>scan.c.session.cache.has(1),'scan L1');
  assert(!scan.c.session.cache.get(1).fastPath,'scan page still rasters');
  const paperPath=PathUtils.join(Services.prefs.getStringPref('marginfit.integrationFixtures'),'attention-is-all-you-need.pdf');
  if(await IOUtils.exists(paperPath)){
   const paper=await open('attention-is-all-you-need.pdf');
   const measured=await paper.c.session.serial(()=>paper.c.session.read(1,0));
   assert(!measured.fastPath,'real paper with vector figures must raster');
  }

  const numbered=await open('pure-folio.pdf');
  await until(()=>numbered.c.session.folioPattern,'adaptive folio validation');
  assert(!!numbered.c.session.folioPattern && numbered.c.session.metrics.folioEarlyStops>=1,
    'adaptive folio sampling confirms four matching pages then stops early');
  const nr=await numbered.c.session.serial(()=>numbered.c.session.read(8,0));
  assert(nr.folio && nr.folio.body[3]<nr.raw[3],
    'high-confidence folio has a separately preserved body fitting box');
  const folioTarget=numbered.c.page();
  const folioExact=await numbered.c.session.serial(()=>numbered.c.session.read(folioTarget,0));
  assert(folioExact.folio?.ordinal===folioTarget,'current page folio is exact and matches sequence');
  await numbered.c.request('height');
  const folioScale=numbered.c.viewer.currentScale;
  const folioModel=numbered.c.session.folioPattern;
  numbered.c.session.folioPattern=null;
  await numbered.c.request('height');
  const fullScale=numbered.c.viewer.currentScale;
  assert(Math.abs(folioScale/fullScale-1)<.05, // viewport layout and scrollbars can change
    'v0.1.6 retains the numbered footer in native Height Fit: '+folioScale+' vs '+fullScale);
  numbered.c.session.folioPattern=folioModel;
  const numberedStore=numbered.c.session.store;
  await numberedStore.flush();
  const numberedBox=(await numberedStore.load()).get(folioTarget);
  const body=folioExact.folio.body, raw=folioExact.raw;
  const widthBox=[body[0],raw[1],body[2],raw[3]];
  assert(numberedBox?.raw.every((n,i)=>Math.abs(n-raw[i])<.01) &&
    numberedBox.widthFitRaw?.every((n,i)=>Math.abs(n-widthBox[i])<.01),
    'verified pure-text folio persists the full box and Width Fit override');
  const folioBounds=folioExact.folio.box;
  const before=await narrowFolioRight(numbered.c,folioTarget,folioExact,folioBounds);
  await closeCachedReader(numbered);
  const reopenedNumbered=await open('pure-folio.pdf',numbered.item);
  await reopenedNumbered.c.session.ready;
  const exact=reopenedNumbered.c.session.cache.get(folioTarget);
  const after=await narrowFolioRight(reopenedNumbered.c,folioTarget,exact,folioBounds);
  assert(before>=0 && Math.abs(after-before)<=1,'narrow Height Fit keeps the folio visible after reopen');
  await closeCachedReader(reopenedNumbered);
  await IOUtils.writeUTF8(numberedStore.file,JSON.stringify([folioTarget,...numberedBox.widthFitRaw])+'\n',
    {mode:'appendOrCreate'});
  const legacyNumbered=await open('pure-folio.pdf',numbered.item);
  await legacyNumbered.c.session.ready;
  const legacy=legacyNumbered.c.session.cache.get(folioTarget);
  assert(legacy?.widthFitRaw?.every((n,i)=>n===numberedBox.widthFitRaw[i]) &&
    legacy.raw[0]===0 && legacy.raw[2]===legacy.width,
    'legacy row preserves Width Fit coordinates and covers full paper width for Height Fit');
  assert(await narrowFolioRight(legacyNumbered.c,folioTarget,legacy,folioBounds)>=0,
    'narrow Height Fit protects the folio when reopening legacy rows');
  await closeCachedReader(legacyNumbered);
  const synthetic=await open('mixed-folio-score.pdf');
  // Without a current folio candidate, distant score pages are no longer
  // eagerly rendered; request this specific page for its independent geometry test.
  const mr=await synthetic.c.session.serial(()=>synthetic.c.session.read(5,0));
  assert(mr.boundsKind==='estimated' && mr.samplingRate<=.255,
    'music-theory surrogate uses one-in-four diagonal sampling');
  assert(mr.widthFitRaw && mr.widthFitRaw[0]>mr.raw[0]+25 &&
    mr.widthFitRaw[3]===mr.raw[3],
    'mixed page removes isolated left footer from width only, preserves chapter/footer height');
  synthetic.c.viewer.currentPageNumber=5;
  await until(()=>synthetic.c.page()===5,'visible synthetic page 5');
  // Native pagechanging/scroll events must finish before comparing two explicit fits.
  await sleep(500);
  await synthetic.c.request('width');
  const widthScale=synthetic.c.viewer.currentScale;
  const backup=mr.widthFitRaw;
  delete mr.widthFitRaw;
  await synthetic.c.request('width');
  assert(widthScale>synthetic.c.viewer.currentScale*1.08,
    'true Zotero width fit enlarges staff body after excluding isolated left folio');
  mr.widthFitRaw=backup;
  await synthetic.c.session.store.flush();
  const optimized=(await synthetic.c.session.store.load()).get(5);
  assert(optimized?.raw.every((n,i)=>n===mr.raw[i]) &&
    optimized.widthFitRaw?.every((n,i)=>n===backup[i]),
    'special Width Fit saves the full ink box alongside the narrower body box');
  synthetic.reader.close();
  await until(()=>synthetic.c.closed,'synthetic reader disposed');
  const reopenedScore=await open('mixed-folio-score.pdf');
  await reopenedScore.c.session.ready;
  const scoreBounds=reopenedScore.c.session.cache.get(5);
  assert(scoreBounds?.raw[0]===optimized.raw[0] &&
    scoreBounds.widthFitRaw?.[0]===optimized.widthFitRaw[0],
    'reopened score retains both the far-left folio and the width override');
  reopenedScore.c.viewer.currentPageNumber=5;
  await until(()=>reopenedScore.c.page()===5,'reopened score visible page');
  await sleep(500);
  await reopenedScore.c.request('width');
  assert(Math.abs(reopenedScore.c.viewer.currentScale/widthScale-1)<.015,
    'reopened Width Fit preserves original staff-body enlargement without rerendering');
  const years=await open('edge-year.pdf');
  await until(()=>years.c.prefetchedEpoch===years.c.epoch,'constant year validated or skipped');
  assert(years.c.session.folioPattern===null,'constant footer year is not excluded');
  const book=await open('asymmetric-book.pdf');
  await until(()=>book.c.prefetchedEpoch===book.c.epoch,'book immediate-neighbor prefetch');
  assert(book.c.session.metrics.folioSkipped>=1 &&
    [5,6,11,12,17,18].every(p=>!book.c.session.cache.has(p)),
    'graphic book detects nearby pages but skips all distant L1 samples');
  const store=book.c.session.store;
  assert(!!store?.file,'disk store has fingerprint path');
  await store.flush();
  assert(await IOUtils.exists(store.file),'absolute bound cache saved on disk');
  saved={file:store.file,initialSamples:book.c.session.metrics.analyzed.length,
    fingerprint:Array.from(book.c.app.pdfDocument.fingerprints, x => x == null ? null : String(x)),
    readerItemID:book.reader._itemID ?? book.reader.itemID ?? null,
    attachmentID:book.item.id};
  book.reader.close();
  await until(()=>book.c.closed,'reader disposed');
  const again=await open('asymmetric-book.pdf',book.item);
  await until(()=>again.c.prefetchedEpoch===again.c.epoch,'reopen immediate-neighbor cache');
  assert([1,2].every(p=>!again.c.session.metrics.analyzed.includes(p)),
    'reopen reuses persisted current and adjacent page boundaries');
  assert(again.c.session.metrics.cacheHits>=2,'reopen records current and neighbor cache hits');
  assert(again.c.session.cache.get(1)?.raw && again.c.session.cache.get(2)?.raw,
    'current and neighbor geometry retained');
  saved.reopenAnalyzed=again.c.session.metrics.analyzed.length;
  saved.reopenCacheHits=again.c.session.metrics.cacheHits;
  await finish({passed:true,details:saved});
 }catch(e){await finish({passed:false,error:String(e),stack:e.stack,details:saved});}
}
