import {surgeCrown} from './surge-crown.ts';
import {model,sel} from '@forgeax/engine/modeling';
import {type Kit, patch, type Vec3} from './kit.ts';

type Point3 = [number, number, number];

const tau=2*Math.PI;
function loft(k: Kit, material: string, profiles: readonly (readonly Point3[])[]): void {
 const mesh=model();
 const result=mesh.loft({profiles,match:'index',segments:1,material:'shell'});
 if(result.status==='failed')throw result.error;
 mesh.orient(sel.all());
 mesh.markSharp(sel.edges.dihedral('>',40));
 mesh.uv.project({mode:'box',scale:2});
 k.add(material,mesh.toMesh({normals:{mode:'autoSmooth',angle:40}}).unwrap().mesh,[0,0,0]);
}

// A sloping reservoir feeds the quay. Occupied valve galleries sit under its
// overhanging rims. Both the radial buttresses and the exposed pipes reach grade.
function headworks(k: Kit, x: number, z: number, rx: number, rz: number, height: number, phase: number): void {
 const point=(a: number, y: number, r: number): Point3 => [x+rx*r*Math.cos(a)-.053*y,y,z+rz*r*Math.sin(a)+.11*y];
 const profile=(y: number, r: number): Point3[] => Array.from({length:24},(_,i)=>point(tau*i/24,y,r));
 loft(k,'verdigris',([[0,.71],[height*.29,.66],[height*.49,.90],[height*.62,.96],[height*.89,.72],[height,.48]] as const).map(([y,r])=>profile(y,r)));
 for(const [f,r] of [[.50,.94],[.68,.93],[.89,.74]] as const){
  const y=height*f;
  loft(k,'porcelain',[profile(y-1.7,r-.13),profile(y-.53,r+.07),profile(y+.08,r+.07),profile(y+.44,r-.02)]);
  for(let i=0;i<21;i++){
   const a=tau*i/21+phase,b=a+tau/21*.90;
   const glass=patch(3,1,(u,v): readonly [Vec3, Vec3] => {
    const q=a+(b-a)*u;return [point(q,y+.44+1.85*v,r-.045-.035*v),[Math.cos(q),.12,Math.sin(q)]];
   });
   k.add(i%7===0?'bronze':'lantern-glaze',glass,[0,0,0]);
   if((i+Math.floor(f*100))%4===0){
    k.pipe(i%3?'amber':'ice',point(a+.04,y+1.58,r-.048),point(b-.025,y+1.58,r-.048),.155,.155,6);
   }
  }
 }
 for(let i=0;i<8;i++){
  const a=i*tau/8+phase;
  const section=(y: number, r: number, spread: number): Point3[] => [point(a-spread,y,r),point(a+spread,y,r),point(a+spread*.7,y,r-.14),point(a-spread*.7,y,r-.14)];
  loft(k,'metal',[section(.2,1.05,.10),section(height*.13,.94,.075),section(height*.55,1.04,.044),section(height*.66,.94,.043)]);
  if(i%2===0)k.pipe('bronze',point(a+.14,.15,1.015),point(a+.14,height*.49,.96),.51,.36,8);
 }
 const crown=height+3;
 loft(k,'rubber',[profile(height-.3,.47),profile(crown,.36),profile(crown+.6,.29)]);
 for(const s of [-1,1]){
  const pedestal=point(s>0?.3:3,crown,.27),end: Point3=[pedestal[0]-2,crown+5.3,pedestal[2]+s*1.5];
  k.pipe('bronze',pedestal,end,.67,.30,8);k.pipe('ice',end,[end[0],end[1]+.55,end[2]],.22,.18,6);
 }
}

// Rain-catching roofs overlap like overlapping hull plates. Each larger trough
// shelters an inset gallery and spills into a gutter at its low end.
function collector(k: Kit, x: number, z: number, length: number, height: number, direction: number): void {
 const yz=(u: number, v: number): Point3 => [x+direction*(u*3.6-v*1.8),height+5.8*u-2.7*Math.sin(Math.PI*u)+v*1.4,z+length*(u-.5)];
 const ring=(u: number): Point3[] => {
  const [cx,h,cz]=yz(u,0),w=4.8+3.1*Math.sin(Math.PI*u);
  return [[cx-w,h-.44,cz],[cx-w,h+.34,cz],[cx-w*.65,h+.72,cz],[cx+w*.61,h+2.75,cz],[cx+w,h+3.83,cz],[cx+w-.24,h+2.43,cz],[cx-w*.68,h-.45,cz]];
 };
 loft(k,'porcelain',[0,.13,.37,.63,.84,1].map(ring));
 for(let i=0;i<6;i++){
  const u=(i+.35)/6,[cx,h,cz]=yz(u,0);
  const a: Point3=[cx-2.5,h-.1,cz],b: Point3=[cx-.28,1,cz+1.3];
  k.pipe('verdigris',b,a,1.08,.71,8);
  k.pipe('bronze',b,[cx+4.5,h+1.6,cz],.64,.42,8);
  k.box('optic',cx-2.8,h-1.60,cz,4.4,2.2,length*.152);
  k.box(i%3?'lantern-glaze':'amber',cx+.02,h-1.43,cz,.36,.64,length*.115);
 }
 const [cx,h,cz]=yz(0,0);
 k.pipe('metal',[cx-2,h-.25,cz],[cx-3,1,cz-1.8],.81,.73,10);
}

// The elevated overflow channel descends toward the lock in linked bays.
// The two side trusses expose the watercourse between its forked supports.
function aqueduct(k: Kit): void {
 const at=(t: number, side: number, y = 0): Point3 => [-66-13*Math.sin(t*2.5)+side*2.8,12.8+7*t+y,-64+130*t];
 for(let i=0;i<12;i++){
  const t=i/12,u=(i+1)/12;
  for(const s of [-1,1]){
   const a=at(t,s),b=at(u,s);
   k.pipe('verdigris',a,b,.76,.76,8);
   k.pipe('metal',at(t,s,2.8),at(u,s,2.8),.27,.27,6);
   k.pipe('bronze',a,at((t+u)/2,s,2.8),.22,.22,6);
   k.pipe('bronze',at((t+u)/2,s,2.8),b,.22,.22,6);
   if(i%2===0){
    const p=at(t,0);p[1]=-.7;
    k.pipe('porcelain',p,a,.92,.59,8);
    k.pipe('amber',at(t,s,.38),at(t+.014,s,.38),.22,.22,6);
   }
  }
  k.add('optic',patch(1,1,(a,b): readonly [Vec3, Vec3] => [at(t+(u-t)*a,2*b-1,.12),[0,1,0]]),[0,0,0]);
 }
}

export function escarpment(k: Kit): void {
 headworks(k,-99,11,13,17,46,.18);surgeCrown(k);
 headworks(k,-104,68,12,14,55,-.24);
 collector(k,-87,-31,28,22,-1);
 collector(k,-94,-57,28,29,1);
 collector(k,-85,48,31,21,1);
 aqueduct(k);
 collector(k,91,25,37,26,-1);
 collector(k,107,2,30,36,1);
 headworks(k,117,-37,13,11,39,-.32);
}
