import {model,sel,textStrokes} from '@forgeax/engine/modeling';
import {patch} from './kit.ts';
import type {Kit,Vec3} from './kit.ts';
import {basinLevel} from './discharge-layout.ts';

type BayRow=readonly [number,number,number,number];
export type CarriageSpotLight=[[number,number,number],[number,number,number],[number,number,number],number,number,number,number];

// Cross sections of the suspended tide-control carriage. Its operating end
// projects beyond the roof hanger; the narrow tail carries the cable drive.
const bays:readonly BayRow[]=[
 [-5.65,.72,5.17,6.55],[-5.31,1.09,5.12,6.85],[-4.42,1.26,5.08,6.94],
 [-2.98,1.27,5.08,6.79],[-1.48,1.29,5.07,6.90],[.48,1.36,5.07,7.08],
 [2.38,1.53,5.09,8.05],[3.91,1.55,5.12,8.17],[4.83,1.39,5.20,7.86],
 [5.64,1.00,5.22,7.64],[6.31,.52,5.17,7.28]
];
function forming(k:Kit,mat:string,rings:readonly (readonly Vec3[])[]):void{
 const shell=model(),op=shell.loft({profiles:rings as readonly (readonly [number,number,number][])[],match:'index',segments:1,material:'casting'});
 if(op.status==='failed')throw op.error;
 shell.orient(sel.all());shell.markSharp(sel.edges.dihedral('>',38));shell.uv.project({mode:'box',scale:.9});
 k.add(mat,shell.toMesh({normals:{mode:'autoSmooth',angle:38}}).unwrap().mesh,[8,0,-15]);
}
function shellStrip(k:Kit,mat:string,profile:(deck:number,roof:number)=>readonly (readonly [number,number])[]):void{
 forming(k,mat,bays.map(([x,w,deck,roof])=>profile(deck,roof).map(([fraction,y]):Vec3=>[x,y,w*fraction])));
}
// The two working bays have recessed reading lights. Both the folded
// reflector and its light source follow the rising roof over the register.
const readingBays:readonly {readonly bay:number;readonly power:number;readonly color:[number,number,number]}[]=[{bay:3,power:22,color:[1,.72,.46]},{bay:6,power:30,color:[1,.82,.61]}];
function readingWell(a:BayRow,b:BayRow,t:number,side:number):{x:number;w:number;deck:number;roof:number;side:number}{
 const [x,w,deck,roof]=a.map((v,i)=>v+(b[i]-v)*t);
 return {x,w,deck,roof,side};
}
export const carriageReadingLights:CarriageSpotLight[]=readingBays.flatMap(({bay,power,color})=>[-1,1].map((side):CarriageSpotLight=>{
 const {x,w,deck,roof}=readingWell(bays[bay],bays[bay+1],.52,side);
 const lens:[number,number,number]=[8+x,roof-.245,-15+side*(w-.31)];
 const aim:[number,number,number]=[8+x+.24,deck+.40,-15+side*(w-.09)];
 const delta=aim.map((v,i)=>v-lens[i]),length=Math.hypot(...delta);
 return [lens,delta.map(v=>v/length) as [number,number,number],color,power,4.3,28,62];
}));
function readingWells(k:Kit):void{
 for(const {bay} of readingBays)for(const side of [-1,1]){
  const profile=(t:number,section:readonly (readonly [number,number])[]):Vec3[]=>{
   const {x,w,roof}=readingWell(bays[bay],bays[bay+1],t,side);
   return section.map(([inset,drop]):Vec3=>[x,roof-drop,side*(w-inset)]);
  };
  const strip=(mat:string,section:readonly (readonly [number,number])[],begin=.06,end=.94):void=>forming(k,mat,[profile(begin,section),profile(end,section)]);
  // The quay sees the lit porcelain return and the sill below it. The
  // dark outer lip shields the source from a low viewing angle.
  strip('tread',[[.12,.112],[.56,.12],[.54,.21],[.35,.29],[.16,.30],[.11,.26]]);
  strip('porcelain',[[.16,.274],[.32,.292],[.51,.205],[.51,.221],[.32,.321],[.16,.304]],.09,.91);
  strip('amber',[[.285,.299],[.344,.285],[.344,.316],[.285,.327]],.14,.86);
  const sill=(t:number):Vec3[]=>{
   const {x,w,deck}=readingWell(bays[bay],bays[bay+1],t,side);
   return ([[.88,.11],[.70,.17],[.59,.38],[.61,.43],[.69,.42],[.82,.26]] as const)
    .map(([f,y]):Vec3=>[x,deck+y,side*w*f]);
  };
  forming(k,'spindrift',[sill(.10),sill(.90)]);
 }
}
function sidePane(k:Kit,a:BayRow,b:BayRow,side:number):void{
 const point=(s:number,t:number):Vec3=>{
  const [x,w,deck,roof]=a.map((v,i)=>v+(b[i]-v)*s);
  return [x,deck+.20+(roof-deck-.35)*t,side*w*(.883+.092*t)];
 };
 const pane=patch(3,2,(s,t)=>[point(s,t),[0,-.08,side]]);
 k.add('glass',pane,[8,0,-15]);
}
// Enamel lettering follows each face. Its stroke width is set for the bank view.
function dialLegend(k:Kit,text:string,x:number,y:number,z:number,height:number,side:number,mat:string):void{
 const paths=textStrokes(text,{height,align:'center',tracking:.06}).unwrap();
 for(const points of paths)for(let i=1;i<points.length;i++){
  const [ax,ay]=points[i-1],[bx,by]=points[i],dx=bx-ax,dy=by-ay,length=Math.hypot(dx,dy);
  if(length<.0001)continue;
  const width=height*.068;
  const stroke=patch(1,1,(u,v)=>{
   const offset=(v*2-1)*width/length;
   return [[side*(ax+dx*u-dy*offset),ay+dy*u+dx*offset,0],[0,0,side]];
  });
  k.add(mat,stroke,[x,y,z]);
 }
}
// The register carries both pressure feeds through its plinth. A shared scale
// lets the lock tender read the difference between the two sides of the gate.
function differentialRegister(k:Kit):void{
 const section=(x:number,h:number,w:number):Vec3[]=>([[5.48,-.47],[5.48,.47],[5.84,.66],[6.01,w],
  [h-.17,w-.035],[h,w-.19],[h,-w+.19],[h-.17,-w+.035],[6.01,-w],[5.84,-.66]] as const)
  .map(([y,z]):Vec3=>[x,y,z]);
 forming(k,'spindrift',[section(1.79,6.73,.60),section(2.01,7.08,.76),
  section(2.31,7.22,.81),section(3.55,7.24,.81),section(3.88,7.04,.74),section(4.08,6.79,.60)]);
 for(const side of [-1,1]){
  const x=10.96,y=6.57,z=-15+side*.81;
  const at=(dx:number,dy:number,d:number):Vec3=>[x+dx,y+dy,z+side*d];
  const hub=(mat:string,dx:number,dy:number,r:number,d1:number,d2:number):void=>k.pipe(mat,at(dx,dy,d1),at(dx,dy,d2),r,r,32);
  hub('bronze',0,0,.544,-.10,.035);hub('rubber',0,0,.503,.036,.065);
  hub('porcelain',0,0,.47,.066,.085);
  // The pointer and brass scale sit on different planes inside the bezel.
  for(let i=0;i<=12;i++){
   const angle=(-.78+1.56*i/12)*Math.PI,sn=Math.sin(angle),cs=Math.cos(angle),inner=i%3===0?.315:.374;
   k.pipe(i>=10?'signal':'optic',at(.429*sn,.429*cs,.093),at(inner*sn,inner*cs,.093),i%3===0?.022:.013,undefined,6);
  }
  k.pipe('optic',at(-.067,-.055,.105),at(.248,.273,.105),.038,.012,8);
  hub('bronze',0,0,.068,.108,.134);
  k.box('navy',x,7.238,z+side*.035,1.69,.37,.142);
  dialLegend(k,'TIDE',x,7.105,z+side*.114,.257,side,'porcelain');
  dialLegend(k,'M',x,6.297,z+side*.097,.128,side,'optic');
  for(const [dx,level,mat] of [[-.753,.54,'ice'],[.753,.29,'amber']] as const){
   k.box('optic',x+dx,y,z+side*.003,.19,.82,.075);
   k.box(mat,x+dx,y-.345+level*.5,z+side*.052,.093,level,.028);
   for(const dy of [-.36,.00,.36])k.box('metal',x+dx+.11,y+dy,z+side*.029,.08,.023,.040);
  }
  k.pipe('bronze',at(-.91,-.52,-.15),at(-.91,-.26,-.15),.079,.066,10);
 }
}
function pressureSounder(k:Kit):void{
 // Opposed pressure taps sample the two faces of the gate. The dry crosshead
 // clears the ring cladding; both perforated intake shoes sit under local water.
 const x=12.68,centerZ=-15;
 const bridge=(z:number,width:number,bottom:number):Vec3[]=>([[-width,bottom],[-width,4.55],[-width*.68,4.75],
  [width*.66,4.75],[width,4.56],[width,bottom],[width*.63,bottom-.12],[-width*.73,bottom-.12]] as const)
  .map(([dx,y]):Vec3=>[x-8+dx,y,z]);
 forming(k,'verdigris',[bridge(-2.94,.22,4.24),bridge(-2.61,.31,4.16),bridge(-1.23,.31,4.14),
  bridge(0,.43,4.04),bridge(1.23,.31,4.14),bridge(2.61,.31,4.16),bridge(2.94,.22,4.24)]);
 for(const side of [-1,1]){
  const z=centerZ+side*2.75,level=basinLevel(x,z);
  const rings=([[level-.52,.20],[level-.40,.26],[level+.18,.235],[level+.34,.16],
   [2.25,.16],[2.32,.21],[3.66,.21],[3.73,.29],[4.45,.29]] as const)
   .map(([y,r])=>Array.from({length:16},(_,i):Vec3=>{
    const a=i*Math.PI/8;return [x-8+r*Math.cos(a),y,side*2.75+r*Math.sin(a)];
   }));
  forming(k,'metal',rings);
  k.pipe('verdigris',[x-.17,3.73,z],[x-.45,4.62,centerZ+side*1.43],.095,.078,10);
  k.pipe('rubber',[x+.24,level-.13,z],[x+.24,4.21,z],.049,undefined,8);
  for(const y of [level-.13,level+.30,2.28,3.69,4.21])k.pipe('bronze',[x,y,z],[x,y+.09,z],y>3?.30:.22,undefined,16);
  // A bright annular float intersects the waterline. The exposed gauge staff
  // sits behind it and uses a black-and-ivory scale referenced to harbor datum.
  k.ring('ochre',x,level+.031,z,.400,.105,2*Math.PI,[Math.PI/2,0,0],32);
  k.ring('rubber',x,level+.014,z,.502,.034,2*Math.PI,[Math.PI/2,0,0],32);
  const staffX=x-.34,face=z+side*.19;
  k.box('optic',staffX,1.32,z,.27,3.48,.14);
  for(let i=0;i<13;i++){
   const y=i*.25-.20;
   k.box(i%4===0?'ochre':'porcelain',staffX-.035,y,face,i%4===0?.31:.19,.076,.065);
  }
  for(const y of [.55,2.89]){
   k.pipe('verdigris',[staffX,y,z],[x+.06,y,z],.065,undefined,8);
  }
  const inlet:Vec3=[x,4.38,z],elbow:Vec3=[x,4.39,centerZ+side*1.19],riser:Vec3=[11.79,4.80,centerZ+side*.62];
  k.pipe('bronze',inlet,elbow,.094,undefined,12);
  k.pipe('bronze',elbow,riser,.094,undefined,12);
  k.pipe('bronze',riser,[riser[0],5.67,riser[2]],.094,undefined,12);
  k.pipe('metal',[riser[0],4.91,riser[2]],[riser[0],5.02,riser[2]],.153,undefined,12);
 }
}
export function lockServiceGallery(k:Kit):void{
 shellStrip(k,'navy',d=>[[-.90,d+.12],[.90,d+.12],[.98,d],[.93,d-.15],
  [.65,d-.35],[.44,d-.49],[-.44,d-.49],[-.65,d-.35],[-.93,d-.15],[-.98,d]]);
 shellStrip(k,'bronze',d=>[[-.94,d+.23],[.94,d+.23],[.977,d+.17],[.966,d+.10],[-.966,d+.10],[-.977,d+.17]]);
 shellStrip(k,'red',(_,h)=>[[-1.055,h-.16],[-1.073,h+.012],[-.90,h+.11],[-.58,h+.20],
  [.46,h+.23],[.85,h+.15],[1.055,h+.028],[1.083,h-.11],[.987,h-.17],[.87,h-.095],[-.88,h-.10]]);
 // An inset service liner absorbs stray instrument light under the red fairing.
 shellStrip(k,'navy',(_,h)=>[[-.89,h-.102],[.87,h-.106],[.91,h-.128],
  [.67,h-.19],[-.68,h-.18],[-.92,h-.136]]);
 for(const side of [-1,1]){
  for(let i=2;i<bays.length-1;i++)sidePane(k,bays[i],bays[i+1],side);
  for(const [x,w,d,h] of bays.slice(2)){
   const post=(y:number,z:number,half:number):Vec3[]=>([[-half,-.035],[-half*.70,-.058],[half*.72,-.058],[half,-.031],[half,.048],[-half,.048]] as const)
    .map(([dx,dz]):Vec3=>[x+dx,y,side*(z+dz)]);
   forming(k,'verdigris',[post(d+.13,w*.90,.087),post(d+.43,w*.905,.058),
    post(h-.34,w*.967,.041),post(h-.098,w*.985,.091)]);
  }
  // The lower chord and diagonal braces leave the underside open to view.
  for(const [x,xx] of [[-4.08,-2.44],[-2.44,-.80],[-.80,.84],[.84,2.48],[2.48,4.12]] as const){
   k.pipe('metal',[8+x,4.92,-15+side*.99],[8+(x+xx)*.5,4.40,-15+side*.62],.052);
   k.pipe('metal',[8+(x+xx)*.5,4.40,-15+side*.62],[8+xx,4.92,-15+side*.99],.052);
  }
  k.pipe('verdigris',[3.9,4.39,-15+side*.62],[12.15,4.39,-15+side*.62],.089,.089,12);
 }
 // Inclined control desks, a warm ceiling trough and a readable open aisle
 // sit inside the glazing. The aft service plant has a separate finned cowl.
 const cabinet=(x:number,w:number):void=>{
  const profile=(dx:number,depth:number):Vec3[]=>([[5.23,-.44],[5.23,.43],[5.65,.56],[5.98,.42],[6.12,.16],[5.93,-.48]] as const)
   .map(([y,z]):Vec3=>[x+dx,y,z*depth]);
  forming(k,'verdigris',[profile(-w/2,.78),profile(-w*.39,1),profile(w*.39,1),profile(w/2,.78)]);
 };
 cabinet(-.65,1.48);cabinet(2.91,2.05);
 differentialRegister(k);pressureSounder(k);readingWells(k);
 for(const side of [-1,1]){
  k.box('ice',7.30,5.99,-15+side*.22,.81,.08,.25,[side*.26,0,0]);
  const chair=(y:number,w:number,d:number):Vec3[]=>([[-w,-d],[w,-d],[w+.04,-d+.12],[w,d],[-w,d],[-w-.04,-d+.12]] as const)
   .map(([dx,dz]):Vec3=>[1.03+dx,y,side*.68+dz]);
  forming(k,'bronze',[chair(5.31,.13,.14),chair(5.62,.13,.14),chair(5.73,.30,.26)]);
  forming(k,'rubber',[chair(5.72,.29,.27),chair(5.84,.32,.30),chair(5.88,.26,.24)]);
  k.box('verdigris',8.65,6.05,-15+side*.68,.15,.57,.54,[0,0,.20]);
 }
 // A glazed access leaf has its own sill, split pull and overhead work light.
 for(const side of [-1,1]){
  const z=-15+side*1.23,x=5.73;
  k.pipe('metal',[x-.34,5.32,z],[x-.34,6.64,z],.034);
  k.pipe('bronze',[x-.23,5.84,z+side*.04],[x-.23,6.09,z+side*.04],.040);
  k.box('tread',x,5.19,z+side*.15,.93,.075,.32);
  k.box('amber',x,6.60,z,.50,.055,.06);
 }
 for(const side of [-1,1]){
  const z=-15+side*1.16;
  k.box('navy',10.83,7.63,z,1.45,.135,.28,[side*.22,0,0]);
  k.box('white',10.83,7.554,z,1.18,.032,.13,[side*.22,0,0]);
 }
 // A twin-port ranging head below the operating end faces the lock water.
 const head=(x:number,w:number,drop:number):Vec3[]=>([[-w,5.06],[w,5.06],[w,4.71-drop],[w*.54,4.36-drop],[-w*.61,4.36-drop],[-w,4.63-drop]] as const)
  .map(([z,y]):Vec3=>[x,y,z]);
 forming(k,'verdigris',[head(4.65,.32,.02),head(4.92,.73,.18),head(5.55,.70,.23),head(5.99,.38,.05)]);
 for(const side of [-1,1]){
  const x=13.22,z=-15+side*.63;
  k.pipe('bronze',[x,4.64,z],[x,4.64,z+side*.15],.216,.187,20);
  k.pipe('optic',[x,4.64,z+side*.151],[x,4.64,z+side*.19],.157,.149,20);
  k.pipe('mint',[x,4.64,z+side*.191],[x,4.64,z+side*.21],.078,.065,16);
 }
 const drive:readonly (readonly [number,number])[]=[[-5.58,.68],[-5.24,.88],[-4.55,1.07],[-4.04,1.06],[-3.82,.87]];
 forming(k,'red',drive.map(([x,w])=>([[-.80*w,5.20],[.80*w,5.20],[w,5.42],[w,6.37],
  [.68*w,6.78],[-.55*w,6.86],[-w,6.45],[-w,5.44]] as const).map(([z,y]):Vec3=>[x,y,z])));
 for(const side of [-1,1]){
  k.pipe('rubber',[3.27,5.93,-15+side*.92],[3.27,5.93,-15+side*1.15],.39,.37,24);
  k.pipe('metal',[3.27,5.93,-15+side*1.15],[3.27,5.93,-15+side*1.20],.29,.25,24);
  for(let i=0;i<7;i++)k.box('bronze',3.76+i*.102,6.04,-15+side*1.075,.032,.63,.13,[side*.19,0,0]);
 }
 // Each cable terminates at a spreader on the carriage and an overhead
 // sheave. Both end cheeks of each pulley capture the axle.
 for(const dx of [-4.25,4.25]){
  const base=dx<0?6.93:8.06;
  for(const side of [-1,1]){
   const x=8+dx,z=-15+side*.62;
   k.pipe('metal',[x,base+.24,z],[x,12.94,z],.045,.045,10);
   k.pipe('bronze',[x,base+.14,z],[x,base+.47,z],.088,.064,12);
   k.pipe('rubber',[x,12.95,z-.125],[x,12.95,z+.125],.245,.245,22);
   for(const face of [-1,1]){
    k.pipe('metal',[x,12.95,z+face*.124],[x,12.95,z+face*.175],.263,.233,24);
    k.pipe('bronze',[x,12.95,z+face*.17],[x,12.95,z+face*.22],.105,.09,12);
   }
   for(const sign of [-1,1])k.pipe('verdigris',[x+.31*sign,base-.02,z],[x,base+.22,z],.077,.061,8);
  }
 }
 // The operating end has a continuous wraparound windshield.
 const end=bays.at(-1)!;
 k.add('glass',patch(2,2,(u,v)=>[[end[0],end[2]+.20+(end[3]-end[2]-.35)*v,
  (2*u-1)*end[1]*(.883+.092*v)],[1,0,0]]),[8,0,-15]);
}
