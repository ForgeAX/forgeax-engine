import {pressureLock} from './pressure-lock.ts';
import {bentRail} from './rail-fittings.ts';
import {patch} from './kit.ts';
import type {Kit,Vec3} from './kit.ts';
import {lettering} from './port-fittings.ts';

import {entryFlight as f,entryLength as length,entryPoint as at,entryRise as rise,entryUx as ux,entryUz as uz} from './gallery-access.ts';

export function galleryEntry(k:Kit):void{
 const angle=Math.atan2(-uz,ux),steps=15;
 for(let j=0;j<steps;j++){
  const t=(j+.5)/steps,h=rise((j+1)/steps),p=at(t,0,h);
  k.box('deck',p[0],h-.065,p[2],length/steps+.021,.13,f.width,[0,angle,0],.89);
  const lip=at(j/steps,0,h);
  k.box('bronze',lip[0],h-.012,lip[2],.040,.042,f.width,[0,angle,0]);
 }
 const land=at(1.154,0,f.top);
 k.box('deck',land[0],f.top-.083,land[2],length*.35,.166,f.width+.13,[0,angle,0],1.13);
 for(const side of [-1,1]){
  const s=f.width*.49*side;
  const rail=(t:number,h:number):Vec3=>at(t,s,rise(t)+h);
  for(const t of [.11,.42,.70,1,1.30])k.pipe('metal',rail(t,.01),rail(t,.93),.035);
  for(const h of [.46,.93]){
   if(h>.5){
    const end=rail(1.3,h),start=rail(.08,h);
    bentRail(k,[[start[0],start[1]-.18,start[2]],start,rail(1,h),end,[end[0],end[1]-.18,end[2]]],.042,.105);
   }else{
    k.pipe('metal',rail(.08,h),rail(1,h),.021);
    k.pipe('metal',rail(1,h),rail(1.3,h),.021);
   }
  }
  k.pipe('verdigris',rail(.02,-.18),rail(1,-.18),.129);
  k.pipe('bronze',rail(.25,-.20),at(.25,s,-.26),.103);
  k.pipe('bronze',rail(.90,-.20),at(.90,s,-.26),.103);
 }
 // Recessed sides return into the greenhouse. The pressure door and its
 // backlit transom give the flight an identifiable destination from below.
 const end=at(1.37,0,f.top),cross=(side:number,y:number,depth:number):Vec3=>at(1.37+depth/length,side,y);
 for(const s of [-1,1]){
  const a=cross(s*.93,4.48,0),b=cross(s*.93,6.87,0);k.pipe('verdigris',a,b,.106);
  k.pipe('bronze',cross(s*1.19,4.48,.20),cross(s*1.19,6.9,.20),.06);
  const wing=patch(4,2,(u,v)=>[cross(s*(.95+.98*u),4.48+2.35*v,.04+.41*u),[-ux,0,-uz]]);
  k.add('seam-metal',wing,[0,0,0],[1,1,1],undefined,1.35);
 }
 // Two separate pressure leaves carry capture rims around actual openings.
 // The test lamp and sight tube are behind the observation glass.
 for(const side of [-1,1]){
  const c=side*.439,centerY=5.89,rx=.224,ry=.283;
  const param=(u:number,r:number):[number,number]=>[rx*Math.cos(u*2*Math.PI)*r,ry*Math.sin(u*2*Math.PI)*r];
  const edge=(u:number,r:number,depth:number):Vec3=>{const [dx,dy]=param(u,r);return cross(c+dx,centerY+dy,depth);};
  const metal=patch(64,2,(u,v)=>{
   const [dx,dy]=param(u,1);
   const scale=Math.min(Math.abs(dx)>1e-7?.43/Math.abs(dx):1e7,
    Math.abs(dy)>1e-7?(dy>0?6.70-centerY:centerY-4.49)/Math.abs(dy):1e7);
   return [edge(u,.998+v*(scale-.998),.045),[-ux,0,-uz]];
  });
  const position=metal.attributes.position,uv=metal.attributes.uv as number[],origin=cross(c,4.49,.045);
  for(let i=0;i<position.length/3;i++){
   const lateral=-(position[3*i]-origin[0])*uz+(position[3*i+2]-origin[2])*ux;
   uv[2*i]=.5+side*lateral/.86;
   uv[2*i+1]=(position[3*i+1]-4.49)/2.21;
  }
  k.add('pressure-enamel',metal,[0,0,0]);
  const sight=patch(48,4,(u,v)=>[edge(u,v,.117+.015*v*v),[-ux,0,-uz]]);
  k.add('glass',sight,[0,0,0]);
  const col=side<0?'mint':'warm-lens';
  k.pipe('verdigris',cross(c-.087,5.53,.46),cross(c-.087,6.27,.46),.046);
  k.pipe(col,cross(c+.075,5.66,.47),cross(c+.075,6.11,.47),.038);
 }
 pressureLock(k,cross,Math.atan2(-ux,-uz));
 k.box('navy',end[0],6.86,end[2],.42,.31,2.16,[0,angle,0]);
 const face=cross(0,6.79,-.225);lettering(k,'09  FILTER',face[0],face[1],face[2],.125,'mint',Math.atan2(-ux,-uz));
 k.pipe('warm-lens',cross(-.70,6.68,-.11),cross(.70,6.68,-.11),.040);
}
