import {type Kit, patch, type Vec3} from './kit.ts';

const tau=2*Math.PI;
// A sealed cargo shuttle uses detachable belly containers and four ducted lift
// fans. Only the moored passenger ferry carries the walkable cabin and its seats.
export function airFreighter(k: Kit): void {
 const hull=(u: number, v: number): readonly [Vec3, Vec3] => {
  const a=tau*u,t=v,r=Math.pow(Math.max(.0001,Math.sin(Math.PI*t)),.63)*(.72+.34*t);
  const xx=-6.0+12.2*t,ry=r*(1.03-.12*Math.cos(a)),h=.25+.04*xx;
  return [[xx,h+ry*Math.sin(a),1.21*r*Math.cos(a)],[-.36*Math.cos(Math.PI*t),Math.sin(a),Math.cos(a)]];
 };
 k.add('porcelain',patch(28,22,hull),[0,0,0]);
 for(const side of [-1,1]){
  k.add('verdigris',patch(11,15,(u,v)=>hull(side>0?.043+u*.12:.34+u*.12,.68+v*.25)),[0,.018,side*.018]);
  for(let j=0;j<7;j++){const xx=-2.8+j*.67;k.box('amber',xx,.32,side*1.15,.31,.08,.06);}
  for(const xx of [-2.8,2.36]){
   const zz=side*1.75;
   k.pipe('verdigris',[xx,-.09,side*.81],[xx,-.36,zz],.24,.143);
   k.ring('porcelain',xx,-.38,zz,.66,.144,tau,[Math.PI/2,0,0],32);
   k.pipe('navy',[xx,-.41,zz],[xx,-.36,zz],.54);
   k.ell('mint',xx,-.51,zz,.28,.067,.28);
  }
  const fin=patch(10,7,(u,v): readonly [Vec3, Vec3] => {
   const height=v*(1.63+.12*Math.sin(Math.PI*u)),xx=-4.73+1.88*u-.88*v;
   return [[xx,.61+height,side*(.34+.42*v)],[0,.23,side]];
  });
  k.add('verdigris',fin,[0,0,0]);k.ell('signal',-4.59,2.19,side*.74,.08,.095,.064);
 }
 for(const xx of [-2.8,-1.1,.6,2.3]){
  k.ell('bronze',xx,-.68,0,.89,.57,.83);
  k.pipe('tread',[xx-.49,-.74,-.71],[xx-.49,-.74,.71],.072);
 }
}
