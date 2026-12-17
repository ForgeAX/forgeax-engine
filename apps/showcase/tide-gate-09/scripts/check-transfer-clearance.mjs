import assert from 'node:assert/strict';
import {meshAttributeChannels} from '@forgeax/engine/geometry';
import {Kit} from '../assets/harbor/kit.ts';
import {sorterLowShell} from '../assets/harbor/sorter-shell-model.ts';
import {baggageLane,baggagePosition,sorterOrigin} from '../assets/harbor/baggage-lane.ts';
import {baggageRobot} from '../assets/harbor/baggage.ts';
import {terminal} from '../assets/harbor/zones.ts';

function meshFrom(build){
 const kit=new Kit();build(kit);return kit.finish();
}
// Clip each terminal triangle against the six-sided sweep of the robot's
// bounding box. The four rectangle sides and two sides parallel to the travel
// vector bound its continuous straight path, including both end poses.
function clip(poly,side){
 const out=[];
 for(let i=0;i<poly.length;i++){
  const a=poly[i],b=poly[(i+1)%poly.length],da=side(a),db=side(b);
  if(da>=0)out.push(a);
  if((da>=0)!==(db>=0)){
   const ratio=da/(da-db);out.push(a.map((v,j)=>v+ratio*(b[j]-v)));
  }
 }
 return out;
}
const robot=meshAttributeChannels(meshFrom(baggageRobot)).position;
const min=[Infinity,Infinity,Infinity],max=min.map(()=>-Infinity);
for(let i=0;i<robot.length;i++){const k=i%3;min[k]=Math.min(min[k],robot[i]);max[k]=Math.max(max[k],robot[i]);}
const c=Math.cos(baggageLane.heading),s=Math.sin(baggageLane.heading);
const corners=[];
for(const t of [0,1])for(const x of [min[0],max[0]])for(const z of [min[2],max[2]]){
 const origin=baggagePosition(t);
 corners.push([origin[0]+x*c+z*s,origin[2]-x*s+z*c]);
}
const [dx,,dz]=baggageLane.travel;
const length=Math.hypot(dx,dz);
const planes=[p=>p[1]-.023,p=>max[1]+.02-p[1]];
for(const [nx,nz] of [[c,-s],[s,c],[-dz/length,dx/length]]){
 const offsets=corners.map(([x,z])=>x*nx+z*nz);
 const low=Math.min(...offsets)-.02,high=Math.max(...offsets)+.02;
 planes.push(p=>nx*p[0]+nz*p[2]-low,p=>high-nx*p[0]-nz*p[2]);
}
const shell=sorterLowShell().toMesh().unwrap().mesh;
for(const [geometry,origin] of [[meshFrom(terminal),[0,0,0]],[shell,sorterOrigin]]){
 const p=meshAttributeChannels(geometry).position;
 for(let j=0;j<geometry.indices.length;j+=3){
  let poly=Array.from(geometry.indices.subarray(j,j+3),i=>Array.from(p.subarray(3*i,3*i+3),(v,k)=>v+origin[k]));
  for(const plane of planes){
   if(poly.every(v=>plane(v)<0)){poly=[];break;}
   if(!poly.every(v=>plane(v)>=0))poly=clip(poly,plane);
  }
  assert.equal(poly.length,0,'Terminal geometry enters the moving baggage envelope at triangle '+j/3);
 }
}
