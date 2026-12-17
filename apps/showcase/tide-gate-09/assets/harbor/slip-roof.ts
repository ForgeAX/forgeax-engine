import {launchCantilever} from './launch-cantilever.ts';
import {extractionCowl} from './extraction-cowl.ts';
import {patch} from './kit.ts';
import type {Kit} from './kit.ts';

type Point3=[number,number,number];

// Each shed lifts its north edge to admit clerestory light and keep the lifting
// rail clear. Cantilevered portal frames free the quay side for the cable trolley.
export function maintenanceRoof(k:Kit):void{
 launchCantilever(k);
 for(let bay=0;bay<4;bay++){
  const z0=16.0+bay*4.60;
  const roof=(u:number,v:number):Point3=>[-20.32+16.68*u,5.08+2.34*Math.sin(Math.PI*u)**.71+1.32*v+.46*u,z0+4.56*v];
  const include=(col:number,row:number):boolean=>bay!==1||col<10||col>=17||row<1||row>=3;
  const shell=patch(25,4,(u,v)=>{
   const p=roof(u,v),a=roof(Math.min(.99999,u+.001),v),b=roof(Math.max(.00001,u-.001),v);
   const slope=(a[1]-b[1])/(a[0]-b[0]);return [p,[-slope,1,-.285]];
  },include);
  k.add('seam-metal',shell,[0,0,0],[1,1,1],undefined,3.0);
  const lining=patch(25,4,(u,v)=>{const p=roof(u,v);p[1]-=.074;return [p,[.45*Math.cos(Math.PI*u),-1,.28]];},include);
  k.add('verdigris',lining,[0,0,0]);
  for(const t of [.03,.97]){
   let prev=roof(0,t);
   for(let j=1;j<=21;j++){const next=roof(j/21,t);k.pipe('bronze',prev,next,.082);prev=next;}
  }
  const glazing=patch(24,3,(u,v)=>{const p=roof(u,1);p[1]-=1.23*(1-v);return [p,[0,0,1]];});
  k.add('lantern-glaze',glazing,[0,0,0]);
  for(const u of [.12,.29,.46,.63,.80,.94]){
   const high=roof(u,.99),low:Point3=[high[0],high[1]-1.24,high[2]];
   k.pipe('metal',low,high,.060);
  }
  if(bay===1)extractionCowl(k,roof);
  if(bay>=2){
   // Splash-proof footlights graze the machined spring and the face of the web.
   const x=-3.45,z=z0+.92;
   k.box('tread',x,.052,z,.35,.104,.38);
   k.pipe('metal',[x,.084,z],[x,.232,z],.095);
   k.pipe('verdigris',[x+.031,.23,z+.04],[x-.035,.40,z-.025],.139,.169);
   k.pipe(bay===2?'warm-lens':'spindrift',[x-.035,.399,z-.025],[x-.040,.416,z-.030],.137);
   for(const s of [-1,1])k.pipe('bronze',[x+s*.12,.20,z],[x+s*.13,.36,z-.016],.017);
  }
  for(const sign of [-1,1])for(const t of [.19,.45,.74]){
   if(bay===0&&sign>0)continue;
   const a=t*Math.PI*.5,x=-11.93+sign*7.72*Math.cos(a),y=2.36+4.79*Math.sin(a);
   const seat=roof((x+20.32)/16.68,.22/4.56);
   if(seat[1]>y+.16){
    k.pipe('verdigris',[x,y+.04,z0+.22],seat,.065,.047);
    k.box('metal',x,seat[1]-.045,z0+.22,.23,.087,.40);
   }
  }
  // The cross ties land on the inner chord. Service lamps hang below the
  // inspection bridge and throw light across the webs instead of into the sky.
  const zz=z0+.22;
  if(bay===1||bay===2){
   const x=bay===1?-14.72:-9.24,h=bay===1?5.70:5.98;
   k.pipe('metal',[x,roof((x+20.32)/16.68,.05)[1]-.36,zz],[x,h+.10,zz],.037);
   k.pipe('verdigris',[x,h+.14,zz],[x,h,zz],.105,.187);
   k.ell(bay===1?'amber':'ice',x,h-.014,zz,.169,.037,.169);
  }
 }
 for(const x of [-14.0,-9.48])k.pipe('ochre',[x,5.0,16.04],[x,5.0,34.2],.135);
}
