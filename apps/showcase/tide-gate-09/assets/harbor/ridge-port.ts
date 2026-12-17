import {createSphereGeometry} from '@forgeax/engine/geometry';
import {model,sel} from '@forgeax/engine/modeling';
import type {MeshAsset} from '@forgeax/engine/types';
import type {Kit} from './kit.ts';
import {patch} from './kit.ts';

type Vec3 = [number, number, number];

const pi=Math.PI;
const crown=createSphereGeometry(1,8,5).unwrap();
const distantCrown=createSphereGeometry(1,6,3).unwrap();
function loft(profiles: readonly (readonly Vec3[])[]): MeshAsset{
 const edit=model();edit.loft({profiles,match:'index',segments:1,material:'shell'});
 edit.orient(sel.all());edit.markSharp(sel.edges.dihedral('>',38));
 edit.uv.project({mode:'box',scale:1});
 return edit.toMesh({normals:{mode:'autoSmooth',angle:38}}).unwrap().mesh;
}

// Equipment is set back from the piers so the working bay opens and closes in
// parallax. The upper level carries the hot-water service and planted beds.
function fitRecess(k: Kit,p: (u: number, r: number, y: number) => Vec3,b: number,floor: number,far: boolean): void{
 const room=(b+floor*2)%5;
 const floorPatch=patch(far?3:7,far?1:2,(u,v)=>[p(.02+.96*u,-3.92+3.92*v,.12),[0,1,0]]);
 k.add('deck',floorPatch,[0,0,0],[1,1,1],undefined,1.65);
 const soffit=patch(far?3:7,far?1:2,(u,v)=>[p(.01+.98*u,-3.92+3.88*v,4.19),[0,-1,0]]);
 k.add('seam-metal',soffit,[0,0,0],[1,1,1],undefined,2.1);
 const width=(u: number,v: number,r: number,y: number,mat: string,radius: number): void=>k.pipe(mat,p(u,r,y),p(v,r,y),radius);
 width(.16,.81,-2.97,3.78,'bronze',.143);
 width(.23,room===1?.58:.72,-2.91,3.57,room===2?'mint':'warm-lens',.088);
 function fitEquipment(): void {
  if(room===0||room===2){
   for(const u of room===0?[.30,.68]:[.40]){
    const top=room===0?2.29:2.91,rad=room===0?.53:.79;
    k.pipe('seam-metal',p(u,-2.26,.18),p(u,-2.26,.40),rad*.78,rad);
    k.pipe(room===2?'verdigris':'porcelain',p(u,-2.26,.40),p(u,-2.26,top),rad);
    k.pipe('metal',p(u,-2.26,top),p(u,-2.26,top+.40),rad,rad*.33);
    k.pipe('bronze',p(u,-2.26,top+.38),p(u,-2.26,3.64),rad*.18);
    for(const h of [.59,top-.18])k.pipe('verdigris',p(u,-2.26,h),p(u,-2.26,h+.096),rad*1.065);
   }
   k.pipe('metal',p(.18,-.72,.54),p(.18,-.72,1.52),.064);
   width(.18,.82,-.72,1.47,'bronze',.061);
   k.pipe('metal',p(.82,-.72,.54),p(.82,-.72,1.52),.064);
  }else if(room===1){
   const beamA=p(.18,-1.66,1.71),beamB=p(.74,-1.85,3.42);
   k.pipe('ochre',beamA,beamB,.178,.13);
   k.pipe('metal',p(.19,-1.66,.26),beamA,.25);
   k.pipe('tread',beamB,p(.74,-1.85,1.98),.029);
   k.pipe('metal',p(.64,-1.85,2.02),p(.82,-1.85,2.02),.064);
   k.pipe('navy',p(.62,-2,.44),p(.62,-2,1.06),.66,.50);
  }else if(room===3){
   for(const h of [.77,1.79]){
    width(.17,.81,-1.48,h,'verdigris',.205);
    for(let j=0;j<5;j++){
     const q=p(.20+j*.14,-1.49,h+.34);
     k.add('garden',far?distantCrown:crown,q,[.53,.63,.57]);
    }
   }
   for(const u of [.15,.84])k.pipe('metal',p(u,-1.50,.15),p(u,-1.50,2.53),.089);
  }else{
   for(let j=0;j<6;j++){
    const u=.13+j*.12,h=.22+j*.31;
    k.pipe('limestone',p(u,-2.68,h),p(u,-.91,h),.235);
   }
   k.pipe('bronze',p(.10,-.94,1.05),p(.85,-.94,2.96),.09);
  }
 }
 fitEquipment();
}

