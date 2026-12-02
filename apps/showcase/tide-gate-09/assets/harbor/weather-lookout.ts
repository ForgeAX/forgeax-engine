import type {Kit} from './kit.ts';
import {skin} from './lantern-quarter.ts';

type Point2=[number,number];
type Point3=[number,number,number];

// The two side frames carry the pilot's fog lookout over its glazed gallery.
// The gap between them remains open from the quay. A maintenance stair and
// shaded observation windows occupy the short arm below the wind instrument.
export function weatherLookout(k:Kit):void{
 const bevel=(x:number,y:number,z:number,width:number,depth:number,skew=0):Point3[]=>{
  const w=width/2,d=depth/2;
  return ([[-w,-d*.70],[-w*.69,-d],[w*.65,-d],[w,-d*.52],[w,d*.55],[w*.66,d],[-w*.73,d],[-w,d*.49]] as readonly Point2[])
   .map(([xx,zz]):Point3=>[x+xx,y+skew*xx,z+zz]);
 };
 for(const side of [-1,1]){
  const stages:readonly (readonly [number,number,number,number])[]=[[-3.6,0,3.28,3.63],[-3.9,1.36,2.76,3.39],[-3.47,4.42,2.14,2.86],[-1.9,10.68,1.28,1.86],[.38,15.76,.93,1.23],[2.75,18.42,.38,.67]];
  const xx=(u:number,y:number):number=>u+side*(1.84+.101*y),zz=(y:number):number=>side*(1.84-.054*y);
  skin(k,'porcelain',stages.map(([u,y,w,d])=>bevel(xx(u,y),y,zz(y),w,d)));
  const path:Point3[]=stages.slice(1).map(([u,y,w]):Point3=>[xx(u,y)-w*.48,y,zz(y)+side*.23]);
  for(let i=1;i<path.length;i++)k.pipe('bronze',path[i-1],path[i],i<3?.151:.097,undefined,8);
  const foot=bevel(xx(-3.6,0),.1,zz(0),3.7,4.1);
  skin(k,'metal',[foot,bevel(xx(-3.6,0),.46,zz(0),3.68,4.12)]);
 }
 const outline=(u:number,h:number,r:number):Point3=>{
  const a=u*Math.PI*2,shape=1+.19*Math.cos(a);
  return [1.65+(6.45*shape*r)*Math.cos(a),h+.112*(6.45*shape*r)*Math.cos(a),.22+3.13*r*Math.sin(a)];
 };
 const ring=(h:number,r:number):Point3[]=>Array.from({length:28},(_,i)=>outline(i/28,h,r));
 skin(k,'bronze',[ring(7.61,.53),ring(8.42,.93),ring(8.73,1.03)]);
 skin(k,'lantern-glaze',[ring(8.76,.985),ring(10.66,.87)]);
 for(let i=0;i<24;i++){
  const arc=i/24;
  k.pipe('metal',outline(arc,8.78,.989),outline(arc+.008,10.67,.879),.067,.069,7);
  if(i%4===0)k.pipe('ice',outline(arc+.006,9.16,.972),outline(arc+.035,9.16,.972),.107,.107,6);
 }
 skin(k,'porcelain',[ring(10.65,.90),ring(10.87,1.065),ring(11.10,1.08),ring(11.37,.82),ring(11.54,.55)]);
 for(const side of [-1,1]){
  k.pipe('metal',[-5.12,.64,side*2.05],[-2.14,7.96,side*1.63],.17,.13,8);
  for(let i=0;i<14;i++){
   const u=i/14,xx=-5.12+2.98*u,yy=.64+7.32*u,zz=side*(2.05-.42*u);
   k.pipe('bronze',[xx-.45,yy,zz],[xx+.45,yy,zz],.068,.06,6);
  }
 }
 const horn:Point3=[3.35,17.15,.3];
 k.pipe('metal',[-.16,14.94,-.19],horn,.28,.20,9);
 k.pipe('bronze',horn,[5.62,17.32,.3],.20,.13,9);
 k.pipe('signal',[5.62,17.32,.3],[5.94,17.34,.3],.20,.145,9);
}
