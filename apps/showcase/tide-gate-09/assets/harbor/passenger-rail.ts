import {model,sel} from '@forgeax/engine/modeling';
import type {MeshAsset} from '@forgeax/engine/types';
import type {Kit} from './kit.ts';
import {patch} from './kit.ts';

type Vec3 = [number, number, number];

// The moored saloon is placed at [1.58, 2.56, 1.63]. Author rail fittings
// in installed metres, so the passenger tube and its turned collars stay round.
const sx=1.58,sy=2.56,sz=1.63,tau=2*Math.PI,level=.731;
function xyz(x: number,z: number,a: number,b: number,c: number): Vec3{return [x+a/sx,level+b/sy,z+c/sz];}
function cast(rings: readonly (readonly Vec3[])[]): MeshAsset{
 const m=model(),op=m.loft({profiles:rings,segments:1,match:'index',material:'alloy'});
 if(op.status==='failed')throw op.error;m.orient(sel.all());m.markSharp(sel.edges.dihedral('>',42));m.uv.project({mode:'box',scale:.25});
 return m.toMesh({normals:{mode:'autoSmooth',angle:42}}).unwrap().mesh;
}
function collar(k: Kit,x: number,z: number): void{
 const rings: readonly (readonly [number, number])[]=[[-.021,.024],[-.018,.027],[-.012,.028],[.012,.028],[.018,.027],[.021,.024]];
 k.add('rail-brass',cast(rings.map(([ax,r])=>Array.from({length:24},(_,i)=>{
  const a=i*tau/24;return xyz(x,z,ax,r*Math.cos(a),r*Math.sin(a));}))),[0,0,0]);
}
function hanger(k: Kit,x: number,z: number): void{
 const eye=model(),op=eye.loft({closed:true,match:'index',segments:1,material:'steel',profiles:Array.from({length:32},(_,i)=>{
  const a=i*tau/32,c=Math.cos(a),s=Math.sin(a);
  const reach=.028+.052*Math.max(0,-c)**3;
  return ([[-.008,reach-.002],[-.006,reach],[.006,reach],[.008,reach-.002],[.008,.022],[.006,.0212],[-.006,.0212],[-.008,.022]] as const)
   .map(([ax,r])=>xyz(x,z,ax,r*c,r*s));
 })});if(op.status==='failed')throw op.error;eye.orient(sel.all());eye.uv.project({mode:'box',scale:.17});
 k.add('cabin-alloy',eye.toMesh({normals:{mode:'autoSmooth',angle:42}}).unwrap().mesh,[0,0,0]);
 const top=-.064;
 for(const sign of [-1,1]){
  const cheek=cast([.008,.014,.021].map((v,n)=>([[-.013,.012],[-.021,-.018],[-.014,-.032],[.013,-.032],[.020,-.022],[.015,.014]] as const)
   .map(([lat,h])=>xyz(x,z,sign*v,top+h*(n===2?.89:1),lat))));
  k.add('rail-brass',cheek,[0,0,0]);
 }
 k.pipe('metal',xyz(x,z,-.026,top-.016,0),xyz(x,z,.026,top-.016,0),.006);
 const shape=model(),contour: readonly (readonly [number, number])[]=[[-.004,-.013],[0,-.016],[.004,-.013],[.004,.013],[0,.016],[-.004,.013]];
 // Cross-sections twist from the pinned eye into a broad, palm-facing bight.
 const loop: readonly (readonly [number, number])[]=[[-.077,-.006],[-.103,-.013],[-.183,-.047],[-.245,-.067],[-.263,-.060],[-.270,-.041],[-.270,.041],[-.263,.060],[-.245,.067],[-.183,.047],[-.103,.013],[-.077,.006]];
 const profiles=loop.map(([h,l],i)=>{
  const a=loop[Math.max(0,i-1)],b=loop[Math.min(loop.length-1,i+1)],dy=b[0]-a[0],dz=b[1]-a[1],len=Math.hypot(dy,dz);
  return contour.map(([depth,w])=>xyz(x,z,w,h+depth*dz/len,l-depth*dy/len));
 });
 const body=shape.loft({profiles,segments:1,match:'index',material:'strap'});
 if(body.status==='failed')throw body.error;shape.orient(sel.all());shape.uv.project({mode:'box',scale:.13});
 k.add('grip-rubber',shape.toMesh({normals:{mode:'autoSmooth',angle:44}}).unwrap().mesh,[0,0,0]);
 const grip=cast(([[-.054,.011],[-.049,.014],[-.039,.015],[0,.013],[.039,.015],[.049,.014],[.054,.011]] as const).map(([l,r])=>
  Array.from({length:16},(_,j)=>xyz(x,z,r*Math.cos(j*tau/16),-.263+r*Math.sin(j*tau/16),l))));
 k.add('grip-rubber',grip,[0,0,0]);
}
export function passengerRail(k: Kit,side: number): void{
 const z=side*.73,start=-1.17,end=3.68,r=.021;
 const skin=patch(8,32,(u,v)=>{const a=v*tau,c=Math.cos(a),s=Math.sin(a);return [xyz(start+(end-start)*u,z,0,r*c,r*s),[0,c*sy,s*sz]];});
 for(let i=0;i<skin.attributes.uv.length;i+=2)(skin.attributes.uv as number[])[i]*=(end-start)*sx/.68;
 k.add('cabin-alloy',skin,[0,0,0]);
 for(let j=4;j<12;j++){
  const x=-3.35+j*.59;
  if(j%2===0)hanger(k,x,z);
  else{
   collar(k,x,z);
   const top=xyz(x,z,0,.202,.012*side);
   k.pipe('metal',xyz(x,z,0,.023,0),top,.008);
   k.box('tread',top[0],top[1]+.003,top[2],.068,.008,.042);
   k.box('verdigris',top[0],top[1]-.003,top[2],.060,.008,.038);
   for(const d of [-.021,.021])k.pipe('rail-brass',[top[0]+d,top[1]-.005,top[2]],[top[0]+d,top[1]-.008,top[2]],.004);
  }
 }
}
