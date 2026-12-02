import {model,sel} from '@forgeax/engine/modeling';
import {patch} from './kit.ts';
import type {Kit} from './kit.ts';

type Point2=[number,number];
type Point3=[number,number,number];

// The back pan is stamped around an open grip. A central beam and two
// serviceable pedestal castings carry each bank independently of the floor.
function stamping(k:Kit,material:string,profiles:readonly (readonly Point3[])[],tile:number):void{
 const m=model(),r=m.loft({profiles,segments:1,match:'index',material:'press'});
 if(r.status==='failed')throw r.error;
 m.orient(sel.all());m.markSharp(sel.edges.dihedral('>',46));m.uv.project({mode:'box',scale:tile});
 k.add(material,m.toMesh({normals:{mode:'autoSmooth',angle:46}}).unwrap().mesh,[0,0,0],[1,1,1],undefined,tile);
}
function pressedBack(k:Kit,x:number,z:number,serial:number):void{
 const outer:readonly Point2[]=[[0,.300],[.190,.300],[.258,.277],[.279,.233],[.284,.139],[.284,-.162],[.253,-.249],[.183,-.280],[0,-.288],[-.183,-.280],[-.253,-.249],[-.284,-.162],[-.284,.139],[-.279,.233],[-.258,.277],[-.190,.300]];
 const grip:readonly Point2[]=[[0,.205],[.109,.205],[.143,.198],[.159,.181],[.160,.167],[.154,.153],[.139,.141],[.107,.137],[0,.137],[-.107,.137],[-.139,.141],[-.154,.153],[-.160,.167],[-.159,.181],[-.143,.198],[-.109,.205]];
 const at=([a,b]:readonly number[],depth:number):Point3=>[x+a,.861+b,z-.258-.19*b-.23*a*a+depth];
 const shell=(a:readonly Point2[],b:readonly Point2[],depthA:number,depthB:number,back:boolean,mat:string):void=>{
  for(let i=0;i<a.length;i++){
   const n=(i+1)%a.length;
   const panel=patch(1,2,(u,v)=>{
    const lerp=(l:number,r:number,t:number):number=>l+(r-l)*t;
    const A=a[i].map((p,j)=>lerp(p,a[n][j],u)),B=b[i].map((p,j)=>lerp(p,b[n][j],u));
    const pt=A.map((p,j)=>lerp(p,B[j],v));
    const dish=-.034*(1-Math.min(1,Math.abs(pt[0])/.284)**2)*Math.max(0,(.13-pt[1])/.42);
    return [at(pt,lerp(depthA,depthB,v)+dish),[back?pt[0]*.7:-pt[0]*.7,back?-.17:.17,back?-1:1]];
   });
   k.add(mat,panel,[0,0,0],[1,1,1],undefined,.92+serial*.023);
  }
 };
 shell(outer,grip,-.032,-.032,true,'marine-enamel');shell(outer,grip,.012,.012,false,'upholstery');
 for(const ring of [outer,grip]){
  const radius=ring===grip?.015:.018,segments=6;
  const rim=patch(ring.length,segments,(u,v)=>{
   const i=Math.round(u*ring.length)%ring.length,prev=ring[(i+ring.length-1)%ring.length],next=ring[(i+1)%ring.length];
   const dx=next[0]-prev[0],dy=next[1]-prev[1],inv=1/Math.hypot(dx,dy),angle=v*Math.PI*2;
   const normal:Point3=[dy*inv*Math.cos(angle),-dx*inv*Math.cos(angle),Math.sin(angle)];
   const center=at(ring[i],-.014);
   return [center.map((pos,j)=>pos+normal[j]*radius),normal];
  });
  k.add('metal',rim,[0,0,0]);
 }
 // Swaged ribs stiffen the lower sheet. The fasteners are reached from
 // the quay side without removing the upholstered facing.
 for(const side of [-1,1]){
  const rib=(b:number,w:number,d:number):Point3[]=>([[side*.128-w,b],[side*.128-w*.66,b-.003],[side*.128+w*.66,b-.003],[side*.128+w,b]] as readonly Point2[]).map(([u,v],i)=>at([u,v],-.035-(i===1||i===2?d:0)));
  stamping(k,'verdigris',[rib(-.225,.028,.004),rib(-.155,.036,.034),rib(.034,.028,.032),rib(.102,.018,.004)],.8);
  for(const b of [-.196,.076]){
   const p=at([side*.21,b],-.039);k.pipe('metal',p,[p[0],p[1],p[2]-.017],.018,.016,6);
  }
 }
}
export function terminalSeats(k:Kit):void{
 for(let bank=0;bank<4;bank++){
  const z=[-8.72,-2.73,21.76,27.65][bank];
  k.pipe('metal',[28.15,.344,z-.042],[30.42,.344,z-.042],.067,.067,10);
  for(const x of [28.59,30.00]){
   k.pipe('verdigris',[x,.055,z+.042],[x,.36,z-.047],.098,.059,10);
   k.box('tread',x,.031,z,.34,.062,.38);
  }
  for(let j=0;j<3;j++){
   const x=28.5+j*.77;
   pressedBack(k,x,z,j+bank*3);
   const pan=(u:number,w:number):Point3[]=>([[-w,.470],[-w,.501],[-w*.86,.535],[0,.519],[w*.86,.535],[w,.501],[w,.470],[w*.71,.451],[-w*.71,.451]] as readonly Point2[]).map(([a,y]):Point3=>[x+a,y,z+u]);
   stamping(k,'upholstery',[pan(-.26,.235),pan(-.20,.284),pan(.11,.295),pan(.26,.278),pan(.295,.219)],.72);
   for(const s of [-1,1])k.pipe('verdigris',[x+s*.176,.344,z-.04],[x+s*.219,.638,z-.224],.027,.023,8);
  }
 }
}
