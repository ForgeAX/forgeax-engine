import {patch} from './kit.ts';
import type {Kit,Vec3} from './kit.ts';
import {growingPlug} from './nursery-plug.ts';

// Every leaf grows from a node on the bent stalk. The highest node continues
// into the folded terminal leaf; no open cut stem rises through the crown.
export function nurseryPlant(k:Kit,at:(x:number,y:number,z:number)=>Vec3,facing:(x:number,y:number,z:number)=>Vec3,x:number,z:number,scale:number,seed:number):void{
 const phase=seed*2.39996+.81,stage=Math.floor(seed/7),pairs=stage+2;
 const sway=.095*scale,stalkHeight=(.32+.050*stage+.025*Math.sin(seed))*scale;
 function node(t:number):[number,number,number]{
  const bend=sway*(.30*t+.70*t*t);
  return [x+Math.cos(phase)*bend+.025*scale*Math.sin(Math.PI*t),
   .308+stalkHeight*t,z+Math.sin(phase)*bend];
 }
 growingPlug(k,at,facing,x,z,seed);
 for(let j=0;j<4;j++){
  const t=j/4,t1=(j+1)/4;
  k.pipe('stem',at(...node(t)),at(...node(t1)),scale*(.0115-.0085*t),scale*(.0115-.0085*t1),10);
 }
 function blade(rank:number,side:number,terminal=false):void{
  const variation=Math.sin(phase*1.62+rank*2.37+side*1.9);
  const h=terminal?1:.13+.70*rank/pairs+.035*side;
  const anchor=node(h),a=phase+rank*2.19+(side<0?Math.PI:0)+.30*variation;
  const ex=Math.cos(a),ez=Math.sin(a),age=rank/pairs;
  const rise=terminal?1.31:.72+.41*age+.21*variation;
  const fall=terminal?.72:1.08-.39*age+.21*Math.cos(phase-rank);
  const span=scale*(terminal?.15:(.31+.04*Math.cos(phase+rank))*(1-.26*age));
  const twist=.50*Math.sin(phase+side+1.41*rank),bend=.21*variation;
  function surface(u:number,v:number):[number,number,number]{
   const w=2*u-1,petiole=Math.min(1,Math.max(0,(v-.075)/.24));
   const body=Math.max(.010,Math.sin(Math.PI*v)**(.65+.10*age));
   const width=span*(terminal?.19:.30+.055*variation)*body*(.057+.943*petiole);
   const asym=1+.15*w*Math.sin(2.9*v+.71*rank);
   const widthAt=w*width*asym*(1+.033*Math.sin(21*v+phase)*w*w);
   const roll=twist*(.16+v*v)+.09*Math.sin(8*v+rank);
   const chord=span*(v-.14*v*v+(terminal?-.22:0)*v*v);
   const lateral=widthAt*Math.cos(roll)+span*bend*v*v;
   const midrib=span*.064*body*petiole*Math.exp(-w*w*6);
   const cup=span*(terminal?.31:.11)*w*w*body*(.8-v);
   const height=span*(rise*v-fall*v*v+.063*Math.sin(Math.PI*2*v)*variation)+midrib+cup+widthAt*Math.sin(roll);
   return [anchor[0]+ex*chord-ez*lateral,anchor[1]+height,anchor[2]+ez*chord+ex*lateral];
  }
  const cols=stage>0?6:4,rows=terminal?9:9+stage*2;
  const leaf=patch(cols,rows,(u,v)=>{
   const p=surface(u,v),u1=surface(Math.min(1,u+.002),v),u0=surface(Math.max(0,u-.002),v);
   const v1=surface(u,Math.min(1,v+.002)),v0=surface(u,Math.max(0,v-.002));
   const du=u1.map((n,i)=>n-u0[i]),dv=v1.map((n,i)=>n-v0[i]);
   const n:[number,number,number]=[du[1]*dv[2]-du[2]*dv[1],du[2]*dv[0]-du[0]*dv[2],du[0]*dv[1]-du[1]*dv[0]];
   return [at(...p),facing(...n)];
  });
  const uv=leaf.attributes.uv as number[];
  for(let i=0;i<uv.length;i+=2){uv[i]=.007+.862*uv[i];uv[i+1]=.008+.978*uv[i+1];}
  k.add('nursery-leaf',leaf,[0,0,0]);
 }
 for(let rank=0;rank<pairs;rank++)for(const side of [-1,1])blade(rank,side);
 blade(pairs,1,true);
}
