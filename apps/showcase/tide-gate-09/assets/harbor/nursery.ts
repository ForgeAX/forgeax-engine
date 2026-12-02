import type {MeshAsset} from '@forgeax/engine/types';
import {Kit,patch} from './kit.ts';
import type {Vec3} from './kit.ts';

import {plantClump} from './filter-plants.ts';

export interface NurseryBayVariant {
 readonly interior:MeshAsset;
 readonly glass:MeshAsset;
 readonly plants:MeshAsset|null;
}

// Build three reusable interior arrangements. Their silhouettes remain visible
// through the sloped outer glazing and the dark gap of the maintenance aisle.
export function nurseryBays(far=false,distant=false):NurseryBayVariant[]{
 const variants:NurseryBayVariant[]=[];
 for(let n=0;n<3;n++){
  const k=new Kit(),glass=new Kit(),plants=new Kit();
  for(let j=0;j<3;j++){
   const x=(j-1)*1.385,bulge=.17*(1-(x/2.14)**2);
   const pane=patch(2,2,(u,t)=>[[x+(u-.5)*1.30,.29+t*1.80,.244+bulge-t*.133],[0,.073,.997]]);
   glass.add('glass',pane,[0,0,0]);
  }
  if(distant){
   function buildDistantInterior() {
    // At this LOD, retain the broad bed, luminous fixtures and view through the pane.
    // The 26 mm secondary tubes are already subpixel at the changeover distance.
    k.box('verdigris',0,.47,-.74,3.81,.25,.67);
    k.box('garden',0,.61,-.74,3.63,.05,.59);
    k.box('verdigris',0,.74,-1.69,4.23,.61,.04);
    k.box('rubber',0,1.81,-1.61,4.21,.18,.12);
    for(const x of [-1.82,1.82])k.pipe('metal',[x,.12,-.92],[x,2.12,-.92],.037,.037,4,true);
    for(const x of [-1.4,0,1.4]){
     k.box('metal',x,2.02,-.91,1.04,.098,.29);
     k.box(n===1?'amber':'mint',x,1.966,-.91,.84,.012,.11);
    }
    if(n===1){
     for(const x of [-1.08,0,1.08]){
      k.pipe('verdigris',[x,.60,-.85],[x,1.56,-.85],.27,.22,8);
      k.box('lantern-glaze',x,1.03,-.597,.29,.62,.055);
     }
     k.pipe('metal',[-1.1,1.78,-.85],[1.83,1.78,-.85],.055,.055,6);
    }else{
     for(let i=0;i<5;i++){
      const seed=i+3+n*8,x=-1.62+i*.78,z=-.82+.105*Math.sin(seed*5.38);
      plantClump(plants,k,x,.62,z,seed,true,true);
     }
    }
   }
   buildDistantInterior();
   variants.push({interior:k.finish(),glass:glass.finish(),plants:n===1?null:plants.finish()});
   continue;
  }
  for(const x of [-1.82,1.82]){
   k.pipe('metal',[x,.12,-.92],[x,2.12,-.92],.037);
   k.pipe('bronze',[x,1.83,-.92],[x,2.16,-.43],.023);
  }
  k.box('verdigris',0,.47,-.74,3.81,.25,.67);
  k.box('garden',0,.61,-.74,3.63,.05,.59);
  k.box('metal',0,.57,-.374,3.81,.071,.049);
  k.box('verdigris',0,.74,-1.69,4.23,.61,.04);
  for(const v of [-1.65,-.55,.55,1.65])k.pipe('bronze',[v,.44,-1.62],[v,1.37,-1.62],.026);
  k.box('rubber',0,1.81,-1.61,4.21,.18,.12);
  for(const x of [-1.4,0,1.4]){
   k.box('metal',x,2.02,-.91,1.04,.098,.29);
   for(const side of [-1,1])k.box(n===1?'amber':'mint',x,1.966,-.91+side*.052,.84,.012,.018);
   for(const side of [-1,1])k.pipe('rubber',[x+side*.42,2.04,-.91],[x+side*.42,2.18,-.91],.018);
  }
  if(n===1){
   // Backwash sampling vessels with two sight levels and a shared return rail.
   for(let i=0;i<3;i++){
    const x=(i-1)*1.08;
    k.pipe('verdigris',[x,.60,-.85],[x,1.56,-.85],.27,.22);
    for(const y of [.67,1.42])k.pipe('bronze',[x,y,-.85],[x,y+.065,-.85],.282);
    k.box('lantern-glaze',x,1.03,-.597,.29,.62,.055);
    k.pipe('bronze',[x,1.55,-.85],[x,1.78,-.85],.057);
   }
   k.pipe('metal',[-1.1,1.78,-.85],[1.83,1.78,-.85],.055);
  }else{
   for(let i=0;i<(far?5:7);i++){
    const seed=i+3+n*8,x=-1.62+i*(far?.78:.55),z=-.82+.105*Math.sin(seed*5.38);
    plantClump(plants,k,x,.62,z,seed,far);
   }
  }
  variants.push({interior:k.finish(),glass:glass.finish(),plants:n===1?null:plants.finish()});
 }
 return variants;
}

export function collectorRoof(k:Kit,x:number,z:number):void{
 const rootY=18.81;
 // Windward head rises above the return gallery; the two glazed halves run
 // water into a bronze gutter at the trailing point.
 const pos=(t:number,u:number):Vec3=>{
  const theta=Math.PI*u,w=3.28-.82*t+.29*Math.sin(t*Math.PI),crest=3.12+2.41*t+.42*Math.sin(t*Math.PI);
  return [x-6.97+14.36*t,rootY+.33+crest*Math.sin(theta)**.78+.75*t,z+(.10+1.18*t)+w*Math.cos(theta)];
 };
 const point=(t:number,u:number):[Vec3,Vec3]=>{const p=pos(t,u);return [p,[0,.52,Math.cos(u*Math.PI)]];};
 k.add('glass',patch(16,16,point),[0,0,0]);
 for(let i=0;i<9;i++){
  const t=i/8;let last=pos(t,0);
  for(let j=1;j<=16;j++){const next=pos(t,j/16);k.pipe(i===8?'porcelain':'metal',last,next,i===8?.138:.066);last=next;}
 }
 for(const u of [.06,.32,.51,.68,.94]){
  let last=pos(0,u);
  for(let j=1;j<=16;j++){const next=pos(j/16,u);k.pipe(u===.51?'bronze':'verdigris',last,next,u===.51?.112:.055);last=next;}
 }
 for(const end of [0,1]){
  const cap=patch(12,2,(u,v)=>{const outer=pos(end,u);return [[outer[0],rootY+.30+(outer[1]-rootY-.30)*v,outer[2]],[end?1:-1,0,0]];});
  k.add('glass',cap,[0,0,0]);const left=pos(end,0),right=pos(end,1);k.pipe('bronze',left,right,.115);
  for(let i=1;i<8;i++){const p=pos(end,i/8);k.pipe('metal',[p[0],rootY+.31,p[2]],p,.056);}
 }
 for(let i=0;i<7;i++){
  const t=(i+.5)/7,top=pos(t,.5);
  k.pipe('metal',[top[0],top[1]-.17,top[2]],[top[0],top[1]-.64,top[2]],.032);
  k.box('porcelain',top[0],top[1]-.69,top[2],.64,.12,.63);
  k.box('mint',top[0],top[1]-.763,top[2],.55,.032,.51);
 }
}
