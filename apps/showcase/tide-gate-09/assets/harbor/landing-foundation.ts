import {meshAttributeChannels} from '@forgeax/engine/geometry';
import {basinMeshHeight} from './basin-surface.ts';
import {model,sel} from '@forgeax/engine/modeling';
import type {Kit,Vec3} from './kit.ts';

// The inner landing and its approach bridge share a tidal caisson. The offset
// pier keeps the channel side clear for boats and picks up both deck stringers.
export function landingFoundation(k:Kit,knee:Vec3,deckShoes:readonly Vec3[],beaconFoot:Vec3):void{
 const [kx,ky,kz]=knee,[bx,,bz]=beaconFoot;
 const fx=bx-.33,fz=(kz+bz)/2;
 function form(material:string,profiles:readonly (readonly [number,number,number][])[],tile=0):void{
  const shape=model();
  const op=shape.loft({profiles,match:'index',segments:1,material:'casting'});
  if(op.status==='failed')throw op.error;
  shape.orient(sel.all());shape.markSharp(sel.edges.dihedral('>',34));
  shape.uv.project({mode:'box',scale:1});
  const mesh=shape.toMesh({normals:{mode:'autoSmooth',angle:34}}).unwrap().mesh;
  if(material==='landing-caisson'){
   const channels=meshAttributeChannels(mesh);
   const position=channels.position as Float32Array,normal=channels.normal as Float32Array,uv:number[]=[];
   for(let i=0;i<position.length;i+=3){
    const [x,y,z]=position.subarray(i,i+3);
    uv.push(x-fx,y-basinMeshHeight(x,z));
   }
   k.add(material,{attributes:{position,normal,uv},indices:mesh.indices!},[0,0,0]);
  }else k.add(material,mesh,[0,0,0],[1,1,1],undefined,tile);
 }
 function collar(x:number,y:number,z:number,w:number,d:number,cut:number):[number,number,number][]{
  return ([[-w+cut,-d],[w-cut,-d],[w,-d+cut],[w,d-cut],
   [w-cut,d],[-w+cut,d],[-w,d-cut],[-w,-d+cut]] as const).map(([a,b]):[number,number,number]=>[x+a,y,z+b]);
 }
 const toe=(y:number,w:number,d:number,c:number):[number,number,number][]=>collar(fx,y,fz,w,d,c);
 // Intermediate points track the surface below each side of the casting.
 const sampledToe=(y:number,w:number,d:number,c:number):[number,number,number][]=>{
  const corners=toe(y,w,d,c);
  return corners.flatMap((p,i)=>{
   const next=corners[(i+1)%corners.length],count=[12,2,10,2,12,2,10,2][i];
   return Array.from({length:count},(_,j):[number,number,number]=>p.map((v,axis)=>v+(next[axis]-v)*j/count) as [number,number,number]);
  });
 };
 form('landing-caisson',[sampledToe(-1.46,1.33,1.09,.37),sampledToe(-.49,1.33,1.09,.37),
  sampledToe(-.18,1.20,.96,.32),sampledToe(.31,1.164,.924,.304),
  sampledToe(.33,1.147,.907,.301),sampledToe(.35,1.161,.921,.303),
  sampledToe(.49,1.15,.91,.30),sampledToe(.64,1.08,.85,.27)]);
 // Rusting iron sockets carry four bent bronze recovery steps onto the deck.
 const frontFace=(y:number):number=>fz+(y<-.18?.96+(-.18-y)*.13/.31:y<=.49?.96-(y+.18)*.05/.67:.91-(y-.49)*.06/.15);
 for(const y of [-.29,-.025,.24,.505]){
  const wall=frontFace(y),outer=wall+.205,left=fx-.73,right=fx-.17;
  for(const x of [left,right]){
   k.pipe('tread',[x,y,wall-.020],[x,y,wall+.021],.087,.077,10);
   k.pipe('bronze',[x,y,wall+.017],[x,y,wall+.047],.059,.048,10);
  }
  const path:readonly (readonly [number,number])[]=[[left,wall+.032],[left,outer-.052],[left+.018,outer-.017],[left+.052,outer],
   [right-.052,outer],[right-.018,outer-.017],[right,outer-.052],[right,wall+.032]];
  const rings=path.map(([x,z],i)=>{
   const lo=path[Math.max(0,i-1)],hi=path[Math.min(path.length-1,i+1)];
   const dx=hi[0]-lo[0],dz=hi[1]-lo[1],length=Math.hypot(dx,dz);
   return Array.from({length:8},(_,j):[number,number,number]=>{
    const a=j*Math.PI/4,r=.028*Math.cos(a);
    return [x+r*dz/length,y+.032*Math.sin(a),z-r*dx/length];
   });
  });
  form('bronze',rings);
 }
 // Two serviceable fenders take the impact at the corners while the ladder
 // and the concrete waterline stay visible between them.
 for(const side of [-1,1]){
  const cx=fx+side*.97,cz=fz+.79;
  const shoe=(y:number,w:number,d:number,c:number):[number,number,number][]=>collar(cx,y,cz,w,d,c);
  form('metal',[shoe(-.27,.147,.142,.047),shoe(.29,.142,.125,.041)]);
  form('rubber',[shoe(-.22,.12,.16,.045),shoe(-.13,.15,.201,.054),
   shoe(.18,.15,.201,.054),shoe(.25,.117,.16,.044)]);
  for(const y of [-.095,.11])k.pipe('metal',[cx,y,cz+.177],[cx,y,cz+.213],.037,.031,8);
 }
 const rootX=fx-.29;
 const bed=(y:number,w:number,d:number,c:number):[number,number,number][]=>collar(rootX,y,fz,w,d,c);
 form('bronze',[bed(.62,.71,.69,.16),bed(.70,.69,.67,.15),bed(.74,.61,.59,.14)]);
 // Flanges and a recessed web remain visible at player height. The upper fork
 // leans back toward the original bridge centreline as it receives the deck.
 function section(x:number,y:number,z:number,w:number,d:number):[number,number,number][]{
  const flange=.26*d,web=.28*w,fillet=.13*w;
  return ([[-w,-d],[w,-d],[w,-d+flange],[web+fillet,-d+flange],[web,-d+flange+fillet],
   [web,d-flange-fillet],[web+fillet,d-flange],[w,d-flange],[w,d],[-w,d],
   [-w,d-flange],[-web-fillet,d-flange],[-web,d-flange-fillet],[-web,-d+flange+fillet],
   [-web-fillet,-d+flange],[-w,-d+flange]] as const).map(([a,b]):[number,number,number]=>[x+a,y,z+b]);
 }
 const shaft=[section(rootX,.71,fz,.55,.54),section(rootX-.03,1.06,fz,.55,.54),
  section(rootX-.20,2.48,fz,.355,.47),section(kx+.13,ky-.72,kz,.32,.39),
  section(kx,ky+.13,kz,.59,.47)];
 form('seam-metal',shaft,1.7);
 // The scoop brace terminates in a separate iron socket on the same plinth.
 const socket=(y:number,w:number,d:number):[number,number,number][]=>collar(bx,y,bz,w,d,.16);
 form('verdigris',[socket(.56,.63,.62),socket(.71,.64,.63),socket(.89,.52,.52),socket(1.04,.48,.49)]);
 form('bronze',[socket(.715,.646,.636),socket(.776,.610,.606)]);
 // A pair of forged cheeks at each stringer carries a cross pin under the rail.
 for(const [x,y,z] of deckShoes){
  const dx=x-kx,dz=z-kz,length=Math.hypot(dx,dz),nx=-dz/length,nz=dx/length;
  const point=(t:number,h:number,u:number):[number,number,number]=>[kx+dx*t+nx*u,ky+(y-ky)*t+h,kz+dz*t+nz*u];
  const rib=(t:number,depth:number,width:number):[number,number,number][]=>([[-width,-depth],[-width,depth*.62],[-width*.48,depth],
   [width*.48,depth],[width,depth*.62],[width,-depth]] as const).map(([u,h])=>point(t,h,u));
  form('verdigris',[rib(.015,.32,.31),rib(.24,.28,.18),rib(.76,.16,.13),rib(.975,.20,.20)]);
  form('metal',[collar(x,y-.22,z,.29,.26,.08),collar(x,y+.07,z,.32,.28,.08)]);
  k.pipe('bronze',point(.92,0,-.25),point(.92,0,.25),.103,.103,10);
 }
 // The access cover and fasteners face the inspection quay across the water.
 for(const offX of [-.50,.50])for(const offZ of [-.46,.46]){
  k.pipe('metal',[rootX+offX,.692,fz+offZ],[rootX+offX,.759,fz+offZ],.078,.072,6);
 }
 const cover=(y:number,half:number,d:number,z:number):[number,number,number][]=>collar(rootX-.14,y,z,half,d,.052);
 form('tread',[cover(1.33,.23,.084,fz+.49),cover(2.11,.20,.081,fz+.45)]);
 form('bronze',[cover(1.36,.205,.073,fz+.522),cover(1.97,.174,.068,fz+.491)]);
 for(const y of [1.48,1.63,1.78]){
  const z=fz+.596-(y-1.36)*.075;k.pipe('tread',[rootX-.265,y,z],[rootX-.04,y,z],.021,.021,6);
 }
}
