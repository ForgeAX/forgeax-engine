import {model,sel} from '@forgeax/engine/modeling';
import type {Kit} from './kit.ts';
import {patch} from './kit.ts';

type Vec3 = [number, number, number];
type Station = readonly [number, number, number, number];

// Stations follow the windscreen header into a raised observation bay, then
// drop back to the insulated passenger roof at the first enclosed frame.
export const roofJoint=-1.17;
const stations: readonly Station[]=[
 [-5.56,.036,1.28,.045],[-5.39,.45,1.27,.10],[-4.90,.74,1.256,.17],
 [-4.40,.91,1.217,.21],[-4.22,.95,1.20,.23],[-3.65,1.016,1.15,.28],
 [-3.25,1.062,1.12,.31],[-2.72,1.085,1.11,.33],[-2.22,1.10,1.07,.31],
 [-1.80,1.105,.995,.26],[-1.44,1.108,.90,.16],[roofJoint,1.115,.846,.095],
];
function crown([x,w,y,rise]: Station,u: number): Vec3{
 return [x,y+rise*(1-u*u),w*u];
}
function casting(k: Kit,material: string,rings: readonly (readonly Vec3[])[]): void{
 const part=model(),result=part.loft({profiles:rings,match:'index',segments:1,material:'formed'});
 if(result.status==='failed')throw result.error;
 part.orient(sel.all());part.markSharp(sel.edges.dihedral('>',43));
 part.uv.project({mode:'box',scale:.45});
 k.add(material,part.toMesh({normals:{mode:'autoSmooth',angle:43}}).unwrap().mesh,[0,0,0]);
}
function panel(k: Kit,material: string,count: number,sample: (u: number, v: number) => Vec3): void{
 const point=(u: number,v: number): Vec3=>sample(Math.max(0,Math.min(count,u)),Math.max(0,Math.min(1,v)));
 const skin=patch(count,16,(u,v)=>{
  const i=u*count,p=point(i,v),a=point(i-.002,v),b=point(i+.002,v),c=point(i,v-.001),d=point(i,v+.001);
  const x=b.map((s,j)=>s-a[j]),z=d.map((s,j)=>s-c[j]);
  const n: Vec3=[z[1]*x[2]-z[2]*x[1],z[2]*x[0]-z[0]*x[2],z[0]*x[1]-z[1]*x[0]];
  const l=Math.hypot(...n)||1;
  return [p,n.map(s=>s/l)];
 });
 k.add(material,skin,[0,0,0]);
}
function station(i: number): Station{
 const j=Math.min(stations.length-2,Math.floor(i)),t=i-j;
 return stations[j].map((v,k)=>v+t*(stations[j+1][k]-v)) as unknown as Station;
}
// A removable cap traps each curved glazing bow in its edge channel. The
// formed saddle broadens toward the sill and its cover lifts off inboard.
function bowShoe(k: Kit,s: Station,side: number,wide: number): void{
 const local=(dx: number,u: number,h: number): Vec3=>{const [x,y,z]=crown(s,side*u);return [x+dx,y+h,z];};
 const ring=(u: number,w: number,h: number): Vec3[]=>[[-w,.010],[-w*.70,.027],[w*.70,.027],[w,.010],
  [w,-h*.62],[w*.58,-h],[-w*.58,-h],[-w,-h*.62]].map(([dx,dy])=>local(dx,u,dy));
 casting(k,'cabin-alloy',([[.77,.030,.038],[.84,.043,.053],[.925,wide,.062],[.997,wide*.86,.040]] as readonly (readonly [number, number, number])[]).map(a=>ring(...a)));
 const cover=(u: number,w: number,h: number): Vec3[]=>[[-w,-h],[w,-h],[w*.9,-h-.006],[-w*.9,-h-.006]].map(([dx,dy])=>local(dx,u,dy));
 casting(k,'metal',[cover(.83,.009,.051),cover(.86,.015,.055),cover(.925,wide*.37,.062),cover(.962,wide*.24,.053)]);
 for(const dx of [-wide*.65,wide*.65]){
  k.pipe('rail-brass',local(dx,.93,-.050),local(dx,.93,-.062),.012,.010,8);
  k.pipe('tread',local(dx,.93,-.062),local(dx,.93,-.064),.0038,.0038,6);
 }
}
export function observationRoof(k: Kit): void{
 const end=stations.length-1;
 // Each laminated roof light terminates inside a glazing bow. Per-pane UVs
 // give the fired ceramic border the same boundary as the physical glass.
 for(const [first,last] of [[0,1],[1,3],[3,7],[7,end]] as const){
  const span=last-first;
  panel(k,'glass',span,(i,v)=>crown(station(first+.004+i*(span-.008)/span),1.91*v-.955));
 }
 for(const side of [-1,1]){
  // Hollow rolled edge with a separate compression seal, bright rain lip
  // and an undercut below the exterior drip channel.
  const edge=(mat: string,profile: readonly (readonly [number, number])[]): void=>casting(k,mat,stations.map(s=>profile.map(([u,h])=>{
   const p=crown(s,side*u);p[1]+=h;return p;
  })));
  edge('cabin-alloy',[[.928,-.010],[.933,.010],[.950,.024],[.992,.017],[1.018,-.002],[1.018,-.028],[1.005,-.041],[.978,-.038],[.959,-.017]]);
  edge('grip-rubber',[[.918,-.009],[.922,.003],[.937,.006],[.941,-.013]]);
  edge('rail-brass',[[.990,.020],[.998,.019],[1.017,.005],[1.013,-.002]]);
  // Joint gaps let each underside liner lift free without removing the pane.
  for(const [start,stop] of [[1,3],[3,5.4],[5.4,7],[7,9],[9,end]] as const){
   const profile: readonly (readonly [number, number])[]=[[.945,-.008],[.961,-.012],[.981,-.036],[.973,-.041],[.951,-.025],[.941,-.015]];
   const sections=[start+.022,...stations.map((_,i)=>i).filter(i=>i>start+.022 && i<stop-.022),stop-.022];
   casting(k,'spindrift',sections.map(i=>profile.map(([u,h])=>{
    const p=crown(station(i),side*u);p[1]+=h;return p;
   })));
  }
  // Full-height sidelights meet the sill and the new roof directly. The
  // deep horizontal tube still carries the insulated aft saloon ceiling.
  const nose=5+(-3.58-stations[5][0])/(stations[6][0]-stations[5][0]);
  const posts=[nose,7,9,end];
  const sidelight=(i: number,v: number): Vec3=>{
   const [x,w,h]=station(i),t=(i-nose)/(end-nose);
   const foot=1.31+.07*Math.min(1,t*2);
   return [x,.071+(h-.071)*v,side*(foot+(w-foot)*v)];
  };
  for(let bay=1;bay<posts.length;bay++){
   const first=posts[bay-1],last=posts[bay];
   panel(k,'glass',4,(i,v)=>sidelight(first+(last-first)*i/4,side>0?1-v:v));
  }
  for(const i of posts){
   const wide=i===end?.056:.032;
   const hip=(v: number,dx: number,dz: number): Vec3=>{const [x,y,z]=sidelight(i,v);return [x+dx,y,z+side*dz];};
   casting(k,'cabin-alloy',([[0,.043],[.09,.033],[.58,.018],[.88,.022],[1,wide]] as const).map(([v,w])=>
    [[-w,-.016],[-w*.65,-.027],[w*.65,-.027],[w,-.016],[w,.015],[-w,.015]].map(([dx,dz])=>hip(v,dx,dz))));
   casting(k,'grip-rubber',([[.033,.029],[.09,.026],[.58,.015],[.88,.019],[.984,wide*.87]] as const).map(([v,w])=>
    [[-w,.012],[-w*.82,.020],[w*.82,.020],[w,.012]].map(([dx,dz])=>hip(v,dx,dz))));
  }

 }
 // Cambered glazing bows bolt into both edge channels. The front bow also
 // carries the two inspection visors. The clear central span has no duct.
 for(const [index,half] of [[1,.018],[3,.026],[7,.021],[end,.054]] as const){
  const s=stations[index];
  const rings=Array.from({length:21},(_,j)=>{
   const [x,y,z]=crown(s,j/10-1);
   return ([[-half,-.018],[-half,.008],[-half*.70,.022],[half*.70,.022],[half,.008],[half,-.018],[half*.49,-.027],[-half*.49,-.027]] as const)
    .map(([dx,dy]): Vec3=>[x+dx,y+dy,z]);
  });
  casting(k,'verdigris',rings);
  for(const side of [-1,1]){
   bowShoe(k,s,side,index===end?.095:.071);
  }
 }
}
