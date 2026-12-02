import {model,sel} from '@forgeax/engine/modeling';
import type {MeshAsset} from '@forgeax/engine/types';
import type {Kit,Vec3} from './kit.ts';

function housing(size:[number,number,number],recess:boolean):MeshAsset{
 const m=model();m.box({size,tag:'casting'});m.bevel(sel.edges.all(),{width:Math.min(...size)*.12,segments:2,label:'rolled-edge'});
 if(recess){m.inset(sel.facing('+z',1).largest().one(),{thickness:Math.min(...size)*.08,region:'merged',label:'hatch'});
 m.extrude(sel.createdBy('hatch','inner'),{distance:-Math.min(...size)*.09,region:'merged',label:'rebate'});}
 m.markSharp(sel.edges.dihedral('>',38));m.uv.project({mode:'box',scale:1});return m.toMesh({normals:{mode:'weighted'}}).unwrap().mesh;
}
export function mechanism(k:Kit):void{
 k.add('ochre',housing([1.15,.58,.74],true),[0,.76,0]);
 k.add('shell',housing([.72,.32,.35],true),[.2,1.4,.08]);
 for(const side of [-1,1]){
  k.pipe('metal',[side*.45,.69,-.29],[side*.45,.69,.36],.085);
  for(const end of [-1,1]){
   const x=side*.59,z=end*.48;k.pipe('metal',[x-.091,.43,z],[x+.091,.43,z],.114);k.pipe('ochre',[x-.1,.43,z],[x-.093,.43,z],.078);
   k.pipe('metal',[side*.42,.69,end*.35],[side*.57,.39,end*.52],.031);

  }
 }
 k.box('rubber',.1,.8,.386,.72,.38,.026);
 for(let j=0;j<4;j++){
  const x=-.17+j*.146;k.pipe('bronze',[x,.82,.399],[x,.82,.457],.044);k.ring('metal',x,.82,.457,.042,.009,Math.PI*2,undefined,16);
  k.pipe('rubber',[x,.82,.469],[x+.018,.74,.495],.018);k.pipe('rubber',[x+.018,.74,.495],[x+.08,.68,.46],.018);
 }
 const panel=housing([.52,.31,.03],false);k.add('ochre',panel,[.62,.81,.45],[1,1,1],[0,-.87,0]);
 for(const x of [-.31,.41])for(const y of [.63,.98])k.pipe('metal',[x,y,.38],[x,y,.402],.017);
 for(const x of [-.27,.28])k.pipe('bronze',[x,1.03,-.22],[x,1.16,-.22],.028);k.pipe('bronze',[-.27,1.16,-.22],[.28,1.16,-.22],.029);
}

export function opticalHead(k:Kit):void{
 for(const xx of [.07,.33]){
  k.pipe('navy',[xx,1.4,.285],[xx,1.4,.354],.106,.102);
  k.ring('metal',xx,1.4,.356,.095,.009,Math.PI*2,undefined,32);
  k.ell('optic',xx,1.4,.363,.085,.085,.03);
  k.ring('mint',xx,1.4,.386,.047,.005,Math.PI*2,undefined,24);
  k.ell('rubber',xx,1.4,.394,.035,.035,.012);
  k.ell('ice',xx-.024,1.426,.392,.012,.009,.007);
 }
 for(let j=0;j<8;j++)k.box('navy',-.117+j*.09,1.529,.09,.044,.011,.23);
 for(const sx of [-1,1])for(const sz of [-1,1]){
  const x=sx*.60,z=sz*.47;

  k.pipe('rubber',[x-.126,.417,z],[x+.126,.417,z],.122);
  k.pipe('metal',[x+sx*.127,.417,z],[x+sx*.14,.417,z],.096);
  k.pipe('ochre',[x+sx*.14,.417,z],[x+sx*.15,.417,z],.044);

 }
 for(const x of [-.43,-.35,-.27])for(let j=0;j<5;j++)k.box('rubber',x,.9+j*.025,.375,.038,.011,.018);
 for(let j=0;j<18;j++){const a=j*Math.PI/9;k.pipe('metal',[-.32+.273*Math.cos(a),.91+.273*Math.sin(a),-.29],[-.32+.273*Math.cos(a),.91+.273*Math.sin(a),-.32],.016);}
}

