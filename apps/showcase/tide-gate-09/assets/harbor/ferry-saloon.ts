import {foldedSeat,dockingRail} from './folding-bay.ts';
import {bentRail} from './rail-fittings.ts';
import {model,sel} from '@forgeax/engine/modeling';
import type {MeshAsset} from '@forgeax/engine/types';
import {patch} from './kit.ts';
import type {Kit,Vec3} from './kit.ts';
import {lettering} from './port-fittings.ts';

function loft(profiles:readonly (readonly [number,number,number][])[]):MeshAsset{
 const part=model();part.loft({profiles,segments:1,match:'index',material:'casting'});
 part.orient(sel.all());part.markSharp(sel.edges.dihedral('>',42));
 part.uv.project({mode:'box',scale:1});
 return part.toMesh({normals:{mode:'autoSmooth',angle:42}}).unwrap().mesh;
}

function ceilingFrame():MeshAsset{
 const rings:[number,number,number][][]=[];
 for(let j=0;j<=24;j++){
  const u=j/12-1,z=.98*u,y=.776-.101*u*u;
  const shape:readonly (readonly [number,number])[]=[[-.027,0],[-.024,.018],[.024,.018],[.027,0],[.017,-.009],[.017,-.030],[.026,-.034],[.026,-.046],[-.026,-.046],[-.026,-.034],[-.017,-.030],[-.017,-.009]];
  rings.push(shape.map(([xx,yy]):[number,number,number]=>[xx,y+yy,z]));
 }
 return loft(rings);
}

// A folded metal pan under the seats leaves room to stow flotation equipment.
// The curved bolster and individually piped pads face the aisle at the door.
function observationBench(k:Kit):void{
 const rear=1.13,front=.58,first=-1.97,length=3.13;
 const pitch=length/7;
 const bayStart=first+4*pitch,bayEnd=first+6*pitch;
 for(const [left,right] of [[first,bayStart],[bayEnd,first+length]] as const){
  const pan=loft([left,right].map((x):[number,number,number][]=>[[x,.13,front+.045],[x,.19,front],[x,.239,front+.03],
   [x,.245,rear-.02],[x,.199,rear],[x,.125,rear-.03]]));
  k.add('verdigris',pan,[0,0,0]);
  for(const xx of [left+.084,right-.084]){
   k.box('bronze',xx,.1,.89,.102,.052,.29);
   k.pipe('metal',[xx,.102,.91],[xx,.19,.72],.044);
  }
  k.box('warm-lens',(left+right)*.5,.122,.62,right-left-.10,.014,.02);
 }
 dockingRail(k,bayStart,bayEnd);
 const wear=[.21,.76,.38,.89,.63,.84,.96];
 for(let j=0;j<wear.length;j++){
  const usage=wear[j],xx=first+length*(j+.5)/wear.length,w=length/wear.length-.013;
  if(j===4||j===5){foldedSeat(k,xx,w,j===4?1:-1);continue;}
  const profile:[number,number,number][][]=[];
  for(let i=0;i<=16;i++){
   const t=i/8-1,x=xx+t*w/2,r=.023*Math.pow(Math.abs(t),5);
   const pressure=(.002+.021*usage)*Math.exp(-6*(t+.28*Math.cos(2.71*j))**2);
   profile.push([[x,.229,front+.012+r],[x,.260-r,front+.008+r],[x,.292-r,front+.077],
    [x,.279-r*.7-pressure,.84],[x,.277-r,1.047],[x,.246,1.066],[x,.228,1.033]]);
  }
  k.add('upholstery',loft(profile),[0,0,0]);
  const face=(u:number,v:number):Vec3=>{
   const a=2*u-1;
   const tuck=.012*Math.sin(v*4+j*2.18)*usage;
   const seam=Math.pow(Math.max(0,Math.cos((u+tuck)*Math.PI*8)),12)*(.013+.005*usage);
   const yy=.275+(.263-.008*usage)*v-.024*Math.pow(Math.abs(a),7)*v;
   const lumbar=Math.exp(-4*(a+.23*Math.sin(j*2.1))**2-13*(v-.47)**2);
   const zz=.973+.098*v-.046*Math.sin(v*Math.PI)-.018*(1-a*a)+seam*Math.sin(v*Math.PI)+usage*.026*lumbar;
   const fold=(.007+.011*usage)*Math.sin(22*u+7*v+j)*Math.exp(-5*v)*Math.sin(Math.PI*u);
   return [xx+a*w*.5,yy,zz+fold];
  };
  const back=patch(36,20,(u,v)=>{
   const p=face(u,v),a=face(u+.001,v),b=face(u,v+.001);
   const dy=a[1]-p[1],dz=a[2]-p[2],ex=b[0]-p[0],ey=b[1]-p[1],ez=b[2]-p[2],dx=a[0]-p[0];
   return [p,[dz*ey-dy*ez,dx*ez-dz*ex,dy*ex-dx*ey]];
  });
  for(const u of [.07,.93]){
   let a=face(u,.035);
   for(let step=1;step<=8;step++){
    const b=face(u,.035+.93*step/8);k.pipe('rubber',a,b,.0055);a=b;
   }
  }
  k.add('upholstery',back,[0,0,0]);
  k.pipe('bronze',[xx-w*.48,.532,1.071],[xx+w*.48,.532,1.071],.009);
  for(const s of [-1,1]){
   const hx=xx+s*w*.394;
   k.box('tread',hx,.248,front+.017,.064,.046,.036);
   k.pipe('metal',[hx,.247,front-.003],[hx,.247,front+.011],.014);
  }
  if(j%2===0){
   k.box('tread',xx,.18,front-.003,w*.8,.056,.020);
   k.box('verdigris',xx,.18,front-.015,w*.69,.045,.012);
   k.pipe('metal',[xx-.044,.19,front-.023],[xx+.044,.19,front-.023],.005);
   for(const side of [-1,1])k.pipe('metal',[xx+side*.044,.19,front-.023],[xx+side*.044,.18,front-.033],.005);
   k.pipe('rail-brass',[xx-.044,.18,front-.033],[xx+.044,.18,front-.033],.006);
  }
 }
 for(const dx of [.03,length-.03]){
  const xx=first+dx;
  k.pipe('metal',[xx,.214,.665],[xx,.345,.627],.026);
  k.pipe('bronze',[xx,.345,.627],[xx,.395,.775],.03);
  k.pipe('verdigris',[xx,.395,.775],[xx,.395,.985],.034);
 }
}

