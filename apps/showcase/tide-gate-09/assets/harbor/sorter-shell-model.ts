import {transferService,serviceFingerprint} from './sorter-service.ts';
import {model,sel} from '@forgeax/engine/modeling';
import type {BakeSlot,Model} from '@forgeax/engine/modeling';
import type {TextureAsset} from '@forgeax/engine/types';

type Point2=[number,number];
type Point3=[number,number,number];

const mouth:readonly Point2[]=[[-1.45,.48],[-1.49,1.70],[-1.40,2.00],[-1.09,2.34],[-.52,2.57],[.12,2.63],[.79,2.49],[1.18,2.20],[1.44,1.78],[1.47,.50]];
const frames:readonly Point2[]=[[0,.08],[.26,.34],[1.00,.51],[1.71,.43],[2.35,.22],[2.56,.12]];
export const sorterFinish:Record<string,BakeSlot>={
 rubber:{baseColor:[.027,.036,.034,1],metallic:.04,roughness:.71},
 metal:{baseColor:[.59,.63,.60,1],metallic:.86,roughness:.31},
 safety:{baseColor:[.89,.49,.11,1],metallic:.31,roughness:.39},
 enamel:{baseColor:[.32,.48,.48,1],metallic:.27,roughness:.39},
 porcelain:{baseColor:[.68,.72,.65,1],metallic:.32,roughness:.37},
 kick:{baseColor:[.10,.16,.17,1],metallic:.67,roughness:.48}
};
function pressedPanel(bay:number,face:number,high:boolean):Model{
 const sections=high?19:3,samples=high?19:4;
 const [A,B]=mouth.slice(face,face+2),[[z0,f0],[z1,f1]]=frames.slice(bay,bay+2);
 const tag=face===0||face===8?(bay===0?'kick':'enamel'):face===4||face===5?'porcelain':'enamel';
 const profiles:Point3[][]=[];
 for(let j=0;j<=sections;j++){
  const v=.009+.982*j/sections,f=f0+(f1-f0)*v,z=z0+(z1-z0)*v;
  const edge=(p:Point2):Point2=>[p[0]*(1+f*.38),p[1]+f*(p[1]<.51?0:1)];
  const a=edge(A),b=edge(B),dx=b[0]-a[0],dy=b[1]-a[1],length=Math.hypot(dx,dy),nx=-dy/length,ny=dx/length;
  const point=(u:number,depth:number):Point3=>[a[0]+dx*u+nx*depth,a[1]+dy*u+ny*depth,z];
  const profile:Point3[]=[];
  for(let k=0;k<=samples;k++){
   const u=.009+.982*k/samples;
   const draft=Math.sin(Math.PI*u)*Math.sin(Math.PI*v);
   let h=.013*draft;
   if(high){
    // Shallow stamped ribs stop before the bolted perimeter. A narrow
    // depression catches runoff immediately below each side's fasteners.
    const ribs=face<2||face>6?3:2;
    const crest=Math.max(0,Math.cos((u-.035*v)*2*Math.PI*ribs))**4;
    h+=draft*(.023*crest+.004*Math.cos(2*Math.PI*v));
    for(const cu of [.14,.86])for(const cv of [.16,.84]){
     const r=Math.hypot((u-cu)*length,(v-cv)*(z1-z0));
     h+=.015*Math.exp(-((r-.023)**2)/.00016)-.008*Math.exp(-r*r/.00010);
    }
   }
   profile.push(point(u,h));
  }
  profile.push(point(.991,-.046),point(.009,-.046));
  profiles.push(profile);
 }
 const p=model();const result=p.loft({profiles,match:'index',segments:1,material:tag});if(result.status==='failed')throw result.error;
 return p;
}
function casing(high:boolean):Model{
 const m=model();
 for(let b=0;b<frames.length-1;b++)for(let f=0;f<mouth.length-1;f++){
  m.append(pressedPanel(b,f,high),{tag:'bake:press-'+b+'-'+f});
 }
 transferService(m,high);
 return m;
}
export function sorterLowShell():Model{return casing(false);}
export function sorterModel(resolution:number):{base:Model;detail:Model}{
 const base=sorterLowShell(),detail=casing(true);
 for(const m of [base,detail]){m.orient(sel.all());m.markSharp(sel.edges.dihedral('>',47));}
 detail.uv.project({mode:'box',scale:1});base.assign(sel.all(),'atlas');
 base.uv.auto({resolution,padding:5,respectSharp:true});
 return {base,detail};
}
export function sorterPatina(
 maps:Readonly<Record<string,TextureAsset>>,
 bounds:{readonly min:readonly [number,number,number];readonly max:readonly [number,number,number]},
):void{
 const base=maps.baseColor.data,orm=maps.ormh.data,p=maps.position.data,wear=maps.edgeWear.data,ao=maps.cavity.data;
 const span=bounds.max.map((v,i)=>(v-bounds.min[i])/255);
 for(let i=0;i<base.length;i+=4){
  const x=bounds.min[0]+p[i]*span[0],y=bounds.min[1]+p[i+1]*span[1],z=bounds.min[2]+p[i+2]*span[2];
  const low=Math.max(0,Math.min(1,(.94-y)/.48));
  const track=Math.max(0,Math.cos(z*19.6+.42*Math.sin(y*3.1+x)))**9;
  const stain=low*(.10+.17*track)+.085*ao[i]/255;
  const polish=Math.max(0,wear[i]/255-.65)*.62;
  for(let c=0;c<3;c++){
   const oxide=[79,69,55][c],bare=[185,187,174][c],v=base[i+c];
   base[i+c]=v+(oxide-v)*stain+(bare-v)*polish;
  }
  orm[i+1]=Math.max(32,Math.min(245,orm[i+1]+stain*42-polish*55));
 }
}
export const sorterFingerprint={mouth,frames,serviceFingerprint,recipe:[pressedPanel,casing,sorterModel,sorterPatina].map(f=>f.toString()),sorterFinish};
