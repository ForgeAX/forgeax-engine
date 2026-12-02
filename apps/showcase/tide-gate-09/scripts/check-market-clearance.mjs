import assert from 'node:assert/strict';
import {meshAttributeChannels} from '@forgeax/engine/geometry';
import {Kit} from '../assets/harbor/kit.ts';
import {lanternQuarter} from '../assets/harbor/lantern-quarter.ts';
import {cultureServiceWalk,marketWalk,marketWorld} from '../assets/harbor/market-route.ts';

const kit=new Kit();
lanternQuarter(kit,0);
const mesh=kit.finish(),positions=meshAttributeChannels(mesh).position;
const vertices=[];
for(let i=0;i<positions.length;i+=3)vertices.push(marketWorld(positions.subarray(i,i+3)));
const half=0.15;
// Intersect the actual facade with the player's continuously swept torso.
// Local y follows the incline of each walkway rather than enclosing the whole
// climb in a tall box that would incorrectly include stairs above the player.
function clip(poly,axis,bound,sign){
 const result=[];
 for(let i=0;i<poly.length;i++){
  const a=poly[i],b=poly[(i+1)%poly.length],da=(a[axis]-bound)*sign,db=(b[axis]-bound)*sign;
  if(da>=0)result.push(a);
  if((da>=0)!==(db>=0))result.push(a.map((v,k)=>v+(b[k]-v)*da/(da-db)));
 }
 return result;
}
for(const walk of [marketWalk,cultureServiceWalk])for(let leg=1;leg<walk.length;leg++){
 const [x,y,z]=walk[leg-1],[ex,ey,ez]=walk[leg];
 const length=Math.hypot(ex-x,ez-z),ux=(ex-x)/length,uz=(ez-z)/length;
 const along=vertices.map(([px,py,pz])=>{
  const t=(px-x)*ux+(pz-z)*uz;
  return [t,(pz-z)*ux-(px-x)*uz,py-y-(ey-y)*t/length];
 });
 const planes=[[0,0,1],[0,length,-1],[1,-half,1],[1,half,-1],[2,.19,1],[2,1.95,-1]];
 for(let i=0;i<mesh.indices.length;i+=3){
  let poly=[along[mesh.indices[i]],along[mesh.indices[i+1]],along[mesh.indices[i+2]]];
  if(planes.some(([axis,bound,sign])=>poly.every(p=>(p[axis]-bound)*sign<0)))continue;
  for(const [axis,bound,sign] of planes){
   poly=clip(poly,axis,bound,sign);if(!poly.length)break;
  }
  assert.equal(poly.length,0,'Garden building crosses market approach leg '+leg+' at triangle '+i/3);
 }
}
