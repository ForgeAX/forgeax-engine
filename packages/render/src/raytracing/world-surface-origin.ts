import type { WorldTraversal } from './world-traversal';

/** Select the launch offset in the traversal's own coordinate and bounds domain. */
export function worldSurfaceOriginWgsl(traversal: WorldTraversal): string {
  switch (traversal) {
    case 'global-sdf':
      return `
fn worldSurfaceOrigin(position: vec3f, normal: vec3f, fieldBias: f32) -> vec3f {
 let shortBias=min(fieldBias,max(1e-4,max(max(abs(position.x),abs(position.y)),abs(position.z))*1e-5));
 let count=grid.dimensionsCount.w;
 if(fieldBias<=shortBias || !worldBoundsValid(count)){return position+normal*fieldBias;}
 // A field-sized offset may leave the receiver and cross a second thin object.
 // Keep the ordinary field clearance inside a single enclosing receiver.
 let radius=grid.originSpacing.w*1.5;
 var cursor=vec4u(0u,0u,count,0u);
 if(length(normal)*fieldBias<=radius){cursor=worldBoundsCursor(position,count,radius);}
 let rows=worldBoundsCursorCount(cursor);
 var enclosed=false;
 for(var k=0u;k<rows;k++){
  let row=worldBoundsCursorRow(&cursor);
  if(sdfInstanceMask(row)==0u || !sdfInstanceValid(row)){continue;}
  let m=sdfInstanceAt(row);let b=worldBoundsAt(row);
  let p=(m.inverse*vec4f(position,1)).xyz;let n=(m.inverse*vec4f(normal,0)).xyz;
  let span=worldLocalBoundsInterval(p,n,b.lo.xyz,b.hi.xyz,shortBias,fieldBias);
  if(span.x>span.y){continue;}
  if(enclosed || !all(p>b.lo.xyz) || !all(p<b.hi.xyz)){return position+normal*shortBias;}
  enclosed=true;
 }
 return position + normal * fieldBias;
}
`;
    case 'ray-query':
      return `
// Match ray-raster-source/ray-path-tracer exact receiver precision. A field
// voxel clearance can skip a nearby triangle and change the first surface.
fn worldSurfaceOrigin(position: vec3f, normal: vec3f, fieldBias: f32) -> vec3f {
 let bias = max(1e-4, max(max(abs(position.x), abs(position.y)), abs(position.z)) * 1e-5);
 return position + normal * bias;
}
`;
  }
}
