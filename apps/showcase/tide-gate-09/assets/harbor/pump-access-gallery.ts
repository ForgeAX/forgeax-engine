import type {Kit} from './kit.ts';
import {patch} from './kit.ts';
import {galleryDeck,servicePassage} from './market-route.ts';
import {recoveryLocal} from './recovery-site.ts';

type Vec3 = [number, number, number];

const lerp=(a: readonly [number, number, number],b: readonly [number, number, number],t: number): Vec3=>[a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t,a[2]+(b[2]-a[2])*t];
const lift=([x,y,z]: readonly [number, number, number],h: number): Vec3=>[x,y+h,z];
export function pumpAccessGallery(k: Kit): void{
 const edges=galleryDeck.map(row=>row.map(recoveryLocal) as [Vec3, Vec3]);
 for(let i=1;i<edges.length;i++){
  const [al,ar]=edges[i-1],[bl,br]=edges[i];
  const pos=(u: number,v: number): Vec3=>lerp(lerp(al,ar,v),lerp(bl,br,v),u);
  const d=Math.hypot(...bl.map((v,j)=>v-al[j])),n=Math.ceil(d/.57);
  const floor=patch(1,1,(v,u)=>[pos(u,v),[0,1,0]]);
  k.add('deck',floor,[0,0,0],[1,1,1],undefined,.88);
  for(const side of [0,1]){
   const a=pos(0,side),b=pos(1,side);
   k.pipe('seam-metal',lift(a,-.24),lift(b,-.24),.21,.21,8);
   k.pipe('rail-brass',lift(a,.87),lift(b,.87),.048,.048,10);
   k.pipe('metal',lift(a,.40),lift(b,.40),.024,.024,7);
   const count=Math.ceil(d/1.74);
   for(let j=0;j<count;j++){
    const p=lerp(a,b,j/count);
    k.pipe('metal',lift(p,-.10),lift(p,.85),.051,.037,8);
    k.pipe('bronze',lift(p,-.10),lift(p,.047),.092,.087,8);
   }
  }
  for(let j=0;j<n;j++){
   const p=pos(j/n,.019),q=pos(j/n,.981);
   k.pipe('metal',lift(p,.006),lift(q,.006),.016,.016,6);
  }
  for(const side of [.12,.88]){
   const p=pos(0,side),q=pos(1,side);
   k.pipe('verdigris',lift(p,-.74),lift(q,-.74),.115,.115,8);
   k.pipe('bronze',lift(p,-.23),lift(lerp(p,q,.5),-.77),.061,.061,7);
   k.pipe('bronze',lift(lerp(p,q,.5),-.77),lift(q,-.23),.061,.061,7);
  }
  if(i===2||i===4){
   const p=pos(1,.5),top=lift(p,-.26),base: Vec3=[p[0]+.87,-6.25,p[2]+1.26];
   k.pipe('limestone',lift(base,-.43),lift(base,.38),.78,.61,12);
   k.pipe('verdigris',base,top,.38,.23,12);
   k.pipe('bronze',lerp(base,top,.75),lift(pos(1,.02),-.24),.115,.085,8);
   k.pipe('bronze',lerp(base,top,.75),lift(pos(1,.98),-.24),.115,.085,8);
  }
 }
 function buildServicePassage(): void {
  const [a,b]=edges.at(-1)!;
  const passage=servicePassage.map(row=>row.map(recoveryLocal) as [Vec3, Vec3]);
  const [openLeft,openRight]=passage[0];
  for(const [start,end] of [[a,openLeft],[openRight,b]] as const){
   for(const h of [.40,.87])k.pipe(h>.5?'rail-brass':'metal',lift(start,h),lift(end,h),h>.5?.048:.024,undefined,9);
  }
  for(const p of [a,b,openLeft,openRight])k.pipe('metal',lift(p,-.15),lift(p,.87),.055,.047,8);
  for(let i=1;i<passage.length;i++){
   const [al,ar]=passage[i-1],[bl,br]=passage[i];
   const pos=(u: number,v: number): Vec3=>lerp(lerp(al,ar,v),lerp(bl,br,v),u);
   const normal: Vec3=i===1?[0,1,(al[1]-bl[1])/(bl[2]-al[2])]:[0,1,0];
   k.add('deck',patch(1,1,(v,u)=>[pos(u,v),normal]),[0,0,0],[1,1,1],undefined,.82);
   for(const edge of [0,1]){
    const start=pos(0,edge),end=pos(1,edge);
    k.pipe('seam-metal',lift(start,-.085),lift(end,-.085),.104,.104,8);
    if(i===1){
     k.pipe('rail-brass',lift(start,.87),lift(end,.87),.052,.048,10);
     k.pipe('metal',lift(start,.42),lift(end,.42),.032,.031,8);
     for(const u of [.49,1])k.pipe('verdigris',lift(pos(u,edge),-.06),lift(pos(u,edge),.86),.050,.046,8);
    }
   }
   for(let j=1;j<=(i===1?8:2);j++){
    const u=j/(i===1?9:3);k.pipe('metal',lift(pos(u,.04),.012),lift(pos(u,.96),.012),.022,.018,8);
   }
  }
 }
 buildServicePassage();
}
