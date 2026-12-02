import {deriveVertexLayoutProjection,withMeshAabb} from '@forgeax/engine/geometry';
import type {MeshAsset} from '@forgeax/engine/types';

// Split after packing so section-local tangents, UV seams and directed corners
// are identical to the source mesh.
export function sectionMesh(mesh:MeshAsset & {indices:Uint16Array|Uint32Array},first:number,end:number,base:number){
 const source=mesh.submeshes.slice(first,end);
 const vertexCount=source.reduce((total,section)=>total+section.vertexCount,0);
 const start=source[0]!.indexOffset;
 const last=source.at(-1)!;
 const stride=deriveVertexLayoutProjection(mesh.attributes).arrayStride/4;
 if(vertexCount>65536)throw new Error('Section group exceeds 16-bit indices');
 const indices=Uint16Array.from(mesh.indices.subarray(start,last.indexOffset+last.indexCount),index=>{
  const local=index-base;
  if(local<0||local>=vertexCount)throw new Error('Sections must have disjoint vertex ranges');
  return local;
 });
 const {aabb,...data}=mesh;
 return withMeshAabb({...data,vertices:mesh.vertices.slice(base*stride,(base+vertexCount)*stride),indices,
  materialSlots:source.map(s=>mesh.materialSlots[s.materialSlot!]!),
  submeshes:source.map((section,i)=>({...section,indexOffset:section.indexOffset-start,materialSlot:i}))});
}
