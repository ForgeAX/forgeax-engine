import {model,sel} from '@forgeax/engine/modeling';
import type {MeshAsset} from '@forgeax/engine/types';
import {patch} from './kit.ts';
import type {Kit} from './kit.ts';

type Point2=[number,number];
type Point3=[number,number,number];

const tau=2*Math.PI;

// Axial pump shrouds are turned on the modelling lathe. Their real bell mouth
// and recessed stator keep a visible throat when viewed across the channel.
function turned(section:readonly Point2[]):MeshAsset{
 const m=model();
 m.revolve({points:section,segments:48,material:'casting'});
 m.rotate(sel.all(),'x',90);
 m.markSharp(sel.edges.dihedral('>',42));
 m.uv.project({mode:'box',scale:1});
 return m.toMesh({normals:{mode:'autoSmooth',angle:42}}).unwrap().mesh;
}
function statorBlade():MeshAsset{
 const m=model(),rings:Point3[][]=[];
 for(let i=0;i<=8;i++){
  const t=i/8,a=.06+.58*t,rad=.48+1.57*t,chord=.18+.28*Math.sin(Math.PI*t),s=Math.sin(a),c=Math.cos(a);
  const loop:readonly Point2[]=[[-1,-.035],[-.82,.048],[.12,.083],[.82,.046],[1,-.018],[.10,-.052]];
  rings.push(loop.map(([w,h]):Point3=>[rad*c-s*w*chord,rad*s+c*w*chord,-.37+.16*t+h+w*(.11-.18*t)]));
 }
 m.loft({profiles:rings,match:'index',segments:1,material:'blade'});
 m.orient(sel.all());m.uv.project({mode:'box',scale:1});
 return m.toMesh({normals:{mode:'autoSmooth',angle:46}}).unwrap().mesh;
}
function collectorRoof(k:Kit,cx:number,cz:number,l:number):void{
 const upper=(u:number,v:number):Point3=>{
  const t=u*2-1,y=9.14+1.93*Math.sin(Math.PI*u)+3.63*v*v+.85*t*v;
  return [cx+l*t,y,cz+3.52-7.81*v+.58*Math.sin(Math.PI*u)];
 };
 for(let j=0;j<11;j++){
  const t0=j/11,t1=(j+1)/11;
  const deck=patch(4,9,(u,v)=>{const p=upper(t0+(t1-t0)*u,v);return [p,[.025,.91,.39+.19*v]];});
  k.add(j%4===1?'lantern-glaze':'seam-metal',deck,[0,0,0],[1,1,1],undefined,j%4===1?0:2.8);
  let prev=upper(t0,0);for(let i=1;i<=9;i++){const p=upper(t0,i/9);k.pipe('metal',prev,p,.086);prev=p;}
 }
 for(const v of [0,1]){
  let prev=upper(0,v);for(let j=1;j<=28;j++){const p=upper(j/28,v);k.pipe(v?'verdigris':'bronze',prev,p,v?.20:.14);prev=p;}
 }
}
export function tidalExchange(k:Kit,x:number,z:number):void{
 const mouth=turned([[2.03,-1.31],[2.39,-1.38],[2.61,-1.20],[2.70,-.04],[2.72,.49],[2.66,.67],[2.52,.75],[2.37,.72],[2.19,.49],[2.09,.03],[2.03,-1.31]]);
 const bezel=turned([[2.54,.71],[2.67,.65],[2.70,.71],[2.62,.81],[2.51,.82],[2.54,.71]]);
 const distributor=turned([[0,-.65],[.45,-.65],[.58,-.44],[.49,-.14],[.22,.04],[0,.07]]);
 const blade=statorBlade();
 for(let n=0;n<3;n++){
  const cx=x+(n-1)*6.34,cy=5.29+(n===1?.44:0),cz=z+.40*Math.sin(n*.95);
  const p:Point3=[cx,cy,cz];
  k.add('seam-metal',mouth,p,[1,1,1],undefined,2.2);
  k.add('bronze',bezel,p);k.add('porcelain',distributor,p);
  for(let j=0;j<11;j++)k.add(j%4===0?'verdigris':'metal',blade,p,[1,1,1],[0,0,j*tau/11+n*.22]);
  k.pipe('rubber',[cx,cy,cz-1.52],[cx,cy,cz-1.29],2.23);
  for(let j=0;j<12;j++){
   const a=tau*j/12,xx=cx+2.59*Math.cos(a),yy=cy+2.59*Math.sin(a);
   k.pipe('metal',[xx,yy,cz+.68],[xx,yy,cz+.83],.085);
  }
  for(const side of [-1,1]){
   k.pipe('verdigris',[cx+side*2.32,1.72,cz-.30],[cx+side*1.72,cy-1.64,cz-.35],.31,.23);
   k.box('steel',cx+side*2.32,1.84,cz-.30,1.05,.27,1.65,undefined,1.6);
  }
  // Inspection gantry above each inlet includes its own hooded maintenance light.
  k.box('deck',cx,cy+2.81,cz+.08,5.65,.19,2.12,undefined,1.44);
  k.pipe('metal',[cx-2.68,cy+3.67,cz+1.04],[cx+2.68,cy+3.67,cz+1.04],.050);
  for(const step of [-2.59,0,2.59])k.pipe('metal',[cx+step,cy+2.88,cz+1.04],[cx+step,cy+3.67,cz+1.04],.032);
  k.box('bronze',cx,cy+2.59,cz+1.04,1.68,.17,.45);
  k.box('warm-lens',cx,cy+2.49,cz+1.08,1.40,.05,.28);
 }
 collectorRoof(k,x,z-1.27,11.53);
 for(const side of [-1,1]){
  k.pipe('porcelain',[x+side*11.2,1.72,z-3.57],[x+side*10.4,10.3,z-3.03],.46,.31);
  k.pipe('metal',[x+side*11.2,1.72,z-3.57],[x+side*9.34,9.12,z+1.54],.26,.18);
 }
 // The feed crosses the roof into two lifting stacks. Their open rings support
 // a maintenance cage, with a protected ladder and a real return manifold.
 for(const [dx,dz,h,r] of [[-6.13,-5.74,15.6,1.41],[5.91,-6.5,17.65,1.17]] as const){
  const cx=x+dx,cz=z+dz;
  k.pipe('verdigris',[cx,3.64,cz],[cx,h,cz],r,r*.73);
  for(const height of [8.94,12.21,h-.50]){
   k.pipe('bronze',[cx,height-.13,cz],[cx,height+.13,cz],r*1.13);
   k.ring('porcelain',cx,height+.70,cz,r*1.27,.047,tau,[Math.PI/2,0,0],32);
   for(let q=0;q<8;q++){const a=q*tau/8;const xx=cx+r*1.27*Math.cos(a),zz=cz+r*1.27*Math.sin(a);k.pipe('metal',[xx,height,zz],[xx,height+.70,zz],.032);}
  }
  for(const sx of [-.25,.25])k.pipe('metal',[cx+sx,6.5,cz+r*1.13],[cx+sx,h+.8,cz+r*1.13],.044);
  for(let j=0;j<Math.floor((h-6.2)/.40);j++){const y=6.50+j*.40;k.pipe('bronze',[cx-.25,y,cz+r*1.13],[cx+.25,y,cz+r*1.13],.025);}
  k.ell('signal',cx,h+.30,cz,.15,.19,.15);
 }
}
