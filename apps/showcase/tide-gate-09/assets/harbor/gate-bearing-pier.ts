import {meshAttributeChannels} from '@forgeax/engine/geometry';
import {model,sel,textStrokes} from '@forgeax/engine/modeling';
import type {MeshAsset} from '@forgeax/engine/types';
import type {Kit,RawKitShape,Vec3} from './kit.ts';

// Keep the metres-per-texel scale on every battered face. Walk the perimeter
// of each loft ring, splitting its closing seam only in the exported UVs.
function unwrapCasting(mesh:MeshAsset,rings:readonly (readonly Vec3[])[]):RawKitShape{
 const channels=meshAttributeChannels(mesh);
 const posArr=channels.position as Float32Array;
 const normArr=channels.normal as Float32Array;
 const idxArr=mesh.indices!;
 const lookup=new Map<string,{index:number;distance:number;perimeter:number}>(),key=(point:readonly number[]):string=>point.map(Math.fround).join(',');
 for(const ring of rings){
  let distance=0;
  const vertices=ring.map((point,index)=>{
   const next=ring[(index+1)%ring.length];
   const vertex={index,distance};
   distance+=Math.hypot(next[0]-point[0],next[2]-point[2]);
   return vertex;
  });
  ring.forEach((point,index)=>lookup.set(key(point),{...vertices[index],perimeter:distance}));
 }
 const position:number[]=[],normal:number[]=[],uv:number[]=[],indices:number[]=[];
 for(let i=0;i<idxArr.length;i+=3){
  const corners=Array.from(idxArr.subarray(i,i+3),id=>{
   const point=Array.from(posArr.subarray(3*id,3*id+3));
   return {id,point,ring:lookup.get(key(point))!};
  });
  const cap=corners.every(c=>c.point[1]===corners[0].point[1]);
  const closing=!cap && corners.some(c=>c.ring.index===rings[0].length-1);
  for(const {id,point,ring} of corners){
   const [x,y,z]=point;
   const metres=cap?x:closing&&ring.index===0?ring.perimeter:ring.distance;
   indices.push(position.length/3);
   position.push(...point);
   normal.push(...normArr.subarray(3*id,3*id+3));
   uv.push((metres+1.9)/4.6,(y+1.75+(cap ? .13*z : 0))/7.7);
  }
 }
 return {attributes:{position,normal,uv},indices};
}

 type CourseRow=[number,number,number,number,number];
 const courses:CourseRow[]=[[-1.62,.02,1.92,3.10,.31],[-.22,.02,1.88,3.05,.31],
  [.78,.05,1.77,2.86,.31],[1.10,.10,1.67,2.65,.30],[3.65,.23,1.23,2.17,.26],
  [5.01,.48,1.00,1.88,.24],[5.26,.53,1.08,1.87,.26]];
 const course=(y:number):CourseRow=>{
  const i=courses.findIndex(row=>row[0]>=y);
  if(i<=0)return courses[i<0?courses.length-1:0];
  const a=courses[i-1],b=courses[i],t=(y-a[0])/(b[0]-a[0]);
  return b.map((v,j)=>a[j]+t*(v-a[j])) as CourseRow;
 };
export function pierFaceX(y:number):number{const [,offset,width]=course(y);return offset+width;}

// Local lens and aiming point are shared by the modeled hood and its scene light.
export const staffLampLens:[number,number,number]=[2.39,4.23,.39];
export const staffLampTarget:[number,number,number]=[1.72,1.42,.39];

