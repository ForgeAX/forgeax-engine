import {model,sel} from '@forgeax/engine/modeling';
import type {Model} from '@forgeax/engine/modeling';
import type {MeshAsset} from '@forgeax/engine/types';
import {patch} from './kit.ts';
import type {Kit,Mat3,Vec3} from './kit.ts';

// The header is a flanged, straight-through casting. The rising stem leans
// towards the operator so the wheel clears the neighboring drain valves.
export function headerIsolation(k:Kit,x:number,y:number,z:number):void{
 const seat:Vec3=[x,y,z];
 const axis:Vec3=[-.29,.59,-Math.sqrt(1-.29**2-.59**2)];
 const rightLength=Math.hypot(axis[0],axis[2]);
 const right:Vec3=[-axis[2]/rightLength,0,axis[0]/rightLength];
 const up:Vec3=[axis[1]*right[2],axis[2]*right[0]-axis[0]*right[2],-axis[1]*right[0]];
 const toStem:Mat3=[right[0],axis[0],-up[0],right[1],axis[1],-up[1],right[2],axis[2],-up[2]];
 const at=(u:number,v:number,d:number):[number,number,number]=>seat.map((p,i)=>p+right[i]*u+up[i]*v+axis[i]*d) as [number,number,number];
 function publish(piece:Model,material:string):void{
  piece.orient(sel.all());piece.uv.project({mode:'box',scale:1});
  k.add(material,piece.toMesh({normals:{mode:'autoSmooth',angle:42}}).unwrap().mesh,[0,0,0]);
 }
 function casting(profiles:readonly (readonly [number,number,number][])[],material:string):void{
  const piece=model(),made=piece.loft({profiles,match:'index',caps:true,sharpAngle:42,material});
  if(made.status==='failed')throw made.error;
  publish(piece,material);
 }
 const circle=(fn:(u:number,v:number)=>[number,number,number],r:number,n:number):[number,number,number][]=>Array.from({length:n},(_,i)=>fn(r*Math.cos(2*Math.PI*i/n),r*Math.sin(2*Math.PI*i/n)));
 // A radiused body feeds the two joint faces. Their companion flanges
 // taper to the pipe and present a machined seat behind every fastener.
 const bore:readonly (readonly [number,number])[]=[[-.539,.315],[-.531,.414],[-.518,.431],[-.472,.436],[-.447,.429],
  [-.404,.394],[-.376,.349],[-.334,.333],[-.244,.333],[-.199,.350],
  [-.119,.395],[-.058,.408],[.079,.407],[.144,.388],[.217,.346],
  [.268,.331],[.339,.333],[.378,.348],[.407,.392],[.447,.429],
  [.472,.436],[.518,.431],[.531,.414],[.539,.315]];
 const alongPipe=(dx:number,r:number,n=36):[number,number,number][]=>circle((u,v)=>[x+dx,y+u,z+v],r,n);
 casting(bore.map(([dx,r])=>alongPipe(dx,r)),'marine-enamel');
 const turned=(profile:readonly (readonly [number,number])[],n:number,mat:string):MeshAsset=>{
  const part=model(),made=part.revolve({points:profile,segments:n,material:mat});
  if(made.status==='failed')throw made.error;
  part.orient(sel.all());part.uv.project({mode:'cylinder',axis:'y',scale:1});
  return part.toMesh({normals:{mode:'autoSmooth',angle:38}}).unwrap().mesh;
 };
 // The same turned parts sit on both faces of the joint. Each profile runs
 // from the bore at the seating face over the outside to the visible crown.
 const washer=turned([[.034,0],[.068,.0005],[.072,.005],[.072,.013],[.067,.017],[.034,.0175]],16,'metal');
 const nut=turned([[.030,.014],[.047,.015],[.054,.024],[.054,.063],[.047,.072],[.030,.073]],6,'rail-brass');
 const stud=turned([[.030,.016],[.030,.077],[.027,.081],[.030,.083],[.030,.088],[.026,.094],[.001,.095]],14,'metal');
 for(const side of [-1,1]){
  const end=(d:number):Vec3=>[x+side*d,y,z],rotation:Mat3=[0,side,0,-side,0,0,0,0,1];
  k.pipe('rubber',end(.526),end(.553),.411,.411,36,true);
  const neck:readonly (readonly [number,number])[]=[[.550,.308],[.554,.411],[.565,.427],[.607,.427],[.62,.413],
   [.623,.367],[.632,.347],[.657,.323],[.699,.308],[.738,.299]];
  casting(neck.map(([d,r])=>alongPipe(side*d,r)),'marine-enamel');
  for(let i=0;i<6;i++){
   const a=(i+.5)*Math.PI/3,seat:Vec3=[x+side*.622,y+.370*Math.cos(a),z+.370*Math.sin(a)];
   k.add('metal',washer,seat,[1,1,1],rotation);
   k.add('rail-brass',nut,seat,[1,1,1],rotation);
   k.add('metal',stud,seat,[1,1,1],rotation);
  }
 }
 // The low-point drain lets the fitter depressurize the casting.
 k.pipe('verdigris',[x,y-.30,z-.13],[x,y-.44,z-.245],.118,.095,12);
 k.pipe('rail-brass',[x,y-.418,z-.224],[x,y-.488,z-.285],.114,.112,6);
 // The split bonnet transfers load from the two ears into the valve chest.
 const neck:readonly (readonly [number,number])[]=[[.185,.246],[.270,.267],[.317,.271],[.350,.285],[.375,.309],
  [.390,.322],[.410,.324],[.423,.317]];
 casting(neck.map(([d,r])=>circle((u,v)=>at(u,v,d),r,32)),'marine-enamel');
 k.pipe('rubber',at(0,0,.421),at(0,0,.438),.314,.314,32,true);
 const bonnet:readonly (readonly [number,number])[]=[[.435,.317],[.449,.324],[.468,.322],[.484,.304],[.498,.259],[.521,.229],[.551,.207],[.575,.174]];
 casting(bonnet.map(([d,r])=>circle((u,v)=>at(u,v,d),r,32)),'marine-enamel');
 for(const a of [.70,2.44,3.84,5.58]){
  const base=at(.264*Math.cos(a),.264*Math.sin(a),.490);
  k.add('metal',washer,base,[.63,.63,.63],toStem);
  k.add('rail-brass',nut,base,[.63,.63,.63],toStem);
  k.add('metal',stud,base,[.63,.63,.63],toStem);
 }
 // The arched yoke leaves the packing gland and rising screw accessible.
 // Each cast arm has a crowned outer rib and flares into the bonnet at its foot.
 const arch:readonly (readonly [number,number,number,number])[]=[[.441,.162,.116,.128],[.475,.185,.111,.124],[.525,.222,.098,.110],
  [.608,.258,.076,.093],[.701,.267,.062,.078],[.769,.254,.057,.073],
  [.835,.224,.056,.073],[.884,.184,.061,.078],[.926,.139,.071,.084],[.957,.074,.072,.077]];
 const rib:readonly (readonly [number,number])[]=[[-1,-.27],[-.9,-.66],[-.6,-.93],[0,-1],[.62,-.85],[.84,-.55],[1,-.20],
  [1.08,0],[1,.25],[.84,.60],[.55,.9],[0,1],[-.60,.92],[-.9,.60],[-1,.24]];
 for(const side of [-1,1]){
  casting(arch.map(([d,offset,w,h])=>rib.map(([u,v])=>at(side*(offset+u*w),v*h,d))),'marine-enamel');
 }
 const gland=turned([[.051,.545],[.115,.548],[.135,.558],[.134,.578],
  [.114,.586],[.099,.613],[.084,.621],[.052,.621]],24,'rail-brass');
 k.add('rail-brass',gland,seat,[1,1,1],toStem);
 k.pipe('metal',at(0,0,.601),at(0,0,1.095),.049,.049,16);
 // The thread flanks catch light in the window between the two yoke arms.
 const screw=patch(84,3,(u,v)=>{
  const a=u*12*Math.PI,r=.049+.010*Math.min(1,3*v,3*(1-v));
  const d=.618+.265*u+.018*(v-.5),c=Math.cos(a),s=Math.sin(a);
  return [[r*c,d,r*s],[c,v<.33?-.65:v>.67?.65:0,s]];
 });
 k.add('rail-brass',screw,seat,[1,1,1],toStem);
 const bush=turned([[.051,.883],[.102,.883],[.127,.895],[.127,.941],[.118,.955],[.104,.968],[.050,.969]],24,'rail-brass');
 k.add('rail-brass',bush,seat,[1,1,1],toStem);
 const ringRadius=.435;
 // The dished hub and four cast ribs share the same enamel. The ribs flare
 // into the hub; the crowned cross section thins out towards the finger rim.
 const lobed=(radius:number,depth:number,lobe:number):[number,number,number][]=>Array.from({length:40},(_,j)=>{
  const a=2*Math.PI*j/40,r=radius+lobe*(.5+.5*Math.cos(4*(a-.22)))**2;
  return at(r*Math.cos(a),r*Math.sin(a),depth);
 });
 casting(([[.093,.976,.008],[.116,.99,.01],[.128,1.042,.029],
  [.119,1.086,.034],[.097,1.119,.008],[.080,1.124,0]] as readonly (readonly [number,number,number])[]).map(p=>lobed(...p)),'marine-enamel');
 for(let i=0;i<4;i++){
  const angle=i*Math.PI/2+.22;
  const stations:readonly (readonly [number,number,number,number,number])[]=[[.069,0,.084,.049,1.049],[.103,.018,.089,.052,1.053],
   [.146,.067,.067,.043,1.061],[.207,.15,.044,.035,1.068],
   [.294,.248,.031,.028,1.089],[.358,.29,.031,.026,1.112],
   [.395,.317,.037,.026,1.128],[.427,.33,.053,.029,1.141]];
  const profiles=stations.map(([r,twist,w,h,depth])=>{
   const a=angle+twist,c=Math.cos(a),s=Math.sin(a);
   return ([[-1,-.20],[-.83,-.68],[-.36,-.90],[0,-1],[.36,-.90],[.83,-.68],
    [1,-.20],[.94,.35],[.66,.80],[0,1],[-.66,.80],[-.94,.35]] as const)
    .map(([t,v])=>at(r*c-t*w*s,r*s+t*w*c,depth+v*h));
  });
  casting(profiles,'marine-enamel');
 }
 // UV0 follows circumference and section angle. The painted contact surface
 // carries one continuous material chart across the palm and finger sides.
 const grip=patch(64,16,(u,v)=>{
  const a=2*Math.PI*u,phi=2*Math.PI*v,cp=Math.cos(phi),sp=Math.sin(phi);
  const c=Math.cos(a),s=Math.sin(a),r=ringRadius+.051*cp;
  return [[r*c,1.141+.041*sp,r*s],[c*cp/.051,sp/.041,s*cp/.051]];
 });
 k.add('valve-grip',grip,seat,[1,1,1],toStem);
 // Machined thrust washer and chamfered locknut retain the wheel.
 casting(([[1.121,.073],[1.126,.082],[1.137,.082],[1.141,.073]] as const)
  .map(([d,r])=>circle((u,v)=>at(u,v,d),r,20)),'rail-brass');
 casting(([[1.139,.061],[1.149,.070],[1.174,.070],[1.186,.057]] as const)
  .map(([d,r])=>circle((u,v)=>at(u,v,d),r,6)),'metal');
 k.pipe('verdigris',at(0,0,1.183),at(0,0,1.193),.029,.026,10);
}
