const { test } = require('node:test');
const assert = require('node:assert/strict');
const C = require('../src/core.js');
const diagnosticSession=(count,detect)=>new C.Session(count,detect,{diagnostics:true});
const record = (raw=[20,40,120,180],rotation=0) => ({raw,width:200,height:220,rotation,quality:'reliable',version:1});
test('L1 samples exactly three adjacent odd/even pairs and deduplicates short documents',()=>{
  assert.deepEqual(C.samples(24),[5,6,11,12,17,18]);
  assert.deepEqual(C.samples(1),[1]);
  assert.deepEqual(C.samples(2),[1,2]);
});
test('L2 prefetches only immediate adjacent pages, reading direction first',()=>{
  assert.deepEqual(C.neighbors(8,24),[8,9,7]);
  assert.deepEqual(C.neighbors(8,24,-1),[8,7,9]);
  assert.deepEqual(C.neighbors(1,2),[1,2]);
  assert.deepEqual(C.neighbors(24,24),[24,23]);
});
test('fixed safety is applied once to a copy and clamped at physical page edges',()=>{
  const raw=[3,40,198,180];
  assert.deepEqual(C.safeBox(raw,200,220),[0,24,200,196]);
  assert.deepEqual(raw,[3,40,198,180]);
});
test('L3 compares cumulative ideal changes to the last actually applied anchor',()=>{
  let actual=1,anchor=1;
  const outputs=[];
  for(const target of [1,1.04,1.08,1.12]) {
    const r=record([0,0,84,200]); // 16-unit safety yields width 100
    const decision=C.scaleDecision(r,'width',{width:100*target,height:220},actual,anchor);
    if(decision.change) anchor=actual=decision.scale;
    outputs.push(actual);
  }
  assert.deepEqual(outputs,[1,1,1.08,1.08]);
});
test('dead zone yields to safety, explicit commands, and height axis',()=>{
  const r=record();
  const vp={width:132,height:172};
  assert.equal(C.scaleDecision(r,'width',vp,1.02,1.02).scale,1);
  assert.equal(C.scaleDecision(r,'width',{width:120,height:156},1,1,true).change,true);
  assert.equal(C.scaleDecision(r,'height',{width:40,height:344},1,1).scale,344/150);
});
test('primary page chooses visible area and keeps the previous page on a close tie',()=>{
  assert.equal(C.primaryPage([{id:2,area:100},{id:3,area:98}],3,1),3);
  assert.equal(C.primaryPage([{id:2,area:100},{id:3,area:50}],3,1),2);
});
test('text bounding includes footnotes and page numbers with rotated glyphs',()=>{
  const content={styles:{f:{ascent:0.8,descent:-0.2}},items:[
    {str:'Body',fontName:'f',width:60,transform:[10,0,0,10,30,100]},
    {str:'1',fontName:'f',width:5,transform:[5,0,0,5,130,10]}
  ]};
  const b=C.textBox(content,{transform:[1,0,0,-1,0,220],scale:1,width:200,height:220});
  assert.deepEqual(b,[30,112,135,211]);
  const rotated=C.textBox(content,{transform:[0,1,1,0,0,0],scale:1,width:220,height:200});
  assert.deepEqual(rotated,[9,30,108,135]);
});
test('visible page precedes local prefetch and detection reuses the cached result',async()=>{
  const analyzed=[]; let active=0,peak=0;
  const session=diagnosticSession(24,async p=>{
    active++; peak=Math.max(peak,active); analyzed.push(p);
    await new Promise(r=>setTimeout(r,1)); active--; return record();
  });
  const visible=session.visible(8,0);
  const background=session.local(8,0,()=>true,()=>{});
  await Promise.all([visible,background]);
  assert.equal(peak,1);
  assert.deepEqual(analyzed,[8,9,7]);
  assert.equal(session.cache.size,3);
  await session.local(8,0,()=>true,()=>{});
  assert.equal(analyzed.length,3);
  session.close();
});
test('two-page prefetch tracks useful visits and never renders distant pages',async()=>{
  const session=diagnosticSession(24,async()=>record());
  session.visit(8,0);
  await session.local(8,0,()=>true,()=>{},-1);
  assert.deepEqual(session.metrics.analyzed.slice(0,3),[8,7,9]);
  assert.equal(session.metrics.prefetchedRenders,2);
  assert.equal(session.metrics.distinctVisits,1);
  session.visit(7,0);
  session.visit(7,0);
  session.visit(9,90);
  assert.equal(session.metrics.prefetchHits,1,'rotation mismatch does not count as a usable prefetch');
  assert.equal(session.metrics.distinctVisits,3);
  assert.equal(session.metrics.peakConcurrent,1);
  session.close();
});
test('foreground Fit overtakes pending neighbors without parallel rendering',async()=>{
  let release,signal;
  const entered=new Promise(r=>signal=r);
  const analyzed=[];
  const session=diagnosticSession(24,async p=>{
    analyzed.push(p);
    if(p===5 && !release) await new Promise(r=>{release=r;signal();});
    return record();
  });
  const background=session.local(5,0,()=>true,()=>{});
  await entered;
  const foreground=session.visible(8,0);
  release();
  await foreground;
  assert.deepEqual(analyzed.slice(0,2),[5,8]);
  await background;
  assert.equal(session.metrics.peakConcurrent,1);
  session.close();
});
test('waiting idle work releases the detector queue to an uncached visible page',async()=>{
  const session=diagnosticSession(24,async()=>record());
  let entered,release,valid=true;
  const waiting=new Promise(resolve=>{entered=resolve;});
  const held=new Promise(resolve=>{release=resolve;});
  session.waitForQuiet=()=>{entered();return held;};
  const local=session.local(8,0,()=>valid,()=>{});
  await waiting;
  valid=false;
  const visible=session.visible(12,0);
  try {
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(session.metrics.analyzed,[12]);
  } finally {
    release(false);
    await Promise.all([local,visible]);
    session.close();
  }
});
test('folio model can refine the visible width once after lazy representative samples',async()=>{
  const session=diagnosticSession(24,async p=>({
    ...record([16,30,185,205]),fastPath:true,
    folio:{ordinal:p+50,edge:'bottom',box:[5,205,12,215],body:[35,30,155,190]}
  }));
  const callbacks=[];
  await session.local(8,0,()=>true,(r,afterL1=false)=>{
    callbacks.push({afterL1,matched:!!C.fitPageRecord(r,session.folioPattern,8).folioExcluded});
  });
  assert.deepEqual(callbacks,[{afterL1:false,matched:false},{afterL1:true,matched:true}]);
  session.close();
});
test('graphic pages skip all distant sampling and repeated visits remain cached',async()=>{
  const session=diagnosticSession(24,async()=>record());
  await session.local(8,0,()=>true,()=>{});
  assert.deepEqual(session.metrics.analyzed,[8,9,7]);
  assert.equal(session.metrics.folioSkipped,1);
  await session.local(8,0,()=>true,()=>{});
  assert.deepEqual(session.metrics.analyzed,[8,9,7]);
  assert.equal(session.metrics.folioValidationRenders,0);
  session.close();
});
test('constant footer numbers never trigger a false book-wide folio pattern',async()=>{
  const session=diagnosticSession(24,async p=>({
    ...record(),fastPath:true,
    folio:{ordinal:2026,edge:'bottom',box:[5,205,12,215],body:[35,30,155,190]}
  }));
  await session.local(8,0,()=>true,()=>{});
  assert.equal(session.folioPattern,null);
  assert.equal(session.folioAttempts.has('8:0'),true);
  const count=session.metrics.analyzed.length;
  await session.local(8,0,()=>true,()=>{});
  assert.equal(session.metrics.analyzed.length,count,'repeated failed folio validation must reuse cache');
  session.close();
});
test('interrupted folio verification defers remaining distant scans and can resume',async()=>{
  let valid=true;
  const session=diagnosticSession(24,async p=>{
    if(p===5)valid=false;
    return {...record(),fastPath:true,
      folio:{ordinal:p+50,edge:'bottom',box:[5,205,12,215],body:[35,30,155,190]}};
  });
  await session.local(8,0,()=>valid,()=>{});
  assert.deepEqual(session.metrics.analyzed,[8,9,7,5]);
  assert.equal(session.folioPattern,null);
  valid=true;
  await session.local(8,0,()=>valid,()=>{});
  assert.ok(session.folioPattern,'resumed validation confirms consistent folio');
  assert.ok(!session.metrics.analyzed.includes(6),
    'resumed validation reuses the fourth cached sample without further rendering');
  assert.ok(!session.metrics.analyzed.includes(11),'four supporting pages suffice');
  session.close();
});
test('stale queue work is dropped while the in-flight result can be safely cached',async()=>{
  const session=diagnosticSession(24,async()=>record());
  let valid=true,callback=0;
  session.detect=async()=>{valid=false;return record();};
  await session.local(8,0,()=>valid,()=>callback++);
  assert.equal(callback,0); assert.equal(session.cache.has(8),true); assert.equal(session.cache.has(9),false);
  session.close();
});
test('rotation invalidates exact-page cache without applying padding twice',async()=>{
  const session=diagnosticSession(1,async(p,r)=>record(undefined,r||0));
  await session.visible(1,0);
  await session.serial(()=>session.read(1,90));
  assert.equal(session.cache.get(1).rotation,90);
  assert.deepEqual(session.metrics.analyzed,[1,1]);
  session.close();
});
test('reversible hooks restore inherited methods and own descriptors exactly',()=>{
  const fn=()=>3,proto={fn},obj=Object.create(proto);
  const undo=C.hook(obj,'fn',()=>4);
  assert.equal(obj.fn(),4);undo(); assert.equal(obj.fn,fn);assert.equal(Object.hasOwn(obj,'fn'),false);
  Object.defineProperty(obj,'fn',{configurable:true,writable:false,value:fn});
  const descriptor=Object.getOwnPropertyDescriptor(obj,'fn');
  const restore=C.hook(obj,'fn',()=>5);restore();
  assert.deepEqual(Object.getOwnPropertyDescriptor(obj,'fn'),descriptor);
});
test('restoration does not overwrite another extension installed after ours',()=>{
  const obj={fn:()=>1};const undo=C.hook(obj,'fn',()=>2);const later=()=>3;obj.fn=later;undo();assert.equal(obj.fn,later);
});

