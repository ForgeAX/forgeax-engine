import {createSphereGeometry} from '@forgeax/engine/geometry';
import type {MeshAsset} from '@forgeax/engine/types';
import {galleryDischarge} from './discharge.ts';
import {inStairDoor} from './gallery-access.ts';
import {model,sel} from '@forgeax/engine/modeling';
import type {Kit} from './kit.ts';
import {patch} from './kit.ts';

type Vec3 = [number, number, number];

const distantRoot=createSphereGeometry(1,8,5).unwrap();
const tau=2*Math.PI;
const mix=(a: number,b: number,t: number): number=>a+(b-a)*t;

function soffitBracket(): MeshAsset{
 const m=model(),section: readonly (readonly [number, number])[]=[[-.028,-.275],[.035,-.30],[.542,-.005],[.602,.076],
  [.602,.107],[.548,.139],[.018,.139],[-.028,.102]];
 const profiles=[-.043,.043].map(x=>section.map(([depth,height]): Vec3=>[x,height,depth]));
 m.loft({profiles,segments:1,match:'index',material:'bracket'});
 m.orient(sel.all());m.markSharp(sel.edges.dihedral('>',38));m.uv.project({mode:'box',scale:1});
 return m.toMesh({normals:{mode:'autoSmooth',angle:38}}).unwrap().mesh;
}

// A ring of open vaulted bays carries the filter beds. The warm inner wall and
// maintenance deck are set behind the piers so that each opening has real depth.
export function pumpGallery(k: Kit,x: number,z: number,far=false): void{
 const solid=(cols: number)=>(i: number): boolean=>!inStairDoor(-tau*(i+.5)/cols);
 const p=(a: number,r: number,h: number): Vec3=>[x+(12.6+r)*Math.cos(a),h,z+(7.45+r)*Math.sin(a)];
 const deck=patch(64,1,(u,v)=>{const a=-tau*u;return [p(a,-2.7+3.65*v,4.06),[0,1,0]];},solid(64));
 k.add('limestone',deck,[0,0,0],[1,1,1],undefined,3.4);
 // The gallery floor has a rolled edge, drained underside and brackets.
 // Visible from the exterior stairs, the access grille leaves real gaps
 // between its blades and the darker backing sheet.
 const soffit=patch(72,4,(u,v)=>{
  const a=-tau*u,r=-.69+1.73*v;return [p(a,r,4.33-.082*Math.sin(v*Math.PI)),[0,-1,0]];
 },solid(72));
 k.add('seam-metal',soffit,[0,0,0],[1,1,1],undefined,1.25);
 const fascia=patch(72,3,(u,v)=>{const a=-tau*u;return [p(a,1.035,4.33+.175*v),[Math.cos(a),0,Math.sin(a)]];},solid(72));
 k.add('seam-metal',fascia,[0,0,0],[1,1,1],undefined,1.40);
 const bracket=soffitBracket();
 for(let j=0;j<40;j++){
  const a=tau*j/40,b=tau*(j+1)/40,c=(a+b)*.5;
  if(inStairDoor(c))continue;
  k.pipe('bronze',p(a,1.05,4.38),p(b,1.05,4.38),.034);
  k.pipe('verdigris',p(a,-.34,4.295),p(a,1.04,4.295),.056);
  if(j%2===0){
   const anchor=p(c,.427,4.15),yaw=Math.atan2(Math.cos(c),Math.sin(c));
   k.add('verdigris',bracket,anchor,[1,1,1],[0,yaw,0]);
   const shoe=p(c,.417,4.095),seat=p(c,.935,4.295);
   k.box('metal',...shoe,.225,.50,.058,[0,yaw,0]);
   k.box('metal',...seat,.163,.036,.226,[0,yaw,0]);
   for(const y of [3.93,4.23])for(const da of [-.006,.006]){
    k.pipe('bronze',p(c+da,.443,y),p(c+da,.471,y),.025);
   }
  }
  if(j<4||j>16)continue;
  for(let rail=0;rail<4;rail++){
   const depth=.12+rail*.18;
   k.pipe('metal',p(a+.006,depth,4.253),p(b-.006,depth,4.253),.023);
  }
 }
 const wall=patch(64,2,(u,v)=>{const a=-tau*u;return [p(a,-2.35,4*v),[Math.cos(a),0,Math.sin(a)]];});
 k.add('seam-metal',wall,[0,0,0],[1,1,1],undefined,3.4);
 for(let n=0;n<12;n++){
  const center=tau*(n+.5)/12,half=tau/24;
  if(n===3)continue;
  const pos=(u: number,v: number): Vec3=>{
   const a=center+half*(2*u-1), soffit=1.50+2.21*Math.sqrt(Math.max(0,1-(2*u-1)**2));
   return p(a,.38,soffit+v*(4.43-soffit));
  };
  const apron=patch(24,4,(u,v)=>{const a=center+half*(2*u-1);return [pos(u,v),[Math.cos(a),0,Math.sin(a)]];});
  k.add('limestone',apron,[0,0,0],[1,1,1],undefined,3.6);
  const aisle=patch(9,2,(u,v)=>{const a=center+half*(2*u-1);return [p(a,-1.51+2.03*v,.34),[0,1,0]];});
  k.add('deck',aisle,[0,0,0],[1,1,1],undefined,2.75);
  if(n%3!==2){
   // Isolation line with a flanged takeoff and a caged sight glass.
   const a=center-.095,b=center+.105;
   k.pipe('verdigris',p(a,-2.02,2.44),p(b,-2.02,2.44),.087);
   for(const t of [a,center+.067,b]){
    k.pipe('bronze',p(t-.006,-2.02,2.44),p(t+.006,-2.02,2.44),.124);
    k.pipe('metal',p(t,-2.34,2.44),p(t,-2.05,2.44),.056);
   }
   k.pipe('verdigris',p(center+.066,-2.03,.37),p(center+.066,-2.03,2.44),.098);
   for(const h of [.62,1.27,2.02])k.pipe('bronze',p(center+.066,-2.03,h),p(center+.066,-2.03,h+.079),.129);
   k.pipe('navy',p(a,-2.21,.67),p(a,-1.96,.67),.156);
   k.pipe('metal',p(a,-2.05,.68),p(a,-2.05,1.61),.091);
   k.pipe('ice',p(a,-2.049,.81),p(a,-2.049,1.48),.082);
   for(const h of [.77,1.47])k.pipe('bronze',p(a,-2.05,h),p(a,-2.05,h+.095),.12);
   for(const da of [-.011,.011])k.pipe('bronze',p(a+da,-1.99,.87),p(a+da,-1.99,1.49),.012);
   k.pipe('verdigris',p(center,-2.11,1.36),p(center,-1.61,1.36),.223);

  }
 }
 galleryDischarge(k,x,z,far);
}

