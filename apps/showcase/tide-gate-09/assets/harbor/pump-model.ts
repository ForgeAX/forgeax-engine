import {model,sel} from '@forgeax/engine/modeling';
import type {BakeSlot,Model,NormalMode} from '@forgeax/engine/modeling';

type Vec3 = [number, number, number];
type AddPart = (tag: string, part: Model, pos: Vec3) => void;

export const smooth={mode:'autoSmooth',angle:43} as const satisfies NormalMode;
export const finish={
 ivory:{baseColor:[.40,.445,.395,1],metallic:.07,roughness:.71},
 enamel:{baseColor:[.049,.184,.185,1],metallic:.28,roughness:.42},
 recess:{baseColor:[.032,.049,.054,1],metallic:.36,roughness:.56},
 bronze:{baseColor:[.51,.268,.088,1],metallic:.81,roughness:.36},
 steel:{baseColor:[.39,.45,.46,1],metallic:.90,roughness:.31},
 glass:{baseColor:[.095,.34,.32,1],metallic:.49,roughness:.15},
 glow:{baseColor:[.85,.58,.24,1],metallic:.14,roughness:.32,emissive:[.77,.42,.13],emissiveIntensity:.85},
 mark:{baseColor:[.83,.65,.34,1],metallic:.11,roughness:.49},
} as const satisfies Record<string, BakeSlot>;
function castBox(size: Vec3,material: string,bevel: number,detail: boolean): Model{
 const m=model();m.box({size,material});
 if(bevel)m.bevel(sel.edges.all(),{width:bevel,segments:detail?3:1,material});
 return m;
}
function collar(radius: number,depth: number,material: string,high: boolean,sides?: number): Model{
 const m=model();m.cylinder({radiusTop:radius,radiusBottom:radius,height:depth,radialSegments:sides??(high?48:16),material});
 if(high)m.bevel(sel.edges.dihedral('>',40),{width:Math.min(depth*.18,radius*.09),segments:2,material});
 m.rotate(sel.all(),'x',90);return m;
}
function stud(m: Model,x: number,y: number,z: number,r: number): void{
 m.append(collar(r*1.21,.022,'recess',false,12),{translate:[x,y,z]});
 m.append(collar(r,.038,'bronze',true,6),{translate:[x,y,z+.017]});
}
// A single chart per casting pattern. The low profile carries the visible lip
// and chamfers; the baker transfers the smaller recesses and fastener heads.
export const castingRadius=2.17;
function archStone(high: boolean,enamel: boolean,bolted: boolean): Model{
 const m=model(),rings: [number, number, number][][]=[],samples=high?10:4;
 const profile: readonly (readonly [number, number])[]=[[-.234,-.255],[-.198,-.30],[.194,-.30],[.234,-.247],[.234,.141],
  [.219,.179],[.191,.218],[.156,.232],[.142,.226],[.134,.207],
  [.117,.207],[.109,.224],[-.132,.224],[-.152,.218],[-.189,.203],[-.222,.175],[-.234,.142]];
 for(let i=0;i<=samples;i++){
  const theta=(.5-i/samples)*.992*Math.PI/17;
  rings.push(profile.map(([offset,z]): [number, number, number]=>[(castingRadius+offset)*Math.sin(theta),(castingRadius+offset)*Math.cos(theta)-castingRadius,z]));
 }
 m.loft({profiles:rings,match:'index',segments:1,material:enamel?'enamel':'ivory'});
 if(bolted){
  // A machined boss projects far enough to affect the near silhouette.
  m.append(collar(.061,.037,'bronze',high,high?36:16),{translate:[0,-.038,.232]});
  if(high)stud(m,0,-.038,.252,.031);
 }
 return m;
}
function pier(high: boolean,add: AddPart): void{
 const m=model();
 // Octagonal buttress with a deep, spreading spring block under both ribs.
 const heights: readonly Vec3[]=[[.04,.39,.34],[.17,.42,.37],[.25,.42,.37],[.32,.35,.30],[.49,.30,.27],
  [1.45,.26,.258],[1.68,.30,.276],[1.82,.37,.30],[2.09,.49,.365],[2.34,.57,.402],
  [2.43,.59,.421],[2.51,.59,.421],[2.57,.55,.39],[2.65,.53,.37],[2.71,.49,.345]];
 const rings=heights.map(([y,w,d]): [number, number, number][]=>[[-w+.09,y,-d],[w-.09,y,-d],[w,y,-d+.09],[w,y,d-.09],[w-.09,y,d],[-w+.09,y,d],[-w,y,d-.09],[-w,y,-d+.09]]);
 m.loft({profiles:rings,match:'index',segments:1,material:'ivory'});
 add('pier',m,[-6,0,0]);
 for(const [index,side] of [-1,1].entries()){
  const lug=castBox([.084,.87,.064],'bronze',.017,high);
  if(high)for(const y of [-.35,.35])stud(lug,0,y,.034,.029);
  add('tie'+index,lug,[-6+side*.168,1.07,.267]);
 }
 const plate=castBox([.33,.26,.055],'enamel',.025,high);
 for(const side of [-1,1])add('plate-head'+side,collar(.021,.026,'bronze',high,6),[-6+side*.115,1.758,.326]);
 add('plate',plate,[-6,1.68,.290]);
 const band=castBox([1.10,.083,.064],'bronze',.021,true);
 for(const [i,xx] of [-.43,-.21,.21,.43].entries())add('saddle-head'+i,collar(.034,.037,'steel',high,6),[-6+xx,2.42,.455]);
 add('cap-bolts',band,[-6,2.42,.414]);
}

