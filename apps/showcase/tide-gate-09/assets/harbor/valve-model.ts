import {model,sel} from '@forgeax/engine/modeling';
import type {BakeSlot,Model} from '@forgeax/engine/modeling';
import type {TextureAsset} from '@forgeax/engine/types';

type Point2=[number,number];
type Point3=[number,number,number];

const tau=Math.PI*2;
export const valveFinish:Record<string,BakeSlot>={
 cast:{baseColor:[.172,.197,.160,1],metallic:.60,roughness:.49},
 bronze:{baseColor:[.462,.274,.100,1],metallic:.84,roughness:.39},
 bright:{baseColor:[.660,.444,.195,1],metallic:.87,roughness:.28},
 steel:{baseColor:[.337,.397,.379,1],metallic:.89,roughness:.35},
 grease:{baseColor:[.042,.045,.029,1],metallic:.50,roughness:.18},
 gasketing:{baseColor:[.033,.043,.040,1],metallic:.08,roughness:.73},
};
function solid(rings:readonly (readonly Point3[])[],mat:string,closed=false):Model{
 const m=model(),op=m.loft({profiles:rings,closed,segments:1,match:'index',material:mat});
 if(op.status==='failed')throw op.error;return m;
}
function spindle(high:boolean,rings:readonly Point2[],mat:string,sides?:number):Model{
 const n=sides??(high?64:28);
 return solid(rings.map(([r,z])=>Array.from({length:n},(_,i):Point3=>[r*Math.cos(tau*i/n),r*Math.sin(tau*i/n),z])),mat);
}
function handGrip(high:boolean):Model{
 const n=high?112:48,m=high?18:10;
 return solid(Array.from({length:n},(_,i)=>{
  const a=i*tau/n,c=Math.cos(a),s=Math.sin(a);
  return Array.from({length:m},(_,j):Point3=>{
   const b=j*tau/m,inside=.5-.5*Math.cos(b);
   const r=.205+(.025+.003*inside*Math.cos(a*9))*Math.cos(b);
   return [c*r,s*r,.212+(.020+.003*Math.cos(a*9)*inside)*Math.sin(b)];
  });
 }),'bronze',true);
}
function spoke(high:boolean,i:number):Model{
 const a=i*tau/3+.25;
 const rings:Point3[][]=Array.from({length:high?15:7},(_,j)=>{
  const t=j/(high?14:6),angle=a+.24*Math.sin(Math.PI*t),c=Math.cos(angle),s=Math.sin(angle),r=.029+.177*t;
  const z=.163+.048*t,w=.015+.018*(1-t)**3+.009*t**4,h=.010+.009*(1-t);
  // Raised central spine and recessed cheeks follow the draft of the mould.
  return ([[-w*.78,-h],[-w,-h*.32],[-w,h*.34],[-w*.78,h*.70],[-w*.33,h*.62],[-w*.20,h*.98],[0,h*1.31],
   [w*.20,h*.98],[w*.33,h*.62],[w*.78,h*.70],[w,h*.34],[w,-h*.32],[w*.78,-h]] as readonly Point2[]).map(([v,d]):Point3=>[r*c-v*s,r*s+v*c,z+d]);
 });
 return solid(rings,'cast');
}
function flange(high:boolean):Model{
 const n=high?112:72,profile:readonly Point2[]=[[1.0,-.042],[1.134,-.042],[1.172,-.033],[1.175,-.006],[1.151,.006],[1.110,.010],[1.074,.006],[1.056,-.003],[1.024,-.004],[1.015,.003],[.995,.002],[.984,-.008]];
 return solid(Array.from({length:n},(_,i)=>{
  const a=tau*i/n;
  return profile.map(([r,z]):Point3=>[.224*r*Math.cos(a),.283*r*Math.sin(a),z]);
 }),'bronze',true);
}
const sightOffset=.72;
function modelSet(high:boolean):Model{
 const root=model();
 const add=(tag:string,part:Model,pos:Point3=[0,0,0])=>root.append(part,{translate:pos,tag:'bake:'+tag});
 add('rim',handGrip(high));for(let i=0;i<3;i++)add('web-'+i,spoke(high,i));
 add('seal',spindle(high,[[.074,.093],[.082,.096],[.082,.101],[.069,.105]],'grease'));
 const hub=spindle(high,[[.067,.102],[.071,.109],[.066,.123],[.052,.13],[.047,.139],[.047,.153],[.059,.162],[.062,.180],[.057,.197],[.045,.200]],'cast');
 add('hub-band',spindle(high,[[.0475,.140],[.050,.141],[.050,.145],[.0475,.146]],'bright'));
 add('hub',hub);
 add('washer',spindle(high,[[.043,.199],[.046,.202],[.045,.206],[.038,.207]],'bright'));
 add('key-nut',spindle(high,[[.028,.205],[.034,.208],[.034,.224],[.029,.228]],'steel',6));
 const bezel=flange(high);
 {
  // Fine concentric tooling rings cross the grime beneath the lower sill.
  for(const d of [1.034,1.096]){const n=high?100:64;
   const lip=solid(Array.from({length:n},(_,i)=>{const a=i*tau/n;
    return ([[-.004,-.0008],[0,.0014],[.004,-.0008]] as readonly Point2[]).map(([r,z]):Point3=>[.224*(d+r)*Math.cos(a),.283*(d+r)*Math.sin(a),(d>1.07?.007:-.002)+z]);
   }) ,'bright',true);add('tool-ring-'+d,lip,[sightOffset,0,0]);
  }
 }
 add('bezel',bezel,[sightOffset,0,0]);
 for(let i=0;i<8;i++){
  const a=i*tau/8,x=sightOffset+.224*1.126*Math.cos(a),y=.283*1.126*Math.sin(a);
  const pad=spindle(high,[[.019,.006],[.022,.009],[.022,.012],[.018,.014]],'grease',high?24:12);
  pad.append(spindle(high,[[.015,.012],[.017,.015],[.017,.025],[.014,.028]],'steel',6));
  add('bolt-'+i,pad,[x,y,0]);
 }
 return root;
}
export function valveModel(resolution:number):{base:Model;detail:Model}{
 const base=modelSet(false),detail=modelSet(true);
 for(const m of [base,detail]){m.orient(sel.all());m.markSharp(sel.edges.dihedral('>',43));}
 detail.uv.project({mode:'box',scale:1});base.assign(sel.all(),'atlas');base.uv.auto({resolution,padding:5,respectSharp:true});
 return {base,detail};
}
export function valvePatina(
 maps:Readonly<Record<string,TextureAsset>>,
 bounds:{readonly min:readonly [number,number,number];readonly max:readonly [number,number,number]},
):void{
 const base=maps.baseColor.data,orm=maps.ormh.data,p=maps.position.data,cavity=maps.cavity.data;
 const width=bounds.max.map((v,i)=>(v-bounds.min[i])/255);
 for(let i=0;i<base.length;i+=4){
  const x=bounds.min[0]+p[i]*width[0],y=bounds.min[1]+p[i+1]*width[1],z=bounds.min[2]+p[i+2]*width[2];
  const salt=x>.35?Math.max(0,(-y-.099)*4.2)*(.48+.34*Math.cos((x-sightOffset)*43+3*y)**2):0;
  const radius=Math.hypot(x,y),wear=x<.35&&radius>.177?Math.max(0,(.26+.66*Math.cos(Math.atan2(y,x)-.37)**2))*.43:0;
  const oil=x<.35&&z<.161?Math.max(0,1-radius/.102)*(.30+cavity[i]/510):0;
  for(let c=0;c<3;c++){
   const v=base[i+c]*(1-oil);
   base[i+c]=Math.max(0,Math.min(255,v+wear*([224,189,123][c]-v)+salt*.46*([166,185,172][c]-v)));
  }
  orm[i+1]=Math.max(24,Math.min(255,orm[i+1]-wear*90-oil*86+salt*52));
 }
}
export const valveFingerprint:readonly string[]=[solid,spindle,handGrip,spoke,flange,modelSet,valveModel,valvePatina].map(f=>f.toString());
