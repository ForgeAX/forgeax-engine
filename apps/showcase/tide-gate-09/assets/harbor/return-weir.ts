import {model,sel} from '@forgeax/engine/modeling';
import type {Kit,RawKitShape} from './kit.ts';
import {patch} from './kit.ts';

type Vec3 = [number, number, number];
interface WeirMouth {
 readonly center: number;
 readonly half: number;
 readonly reach: number;
 readonly strands: number;
}

const tau=Math.PI*2;
const level=11.45;
// Both the formed edge of the pan and the free water start at these crests.
const mouths: readonly WeirMouth[]=[{center:-.54,half:.36,reach:.89,strands:4},{center:.58,half:.21,reach:.72,strands:3}];
const front=-.59;
function rimHeight(x: number): number{
 let height=level+.105;
 for(const {center,half} of mouths){
  const t=Math.min(1,Math.max(0,(Math.abs(x-center)-half)/.088));
  height=Math.min(height,level-.040+.145*t*t*(3-2*t));
 }
 return height;
}
function formed(k: Kit,name: string,profiles: readonly (readonly Vec3[])[]): void{
 const m=model(),made=m.loft({profiles,match:'index',caps:true,material:name,sharpAngle:38});
 if(made.status==='failed')throw made.error;
 m.orient(sel.all());m.uv.project({mode:'box',scale:1.1});
 k.add(name,m.toMesh({normals:{mode:'autoSmooth',angle:38}}).unwrap().mesh,[0,0,0]);
}
function receiverPan(k: Kit,x: number,z: number): void{
 const end=1.72;
 const cuts=[-end,end,...mouths.flatMap(({center,half})=>[-1,1].flatMap(sign=>
  [0,.035,.074,.090].map(d=>center+sign*(half+d))))].sort((a,b)=>a-b);
 const sections=cuts.map(u=>{
  const h=rimHeight(u);
  return ([[.60,11.59],[.52,11.59],[.50,11.55],[.48,11.26],[.405,11.21],
   [-.385,11.21],[-.465,11.255],[front+.077,h-.063],[front+.05,h-.012],
   [front+.018,h],[front-.042,h],[front-.075,h-.024],[front-.071,h-.053],
   [front+.007,h-.044],[-.49,11.195],[-.409,11.145],[.43,11.145],[.553,11.234],[.57,11.53],[.60,11.53]] as const)
   .map(([v,y]): Vec3=>[x+u,y,z+v]);
 });
 formed(k,'seam-metal',sections);
 for(const sign of [-1,1]){
  // Rolled end plates close the bath. Two service dogs hook over each flange.
  const profile=(offset: number): Vec3[]=>([[-.62,11.53],[-.56,11.596],[.52,11.596],[.603,11.538],
   [.554,11.218],[.414,11.148],[-.406,11.148],[-.523,11.217]] as const).map(([v,y]): Vec3=>[x+sign*(end+offset),y,z+v]);
  formed(k,'marine-enamel',[profile(-.034),profile(.026)]);
  for(const v of [-.31,.31]){
   const xx=x+sign*(end+.041);
   k.pipe('metal',[xx,11.30,z+v],[xx+sign*.032,11.30,z+v],.048,.045,6);
   k.pipe('rail-brass',[xx,11.566,z+v-.085],[xx,11.566,z+v+.085],.025,.025,10);
  }
 }
 // Reinforcing channels under the pan terminate at the two mounting saddles.
 for(const u of [-1.16,1.15]){
  const y=11.12;
  const rib=(v: number): Vec3[]=>([[-.10,0],[.10,0],[.10,-.038],[.044,-.038],[.044,-.127],
   [-.044,-.127],[-.044,-.038],[-.10,-.038]] as const).map(([a,b]): Vec3=>[x+u+a,y+b,z+v]);
  formed(k,'verdigris',[rib(-.44),rib(.46)]);
 }
}
function setFlowBand(surface: RawKitShape,offset: number): RawKitShape{
 for(let i=1;i<surface.attributes.uv.length;i+=2)(surface.attributes.uv as number[])[i]+=offset;
 return surface;
}
function upperSurface(k: Kit,x: number,z: number,impact: readonly [number, number, number]): void{
 const bath=patch(32,15,(u,v)=>{
  const xx=x+(u-.5)*3.37,zz=z+front+.029+v*1.053;
  const dx=xx-impact[0],dz=zz-impact[2],r=Math.hypot(dx,dz);
  const bowl=-.031*Math.exp(-r*r/.014)+.024*Math.exp(-((r-.148)**2)/.004);
  return [[xx,level+bowl,zz],[0,1,0]];
 });
 for(let i=0;i<bath.attributes.uv.length/2;i++){
  (bath.attributes.uv as number[])[2*i]=bath.attributes.position[3*i]-impact[0];
  (bath.attributes.uv as number[])[2*i+1]=bath.attributes.position[3*i+2]-impact[2]-2;
 }
 k.add('return-flow',bath,[0,0,0]);
}
function feedJet(k: Kit,x: number,z: number): Vec3{
 const cx=x-.47,cz=z+.12,landing: Vec3=[cx+.009,level,cz-.038],bottom=12.035;
 // Turned outlet with a visible bore, a retaining bead and a darker liner.
 const nozzle=model();
 const op=nozzle.revolve({points:[[.139,0],[.189,0],[.202,.018],[.202,.047],
  [.183,.065],[.178,.115],[.193,.136],[.192,.158],[.147,.158],[.139,0]],
  segments:32,material:'rail-brass'});
 if(op.status==='failed')throw op.error;
 nozzle.orient(sel.all());nozzle.uv.project({mode:'cylinder',scale:1});
 k.add('rail-brass',nozzle.toMesh({normals:{mode:'autoSmooth',angle:36}}).unwrap().mesh,[cx,bottom,cz]);
 k.pipe('verdigris',[cx,12.36,cz],[cx,12.16,cz],.186,.173,24);
 const jet=patch(20,17,(u,v)=>{
  const a=tau*u,c=Math.cos(a),s=Math.sin(a),r=.129/Math.sqrt(1+2.5*v)*(1+.035*Math.sin(5*a-4*v)+.025*Math.sin(3*a+8*v));
  return [[cx+.009*v*v+r*c,bottom+.018-(bottom-level+.095)*v,cz-.038*v*v+r*s],[c,-.035,s]];
 });
 k.add('return-flow',setFlowBand(jet,2),[0,0,0]);
 return landing;
}
function spill(k: Kit,x: number,z: number,mouth: WeirMouth,bottom: number): void{
 const {center,half,reach,strands}=mouth;
 const crest=z+front+.053,landingZ=crest-reach,drop=level-bottom+.048;
 // At the crest the flattened lobes overlap. As the water accelerates they
 // contract into independently rounded cords with air visible between them.
 for(let j=0;j<strands;j++){
  const cell=2*half/strands,lane=(j+.5)/strands-.5,phase=j*2.399+center*7;
  const surface=patch(14,23,(u,v)=>{
   const a=tau*u,c=Math.cos(a),s=Math.sin(a);
   const launch=reach*v,fall=drop*v*v;
   const length=Math.hypot(reach,2*drop*v),ny=reach/length,nz=-2*drop*v/length;
   const corrugation=1+.076*Math.sin(3*a+phase-9*v)*v;
   const spread=cell*(.56-.32*v+.04*Math.sin(6*v+phase)*v);
   const thickness=(.018+.029*Math.sin(Math.PI*v)+.012*v)*corrugation;
   const wander=.043*Math.sin(Math.PI*v)*Math.sin(6*v+phase);
   return [[x+center+2*half*lane*(1-.24*v)+wander+c*spread,
    level+.007-fall+s*thickness*ny,crest-launch+s*thickness*nz],[c,s*ny,s*nz]];
  });
  k.add('return-flow',surface,[0,0,0]);
 }
 const foam=patch(30,8,(u,v)=>{
  const a=tau*u,r=Math.max(.008,v),c=Math.cos(a),s=Math.sin(a);
  const edge=1+.11*Math.sin(3*a+center)+.07*Math.sin(7*a-center);
  return [[x+center+(half+.13)*c*r*edge,bottom+.008+.045*Math.exp(-((r-.42)**2)/.028),
   landingZ+.27*s*r*edge-.09*r*r],[.08*c,1,.12*s]];
 });
 k.add('return-flow',setFlowBand(foam,4),[0,0,0]);
}
export function returnWeir(k: Kit,x: number,z: number,lowerY: number): void{
 receiverPan(k,x,z);
 const impact=feedJet(k,x,z);
 upperSurface(k,x,z,impact);
 for(const mouth of mouths)spill(k,x,z,mouth,lowerY);
}
