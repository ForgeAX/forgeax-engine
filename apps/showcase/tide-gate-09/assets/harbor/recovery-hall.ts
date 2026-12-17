import {recoveryPumpSkid,separators} from './lift-pump-skid.ts';
import {model,sel} from '@forgeax/engine/modeling';
import type {Kit} from './kit.ts';
import {patch} from './kit.ts';
import {jacketedSeparator} from './separator-jacket.ts';
import {condenserWorld} from './condenser-layout.ts';
import {lettering} from './port-fittings.ts';

import {recoverySite,recoveryWorld,recoveryLocal} from './recovery-site.ts';
export {recoverySite,recoveryWorld};
import {pumpAccessGallery} from './pump-access-gallery.ts';

type Vec3 = [number, number, number];

export interface RecoveryLight {
 readonly at: readonly [number, number, number];
 readonly aim: readonly [number, number, number];
 readonly rgb: readonly [number, number, number];
 readonly power: number;
 readonly range?: number;
}

interface VentSection {
 readonly x: number;
 readonly base: number;
 readonly z: number;
 readonly top: number;
 readonly back: Vec3;
 readonly front: number;
}

const layout: readonly (readonly [number, number])[]=[[-.72,-1],[.56,-1],[.93,-.68],[1,.16],[.78,.73],[.20,1],[-.56,.90],[-.96,.38],[-1,-.54]];
const level=(y: number,width: number,depth: number,z=0,x=0): Vec3[]=>layout.map(([a,b]): Vec3=>[x+a*width,y,z+b*depth]);
function loft(k: Kit,mat: string,profiles: readonly (readonly Vec3[])[],caps=true,uvScale=1.6): void{
 const part=model(),op=part.loft({profiles,caps,match:'index',segments:1,sharpAngle:44,material:mat});
 if(op.status==='failed')throw op.error;
 part.orient(sel.all());part.uv.project({mode:'box',scale:uvScale});
 k.add(mat,part.toMesh({normals:{mode:'autoSmooth',angle:44}}).unwrap().mesh,[0,0,0]);
}
const crown=(x: number): number=>17.65+4.7*Math.exp(-((x+4)**2)/38)+.070*(x+7);
const lip=(x: number): number=>-7.83-1.36*Math.exp(-((x+3)**2)/74)+.082*x;
const arch=(x: number,t: number): Vec3=>[x,crown(x)+4.4*Math.sin(Math.PI*t*.93)-4.87*t,lip(x)+13.1*t-.67*Math.sin(Math.PI*t)];
const span=Array.from({length:15},(_,i)=>-13.3+i*1.84);
function ribbon(k: Kit,m: string,path: readonly (readonly [number, number, number])[],w: number,h: number): void{
 loft(k,m,path.map(([x,y,z]): Vec3[]=>[[x,y-h,z-w],[x,y-h,z+w],[x,y+h,z+w],[x,y+h,z-w]]));
}
function tank(k: Kit,x: number,y: number,z: number,h: number,r: number): void{
 const profile: readonly (readonly [number, number])[]=[[0,.75],[.32,.97],[.57,1],[h-1.08,1],[h-.55,.95],[h-.19,.69],[h,.36]];
 const body=profile.map(([dy,s])=>Array.from({length:20},(_,i): Vec3=>[x+r*s*Math.cos(i*Math.PI/10),y+dy,z+r*s*Math.sin(i*Math.PI/10)]));
 // Meter-scale streaks span the vessel. Each diameter changes the phase
 // and coverage of the kiln finish around the jacket.
 loft(k,'separator-ceramic',body,true,4.7+.63*r);
 for(const dy of [.63,h*.48,h-1.12])k.pipe('verdigris',[x,y+dy,z],[x,y+dy+.12,z],r*1.035,r*1.035,20);
 k.pipe('bronze',[x,y+h,z],[x,y+h+.71,z],r*.27,r*.22,12);
 k.pipe('metal',[x-.55*r,y+.68,z-.87*r],[x-.55*r,y+h-1.19,z-.87*r],.076,.076,8);
 // The inspection opening clears the level gauge on its own flat saddle.
 const nx=.26,nz=-Math.sqrt(1-nx*nx),cy=y+h*.68;
 const center: Vec3=[x+nx*r,cy,z+nz*r];
 const station=(d: number,u=0,v=0): Vec3=>[center[0]+nx*d-nz*u,cy+v,center[2]+nz*d+nx*u];
 k.pipe('verdigris',station(-.13),station(.035),.38,.41,24);
 k.pipe('rubber',station(.032),station(.072),.394,.394,24);
 k.pipe('rail-brass',station(.07),station(.13),.395,.352,24);
 k.pipe('metal',station(.127),station(.165),.261,.238,20);
 for(let j=0;j<6;j++){
  const a=(j+.5)*Math.PI/3,u=.309*Math.cos(a),v=.309*Math.sin(a);
  k.pipe('metal',station(.124,u,v),station(.173,u,v),.044,.043,6);
 }
 // A protected sight tube and its scale are seated on both vessel branches.
 const sx=x-.42*r,sz=z-.94*r,low=y+.78,high=y+h-1.19;
 for(const yy of [low,high]){
  k.pipe('bronze',[sx,yy,sz+.25],[sx,yy,sz-.12],.15,.14,10);
  k.pipe('metal',[sx,yy-.095,sz-.15],[sx,yy+.095,sz-.15],.135,.135,10);
 }
 k.pipe('lantern-glaze',[sx,low,sz-.15],[sx,high,sz-.15],.076,.076,10);
 k.pipe('bronze',[sx-.20,low,sz-.11],[sx-.20,high,sz-.11],.037,.037,7);
 for(let j=0;j<=8;j++){const yy=low+(high-low)*j/8;k.pipe('porcelain',[sx-.20,yy,sz-.15],[sx-(j%2?.14:.088),yy,sz-.15],.013,.013,6);}

}
function crop(k: Kit,x: number,y: number,z: number,seed: number): void{
 const noise=(i: number): number=>.5+.5*Math.sin(i*731.31+seed*137.24);
 for(let j=0;j<7;j++){
  const a=j*2.40+seed*.97,len=.76+1.25*noise(j+1),width=.11+.15*noise(j*3),lift=.62+1.08*noise(j+4);
  const ca=Math.cos(a),sa=Math.sin(a),twist=(noise(j+12)-.5)*.79;
  function blade(s: number,t: number): Vec3{
   const v=2*s-1,envelope=Math.sin(Math.PI*t)**.76;
   const w=width*(.015+.985*envelope)*(1+.072*Math.sin(19*t+seed+j));
   const fold=(.18+.64*t)*twist,edge=v*w;
   const reach=len*(.32*t+.68*t*t);
   const side=edge*Math.cos(fold)+width*.16*Math.sin(Math.PI*t);
   const up=lift*Math.sin((2.05+.34*noise(j+9))*t)+.19*t+
    edge*Math.sin(fold)-Math.abs(v)*w*(.31+.22*t)+.024*v*Math.sin(11*t+seed)*envelope;
   return [ca*reach-sa*side,up,sa*reach+ca*side];
  }
  const leaf=patch(2,7,(s,t)=>{
   const at=blade(s,t),lo=Math.max(0,t-.003),hi=Math.min(1,t+.003);
   const before=blade(s,lo),after=blade(s,hi),du=blade(1,t).map((v,i)=>v-blade(0,t)[i]);
   const dt=after.map((v,i)=>v-before[i]),n=[du[1]*dt[2]-du[2]*dt[1],du[2]*dt[0]-du[0]*dt[2],du[0]*dt[1]-du[1]*dt[0]];
   return [at,n];
  });
  // The right eighth of this atlas holds planting soil.
  for(let i=0;i<leaf.attributes.uv.length;i+=2)(leaf.attributes.uv as number[])[i]=.012+.85*leaf.attributes.uv[i];
  k.add('nursery-leaf',leaf,[x,y,z]);
 }
}

