import {model,sel} from '@forgeax/engine/modeling';
import {patch} from './kit.ts';
import type {Kit,RawKitShape,Vec3} from './kit.ts';

// The raft bridges the nutrient trough. Each opening is empty below its cup.
export function growingRaft(k:Kit,at:(x:number,y:number,z:number)=>Vec3,facing:(x:number,y:number,z:number)=>Vec3,cx:number,pots:readonly (readonly [number,number])[]):void{
 const z=.09,h=.288;
 const half=.443,depth=.268,cut=.041;
 const rim:readonly (readonly [number,number])[]=[[-half+cut,-depth],[half-cut,-depth],[half,-depth+cut],[half,depth-cut],[half-cut,depth],[-half+cut,depth],[-half,depth-cut],[-half,-depth+cut]];
 const holes=pots.map(([px,pz])=>Array.from({length:18},(_,i):[number,number]=>{
  const a=i*2*Math.PI/18;
  return [px-cx+.0595*Math.cos(a),z-pz+.0595*Math.sin(a)];
 }));
 const plate=model(),op=plate.extrudePolygon({points:rim,holes,depth:.014,uv:'metric',label:'perforated-raft'});
 if(op.status==='failed')throw op.error;
 plate.markSharp(sel.edges.dihedral('>',43));
 const right=facing(1,0,0),back=facing(0,0,-1),up:Vec3=[0,1,0];
 const basis=[right[0],back[0],up[0],right[1],back[1],up[1],right[2],back[2],up[2]];
 k.add('grip-rubber',plate.toMesh({normals:{mode:'autoSmooth',angle:43}}).unwrap().mesh,at(cx,h,z),[1,1,1],basis,.60);
}

export function growingPlug(k:Kit,at:(x:number,y:number,z:number)=>Vec3,facing:(x:number,y:number,z:number)=>Vec3,x:number,z:number,seed:number):void{
 const phase=seed*2.39996+.73;
 function circular(profile:readonly (readonly [number,number])[],n:number,mat:string):void{
  const form=patch(n,profile.length-1,(u,v)=>{
   const a=u*Math.PI*2,i=Math.round(v*(profile.length-1)),[radius,y]=profile[i];
   const prev=profile[Math.max(0,i-1)],next=profile[Math.min(profile.length-1,i+1)];
   const dr=next[0]-prev[0],dy=next[1]-prev[1];
   return [at(x+Math.cos(a)*radius,y,z+Math.sin(a)*radius),facing(dy*Math.cos(a),-dr,dy*Math.sin(a))];
  });
  k.add(mat,form,[0,0,0]);
 }
 // A rolled broad flange and a recessed inner wall capture the removable cup.
 circular([[.046,.257],[.057,.292],[.066,.303],[.068,.309],[.065,.314],[.056,.315],[.052,.309],[.049,.291]],20,'rubber');
 function medium(shape:RawKitShape,offset:number):void{
  const uv=shape.attributes.uv as number[];
  for(let i=0;i<uv.length;i+=2){uv[i]=.883+.103*uv[i];uv[i+1]=.07+offset+.65*uv[i+1];}
  k.add('nursery-leaf',shape,[0,0,0]);
 }
 // Compressed coir protrudes above the cup and dimples where the stem enters.
 const plug=patch(20,4,(u,v)=>{
  const a=Math.PI*2*u,rr=.050*(1-.98*v)*(1+.055*Math.sin(5*a+phase)+.035*Math.cos(7*a-phase));
  const y=.297+.037*Math.sin(v*Math.PI*.82)-.011*v*v+.0027*Math.sin(a*3+phase)*Math.sin(v*Math.PI);
  return [at(x+rr*Math.cos(a),y,z+rr*Math.sin(a)),facing(.39*(1-v)*Math.cos(a),.8,.39*(1-v)*Math.sin(a))];
 });
 medium(plug,.034*(seed%5));
 for(let j=0;j<5;j++){
  const a=phase+2.39996*j,rr=.027+.012*Math.sin(j*3.42+phase),cx=x+rr*Math.cos(a),cz=z+rr*Math.sin(a);
  const sx=.006+.003*(1+Math.sin(j+phase)),sz=sx*(.64+.21*Math.sin(j*2+phase));
  const grain=patch(6,2,(u,v)=>{
   const az=2*Math.PI*u,el=v*Math.PI*.5,co=Math.cos(el),nx=co*Math.cos(az),nz=co*Math.sin(az);
   return [at(cx+sx*nx,.316+sx*.74*Math.sin(el),cz+sz*nz),facing(nx,Math.sin(el),nz)];
  });
  medium(grain,.043*(j%5));
 }
 // A few exposed fibres bend across the surface and disappear into the plug.
 for(let j=0;j<3;j++){
  const a=phase+j*2.03,ex=Math.cos(a),ez=Math.sin(a);
  const fiber=patch(1,5,(u,v)=>{
   const r=.009+.033*v,w=(2*u-1)*.00095*(1-.74*v),bend=.004*Math.sin(v*Math.PI);
   return [at(x+r*ex-(w+bend)*ez,.322+.005*Math.sin(v*Math.PI)-.012*v*v,z+r*ez+(w+bend)*ex),[0,1,0]];
  });
  k.add(j===0?'stem':'reed',fiber,[0,0,0]);
 }
}