// Battered cutwaters spread the ring loads into the channel bed. The exposed
// trunnion journals sit between paired cheeks on both faces of the wet gate.
export function bearingPier(k:Kit):void{
 const origin:Vec3=[0,0,0];
 function cast(material:string,rings:readonly (readonly [number,number,number][])[],tile=0):void{
  const shape=model(),profiles=rings;
  const extrusion=shape.loft({profiles,match:'index',segments:1,material:'casting'});
  if(extrusion.status==='failed')throw extrusion.error;
  shape.orient(sel.all());shape.markSharp(sel.edges.dihedral('>',36));
  shape.uv.project({mode:'box',scale:1});
  const mesh=shape.toMesh({normals:{mode:'autoSmooth',angle:36}}).unwrap().mesh;
  if(material==='tidal-concrete')k.add(material,unwrapCasting(mesh,rings),origin);
  else k.add(material,mesh,origin,[1,1,1],undefined,tile);
 }
 const foot=(y:number,x:number,w:number,length:number,flat:number):[number,number,number][]=>([
  [-w,-length*.59],[-flat,-length],[flat,-length],
  [w,-length*.62],[w,length*.56],[flat,length],[-flat,length],[-w,length*.62]] as const)
  .map(([dx,z]):[number,number,number]=>[x+dx,y,z]);
 // The horizontal construction joints recess into the cast body. The tiny
 // chamfer at each lip catches grazing light without a floating trim strip.
 const formRings=courses.slice();
 for(const h of [1.36,2.77,4.22]){
  for(const [rise,recess] of [[-.042,0],[-.018,.027],[.012,.027],[.034,0]] as const){
   const row=course(h+rise);row[2]-=recess;row[3]-=recess;formRings.push(row);
  }
 }
 cast('tidal-concrete',formRings.sort((a,b)=>a[0]-b[0]).map(row=>foot(...row)));
 cast('tread',[foot(-.42,.025,1.91,3.10,.33),foot(-.09,.025,1.905,3.08,.33),
  foot(.06,.036,1.85,3.02,.31)]);
 cast('verdigris',[foot(4.81,.47,1.07,1.965,.27),foot(5.02,.53,1.17,2.03,.28),
  foot(5.32,.59,1.20,2.04,.28),foot(5.39,.60,1.14,1.98,.26)]);
 const bearingX=1.38,bearingY=6.62;
 const at=(x:number,y:number,z:number):[number,number,number]=>[x,y,z];
 function buildSurveyFittings():void {
  // Form-tie caps follow the battered wall instead of standing vertically.
  for(const flank of [-1,1]){
   const skin=(y:number,z:number,d=0):[number,number,number]=>{
    const [,offset,half]=course(y);
    return at(offset+flank*(half+d),y,z);
   };
   for(const y of [.94,2.13,3.53,4.60]){
    for(const z of [-.96,.69]){
     k.pipe('tread',skin(y,z,-.009),skin(y,z,.012),.064,.056,12);
     k.pipe('metal',skin(y,z,.011),skin(y,z,.018),.043,.040,12);
    }
   }
   // Bolted enamel metre sections give the survey benchmark a readable scale.
   // The printed faces share the fittings palette with the channel and its screws.
   const staff=(across:number,y:number,depth:number):[number,number,number]=>skin(y,.39-flank*across,depth);
   const outline=(y:number,half:number,back:number,front:number):[number,number,number][]=>[staff(-half,y,back),staff(half,y,back),
    staff(half,y,front),staff(-half,y,front)];
   const stationHeights=(lo:number,hi:number):number[]=>[lo,...courses.map(c=>c[0]).filter(h=>h>lo&&h<hi),hi];
   cast('tread',stationHeights(-.96,4.10).map(y=>outline(y,.215,.008,.064)));
   function enamelMark(ink:string,points:readonly (readonly [number,number])[]):void{
    const position=points.flatMap(([u,h])=>staff(u,h,.094));
    k.add(ink,{attributes:{position,normal:Array.from({length:4},()=>[flank,0,0]).flat(),
     uv:[0,0,0,0,0,0,0,0]},indices:[0,1,2,0,2,3]},origin);
   }
   function bar(ink:string,l:number,r:number,b:number,t:number):void{enamelMark(ink,[[l,b],[r,b],[r,t],[l,t]]);}
   // Chart datum is one metre below harbor coordinates. The lowest plate
   // crosses the live basin surface, even at the lowest wave trough.
   for(let metre=-1;metre<4;metre++){
    const lo=metre+.064,hi=metre+1.038;
    cast('porcelain',stationHeights(lo,hi).map(y=>outline(y,.172,.062,.089)));
    for(let tenth=1;tenth<=10;tenth++){
     const y=metre+tenth/10,major=tenth%5===0;
     const ink=tenth<=5?'rubber':'verdigris';
     bar(ink,-.162,major ? .138 : tenth%2===0 ? .045 : -.034,y-.010,y+.010);
    }
    bar('rubber',-.161,-.141,lo+.01,metre+.484);
    for(const stroke of textStrokes(String(metre+2),{height:.163,align:'center'}).unwrap()){
     for(let i=1;i<stroke.length;i++){
      const [[a,b],[c,d]]=stroke.slice(i-1,i+1);
      const scale=.011/Math.hypot(c-a,d-b),nx=(b-d)*scale,ny=(c-a)*scale;
      const u=.092,y=metre+.80;
      enamelMark('rubber',[[u+a+nx,y+b+ny],[u+a-nx,y+b-ny],
       [u+c-nx,y+d-ny],[u+c+nx,y+d+ny]]);
     }
    }
    for(const y of [lo+.04,hi-.035]){
     k.pipe('bronze',staff(.140,y,.085),staff(.140,y,.106),.019,.016,6);
    }
   }
   if(flank===1){
    const [x,lensY,z]=staffLampLens,h=lensY+.037;
    // A short swan neck stands the hood clear of the battered wall below.
    const heel=staff(0,4.29,.016),elbow=[x-.29,h+.32,z],nose=[x-.01,h+.23,z];
    k.pipe('tread',heel,staff(0,4.29,.09),.17,.145,16);
    k.pipe('bronze',heel,elbow,.067,.059,12);
    k.pipe('verdigris',elbow,nose,.067,.061,12);
    const hood=(y:number,r:number,span:number):[number,number,number][]=>([[-r,-span+.05],[-r+.05,-span],[r-.05,-span],
     [r,-span+.05],[r,span-.05],[r-.05,span],[-r+.05,span],[-r,span-.05]] as const)
     .map(([u,v]):[number,number,number]=>[x+u,y,z+v]);
    cast('verdigris',[hood(h+.003,.16,.30),hood(h+.055,.178,.315),
     hood(h+.20,.095,.215),hood(h+.24,.063,.148)]);
    cast('tread',[hood(h-.032,.146,.289),hood(h+.006,.154,.30)]);
    cast('amber',[hood(h-.037,.099,.231),hood(h-.030,.116,.245)]);
   }
   // A flush benchmark gives a survey crew a permanent datum independent
   // of the tide recorder. The V notch meets the upper edge of the datum bar.
   const z0=-.47,y0=1.93;
   const plate=(d:number,inset:number):[number,number,number][]=>([[-.46+inset,-.22+inset],[-.40+inset,-.29+inset],
    [.40-inset,-.29+inset],[.46-inset,-.22+inset],[.46-inset,.22-inset],
    [.40-inset,.29-inset],[-.40+inset,.29-inset],[-.46+inset,.22-inset]] as const)
    .map(([z,h]):[number,number,number]=>{const [,o,w]=course(y0+h);return [o+flank*(w+d),y0+h,z0+z];});
   cast('tread',[plate(-.021,0),plate(.026,0)]);
   cast('bronze',[plate(.024,.026),plate(.042,.033)]);
   const readPoint=(z:number,h:number):[number,number,number]=>skin(y0+h,z0-z*flank,.052);
   for(const [za,ha,zb,hb] of [[-.32,.11,-.23,-.033],[-.23,-.033,-.14,.11],
     [-.34,-.047,-.12,-.047]] as const){
    k.pipe('rubber',readPoint(za,ha),readPoint(zb,hb),.014,undefined,8);
   }
   for(const stroke of textStrokes('09',{height:.21,align:'center',tracking:.10}).unwrap()){
    for(let i=1;i<stroke.length;i++){
     const [u,v]=stroke[i-1],[x,y]=stroke[i];
     k.pipe('tread',readPoint(.13+u,v-.11),readPoint(.13+x,y-.11),.015,undefined,8);
    }
   }
  }
 }
 buildSurveyFittings();
 function buildBearingAndForks():void {
  for(const face of [-1,1]){
   // Broad shoulder rises toward the outer ring, cleaving into two cheek plates.
   const bracket=(z:number,inset:number):[number,number,number][]=>([[-.84+inset,5.10],[-.27,4.73],[.82,4.94],[1.69-inset,5.68],
    [2.06-inset,6.53],[1.96-inset,7.05],[1.59,7.32-inset],[1.02,7.25-inset],[.59,6.78],
    [.28,6.05],[-.85+inset,5.65]] as const).map(([x,y]):[number,number,number]=>[x,y,face*z]);
   cast('navy',[bracket(1.46,.12),bracket(1.59,0),bracket(1.96,0),bracket(2.03,.075)]);
   const hub=(mat:string,r1:number,r2:number,z1:number,z2:number,n=24):void=>k.pipe(mat,at(bearingX,bearingY,face*z1),
    at(bearingX,bearingY,face*z2),r1,r2,n);
   hub('rubber',.66,.65,1.96,2.08);hub('bronze',.585,.535,2.07,2.22);
   hub('metal',.405,.365,2.21,2.29);hub('verdigris',.255,.245,2.29,2.34);
   for(let i=0;i<8;i++){
    const angle=(i+.5)*Math.PI/4,x=bearingX+.47*Math.cos(angle),y=bearingY+.47*Math.sin(angle);
    k.pipe('tread',at(x,y,face*2.185),at(x,y,face*2.24),.064,undefined,6);
   }
   // The cast fork lands on a keyed corbel projecting from the cutwater.
   const shelf=(y:number,width:number,back:number,nose:number,clip:number):[number,number,number][]=>([
    [-width,back],[width,back],[width,nose-clip],[width-clip,nose],
    [-width+clip,nose],[-width,nose-clip]
   ] as const).map(([x,z]):[number,number,number]=>[x-.10,y,face*z]);
   cast('tidal-concrete',[shelf(.94,.64,1.22,2.57,.24),shelf(1.37,1.09,1.22,3.16,.31),
    shelf(1.57,1.12,1.22,3.19,.29),shelf(1.66,1.06,1.22,3.13,.25)]);
   cast('navy',[shelf(1.63,.98,1.96,3.03,.19),shelf(1.72,1.04,1.94,3.11,.21),
    shelf(1.87,1.04,1.94,3.11,.21),shelf(1.92,.98,1.96,3.05,.19)]);
   // Two haunched fork arms have octagonal sections and leave daylight at the root.
   const arm=(x:number,y:number,z:number,width:number,depth:number):[number,number,number][]=>([
    [-width+.06,-depth],[width-.06,-depth],[width,-depth+.055],
    [width,depth-.055],[width-.06,depth],[-width+.06,depth],
    [-width,depth-.055],[-width,-depth+.055]
   ] as const).map(([u,v]):[number,number,number]=>[x+u,y,face*(z+v)]);
   for(const branch of [-1,1]){
    const station=(x:number,y:number,z:number,spread:number,width:number):[number,number,number][]=>arm(x+branch*spread,y,z,width,.19);
    cast('verdigris',[station(-.13,1.82,2.68,.50,.31),station(-.13,2.08,2.67,.50,.31),
     station(.02,2.48,2.59,.45,.22),station(.46,3.46,2.40,.35,.19),
     station(.93,4.62,2.08,.27,.22),station(1.08,5.23,1.83,.25,.29)]);
    for(const z of [2.36,2.95]){
     const x=-.10+branch*.72;
     k.pipe('metal',at(x,1.90,face*z),at(x,1.95,face*z),.126,undefined,12);
     k.pipe('bronze',at(x,1.94,face*z),at(x,2.065,face*z),.095,undefined,6);
    }
   }
   // A split keeper on the cap retains the journal; the oil cup feeds its outer race.
   const keeper=(x:number,y:number,z:number):[number,number,number]=>at(bearingX+x,bearingY+y,face*z);
   for(const direction of [-1,1]){
    k.pipe('bronze',keeper(direction*.30,0,2.27),keeper(direction*.13,0,2.36),.099,.085,8);
    k.pipe('metal',keeper(direction*.27,0,2.29),keeper(direction*.27,0,2.36),.066,.061,6);
   }
   k.pipe('bronze',keeper(0,.56,2.02),keeper(0,.77,2.02),.075,.069,10);
   k.pipe('metal',keeper(0,.74,2.02),keeper(0,.87,2.02),.128,.11,12);
   // Flush drain in the apron and a worn upper lip mark the splash zone.
   const scupper=(z:number,w:number,y:number):[number,number,number][]=>([[-w,y-.19],[-w*.62,y-.35],[w*.62,y-.35],[w,y-.19],[w,y+.18],[-w,y+.18]] as const)
    .map(([x,h]):[number,number,number]=>[x+.07,h,face*z]);
   cast('metal',[scupper(2.43,.36,1.05),scupper(2.72,.38,1.01)]);
   cast('optic',[scupper(2.72,.28,1.01),scupper(2.74,.28,1.01)]);
  }
 }
 buildBearingAndForks();
}