function ferryChart(k:Kit):void{
 // Diagram lives on the cross-cabin bulkhead. Each station coincides with a
 // node of one route, with the working lock picked out in amber.
 const x=1.353,z=.61;
 k.box('verdigris',x,.58,z,.069,.42,.69);
 k.box('optic',x-.043,.58,z,.022,.347,.61);
 const points:readonly (readonly [number,number])[]=[[-.247,-.07],[-.154,-.07],[-.071,.006],[.067,.006],[.145,.073],[.242,.073]];
 for(let i=1;i<points.length;i++)k.pipe('mint',[x-.059,.575+points[i-1][1],z+points[i-1][0]],[x-.059,.575+points[i][1],z+points[i][0]],.0065);
 for(const [i,[dz,dy]] of points.entries()){
  k.pipe(i===3?'amber':'white',[x-.064,.575+dy,z+dz],[x-.075,.575+dy,z+dz],i===3?.022:.012);
 }
 lettering(k,'TIDE 09',x-.063,.676,z,.043,'white',-Math.PI/2);
}

export function saloon(k:Kit):void{
 observationBench(k);ferryChart(k);
 const frame=ceilingFrame();
 for(const xx of [-.76,.60,1.96,3.32]){
  k.add('verdigris',frame,[xx,0,0]);
  for(const s of [-1,1]){
   k.box('bronze',xx,.687,s*.78,.095,.028,.082);
   k.pipe('metal',[xx,.677,s*.78],[xx,.582,s*.855],.017);
  }
 }
 // Perforated utility spine: individual dark apertures over a recessed gasket.
 for(let j=3;j<10;j++){
  const xx=-3.335+j*.718;
  k.box('seam-metal',xx,.754,0,.682,.055,.233,undefined,.63);
  for(let slot=0;slot<9;slot++){
   k.box('tread',xx-.251+slot*.060,.725,0,.030,.006,.128);
  }
  for(const side of [-1,1])k.box('bronze',xx,.730,side*.113,.639,.008,.010);
 }
 // Overhead luggage rack has a turned leading rail and separate retaining
 // bands for the pressure-service bags.
 for(const [xx,width] of [[2.12,.91],[-.87,1.16],[.49,.91]] as const){
  k.box('metal',xx,.651,.93,width,.023,.27);
  const left=xx-width/2,right=xx+width/2;
  bentRail(k,[[left,.681,.94],[left,.681,.774],[right,.681,.774],[right,.681,.94]],.018,.056);
  for(const end of [left,right]){
   k.pipe('verdigris',[end,.681,.92],[end,.681,.969],.028);
   k.box('metal',end,.660,.942,.066,.023,.091);
  }
  for(const side of [-1,1]){
   const p=xx+side*width*.45;k.pipe('verdigris',[p,.655,1.054],[p,.743,.964],.024);
  }
 }
 for(const [x,w,mat] of [[2.09,.55,'ochre'],[-.94,.64,'verdigris'],[.41,.51,'navy']] as const){
  const h=.077;
  const bag=loft(([[-w/2,.66],[-w*.42,1],[w*.42,1],[w/2,.66]] as const).map(([xx,s]):[number,number,number][]=>
   [[xx,-h,.104*s],[xx,-h,-.104*s],[xx,.18*h,-.112*s],[xx,h*s,-.071*s],[xx,h*s,.068*s],[xx,.29*h,.112*s]]));
  k.add(mat,bag,[x,.739,.934]);
  for(const side of [-1,1])k.box('tread',x+side*w*.28,.722,.823,.034,.113,.013);
 }
}
