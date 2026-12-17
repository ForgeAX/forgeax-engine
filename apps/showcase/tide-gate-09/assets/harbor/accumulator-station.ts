import {model,sel} from '@forgeax/engine/modeling';
import type {Kit, Vec3} from './kit.ts';

type Point3 = [number, number, number];
type Station5 = readonly [number, number, number, number, number];

// All elevations are measured from the lower quay casting. The narrow lift
// frame can raise the relief valve without removing the pressure vessel.
export function accumulatorStation(k: Kit, x: number, y: number, z: number): void {
 const at=(a: number, b: number, c: number): Point3 => [x+a,y+b,z+c];
 const beam=(m: string, a: Vec3, b: Vec3, r: number, s = r, n = 16): void => k.pipe(m,at(...a),at(...b),r,s,n);
 const ledge=(m: string, a: number, b: number, c: number, w: number, h: number, d: number): void => k.box(m,x+a,y+b,z+c,w,h,d);
 const chamfer: readonly (readonly [number, number])[] = [[-.79,-1],[.77,-1],[1,-.69],[1,.64],[.71,1],[-.73,1],[-1,.72],[-1,-.70]];
 function cast(m: string, stations: readonly Station5[], tile = 1.4): void {
  const part=model();
  const profiles: Point3[][]=stations.map(([a,b,c,w,d])=>chamfer.map(([u,v]): Point3 => [a+u*w,b,c+v*d]));
  const op=part.loft({profiles,segments:1,match:'index',material:'shell'});if(op.status==='failed')throw op.error;
  part.orient(sel.all());part.markSharp(sel.edges.dihedral('>',47));
  part.uv.project({mode:'box',scale:tile});
  k.add(m,part.toMesh({normals:{mode:'autoSmooth',angle:47}}).unwrap().mesh,at(0,0,0),undefined,undefined,tile);
 }
 function buildQuayAndGangway(): void {
  // The quay piles reach the tidal footing. The tapered service bridge lands
  // on the existing street end, leaving a clear view through the open bents.
  const deck: readonly Station5[] = [[-9.25,1.35,-2.38,.83,1.11],[-7.85,1.14,-2.36,.94,1.16],[-5.27,.81,-1.40,1.24,1.32],[-3.15,.52,-1.1,1.18,1.62]];
  for(let i=1;i<deck.length;i++){
   const [a,b]=[deck[i-1]!,deck[i]!];
   const ring=([u,v,w,,d]: Station5): Point3[] => [[u,v-.47,w-d],[u,v-.47,w+d],[u,v-.12,w+d],[u,v,w+d-.10],[u,v,w-d+.1],[u,v-.12,w-d]];
   const part=model(),r=part.loft({profiles:[ring(a),ring(b)],match:'index',material:'gangway'});
   if(r.status==='failed')throw r.error;part.orient(sel.all());part.uv.project({mode:'box',scale:1});
   k.add('deck',part.toMesh().unwrap().mesh,at(0,0,0),undefined,undefined,1.1);
   for(const dir of [-1,1]){
    const end=(p: Station5, h: number): Point3 => [p[0],p[1]+h,p[2]+dir*p[4]];
    beam('cabin-alloy',end(a,.02),end(a,.90),.059);beam('rail-brass',end(a,.90),end(b,.90),.062);
   }
  }
  cast('limestone',[[0,-18,-.4,2.98,2.52],[0,-13,-.4,3.42,2.9],[0,-7,-.4,2.95,2.32],[0,-6,-.4,3.23,2.61],[0,-.5,-.4,3.99,2.72],[0,.23,-.3,4.15,2.96],[0,.49,-.3,4.03,2.89]]);
  cast('pressure-enamel',[[.25,.48,-.55,3.7,2.43],[.2,1.05,-.55,3.75,2.46],[.15,2.51,-.75,3.35,2.00],[-.11,3.39,-.88,2.85,1.63]]);
 }
 buildQuayAndGangway();
 function buildValveJibAndSupply(): void {
  // A pair of sloping portal piers carry an offset valve-replacement jib.
  for(const side of [-1,1]){
   const d=side*1.23-.55;
   cast('cabin-coating',[[3.2,.42,d,.89,.64],[3.77,2.86,d,.79,.61],[4.25,6.09,d,.54,.48],[4.27,11.65,d,.47,.41],[3.97,14.61,d,.41,.33],[3.26,15.26,d,.38,.32]]);
   beam('rail-brass',[4.52,5.73,d],[4.53,11.92,d],.095);
   cast('pressure-enamel',[[3.27,14.91,d,.63,.35],[2.81,15.42,d,1.24,.38],[1.65,15.85,d,2.21,.39],[1.45,16.18,d,2.21,.31],[2.75,16.43,d,.87,.27]]);
   if(side===1)for(const xx of [3.30,-.12])beam('metal',[xx,15.89,d],[xx,15.89,-.55-side*1.23],.14);
  }
  beam('metal',[.35,15.87,-.55],[.35,14.61,-.55],.10);
  beam('bronze',[.35,14.63,-.55],[.35,14.42,-.55],.24);
  // The bell seats on a flanged main, driven down through the quay.
  beam('rail-brass',[.35,2.76,-.55],[.35,6.14,-.55],.71);
  for(const level of [3.61,5.25])beam('cabin-alloy',[.35,level,-.55],[.35,level+.26,-.55],1.01);
  for(const s of [-1,1]){
   const bend: Point3[]=[[s*1.66,-3.1,2.31],[s*1.66,1.65,2.31]];
   for(let j=1;j<=8;j++){
    const a=j*Math.PI/16;bend.push([s*1.66,1.65+1.03*Math.sin(a),1.28+1.03*Math.cos(a)]);
   }
   bend.push([s*1.66,2.68,.1]);
   beam('cabin-alloy',[s*1.66,-13.5,2.31],[s*1.66,-3.1,2.31],.41);
   for(const h of [-11,-7,-3.3])beam('rail-brass',[s*1.66,h,2.31],[s*1.66,h+.17,2.31],.51);
   for(let j=1;j<bend.length;j++)beam('rail-brass',bend[j-1]!,bend[j]!,.38,.38,24);
   for(const b of [-.26,1.23])beam('cabin-alloy',[s*1.66,b,2.31],[s*1.66,b+.15,2.31],.48);
  }
 }
 buildValveJibAndSupply();
 // The operator platform follows the lower shoulder. Its radial floor slats
 // leave a view of the return below, and drain rain away from the valve.
 const polar=(r: number, a: number, h: number): Point3 => [.35+r*Math.cos(a),h,-.55+r*Math.sin(a)];
 const start=2.14,end=4.36,floor=6.37,inner=2.33,outer=3.96;
 function arc(material: string, radius: number, height: number, tube: number, first = start, last = end, bays = 16): void {
  for(let j=0;j<bays;j++)beam(material,polar(radius,first+(last-first)*j/bays,height),polar(radius,first+(last-first)*(j+1)/bays,height),tube,tube,8);
 }
 function flange(material: string, a: number, r1: number, r2: number, h1: number, h2: number, sweep: number): void {
  const rings: Point3[][]=[a-sweep,a,a+sweep].map(theta=>[polar(r1,theta,h1),polar(r2,theta,h1),polar(r2,theta,h2),polar(r1,theta,h2)]);
  const part=model(),op=part.loft({profiles:rings,match:'index',material:'casting'});if(op.status==='failed')throw op.error;
  part.orient(sel.all());part.uv.project({mode:'box',scale:.5});
  k.add(material,part.toMesh().unwrap().mesh,at(0,0,0),undefined,undefined,.55);
 }
 function buildOperatorPlatform(): void {
  arc('cabin-alloy',inner,floor-.14,.125);
  arc('pressure-enamel',outer,floor-.14,.155);
  arc('cabin-alloy',(outer+inner)/2,floor-.23,.089);
  for(let j=0;j<=42;j++){
   const a=start+(end-start)*j/42;
   flange('cabin-alloy',a,inner-.03,outer+.03,floor-.074,floor+.035,.014);
   if(j%7===0){
    beam('pressure-enamel',polar(1.62,a,4.01),polar(outer-.21,a,floor-.21),.132,.083,10);
    flange('rail-brass',a,inner-.11,outer+.14,floor-.29,floor-.18,.021);
   }
  }
  // A hinged gate opens over the ladder at the first bay.
  const count=9;
  for(let j=0;j<=count;j++){
   const a=start+(end-start)*j/count;
   beam('cabin-alloy',polar(outer,a,floor),polar(outer,a,floor+1.03),.054,.049,10);
   beam('rail-brass',polar(outer,a,floor-.02),polar(outer,a,floor+.13),.091);
   if(j===count)break;
   const next=start+(end-start)*(j+1)/count;
   for(const h of [.43,1.02])arc(j===0?'bronze':'cabin-alloy',outer,floor+h,j===0?.038:.047,a,next,2);
  }
  const ladder=start+.119,stile=4.06;
  for(const side of [-1,1]){
   const angle=ladder+side*.075;
   beam('rail-brass',polar(stile,angle,.55),polar(stile,angle,floor+1.25),.065);
   for(const h of [1.13,3.80,6.07])beam('cabin-alloy',polar(stile-.60,angle,h),polar(stile+.02,angle,h),.072);
  }
  for(let j=0;j<20;j++){
   const h=.68+j*.295;
   beam('cabin-alloy',polar(stile,ladder-.075,h),polar(stile,ladder+.075,h),.044,.044,8);
  }
  for(const h of [2.68,3.96,5.24]){
   for(let j=0;j<16;j++){
    const point=(n: number): Point3 => {const phi=-Math.PI/2+Math.PI*n/16;return polar(stile+.10+.53*Math.cos(phi),ladder+.13*Math.sin(phi),h);};
    beam('pressure-enamel',point(j),point(j+1),.033,.033,6);
   }
  }
 }
 buildOperatorPlatform();
 function buildSightGauge(): void {
  // Two isolation cocks admit water to the sight tube. A ruled enamel staff
  // sits immediately beside it so the operator can read through condensation.
  const sight=2.76;
  const sidePoint=(r: number, t: number, h: number): Point3 => {const q=polar(r,sight,h);return [q[0]-t*Math.sin(sight),h,q[2]+t*Math.cos(sight)];};
  const tube=(m: string, r: number, t: number, lo: number, hi: number, rad: number): void => beam(m,sidePoint(r,t,lo),sidePoint(r,t,hi),rad,rad,16);
  for(const h of [7.28,10.88]){
   beam('rail-brass',sidePoint(2.10,0,h),sidePoint(3.00,0,h),.144,.184);
   beam('cabin-alloy',sidePoint(2.57,0,h),sidePoint(2.72,0,h),.247,.247,24);
   tube('bronze',2.98,0,h-.12,h+.12,.225);
   beam('metal',sidePoint(2.98,.07,h),sidePoint(2.98,.37,h+.09),.072);
  }
  tube('optic',2.98,0,7.38,10.79,.142);
  tube('spindrift',3.095,0,7.44,9.48,.072);tube('mint',3.097,0,9.46,9.54,.084);
  for(const t of [-.19,.19])tube('cabin-alloy',2.98,t,7.31,10.83,.032);
  const staff=sidePoint(2.92,.31,9.08);
  k.box('porcelain',x+staff[0],y+staff[1],z+staff[2],.28,3.45,.084,[0,Math.PI/2-sight,0]);
  for(let j=0;j<15;j++){
   const h=7.53+j*.221;
   beam(j%5?'rubber':'bronze',sidePoint(2.98,.23,h),sidePoint(2.98,j%5?.32:.43,h),j%5?.014:.027,.014,6);
  }
  const supply: readonly Vec3[]=[[2.16,0,3.64],[2.94,0,3.64],[3.04,0,3.82],[3.04,0,7.04],[2.98,0,7.28]];
  for(let j=1;j<supply.length;j++)beam('rail-brass',sidePoint(...supply[j-1]!),sidePoint(...supply[j]!),.116,.116,12);
 }
 buildSightGauge();
 function buildIsolationValveAndLights(): void {
  // The isolation handwheel sits on the upstream inspection neck facing the approach.
  const nx=-.95,nz=-.312,cx=.35,cz=-.55;
  const outlet=(r: number, h: number, u = 0): Point3 => [cx+r*nx-u*nz,h,cz+r*nz+u*nx];
  beam('cabin-alloy',outlet(1.75,7.60),outlet(2.46,7.60),.61,.71,32);
  beam('rail-brass',outlet(2.43,7.60),outlet(2.62,7.60),.80,.80,40);
  beam('pressure-enamel',outlet(2.61,7.60),outlet(2.82,7.60),.66,.42,32);
  beam('metal',outlet(2.78,7.60),outlet(3.25,7.60),.13);
  for(let i=0;i<32;i++){
   const pt=(j: number, r: number, dist: number): Point3 => outlet(dist,7.60+r*Math.sin(j*Math.PI/16),r*Math.cos(j*Math.PI/16));
   beam('bronze',pt(i,.56,3.25),pt(i+1,.56,3.25),.078,.078,8);
   if(i%8===0)beam('rail-brass',pt(i,.08,3.23),pt(i,.54,3.25),.055);
   if(i%4===0)beam('metal',pt(i,.68,2.60),pt(i,.68,2.67),.061,.061,6);
  }
  cast('cabin-coating',[[-2.04,1.73,-2.33,.48,.40],[-2.06,2.12,-2.43,.43,.36],[-2.0,2.29,-2.46,.35,.32]]);
  beam('amber',[-2.03,2.28,-2.43],[-2.01,2.34,-2.43],.23);
  const lamp: Point3=[-3.02,10.85,2.33];
  beam('cabin-alloy',[-3.35,.51,.71],[-3.49,9.76,.71],.19,.105);
  beam('metal',[-3.49,9.76,.71],[-3.49,10.5,.71],.12);
  beam('metal',[-3.49,10.5,.71],lamp,.13);beam('grip-rubber',lamp,[-2.88,10.81,2.19],.33);
  beam('ice',[-2.89,10.815,2.20],[-2.85,10.80,2.16],.245);
 }
 buildIsolationValveAndLights();
}
