/** Shared conservative bounds query. This certifies an interval enclosure,
 * never a primitive intersection. Exact queries and march entry use one body. */
export const SDF_SURFACE_BOUNDS_TYPE_WGSL = `// A caller may prune only when certified=1; possible=1 is not a surface hit.
struct SdfSurfaceBounds { possible: u32, certified: u32, near: f32, far: f32 }

`;

export const SDF_SURFACE_SLAB_WGSL = `fn sdfSurfaceSlab(ray:SdfSurfaceRay,loBits:vec3u,hiBits:vec3u) -> SdfSurfaceBounds {
 let unknown=SdfSurfaceBounds(1u,0u,0,0);
 let range=sdfIntervalRaw(ray.tRange.x,ray.tRange.y);
 if(ray.valid!=1u || range.valid==0u){return unknown;}
 var near=range.lo;var far=range.hi;
 let origin=sdfIntervalVector(ray.originLo,ray.originHi);
 let direction=sdfIntervalVector(ray.directionLo,ray.directionHi);
 let boxBounds=sdfIntervalVector(loBits,hiBits);
 if(!sdfIntervalVectorValid(origin) || !sdfIntervalVectorValid(direction) || !sdfIntervalVectorValid(boxBounds)){return unknown;}
 for(var i=0u;i<3u;i++){
  let box=boxBounds.axis[i];let o=origin.axis[i];let d=direction.axis[i];
  if(d.lo==0 && d.hi==0){
   if(o.hi<box.lo || o.lo>box.hi){return SdfSurfaceBounds(0u,1u,near,far);}
   continue;
  }
  if(d.lo<=0 && d.hi>=0){return unknown;}
  // On a sign-stable direction interval, the two outer slab times are
  // monotone in the plane and origin. The numerator sign selects the divisor.
  if(max(abs(d.lo),abs(d.hi))>bitcast<f32>(0x7e800000u)){return unknown;}
  for(var side=0u;side<2u;side++){
   let upper=side!=0u;let highPlane=upper==(d.lo>0.0);
   let edge=select(box.lo,box.hi,highPlane);
   let coordinate=select(o.hi,o.lo,highPlane);
   var delta=sdfIntervalZero();
   if(edge!=coordinate){delta=sdfIntervalSumEndpoint(edge,-coordinate);}
   if(delta.valid==0u){return unknown;}
   let numerator=select(delta.lo,delta.hi,highPlane);
   let divisor=select(d.lo,d.hi,upper==(numerator<0.0));
   let time=sdfIntervalQuotientEndpoint(numerator,divisor);
   if(time.valid==0u){return unknown;}
   if(upper){far=min(far,time.hi);}else{near=max(near,time.lo);}
  }
  if(near>far){return SdfSurfaceBounds(0u,1u,near,far);}
 }
 return SdfSurfaceBounds(1u,1u,near,far);
}
`;