// Two counterflow plate banks sit above the moisture separators. The folded
// blades terminate in a sloped collection pan, with a lift-out frame per bay.
function condensateBank(k: Kit): void{
 const rimAt=(x: number): number=>20.05+1.6*Math.cos((x+3)*.19);
 const foot=(x: number): number=>16.91-.047*(x+9.5);
 const profile=(x: number,y: number,z: number,w: number,h: number): Vec3[]=>[[x,y-h,z-w],[x,y-h,z+w],[x,y+h,z+w],[x,y+h,z-w]];
 const knots=[-10,-7.8,-5.5,-3.2,-1,1.3,3.6,5.9,7.6];
 for(let i=0;i<knots.length-1;i++){
  const a=knots[i]+.10,b=knots[i+1]-.10;
  // Deep fluted panels: each face folds back towards the next vapour channel.
  for(let j=0;j<5;j++){
   const x=a+(b-a)*(j+.5)/5;
   const blade=(y: number,z: number,w: number): Vec3[]=>[[x-w,y,z-.30],[x+.015,y,z-.52],[x+w,y,z+.15],[x+w-.08,y,z+.32],[x-.03,y,z-.34],[x-w,y,z-.09]];
   loft(k,i===1||i===4?'verdigris':'metal',[blade(foot(x)+.28,-.85,.17),blade(foot(x)+.75,-1.03,.18),blade(rimAt(x)-.45,.85,.18),blade(rimAt(x),1.14,.16)]);
  }
  k.pipe('bronze',[a,foot(a)+.15,-1.21],[b+.12,foot(b)+.15,-1.21],.18,.18,10);
  k.pipe('metal',[a,rimAt(a),1.12],[b+.12,rimAt(b),1.12],.13,.13,9);
  k.pipe('verdigris',[a,foot(a)-.03,-1.04],[a,rimAt(a)+.17,1.24],.14,.09,8);
  if(i%2===0){
   k.pipe('metal',[a,rimAt(a)+.14,1.24],[a,arch(a,.55)[1]-.1,arch(a,.55)[2]],.085,.085,8);
   k.pipe('bronze',[a,foot(a),-.92],[a,foot(a)-.50,-.96],.14,.13,10);
  }
 }
 loft(k,'verdigris',knots.map(x=>profile(x,foot(x)-.07,-.95,.54,.19)));
 loft(k,'bronze',knots.map(x=>profile(x,foot(x)+.13,-1.49,.065,.21)));
 // Lined rear air chest. Its folded soffit closes the far half of the vault,
 // leaving the front crown and sides transparent around the silhouette.
 for(let i=0;i<span.length-1;i++){
  const a=span[i],b=span[i+1];
  const skin=patch(3,6,(u,v)=>{
   const x=a+(b-a)*u,t=.39+.57*v,pt=arch(x,t);
   return [[x,pt[1]-.45-.06*Math.sin(Math.PI*u),pt[2]],[0,-.89,-.46]];
  });
  k.add(i%4===0?'verdigris':'cabin-alloy',skin,[0,0,0]);
 }
 ribbon(k,'bronze',span.map((x): Vec3=>{const [xx,y,z]=arch(x,.39);return [xx,y-.43,z];}),.19,.18);
 for(const [x,y,z] of [[-7.9,19.68,-3.8],[-2.1,20.2,-3.6],[3.9,18.65,-3.45]] as const){
  k.pipe('verdigris',[x,y+.14,z],[x,y+.14,.42],.075,.075,8);
 }
 // Gravity discharge remains exposed at the front. Small branch valves
 // divert flow into the two upper beds before the fall to the lower sump.
 const pipe=(mat: string,a: readonly [number, number, number],b: readonly [number, number, number],r: number): void=>k.pipe(mat,a,b,r,r,12);
 const line: readonly Vec3[]=[[7.6,foot(7.6),-.94],[8.70,foot(7.6)-.08,-1.02],[9.24,15.85,-1.63],[9.24,15.10,-4.69],[9.24,14.49,-5.31],[9.24,8.52,-5.31],[8.48,7.86,-6.27],[5.18,7.86,-7.95]];
 for(let i=1;i<line.length;i++)pipe('bronze',line[i-1],line[i],.225);
 for(const y of [14,12.85,11.7,10.4,9.1])pipe('verdigris',[9.24,y,-5.31],[9.24,y+.13,-5.31],.32);
 pipe('bronze',[9.24,11.96,-5.31],[5.41,11.96,-5.31],.14);
 pipe('bronze',[5.41,11.96,-5.31],[5.41,11.72,-6.14],.14);
}

