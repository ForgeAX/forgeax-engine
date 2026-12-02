import {headlining} from './headlining.ts';
import {passengerRail} from './passenger-rail.ts';
import {saloon} from './ferry-saloon.ts';
import {patch} from './kit.ts';
import type {Kit} from './kit.ts';

// A molded seat shell is lofted around a rounded rectangular section. The return
// lip wraps both sides of the upholstery and leaves the service face accessible.
function seatShell(k:Kit,x:number,z:number):void {
 const round = (v:number,power:number):number => Math.sign(v)*Math.pow(Math.abs(v),power);
 k.add('liner',patch(40,10,(u,v)=>{
   const a=u*Math.PI*2, sn=Math.sin(a), cs=Math.cos(a);
   const taper=Math.sin(Math.PI*v)**.45;
   const across=round(cs,.40), length=round(sn,.52);
   const h=.181+.384*v;
   const halfWidth=.174+.051*taper+.009*(1-v);
   const forward=x-.21-.065*v+length*(.012+.036*taper)+.021*across*across;
   return [[forward,h,z+halfWidth*across],[round(sn,1.55),v>.94?.9:v<.06?-.87:.12,round(cs,1.60)]];
 }),[0,0,0]);
 const xp=x-.306;
 k.add('navy',patch(24,8,(u,v)=>{
   const a=2*Math.PI*u, cs=Math.cos(a),sn=Math.sin(a);
   const r=.90+.10*Math.sin(Math.PI*v);
   return [[xp-.010*v,.375+.090*round(sn,.38)*r,z+.161*round(cs,.40)*r],[-1,.15*sn,.16*cs]];
 }),[0,0,0]);
 // A folded tray pivots on two hinge pins; the centrally mounted latch releases it.
 for(const dz of [-.116,.116]) {
   k.pipe('metal',[xp-.013,.294,z+dz-.024],[xp-.013,.294,z+dz+.024],.009);
 }
 k.box('bronze',xp-.019,.448,z,.012,.020,.061);
 k.box('navy',xp+.003,.252,z,.020,.062,.262);
 k.add('white',patch(7,5,(u,v)=>{
   const bow=.017*Math.sin(Math.PI*u);
   return [[xp-.008-bow*v,.221+.058*v,z+(u-.5)*.229],[-1,.12,.04*Math.cos(Math.PI*u)]];
 }),[0,0,0]);
 for(let j=0;j<5;j++){
   const zz=z+(j-2)*.042;
   k.pipe('tread',[xp-.010,.22,zz],[xp-.022,.259,zz+.021],.0033);
   k.pipe('tread',[xp-.022,.259,zz+.021],[xp-.010,.22,zz+.042],.0033);
 }
}
function seat(k:Kit,x:number,z:number,side:number):void{
 // Each upholstery pad has a crowned center, recessed lumbar channel and raised side bolsters.
 const c=side;
 k.add('upholstery',patch(14,10,(u,v)=>{
   const a=2*u-1,b=2*v-1;
   const y=.231+.034*(1-a*a)*(1-b*b)+.027*Math.pow(Math.abs(b),4)-.014*Math.exp(-a*a*4);
   return [[x+a*.23,y,z+b*.24],[.06*a,1,-.10*b]];
 }),[0,0,0]);
 k.box('navy',x,.217,z,.46,.058,.48);
 k.add('upholstery',patch(12,12,(u,v)=>{
   const b=(u*2-1),a=v;
   const back=x-.22-.058*a+.029*Math.cos(b*2.9)*(Math.sin(a*Math.PI))+.036*b*b;
   return [[back,.23+.355*a,z+b*(.238-.034*a*a)],[1,-.16,-b*.22]];
 }),[0,0,0]);
 seatShell(k,x,z);
 k.ell('upholstery',x-.263,.563,z,.061,.072,.159,[0,0,.10]);
 const xx=x-.287;
 for(const dz of [-.23,.23]){
  k.pipe('rubber',[x+.06,.246,z+dz],[x+.071,.359,z+dz],.019);
  k.pipe('navy',[x-.19,.361,z+dz],[x+.112,.361,z+dz],.024);
 }
 k.box('bronze',x,.065,z,.16,.044,.30);
 k.pipe('navy',[x-.075,.064,z],[x-.153,.195,z],.047);
 k.pipe('metal',[x+.083,.074,z],[x+.12,.191,z],.027);
 if(c>0)k.box('ochre',xx-.053,.332,z,.018,.051,.15);
}
export function cabinFixtures(k:Kit):void{
 saloon(k);
 for(const s of [-1,1]){
  for(let j=0;j<10;j++){
   const x=-3.255+j*.68;
   if(j>1&&(s>0?(x<-2.20||x>1.50):(j<4||j>5)))seat(k,x,s*.72,s);
  }
  passengerRail(k,s);
 }
 headlining(k);
 k.box('cabin-floor',0,.104,0,7.29,.016,.77,undefined,1.52);
 for(const x of [-2.7,-.7,1.65])k.box('metal',x,.116,0,.023,.009,.74);
 for(const zz of [-.382,.382])k.pipe('bronze',[-3.56,.114,zz],[3.65,.114,zz],.013);
 for(const z of [-.15,.15])for(let j=0;j<5;j++)k.box('ice',-.40+j*.18,.116,z,.045,.007,.018);
 for(const x of [-1.16,1.70])k.pipe('metal',[x,.115,.34],[x,.82,.34],.018);
 k.box('navy',2.66,.63,0,.074,.22,.68);
 k.box('schedule',2.613,.63,0,.017,.177,.61);
}
