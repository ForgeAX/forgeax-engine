import {model,sel} from '@forgeax/engine/modeling';
import type {MeshAsset} from '@forgeax/engine/types';
import {patch} from './kit.ts';
import type {Kit,Vec3} from './kit.ts';

// Three operable ridge vents release humid air from the growth hall. Each has
// a fixed curb and two counterweighted sashes with their own glass and seals.
const roof=(angle:number,z:number):Vec3=>[-13+6*Math.cos(angle),2.9+6*Math.sin(angle),z];
function sashRib():MeshAsset{
 const m=model();
 const rings=([[0,.036,.068],[.18,.050,.093],[.50,.044,.085],[.84,.036,.064],[1,.018,.037]] as const).map(([t,w,d]):[number,number,number][]=>{
  const y=.36*Math.sin(Math.PI*t);
  return [[-w,y-d,t],[-w,y+d*.68,t],[-w*.58,y+d,t],[w*.60,y+d,t],[w,y+d*.66,t],[w,y-d,t]];
 });
 m.loft({profiles:rings,segments:1,match:'index',material:'rib'});
 m.orient(sel.all());m.markSharp(sel.edges.dihedral('>',39));m.uv.project({mode:'box',scale:1});
 return m.toMesh({normals:{mode:'autoSmooth',angle:39}}).unwrap().mesh;
}
export function glasshouseRoof(k:Kit):void{
 const rib=sashRib();
 // Fixed transoms close the roof between the three ventilating bays.
 for(const [za,zb] of [[-12,-10.57],[-5.59,-3.49],[1.49,3.59],[8.57,10]] as const){
  const infill=patch(16,1,(u,v)=>{
   const a=(5+4*u)*Math.PI/14;
   return [roof(a,za+(zb-za)*v),[Math.cos(a),Math.sin(a),0]];
  });
  k.add('glass',infill,[0,0,0]);
  for(const z of [za,zb]){
   let p=roof(5*Math.PI/14,z);
   for(let j=1;j<=8;j++){
    const q=roof((5+j*.5)*Math.PI/14,z);k.pipe('verdigris',p,q,.058);p=q;
   }
  }
 }
 for(const [zone,center] of [-8.08,-1.0,6.08].entries()){
  for(const side of [-1,1]){
   const angle=Math.PI/2+side*Math.PI*2/14,hinge=roof(angle,center);
   const hoopHeight=1.40+.23*zone;
   const sample=(t:number,u:number):Vec3=>{
    const cross=Math.sin(t*Math.PI),span=2.49+.22*cross;
    return [hinge[0]+1.72*side*t,hinge[1]+t*hoopHeight+.36*cross-.09*(2*u-1)**2*cross,center+(2*u-1)*span];
   };
   for(let bay=0;bay<5;bay++){
    const a=bay/5+.011,b=(bay+1)/5-.011;
    const pane=patch(4,12,(u,t)=>{const p=sample(t,a+(b-a)*u);
     return [p,[side*.72,.46,0]];
    });
    k.add('glass',pane,[0,0,0]);
   }
   for(const t of [0,1])k.pipe(t?'bronze':'verdigris',sample(t,0),sample(t,1),t?.057:.099);
   for(let i=0;i<=5;i++){
    const u=i/5,a=sample(0,u),b=sample(1,u);
    // A forged central rib has a profiled crown, bolted to both frame rails.
    const dx=b[0]-a[0],dz=b[2]-a[2],dy=b[1]-a[1],len=Math.hypot(dx,dy,dz);
    const forward=[dx/len,dy/len,dz/len];
    k.add('verdigris',rib,a,[1,1,len],[0,0,forward[0],0,1,forward[1],-side,0,forward[2]]);
    // Follow the glass curvature with continuous copper glazing beads.
    let p=a;
    for(let j=1;j<=10;j++){const q=sample(j/10,u);k.pipe('bronze',p,q,.023);p=q;}
   }
   for(const u of [.14,.86]){
    const p=sample(.71,u),anchor=roof(angle-side*.24,p[2]);
    const mid=anchor.map((v,i)=>v+(p[i]-v)*.57);
    k.pipe('verdigris',anchor,mid,.074);k.pipe('metal',mid,p,.034);
    k.pipe('bronze',[p[0],p[1],p[2]-.053],[p[0],p[1],p[2]+.053],.066);
   }
  }
 }
}
