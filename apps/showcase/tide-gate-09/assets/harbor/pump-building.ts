import {meshAttributeChannels} from '@forgeax/engine/geometry';
import type {AssetGuid,MeshAsset} from '@forgeax/engine/types';
import {lettering} from './port-fittings.ts';
import {springBearing} from './spring-bearing.ts';
import type {KitShape,RawKitShape} from './kit.ts';
import {Kit} from './kit.ts';
import {nurseryBays} from './nursery.ts';
import {castingRadius} from './pump-model.ts';

interface ExtractedCasting extends RawKitShape {
 readonly remap: Map<number, number>;
 readonly attributes: {
  readonly position: number[];
  readonly normal: number[];
  readonly uv: number[];
 };
 readonly indices: number[];
}

const centers=[-18,-14,-10,-6,0,5.3,10];
const cuts=centers.slice(1).map((v,i)=>(v+centers[i])*.5);
function extractCastings(mesh: MeshAsset): ExtractedCasting[]{
 const {position,normal,uv}=meshAttributeChannels(mesh);
 const pos=position as ArrayLike<number>;
 const norm=normal as ArrayLike<number>;
 const tex=uv as ArrayLike<number>;
 const indices=mesh.indices!;
 const sources: ExtractedCasting[]=centers.map(()=>({remap:new Map<number, number>(),attributes:{position:[],normal:[],uv:[]},indices:[]}));
 for(let i=0;i<indices.length;i+=3){
  const x=pos[3*indices[i]];
  let kind=0;while(kind<cuts.length&&x>cuts[kind])kind++;
  const source=sources[kind];
  for(let j=0;j<3;j++){
   const v=indices[i+j];let id=source.remap.get(v);
   if(id===undefined){
    id=source.attributes.position.length/3;source.remap.set(v,id);
    source.attributes.position.push(pos[v*3]-centers[kind],pos[v*3+1]-(kind===5?1.32:0),pos[v*3+2]);
    source.attributes.normal.push(norm[v*3],norm[v*3+1],norm[v*3+2]);
    source.attributes.uv.push(tex[v*2],tex[v*2+1]);
   }
   source.indices.push(id);
  }
 }
 return sources;
}

export function pumpBuilding(low: MeshAsset,material: AssetGuid,far=false): MeshAsset{
 const [plain,studded,painted,pier,key,door,lantern]=extractCastings(low);
 const kit=new Kit(),span=new Kit(),slot='pump-atlas',materials: Record<string, AssetGuid>={[slot]:material};
 for(let j=3;j<=13;j++){
  const theta=(1-(j+.5)/17)*Math.PI;
  const block=j%5===2?painted:j%3===1?studded:plain;
  span.add(slot,block,[castingRadius*Math.cos(theta),1.49+castingRadius*Math.sin(theta),0],[1,1,1],[0,0,theta-Math.PI/2]);
 }
 span.add(slot,key,[0,0,0]);
 const arch=span.finish(materials);
 function place(shape: KitShape,angle: number,bays: number,rx: number,rz: number,y: number,width: number,depth: number,section=slot): void{
  const delta=Math.PI/bays;
  const left=[rx*Math.cos(angle-delta),rz*Math.sin(angle-delta)],right=[rx*Math.cos(angle+delta),rz*Math.sin(angle+delta)];
  const dx=left[0]-right[0],dz=left[1]-right[1],len=Math.hypot(dx,dz),nx=-dz/len,nz=dx/len;
  kit.add(section,shape,[(left[0]+right[0])*.5+depth*nx,y,(left[1]+right[1])*.5+depth*nz],[len/width,1,1],[0,Math.atan2(nx,nz),0]);
 }
 const markings=new Kit();
 lettering(markings,'P 09',0,1.665,.323,.058,'porcelain');
 for(const side of [-1,1]){
  const points: readonly (readonly [number, number, number])[]=[[.24,1.78,.292],[.29,1.93,.325],[.35,2.09,.37],[.43,2.28,.403],[.46,2.38,.42]];
  for(let i=1;i<points.length;i++){
   const at=([x,y,z]: readonly [number, number, number]): [number, number, number]=>[side*x,y,z];
   markings.pipe('verdigris',at(points[i-1]),at(points[i]),.023);
  }
 }
 const badge=markings.finish();
 for(let n=0;n<12;n++){
  const joint=n*Math.PI/6,angle=joint+Math.PI/12;
  if(n!==3)place(arch,angle,12,13.16,8.04,.05,2*castingRadius,.12);
  // Each radial spring receives its two neighbouring spans on one bearing.
  const nx=Math.cos(joint)/13.16,nz=Math.sin(joint)/8.04,norm=Math.hypot(nx,nz);
  const chordScale=2*Math.sin(Math.PI/12)*Math.hypot(13.16*Math.sin(joint),8.04*Math.cos(joint))/(2*castingRadius);
  const jointPosition: readonly [number, number, number]=[13.16*Math.cos(joint)+.12*nx/norm,.05,8.04*Math.sin(joint)+.12*nz/norm];
  const jointYaw: readonly [number, number, number]=[0,Math.atan2(nx,nz),0];
  kit.add(slot,pier,jointPosition,[chordScale,1,1],jointYaw);
  kit.add('port-palette',badge,jointPosition,[chordScale,1,1],jointYaw);
  if(n===2)kit.add('port-palette',springBearing(),jointPosition,[chordScale,1,1],jointYaw);
  if(n!==3&&n%3!==2)place(door,angle,12,13.16,8.04,1.37,5.2,-1.54);
 }
 const distantBeds=nurseryBays(true,far);
 const lowerBeds=far?distantBeds:nurseryBays(false);
 for(let tier=0;tier<4;tier++){
  const bays=17-tier*2,rx=13.8-tier*2.03,rz=8.6-tier*.97;
  for(let n=0;n<bays;n++){
   if(tier===0&&n===4)continue;
   const pose: readonly [number, number, number, number, number, number, number]=[(n+.5+tier*.24)*2*Math.PI/bays,bays,rx+.15,rz+.15,4.69+tier*3.60,4.28,.13];
   // Ground-floor visitors see the lower growing gallery at arm's length.
   // Upper tier beds keep their curved silhouette with fewer internal blades.
   const beds=tier===0?lowerBeds:distantBeds;
   const bay=beds[(n+tier)%3];place(lantern,...pose);
   place(bay.interior,...pose,'port-palette');place(bay.glass,...pose,'glass');
   if(bay.plants)place(bay.plants,...pose,'filter-botany');
  }
 }
 return kit.finish(materials);
}
