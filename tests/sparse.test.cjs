"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const C=require("../src/core.js");
const {inkBox}=require("./ink-reference.cjs");
function image(w=600,h=800){
  const d=new Uint8ClampedArray(w*h*4);d.fill(255);
  const plot=(x,y,r=0)=>{
    for(let dy=-r;dy<=r;dy++)for(let dx=-r;dx<=r;dx++){
      if(x+dx<0||y+dy<0||x+dx>=w||y+dy>=h)continue;
      const i=((y+dy)*w+x+dx)*4;d[i]=d[i+1]=d[i+2]=0;
    }
  };
  const rect=(x,y,ww,hh)=>{for(let j=y;j<y+hh;j++)for(let i=x;i<x+ww;i++)plot(i,j)};
  return {width:w,height:h,data:d,plot,rect};
}
test("sparse diagonal rows visit about a quarter, report estimated not verified",()=>{
  const im=image();im.rect(120,110,330,500);
  const s=C.sparseInkBox(im),full=inkBox(im);
  assert.equal(s.quality,"estimated");assert.ok(s.visited/(600*800)>.245&&s.visited/(600*800)<.255);
  assert.ok(s.box.every((n,i)=>Math.abs(n-full.box[i])<=4));
  assert.equal(s.inkByRow.length,800);
});
test("long horizontal and vertical hairlines are detected with slanted phase",()=>{
  const im=image(127,111);
  for(let x=15;x<120;x++)im.plot(x,45);
  for(let y=7;y<103;y++)im.plot(64,y);
  const s=C.sparseInkBox(im);
  assert.equal(s.quality,"estimated");
  assert.ok(s.box[0]<=16&&s.box[2]>=119);
  assert.ok(s.box[1]<=7&&s.box[3]>=102);
});
test("phase switching breaks constant diagonal alias, but does not assert perfect coverage",()=>{
  const im=image(128,128);
  for(let y=4;y<125;y++)im.plot(y+2,y);
  const s=C.sparseInkBox(im,4,16);
  assert.equal(s.quality,"estimated");
  assert.ok(s.hits>=10);
});
test("blank, isolated dirty corner and truly dark page fail conservatively",()=>{
  const blank=image(90,100);
  assert.equal(C.sparseInkBox(blank).quality,"fallback");
  blank.plot(0,0);
  assert.equal(C.sparseInkBox(blank).reason,"blank-or-missed");
  const dense=image(90,100);dense.rect(1,1,88,98);
  assert.equal(C.sparseInkBox(dense).reason,"dense-background");
});
test("white scanned page with a black scanner-bed bar and edge streak keeps central body",()=>{
  const im=image(360,560);
  for(let y=68;y<524;y+=15) im.rect(64,y,239,6);
  im.rect(0,0,360,7); // exposed black scanner edge
  im.rect(358,0,2,560); // scanning shadow at right edge
  const ink=C.sparseInkBox(im);
  assert.equal(ink.quality,"estimated");
  assert.equal(ink.rimSuppressed,true);
  assert.ok(ink.box[0]>=57&&ink.box[2]<=310);
  assert.ok(ink.box[1]>=57&&ink.box[3]<=540);
  assert.ok(ink.visited/(360*560)>.245);
  const textOCR=[0,0,360,560];
  const corrected=C.reconcileTextInk(textOCR,ink.box,360,false,null,true,560);
  assert.deepEqual(corrected,ink.box,'OCR overhang must not reintroduce scanner dirt');
});
test("sparse border filtering does not discard a real full-bleed frame without central support",()=>{
  const im=image(360,560);
  for(let x=0;x<360;x++) {im.plot(x,0);im.plot(x,559);}
  for(let y=0;y<560;y++) {im.plot(0,y);im.plot(359,y);}
  const ink=C.sparseInkBox(im);
  assert.equal(ink.quality,"estimated");
  assert.equal(ink.rimSuppressed,false);
  assert.ok(ink.box[0]<=1&&ink.box[2]>=358);
});
test("stride=3 and odd width keep requested sampling density",()=>{
  const im=image(101,105);im.rect(25,20,60,60);
  const s=C.sparseInkBox(im,3,16);
  assert.equal(s.stride,3);
  assert.ok(s.visited/(101*105)>.32&&s.visited/(101*105)<.35);
});
module.exports={image};

test("left footer folio is excluded from width but chapter footer remains in height",()=>{
  const im=image();
  for(let y=104;y<654;y+=15)im.rect(128,y,340,7);
  im.rect(37,751,14,13);    // independent p.76
  im.rect(235,752,95,13);   // Chapter 4 stays vertically visible
  const samples=C.sparseInkBox(im);
  const result=C.sparseBodyWidth(samples,im.width,im.height);
  assert.equal(result.reason,"isolated-marginal-protrusion");
  assert.ok(result.box[0]>120&&result.box[0]<150);
  assert.equal(result.box[3],samples.box[3]);
  assert.ok(result.confidence>=.8);
});
test("right footer folio is independently rejected from Width Fit",()=>{
  const im=image();
  for(let y=105;y<652;y+=15)im.rect(108,y,315,7);
  im.rect(540,754,17,11);
  const s=C.sparseInkBox(im);
  const b=C.sparseBodyWidth(s,600,800);
  assert.equal(b.excludedRight,true);
  assert.ok(b.box[2]<450);
});
test("wide chart near footer is not rejected as tiny folio",()=>{
  const im=image();
  for(let y=110;y<650;y+=15)im.rect(120,y,315,7);
  im.rect(30,747,530,35);
  const b=C.sparseBodyWidth(C.sparseInkBox(im),600,800);
  assert.equal(b.box,null);
});
test("Width Fit keeps 16pt safety and Height Fit adds 5pt vertical gutter",()=>{
  const r={raw:[30,70,540,770],widthFitRaw:[120,70,445,770],width:600,height:800};
  assert.equal(C.SAFETY,16);
  assert.deepEqual(C.scaleDecision(r,"width",{width:357,height:900},1,1,true).safe,[104,54,461,786]);
  assert.deepEqual(C.scaleDecision(r,"height",{width:900,height:732},1,1,true).safe,[14,65,556,775]);
});

test("quarter-density diagonal sample is sufficient to calibrate a distributed right text edge",()=>{
  const im=image(432,688);
  for(let y=85;y<590;y+=14)im.rect(66,y,300,8);
  const ink=C.sparseInkBox(im);
  assert.equal(ink.quality,"estimated");
  assert.ok(ink.visited/(432*688)>.245 && ink.visited/(432*688)<.255);
  const support=C.sparseEdgeSupport(ink,432,688);
  assert.equal(support.right,true);
  assert.equal(support.left,true);
  assert.ok(support.rightBands>=3 && support.rightRows>=8);
  const corrected=C.reconcileTextInk([64,58,432,657],ink.box,432,true,support);
  assert.ok(corrected[2]>=360 && corrected[2]<=370);
  assert.ok(corrected[2]<380);
});
test("lonely peripheral pixel cannot authorize removing text geometry",()=>{
  const im=image(432,688);
  im.rect(80,85,200,6);
  im.rect(65,540,2,3);
  const ink=C.sparseInkBox(im);
  const support=C.sparseEdgeSupport(ink,432,688);
  assert.equal(support.right,false);
  assert.deepEqual(C.reconcileTextInk([64,58,432,657],ink.box,432,true,support),
    [Math.min(64,ink.box[0]),Math.min(58,ink.box[1]),432,Math.max(657,ink.box[3])]);
});
