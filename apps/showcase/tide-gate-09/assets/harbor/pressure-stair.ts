import {model,sel} from '@forgeax/engine/modeling';
import type {Kit} from './kit.ts';

type Vec3 = readonly [number, number, number];

// Two open flights take the gallery inland past the station feed and up to
// the next terrace. Workers can see the valve landing through the stringers.
export function pressureStair(k: Kit,lower: Vec3,upper: Vec3): void{
 const [x,y,z]=lower,dx=upper[0]-x,dz=upper[2]-z,rise=upper[1]-y;
 const mid=rise*.5,first: Vec3=[.18,0,-.78],turn: Vec3=[9.42,mid,-1.75];
 const back: Vec3=[9.40,mid,dz+.51],top: Vec3=[dx,rise,dz+.36],half=.83;
 const station=(p: Vec3): [number, number, number]=>[x+p[0],y+p[1],z+p[2]];
 const rod=(m: string,a: Vec3,b: Vec3,r: number,s=r,n=8): void=>k.pipe(m,station(a),station(b),r,s,n);
 function plate(m: string,profiles: readonly (readonly [number, number, number][])[],tile=1.15): void{
  const a=model(),op=a.loft({profiles,match:'index',material:'fold'});if(op.status==='failed')throw op.error;
  a.orient(sel.all());a.markSharp(sel.edges.dihedral('>',42));a.uv.project({mode:'box',scale:tile});
  k.add(m,a.toMesh({normals:{mode:'autoSmooth',angle:42}}).unwrap().mesh,lower,undefined,undefined,tile);
 }
 function flight(a: Vec3,b: Vec3): void{
  const length=Math.hypot(b[0]-a[0],b[2]-a[2]),ex=(b[0]-a[0])/length,ez=(b[2]-a[2])/length;
  const local=(run: number,h: number,side: number): [number, number, number]=>[a[0]+ex*run-ez*side,h,a[2]+ez*run+ex*side];
  const n=23,step=length/n,dy=(b[1]-a[1])/n;
  const edge=(run: number,side: number): [number, number, number]=>local(run,a[1]+(b[1]-a[1])*run/length,side);
  for(const side of [-1,1]){
   const channel=(run: number): [number, number, number][]=>{const p=edge(run,half*side);return ([[-.083,-.25],[-.082,-.046],[-.14,-.032],[-.14,.025],[.105,.025],[.105,-.025],[.014,-.042],[.014,-.258],[.113,-.265],[.113,-.307],[-.14,-.307],[-.14,-.265]] as const).map(([d,h]): [number, number, number]=>[p[0]-ez*d,p[1]+h,p[2]+ex*d]);};
   plate('pressure-enamel',[channel(0),channel(length)]);
   const rail=(q: number,h: number): [number, number, number]=>{const p=edge(q,side*half);return [p[0],p[1]+h,p[2]];};
   for(let j=0;j<=5;j++){
    const q=length*j/5;
    rod('cabin-alloy',rail(q,.018),rail(q,.98),.040,.037);
    rod('rail-brass',rail(q,-.073),rail(q,.095),.075,.061);
   }
   for(const [h,r] of [[.52,.022],[1.0,.046]] as const)rod(h>.6?'rail-brass':'cabin-alloy',rail(0,h),rail(length,h),r,r,12);
  }
  for(let j=0;j<n;j++){
   const base=j*step,h=a[1]+(j+1)*dy;
   // Each tread is a folded nose with four drainage bars behind it.
   const lip=(side: number): [number, number, number][]=>([[0,-.081],[-.02,-.048],[-.02,-.011],[.003,.012],[.073,.012],[.084,-.013],[.071,-.043],[.015,-.043],[.015,-.081]] as const).map(([q,dh])=>local(base+q,h+dh,side));
   plate(j%5?'cabin-alloy':'rail-brass',[lip(-half+.018),lip(half-.018)],.51);
   for(let b=1;b<=4;b++){
    const pos=local(base+.077+(step-.077)*(b-.5)/4,h-.018,0);
    k.box('tread',x+pos[0],y+pos[1],z+pos[2],(step-.077)*.172,.045,1.58,[0,-Math.atan2(ez,ex),0]);
   }
   if(j%5===1){
    const left=local(base+.037,h+.014,-.76),right=local(base+.037,h+.014,-.58);
    rod('spindrift',left,right,.016,.016,6);
   }
  }
 }
 flight(first,turn);flight(back,top);
 const plank=(cx: number,h: number,cz: number,w: number,d: number): void=>k.box('deck',x+cx,y+h-.09,z+cz,w,.18,d,undefined,.94);
 plank(-.40,0,-.54,1.36,2.04);plank(10.03,mid,(turn[2]+back[2])*.5,1.47,turn[2]-back[2]+1.97);
 const endX=10.72;
 for(const H of [mid+.48,mid+1.00])rod('rail-brass',[endX,H,back[2]-.88],[endX,H,turn[2]+.91],.043);
 for(const zz of [back[2]-.88,(back[2]+turn[2])*.5,turn[2]+.91]){
  rod('cabin-alloy',[endX,-1.86,zz],[endX,mid+1.0,zz],.105,.047);
  rod('metal',[endX-2.04,-1.74,zz],[endX,mid-.26,zz],.086,.075);
 }
 // The station riser continues below the switchback landing. Two bolted
 // unions allow removal of the span without unseating the vertical main.
 const supply: readonly Vec3[]=[[-1.0,-.55,-1.49],[5.29,-.55,-1.49],[5.65,-.55,-1.35],[5.85,-.55,-.96],[5.85,-.55,4.10],[5.96,-.55,4.49],[6.31,-.55,4.70],[7.77,-.55,4.70]];
 for(let i=1;i<supply.length;i++)rod('rail-brass',supply[i-1],supply[i],.17,.17,16);
 for(const u of [.22,.77]){
  const A=supply[0],B=supply[1],joint=(t: number,h=0): [number, number, number]=>[A[0]+(B[0]-A[0])*t,A[1]+h,A[2]+(B[2]-A[2])*t];
  rod('cabin-alloy',joint(u),joint(u+.021),.242,.242,18);
  rod('metal',joint(u+.011,-.68),joint(u+.011,-.16),.085);
 }
}
