import {strainerAssembly} from './collector-strainer.ts';
import {model,sel} from '@forgeax/engine/modeling';
import type {BakeSlot,Model} from '@forgeax/engine/modeling';
import type {TextureAsset} from '@forgeax/engine/types';

type Vec3 = [number, number, number];
type AddPart = (tag: string, m: Model) => void;
interface DrainageTrace { wet: number; scale: number; }

// The collection ribs fan out from the southwest hopper. Their shaped lips
// separate the upper drainage surface from the enamelled underside.
const count=8;
const lerp=(a: number,b: number,t: number): number=>a+(b-a)*t;
function blade(i: number,u: number,v: number): Vec3{
 const angle=(-81+(i+u)*140/count)*Math.PI/180;
 const span=4.45+1.08*Math.cos(angle*2-.48)+.69*Math.sin(angle);
 const side=Math.sin(angle),depth=Math.cos(angle);
 const radius=lerp(.58,span,v);
 const x=-1.10+1.04*radius*side+.82*v*v;
 const z=-2.60+.91*radius*depth;
 const y=2.82+.85*v+.79*v*v+.27*side*v+.31*Math.sin(Math.PI*v);
 return [x,y,z];
}
function loft(loops: readonly (readonly Vec3[])[],material: string,closed=false): Model{
 const part=model(),r=part.loft({profiles:loops,match:'index',segments:1,material,closed});
 if(r.status==='failed')throw r.error;
 return part;
}
function sheet(i: number,high: boolean,v0=0,v1=1,u0=.018,u1=.982,finish?: string): Model{
 const steps=Math.max(2,Math.ceil((high?24:9)*(v1-v0)));
 const across=Math.max(3,Math.ceil((high?24:8)*(u1-u0)/.964)),loops: Vec3[][]=[];
 for(let n=0;n<=steps;n++){
  const v=lerp(v0,v1,n/steps),top: Vec3[]=[],bottom: Vec3[]=[];
  for(let j=0;j<=across;j++){
   const u=lerp(u0,u1,j/across),p=blade(i,u,v),valley=Math.sin(Math.PI*u)**2;
   const bead=high?.017*Math.cos(4*Math.PI*u)**6*Math.sin(Math.PI*v)*v:0;
   const relief=.125*(.18+v)*valley+bead;
   top.push([p[0],p[1]-relief,p[2]]);
   bottom.unshift([p[0],p[1]-relief-.118,p[2]]);
  }
  loops.push([...top,...bottom]);
 }
 return loft(loops,finish??(i===1||i===7?'copper':'enamel'));
}
// The rolled outlet edges protect the enamel and leave each overflow slot open.
function overflowLip(i: number,u0: number,u1: number,metal: string,high: boolean): Model{
 const stations=Math.max(5,Math.ceil((u1-u0)*(high?40:24))),loops: Vec3[][]=[];
 // A folded hem has a radiused nose and a short return on the dry side.
 const profile: readonly (readonly [number, number])[]=[[-.093,.014],[-.055,.023],[-.026,.030],[-.008,.030],[.009,.026],[.023,.018],[.033,.004],[.038,-.013],[.038,-.036],[.031,-.071],[.026,-.108],[.023,-.127],[.015,-.142],[.002,-.151],[-.017,-.155],[-.041,-.153],[-.093,-.143],[-.099,-.129],[-.089,-.119],[-.028,-.122],[-.016,-.115],[-.014,-.025],[-.025,-.011],[-.089,-.005]];
 for(let j=0;j<=stations;j++){
  const u=lerp(u0,u1,j/stations),p=blade(i,u,1),q=blade(i,u,.95);
  const length=Math.hypot(p[0]-q[0],p[2]-q[2]);
  const dx=(p[0]-q[0])/length,dz=(p[2]-q[2])/length;
  const valley=.125*1.18*Math.sin(Math.PI*u)**2;
  loops.push(profile
   .map(([r,y]): Vec3=>[p[0]+dx*r,p[1]-valley+y,p[2]+dz*r]));
 }
 return loft(loops,metal);
}
// Three removable inspection hatches give access to the screened overflow channels.
function accessHatch(add: AddPart,i: number): void{
 const onPan=(u: number,v: number,drop: number): Vec3=>{
  const p=blade(i,u,v);
  p[1]-=.125*(.18+v)*Math.sin(Math.PI*u)**2+.118+drop;
  return p;
 };
 const octagon: readonly (readonly [number, number])[]=[[-.70,-1],[.70,-1],[1,-.72],[1,.72],[.70,1],[-.70,1],[-1,.72],[-1,-.72]];
 const ring=(w: number,h: number,d: number): Vec3[]=>octagon.map(([u,v])=>onPan(.53+u*w,.70+v*h,d));
 const shell=(w: number,h: number,d: number,material: string,tag: string): void=>add(tag+'-'+i,loft([
  ring(w,h,d),ring(w,h,d+.023),ring(w-.022,h-.009,d+.037),ring(w-.033,h-.014,d+.038)
 ],material));
 shell(.385,.142,.003,'oxide','inspection-gasket');
 shell(.335,.123,.043,'stoneware','access-panel');
 for(const side of [-1,1]){
  const u=.53+side*.27,v=.70;
  const lug=(w: number,h: number,d: number): Vec3[]=>octagon.map(([a,b])=>onPan(u+w*a,v+h*b,d));
  add('cam-cleat-'+i+'-'+side,loft([lug(.044,.033,.083),lug(.053,.028,.114),lug(.035,.023,.136)],'copper'));
 }
 const slot=(w: number,h: number,d: number): Vec3[]=>octagon.map(([a,b])=>onPan(.53+w*a,.70+h*b,d));
 add('sight-recess-'+i,loft([slot(.110,.067,.080),slot(.114,.066,.093),slot(.094,.060,.10)],'oxide'));
 for(const level of [-1,0,1]){
  const vee=(w: number,h: number,d: number): Vec3[]=>octagon.map(([a,b])=>onPan(.53+w*a,.70+level*.029+h*b,d));
  add('sight-index-'+i+'-'+level,loft([vee(.072,.006,.100),vee(.057,.005,.106)],level===0?'mark':'porcelain'));
 }
}
// Each deep rib carries the wet pan back to the hopper. Open web panels
// expose the standing seam between the two bearing chords from the street.
function ribSection(i: number,v: number,offset: number,depth: number,width: number): Vec3[]{
 const p=blade(i,0,v),q=blade(i,.08,v),length=Math.hypot(q[0]-p[0],q[2]-p[2]);
 const nx=(q[0]-p[0])/length,nz=(q[2]-p[2])/length;
 const profile: readonly (readonly [number, number])[]=[[-.78,0],[.78,0],[1,.18],[1,.72],[.70,1],[-.70,1],[-1,.72],[-1,.18]];
 return profile.map(([s,h]): Vec3=>[p[0]+width*s*nx,p[1]-offset-h*depth,p[2]+width*s*nz]);
}
function fanTruss(add: AddPart,i: number,high: boolean): void{
 const stations=high?12:6;
 const gap=(v: number): number=>.14+.21*(1-v);
 const bottom: Vec3[][]=[];
 for(let j=0;j<=stations;j++){
  const v=.035+.93*j/stations;bottom.push(ribSection(i,v,.116+gap(v),.081,.061));
 }
 add('bottom-chord-'+i,loft(bottom,'oxide'));
 for(let bay=0;bay<3;bay++){
  const start=.055+bay*.299,end=start+.235;
  add('strut-'+i+'-'+bay,loft([
   ribSection(i,start,.13+gap(start),.068,.047),
   ribSection(i,start+.035,.108+gap(start)*.82,.073,.047),
   ribSection(i,end-.024,.155,.069,.039),ribSection(i,end,.117,.065,.043)
  ],'brass'));
 }
}
function hopperBand(hopper: readonly [number, number, number],height: number): Model{
 const shape: readonly (readonly [number, number])[]=[[.738,.008],[.770,.026],[.774,.095],[.754,.119],[.728,.126],[.716,.105],[.732,.027]];
 return loft(Array.from({length:32},(_,i)=>{
  const a=i*Math.PI/16;
  return shape.map(([radius,y]): Vec3=>[hopper[0]+radius*Math.cos(a),height+y,hopper[2]+radius*.92*Math.sin(a)]);
 }),'oxide',true);
}
function catcher(high: boolean): Model{
 const root=model(),add: AddPart=(tag,m)=>root.append(m,{tag:'bake:'+tag});
 for(let i=0;i<count;i++){
  if(i===1||i===4||i===6){
   // Overflow slots bleed wind pressure at the tips. Each enamelled strip
   // drains into the solid inner pan and keeps a rolled edge of its own.
   add('pan-'+i,sheet(i,high,0,.58));
   for(let j=0;j<3;j++){
    const u0=.018+j*.327,u1=.303+j*.327;
    add('louver-'+i+'-'+j,sheet(i,high,.58,1,u0,u1,j===1?'stoneware':'enamel'));
    add('slot-lip-'+i+'-'+j,overflowLip(i,u0,u1,j===1?'porcelain':'copper',high));
   }
  }else{
   add('blade-'+i,sheet(i,high));
   add('pan-lip-'+i,overflowLip(i,.018,.982,'copper',high));
  }
  if(i===2||i===5||i===7)accessHatch(add,i);
  const loops: Vec3[][]=[],steps=high?21:8;
  for(let n=0;n<=steps;n++){
   const v=.018+.982*n/steps,[x,y,z]=blade(i,0,v),[xx,,zz]=blade(i,.08,v),l=Math.hypot(xx-x,zz-z),nx=(xx-x)/l,nz=(zz-z)/l;
   loops.push(([[-.038,-.133],[-.055,-.056],[-.038,.022],[0,.069],[.050,.018],[.059,-.079],[.028,-.139]] as const).map(([s,h]): Vec3=>[x+nx*s,y+h,z+nz*s]));
  }
  add('cap-'+i,loft(loops,'copper'));
  if(i%2===0||i===7)fanTruss(add,i,high);
 }
 const hopper: readonly [number, number, number]=[-1.1,2.04,-2.60];
 const lip: readonly (readonly [number, number, number])[]=[[0,.20,.19],[.13,.24,.21],[.54,.63,.61],[.74,.79,.70],[.82,.83,.75],[.90,.79,.71],[.84,.72,.65],[.54,.54,.52],[.16,.16,.14],[0,.14,.13]];
 const hopperLoop=(a: number): Vec3[]=>lip.map(([y,r]): Vec3=>[hopper[0]+r*Math.cos(a),hopper[1]+y,hopper[2]+.92*r*Math.sin(a)]);
 add('hopper',loft(Array.from({length:high?36:18},(_,i)=>hopperLoop(i*Math.PI*2/(high?36:18))),'brass',true));
 add('hopper-band',hopperBand(hopper,2.66));
 strainerAssembly(add,loft,high);
 return root;
}
export const catcherFinish={
 enamel:{baseColor:[.43,.62,.60,1],metallic:.40,roughness:.33},
 copper:{baseColor:[.72,.43,.24,1],metallic:.75,roughness:.29},
 porcelain:{baseColor:[.70,.72,.56,1],metallic:.05,roughness:.31},
 filterSteel:{baseColor:[.48,.57,.59,1],metallic:.74,roughness:.44},
 tin:{baseColor:[.71,.76,.74,1],metallic:.85,roughness:.29},
 baffle:{baseColor:[.075,.102,.166,1],metallic:.17,roughness:.66},
 mark:{baseColor:[.82,.38,.082,1],metallic:.16,roughness:.50},
 stoneware:{baseColor:[.65,.72,.63,1],metallic:.13,roughness:.38},
 oxide:{baseColor:[.105,.205,.204,1],metallic:.60,roughness:.38},
 brass:{baseColor:[.54,.44,.25,1],metallic:.67,roughness:.34},
} as const satisfies Record<string, BakeSlot>;
export function catcherModel(resolution: number): { base: Model; detail: Model }{
 const base=catcher(false),detail=catcher(true);
 for(const m of [base,detail]){m.orient(sel.all());m.markSharp(sel.edges.dihedral('>',43));}
 detail.uv.project({mode:'box',scale:1});base.assign(sel.all(),'atlas');
 base.uv.auto({resolution,padding:5,respectSharp:true});
 return {base,detail};
}
// Fired markings on the inspection side identify the intake and the three
// quick-release panels. Coordinates follow the curved blades across UV seams.
function drainage(x: number,y: number,z: number,trace: DrainageTrace): number{
 trace.wet=0;trace.scale=0;
 const radius=Math.hypot(x,z);
 if(y<2.065)return 0;
 let v=.6,angle=0;
 for(let i=0;i<3;i++){
  const dx=(x-.82*v*v)/1.04,dz=z/.91;
  angle=Math.atan2(dx,dz);
  const span=4.45+1.08*Math.cos(angle*2-.48)+.69*Math.sin(angle);
  v=(Math.hypot(dx,dz)-.58)/(span-.58);
 }
 const sector=(angle*180/Math.PI+81)*count/140,i=Math.floor(sector),u=sector-i;
 // The pressed valley of each enamel sector leads into the flared hopper.
 // Deposits accumulate along the drying edges of the band, not at its center.
 const center=.48+.037*Math.sin(v*7+i*.89)+.020*Math.cos(11*y+2*i);
 const across=Math.abs(u-center),half=.105+.065*(1-Math.max(v,0));
 const bore=radius<.85?.30*Math.max(0,Math.min(1,(y-2.055)/.28)):1;
 if(i>=0&&i<count){
  trace.wet=Math.max(0,1-across/half)*bore;
  const edge=Math.max(0,1-Math.abs(across-half)/.044);
  trace.scale=edge*(.42+.41*(.5+.5*Math.sin(15*v+i*3.8+1.3*Math.sin(8*v))))*bore;
 }
 return drainageMark(i,u,v);
}

