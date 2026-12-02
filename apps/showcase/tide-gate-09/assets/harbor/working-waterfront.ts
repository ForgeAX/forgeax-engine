import {quayLineStation,tidalForebay} from './quay-works.ts';
import {tidalExchange} from './tidal-exchange.ts';
import {landingFoundation} from './landing-foundation.ts';
import {patch} from './kit.ts';
import type {Kit,Vec3} from './kit.ts';

type Point2=[number,number];
type Point3=[number,number,number];
type SurfacePoint=(u:number,v:number)=>readonly number[];
type CurvePoint=(t:number)=>readonly number[];

const tau=2*Math.PI;
const clamp=(t:number):number=>Math.max(0,Math.min(1,t));
const mix=(a:number,b:number,t:number):number=>a+(b-a)*t;
const unit=(v:readonly number[]):number[]=>{const len=Math.hypot(...v)||1;return v.map(c=>c/len);};
const sub=(a:readonly number[],b:readonly number[]):number[]=>a.map((n,i)=>n-b[i]);
const cross=(a:readonly number[],b:readonly number[]):Point3=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
function skin(k:Kit,material:string,point:SurfacePoint,cols:number,rows:number,flip=false):void{
 const sheet=patch(cols,rows,(u,v)=>{
  const a=sub(point(clamp(u+.0003),v),point(clamp(u-.0003),v));
  const b=sub(point(u,clamp(v+.0003)),point(u,clamp(v-.0003)));
  return [point(u,v),unit(flip?cross(b,a):cross(a,b))];
 });
 k.add(material,sheet,[0,0,0],[1,1,1],undefined,material==='limestone'||material==='seam-metal'?3.55:0);
}
function tube(k:Kit,material:string,point:CurvePoint,radius:number,steps=16,sides=6):void{
 // The transported cross section follows a rail in either plan or elevation.
 const axis=sub(point(.51),point(.50)),ref:Point3=Math.abs(unit(axis)[1])>.87?[1,0,0]:[0,1,0];
 const profile=(u:number,v:number):number[]=>{
  const p=point(v),t=unit(sub(point(clamp(v+.001)),point(clamp(v-.001))));
  const x=unit(cross(ref,t)),z=cross(t,x),a=tau*u;
  return p.map((c,i)=>c+radius*(Math.cos(a)*x[i]+Math.sin(a)*z[i]));
 };
 skin(k,material,profile,sides,steps);
}
function strip(k:Kit,mat:string,point:CurvePoint,begin:number,end:number,radius:number,steps:number):void{
 tube(k,mat,t=>point(mix(begin,end,t)),radius,steps,7);
}