function keystone(high: boolean): Model{
 const m=model();
 const loops: readonly Vec3[]=[[3.47,.13,.254],[3.57,.216,.329],[3.90,.27,.33],[4.03,.29,.28],[4.07,.24,.25]];
 m.loft({profiles:loops.map(([y,w,d]): [number, number, number][]=>[[-w,y,-.22],[w,y,-.22],[w,y,d-.045],[w-.042,y,d],[-w+.042,y,d],[-w,y,d-.045]]),match:'index',segments:high?3:1,material:'bronze'});
 if(high){
  m.append(castBox([.29,.235,.027],'enamel',.012,true),{translate:[0,3.76,.335]});
  for(const s of [-1,1])stud(m,s*.175,3.87,.337,.026);
 }
 return m;
}

function valveDoor(high: boolean,add: AddPart): void{
 const m=castBox([1.32,1.92,.18],'enamel',.065,high);
 m.inset(sel.facing('+z',8).largest().one(),{thickness:.105,region:'merged',label:'jamb'});
 m.extrude(sel.createdBy('jamb','inner'),{distance:-.047,region:'merged',label:'reveal',material:'recess'} as Parameters<Model['extrude']>[1]);
 if(high)for(const s of [-1,1])for(const y of [-.76,-.40,.41,.76])stud(m,s*.539,y,.095,.025);
 const origin: Vec3=[5.3,1.32,0];add('valve-frame',m,origin);
 const cover=castBox([.90,1.22,.125],'enamel',.052,high);
 if(high){
  for(let i=0;i<7;i++)cover.append(castBox([.45,.021,.014],'recess',.004,false),{translate:[-.01,-.24-i*.046,.066]});
  for(const y of [-.45,.44])cover.append(castBox([.108,.21,.041],'bronze',.015,true),{translate:[-.40,y,.063]});
 }
 add('valve-cover',cover,[5.3,1.30,.113]);
 const flange=collar(.256,.127,'bronze',high);
 if(high)for(let i=0;i<8;i++){const a=i*Math.PI/4;stud(flange,.219*Math.cos(a),.219*Math.sin(a),.063,.019);}
 add('flange',flange,[5.3,1.465,.19]);
 const insert=collar(.193,.142,'recess',high);
 if(high)insert.append(collar(.143,.028,'steel',true),{translate:[0,0,.073]});
 add('gland',insert,[5.3,1.465,.215]);
}

function clerestory(high: boolean,add: AddPart): void{
 const station=(u: number,hood: boolean): [number, number, number][]=>{
  const xx=(u-.5)*4.28,b=.172*(1-(u*2-1)**2);
  const section: readonly (readonly [number, number])[]=hood?[[2.13,-.18],[2.13,.107],[2.22,.26],[2.38,.29],[2.42,.23],[2.42,-.18]]:
   [[.00,-.18],[.00,.18],[.13,.265],[.23,.253],[.31,.165],[.31,-.18]];
  return section.map(([y,z]): [number, number, number]=>[xx,y,b+z]);
 };
 for(const hood of [false,true]){
  const m=model();
  m.loft({profiles:Array.from({length:high?17:7},(_,i)=>station(i/(high?16:6),hood)),match:'index',segments:1,material:'enamel'});
  add(hood?'weather-hood':'sill',m,[10,0,0]);
 }
 for(let j=0;j<3;j++){
  const xx=(j-1)*1.385,b=.17*(1-(xx/2.14)**2);
  for(const side of [-1,1]){
   const bar=castBox([.055,1.73,.109],'bronze',.014,high);
   bar.rotate(sel.all(),'x',-3.6);
   if(high)for(const yy of [-.70,.70])stud(bar,0,yy,.059-yy*.063,.016);
   add('mullion'+j+'-'+side,bar,[10+xx+side*.639,1.23,.19+b]);
  }

 }
}

// Lay the reusable architectural elements side by side in bake space. A
// single atlas retains its UVs when the pieces are fitted to the elliptical quay.
function partSet(high: boolean): Model{
 const root=model();
 const add: AddPart=(tag,part,pos)=>{
  root.append(part,{translate:pos,tag:'bake:'+tag});
 };
 add('plain',archStone(high,false,false),[-18,0,0]);
 add('studded',archStone(high,false,true),[-14,0,0]);
 add('painted',archStone(high,true,true),[-10,0,0]);
 pier(high,add);
 add('key',keystone(high),[0,0,0]);
 valveDoor(high,add);
 clerestory(high,add);
 return root;
}
export function pumpModel(resolution: number): { base: Model; detail: Model }{
 const base=partSet(false),detail=partSet(true);
 base.orient(sel.all());detail.orient(sel.all());
 base.markSharp(sel.edges.dihedral('>',43));detail.markSharp(sel.edges.dihedral('>',43));
 detail.uv.project({mode:'box',scale:1});base.assign(sel.all(),'atlas');
 base.uv.auto({resolution,padding:8,respectSharp:true});
 return {base,detail};
}

export const castingFingerprint=[castBox,collar,stud,archStone,pier,keystone,valveDoor,clerestory,partSet,pumpModel].map(fn=>fn.toString());