// The inhabited hillside follows an arc of retaining vaults. The passages
// recede into the roof, with separate occupied bays behind their openings.
export function terracedConcourse(k: Kit,far=false): void{
 const levels=3,bays=10,slabSegments=far?24:40,archSegments=far?8:16,roofSegments=far?5:10;
 for(let floor=0;floor<levels;floor++){
  const base=2+floor*5.05,rx=19-floor*2.15,rz=11-floor*1.35,cx=-floor*1.17,cz=-floor*1.63;
  function point(u: number,depth: number,h: number): Vec3{
   const a=(-.28+u*1.49)*pi;
   return [cx+(rx+depth)*Math.cos(a),base+h,cz+(rz+depth)*Math.sin(a)];
  }
  const slab: Vec3[][]=[];
  for(let i=0;i<=slabSegments;i++){
   const u=i/slabSegments;slab.push(([[.94,4.24],[1.08,4.43],[.91,4.71],[-4.5,4.71],[-4.5,4.32],[-.03,4.19]] as const).map(([r,h])=>point(u,r,h)));
  }
  k.add('porcelain',loft(slab),[0,0,0]);
  const back=patch(slabSegments,far?1:2,(u,v)=>{const a=(-.28+u*1.49)*pi;return [point(u,-3.96,4.35*v),[Math.cos(a),0,Math.sin(a)]];});
  k.add('seam-metal',back,[0,0,0],[1,1,1],undefined,4.27);
  for(let b=0;b<bays;b++){
   const u0=b/bays,p=(u: number,r: number,y: number): Vec3=>point(u0+u/bays,r,y);
   // Vault haunches are noticeably wider at springing than at their crowns.
   const arches: Vec3[][]=[];
   for(let j=0;j<=archSegments;j++){
    const u=j/archSegments,arch=1.57+2.22*Math.sqrt(Math.max(0,1-(2*u-1)**2));
    arches.push(([[.24,arch],[-.62,arch+.02],[-.62,4.34],[.24,4.34]] as const).map(([r,h])=>p(u,r,h)));
   }
   k.add(b%3===0?'limestone':'verdigris',loft(arches),[0,0,0],[1,1,1],undefined,3.6);
   k.pipe('limestone',p(0,-.17,-3.8*Number(floor===0)),p(0,-.17,1.74),.55,.46);
   fitRecess(k,p,b,floor,far);
   if((b+floor)%3!==0){
    for(let j=0;j<4;j++){
     const u=.18+j*.18,pp=p(u,.46,4.95);k.add('garden',far?distantCrown:crown,pp,[.83,.52,.76]);
    }
   }
   if(b%3===1) k.pipe('amber',p(.11,.85,4.35),p(.72,.85,4.35),.046);
  }
 }
 // The rail-side winter garden has a pitched lantern roof and visible ribs.
 const rib=(t: number,j: number): Vec3=>[-11.3+j*2.44,17.22+3.89*Math.sin(t*pi),-4.74+(t-.5)*6.90];
 const glass=patch(far?8:16,far?8:16,(u,v)=>[rib(v,u*8),[0,Math.sin(v*pi),-Math.cos(v*pi)]]);
 k.add('lantern-glaze',glass,[0,0,0]);
 for(let j=0;j<=8;j++)for(let s=0;s<roofSegments;s++)k.pipe('metal',rib(s/roofSegments,j),rib((s+1)/roofSegments,j),.104);
 for(const v of [.16,.50,.84])k.pipe('bronze',rib(v,0),rib(v,8),.12);
}

// Each wind intake has two swept cheeks and a deep open throat. Cross-louvres
// grow shorter with the opening, leaving a recognizable fork above the ridge.
export function windIntake(k: Kit): void{
 const pos=(s: number,t: number,front=0): Vec3=>{
  const rise=45*t;
  return [s*(5.36-2.70*Math.sin(t*pi)+3.18*t*t)+3.82*t*t,rise,-1.4*t+4.6*t*t+front];
 };
 for(const s of [-1,1]){
  const sections: Vec3[][]=[];
  for(let j=0;j<=24;j++){
   const t=j/24,[x,y,z]=pos(s,t),w=(2.85-1.46*t)*(.89+.18*Math.sin(t*pi)),d=3.85-1.18*t;
   sections.push(([[-.89,-1],[.55,-1],[1,-.61],[.91,.69],[.33,1],[-.67,.81],[-1,.18]] as const).map(([a,b]): Vec3=>[x+w*a,y+(s*(b+.08)*3.9+a*1.05)*t*t*t,z+b*d]));
  }
  k.add('limestone',loft(sections),[0,0,0],[1,1,1],undefined,4.0);
  for(const t of [.21,.43,.69,.91]){
   const p=pos(s,t,1.7);k.pipe('bronze',[p[0]-1.6,p[1],p[2]],[p[0]+1.53,p[1]+.29,p[2]],.155);
  }
  const roof=pos(s,1,1.32);k.ell('signal',roof[0],roof[1]+2.18,roof[2],.18,.20,.18);
 }
 for(let i=0;i<18;i++){
  const t=.21+i*.034,a=pos(-1,t),b=pos(1,t);
  const profiles=[a,b].map((p): Vec3[]=>[[p[0],p[1]+.16,p[2]+.75],[p[0],p[1]+.62,p[2]-.98],[p[0],p[1]+.42,p[2]-1.09],[p[0],p[1]-.13,p[2]+.65]]);
  k.add(i%6===1?'warm-lens':'verdigris',loft(profiles),[0,0,0]);
 }
 for(const s of [-1,1]){
  k.pipe('seam-metal',[s*6.0,-4,0],[s*4.9,9.7,0],2.03);
  k.pipe('bronze',[s*8.22,-3.3,2.17],[s*4.78,16.1,1.48],.79,.48);
 }
}
