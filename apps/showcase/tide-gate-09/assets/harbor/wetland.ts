import {patch} from './kit.ts';
import type {Kit} from './kit.ts';
import {plantClump} from './filter-plants.ts';

// Oxygenated nursery troughs flank a central drain. Independent blades and
// open seed casings preserve fine silhouettes in the gallery light.
function reed(k:Kit,x:number,y:number,z:number,a:number,h:number,w:number,reach:number,far:boolean):void{
 const c=Math.cos(a),s=Math.sin(a);
 const shape=patch(far?2:4,far?4:7,(u,t)=>{
  const e=Math.sin(Math.PI*(.022+.967*t))**.66,wid=w*e*(1-.76*t*t);
  const h2=h*(t-.15*t*t*t),l=reach*t*t+.011*Math.sin(5*t+a),q=(2*u-1)*wid;
  const spine=.20*wid*(1-Math.abs(2*u-1));
  return [[x+(l+spine)*c-q*s,y+h2,z+(l+spine)*s+q*c],[c,.16+.49*t,s]];
 });
 const uv=shape.attributes.uv as number[];
 for(let i=0;i<uv.length;i+=2){uv[i]=(.055+uv[i]*.89)/3;uv[i+1]=.02+.96*uv[i+1];}
 k.add('filter-botany',shape,[0,0,0]);
}
export function growFilterBed(k:Kit,z:number,rng:()=>number,far:boolean):void{
 const lower=.71;
 // Sintered ceramic growth rafts meet the feed header at the back; the open
 // lanes expose real running water between the planting rows.
 for(let row=0;row<3;row++){
  const cx=-18.82+row*1.48;
  k.box('verdigris',cx,.64,z,.79,.145,4.65);
  for(const dz of [-2.31,2.31])k.box('bronze',cx,.694,z+dz,.79,.07,.045);
  for(let j=0;j<7;j++){
   const xx=cx+(rng()-.5)*.37,zz=z-1.93+j*.63+(rng()-.5)*.22;
   const seed=10+row*13+j;
   if((j+row)%4===0){plantClump(k,k,xx,lower,zz,seed,far);continue;}
   const dir=rng()*Math.PI*2,high=.63+rng()*.78;
   for(let b=0;b<9;b++){
    const a=dir+b*2.399,fract=.47+.50*rng();
    reed(k,xx,lower,zz,a,high*fract,.024+.014*rng(),.13+.19*rng(),far);
   }
   if(j%3===0){
    const tip:[number,number,number]=[xx+.06*Math.cos(dir),lower+high*.98,zz+.06*Math.sin(dir)];
    k.pipe('stem',[xx,lower,zz],tip,.012,.007);
    k.pipe('bronze',[tip[0],tip[1]-.14,tip[2]],tip,.029,.019);
   }
  }
 }
 const lipX=-13.89,span=2.02;
 k.pipe('bronze',[lipX,.646,z-span],[lipX,.646,z+span],.052);
 const sheet=patch(32,8,(u,v)=>{
  const side=(u*2-1)*(span-.16*v),curve=.18*Math.sin(v*Math.PI/2);
  return [[lipX+curve,.641-.35*v*v,z+side],[.22+.76*v,1.-.89*v,0]];
 });
 k.add('spillway',sheet,[0,0,0]);
 k.box('tread',lipX+.15,.20,z,.52,.12,4.34);
 for(const dz of [-2.14,2.14])k.box('verdigris',lipX+.15,.33,z+dz,.52,.35,.11);
 k.box('bronze',lipX+.38,.29,z,.065,.20,4.31);
 k.box('mint',lipX+.35,.28,z,.021,.028,4.06);
}