// The roof monitor opens above the plate bank. Its front is a rain-resistant
// louvre; the high side of the hood projects out over the open throat.
const ventFirst=2,ventEnd=10;
function ventSection(x: number): VentSection{
 const left=span[ventFirst],right=span[ventEnd],u=(x-left)/(right-left),c=arch(x,0),back=arch(x,.28);
 const crest=Math.max(0,Math.sin(Math.PI*u)),rise=.13+2.05*crest**1.48*(.91+.19*u);
 return {x,base:c[1],z:c[2]-.055-.85*crest**1.35,top:c[1]+rise,back,front:c[2]};
}
function ridgeMonitor(k: Kit): void{
 const left=span[ventFirst],right=span[ventEnd];
 const stations=Array.from({length:13},(_,j)=>ventSection(left+(right-left)*j/12));
 const hood=stations.map(({x,z,top,back})=>{
  const skin: Vec3[]=[[x,top+.035,z-.12],[x,top+.18,z+.32],[x,top+.27,z+1.03],[x,back[1]+.28,back[2]+.14]];
  return [...skin,...[...skin].reverse().map(([a,b,c]): Vec3=>[a,b-.17,c])];
 });
 loft(k,'seam-metal',hood);
 ribbon(k,'rail-brass',stations.map((s): Vec3=>[s.x,s.top-.06,s.z-.12]),.07,.065);
 // Overlapping blades stop wind-driven rain but leave air and light between them.
 for(let i=0;i<3;i++){
  const profiles=stations.map(({x,z,base,top}): Vec3[]=>{
   const h=base+(top-base)*(.16+i*.245),dz=.32+.13*i;
   return [[x,h+.057,z+dz+.43],[x,h+.083,z+dz+.06],[x,h-.035,z+dz-.03],
    [x,h-.115,z+dz-.02],[x,h-.14,z+dz+.065],[x,h-.027,z+dz+.43]];
  });
  loft(k,'verdigris',profiles);
 }
 // A single accessible lamp washes the interior baffle. Narrow mullions
 // coincide with the original vault ribs and carry the hinge back into them.
 for(let j=ventFirst;j<=ventEnd;j++){
  const s=ventSection(span[j]);
  k.pipe('seam-metal',[s.x,s.base-.12,s.front+.12],[s.x,s.top-.05,s.z+.71],.088,.075,10);
  k.pipe('bronze',[s.x,s.top-.20,s.z+.78],[s.x,s.back[1]-.04,s.back[2]-.14],.064,.075,10);
  const seam: Vec3[]=[[s.x,s.top+.09,s.z+.05],[s.x,s.top+.19,s.z+.32],[s.x,s.top+.28,s.z+1.03],[s.x,s.back[1]+.29,s.back[2]+.12]];
  loft(k,'verdigris',seam.map(([x,y,z]): Vec3[]=>[[x-.048,y-.023,z],[x-.026,y+.048,z],[x+.026,y+.048,z],[x+.048,y-.023,z]]));
 }
 const rail: Vec3[]=stations.slice(2,-2).map(s=>[s.x,s.top-.14,s.z+.25]);
 ribbon(k,'seam-metal',rail,.13,.10);
 ribbon(k,'warm-lens',rail.map(([x,y,z]): Vec3=>[x,y-.015,z-.126]),.023,.043);
}