function linkPlate(k:Kit,material:string,start:Vec3,end:Vec3,width:number,depth:number):void{
 const length=Math.hypot(end[1]-start[1],end[2]-start[2]);
 const shape=housing([depth,length,width],true);
 const pos=start.map((n,i)=>(n+end[i])*.5);
 const a=Math.atan2(end[2]-start[2],end[1]-start[1]);
 k.add(material,shape,pos,[1,1,1],[a,0,0]);
}
function axle(k:Kit,x:number,y:number,z:number,r:number,side:number):void{
 k.pipe('rubber',[x-side*.07,y,z],[x+side*.056,y,z],r);
 k.pipe('metal',[x+side*.057,y,z],[x+side*.082,y,z],r*.87);
 k.pipe('navy',[x+side*.082,y,z],[x+side*.09,y,z],r*.56);
 for(let j=0;j<6;j++){const a=j*Math.PI/3;
  k.pipe('bronze',[x+side*.09,y+Math.cos(a)*r*.70,z+Math.sin(a)*r*.70],[x+side*.102,y+Math.cos(a)*r*.70,z+Math.sin(a)*r*.70],r*.095);
 }
}
export function undercarriage(k:Kit):void{
 for(const side of [-1,1])for(const fore of [-1,1]){
  const x=side*.60,z=fore*.47;
  const hip:Vec3=[side*.53,.71,fore*.29],knee:Vec3=[x,.435,z],heel:Vec3=[side*.61,.17,fore*.57];
  linkPlate(k,'shell',hip,knee,.163,.14);
  linkPlate(k,'ochre',knee,heel,.13,.132);
  axle(k,side*.646,.435,z,.115,side);
  axle(k,side*.65,.17,fore*.57,.074,side);
  k.pipe('rubber',[side*.64,.65,fore*.31],[side*.75,.37,fore*.43],.036);
  k.pipe('metal',[side*.75,.37,fore*.43],[side*.69,.19,fore*.53],.023);
  k.add('navy',housing([.221,.086,.266],true),[side*.61,.105,fore*.57]);
  for(const offset of [-.072,.072]){
   const xx=side*.61+offset;
   k.add('tread',housing([.118,.069,.224],false),[xx,.045,fore*.665],[1,1,1],[fore*.09,0,0]);
   for(let j=0;j<4;j++)k.box('rubber',xx,.075,fore*(.59+j*.04),.11,.015,.013);
  }
 }
 // The service door carries its inner gasket, latch bar and a replaceable tool pouch.
 const transform=(u:number,v:number,w:number):Vec3=>[.62+.645*u-.764*w,.81+v,.45+.764*u+.645*w];
 for(const side of [-1,1]){
  k.pipe('rubber',transform(-.211,side*.115,.023),transform(.21,side*.115,.023),.010);
  k.pipe('rubber',transform(side*.212,-.11,.023),transform(side*.212,.11,.023),.010);
 }
 k.add('navy',housing([.177,.1,.044],false),transform(.072,-.028,.031),[1,1,1],[0,-.87,0]);
 for(let i=0;i<4;i++)k.pipe('metal',transform(-.17+i*.047,.083,.029),transform(-.17+i*.047,-.047,.031),.0081);
 // Spool axes and the winding are exposed on the port side of the chassis.
 for(let i=0;i<14;i++)k.ring('tread',-.58-i*.022,.85,-.09,.236+.008*Math.sin(i*1.81),.023,Math.PI*2,[0,Math.PI/2,0],36);
 for(const xx of [-.558,-.896]){
  k.ring('ochre',xx,.85,-.09,.282,.031,Math.PI*2,[0,Math.PI/2,0],36);
  for(let j=0;j<5;j++){const a=j*Math.PI*2/5;k.pipe('metal',[xx,.85,-.09],[xx,.85+.263*Math.sin(a),-.09+.263*Math.cos(a)],.022);}
 }
 axle(k,-.917,.85,-.09,.108,-1);
 for(const xx of [-.397,.398]){
  k.add('shell',housing([.19,.34,.08],false),[xx,.79,.399]);
  for(const yy of [.68,.902])k.pipe('navy',[xx,yy,.437],[xx,yy,.451],.022);
 }
 for(let j=0;j<7;j++){
  const xx=-.275+j*.087;
  k.pipe('metal',[xx,1.063,-.27],[xx,1.063,-.128],.012);
 }
}
