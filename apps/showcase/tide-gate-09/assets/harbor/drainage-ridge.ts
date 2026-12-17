import {type Kit, patch, type Vec3} from './kit.ts';
type Point3 = [number, number, number];
const tau=Math.PI*2;
function ground(u: number, v: number): Point3 {
 const a=tau*u, edge=79+9*Math.sin(3*a-.81)+6*Math.cos(5*a+.33);
 const r=edge+v*89, slopes=8+4*Math.sin(2*a+1)+2*Math.cos(5*a);
 const mountain=(slopes+9*Math.max(0,Math.cos(a*3.0+.65))**4)*Math.sin(Math.PI*v)**.85;
 const cut=1-.73*Math.exp(-(((Math.sin(a-.80))/.20)**2));
 const h=-3.5+mountain*cut+v*2.5+Math.sin(5*a+v*4)*1.15+Math.cos(11*a-v*3)*.78;
 return [8+r*Math.cos(a),h,-3+r*Math.sin(a)];
}
export function drainageRidge(k: Kit): void {
 const mesh=patch(144,20,(u,v): readonly [Vec3, Vec3] => {
  const p=ground(u,v),a=ground(u+.0001,v),b=ground(u,Math.min(1,v+.0001));
  const A=a.map((n,i)=>n-p[i]!),B=b.map((n,i)=>n-p[i]!);
  const n: Point3=[A[1]!*B[2]!-A[2]!*B[1]!,A[2]!*B[0]!-A[0]!*B[2]!,A[0]!*B[1]!-A[1]!*B[0]!];
  return [p,Math.hypot(...n)>1e-9?n:[0,1,0]];
 });
 k.add('garden',mesh,[0,0,0]);
 // The collectors follow the contour across the slope, breaking at drainage cuts.
 for(let level=0;level<3;level++){
  const v=.17+level*.09;
  for(let bay=0;bay<80;bay++){
   if((bay+level*2)%11>6)continue;
   const u=bay/80,span=.0120;
   const bank=patch(5,2,(t,w): readonly [Vec3, Vec3] => {const p=ground(u+t*span,v);p[1]+=.92*w;const a=tau*(u+t*span);return [p,[-Math.cos(a),.12,-Math.sin(a)]];});
   k.add('verdigris',bank,[0,0,0]);
   if((bay+level)%3===0){
    const p=ground(u+span*.30,v),q=ground(u+span*.69,v);p[1]+=.68;q[1]+=.68;
    k.pipe((bay%2===0)?'amber':'mint',p,q,.083);
   }
  }
 }
}