// Personnel pass under the west glazing beside the wider equipment hatch.
const doorBay=3,doorTop=14.16;
function serviceDoor(k: Kit): void{
 const x=(span[doorBay]+span[doorBay+1])*.5,z=lip(x)+.91;
 const outline=(grow: number): [number, number][]=>[[-.83-grow,11.17],[-.83-grow,doorTop-.26],[-.62-grow,doorTop+grow],
  [.62+grow,doorTop+grow],[.83+grow,doorTop-.26],[.83+grow,11.17]];
 const inner=outline(0),outer=outline(.125);
 for(let i=0;i<inner.length-1;i++){
  const profile=(j: number): Vec3[]=>[[inner[j][0]+x,inner[j][1],z-.26],[outer[j][0]+x,outer[j][1],z-.22],
   [outer[j][0]+x,outer[j][1],z+.22],[inner[j][0]+x,inner[j][1],z+.22]];
  loft(k,'cabin-alloy',[profile(i),profile(i+1)]);
 }
 k.box('verdigris',x,doorTop+.30,z-.14,2.14,.46,.48);
 k.box('warm-lens',x,doorTop+.107,z-.36,1.57,.059,.097);
 lettering(k,'02',x,doorTop+.195,z-.391,.26,'porcelain',Math.PI);
 k.box('seam-metal',x-.90,12.60,z-.31,.28,.49,.17);
 k.box('lantern-glaze',x-.90,12.68,z-.405,.12,.12,.035);
}
// An open lifting sash spans the pump removal bay. The columns carry a
// continuous header above the visible intake. The glazing folds under it.
const hatchFirst=4,hatchLast=7,hatchHead=17.24;
function serviceSash(k: Kit): void{
 const x0=span[hatchFirst],x1=span[hatchLast],at=(x: number): number=>lip(x)+.68;
 const path=span.slice(hatchFirst,hatchLast+1);
 for(const x of [x0,x1]){
  const z=at(x);
  k.pipe('cabin-alloy',[x,11.12,z],[x,hatchHead+.43,z],.16,.13,10);
  k.pipe('bronze',[x-.08,11.23,z-.12],[x-.08,hatchHead+.09,z-.12],.065,.055,8);
  k.pipe('metal',[x,16.32,z+.09],[x+(x===x0?.7:-.7),hatchHead+.16,z+.11],.09,.09,8);
  k.pipe('bronze',[x,hatchHead+.28,z],[x,hatchHead+.28,z+.54],.19,.19,12);
 }
 ribbon(k,'cabin-alloy',path.map((x): Vec3=>[x,hatchHead+.23,at(x)]),.24,.20);
 ribbon(k,'bronze',path.map((x): Vec3=>[x,hatchHead+.04,at(x)-.15]),.08,.055);
 for(let i=hatchFirst;i<hatchLast;i++){
  const a=span[i],b=span[i+1];
  const p=(u: number,v: number): Vec3=>{const x=a+(b-a)*u;return [x,hatchHead+.01+v*.62,at(x)-v*1.19];};
  k.add('glass',patch(2,2,(u,v)=>[p(u,v),[0,.90,.44]]),[0,0,0]);
  k.pipe('metal',p(0,1),p(1,1),.055,.055,8);
  k.pipe('verdigris',p(0,0),p(0,1),.047,.047,8);
  if(i===hatchLast-1)k.pipe('verdigris',p(1,0),p(1,1),.047,.047,8);
 }
}
const cowlCenter=ventSection((span[ventFirst]+span[ventEnd])*.5);
const monitorLamp: RecoveryLight={at:[cowlCenter.x,cowlCenter.top-.18,cowlCenter.z+.17],
 aim:[cowlCenter.x+.88,cowlCenter.base+.61,cowlCenter.z+.52],rgb:[1,.72,.49],power:17,range:5.4};
