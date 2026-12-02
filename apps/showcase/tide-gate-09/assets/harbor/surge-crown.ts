import {model,sel} from '@forgeax/engine/modeling';
import type {Kit} from './kit.ts';

type Point2=[number,number];
type Point3=[number,number,number];
type SpineRow=readonly [number,number,number,number];
export type SurgeFloodlight=readonly [
 readonly [number,number,number],
 readonly [number,number,number],
 readonly [number,number,number],
 number,
 number,
 number,
 number,
];

const tau=2*Math.PI;
function casting(k:Kit,material:string,profiles:readonly (readonly Point3[])[],tile=3.1):void{
 const form=model(),op=form.loft({profiles,match:'index',segments:1,material:'casting'});
 if(op.status==='failed')throw op.error;
 form.orient(sel.all());form.markSharp(sel.edges.dihedral('>',38));form.uv.project({mode:'box',scale:tile});
 k.add(material,form.toMesh({normals:{mode:'autoSmooth',angle:38}}).unwrap().mesh,[0,0,0],[1,1,1],undefined,tile);
}
const xyz=(x:number,y:number,z:number):Point3=>[-101+x,y,16+z];
function routePipe(k:Kit,material:string,points:readonly Point3[],r:number,sides=10):void{
 for(let j=1;j<points.length;j++)k.pipe(material,points[j-1],points[j],r,r,sides);
}
function spine(k:Kit,side:number):void{
 // The shell frames bolt into opposite sides of the pressure vessel and
 // splay above it, leaving the head of the surge riser open to the sky.
 const rows:readonly SpineRow[]=[[.5,12.8,10.9,2.2],[8,11.3,10.5,1.7],[31,8.7,8.6,1.45],[43,8.3,7.0,1.55],
  [51,7.3,5.0,1.61],[59,5.6,7.8,1.27],[70,3.2,14.2,1.10],[77.4,1.3,17.6,.91],[79,.6,17.8,.65]];
 const ring=([y,x,z,r]:SpineRow):Point3[]=>([[1,-.53],[.69,-1],[-.72,-1],[-1,-.43],[-1,.71],[-.52,1],[.70,1],[1,.55]] as readonly Point2[])
  .map(([a,b])=>xyz(x+a*r*1.65,y,side*z+b*r));
 casting(k,'limestone',rows.map(ring),4.2);
 routePipe(k,'bronze',rows.slice(2).map(([y,x,z,r])=>xyz(x+r*1.42,y,side*z)),.31);
 for(const j of [4,6]){
  const [y,x,z,r]=rows[j];
  k.box('warm-lens',-101+x+r*1.62,y+.12,16+side*z,.21,.52,1.17);
 }
}
function surgeVessel(k:Kit):void{
 const vessel=(y:number,r:number):Point3[]=>Array.from({length:32},(_,i)=>{
  const a=tau*i/32;return xyz(-1+r*Math.cos(a),y,1.9+r*.83*Math.sin(a));
 });
 casting(k,'pressure-enamel',([[40,3.5],[47,4],[49,5.6],[51,6.8],[54,7.2],[61,6.8],[63,5.92],[66,4.3],[68,2.18]] as readonly Point2[]).map(([y,r])=>vessel(y,r)),2.6);
 // Outer segmented insulation plates stand proud of the cylinder. The
 // vertical seam reveals the metal skin. Two hoop stays hold the jacket.
 for(let i=0;i<14;i++){
  const strip=(y:number,r:number,half:number):Point3[]=>{
   const a=i*tau/14;
   return ([[a-half,r-.24],[a-half,r],[a,r+.14],[a+half,r],[a+half,r-.24],[a,r-.32]] as readonly Point2[])
    .map(([q,b])=>xyz(-1+b*Math.cos(q),y,1.9+b*.83*Math.sin(q)));
  };
  casting(k,i%4===0?'seam-metal':'porcelain',([[51.1,6.91,.14],[53.0,7.35,.19],[59.4,7.05,.19],[62.1,6.29,.145]] as readonly Point3[]).map(v=>strip(...v)));
 }
 for(const [y,r] of [[53.4,7.5],[60.6,7.1]] as const)casting(k,'bronze',[vessel(y-.26,r-.21),vessel(y-.15,r),vessel(y+.16,r),vessel(y+.26,r-.21)]);
 const throat=xyz(-1,68.1,1.9);
 k.pipe('metal',throat,xyz(-1,72,1.9),1.72,1.45,16);
 for(const s of [-1,1]){
  const run=[xyz(-1,70.2,1.9+s),xyz(-1,70.2,1.9+s*3.2),xyz(-1,68.8,1.9+s*4.8)];
  routePipe(k,'bronze',run,.67,12);
 }
}
function liftingGantry(k:Kit):void{
 // A box girder with an open web suspends the travelling valve hoist.
 const end=-21,tip=22,n=10;
 for(const x of [-1.1,2.35]){
  k.pipe('seam-metal',xyz(x,76.6,end),xyz(x,77.15,tip),.43,.36,8);
  k.pipe('porcelain',xyz(x,79,end),xyz(x,80.1,tip),.42,.36,8);
  for(let i=0;i<n;i++){
   const t=i/n,u=(i+1)/n,z=end+(tip-end)*t,zz=end+(tip-end)*u,high=xyz(x,79+.95*(t+u)/2,(z+zz)/2);
   k.pipe('bronze',xyz(x,76.6+t*.55,z),high,.21,.21,6);
   k.pipe('bronze',high,xyz(x,76.6+u*.55,zz),.21,.21,6);
  }
 }
 for(let i=0;i<=5;i++){
  const t=i/5,z=end+(tip-end)*t;k.pipe('metal',xyz(-1.1,79+t*.95,z),xyz(2.35,79+t*.95,z),.23,.23,6);
 }
 for(const z of [end,tip])k.pipe('signal',xyz(.4,79.9,z),xyz(.4,80.6,z),.39,.24,8);
 k.box('ochre',-100.4,76.36,29.7,4.1,1.5,4.0);
 for(const s of [-1,1])k.pipe('hawser',xyz(.2,76.0,13.7+s*.97),xyz(.2,68.3,13.7+s*.97),.16,.16,8);
 k.pipe('metal',xyz(.2,68.3,12.7),xyz(.2,68.3,14.7),.36,.36,8);
}
export function surgeCrown(k:Kit):void{
 for(const s of [-1,1])spine(k,s);
 surgeVessel(k);liftingGantry(k);
}
export const surgeFloodlights:readonly SurgeFloodlight[]=[
 [xyz(12,48,7),[-.84,.52,-.12],[.48,.88,1],1050,34,20,49],
 [xyz(8,45,-8),[-.53,.64,.55],[1,.64,.29],860,30,19,49],
 [xyz(7,65,16),[-.32,.89,-.32],[1,.69,.37],440,23,18,44],
];
