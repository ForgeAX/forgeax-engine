import {model,sel} from '@forgeax/engine/modeling';
import {type Kit, patch, type Vec3} from './kit.ts';
import {lettering} from './port-fittings.ts';

type Point3 = [number, number, number];

export const chartLamp: readonly [number, number, number]=[.22,4.51,2.23];
export const chartTarget: readonly [number, number, number]=[.55,2.62,.98];

// The street side is an open loggia. The roof turns down at the west end to
// shelter the stilling well, while the east end stays open for changing rolls.
export function chartHouse(k: Kit, x: number, y: number, z: number): void {
 const origin: Point3=[x,y,z],at=(u: number, h: number, d: number): Point3 => [x+u,y+h,z+d];
 const pipe=(m: string, a: Vec3, b: Vec3, r: number, s = r, n = 12): void => k.pipe(m,at(...a),at(...b),r,s,n);
 const box=(m: string, u: number, h: number, d: number, w: number, t: number, l: number): void => k.box(m,x+u,y+h,z+d,w,t,l);
 function loft(m: string, profiles: readonly (readonly Point3[])[], tile = 1.6): void {
  const shell=model(),op=shell.loft({profiles,segments:1,match:'index',material:'cast'});
  if(op.status==='failed')throw op.error;
  shell.orient(sel.all());shell.markSharp(sel.edges.dihedral('>',47));shell.uv.project({mode:'box',scale:tile});
  k.add(m,shell.toMesh({normals:{mode:'autoSmooth',angle:47}}).unwrap().mesh,origin,undefined,undefined,tile);
 }
 const perimeter: readonly (readonly [number, number])[]=[[-4.10,-1.70],[-3.32,-2.93],[2.41,-2.82],[3.90,-1.68],[4.04,.94],[3.48,2.13],[1.9,2.65],[-2.48,2.55],[-3.91,1.66]];
 const ring=(h: number, s: number): Point3[] => perimeter.map(([u,d]): Point3 => [s*u,h,s*d]);
 loft('limestone',[ring(-1.40,.89),ring(-.42,.94),ring(.50,1.00),ring(.72,1)]);
 loft('pressure-enamel',[ring(.72,1),ring(.80,1.035),ring(1.05,1.035),ring(1.15,.96)]);
 const corners: readonly (readonly [number, number])[]=[[-3.54,-1.48],[-2.87,-2.46],[2.26,-2.39],[3.35,-1.55]];
 for(let i=0;i<corners.length-1;i++){
  const a=corners[i]!,b=corners[i+1]!;
  const end=([u,d]: readonly [number, number]): Point3[] => [[u,1.1,d],[u,1.1,d-.24],[u,5.55,d-.24],[u,5.55,d]];
  loft('liner',[end(a),end(b)],2.4);
 }
 const arch: readonly (readonly [number, number])[]=[[-2.92,4.60],[-2.95,5.22],[-2.64,6.25],[-1.92,6.94],[-1.00,7.17],[-.08,6.98],[.94,6.14],[1.88,5.21],[2.64,4.70],[2.78,4.54],[2.66,4.39],[1.56,4.74],[.53,5.34],[-.50,5.87],[-1.62,5.88],[-2.35,5.39]];
 const roof=(u: number, s: number, dh: number): Point3[] => arch.map(([d,h]): Point3 => [u,h+dh,d*s]);
 loft('pressure-enamel',[roof(-4.10,.72,-.59),roof(-3.43,.94,-.20),roof(-1.86,1.03,0),roof(1.38,1.02,.17),roof(2.99,.99,.34),roof(4.14,.81,.26)]);
 for(const [u,s,dh] of [[-3.4,.95,-.19],[-1.86,1.04,.01],[1.38,1.03,.18],[3.02,1,.35]] as const){
  const seam=(pos: number, offset: number): Point3[] => arch.map(([d,h]): Point3 => [pos,h+dh+offset,d*s]);
  loft('rail-brass',[seam(u-.045,.017),seam(u+.045,.017)],.74);
 }
 for(const [u,d,h] of [[-3.72,1.32,4.55],[3.58,.78,5.12],[-3.17,-1.67,5.6],[3.0,-1.80,5.7]] as const){
  const cheek=(hh: number, w: number, dep: number, shift: number): Point3[] => [[u-w+shift,hh,d-dep],[u+w+shift,hh,d-dep],[u+w+shift,hh,d+dep*.4],[u+.5*w+shift,hh,d+dep],[u-w+shift,hh,d+dep*.8]];
  loft('cabin-coating',[cheek(1.09,.30,.36,0),cheek(1.47,.26,.30,0),cheek(h-.76,.14,.20,.09),cheek(h+.16,.25,.35,.13)],.79);
 }
 const lo=1.77,hi=3.38;
 pipe('cabin-coating',[.45,1.08,.55],[.45,1.43,.55],1.15,.99,48);
 pipe('cabin-alloy',[.45,1.40,.55],[.45,1.77,.55],.33,.38,32);
 for(const h of [lo,hi]){
  pipe('cabin-coating',[.45,h-.075,.55],[.45,h+.075,.55],1.017,1.017,72);
  pipe('rail-brass',[.45,h-.032,.55],[.45,h+.013,.55],1.035,1.035,72);
 }
 pipe('cabin-alloy',[.45,hi+.07,.55],[.45,hi+.19,.55],.72,.33,48);
 pipe('rail-brass',[.45,hi+.16,.55],[.45,hi+.33,.55],.18,.15,24);
 // The float wire passes over a grooved pulley to the recording carriage.
 const wx=-1.72,wz=1.18,ax=-1.34,ay=3.76;
 // The protected well has a sight window between its cast side walls.
 pipe('pressure-enamel',[wx,.72,wz],[wx,1.33,wz],.43,.43,40);
 const wrap=(material: string, a0: number, a1: number, y0: number, y1: number, r: number): void => {
  const shell=patch(40,1,(u,v): readonly [Vec3, Vec3] => {const a=a0+(a1-a0)*u;return [[wx+r*Math.sin(a),y0+v*(y1-y0),wz+r*Math.cos(a)],[Math.sin(a),0,Math.cos(a)]];});
  k.add(material,shell,origin);
 };
 wrap('cabin-coating',.98,2*Math.PI-.98,1.33,3.15,.43);
 wrap('glass',-.98,.98,1.35,3.12,.432);
 for(const h of [1.33,3.15]){
  k.ring('rail-brass',x+wx,y+h,z+wz,.438,.054,2*Math.PI,[Math.PI/2,0,0],48);
 }
 // Float sheave, common shaft and coaxial takeoff drum. The narrow second
 // cable runs over the return idler and clips to the sliding pen carriage.
 pipe('cabin-alloy',[ax,ay,.61],[ax,ay,1.36],.086,.086,24);
 const sheave=(u: number, h: number, d: number, r: number): void => {
  for(const face of [-.072,.072]){
   k.ring('rail-brass',x+u,y+h,z+d+face,r,.031,2*Math.PI,undefined,56);
  }
  k.ring('grip-rubber',x+u,y+h,z+d,r-.018,.050,2*Math.PI,undefined,56);
  for(let i=0;i<6;i++){
   const a=i*Math.PI/3;pipe('cabin-alloy',[u,h,d],[u+r*Math.cos(a),h+r*Math.sin(a),d],r*.087,r*.061);
  }
  pipe('bronze',[u,h,d-.091],[u,h,d+.086],r*.26,r*.26,28);
 };

 sheave(-.82,ay,1.39,.124);
 pipe('metal',[ax,ay+.207,1.39],[-.82,ay+.124,1.39],.018,.018,8);
 for(const u of [-.87,-.58])pipe('cabin-alloy',[u,1.24,1.40],[u,3.58,1.40],.041);
 // Conduit follows the wall to the chart drive's clock enclosure.
 const wire: readonly Vec3[]=[[-1.97,1.39,.70],[-2.04,1.29,-1.69],[-1.90,1.29,-1.85],[1.59,1.29,-1.85],[1.76,1.41,-1.75],[1.79,2.05,-1.60]];
 for(let j=1;j<wire.length;j++)pipe('cabin-alloy',wire[j-1]!,wire[j]!,.070,.070,10);
 const graduations=-.365;
 box('liner',graduations,2.60,1.60,.17,1.78,.030);
 for(let j=0;j<=16;j++){
  const h=1.80+j*.10;
  box(j%4?'porcelain':'amber',graduations+(j%4?.023:0),h,1.63,j%4?.066:.125,.014,.021);
 }
 // Spare stock is kept behind an insulated reel-change door at the dry end.
 for(const u of [1.86,2.52]){
  const section=(h: number, w: number, d: number): Point3[] => [[u-w,h,-1.60-d],[u+w,h,-1.60-d],[u+w,h,-1.60+d],[u-w,h,-1.60+d]];
  loft('cabin-coating',[section(1.16,.299,.27),section(3.17,.299,.27),section(3.30,.25,.23)],.8);
  box('rail-brass',u,2.13,-1.27,.052,.33,.068);
  for(let j=0;j<3;j++)box('grip-rubber',u,2.80+j*.088,-1.317,.38,.026,.024);
 }
 // An enamel fascia identifies the recorder from the public gallery.
 box('cabin-coating',.25,4.32,2.60,2.70,.33,.12);
 lettering(k,'TIDE GAUGE',x+.25,y+4.22,z+2.675,.19,'porcelain');
 box('cabin-alloy',chartLamp[0],4.53,2.17,1.75,.105,.23);
 box('ice',chartLamp[0],4.47,2.17,1.55,.028,.15);
 box('cabin-alloy',-2.32,4.16,1.93,.60,.135,.20);
 box('ice',-2.32,4.08,1.95,.46,.04,.12);
 for(const u of [-2.76,2.78]){
  pipe('rail-brass',[u,1.12,1.88],[u,1.99,1.88],.043);
  pipe('metal',[u,1.08,1.88],[u,1.26,1.88],.092);
 }
 // Short returns protect both ends and leave the service opening clear.
 for(const [edge,middle,sign] of [[-2.76,-2.31,-1],[2.78,1.67,1]] as const){
  pipe('rail-brass',[edge,1.965,1.88],[middle,1.965,1.88],.045);
  pipe('rail-brass',[middle,1.965,1.88],[middle-sign*.12,1.90,1.80],.044);
  pipe('cabin-alloy',[middle-sign*.12,1.90,1.80],[middle-sign*.12,1.11,1.80],.045);
 }
 // The intake descends outside the inspection sill and returns to the well.
 const feed: readonly Vec3[]=[[-3.82,-13,2.55],[-3.82,1.37,2.55],[-3.79,1.51,2.55],[-3.67,1.62,2.55],[-3.50,1.66,2.55],[-2.64,1.66,2.55],[-2.49,1.66,2.47],[-2.36,1.66,2.29],[-2.31,1.66,1.46],[-2.19,1.66,1.29],[-2.05,1.66,1.24]];
 for(let j=1;j<feed.length;j++)pipe('rail-brass',feed[j-1]!,feed[j]!,.119,.119,20);
 for(const h of [-4,.56,1.15])pipe('cabin-alloy',[-3.82,h,2.55],[-3.82,h+.096,2.55],.169,.169,24);
 for(const u of [-3.38,-2.85])pipe('cabin-alloy',[u,1.66,2.55],[u+.089,1.66,2.55],.185,.185,28);
 pipe('pressure-enamel',[-3.26,1.66,2.55],[-3.05,1.66,2.55],.18,.18,28);
 pipe('rail-brass',[-3.15,1.72,2.55],[-3.15,1.98,2.55],.059);
 k.ring('bronze',x-3.15,y+1.98,z+2.55,.166,.022,2*Math.PI,[Math.PI/2,0,0],32);
 for(const u of [-.13,.13])pipe('metal',[-3.15,1.98,2.55],[-3.15+u,1.98,2.55],.014);

}