// The wind scoops shelter arriving airships. An off-centre throat leaves a
// navigable void under the cantilever. Coloured glass is held between radial ribs.
function landingBeacon(k:Kit,x:number,z:number,scale:number,heading:number):Point3{
 const world=(a:number,h:number,b:number):Point3=>[x+scale*(a*Math.cos(heading)-b*Math.sin(heading)),h*scale,z+scale*(a*Math.sin(heading)+b*Math.cos(heading))];
 const ribs=20;
 const outline=(u:number,t:number):Point3=>{
  const a=-tau*u,cs=Math.cos(a),sn=Math.sin(a),flare=t*t*(1.4-.4*t);
  const rx=2.05+9.0*flare,rz=1.76+5.30*flare;
  return world((rx*cs+3.8*flare),12.2+9.1*t+flare*(3.30*cs+.85*sn),rz*sn);
 };
 for(let j=0;j<ribs;j++){
  const q=j/ribs,span=1/ribs;
  skin(k,j%5===0?'verdigris':'lantern-glaze',(u,v)=>outline(q+span*u,v),4,10);
  tube(k,'porcelain',v=>outline(q,v),.145*scale,10,6);
 }
 for(const [v,mat,r] of [[.09,'bronze',.23],[.57,'metal',.12],[.89,'bronze',.18],[1,'porcelain',.36]] as const){
  tube(k,mat,u=>outline(u,v),r*scale,52,8);
 }
 for(let j=0;j<5;j++)strip(k,'mint',u=>outline(u,.95),j/5+.02,j/5+.115,.085*scale,8);
 // Boats dock against three fenders at a passenger lock below the wind scoop.
 // A projecting deck, lit threshold and overhead loading arm face the approach.
 const dock=(a:number,h:number,b:number):Point3=>world(a,h,b);
 const lipPoint=(u:number,v:number):Point3=>dock(-2.35-4.9*u,11.94-.19*u,(v-.5)*(2.4-1.28*u));
 skin(k,'seam-metal',lipPoint,10,3);
 for(const side of [-1,1]){
  const keel=(t:number):Point3=>dock(-2.32-4.92*t,11.85-.14*t,side*(1.18-.59*t));
  tube(k,'bronze',keel,.17*scale,10);
  k.pipe('porcelain',dock(-.35,8.63,side*.85),dock(-5.88,11.72,side*.72),.21*scale,.12*scale);
  for(let j=0;j<4;j++){
   const q=j/3,pt=keel(q),up:Point3=[pt[0],pt[1]+.77*scale,pt[2]];
   k.pipe('metal',pt,up,.06*scale); k.ell('amber',...up,.095*scale,.069*scale,.095*scale);
  }
  k.pipe('tread',dock(-7.1,11.56,side*.49),dock(-7.1,12.3,side*.49),.31*scale);
 }
 const lock=(u:number,v:number):Point3=>{const a=-tau*u;return dock(-1.7+1.45*Math.cos(a),12+v*2.55,1.98*Math.sin(a));};
 skin(k,'lantern-glaze',lock,28,3);
 tube(k,'amber',u=>lock(u,.06),.076*scale,30);
 k.pipe('ochre',dock(-1.42,14.7,0),dock(-6.32,14.4,0),.14*scale);
 k.pipe('navy',dock(-6.32,14.4,0),dock(-6.32,12.65,0),.069*scale);
 const neck=(u:number,v:number):Point3=>{
  const a=-tau*u,cs=Math.cos(a),sn=Math.sin(a);
  const waist=Math.sin(v*Math.PI),r=3.2-2.1*waist-.85*v;
  return world(r*cs-2.8*waist,12.3*v,1.12*r*sn);
 };
 skin(k,'limestone',neck,30,16);
 for(const s of [-1,1]){
  const strut=(t:number):Point3=>world(mix(-4.5,1.0,t)-2.12*Math.sin(t*Math.PI),.55+12.2*t,s*(3.3-1.85*t));
  tube(k,'verdigris',strut,.47*scale,18);
  tube(k,'violet',t=>{const p=strut(t);p[2]+=s*.35*scale;return p;},.072*scale,18);
 }
 const lip=(u:number):Point3=>outline(u,.985);
 skin(k,'verdigris',(u,v)=>{const a=lip(u),core=world(1,16.0,0);return a.map((q,i)=>mix(core[i],q,.018+.98*v));},42,5);
 k.ell('warm-lens',x,14.1*scale,z,1.78*scale,.65*scale,1.40*scale);
 return world(-4.5,.55,-3.3);
}

// A transit bridge has two bowstring spines, suspended walkways and open bays.
// Each support sits on a shoulder of its respective terminal.
function galleryBridge(k:Kit,start:Vec3,end:Vec3,sag:number,beaconFoot?:Vec3):void{
 const at=(t:number,h:number,side:number):Point3=>[mix(start[0],end[0],t),mix(start[1],end[1],t)+h+sag*Math.sin(Math.PI*t),mix(start[2],end[2],t)+side];
 const wide=1.72;
 skin(k,'verdigris',(u,v)=>at(u,-.15,(v*2-1)*wide),22,2,true);
 for(const s of [-1,1]){
  const rail=(t:number):Point3=>at(t,2.4+1.12*Math.sin(t*Math.PI),s*wide);
  tube(k,'porcelain',rail,.20,22);tube(k,'bronze',t=>at(t,0,s*wide),.27,22);
  tube(k,'amber',t=>at(t,.18,s*wide),.045,22);
  for(let j=0;j<12;j++){
   const t=j/12;k.pipe('metal',at(t,.25,s*wide),rail(t+.065),.072);
  }
 }
 // The fork bears directly on the stringers and transfers their load to the quay.
 const center=at(.47,-.22,0),base:Point3=[center[0],.10,center[2]];
 const knee:Point3=[center[0],center[1]*.56,center[2]];
 if(beaconFoot){
  const shoes=[.32,.59].flatMap(t=>[-wide,wide].map(side=>at(t,-.19,side)));
  landingFoundation(k,knee,shoes,beaconFoot);
  return;
 }
 k.pipe('porcelain',base,knee,.64,.41);
 for(const t of [.32,.59])for(const s of [-1,1])k.pipe('porcelain',knee,at(t,-.19,s*wide),.39,.21);

}

