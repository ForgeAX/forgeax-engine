import {
  SDF_INTERVAL_OPERATIONS_WGSL,
  SDF_INTERVAL_RAY_TYPES_WGSL,
  SDF_SURFACE_AFFINE_LOCAL_RAY_WGSL,
} from './sdf-surface-interval-wgsl';
import { SDF_SURFACE_BOUNDS_TYPE_WGSL, SDF_SURFACE_SLAB_WGSL } from './sdf-surface-slab-wgsl';

/** Complete conservative primitive query module. The march foundation consumes
 * the same arithmetic directly, without this triangle/slab query fragment. */
export const SDF_SURFACE_INTERSECTION_WGSL: string =
  SDF_INTERVAL_RAY_TYPES_WGSL +
  `// state: clear=0, hit=1, uncertain=2. Only hit certifies a primitive intersection.
struct SdfSurfaceIntersection { state: u32, tLower: f32, tUpper: f32, frontFace: u32 }
` +
  SDF_SURFACE_BOUNDS_TYPE_WGSL +
  SDF_INTERVAL_OPERATIONS_WGSL +
  `fn sdfSurfaceTriangleTighten(a:SdfRealInterval,b:SdfRealInterval) -> SdfRealInterval {
 if(a.valid==0u || b.valid==0u){return sdfIntervalInvalid();}
 let lo=max(a.lo,b.lo);let hi=min(a.hi,b.hi);
 if(lo>hi){return sdfIntervalInvalid();}
 return SdfRealInterval(lo,hi,1u);
}
// Test exact coordinate symmetries in primitive space. If both edge vertices,
 // the ray origin and its direction satisfy x=y (or x=-y), the ray intersects
 // the triangle on that edge's line. The nonzero determinant excludes coplanarity.
fn sdfSurfaceSignedEqual(x:u32,y:u32,sign:u32)->bool {
 return (x^y)==sign || ((x|y)&0x7fffffffu)==0u;
}
fn sdfSurfaceProjectedEdge(ray:SdfSurfaceRay,a:vec3u,b:vec3u)->bool {
 for(var i=0u;i<3u;i++){
  let j=(i+1u)%3u;
  if(!sdfSurfaceSignedEqual(ray.originLo[i],ray.originHi[i],0u) || !sdfSurfaceSignedEqual(ray.originLo[j],ray.originHi[j],0u) ||
     !sdfSurfaceSignedEqual(ray.directionLo[i],ray.directionHi[i],0u) || !sdfSurfaceSignedEqual(ray.directionLo[j],ray.directionHi[j],0u)){continue;}
  for(var sign=0u;sign<2u;sign++){
   let flip=sign<<31u;
   if(sdfSurfaceSignedEqual(a[i],a[j],flip) && sdfSurfaceSignedEqual(b[i],b[j],flip) &&
      sdfSurfaceSignedEqual(ray.originLo[i],ray.originLo[j],flip) &&
      sdfSurfaceSignedEqual(ray.directionLo[i],ray.directionLo[j],flip)){return true;}
  }
 }
 return false;
}
fn sdfSurfaceTriangle(ray:SdfSurfaceRay,aBits:vec3u,bBits:vec3u,cBits:vec3u) -> SdfSurfaceIntersection {
 let unknown=SdfSurfaceIntersection(2u,0,0,0u);
 let range=sdfIntervalRaw(ray.tRange.x,ray.tRange.y);
 if(ray.valid!=1u || range.valid==0u){return unknown;}
 let o=sdfIntervalVector(ray.originLo,ray.originHi);
 let d=sdfIntervalVector(ray.directionLo,ray.directionHi);
 let a=sdfIntervalVector(aBits,aBits);
 let e1=sdfIntervalVectorSubtract(sdfIntervalVector(bBits,bBits),a);
 let e2=sdfIntervalVectorSubtract(sdfIntervalVector(cBits,cBits),a);
 let p=sdfIntervalCross(d,e2);var det=sdfIntervalDot(e1,p);
 if(det.valid==0u || (det.lo<=0 && det.hi>=0)){return unknown;}
 let s=sdfIntervalVectorSubtract(o,a);let q=sdfIntervalCross(s,e1);
 // Evaluate the three barycentric/time numerators with one interval dot kernel.
 var numerators:array<SdfRealInterval,3>;
 for(var i=0u;i<3u;i++){
  var lhs=s;var rhs=p;
  if(i!=0u){rhs=q;if(i==1u){lhs=d;}else{lhs=e2;}}
  numerators[i]=sdfIntervalDot(lhs,rhs);
 }
 var u=numerators[0];var v=numerators[1];var t=numerators[2];
 let frontFace=select(0u,1u,det.lo>0);
 if(det.hi<0){det=sdfIntervalNegate(det);u=sdfIntervalNegate(u);v=sdfIntervalNegate(v);t=sdfIntervalNegate(t);}
 let sum=sdfIntervalAdd(u,v);
 if(u.valid==0u || v.valid==0u || t.valid==0u || sum.valid==0u){return unknown;}
 if(u.hi<0 || v.hi<0 || sum.lo>det.hi){return SdfSurfaceIntersection(0u,0,0,frontFace);}
 let time=sdfIntervalDivide(t,det);
 if(time.valid==0u){return unknown;}
 if(time.hi<range.lo || time.lo>range.hi){return SdfSurfaceIntersection(0u,0,0,frontFace);}
 let lo=max(time.lo,range.lo);let hi=min(time.hi,range.hi);
 if(u.lo>=0 && v.lo>=0 && sum.hi<=det.lo && time.lo>=range.lo && time.hi<=range.hi){
  return SdfSurfaceIntersection(1u,lo,hi,frontFace);
 }
 // Only refine the unresolved path. The cyclic W numerator retains the shared
 // origin dependence lost by adding independently bounded U and V.
 let b=sdfIntervalVector(bBits,bBits);let c=sdfIntervalVector(cBits,cBits);
 // Each refinement is a scalar triple product in the same operand order as
 // its independent interval certificate. Share the native cross/dot body.
 var affine:array<SdfRealInterval,3>;
 for(var i=0u;i<3u;i++){
  var lhs=s;var first=e1;var second=d;
  if(i==1u){second=e2;}
  if(i==2u){lhs=sdfIntervalVectorSubtract(b,o);first=d;second=sdfIntervalVectorSubtract(c,b);}
  let value=sdfIntervalDot(lhs,sdfIntervalCross(first,second));
  if(frontFace==0u){affine[i]=sdfIntervalNegate(value);}else{affine[i]=value;}
 }
 let affineV=affine[0];let affineT=affine[1];let affineW=affine[2];
 var refinedV=sdfSurfaceTriangleTighten(v,affineV);
 let refinedT=sdfSurfaceTriangleTighten(t,affineT);
 var refinedW=sdfSurfaceTriangleTighten(sdfIntervalSubtract(det,sum),affineW);
 var bounds=array<SdfRealInterval,3>(u,refinedV,refinedW);
 let starts=array<vec3u,3>(aBits,aBits,bBits);let ends=array<vec3u,3>(cBits,bBits,cBits);
 for(var edge=0u;edge<3u;edge++){
  let bound=bounds[edge];
  if(bound.valid==1u && bound.lo<0.0 && bound.hi>=0.0 && sdfSurfaceProjectedEdge(ray,starts[edge],ends[edge])){
   bounds[edge]=sdfIntervalZero();
  }
 }
 u=bounds[0];refinedV=bounds[1];refinedW=bounds[2];
 let refinedTime=sdfIntervalDivide(refinedT,det);
 if(refinedV.valid==1u && refinedW.valid==1u && refinedTime.valid==1u){
  if(refinedV.hi<0 || refinedW.hi<0 || refinedTime.hi<range.lo || refinedTime.lo>range.hi){
   return SdfSurfaceIntersection(0u,0,0,frontFace);
  }
  if(u.lo>=0 && refinedV.lo>=0 && refinedW.lo>=0 &&
     refinedTime.lo>=range.lo && refinedTime.hi<=range.hi){
   return SdfSurfaceIntersection(1u,refinedTime.lo,refinedTime.hi,frontFace);
  }
 }
 return SdfSurfaceIntersection(2u,lo,hi,frontFace);
}
` +
  SDF_SURFACE_SLAB_WGSL;

/** Complete raw-affine exact module; consumers must not append the primitive again. */
export const SDF_SURFACE_LOCAL_RAY_WGSL: string =
  SDF_SURFACE_INTERSECTION_WGSL + SDF_SURFACE_AFFINE_LOCAL_RAY_WGSL;
