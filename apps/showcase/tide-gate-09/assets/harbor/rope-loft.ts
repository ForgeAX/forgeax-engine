import {model,sel} from '@forgeax/engine/modeling';
import {patch} from './kit.ts';
import type {Kit} from './kit.ts';

type Point2=[number,number];
type Point3=[number,number,number];

// The rope loft bridges the cabinet bank. Its quay end forks into two cheeks
// carrying the return sheave, with a glazed winding room behind the head.
export const sheaveSeat:readonly [number,number,number]=[-4.67,5.55,32.93];
function skin(k:Kit,material:string,rings:readonly (readonly Point3[])[],tile=1):void{
 const m=model(),op=m.loft({profiles:rings,segments:1,match:'index',material:'skin'});
 if(op.status==='failed')throw op.error;
 m.orient(sel.all());m.markSharp(sel.edges.dihedral('>',38));m.uv.project({mode:'box',scale:tile});
 k.add(material,m.toMesh({normals:{mode:'autoSmooth',angle:38}}).unwrap().mesh,[0,0,0],[1,1,1],undefined,tile);
}
function rib(k:Kit,mat:string,points:readonly Point3[],width:number):void{
 for(let i=1;i<points.length;i++)k.pipe(mat,points[i-1],points[i],width,width,8,true);
}
export function ropeLoft(k:Kit):void{
 const spans:readonly Point3[]=[[-20.13,4.84,.42],[-18.60,5.55,.64],[-14.0,5.74,.76],[-10.0,6.03,.81],[-8.12,6.57,.91],[-6.5,7.37,1.08],[-5.46,7.59,1.13],[-4.05,7.22,1.01],[-3.67,6.88,.78]];
 function sill(x:number,h:number,d:number):Point3[]{
  return [[x,h-.27,33.83+d],[x,h-.17,33.77+d],[x,h,33.76+d],[x,h+.07,33.51],[x,h-.015,33.54-d],[x,h-.13,33.47-d],[x,h-.30,33.50-d],[x,h-.21,33.56]];
 }
 skin(k,'seam-metal',spans.map(v=>sill(...v)),1.55);
 for(const idx of [0,5])rib(k,'bronze',spans.map(v=>sill(...v)[idx]),.047);
 const lower=(x:number,h:number):Point3[]=>[[x,.008,34.04],[x,.008,33.53],[x,.25,33.41],[x,1.03,33.43],[x,1.17,33.59],[x,h,33.66],[x,h+.09,33.94],[x,h,34.12]];
 const lowerSpans:readonly Point2[]=[[-20.13,3.55],[-16.62,3.63],[-11.24,3.59],[-9.19,3.49],[-7.54,3.00],[-6.83,2.52],[-5.70,2.52]];
 skin(k,'limestone',lowerSpans.map(v=>lower(...v)),2.4);
 const gallery=spans.slice(0,6);
 for(let i=1;i<gallery.length;i++){
  const left=gallery[i-1],right=gallery[i],len=right[0]-left[0],parts=Math.max(1,Math.round(len/1.37));
  const at=(u:number,v:number):Point3=>{const x=left[0]+len*u,h=left[1]+(right[1]-left[1])*u,d=left[2]+(right[2]-left[2])*u;
   return [x,h-1.28+v*.98,33.65-(d-.11)*v];};
  for(let j=0;j<parts;j++){
   const start=j/parts+.013/len,end=(j+1)/parts-.013/len;
   const pane=patch(1,1,(u,v)=>[at(start+(end-start)*u,v),[0,-.41,-.91]]);
   k.add('lantern-glaze',pane,[0,0,0]);
   rib(k,'metal',[at(start,0),at(start,1)],.040);rib(k,'bronze',[at(start,0),at(end,0)],.032);
  }
  const lip=at(.5,.47);
  if(i%2===0)k.box('warm-lens',lip[0],lip[1]-.088,lip[2]+.13,len*.58,.067,.09);
 }
 // Both cheek plates terminate at the axle. The open throat below exposes the
 // rope reeving between the lower fairlead and the wheel.
 const cheek=(x:number,w:number):Point3[]=>([
  [-.03,33.88],[.05,32.49],[.42,32.44],[2.29,32.90],[4.53,33.39],[5.21,33.35],[5.51,33.35],[5.87,33.12],[5.85,32.76],[5.66,32.52],[5.41,32.44],[4.86,32.54],[3.34,32.01],[2.12,31.66],[1.04,31.53],[.49,31.61],[.11,31.82],[-.03,31.86]
 ] as readonly Point2[]).map(([y,z]):Point3=>[x,y,32.82+(z-32.82)*w]);
 for(const x of [-5.46,-4.08]){
  skin(k,'marine-enamel',[cheek(x-.13,1),cheek(x-.095,1.035),cheek(x+.095,1.035),cheek(x+.13,1)],1.14);
  rib(k,'bronze',cheek(x+.14,1).slice(8,15),.042);
  for(const y of [.35,.78,1.27,1.85,2.46,3.02]){
   const z=31.78+.251*y;k.pipe('metal',[x+.130,y,z],[x+.159,y,z],.039,.035,6);
  }
 }
 const [x,y,z]=sheaveSeat;
 k.pipe('metal',[-5.68,y,z],[-3.88,y,z],.16,.16,20);
 // Two continuous ropes occupy different turned grooves. The return legs run
 // into the cabinet room behind the masonry; the delivery legs enter the deck.
 for(const offset of [-.076,.077]){
  const xp=x+offset,r=1.545;
  const rope:Point3[]=[[xp,.02,z-r-.29],[xp,2.01,z-r-.22],[xp,4.7,z-r-.08]];
  for(let i=0;i<=28;i++){const a=-Math.PI/2+i*Math.PI/28;rope.push([xp,y+r*Math.cos(a),z+r*Math.sin(a)]);}
  rope.push([xp,3.15,z+r+.19],[xp,.36,z+r+.44]);rib(k,'rubber',rope,.038);
 }
 // The guard follows the rim only over the exposed crown, leaving both rope
 // legs and the lower inspection quadrant visible from the quay.
 for(const xp of [x-.24,x+.24]){
  const rim:Point3[]=[];
  for(let i=0;i<=20;i++){const a=-1.16+i*2.36/20;rim.push([xp,y+1.76*Math.cos(a),z+1.76*Math.sin(a)]);}
  rib(k,'ochre',rim,.047);
 }
 for(let i=0;i<=6;i++){
  const a=-1.16+i*2.36/6,yy=y+1.76*Math.cos(a),zz=z+1.76*Math.sin(a);
  k.pipe('bronze',[x-.25,yy,zz],[x+.25,yy,zz],.024,.024,8);
 }
}