// Thin stepped roof shells cover the old slipways. An open service front
// exposes the hoists inside; the teeth capture daylight from the north.
function slipway(k:Kit,x:number,z:number,scale:number,count:number):void{
 const pos=(a:number,h:number,b:number):Point3=>[x+a*scale,h*scale,z+b*scale];
 for(let bay=0;bay<count;bay++){
  const depth=bay*5.8;
  const roof=(u:number,v:number):Point3=>pos(9.4*(u-.5),3.7+3.3*Math.sin(Math.PI*u)**.72+1.85*v*(.65+.35*u),depth+5.70*v);
  skin(k,'seam-metal',roof,18,3,true);
  // The underside is visible from the transfer quay. Fascia and soffit meet
  // at the same nose so the clerestory reads as a roof from either bank.
  const soffit=(u:number,v:number):Point3=>{const p=roof(u,v);p[1]-=.14*scale;return p;};
  skin(k,'steel',soffit,18,3);
  for(const u of [0,1])skin(k,'verdigris',(v,t)=>{const p=roof(u,v);p[1]-=t*.14*scale;return p;},6,1,u===1);
  tube(k,'bronze',u=>roof(u,.99),.18*scale,18);
  tube(k,'metal',u=>roof(u,.04),.085*scale,18);
  const window=(u:number,v:number):Point3=>{const p=roof(u,1);p[1]-=1.55*(1-v)*scale;return p;};
  skin(k,'lantern-glaze',window,18,2);
  for(const u of [.13,.32,.53,.75,.90])k.pipe('metal',window(u,0),window(u,1),.047*scale);
  for(const side of [-1,1]){
   const xx=side*4.35;
   k.pipe('porcelain',pos(xx,.18,depth),pos(xx+side*.21,4.06,depth),.27*scale,.19*scale);
   k.pipe('bronze',pos(xx,.22,depth+.64),pos(xx,3.71,depth+3.05),.12*scale);
  }
  if(bay%2===0){
   // The crane rail seats on the two eave stringers at this station.
   for(const side of [-1,1]){
    k.pipe('verdigris',pos(side*4.35,3.55,depth),pos(side*4.35,3.55,depth+5.62),.13*scale);
    k.pipe('steel',pos(side*4.35,3.55,depth+1.7),pos(side*4.35,3.32,depth+1.7),.20*scale);
    k.pipe('verdigris',pos(side*4.35,3.55,depth+5.62),pos(side*4.43,4.55,depth+5.62),.151*scale);
   }
   k.pipe('ochre',pos(-4.35,3.4,depth+1.7),pos(4.35,3.4,depth+1.7),.14*scale);
   k.pipe('rubber',pos(2.7,3.43,depth+1.7),pos(2.7,1.7,depth+1.7),.045*scale);
   k.ell('amber',x+2.7*scale,1.65*scale,z+(depth+1.7)*scale,.15*scale,.11*scale,.15*scale);
  }
 }
}

export const vesselBerths:readonly (readonly [number,number,number])[]=[[-33,-53,1.32],[-41,-47,.96],[-30,-61,.78],[51,42,1.2],[60,46,.78]];
export const vesselBase=1.5;
export function tideVessel(k:Kit):void{
 const profile:readonly Point2[]=[[0,2.45],[1.3,3.32],[2.2,3.95],[5.0,4.1],[6.8,3.38],[7.7,2.25],[8.1,1.38],[9.35,.94]];
 const surface=(u:number,v:number):Point3=>{
  const n=v*(profile.length-1),i=Math.min(profile.length-2,Math.floor(n)),f=n-i;
  const y=mix(profile[i][0],profile[i+1][0],f),r=mix(profile[i][1],profile[i+1][1],f),a=-tau*u;
  return [r*Math.cos(a),y,r*Math.sin(a)];
 };
 skin(k,'porcelain',surface,32,profile.length-1);
 for(const [n,mat] of [[1,'bronze'],[3,'verdigris'],[4,'bronze'],[6,'metal']] as const)tube(k,mat,u=>surface(u,n/(profile.length-1)),.125,34);
 for(let j=0;j<7;j++)tube(k,'verdigris',t=>surface(j/7,t),.106,15);
 k.pipe('bronze',[0,9.2,0],[0,9.7,0],1.03);
 k.ell('mint',0,9.68,0,.76,.15,.76);
}

