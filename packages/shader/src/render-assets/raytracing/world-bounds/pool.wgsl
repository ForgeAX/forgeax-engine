
struct ObjectBounds { lo:vec4f, hi:vec4f, scale:vec4f }
fn worldBoundsWord(word:u32)->u32 {return bounds[word>>2u][word&3u];}
fn worldBoundsValid(count:u32)->bool {
 if(arrayLength(&bounds)<6u){return false;}
 let a=bounds[0];let b=bounds[1];let words=arrayLength(&bounds)*4u;
 return a.x==WORLD_BOUNDS_POOL_MAGIC&&a.y==WORLD_BOUNDS_POOL_VERSION&&a.z==count&&
  count<=a.w&&a.w<=1024u&&count<=arrayLength(&instances)&&b.x==6u&&b.y==max(1u,a.w)*3u&&b.z==1u&&
  (b.x+b.y)*4u<=words&&bounds[5].w==words&&words<=WORLD_BOUNDS_POOL_MAX_WORDS;
}
fn worldBoundsAt(row:u32)->ObjectBounds {
 let first=bounds[1].x+row*3u;
 return ObjectBounds(bitcast<vec4f>(bounds[first]),bitcast<vec4f>(bounds[first+1u]),bitcast<vec4f>(bounds[first+2u]));
}
fn worldBoundsIndexValid(count:u32,radius:f32)->bool {
 if(!worldBoundsValid(count)||bounds[1].w!=1u){return false;}
 let shape=bounds[2];let grid=bitcast<vec4f>(bounds[3]);let spans=bounds[4];let tail=bounds[5];
 if(any(shape.xyz<vec3u(1u))||any(shape.xyz>vec3u(32u))||bitcast<f32>(shape.w)!=radius||
  !all(abs(grid.xyz)<=vec3f(3.402823466e+38))||!(grid.w>0.0)||grid.w>3.402823466e+38){return false;}
 let cells=shape.x*shape.y*shape.z;let first=(bounds[1].x+bounds[1].y)*4u;
 if(any((vec4u(spans.x,spans.y,spans.w,tail.y)&vec4u(3u))!=vec4u(0u))){return false;}
 return spans.x>=first&&spans.x<=tail.w&&cells+1u<=tail.w-spans.x&&
  spans.y>=spans.x+cells+1u&&spans.y<=tail.w&&spans.z<=262144u&&spans.z<=tail.w-spans.y&&
  spans.w>=spans.y+spans.z&&spans.w<=tail.w&&tail.x<=128u&&tail.x<=tail.w-spans.w&&
  tail.y>=spans.w+tail.x&&tail.y<=tail.w&&tail.z<=count&&tail.z*2u<=tail.w-tail.y;
}
// x=0: full roster [y,z). x=1: remaining CSR [y,z), next oversized index w.
fn worldBoundsCursor(position:vec3f,count:u32,radius:f32)->vec4u {
 let scan=vec4u(0u,0u,count,0u);
 if(!worldBoundsIndexValid(count,radius)){return scan;}
 let dims=bounds[2].xyz;let grid=bitcast<vec4f>(bounds[3]);let q=(position-grid.xyz)/grid.w;
 // Outside the admitted index domain retains the complete original scan.
 if(!all(abs(q)<=vec3f(3.402823466e+38))||any(q<vec3f(0))||any(q>=vec3f(dims))){return scan;}
 let cell=vec3u(floor(q));let linear=(cell.z*dims.y+cell.y)*dims.x+cell.x;
 let start=worldBoundsWord(bounds[4].x+linear);let end=worldBoundsWord(bounds[4].x+linear+1u);
 if(start>end||end>bounds[4].z){return scan;}
 for(var k=0u;k<bounds[5].x;k++){if(worldBoundsWord(bounds[4].w+k)>=count){return scan;}}
 for(var k=start;k<end;k++){if(worldBoundsWord(bounds[4].y+k)>=count){return scan;}}
 return vec4u(1u,start,end,0u);
}
fn worldBoundsCursorCount(cursor:vec4u)->u32 {
 if(cursor.x==0u){return cursor.z-cursor.y;}
 return cursor.z-cursor.y+bounds[5].x-cursor.w;
}
fn worldBoundsCursorRow(cursor:ptr<function,vec4u>)->u32 {
 let current=*cursor;
 if(current.x==0u){(*cursor).y++;return current.y;}
 var extra=0xffffffffu;var regular=0xffffffffu;
 if(current.w<bounds[5].x){extra=worldBoundsWord(bounds[4].w+current.w);}
 if(current.y<current.z){regular=worldBoundsWord(bounds[4].y+current.y);}
 // Both streams are canonical-row sorted. Merge without changing tie order.
 if(extra<regular){(*cursor).w++;return extra;}
 (*cursor).y++;return regular;
}
fn worldBoundsRowForId(id:u32,count:u32,radius:f32)->u32 {
 if(!worldBoundsValid(count)){return 0xffffffffu;}
 if(worldBoundsIndexValid(count,radius)){
  var lo=0u;var hi=bounds[5].z;
  while(lo<hi){let mid=lo+(hi-lo)/2u;let key=worldBoundsWord(bounds[5].y+mid*2u);if(key<id){lo=mid+1u;}else{hi=mid;}}
  if(lo<bounds[5].z&&worldBoundsWord(bounds[5].y+lo*2u)==id){
   let row=worldBoundsWord(bounds[5].y+lo*2u+1u);
   if(row<count&&sdfInstanceWord(row,16u)==id){return row;}
  }
 }
 // Incomplete/malformed identity acceleration never hides a canonical instance.
 for(var i=0u;i<count;i++){if(sdfInstanceWord(i,16u)==id){return i;}}
 return 0xffffffffu;
}