test('neighbor prefetch waits for scrolling activity to settle',async()=>{
  const analyzed=[];
  let firstStarted,release;
  const started=new Promise(r=>firstStarted=r);
  const block=new Promise(r=>release=r);
  const session=diagnosticSession(24,async p=>{
    analyzed.push(p);
    if(analyzed.length===1){firstStarted();await block;}
    return record();
  });
  const work=session.local(8,0,()=>true,()=>{});
  await started;
  session.noteActivity();
  release();
  await new Promise(r=>setTimeout(r,110));
  assert.deepEqual(analyzed,[8]);
  await work;
  assert.deepEqual(analyzed,[8,9,7]);
  session.close();
});

test('explicit Fit releases the idle cooldown without changing neighbor order',async()=>{
  const started=Date.now(), analyzed=[];
  const session=diagnosticSession(24,async p=>{analyzed.push(p);return record();});
  session.noteActivity();
  const pending=session.local(8,0,()=>true,()=>{});
  await new Promise(r=>setTimeout(r,20));
  session.allowExplicitRequest();
  await pending;
  assert.ok(Date.now()-started<400,'explicit user action must not wait for full scroll cooldown');
  assert.deepEqual(analyzed,[8,9,7]);
  session.close();
});

test('visible-ink calibration detects real-book text-width inflation without changing ordinary text',()=>{
  assert.equal(C.textNeedsInkCalibration([64,58,432,657],432),true);
  assert.equal(C.textNeedsInkCalibration([65,58,413.6,657],432),true);
  assert.equal(C.textNeedsInkCalibration([80,100,340,600],432),false);
  assert.equal(C.textNeedsInkCalibration([60,100,360,600],600),false);
  const printed=[65,58,366,657],inflated=[64,58,432,657];
  assert.deepEqual(C.reconcileTextInk(inflated,printed,432,true,{left:true,right:true}),[64,58,366,657]);
  assert.deepEqual(C.reconcileTextInk(inflated,printed,432,true,{left:false,right:false}),[64,58,432,657]);
  assert.deepEqual(C.reconcileTextInk(inflated,printed,432,false),[64,58,432,657]);
  assert.deepEqual(C.safeBox(C.reconcileTextInk(inflated,printed,432,true,{left:true,right:true}),432,688),
    [48,42,382,673]);
});
test('ink calibration never shrinks a trustworthy or missing graphic boundary',()=>{
  const text=[66,58,365,657],raster=[60,51,420,662];
  assert.deepEqual(C.reconcileTextInk(text,raster,432,true,{left:true,right:true}),[60,51,420,662]);
  assert.deepEqual(C.reconcileTextInk(text,null,432,true,{left:true,right:true}),text);
  assert.deepEqual(C.reconcileTextInk(null,raster,432,true,{left:true,right:true}),raster);
});

test('spread fit uses the taller combined vertical bounds and the native fixed gap',()=>{
 const bounds={left:0,right:420,top:0,bottom:250,gap:20};
 const d=C.spreadScaleDecision(bounds,{width:220,height:500},1,1,true);
 assert.ok(Math.abs(d.scale-198/400)<1e-10,'fixed page gap is not magnified');
 const h=C.spreadScaleDecision(bounds,{width:1000,height:200},1,1,true);
 assert.ok(Math.abs(h.scale-198/250)<1e-10,'vertical extrema determine height');
});
test('spread fit shrinks for 1% horizontal clipping despite 5% dead zone',()=>{
 const d=C.spreadScaleDecision({left:0,right:605,top:0,bottom:300,gap:0},
   {width:600,height:800},1,1);
 assert.equal(d.change,true);
 assert.ok(d.scale<1 && d.scale>0.98);
 const fit=C.spreadScaleDecision({left:0,right:300,top:0,bottom:200,gap:0},
   {width:310,height:210},1,1);
 assert.equal(fit.change,false,'small safe enlargement remains inside dead zone');
});