function drainageMark(i: number,u: number,v: number): number{
 if(v<.31||v>.92||u<=.06||u>=.94||i<0||i>=count)return 0;
 if(hasWarningMark(i,u,v))return 2;
 if(i!==3&&i!==5)return 0;
 const width=.060+(v-.35)*1.58,fromCenter=Math.abs(u-.51);
 return v>.35&&v<.56&&fromCenter<width&&fromCenter>width-.091?1:0;
}
function hasWarningMark(i: number,u: number,v: number): boolean{
 if(i!==2&&i!==5&&i!==7)return false;
 const center=Math.abs(u-.5);
 return (v>.865&&v<.894&&center<.08+(v-.865)*6)||(v>.902&&v<.918&&center<.235);
}

export function catchmentWeather(
 maps: Readonly<Record<string, TextureAsset>>,
 bounds: { readonly min: readonly [number, number, number]; readonly max: readonly [number, number, number] },
): void{
 const base=maps.baseColor!.data,orm=maps.ormh!.data,p=maps.position!.data,wear=maps.edgeWear!.data,cavity=maps.cavity!.data;
 const trace: DrainageTrace={wet:0,scale:0};
 const size=bounds.max.map((v,i)=>(v-bounds.min[i])/255);
 for(let i=0;i<base.length;i+=4){
  const x=bounds.min[0]+p[i]*size[0]+1.10,z=bounds.min[2]+p[i+2]*size[2]+2.60;
  const y=bounds.min[1]+p[i+1]*size[1],radius=Math.hypot(x,z),theta=Math.atan2(x,z);
  const wash=(.5+.5*Math.cos(theta*43+Math.sin(radius*1.7)*.39))**7;
  const edge=Math.max(0,wear[i]/255-.56),seam=cavity[i]/255;
  const damp=(.07+.13*wash+.18*seam)/(1+radius*.22);
  const copper=base[i]>base[i+1]*1.23&&base[i]>base[i+2]*1.42;
  const stain=copper?Math.min(.70,.38*seam+.35*wash*(.5+.5*Math.sin(19*theta+3.4*y))**2):0;
  for(let c=0;c<3;c++){
   const patinated=base[i+c]*(1-stain)+[55,107,97][c]*stain;
   base[i+c]=Math.round(patinated*(1-damp)+[68,94,87][c]*damp+([190,170,131][c]-patinated)*edge*.44);
  }
  const marking=drainage(x,y,z,trace);
  const distanceToJet=Math.hypot(x-.255,z-.525);
  const splash=y>1.31&&y<1.54?Math.max(0,1-distanceToJet/.28):0;
  const wet=Math.max(trace.wet,splash*splash);
  const deposit=trace.scale*.57;
  for(let c=0;c<3;c++){
   const darkened=base[i+c]*(1-.31*wet);
   base[i+c]=Math.round(darkened*(1-deposit)+[179,166,128][c]*deposit);
  }
  if(marking){
   const pigment=marking===1?[205,196,153]:[204,98,37];
   for(let c=0;c<3;c++)base[i+c]=Math.round(base[i+c]*.17+pigment[c]*.83);
   orm[i+2]=42;
  }
  orm[i+1]=Math.max(36,Math.min(220,orm[i+1]+32*damp+56*stain-30*edge-42*wet+36*deposit));
 }
}
export const catcherFingerprint={count,catcherFinish,functions:[blade,sheet,overflowLip,accessHatch,loft,ribSection,fanTruss,hopperBand,strainerAssembly,catcher,catcherModel,drainage,drainageMark,hasWarningMark,catchmentWeather].map(f=>f.toString())};
