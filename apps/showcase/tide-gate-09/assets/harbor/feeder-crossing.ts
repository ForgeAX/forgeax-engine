import {model,sel} from '@forgeax/engine/modeling';
import {type Kit, patch, type Vec3} from './kit.ts';

import {feederZ,feederPiers} from './feeder-layout.ts';

type Point3 = [number, number, number];
const floorY=7.39;

function loft(k: Kit, mat: string, rings: readonly (readonly Point3[])[], tile = 0): void {
 const m=model(),op=m.loft({profiles:rings,segments:1,match:'index',material:'steel'});
 if(op.status==='failed')throw op.error;m.orient(sel.all());m.markSharp(sel.edges.dihedral('>',39));m.uv.project({mode:'box',scale:.68});
 k.add(mat,m.toMesh({normals:{mode:'autoSmooth',angle:39}}).unwrap().mesh,[0,0,0],[1,1,1],undefined,tile);
}
// Two turned returns stiffen the thin web of a rolled steel I section.
function girder(k: Kit, mat: string, path: (u: number) => Point3, steps: number, width: number, depth: (u: number) => number): void {
 const rings: Point3[][]=[];
 for(let i=0;i<=steps;i++){
  const u=i/steps,[x,y,z]=path(u),before=path(Math.max(0,u-.001)),after=path(Math.min(1,u+.001));
  const dx=after[0]-before[0],dy=after[1]-before[1],l=Math.hypot(dx,dy)||1,nx=-dy/l,ny=dx/l;
  const h=depth(u)*.5,w=width*.5,r=.024,t=.025;
  const section: readonly (readonly [number, number])[]=[[-w,-h],[-w,-h+r],[-t,-h+r],[-t,h-r],[-w,h-r],[-w,h],[w,h],[w,h-r],[t,h-r],[t,-h+r],[w,-h+r],[w,-h]];
  rings.push(section.map(([a,b]): Point3 => [x+nx*b,y+ny*b,z+a]));
 }
 loft(k,mat,rings,1.08);
}
function pipeMain(k: Kit, start: number, end: number, height: number, z: number, radius: number, far: boolean): void {
 const count=Math.ceil((end-start)/3.26),pitch=(end-start)/count;
 // Each pressure pipe seats in its own saddle. Flanged couplers line up with
 // the transverse frames; their dark gaskets break the run of painted steel.
 k.pipe('marine-enamel',[start,height,z],[end,height,z],radius,radius,far?12:24);
 for(let j=0;j<=count;j++){
  const x=start+j*pitch;
  if(far){
   k.pipe('verdigris',[x-.066,height,z],[x+.066,height,z],radius+.047,radius+.047,12);
   continue;
  }
  k.pipe('metal',[x-.066,height,z],[x-.021,height,z],radius+.047);
  k.pipe('rubber',[x-.021,height,z],[x+.021,height,z],radius+.029);
  k.pipe('verdigris',[x+.021,height,z],[x+.066,height,z],radius+.047);
  for(let b=0;b<6;b++){
   const a=b*Math.PI/3,y=height+(radius+.024)*Math.sin(a),zz=z+(radius+.024)*Math.cos(a);
   k.pipe('bronze',[x-.080,y,zz],[x+.074,y,zz],.012,.012,6);
  }
 }
}
function isolationValve(k: Kit, x: number, z: number, radius: number, y: number): void {
 k.pipe('verdigris',[x-.21,y,z],[x+.21,y,z],radius+.048,radius+.048,20);
 k.pipe('marine-enamel',[x,y,z],[x,y+.28,z],radius*.91,radius*1.12,16);
 k.pipe('metal',[x,y+.27,z],[x,y+.34,z],radius*1.19,radius*1.19,16);
 k.pipe('bronze',[x,y+.34,z],[x,y+.71,z],.042,.042,10);
 for(const side of [-1,1])k.pipe('verdigris',[x+side*radius*.8,y+.32,z],[x+side*.073,y+.61,z],.035,.046,8);
 k.pipe('metal',[x,y+.59,z],[x,y+.68,z],.095,.070,12);
 const height=y+.72,wr=.21;
 k.ring('rail-brass',x,height,z,wr,.020,Math.PI*2,[Math.PI/2,0,0],28);
 for(let n=0;n<4;n++){
  const a=n*Math.PI/2+.23;
  k.pipe('bronze',[x,height-.045,z],[x+wr*Math.cos(a),height,z+wr*Math.sin(a)],.021,.014,8);
 }
 k.pipe('metal',[x,height-.035,z],[x,height+.018,z],.050,.035,6);
}
function bow(k: Kit, left: number, right: number, side: number, far: boolean): void {
 const length=right-left,z=feederZ+1.04*side;
 const lift=length>20?3.07:1.15;
 const curve=(u: number): Point3 => [left+length*u,7.60+lift*4*u*(1-u),z];
 girder(k,'marine-enamel',curve,far?(length>20?16:10):(length>20?36:21),.23,u=>.16+.11*(Math.abs(u*2-1)**2));
 const wires=length>20?9:5;
 for(let n=1;n<wires;n++){
  const t=n/wires,x=left+length*t,top=curve(t),end: Point3=[x,7.52,z];k.pipe('metal',end,top,.026,.026,8);
  if(far)continue;
  const y=7.55+.18*(n%2);
  k.pipe('verdigris',[x,y,z],[x,y+.17,z],.057,.043);
  k.pipe('bronze',[x,y+.16,z],[x,y+.22,z],.051);
  k.pipe('metal',[x,top[1]-.079,z-.16],[x,top[1]-.079,z+.16],.041);
 }
 for(const x of [left,right]){
  const contour: readonly (readonly [number, number])[]=[[-.24,-.105],[.24,-.105],[.19,.066],[.073,.153],[-.078,.153],[-.19,.066]];
  loft(k,'verdigris',[-.158,.158].map(d=>contour.map(([xx,y]): Point3 => [x+xx,7.55+y,z+d])));
  k.pipe('rail-brass',[x,7.60,z-.187],[x,7.60,z+.187],.069);
 }
}
export function feederCrossing(k: Kit, far = false): void {
 const first=-23.18,last=33.42,z=feederZ;
 // The narrow inspection walk runs between the two pressure mains. Slotted
 // side gratings leave daylight on both sides of the structural stringers.
 for(const side of [-1,1]){
  girder(k,'verdigris',u=>[first+(last-first)*u,7.36,z+side*.59],6,.193,()=>.28);
  k.pipe('metal',[first,8.46,z+side*.53],[last,8.46,z+side*.53],.039);
  k.pipe('verdigris',[first,8.01,z+side*.53],[last,8.01,z+side*.53],.021);
 }
 const panel=.86,panels=Math.ceil((last-first)/panel);
 for(let i=0;i<panels;i++){
  const x=first+(last-first)*(i+.5)/panels,dx=(last-first)/panels;
  k.box('deck',x,floorY+.036,z,dx-.011,.088,.72,undefined,1.18);
  for(const side of [-1,1]){
   for(let j=far?1:0;j<(far?2:3);j++)k.box('metal',x+dx*(j-1)/3,7.42,z+side*.502,.037,.056,.29);
   if(i%3===0)k.pipe('verdigris',[x,7.43,z+side*.53],[x,8.46,z+side*.53],.036);
  }
  if(i%3===0){
   k.box('verdigris',x,7.276,z,.087,.146,2.60);
   for(const side of [-1,1]){
    const zz=z+side*(side>0?.96:1.02),r=side>0?.226:.167;
    k.pipe('metal',[x,7.32,zz],[x,7.49,zz],r*.67,r*.95);
   }
  }
 }
 pipeMain(k,first,last,7.64,z+.96,.221,far);pipeMain(k,first,last,7.59,z-1.02,.159,far);
 for(let span=1;span<feederPiers.length;span++)for(const side of [-1,1])bow(k,feederPiers[span-1]!,feederPiers[span]!,side,far);
 for(const [i,x] of feederPiers.entries()){
  k.pipe('limestone',[x,-1.39,z],[x,.11,z],1.03,.90);
  k.pipe('verdigris',[x,.09,z],[x,.19,z],.92);
  k.box('seam-metal',x,7.235,z,4.56,.16,1.78,undefined,1.13);
  for(const sign of [-1,1]){
   const cx=x+sign*1.91,zz=z+sign*.43;
   k.pipe('warm-lens',[cx-.32,7.19,zz],[cx+.32,7.19,zz],.036);
  }
  if(i===0||i===3){
   // Folded hoods shelter the isolation valves at each end of the crossing.
   isolationValve(k,x-.32,z+.96,.221,7.64);isolationValve(k,x+.52,z-1.02,.159,7.59);
   const shell=patch(12,5,(u,v): readonly [Vec3, Vec3] => {
    const ang=.04+Math.PI*.91*v,s=u-.5;
    return [[x+s*3.14,8.46+1.11*Math.sin(ang)+.14*s,z+1.44*Math.cos(ang)],[0,Math.sin(ang),Math.cos(ang)]];
   });k.add('seam-metal',shell,[0,0,0],[1,1,1],undefined,1.69);
   for(const s of [-1,1]){
    const xx=x+s*1.46;
    k.pipe('bronze',[xx,7.48,z-.87],[xx,8.75,z-1.26],.066);
    k.pipe('bronze',[xx,7.48,z+.87],[xx,8.53,z+1.41],.066);
   }
  }
 }
}