export const recoveryLights: readonly RecoveryLight[]=[monitorLamp,
 {at:[-6.6,17.54,-5.70],aim:[-4.91,12.38,-5.99],rgb:[.78,.92,.93],power:116},
 {at:[1.44,16.72,-5.65],aim:[1.63,12.6,-3.90],rgb:[1,.67,.38],power:91},
 {at:[7.20,16.81,-4.15],aim:[6.7,13.41,-2.10],rgb:[.60,.83,1],power:65},
 {at:[-7.9,19.68,-3.8],aim:[-6.7,19.11,.02],rgb:[.60,.86,1],power:158},
 {at:[-2.1,20.2,-3.6],aim:[-.4,19.38,.41],rgb:[1,.77,.54],power:186},
 {at:[3.9,18.65,-3.45],aim:[4.38,17.85,-.04],rgb:[.63,.91,.84],power:103},
 {at:[-2.58,15.83,-8.17],aim:[-.65,13.6,-5.6],rgb:[.87,.96,.90],power:124},
 {at:[-4.15,10.90,-9.76],aim:[-2.13,9.60,-9.42],rgb:[.62,.81,.90],power:38}
];
// The warm branch from the quay enters the dryer high on the east end.
// Its condensate drains through the planted polishing beds to the lower sump.
export function recoverySeparator(k: Kit): void{
 const [x,h,r]=separators[1];
 jacketedSeparator(k,x,11.2,-3.73,h,r);
}
function buildVaultPanels(k: Kit): void {
 // The vaulted glass and the opaque ceramic roof share a swept ridge.
 // A folded lip is continuous around the envelope; vertical ribs meet
 // the front feet and carry the roof back onto the occupied core.
 for(let i=0;i<span.length-1;i++){
  const a=span[i],b=span[i+1];
  for(const [lo,hi,m] of [[0,.28,'glass'],[.28,.58,'glass'],[.58,.72,'verdigris'],[.72,1,'cabin-coating']] as const){
   if(lo===0&&i>=ventFirst&&i<ventEnd)continue;
   k.add(m,patch(2,4,(s,v)=>{const x=a+(b-a)*s,t=lo+(hi-lo)*v;
    return [arch(x,t),[0,1,-.96*Math.cos(Math.PI*t*.93)]];}),[0,0,0]);
  }
  const sill=i===doorBay?doorTop+.11:i>=hatchFirst&&i<hatchLast?hatchHead+.35:11.84;
  const glass=patch(2,2,(s,v)=>{const x=a+(b-a)*s,y=sill+(crown(x)-sill)*v;
   return [[x,y,lip(x)+1.03*(crown(x)-y)/(crown(x)-11.84)],[0,.13,-1]];});
  k.add('glass',glass,[0,0,0]);
 }
}

