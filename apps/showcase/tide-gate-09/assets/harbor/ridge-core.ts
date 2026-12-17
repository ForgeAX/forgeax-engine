import {skin} from './lantern-quarter.ts';
import type {Kit} from './kit.ts';
import {patch} from './kit.ts';

type Vec3 = [number, number, number];

const tau=Math.PI*2;
const ring=(x: number,y: number,z: number,rx: number,rz: number,n=40): Vec3[]=>Array.from({length:n},(_,i): Vec3=>[x+rx*Math.cos(tau*i/n),y,z+rz*Math.sin(tau*i/n)]);

// From the lower harbor the galleries read as vaulted bays. From the uphill
// street their rear is a continuous three-level pumping and storage building.
export function ridgeCore(k: Kit,far=false): void{
 const shell=(x: number,y: number,z: number,rx: number,rz: number): Vec3[]=>ring(x,y,z,rx,rz,far?20:40);
 skin(k,'limestone',[shell(0,-10.2,0,18.9,10.9),shell(0,-.8,0,18.3,10.6),shell(0,1.49,0,17.8,10.1),shell(0,1.92,0,18.36,10.47)]);
 for(let level=0;level<3;level++){
  const x=-1.17*level,z=-1.63*level,y=2+5.05*level,rx=14.89-2.15*level,rz=6.95-1.35*level;
  const loop=(dy: number,margin: number): Vec3[]=>shell(x,y+dy,z,rx+margin,rz+margin);
  skin(k,'seam-metal',[loop(-.33,.04),loop(1.10,-.05),loop(3.88,-.33),loop(4.42,-.53)]);
  skin(k,'porcelain',[loop(4.11,-.31),loop(4.32,.24),loop(4.57,.19),loop(4.63,-.19)]);
  // North clerestory and twelve independently framed opaque service modules.
  for(let bay=0;bay<12;bay++){
   const v=1.10*Math.PI+bay/12*.70*Math.PI,d=.70*Math.PI/12;
   const at=(u: number,h: number,r: number): Vec3=>[x+(rx+r)*Math.cos(v+d*u),y+h,z+(rz+r)*Math.sin(v+d*u)];
   const glass=patch(far?1:3,1,(u,w)=>[at(.08+.84*u,1.14+w*1.94,.07),[Math.cos(v+d*u),0,Math.sin(v+d*u)]]);
   k.add(bay%4===2?'amber':'lantern-glaze',glass,[0,0,0]);
   if(!far||bay%2===0)k.pipe('bronze',at(.04,.68,.13),at(.04,3.63,.02),.080,.069,7);
   k.pipe('metal',at(.03,3.23,.23),at(.96,3.23,.23),.091,.091,7);
  }
 }
 const z=-4.74;
 k.box('seam-metal',-1.56,15.83,z,19.7,2.54,7.28,undefined,2.36);
 for(let i=0;i<8;i++){
  const x=-10.10+i*2.44;
  k.box('lantern-glaze',x,16.39,z-3.66,2.26,1.54,.06);
  k.box('metal',x-1.17,16.31,z-3.78,.087,1.76,.065);
  if(i%3===0)k.box('amber',x,15.81,z-3.72,1.52,.068,.063);
 }
 // Close the rear greenhouse gables where the curved roof meets its seat.
 for(const [x,normal] of [[-11.34,-1],[8.26,1]] as const){
  k.add('lantern-glaze',patch(far?8:16,far?1:3,(u,v)=>[[x,17.17+3.9*Math.sin(u*Math.PI)*v,z+(u-.5)*6.90],[normal,0,0]]),[0,0,0]);
  k.pipe('bronze',[x,17.17,z],[x,20.99,z],.074,.058,8);
 }
}
