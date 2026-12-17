import {type Model, model, type NormalMode, sel} from '@forgeax/engine/modeling';

type Point2 = [number, number];
type Point3 = [number, number, number];

const smooth: NormalMode={mode:'autoSmooth',angle:43};
const samples=<T>(n: number, f: (t: number) => T): T[] => Array.from({length:n+1},(_,i)=>f(i/n));
const rail=(t: number): Point2 => {
 const a=t*Math.PI*.5;
 return [7.72*(1-Math.cos(a)),2.36+4.79*Math.sin(a)];
};
function section(x: number, y: number, z: number, w: number, d: number): Point3[] {
 const b=Math.min(w,d)*.26;
 return [[x-w+b,y-d,z],[x+w-b,y-d,z],[x+w,y-d+b,z],[x+w,y+d-b,z],
  [x+w-b,y+d,z],[x-w+b,y+d,z],[x-w,y+d-b,z],[x-w,y-d+b,z]];
}
function shape(rings: readonly (readonly Point3[])[], material: string): Model {
 const m=model(),op=m.loft({profiles:rings,segments:1,match:'index',material});
 if(op.status==='failed')throw op.error;return m;
}
function depth(t: number): number {return .18+.77*Math.sin(Math.PI*t)**.78;}
function railPoint(t: number, inner: boolean): Point2 {
 const [x,y]=rail(t),a=t*Math.PI*.5;
 const d=inner?depth(t):0;
 return [x+d*Math.cos(a),y-d*Math.sin(a)];
}
function chord(high: boolean, inner: boolean, lip: boolean): Model {
 return shape(samples(high?40:20,t=>{
  const [x,y]=railPoint(t,inner),a=t*Math.PI*.5,w=lip?.027:inner?.082:.111,d=lip?.205:inner?.179:.194;
  const corners=section(0,0,0,w,d);
  return corners.map(([n,z]): Point3 => [x+Math.cos(a)*(n+(lip?w+.075:0)),y-Math.sin(a)*(n+(lip?w+.075:0)),z]);
 }),lip?'bronze':inner?'ivory':'enamel');
}
function brace(high: boolean, left: Point2, right: Point2): Model {
 const [x0,y0]=left,[x1,y1]=right,len=Math.hypot(x1-x0,y1-y0),nx=(y1-y0)/len,ny=(x0-x1)/len;
 return shape(samples(high?10:4,t=>{
  const w=.042+.075*(Math.abs(2*t-1)**1.6),d=.108+.023*Math.abs(2*t-1);
  return section(0,0,0,w,d).map(([n,z]): Point3 => [x0+(x1-x0)*t+nx*n,y0+(y1-y0)*t+ny*n,z]);
 }),'ivory');
}
function pin(high: boolean, r: number, depth: number, material: string, sides?: number): Model {
 const m=model();m.cylinder({radiusTop:r,radiusBottom:r,height:depth,radialSegments:sides??(high?32:12),material});
 if(high)m.bevel(sel.edges.dihedral('>',40),{width:Math.min(.012,depth*.14),segments:2,material});
 m.rotate(sel.all(),'x',90);return m;
}
function assemble(high: boolean): Model {
 const root=model(),part=(tag: string, m: Model, translate: Point3 = [0,0,0])=>root.append(m,{translate,tag:'bake:'+tag});
 for(const inner of [false,true]){
  const m=chord(high,inner,false);
  part('flange-'+inner,chord(high,inner,true));
  part('chord-'+inner,m);
 }
 for(let i=0;i<8;i++){
  const a=.042+i*.114,b=a+.112;
  const A=railPoint(a,i%2===0),B=railPoint(b,i%2!==0);
  const m=brace(high,A,B);
  if(high){
   for(const [x,y] of [A,B])for(const side of [-1,1]){
    m.append(pin(false,.086,.023,'bronze',16),{translate:[x,y,side*.133]});
    m.append(pin(false,.050,.031,'steel',6),{translate:[x,y,side*.150]});
   }
  }
  part('web-'+i,m);
 }
 // Widen the spring bearing into a plinth. Stepped courses and the spherical
 // journal take the thrust from the arch down to the concrete foundation.
 const levels: readonly (readonly [number, number, number])[]=[[.02,.408,.49],[.17,.434,.51],[.255,.437,.51],[.315,.378,.44],
  [.395,.356,.40],[.483,.305,.34],[1.83,.226,.27],[2.03,.269,.316],[2.17,.30,.337],[2.31,.295,.337]];
 const base=shape(levels.map(([y,w,d])=>section(0,0,0,w,d).map(([x,z]): Point3 => [x,y,z])),'ivory');
 if(high){for(const dx of [-.255,.255])for(const dz of [-.306,.306]){
  const bolt=pin(true,.062,.055,'bronze',6);bolt.rotate(sel.all(),'x',90);base.append(bolt,{translate:[dx,.315,dz]});
 }}
 part('foot',base);
 const collar=pin(high,.305,.71,'enamel');
 for(const s of [-1,1]){
  collar.append(pin(high,.246,.056,'bronze'),{translate:[0,0,s*.365]});
  collar.append(pin(high,.167,.052,'steel'),{translate:[0,0,s*.414]});
  if(high)for(let i=0;i<8;i++){
   const a=i*Math.PI/4;collar.append(pin(false,.034,.030,'recess',6),{translate:[Math.cos(a)*.208,Math.sin(a)*.208,s*.402]});
  }
 }
 part('spring',collar,[.025,2.32,0]);
 return root;
}
export function dockRibModel(resolution: number): { readonly base: Model; readonly detail: Model } {
 const base=assemble(false),detail=assemble(true);
 base.orient(sel.all());detail.orient(sel.all());base.markSharp(sel.edges.dihedral('>',43));detail.markSharp(sel.edges.dihedral('>',43));
 detail.uv.project({mode:'box',scale:1});base.assign(sel.all(),'atlas');
 base.uv.auto({resolution,padding:6,respectSharp:true});return {base,detail};
}
export const dockFingerprint: string[]=[rail,section,shape,depth,railPoint,chord,brace,pin,assemble,dockRibModel].map(f=>f.toString());
