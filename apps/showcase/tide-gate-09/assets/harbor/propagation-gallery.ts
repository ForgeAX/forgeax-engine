import {model,sel} from '@forgeax/engine/modeling';
import type {Kit} from './kit.ts';
import {patch} from './kit.ts';

type Vec3 = [number, number, number];

// A propagation house hugs the outer arc of the upper concourse. Its two
// offset pitches meet at the extract ridge; the existing barrel behind it
// retains its function as a separate, enclosed winter room.
function shell(k: Kit,mat: string,rings: readonly (readonly Vec3[])[],scale: number): void{
 const m=model(),op=m.loft({profiles:rings,segments:1,match:'index',material:'frame'});
 if(op.status==='failed')throw op.error;
 m.orient(sel.all());m.markSharp(sel.edges.dihedral('>',42));m.uv.project({mode:'box',scale});
 k.add(mat,m.toMesh({normals:{mode:'autoSmooth',angle:42}}).unwrap().mesh,[0,0,0],[1,1,1],undefined,scale);
}
function between(a: readonly [number, number, number],b: readonly [number, number, number],t: number): Vec3{return [a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t,a[2]+(b[2]-a[2])*t];}
function position(u: number,depth: number,y: number): Vec3{
 const a=(.072+.82*u)*Math.PI;
 return [-2.34+(14.7+depth)*Math.cos(a),y,-3.26+(8.30+depth)*Math.sin(a)];
}
function section(u: number): [number, number][]{
 const lift=1.30+2.85*Math.sin(Math.PI*u)**.82+1.01*u,base=16.81;
 return [[.92,base], [.91,base+1.23], [.37,base+2.17],[-.72,base+lift+1.08],[-1.24,base+lift+1.42],[-1.61,base+lift+.87],[-2.08,base+2.14],[-3.40,base+.88],[-3.42,base]];
}
function surfacePoint(u: number,j: number): Vec3{const [d,y]=section(u)[j];return position(u,d,y);}
function trellis(k: Kit,u: number,seed: number,far?: boolean): void{
 const base=position(u,.98,16.95);
 const vec=(t: number): Vec3=>[base[0]+.13*Math.sin(t*6.3+seed),base[1]-t*(1.40+.52*Math.sin(seed)),base[2]+.39*Math.sin(t*2.2)+.13*Math.cos(t*5.3+seed)];
 for(let j=0;j<4;j++)k.pipe('stem',vec(j/4),vec((j+1)/4),.046-.006*j,.041-.006*j,5,true);
 for(let n=0;n<(far?5:9);n++){
  const t=(n+.4)/(far?5:9),root=vec(t),a=seed+n*2.4;
  const f=(s: number,v: number): Vec3=>{const reach=v*.43+.036,side=(2*s-1)*.18*Math.sin(Math.PI*v);return [root[0]+Math.cos(a)*reach-Math.sin(a)*side,root[1]+.10*Math.sin(Math.PI*v)-.17*v+.07*(1-Math.abs(2*s-1)),root[2]+Math.sin(a)*reach+Math.cos(a)*side];};
  k.add(n%3===0?'reed':'leaf',patch(2,3,(s,v)=>[f(s,v),[.21*Math.cos(a),.92,.21*Math.sin(a)]]),[0,0,0]);
 }
 for(let cl=0;cl<(far?2:4);cl++){
  const root=vec(.16+cl*.17),phase=seed*2.05+cl*2.4;
  const length=.48+.36*(.5+.5*Math.sin(phase));
  const blooms=far?7:14;
  for(let j=0;j<blooms;j++){
   const t=j/blooms,az=phase+j*2.4,rad=.13*(1-.73*t);
   const cx=root[0]+Math.cos(az)*rad,cy=root[1]-t*length,cz=root[2]+Math.sin(az)*rad;
   const shape=patch(far?4:7,3,(u,v)=>{
    const a=u*2*Math.PI,rr=(.071-.032*t)*(.10+.9*Math.sin(Math.PI*(.13+.84*v)))*(.81+.19*Math.cos(a*3.));
    return [[cx+rr*Math.cos(a),cy-.12*v+.025*Math.cos(a*3.)*v,cz+rr*Math.sin(a)],[Math.cos(a),.23-v*.60,Math.sin(a)]];
   });
   k.add(j%4===0?'orchid':'petal',shape,[0,0,0]);
  }
 }
}
export function propagationGallery(k: Kit,far?: boolean): void{
 const spans=12,steps=far?24:48;
 function buildGlazedRoof(): void {
  for(let j=0;j<8;j++){
   const roof=patch(steps,1,(u,v)=>{
    const a=surfacePoint(u,j),b=surfacePoint(u,j+1),p=between(a,b,v),theta=(.072+.82*u)*Math.PI;
    const [d0,h0]=section(u)[j],[d1,h1]=section(u)[j+1];
    return [p,[(h1-h0)*Math.cos(theta),d0-d1,(h1-h0)*Math.sin(theta)]];
   });
   k.add(j===4?'seam-metal':'glass',roof,[0,0,0],[1,1,1],undefined,j===4?1.9:0);
  }
  for(const j of [0,2,3,4,5,7,8]){
   const profiles: Vec3[][]=[];
   for(let i=0;i<=steps;i++){
    const u=i/steps,[r,h]=section(u)[j],w=j===4?.095:.046;
    profiles.push(([[-w,-.04],[-w,.036],[-w*.6,.066],[w*.7,.055],[w,.018],[w,-.04]] as const).map(([dr,dy])=>position(u,r+dr,h+dy)));
   }
   shell(k,j===4?'bronze':'verdigris',profiles,1.52);
  }
  for(let j=0;j<=spans;j++){
   const u=j/spans,th=j===0||j===spans?.145:j%3===0?.115:.063;
   const az=(.072+.82*u)*Math.PI;
   const rings=section(u).map(([r,h])=>([[-1,-1],[-1,.62],[-.68,1],[.68,1],[1,.62],[1,-1]] as const).map(([s,d]): Vec3=>{
    const p=position(u,r+d*th,h+d*th*.40);return [p[0]-s*th*Math.sin(az),p[1],p[2]+s*th*Math.cos(az)];
   }));
   shell(k,j%3===0?'porcelain':'metal',rings,.92);
  }
 }
 buildGlazedRoof();
 // The illuminated growing tables sit behind the glazing, so their depth
 // changes with the viewing angle. Louvers between bays interrupt the glow.
 for(let j=0;j<spans;j++){
  const u=(j+.5)/spans;
  const path=(d: number,h: number,mat: string,r: number): void=>k.pipe(mat,position(u-.030,d,h),position(u+.030,d,h),r,r,far?6:10,true);
  path(-.37,17.58,'verdigris',.25);path(-.54,18.89,'metal',.091);
  path(-.51,18.82,j%4===0?'amber':'mint',.071);
  path(.94,16.90,'verdigris',.19);
  if(j%4!==1)for(let n=0;n<(far?2:4);n++)trellis(k,(j+(n+.5)/(far?2:4))/spans,j*1.73+n*.93,far);
  for(const off of [-.023,.023]){
   const seed=15*u+off;
   k.pipe('stem',position(u+off,-.38,17.75),position(u+off,-.34+.19*Math.sin(seed),18.57),.084,.029,5);
   const p=position(u+off,-.35,18.31);k.ell('leaf',...p,.32,.41,.27);
  }
 }
}
