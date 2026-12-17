import {model,sel} from '@forgeax/engine/modeling';
import {returnWeir} from './return-weir.ts';
import {headerIsolation} from './header-isolation.ts';
import {patch} from './kit.ts';
import type {Kit,Vec3} from './kit.ts';

export const liftSeat:readonly [number,number,number]=[-.65,13.62,-5.29];
export const liftSize=1.47;
export const separators:readonly Vec3[]=[[-7,5.56,1.27],[-3.94,4.47,1.14],[.18,3.85,1.03],[6.2,4.92,1.21]];
const headerY=11.92,headerZ=-5.85;
const lowerPool={x:-2.08,y:9.64,z:-9.38,halfWidth:2.08,halfDepth:.68};
const tau=2*Math.PI;
const blend=(a:readonly number[],b:readonly number[],t:number):number[]=>a.map((v,i)=>v+(b[i]-v)*t);
const norm=(v:readonly number[]):[number,number,number]=>{const length=Math.hypot(...v);return v.map(x=>x/length) as [number,number,number];};
const cross=(a:readonly number[],b:readonly number[]):[number,number,number]=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
// Sweep the pipe through tangent elbows with one ring at each longitudinal
// sample. The end rings terminate inside flanges or the receiving vessel.
function line(k:Kit,material:string,points:readonly Vec3[],r:number,sides=14):void{
 const path:(readonly number[])[]=[points[0]];
 for(let i=1;i<points.length-1;i++){
  const b=points[i],a=points[i-1],c=points[i+1];
  const near=(p:readonly number[]):number[]=>blend(b,p,Math.min(.32,1.8*r/Math.hypot(...p.map((v,j)=>v-b[j]))));
  const start=near(a),end=near(c);path.push(start);
  for(let j=1;j<=5;j++){const u=j/5;path.push(blend(blend(start,b,u),blend(b,end,u),u));}
 }
 path.push(points.at(-1)!);
 const frames=path.map((p,j):{t:[number,number,number];p:readonly number[];side:[number,number,number];up:[number,number,number]}=>{
  const a=path[Math.max(0,j-1)],b=path[Math.min(path.length-1,j+1)],t=norm(b.map((v,i)=>v-a[i]));
  return {t,p,side:[0,0,0],up:[0,0,0]};
 });
 let ref:[number,number,number]=Math.abs(frames[0].t[1])>.88?[1,0,0]:[0,1,0];
 for(const f of frames){f.side=norm(cross(f.t,ref));ref=norm(cross(f.side,f.t));f.up=ref;}
 const pipe=patch(sides,frames.length-1,(u,v)=>{const f=frames[Math.round(v*(frames.length-1))],n=f.side.map((s,i)=>Math.cos(tau*u)*s+Math.sin(tau*u)*f.up[i]);return [f.p.map((x,i)=>x+r*n[i]),n];});
 // Keep the coating in physical scale along long runs and short-radius elbows.
 const metersPerTile=1.24,turns=Math.max(1,Math.round(tau*r/metersPerTile));
 const pipeUv=pipe.attributes.uv as number[];
 let distance=0;
 for(let j=0;j<frames.length;j++){
  if(j>0)distance+=Math.hypot(...frames[j].p.map((x,i)=>x-frames[j-1].p[i]));
  for(let i=0;i<=sides;i++){
   const uv=2*(j*(sides+1)+i);
   pipeUv[uv]=turns*i/sides;
   pipeUv[uv+1]=distance/metersPerTile;
  }
 }
 k.add(material,pipe,[0,0,0]);
}
function turnedFlange(k:Kit,at:Vec3,axis:Vec3,r:number):void{
 const end=(s:number):number[]=>at.map((v,i)=>v+s*axis[i]);
 k.pipe('verdigris',end(-.14),end(.14),r,r,16);
 k.pipe('bronze',end(-.055),end(.055),r*1.045,r*1.045,16);
}
// One pressed tray receives leakage from the gland. Its folded sides and floor
// continue through the narrow spout above the upper catch basin.
function sealDrain(k:Kit,x:number,z:number,basinX:number,lipZ:number):void{
 const levels:readonly (readonly [number,number,number,number,number])[]=[[x,z+.21,11.78,1.52,.15],[x,z-.73,11.73,1.52,.15],
  [x-.18,z-1.24,11.67,1.21,.17],[basinX+.40,lipZ+.74,11.59,.34,.12],
  [basinX+.40,lipZ+.24,11.54,.30,.10]];
 const channel=model();
 const profiles=levels.map(([cx,cz,y,w,h])=>([[-w-.04,h],[-w+.04,h],[-w+.11,.045],
  [w-.11,.045],[w-.04,h],[w+.04,h],[w-.055,-.035],[-w+.055,-.035]] as const)
  .map(([dx,dy]):[number,number,number]=>[cx+dx,y+dy,cz]));
 const built=channel.loft({profiles,match:'index',caps:true,material:'seam-metal',sharpAngle:37});
 if(built.status==='failed')throw built.error;
 channel.orient(sel.all());channel.uv.project({mode:'box',scale:1.15});
 k.add('seam-metal',channel.toMesh({normals:{mode:'autoSmooth',angle:37}}).unwrap().mesh,[0,0,0]);
 // A shallow film follows the actual sloping floor. A broken, wandering edge
 // leaves dry metal visible at both sides, becoming a continuous strip at the mouth.
 const film=patch(7,20,(u,v)=>{
  const t=v*(levels.length-1),i=Math.min(levels.length-2,Math.floor(t));
  const [cx,cz,y,w]=blend(levels[i],levels[i+1],t-i);
  const wet=(w-.115)*(.26+.56*v+.085*Math.sin(13*v)+.038*Math.cos(39*v));
  return [[cx+(u*2-1)*wet+.085*(1-v)*Math.sin(18*v),y+.054,cz],[0,1,-.075]];
 });
 k.add('filter-water',film,[0,0,0],[1,1,1],undefined,1);
 const [cx,cz,y,w]=levels.at(-1)!;
 k.add('falling-stream',patch(6,5,(u,v)=>[[cx+(u-.5)*(w-.05)*(1-.35*v),y+.052-.16*v*v,cz-.19*v],[0,1-v,-v]]),[0,0,0]);
}
// Condensate leaves below each sight gauge. Four isolation levers let the
// operator take one separator offline while the others feed the shared header.
function separatorHeader(k:Kit):Vec3{
 const start=separators[0][0]-.56,end=separators.at(-1)![0]+.55;
 line(k,'marine-enamel',[[start,headerY,headerZ],[end,headerY,headerZ]],.29,20);
 for(const [x,,r] of separators){
  const bx=x+.34*r,by=12.85,bz=-3.73-.90*r;
  line(k,'rail-brass',[[bx,by,bz+.17],[bx,by,headerZ],[bx,headerY,headerZ]],.197);
  turnedFlange(k,[bx,by,bz-.025],[0,0,1],.295);
  k.pipe('verdigris',[bx,12.31,headerZ],[bx,12.60,headerZ],.252,.238,12);
  k.pipe('metal',[bx,12.46,headerZ-.14],[bx,12.46,headerZ-.39],.087,.072,10);
  k.pipe('bronze',[bx-.03,12.46,headerZ-.38],[bx+.35,12.54,headerZ-.38],.062,.051,9);
  k.pipe('verdigris',[bx+.24,12.52,headerZ-.38],[bx+.48,12.575,headerZ-.38],.076,.066,9);
  k.pipe('metal',[bx-.18,headerY,headerZ],[bx+.18,headerY,headerZ],.326,.326,16);
 }
 headerIsolation(k,-4.94,headerY,headerZ);
 turnedFlange(k,[start,headerY,headerZ],[1,0,0],.352);
 return [end,headerY,headerZ];
}
// Folded receiver has a waterline, rolled lip and two drained ends. Its back
// brackets transfer the load into the wall above the planted polishing beds.
function lowerReceiver(k:Kit):void{
 const {x,y,z,halfWidth:w,halfDepth:d}=lowerPool;
 const profile=(wide:number,deep:number,h:number):[number,number,number][]=>([[-.86,-1],[.86,-1],[1,-.62],[1,.65],[.88,1],[-.88,1],[-1,.65],[-1,-.62]] as const).map(([u,v]):[number,number,number]=>[x+u*wide,y+h,z+v*deep]);
 const shell=model();
 const op=shell.loft({profiles:[profile(w-.21,d-.17,-.48),profile(w-.04,d-.04,-.18),profile(w,d,.085),profile(w-.085,d-.07,.11),profile(w-.16,d-.13,-.18)],caps:false,match:'index',material:'verdigris',sharpAngle:36});
 if(op.status==='failed')throw op.error;
 shell.orient(sel.all());shell.uv.project({mode:'box',scale:1});
 k.add('verdigris',shell.toMesh({normals:{mode:'autoSmooth',angle:36}}).unwrap().mesh,[0,0,0]);
 k.add('filter-water',patch(14,5,(u,v)=>{
  const side=2*v-1,span=w-.12-.19*Math.max(0,(Math.abs(side)-.56)/.44);
  return [[x+(2*u-1)*span,y,z+side*(d-.10)],[0,1,0]];
 }),[0,0,0],[1,1,1],undefined,1);
 const lip=profile(w-.042,d-.035,.10);
 for(let j=0;j<lip.length;j++)k.pipe('rail-brass',lip[j],lip[(j+1)%lip.length],.028,.028,8);
 for(const sign of [-1,1]){
  const bx=x+sign*1.29;
  k.pipe('metal',[bx,y-.37,z+.14],[bx,y-1.23,-8.02],.10,.15,8);
  k.pipe('verdigris',[bx,y-.32,z+.11],[bx,y-.32,-8.05],.105,.105,8);
  const tail:Vec3=[sign<0?-5.93:.82,sign<0?7.85:8.05,-8.13];
  line(k,'rail-brass',[[x+sign*(w-.26),y-.29,z],[tail[0],y-.29,z],[tail[0],8.24,z],[tail[0],8.21,tail[2]],tail],.112);
 }
}
export function recoveryPumpSkid(k:Kit):void{
 const [x,y,z]=liftSeat;
 // The sump and its observation glass are in front of the separators.
 // The pump's axial suction enters the scrolled casing from the gallery face.
 const suction=z-1.22*liftSize;
 const outlet=separatorHeader(k);
 const supply:readonly Vec3[]=[outlet,[outlet[0]+.22,headerY,headerZ],[outlet[0]+.22,headerY,-6.53],[5.91,11.84,-6.53],[5.91,12.10,-7.62],[2.86,12.10,-7.62],[x,12.1,-7.62],[x,y,-7.62],[x,y,suction+.12]];
 line(k,'marine-enamel',supply,.39);
 // The inlet pipe seats against a mating flange, with a compressed gasket
 // and through-studs on the cast cover's bolt circle.
 const joint=suction-.075;
 k.pipe('rubber',[x,y,joint-.035],[x,y,joint+.105],.936,.936,32);
 k.pipe('rail-brass',[x,y,joint-.145],[x,y,joint-.032],.96,.94,40);
 k.pipe('marine-enamel',[x,y,joint-.27],[x,y,joint-.14],.52,.69,24);
 for(let i=0;i<8;i++){
  const a=tau*(i+.5)/8,bx=x+.805*Math.cos(a),by=y+.805*Math.sin(a);
  k.pipe('metal',[bx,by,joint-.183],[bx,by,joint-.141],.108,.108,14);
  k.pipe('verdigris',[bx,by,joint-.275],[bx,by,joint-.181],.093,.099,6);
  k.pipe('metal',[bx,by,joint-.302],[bx,by,joint-.274],.049,.057,9);
 }
 for(const xx of [1.76,3.65,4.72])turnedFlange(k,[xx,12.10,-7.62],[1,0,0],.52);
 const exit:Vec3=[x+1.52,y-1.0,z];
 line(k,'rail-brass',[exit,[x+2.32,y+.13,z],[x+2.32,15.58,z],[x+2.32,16.25,-3.64],[x+.18,16.46,-1.14]],.35);
 turnedFlange(k,[x+2.32,15.02,z],[0,1,0],.52);
 k.pipe('verdigris',[x-.95,11.17,z-.17],[x-.76,12.67,z+.06],.16,.27,12);
 k.pipe('verdigris',[x+.95,11.17,z-.17],[x+.76,12.67,z+.06],.16,.27,12);
 k.box('seam-metal',x,11.32,z+.74,3.75,.26,3.21,undefined,1.7);
 // A broad overflow at the gallery edge makes the fall from the processing
 // floor into the polishing trough visible from the opposite quay.
 const basinX=lowerPool.x,lipZ=-7.86;
 sealDrain(k,x,z,basinX,lipZ);
 const feedX=basinX-.47;
 returnWeir(k,basinX,lipZ,lowerPool.y);
 line(k,'rail-brass',[[x+2.32,15.33,z],[x+2.32,15.33,-6.89],[x+1.72,14.96,-7.16],[x+1.72,12.49,-7.05],[feedX,12.49,-7.05],[feedX,12.49,lipZ+.12],[feedX,12.24,lipZ+.12]],.145);
 lowerReceiver(k);
}