// Low planted levees step down toward the water. Their asymmetry, ramps,
// warm undercrofts and planted ledges read across the basin in silhouette.
function levee(k:Kit,x:number,z:number,size:number,floors:number):void{
 for(let level=0;level<floors;level++){
  const h=2.85*level,rx=size*(1-.165*level),rz=size*.48*(1-.11*level),cx=x+level*1.54;
  const edge=(u:number,y:number,dr=0):Point3=>{
   const a=-tau*u,cs=Math.cos(a),sn=Math.sin(a),ripple=1+.12*Math.cos(3*a+.6);
   return [cx+(rx+dr)*cs*ripple,h+y,z+(rz+dr)*sn*ripple];
  };
  skin(k,'verdigris',(u,v)=>edge(u,.1+2.64*v,-.7),48,2);
  skin(k,'porcelain',(u,v)=>edge(u,2.34+.42*v,.26+.18*v),48,2);
  skin(k,'garden',(u,v)=>{const p=edge(u,2.80,.44),r=.015+.985*v;return [mix(cx,p[0],r),p[1],mix(z,p[2],r)];},48,2,true);
  for(let j=0;j<10;j++){
   const begin=j/10+.008,end=j/10+.076;
   strip(k,'reed',u=>edge(u,2.98,.24),begin,end,.24,6);
   if((j+level)%3===0)strip(k,'amber',u=>edge(u,2.23,.17),begin,end,.066,6);
  }
 }
}
function crane(k:Kit,x:number,z:number,s:number,dir:number):void{
 const p=(a:number,h:number,b:number):Point3=>[x+dir*s*a,s*h,z+s*b];
 for(const side of [-1,1]){
  k.pipe('verdigris',p(-3,0,side*1.48),p(0,10,side*.83),.59*s,.34*s);
  k.pipe('bronze',p(3.4,0,side*1.48),p(0,10,side*.83),.39*s,.22*s);
  k.pipe('porcelain',p(-3.2,12,side*.83),p(10.4,15.6,side*.54),.24*s,.13*s);
  k.pipe('bronze',p(-3.9,10.5,side*.83),p(10.4,15.6,side*.54),.18*s,.08*s);
  k.pipe('metal',p(-3.2,12,side*.83),p(-3.9,10.5,side*.83),.21*s);
  for(let j=0;j<7;j++)k.pipe('metal',p(-3.3+j*1.72,10.77+j*.63,side*.76),p(-2.0+j*1.72,12.32+j*.45,side*.69),.082*s);
 }
 k.ell('ochre',x,10.42*s,z,2.14*s,1.23*s,1.30*s);
 k.pipe('rubber',p(9.36,15.24,0),p(9.36,6.0,0),.055*s);
 k.pipe('ochre',p(8.13,5.8,0),p(10.55,5.8,0),.17*s);
 k.ell('signal',...p(10.4,15.7,0),.16*s,.20*s,.16*s);
}

function airLandings(k:Kit):void{
 const innerFoot=landingBeacon(k,29,-35,1.22,-.38);landingBeacon(k,46,-22,.72,.73);
 galleryBridge(k,[12.77,7.67,-38],[29.1,14.72,-35],.40,innerFoot);
 galleryBridge(k,[31,13.4,-35],[46,9.02,-22],.8);
}
function serviceSlipways(k:Kit):void{
 slipway(k,-33,-32,1.18,4);slipway(k,-31,8,.92,5);
 slipway(k,44,7,1.22,5);slipway(k,8,53,1.08,4);
 crane(k,-44,29,1.12,1);crane(k,54,-48,1.34,-1);crane(k,12,54,.74,1);
}
function plantedLevees(k:Kit):void{
 for(const [x,z,s,f] of [[-34,-72,19,2],[-62,-28,18,3],[49,60,28,3],[68,-21,23,4],[-47,20,19,3],[17,75,16,2],[-6,-92,22,3],[49,-88,26,3]] as const)levee(k,x,z,s,f);
}
function tideExchangeWorks(k:Kit):void{
 tidalExchange(k,-3.2,-57.0);tidalForebay(k,-3.2,-57.0);
 quayLineStation(k,10.7,-32.15);
}
export const waterfrontDistricts:Readonly<Record<'air-landings'|'service-slipways'|'planted-levees'|'tide-exchange-works',(k:Kit)=>void>>={
 'air-landings':airLandings,
 'service-slipways':serviceSlipways,
 'planted-levees':plantedLevees,
 'tide-exchange-works':tideExchangeWorks,
};
