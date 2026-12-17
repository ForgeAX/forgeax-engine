import {patch} from './kit.ts';
import type {Kit} from './kit.ts';
import {lettering} from './port-fittings.ts';

const tau=Math.PI*2;
const x=-10.4,z=-32.6;
const at=(a:number,h:number,b:number):[number,number,number]=>[x+a,h,z+b];

// The trolley rolls over the mouth of the intake. Each curved cheek has a solid
// steel flange, a lightening slot and a changing web depth from foot to tip.
function liftingArm(k:Kit,lateral:number):void{
 const spine=(t:number):[number,number,number]=>[x-1.45+4.11*t*t, .31+5.67*(1-(1-t)**2.15),z+lateral+.19*t];
 const section=(u:number,t:number):[number,number,number]=>{
  const p=spine(t),d:[number,number]=[8.22*t,12.19*(1-t)**1.15],l=Math.hypot(...d)||1,n=[-d[1]/l,d[0]/l];
  const depth=.47*(1-.65*t)+.18*Math.sin(Math.PI*t);
  return [p[0]+n[0]*depth*u,p[1]+n[1]*depth*u,p[2]];
 };
 for(const face of [-1,1]){
  const plate=patch(4,30,(u,t)=>{const p=section(u*2-1,t);p[2]+=.083*face;return [p,[0,0,face]];},
   (i,j)=>!(i>0&&i<3&&((j>=5&&j<=11)||(j>=16&&j<=19))));
  k.add('ochre',plate,[0,0,0],[1,1,1],undefined,1.3);
 }
 for(const edge of [-1,1]){
  let prev=section(edge,0);
  for(let i=1;i<=24;i++){const next=section(edge,i/24);k.pipe('bronze',prev,next,.092-.035*i/24);prev=next;}
 }
 const base=spine(.028);
 k.box('navy',base[0],.112,base[2],1.58,.14,.85);
 k.box('metal',base[0],.216,base[2],1.37,.10,.73);
 for(const end of [-1,1]){
  k.box('verdigris',base[0],.37,base[2]+end*.26,.75,.40,.096);
  for(const side of [-1,1])k.pipe('bronze',[base[0]+side*.58,.26,base[2]+end*.28],[base[0]+side*.58,.31,base[2]+end*.28],.063);
 }
 k.pipe('navy',[base[0],base[1],base[2]-.22],[base[0],base[1],base[2]+.22],.59,.55);
 k.pipe('metal',[base[0],base[1],base[2]+.22],[base[0],base[1],base[2]+.27],.39);
 for(let i=0;i<8;i++){
  const a=i*tau/8;
  k.pipe('bronze',[base[0]+.28*Math.cos(a),base[1]+.28*Math.sin(a),base[2]+.26],[base[0]+.28*Math.cos(a),base[1]+.28*Math.sin(a),base[2]+.33],.043);
 }
 k.pipe('tread',at(-2.48,.29,lateral),section(-1,.26),.17,.15);
 k.pipe('metal',section(-1,.26),section(-1,.51),.096,.091);
}

export function intakeDock(k:Kit):void{
 k.box('seam-metal',x-1.04,-.11,z,6.35,.27,4.30,undefined,2.5);
 k.box('deck',x-1.08,.031,z,6.21,.033,4.18,undefined,2.15);
 for(const dz of [-1.88,1.88]){
  k.pipe('bronze',at(-4.22,.085,dz),at(1.93,.085,dz),.067);
  for(const xx of [-3.88,1.62]){
   k.pipe('verdigris',at(xx,-1.4,dz),at(xx,-.09,dz),.31,.26);
   k.pipe('rubber',at(xx,-.53,dz),at(xx,-.32,dz),.37);
  }
 }
 for(const dx of [-4.22,1.93])for(const side of [-1,1]){
  const zz=side*1.88;
  k.pipe('bronze',at(dx,.085,zz),at(dx,.085,zz-side*.20),.067);
  k.pipe('bronze',at(dx,.085,zz-side*.20),at(dx,-.06,zz-side*.20),.067);
  k.box('metal',x+dx,-.002,z+zz-side*.20,.20,.062,.21);
 }
 for(const s of [-1,1])liftingArm(k,s*.52);
 k.pipe('verdigris',at(1.93,5.89,-.82),at(1.93,5.89,.99),.25);
 for(const dx of [1.94,2.56]){
  const zz=.19;k.ring('metal',x+dx,5.95,z+zz,.33,.085,tau,undefined,24);
  k.pipe('tread',at(dx,5.95,-.26),at(dx,5.95,.59),.266);
 }
 // A guide frame conceals the fixed end of the telescopic suspension rods.
 for(const b of [-.5,.86]){
  k.pipe('metal',at(2.25,5.96,b),at(2.25,2.63,b),.046);
  k.box('verdigris',x+2.25,3.17,z+b,.18,.68,.19);
 }
 k.box('navy',x-.10,4.58,z+.73,2.28,.49,.11);
 lettering(k,'INTAKE 09',x-.10,4.45,z+.823,.26,'amber');
 // A bypass pump and handwheel are accessible from the quay while the cage cycles.
 k.pipe('verdigris',at(-3.4,.31,.34),at(-3.4,1.76,.34),.31);
 k.pipe('bronze',at(-3.4,1.38,.34),at(-2.65,1.38,.34),.23);
 k.ring('red',x-2.56,1.38,z+.34,.33,.047,tau,[0,Math.PI/2,0],28);
 for(let i=0;i<4;i++){const a=i*tau/4;k.pipe('red',at(-2.56,1.38,.34),at(-2.56,1.38+.28*Math.sin(a),.34+.28*Math.cos(a)),.028);}
 // The operator screen rides on the outside of the crane cheek, with an
 // articulated cantilever and a flexible power lead clear of the walkway.
 k.box('navy',x-1.61,1.44,z-.77,.26,.35,.11);
 k.pipe('metal',at(-1.61,1.45,-.77),at(-1.97,1.66,-.90),.066);
 k.pipe('bronze',at(-1.97,1.66,-1.02),at(-1.97,1.66,-.81),.102);
 k.pipe('metal',at(-1.97,1.66,-.91),at(-2.14,1.75,-1.09),.059);
 k.box('navy',x-2.13,1.77,z-1.13,.66,.43,.116);
 k.box('schedule',x-2.13,1.78,z-1.198,.55,.32,.014,[0,Math.PI,0]);
 k.pipe('rubber',at(-1.60,1.35,-.77),at(-1.87,1.30,-.89),.022);
 k.pipe('rubber',at(-1.87,1.30,-.89),at(-2.12,1.61,-1.10),.022);
 for(let j=0;j<8;j++)k.box(j%2?'porcelain':'red',x+.98,1.8-j*.25,z-1.85,.12,.245,.12);
}

export function screenBasket(k:Kit):void{
 const radius=.73,height=1.68;
 for(const b of [-.68,.68])k.pipe('bronze',[0,1.10,b],[0,3.85,b],.032);
 for(const h of [-.55,.06,.82,1.12])k.ring('bronze',0,h,0,radius,.064,tau,[Math.PI/2,0,0],32);
 for(let i=0;i<26;i++){
  const a=i*tau/26,c=Math.cos(a),s=Math.sin(a);
  k.pipe('metal',[c*radius,-.55,s*radius],[c*radius,-.55+height,s*radius],.034);
 }
 k.pipe('tread',[0,-.60,0],[0,-.5,0],radius*.98);k.pipe('ochre',[0,1.09,-radius],[0,1.09,radius],.086);
 for(const side of [-1,1])k.ring('metal',0,1.18,side*.62,.097,.025,tau,undefined,18);
}
