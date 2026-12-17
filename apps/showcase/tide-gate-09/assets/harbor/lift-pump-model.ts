import {model,sel} from '@forgeax/engine/modeling';
import type {BakeSlot,Model} from '@forgeax/engine/modeling';
import type {TextureAsset} from '@forgeax/engine/types';
import {finish} from './pump-model.ts';

const tau=Math.PI*2;
const enamel:Record<string,BakeSlot>={...(finish as unknown as Record<string,BakeSlot>),enamel:{baseColor:[.061,.220,.189,1],roughness:.465,metallic:.26}};
function outwardLoop(profile:readonly (readonly [number,number])[]):readonly (readonly [number,number])[]{
 const n=profile.length;
 if(n<2)return profile;
 if(n>=4&&profile[0][0]===profile[n-1][0]&&profile[0][1]===profile[n-1][1]){
  let area=0;
  for(let i=0;i+1<n;i++)area+=profile[i][0]*profile[i+1][1]-profile[i+1][0]*profile[i][1];
  return area<0?[...profile].reverse():profile;
 }
 return profile[0][1]>profile[n-1][1]?[...profile].reverse():profile;
}
function lathe(profile:readonly (readonly [number,number])[],n:number,material:string):Model{
 const m=model(),op=m.revolve({points:outwardLoop(profile),segments:n,material});
 if(op.status==='failed')throw op.error;
 m.rotate(sel.all(),'x',90);return m;
}
// A radiused scroll widens around the impeller. Mold variation belongs to the
// high surface. Both meshes use the same draft, parting plane and bolt stations.
function scrollRadius(a:number):number{
 const u=(a+Math.PI*.22)/tau,returnT=Math.min(1,Math.max(0,(u-.80)/.20));
 return 1.12+.32*u-.32*returnT*returnT*(3-2*returnT);
}
function castingRound(a:number,z:number):number{
 const x=Math.cos(a),y=Math.sin(a);
 return .0056*Math.sin(14*x+11*y+7*z)*Math.cos(8*x-13*y-16*z)
  +.0028*Math.sin(32*x-17*y+26*z)+.0018*Math.cos(39*y+21*x-32*z);
}
function makeCast(high:boolean):Model{
 const m=model(),n=high?112:44;
 const piece=(name:string,part:Model)=>m.append(part,{tag:'bake:'+name});
 const onScroll=(a:number,z:number,scale:number,relief=0):[number,number,number]=>{
  const r=(scrollRadius(a)+(high?castingRound(a,z):0))*scale+relief;
  return [r*Math.cos(a),r*Math.sin(a),z];
 };
 const stations:readonly (readonly [number,number])[]=[[-.544,.912],[-.522,.953],[-.473,.983],[-.408,1.009],
  [-.32,1.026],[-.20,1.041],[-.065,1.048],[.080,1.052],[.215,1.045],
  [.325,1.030],[.416,1.010],[.478,.983],[.516,.948],[.537,.903]];
 const levels:[number,number][]=[];
 for(let i=0;i<stations.length;i++){
  const [z,r]=stations[i];levels.push([z,r]);
  if(high&&i+1<stations.length)levels.push([(z+stations[i+1][0])*.5,(r+stations[i+1][1])*.5]);
 }
 const body=model(),profiles=levels.map(([z,r])=>Array.from({length:n},(_,j)=>onScroll(-Math.PI*.22+j*tau/n,z,r)));
 const op=body.loft({profiles,match:'index',caps:true,material:'enamel',sharpAngle:38});
 if(op.status==='failed')throw op.error;
 if(high){
  for(let j=0;j<12;j++){
   const a=j*tau/12,c=Math.cos(a),s=Math.sin(a);
   const rib=model(),r0=.72,r1=1.12+.019*j;
   const section=(r:number,z:number,w:number):[number,number,number][]=>([[-w,.00],[-w*.64,-.044],[w*.64,-.044],[w,.00],[w*.7,.029],[-w*.7,.029]] as const).map(([v,h]):[number,number,number]=>[r*c-v*s,r*s+v*c,z+h]);
   const added=rib.loft({profiles:[section(r0,-.54,.075),section(r1,-.51,.105)],match:'index',material:'enamel'});if(added.status==='failed')throw added.error;
   body.append(rib);
  }
 }
 piece('scroll',body);
 // The cast-in split flanges follow the expanding casing. The recessed line
 // between their rolled lips exposes the packing without cutting a deep groove.
 function shellRing(name:string,stations:readonly (readonly [number,number])[],mat:string):void{
  const strip=model(),profiles=stations.map(([z,r])=>Array.from({length:n},(_,j)=>onScroll(-Math.PI*.22+j*tau/n,z,r)));
  const built=strip.loft({profiles,match:'index',caps:false,material:mat,sharpAngle:39});
  if(built.status==='failed')throw built.error;piece(name,strip);
 }
 shellRing('front-split',[[-.095,1.046],[-.078,1.068],[-.056,1.084],[-.027,1.084],[-.020,1.064]],'enamel');
 shellRing('packing',[[-.024,1.065],[-.011,1.069],[.016,1.069],[.021,1.064]],'recess');
 shellRing('rear-split',[[.017,1.064],[.027,1.084],[.060,1.084],[.085,1.067],[.099,1.050]],'enamel');
 // Six pairs of clamp ears transfer the pressure load across that joint.
 // Each arm grows out of the scroll. Its bolt, washer and nut sit on flat seats.
 for(const [j,a] of [0.56,1.48,2.37,3.20,4.12,5.02].entries()){
  const r=scrollRadius(a)*1.05,c=Math.cos(a),s=Math.sin(a);
  const at=(d:number,u:number,z:number):[number,number,number]=>[(r+d)*c-u*s,(r+d)*s+u*c,z];
  for(const side of [-1,1]){
   const ear=model();
   const contour:readonly (readonly [number,number])[]=[[.014,-.116],[.129,-.113],[.206,-.084],[.238,-.036],
    [.238,.036],[.206,.084],[.129,.113],[.014,.116],[-.073,.160],[-.073,-.160]];
   const profiles=([[.038,1],[.060,1],[.164,.88],[.185,.82]] as const).map(([depth,w])=>
    contour.map(([d,u])=>at(d,u*w,depth*side)));
   const made=ear.loft({profiles,match:'index',caps:true,material:'enamel',sharpAngle:39});
   if(made.status==='failed')throw made.error;piece('clamp-ear-'+j+'-'+side,ear);
  }
  const core=lathe([[.047,-.226],[.062,-.212],[.062,.214],[.047,.236]],high?20:12,'steel');
  const seat=at(.138,0,0);m.append(core,{tag:'bake:clamp-pin-'+j,translate:seat});
  for(const side of [-1,1]){
   const washer=lathe([[.042,.179*side],[.089,.179*side],[.093,.188*side],[.085,.198*side],[.042,.198*side]],high?24:14,'steel');
   m.append(washer,{tag:'bake:clamp-washer-'+j+'-'+side,translate:seat});
   const nut=lathe([[.041,.196*side],[.071,.197*side],[.078,.209*side],[.078,.251*side],[.065,.263*side],[.040,.263*side]],6,'bronze');
   m.append(nut,{tag:'bake:clamp-nut-'+j+'-'+side,translate:seat});
  }
 }

 // The front cover is one closed annular casting. The return through the
 // bore gives the mesher an unambiguous outward face around the bolt seats.
 const faceProfile:readonly (readonly [number,number])[]=[[.565,-.984],[.64,-.96],[.675,-.89],[.71,-.82],[.771,-.746],
  [.82,-.71],[.91,-.702],[1.03,-.69],[1.083,-.632],[1.10,-.61]];
 const cover=lathe([[.38,-.43],[.96,-.43],[1.045,-.476],[1.09,-.52],[1.10,-.56],
  ...(faceProfile as readonly (readonly [number,number])[] & {toReversed():readonly (readonly [number,number])[]}).toReversed(),[.43,-.99],[.38,-.90],[.38,-.43]],64,'enamel');
 const coverDepth=(r:number):number=>{
  const hi=faceProfile.findIndex(v=>v[0]>=r);
  if(hi<=0)return faceProfile[hi===0?0:faceProfile.length-1][1];
  const [r0,z0]=faceProfile[hi-1],[r1,z1]=faceProfile[hi];
  return z0+(z1-z0)*(r-r0)/(r1-r0);
 };
 piece('bolted-cover',cover);
 // Ribs on the front casting connect its inlet boss to the bolt circle.
 // The root penetrates the cover and the crown tapers flush at each end.
 for(let j=0;j<10;j++){
  const a=(j+.5)*tau/10,c=Math.cos(a),s=Math.sin(a),rib=model();
  // The sand-cast fillet flares into the actual turned face on both
  // sides. Follow its varying depth even at the wide toe of the rib.
  const stations:readonly (readonly [number,number,number])[]=[[.59,.031,.003],[.62,.072,.017],[.658,.099,.043],[.71,.109,.061],
   [.774,.103,.055],[.842,.093,.042],[.917,.071,.028],[.968,.042,.013],[.994,.021,.002]];
  const rail=stations.map(([r,w,h])=>([[-1,.012],[-1,.003],[-.83,-.035*h],[-.62,-.18*h],
   [-.40,-.51*h],[-.20,-.88*h],[0,-h],[.20,-.88*h],[.40,-.51*h],[.62,-.18*h],
   [.83,-.035*h],[1,.003],[1,.012]] as const).map(([u,d]):[number,number,number]=>{
    const side=w*u;
    return [r*c-side*s,r*s+side*c,coverDepth(Math.hypot(r,side))+d];
   }));
  const made=rib.loft({profiles:rail,match:'index',caps:true,material:'enamel',sharpAngle:42});
  if(made.status==='failed')throw made.error;piece('cover-rib-'+j,rib);
 }
 for(let j=0;j<10;j++){
  const a=tau*j/10,c=Math.cos(a),s=Math.sin(a),cx=.965*c,cy=.965*s;
  // An integral raised pad bridges the sloping back of the cover. Its small
  // upper land is faced square to the bolt axis so the washer bears evenly.
  const pad=model(),segments=12;
  const oval=(along:number,across:number,z:number,root=false):[number,number,number][]=>Array.from({length:segments},(_,q):[number,number,number]=>{
   const radial=along*Math.cos(tau*q/segments),cross=across*Math.sin(tau*q/segments);
   return [cx+radial*c-cross*s,cy+radial*s+cross*c,
    root?z+.036*radial/along:z];
  });
  const raised=pad.loft({profiles:[oval(.147,.140,-.659,true),oval(.131,.125,-.702,true),
   oval(.124,.115,-.729),oval(.117,.111,-.746),oval(.111,.106,-.748)],
   match:'index',caps:true,material:'enamel',sharpAngle:46});
  if(raised.status==='failed')throw raised.error;
  piece('bolt-seat-'+j,pad);
  const washer=lathe([[.043,-.745],[.092,-.745],[.098,-.750],[.098,-.761],
   [.092,-.767],[.043,-.767],[.043,-.745]],high?24:12,'steel');
  m.append(washer,{tag:'bake:cover-washer-'+j,translate:[cx,cy,0]});
  const bolt=lathe([[0,-.762],[.070,-.762],[.077,-.770],[.077,-.806],
   [.064,-.815],[0,-.815]],6,'steel');
  m.append(bolt,{tag:'bake:cover-bolt-'+j,translate:[cx,cy,0]});
 }
 piece('suction-flange',lathe([[.33,-.91],[.46,-.91],[.47,-1.07],[.66,-1.10],[.68,-1.17],[.63,-1.24],[.35,-1.24],[.33,-.91]],n,'bronze'));
 piece('rear-motor',lathe([[.13,.46],[.54,.46],[.66,.70],[.75,.85],[.75,1.85],[.69,2.01],[.43,2.15],[.08,2.16],[.13,.46]],n,'recess'));
 return m;
}
export function liftPumpModel(resolution:number):{readonly base:Model;readonly detail:Model}{
 const base=makeCast(false),detail=makeCast(true);
 for(const m of [base,detail]){m.orient(sel.all());m.markSharp(sel.edges.dihedral('>',43));}
 detail.uv.project({mode:'box',scale:1});base.assign(sel.all(),'atlas');base.uv.auto({resolution,padding:3,respectSharp:true});
 base.assign(sel.tag('bake:scroll'),'scroll');
 return {base,detail};
}
// The atlas position map keeps gravity vertical across UV islands. Mineral
// runoff starts below visible joint stations. Sheltered iron retains its paint.
export function liftWeather(maps:Readonly<Record<string,TextureAsset>>,bounds:{readonly min:readonly [number,number,number];readonly max:readonly [number,number,number]}):void{
 const color=maps.baseColor!.data,orm=maps.ormh!.data,p=maps.position!.data;
 const cavity=maps.cavity!.data,edge=maps.edgeWear!.data;
 const span=bounds.max.map((v,i)=>(v-bounds.min[i])/255);
 for(let i=0;i<color.length;i+=4){
  if(color[i+1]<=color[i]*1.18)continue;
  const x=bounds.min[0]+p[i]*span[0],y=bounds.min[1]+p[i+1]*span[1],z=bounds.min[2]+p[i+2]*span[2];
  const sand=.5+.27*Math.sin(13*x+9*y-6*z)+.23*Math.sin(21*y+14*z);
  const grain=.5+.5*Math.sin(17*x-23*y+9*z)*Math.cos(11*y+19*z);
  const line=Math.exp(-((z+.045+.008*Math.sin(19*y))**2)/.005);
  const drain=line*Math.max(0,.49-.40*y)*(.3+.7*sand);
  // Runoff starts at the bolt seats on the front service cover. It collects
  // on their lower edges and loses definition before reaching the inlet.
  let bleed=0,polish=0;
  if(z<-.62&&z>-.82){
   for(let j=0;j<10;j++){
    const a=tau*j/10,dx=x-.965*Math.cos(a),dy=.965*Math.sin(a)-y;
    const radius=Math.hypot(dx,dy);
    if(radius<.19)polish=Math.max(polish,Math.exp(-((radius-.108)**2)/.00054));
    if(dy>.075&&dy<.40){
     const t=(dy-.075)/.325,w=.018+.037*t;
     bleed=Math.max(bleed,(1-t)*Math.exp(-(((dx-.023*Math.sin(7*t+a))/w)**2)));
    }
   }
  }
  const lap=Math.min(1,cavity[i]/255*.63+.37*drain+.27*bleed);
  const wear=Math.min(.40,Math.max(0,edge[i]/255-.68)*(.46+.40*sand));
  for(let c=0;c<3;c++){
   const paint=color[i+c]*(.924+.117*sand)*(1-.29*lap);
   color[i+c]=Math.min(255,paint*(1-wear)+[146,152,143][c]*wear+drain*[8,6,3][c]+bleed*[12,3,0][c]);
  }
  orm[i+1]=Math.min(224,orm[i+1]+8+grain*24+lap*29-wear*46-polish*24);
 }
}
export const liftFinish:Record<string,BakeSlot>=enamel;
export const liftFingerprint={enamel,functions:[lathe,scrollRadius,castingRound,makeCast,liftPumpModel,liftWeather].map(f=>f.toString())};
