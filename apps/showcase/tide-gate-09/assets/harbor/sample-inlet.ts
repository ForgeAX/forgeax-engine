import {patch} from './kit.ts';
import type {Kit,Vec3} from './kit.ts';

type PatchSample=(u:number,v:number)=>readonly [Vec3,Vec3];

// A small clean-water jet narrows as it accelerates. Its film sits on the
// individual screen wires; the openings between them remain transparent.
export function sampleInlet(k:Kit,center:Vec3,heading:number):void{
 const cs=Math.cos(heading),sn=Math.sin(heading),x0=-.845,z0=-2.075;
 const pos=(x:number,y:number,z:number):Vec3=>[center[0]+cs*x+sn*z,center[1]+y,center[2]-sn*x+cs*z];
 const normal=(x:number,y:number,z:number):Vec3=>[cs*x+sn*z,y,-sn*x+cs*z];
 const surface=(x:number,z:number):number=>1.487+.082*(x+.83)-.147*(z+2.10);
 const y0=1.756,impact=surface(x0,z0)+.008;
 function add(cols:number,rows:number,band:number,sample:PatchSample):void{
  const mesh=patch(cols,rows,sample);
  const uv=mesh.attributes.uv as number[];
  for(let i=1;i<uv.length;i+=2)uv[i]+=band;
  k.add('sample-inlet',mesh,[0,0,0]);
 }
 add(24,16,0,(u,v)=>{
  const a=u*Math.PI*2,r=.039/Math.sqrt(1+1.38*v);
  const twist=a*3-v*6.1,radius=r*(1+.065*Math.sin(twist));
  return [pos(x0+radius*Math.cos(a)+.003*v*v,y0+(impact-y0)*v,z0+radius*Math.sin(a)),normal(Math.cos(a),.021,Math.sin(a))];
 });
 add(40,6,2,(u,v)=>{
  const a=u*Math.PI*2,crest=Math.sin(Math.PI*v),spread=.078+.017*Math.sin(5*a)+.012*Math.cos(7*a);
  const r=.016+v*spread,x=x0+r*Math.cos(a),z=z0+r*Math.sin(a);
  return [pos(x,surface(x,z)+.010+crest*crest*(.012+.026*(.5+.5*Math.sin(7*a))**3),z),normal(-.082+.20*crest*Math.cos(a),1,.147+.20*crest*Math.sin(a))];
 });
 for(let wire=-1;wire<=1;wire++){
  const x=-.83+wire*.082;
  add(4,12,4,(u,v)=>{
   const dx=(u-.5)*.033,dz=(v-.52)*(.34-Math.abs(wire)*.08),z=z0+dz;
   return [pos(x+dx,surface(x+dx,z)+.0098,z),normal(-.082,1,.147)];
  });
 }
 // Each fine rebound follows a ballistic arc. The material moves a small
 // bead along it instead of showing a static fan of rods.
 for(let j=0;j<7;j++){
  const a=.84+j*2.39996,d=.080+(j%3)*.027,h=.037+(j%4)*.012;
  add(6,12,6,(u,v)=>{
   const r=.016+d*v,angle=u*2*Math.PI,width=.0027+.0015*Math.sin(Math.PI*v);
   const x=x0+r*Math.cos(a)+width*Math.sin(a)*Math.cos(angle),z=z0+r*Math.sin(a)-width*Math.cos(a)*Math.cos(angle);
   return [pos(x,surface(x,z)+.010+4*h*v*(1-v)+width*Math.sin(angle),z),normal(Math.sin(a)*Math.cos(angle),Math.sin(angle),-Math.cos(a)*Math.cos(angle))];
  });
 }
}
