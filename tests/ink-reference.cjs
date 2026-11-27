"use strict";

// Full-pixel reference for detector comparisons. Shipped code uses sparse sampling.
function inkBox({ width, height, data }) {
  const color = (x,y) => {
    const i=(y*width+x)*4;
    return Math.min(data[i],data[i+1],data[i+2]);
  };
  const corners=[[0,0],[width-1,0],[0,height-1],[width-1,height-1]];
  if (corners.some(([x,y])=>color(x,y)<240))
    return {box:null,quality:"fallback",reason:"background"};
  let left=width,top=height,right=-1,bottom=-1,count=0;
  for (let y=0;y<height;y++) for (let x=0;x<width;x++) {
    const i=(y*width+x)*4;
    if (data[i+3]>32 && Math.min(data[i],data[i+1],data[i+2])<235) {
      left=Math.min(left,x); right=Math.max(right,x);
      top=Math.min(top,y); bottom=Math.max(bottom,y); count++;
    }
  }
  if (right<0) return {box:null,quality:"fallback",reason:"blank"};
  if (count/(width*height)>0.6) return {box:null,quality:"fallback",reason:"dense-background"};
  return {box:[Math.max(0,left-1),Math.max(0,top-1),Math.min(width,right+2),Math.min(height,bottom+2)],
    quality:"reliable"};
}

module.exports={inkBox};