export function recoveryHall(k: Kit): void{
 loft(k,'limestone',[level(-9.9,18.2,9.8),level(.24,17.8,9.5),level(2.16,16.9,8.75),level(5.91,16,8.18)]);
 loft(k,'verdigris',[level(5.67,16,8.22),level(6.17,16.35,8.61),level(6.46,16.21,8.48)]);
 loft(k,'seam-metal',[level(6.18,14.7,6.32,.15),level(10.72,14.55,5.96,.15)]);
 loft(k,'cabin-alloy',[level(10.59,15.1,7.94),level(10.96,15.33,8.35),level(11.17,15.15,8.22)]);
 // The back of the nave is occupied. A deep clear gallery lies between
 // the machinery and the external frames, with the front glass inclined.
 loft(k,'seam-metal',[level(10.99,13.53,3.38,3.09),level(15.35,13.29,3.28,3.37),level(16.54,12.09,3.31,3.15)]);
 condensateBank(k);
 recoveryPumpSkid(k);
 pumpAccessGallery(k);
 function buildSeparatorManifoldAndPlantingTroughs(): void {
  for(const [index,[x,h,r]] of separators.entries()){
   if(index!==1)tank(k,x,11.2,-3.73,h,r);
   const collar=11.2+h+.62;
   k.pipe('bronze',[x,collar,-3.73],[x,collar,-1.16],.22,.22,12);
   k.pipe('bronze',[x,collar,-1.16],[x,16.46,-1.16],.20,.20,12);
   k.pipe('verdigris',[x-.16,16.46,-1.16],[x+.16,16.46,-1.16],.35,.35,12);
  }
  k.pipe('verdigris',[-11.8,16.46,-1.12],[9.42,16.46,-1.12],.27,.27,12);
  for(const x of [-9,-4.4,1.6,7])k.pipe('metal',[x,16.46,-1.12],[x+.14,16.46,-1.12],.329,.329,12);
  // Pressed planting troughs occupy two depths, with lime-scale drains
  // visible under each balcony and a second bank behind the upper glazing.
  for(const [i,[x,y,z,length]] of ([[-8.72,7.52,-7.91,6.86],[2.88,7.72,-7.90,5.73],[-9.64,11.60,-6.34,3.75],[3.54,11.48,-6.19,5.87],[-3.58,16.12,-2.59,3.22]] as const).entries()){
   const p=(dy: number,w: number,d: number): Vec3[]=>level(y+dy,w,d,z,x);
   loft(k,'verdigris',[p(-.38,length*.44,.43),p(-.12,length*.49,.73),p(.22,length*.50,.78)]);
   loft(k,'garden',[p(.19,length*.47,.70),p(.25,length*.47,.70)]);
   for(let j=0;j<Math.floor(length*1.1);j++)crop(k,x-length*.40+j*.78,y+.27,z+.17*Math.sin(j*3.3+i),j+i*11);
   k.pipe('bronze',[x+length*.36,y-.12,z],[x+length*.36,y-1.20,z],.12,.12,8);
  }
 }
 buildSeparatorManifoldAndPlantingTroughs();
 function buildVaultAndRoofFittings(): void {
  buildVaultPanels(k);
  for(const [j,x] of span.entries()){
   const top=arch(x,0),base: Vec3=j>hatchFirst&&j<hatchLast?[x,hatchHead+.35,lip(x)+.67]:[x,11.14,lip(x)+1.08],mid: Vec3=[x,crown(x)-1,lip(x)+.13];
   k.pipe(j%3?'metal':'bronze',base,mid,j%3?.07:.15,j%3?.07:.105,8);
   k.pipe('bronze',mid,top,.095,.085,8);
   for(let n=0;n<8;n++)k.pipe('verdigris',arch(x,n/8),arch(x,(n+1)/8),.09,.09,7);
   if(j!==doorBay&&j%3===1&&(j<hatchFirst||j>=hatchLast))k.pipe('metal',[x,11.20,lip(x)+1.01],[x+1.74,crown(x+1.74)-.23,lip(x+1.74)+.14],.052,.046,7);
  }
  ridgeMonitor(k);
  serviceDoor(k);
  serviceSash(k);
  for(const t of [0,.28,.58,.72])ribbon(k,t===0?'bronze':'verdigris',span.map(x=>arch(x,t)),t===0?.19:.085,t===0?.15:.075);
  for(const x of [span[0],span.at(-1)!]){
   k.add('glass',patch(8,2,(t,h)=>{const [xx,yy,zz]=arch(x,t);return [[xx,11.19+(yy-11.19)*h,zz],[x<0?-1:1,0,0]];}),[0,0,0]);
   k.pipe('bronze',[x,11.17,.44],[x,arch(x,.60)[1],.44],.14,.12,10);
  }
 }
 buildVaultAndRoofFittings();
 function buildTaskLightingAndDuct(): void {
  for(const light of recoveryLights){
   if(light===monitorLamp)continue;
   const [x,y,z]=light.at;
   if(y<19 && z<-4)k.pipe('bronze',[x,y,z],[x,y,1],.061,.061,7);
   k.pipe('seam-metal',[x-.86,y+.09,z],[x+.86,y+.09,z],.17,.17,8);
   k.pipe('warm-lens',[x-.77,y-.04,z],[x+.77,y-.04,z],.076,.076,8);
  }
  // A broad metal throat makes the actual building-to-building air path
  // legible. Both mouths terminate inside their respective plenums.
  const inlet=recoveryLocal(condenserWorld([.35,24.9,-2.5]));
  const frames: Vec3[]=[inlet,[inlet[0]-.16,inlet[1]+.15,inlet[2]+1.05],[8.91,16.97,-10.78],[7.64,16.20,-9.18],[6.94,15.97,-7.94],[6.40,15.66,-4.38],[6.37,15.51,-1.13]];
  const duct=(p: readonly [number, number, number],w: number,h: number): Vec3[]=>([[-.73,-1],[.69,-1],[1,-.58],[1,.53],[.7,1],[-.68,1],[-1,.55],[-1,-.60]] as const).map(([a,b]): Vec3=>[p[0]+a*w,p[1]+b*h,p[2]]);
  loft(k,'verdigris',frames.map((p,i)=>duct(p,1.04+.05*i,.82+.02*i)));
  for(const [i,p] of frames.slice(1,-1).entries()){
   const near: Vec3=[p[0],p[1],p[2]-.09],far: Vec3=[p[0],p[1],p[2]+.09];
   loft(k,'bronze',[duct(near,1.14+.05*i,.92+.02*i),duct(far,1.14+.05*i,.92+.02*i)]);
  }
  const label=level(10.94,1.7,.065,-8.0,4.8);
  loft(k,'verdigris',[label,label.map(([x,y,z]): Vec3=>[x,y+.66,z])]);
  lettering(k,'DEW WORKS',4.8,11.04,-8.13,.32,'porcelain',Math.PI);
 }
 buildTaskLightingAndDuct();
}
