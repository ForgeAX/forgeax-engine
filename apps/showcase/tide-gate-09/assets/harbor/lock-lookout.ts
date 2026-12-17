import {observationRoof} from './observation-roof.ts';
import {model,sel} from '@forgeax/engine/modeling';
import {patch} from './kit.ts';
import type {Kit,Vec3} from './kit.ts';
import {lookoutLamps} from './lookout-lighting.ts';
import type {LookoutLamp} from './lookout-lighting.ts';

function casting(k:Kit,material:string,profiles:readonly (readonly [number,number,number][])[],tile=1):void{
 const form=model(),op=form.loft({profiles,match:'index',segments:1,material:'shell'});
 if(op.status==='failed')throw op.error;
 form.orient(sel.all());form.markSharp(sel.edges.dihedral('>',44));form.uv.project({mode:'box',scale:tile});
 k.add(material,form.toMesh({normals:{mode:'autoSmooth',angle:44}}).unwrap().mesh,[0,0,0],[1,1,1],undefined,tile);
}
// The glazing leans out below its roof. Corner panes wrap around the lock end
// so a passenger can follow the gate through the turn at the boarding door.
const stations:readonly Vec3[]=[[-3.58,-1.31,1.12],[-4.55,-1.16,1.20],[-5.23,-.91,1.256],[-5.72,-.55,1.27],[-5.89,0,1.28],[-5.72,.55,1.27],[-5.23,.91,1.256],[-4.55,1.16,1.20],[-3.58,1.31,1.12]];
function at([x,z,top]:Vec3,level:number):[number,number,number]{
 const t=Math.max(0,level);return [x+.33*t, .135+(top-.135)*level,z*(1-.19*t)];
}
function strip(k:Kit,name:string,points:readonly Vec3[],r:number,sides=8):void{
 for(let i=1;i<points.length;i++)k.pipe(name,points[i-1],points[i],r,r,sides);
}
// A continuous bent windscreen seats in a deep cantilevered brow and a drained
// sill. Both side knees carry the roof loads aft of the forward sight line.
function glazingStation(u:number):[number,number,number]{
 const i=Math.min(7,Math.floor(u)),t=u-i;
 const a=stations[Math.max(0,i-1)],b=stations[i],c=stations[i+1],d=stations[Math.min(8,i+2)];
 return b.map((v,j)=>.5*(2*v+t*(-a[j]+c[j]+t*(2*a[j]-5*v+4*c[j]-d[j]+t*(-a[j]+3*v-3*c[j]+d[j]))))) as [number,number,number];
}
function windowPoint(u:number,v:number,depth=0):[number,number,number]{
 const station=glazingStation(u),foot=at(station,0),head=at(station,1);
 const p=foot.map((x,i)=>x+v*(head[i]-x));
 const a=at(glazingStation(Math.max(0,u-.002)),.5),b=at(glazingStation(Math.min(8,u+.002)),.5);
 const dx=b[0]-a[0],dz=b[2]-a[2],l=Math.hypot(dx,dz);
 return [p[0]-depth*dz/l,p[1],p[2]+depth*dx/l];
}
// The inspection light clips into the side channel behind the windscreen. Its
// long axis follows the vessel; the lenses sit flush in the removable drawer.
function inspectionVisor(k:Kit,{side,mount,lens,aim}:LookoutLamp):void{
 const delta=aim.map((v,i)=>v-lens[i]),length=Math.hypot(...delta),n=delta.map(v=>v/length);
 const axis=[1-n[0]*n[0],-n[0]*n[1],-n[0]*n[2]],len=Math.hypot(...axis),u=axis.map(v=>v/len);
 const v=[n[1]*u[2]-n[2]*u[1],n[2]*u[0]-n[0]*u[2],n[0]*u[1]-n[1]*u[0]];
 const point=(a:number,b:number,d:number,origin:Vec3=lens):[number,number,number]=>origin.map((q,j)=>q+a*u[j]+b*v[j]+d*n[j]) as [number,number,number];
 const panel=(x:number,w:number,h:number,d:number,origin:Vec3=lens):[number,number,number][]=>([[-.88,-1],[-1,-.46],[-1,.46],[-.88,1],
  [.88,1],[1,.46],[1,-.46],[.88,-1]] as const).map(([a,b])=>point(x+a*w,b*h,d,origin));
 casting(k,'cabin-alloy',[panel(0,.091,.023,-.008,mount),panel(0,.142,.031,-.018),
  panel(0,.149,.034,.003),panel(0,.144,.031,.009)]);
 casting(k,'grip-rubber',[panel(0,.136,.025,.009),panel(0,.132,.023,.012)]);
 for(const x of [-.065,.065]){
  casting(k,'porcelain',[panel(x,.057,.020,.012),panel(x,.055,.019,.015)]);
  casting(k,side<0?'amber':'ice',[panel(x,.049,.014,.015),panel(x,.047,.012,.019)]);
 }
 for(const x of [-.132,.132])k.pipe('rail-brass',point(x,0,.007),point(x,0,.013),.0055,.005,8);
}
function windscreen(k:Kit):void{
 const intervals=28;
 const glazing=patch(intervals,3,(u,v)=>{
  const p=windowPoint(u*8,v),q=windowPoint(u*8,v,.1);
  return [p,[10*(q[0]-p[0]),-.21,10*(q[2]-p[2])]];
 });
 k.add('glass',glazing,[0,0,0]);
 const band=(material:string,begin:number,end:number,steps:number,profile:readonly (readonly [number,number])[],tile=1):void=>{
  const hoops=Array.from({length:steps+1},(_,i)=>profile.map(([v,d])=>windowPoint(begin+(end-begin)*i/steps,v,d)));
  casting(k,material,hoops,tile);
 };
 // The channels close over the glass edge. The undercut behind the metal
 // lip holds a separate dark gasket and keeps the bronze rub rail proud.
 band('cabin-alloy',0,8,intervals,[[.015,-.058],[.002,-.066],[-.029,-.056],[-.035,.066],[-.014,.084],[.073,.073],[.081,.048],[.060,.029],[.020,.029],[.020,-.025],[.069,-.035],[.069,-.05]]);
 band('grip-rubber',0,8,intervals,[[.054,-.033],[.071,-.030],[.073,-.004],[.064,.025],[.047,.023]]);
 band('rail-brass',0,8,intervals,[[.008,.083],[.016,.086],[.034,.082],[.037,.073],[.009,.074]]);
 // The roof channel carries the main load. This bead clamps the vertical
 // glass into it and retains the outer rain lip and inner replaceable seal.
 band('cabin-alloy',0,8,intervals,[[.964,-.018],[.968,-.046],[.984,-.055],[1.017,-.058],[1.026,.026],[1.009,.070],[.986,.081],[.969,.060],[.976,.031],[.993,.023],[.992,-.012]]);
 band('grip-rubber',0,8,intervals,[[.959,-.020],[.962,-.030],[.974,-.028],[.977,.020],[.965,.029],[.961,.018]]);
 for(let bay=0;bay<8;bay++){
  band('porcelain',bay+.018,bay+.982,4,[[.974,-.047],[.982,-.058],[.999,-.059],[1.001,-.055],[.983,-.053]]);
 }
 band('rail-brass',0,8,intervals,[[.991,.079],[.998,.076],[1.003,.067],[1.001,.064],[.989,.073]]);
 for(const mirror of [false,true]){
  const station=(u:number):number=>mirror?8-u:u;
  // The foot is close to the boarding corridor; the flared knee spreads the
  // head into the canopy rail. A recessed web is visible on its cabin side.
  const levels:readonly (readonly [number,number,number,number])[]=[[.00,1.48,.103,.086],[.075,1.48,.11,.096],[.20,1.50,.072,.060],
   [.68,1.58,.064,.056],[.82,1.64,.079,.066],[.92,1.74,.116,.077],[1.015,1.79,.151,.085]];
  // Land the swept knee near the aft wrap joint. This pairs its silhouette
  // with the side bay jamb while leaving the central windscreen clear.
  const kneeSetback=1.22;
  const kneePoint=(levelStation:number,v:number,du:number,depth:number):[number,number,number]=>{
   const u=levelStation-kneeSetback;
   const mid=windowPoint(station(u),v,depth);
   const a=windowPoint(station(u-.01),v),b=windowPoint(station(u+.01),v);
   return [mid[0]+du*(b[0]-a[0])*50,mid[1],mid[2]+du*(b[2]-a[2])*50];
  };
  const hoops=levels.map(([v,u,width,deep])=>([[-width,-deep*.65],[-width*.72,-deep],
   [width*.70,-deep],[width,-deep*.66],[width,.031],[width*.69,.058],[-width*.70,.058],[-width,.030]] as const)
   .map(([du,d])=>kneePoint(u,v,du,d)));
  casting(k,'marine-enamel',hoops);
  // The cast knee forks around the inspection cover. The tapered webs carry
  // load from the two bolted ears into the stem without widening the opening.
  const head:readonly (readonly [number,number,number,number])[]=[
   [.855,1.675,.029,.073],[.882,1.702,.042,.076],[.922,1.740,.084,.080],
   [.963,1.768,.112,.083],[.983,1.783,.109,.085],[.992,1.787,.096,.085]
  ];
  const section=([v,u,w,d]:readonly [number,number,number,number],front:number,back:number):[number,number,number][]=>([[-w*.82,-d-back],[-w,-d-back-(front-back)*.23],
   [-w*.97,-d-front+(front-back)*.22],[-w*.82,-d-front],[w*.82,-d-front],
   [w*.97,-d-front+(front-back)*.22],[w,-d-back-(front-back)*.23],[w*.82,-d-back]] as const)
   .map(([du,depth])=>kneePoint(u,v,du,depth));
  casting(k,'cabin-alloy',head.map(row=>section(row,.026,.001)),.32);
  casting(k,'grip-rubber',head.slice(1,-1).map(([v,u,w,d])=>section([v,u,w*.89,d],.032,.023)),.25);
  casting(k,'verdigris',head.slice(1,-1).map(([v,u,w,d])=>section([v,u,w*.83,d],.038,.031)));
  for(const side of [-1,1]){
   const rib=head.slice(0,-1).map(([v,u,w,d],i)=>{
    const reach=[.024,.034,.054,.057,.043][i];
    const mid=side*w*.56,width=[.009,.012,.013,.019,.012][i];
    return ([[-1,-d-.018],[-1,-d-reach+.002],[-.60,-d-reach],
     [.62,-d-reach],[1,-d-reach+.002],[1,-d-.018]] as const)
     .map(([f,depth])=>kneePoint(u,v,mid+f*width,depth));
   });
   casting(k,'spindrift',rib);
   const axis=(depth:number):Vec3=>kneePoint(1.768,.963,side*.061,depth);
   // A chamfered washer and plated hex head protrude past the load web.
   k.pipe('cabin-alloy',axis(-.136),axis(-.143),.026,.024,18);
   k.pipe('bronze',axis(-.143),axis(-.148),.023,.019,18);
   k.pipe('porcelain',axis(-.148),axis(-.158),.015,.015,6);
   k.pipe('metal',axis(-.158),axis(-.161),.015,.012,6);
  }
  const inset=levels.slice(1,-1).map(([v,u,w,d])=>([[-w*.51,-d-.003],[w*.51,-d-.003],[w*.47,-d-.010],[-w*.47,-d-.010]] as const).map(([du,depth])=>kneePoint(u,v,du,depth)));
  casting(k,'cabin-alloy',inset);
  // The removable keeper follows the taper of the web. Its return edge
  // catches the visor light above the dark elastomer bedding.
  const keeper=levels.slice(1,-1).map(([v,u,w,d])=>([[.43,-.005],[.55,-.007],[.57,-.015],[.46,-.017],[.40,-.010]] as const)
   .map(([fraction,offset])=>kneePoint(u,v,w*fraction,-d+offset)));
  casting(k,'rail-brass',keeper);
  // Wiper pivot and geared arm rest against the top edge. The blade's rubber
  // wiping lip, pressed carrier and pin sit on the outside of the glazing.
  const point=(u:number,v:number,depth:number):[number,number,number]=>windowPoint(station(u),v,depth);
  const boss=(u:number,v:number,r:number):void=>{
   k.pipe('cabin-alloy',point(u,v,.065),point(u,v,.12),r,r*.83,16);
   k.pipe('rail-brass',point(u,v,.119),point(u,v,.136),r*.51,r*.50,12);
  };
  const shoe=(u:number):[number,number,number][]=>([[.952,.064],[.946,.072],[.959,.094],[.984,.098],[1.003,.068],[.990,.051]] as const)
   .map(([v,d])=>point(u,v,d));
  casting(k,'marine-enamel',[shoe(1.83),shoe(1.96),shoe(2.08)]);
  boss(1.89,.952,.047);boss(2.04,.959,.028);
  for(const [u,v,target,level,r] of [[1.89,.952,2.58,.903,.014],[2.04,.959,2.63,.923,.009]] as const){
   k.pipe('cabin-alloy',point(u,v,.133),point(target,level,.045),r,r*.77,8);
  }
  const carrier=(begin:number,end:number,p:readonly (readonly [number,number])[]):void=>band('cabin-alloy',Math.min(station(begin),station(end)),Math.max(station(begin),station(end)),4,p);
  carrier(2.19,3.16,[[.895,.046],[.904,.052],[.913,.043],[.910,.030],[.898,.029]]);
  band('grip-rubber',Math.min(station(2.20),station(3.15)),Math.max(station(2.20),station(3.15)),4,[[.892,.005],[.895,.032],[.902,.032],[.905,.006]]);
  for(const [v,u,w,d] of [levels[1],levels[5]]){
   for(const sign of [-1,1]){
    const a=station(u-kneeSetback+sign*.50*w);
    k.pipe('rail-brass',windowPoint(a,v,-d+.005),windowPoint(a,v,-d-.015),.017,.016,6);
   }
  }
 }
}
export function lockLookout(k:Kit):void{
 const deckRows:readonly (readonly [number,number])[]=[[-5.92,.025],[-5.72,.57],[-5.23,.94],[-4.55,1.18],[-3.57,1.31]];
 const deck=deckRows.map(([x,w]):[number,number,number][]=>[[x,.013,-w],[x,.092,-w],[x,.092,w],[x,.013,w]]);
 casting(k,'cabin-floor',deck,1.4);
 observationRoof(k);
 windscreen(k);
 for(const lamp of lookoutLamps)inspectionVisor(k,lamp);
 // The paired lounges face the lock, leaving the gangway axis free. Each
 // pressed base bridges two floor sockets; the lifted back carries a grab.
 for(const side of [-1,1]){
  const z=side*.78,x=-3.04;
  const hull=(xx:number,bottom:number,top:number,w:number):[number,number,number][]=>[[xx,bottom,z-w+.035],[xx,bottom+(top-bottom)*.24,z-w],[xx,top-(top-bottom)*.23,z-w],[xx,top,z-w+.045],[xx,top,z+w-.045],[xx,top-(top-bottom)*.23,z+w],[xx,bottom+(top-bottom)*.22,z+w],[xx,bottom,z+w-.035]];
  casting(k,'cabin-alloy',([[x-.32,.145,.18,.18],[x-.24,.14,.195,.23],[x+.22,.15,.22,.23],[x+.32,.22,.37,.20],[x+.37,.33,.42,.16]] as readonly (readonly [number,number,number,number])[]).map(v=>hull(...v)));
  casting(k,'upholstery',([[x-.31,.17,.205,.17],[x-.24,.18,.24,.217],[x+.14,.19,.224,.22],[x+.24,.20,.27,.205]] as readonly (readonly [number,number,number,number])[]).map(v=>hull(...v)));
  casting(k,'upholstery',([[x+.20,.244,.29,.183],[x+.244,.262,.439,.202],[x+.29,.292,.475,.176],[x+.319,.333,.443,.155]] as readonly (readonly [number,number,number,number])[]).map(v=>hull(...v)));
  const grip=([[-.15,.396],[-.15,.51],[-.11,.54],[.11,.54],[.15,.51],[.15,.396]] as const).map(([dz,y]):Vec3=>[x+.365,y,z+dz]);
  strip(k,'rail-brass',grip,.014);
  for(const offset of [-.185,.17]){
   const xx=x+offset;
   k.box('tread',xx,.107,z,.147,.029,.33);
   k.pipe('metal',[xx,.11,z],[xx+.033,.166,z],.051,.044,8);
   for(const dz of [-.127,.127])k.pipe('bronze',[xx,.12,z+dz],[xx,.135,z+dz],.021,.021,6);
  }
 }
 // The fairlead, shoes and cleats are visible outside beneath the glass.
 for(const s of [-1,1]){
  const a=[-5.29,.142,s*.951],b=[-4.99,.141,s*1.03];
  k.pipe('bronze',a,[a[0],.241,a[2]],.040,.033,8);
  k.pipe('bronze',b,[b[0],.241,b[2]],.040,.033,8);
  k.pipe('metal',[a[0]-.065,.247,a[2]],[b[0]+.065,.247,b[2]],.037,.037,8);
 }
}