// A trailing cluster uses a tapered stem, paired folding leaves and flower
// racemes. At promenade distance the purple tips separate from the green canopy.
export function trailingBed(k: Kit,x: number,y: number,z: number,angle: number,seed: number,far=false): void{
 const cs=Math.cos(angle),sn=Math.sin(angle);
 const sample=(row: number,t: number): Vec3=>{const wave=Math.sin(seed+row*1.3+t*4.8);
  const side=(row-3)*.196+wave*.16;const out=.24+Math.sin(t*Math.PI)*.18;
  return [x+out*cs-side*sn, y-t*(1+.81*(.5+.5*Math.sin(seed+row*2.4))),z+out*sn+side*cs];};
 for(let row=0;row<7;row++){
  const main=sample(row,.0);
  if(far)k.add('garden',distantRoot,[main[0],y+.06,main[2]],[.40,.18,.31]);
  else k.ell('garden',main[0],y+.06,main[2],.40,.18,.31);
  let prev=main;
  for(let j=1;j<=6;j++){
   const t=j/6,p=sample(row,t);k.pipe('stem',prev,p,.013,.013,far?6:12,far);prev=p;
   for(const sign of [-1,1]){
    const leaf=patch(far?1:2,far?2:3,(u,v)=>{
     const across=Math.sin(Math.PI*v)*.095*(2*u-1);
     return [[p[0]-sign*sn*.24*v+cs*across,p[1]-.14*v+.05*Math.sin(Math.PI*v),p[2]+sign*cs*.24*v+sn*across],[cs,.46,sn]];
    });
    k.add(j+row>8&&row%2===0?'orchid':j%2?'leaf':'frond',leaf,[0,0,0]);
   }
  }
 }
}
