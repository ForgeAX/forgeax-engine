import {type BakeSlot, type Model, model, sel} from '@forgeax/engine/modeling';
import type {TextureAsset} from '@forgeax/engine/types';
import {finish} from './pump-model.ts';

type Point2 = readonly [number, number];
type Point3 = [number, number, number];
type BakeBounds = { readonly min: readonly [number, number, number]; readonly max: readonly [number, number, number] };

export const fanFinish: Record<string, BakeSlot> = {
 ...finish,
 jacket:{baseColor:[.11,.23,.235,1],metallic:.37,roughness:.59},
 rim:{baseColor:[.35,.37,.335,1],metallic:.39,roughness:.53},
 bearing:{baseColor:[.24,.195,.12,1],metallic:.65,roughness:.51},
};
const tau=2*Math.PI;
function turned(points: readonly Point2[], sides: number, material: string): Model {
 const m=model(),op=m.revolve({points,segments:sides,material});
 if(op.status==='failed')throw op.error;
 m.rotate(sel.all(),'x',90);return m;
}
function cast(high: boolean): Model {
 const root=model(),n=high?128:52;
 const attach=(tag: string, m: Model)=>root.append(m,{tag:'bake:'+tag});
 // The outer casing opens at a split flange. The rim is an actual rolled
 // return, so the throat and the outside have independent surface normals.
 const body=turned([[3.00,-1.73],[3.51,-1.72],[3.60,-1.34],[3.56,-.57],[3.67,.05],[3.70,.59],[3.92,1.39],[4.12,1.84],[4.12,2.09],[3.88,2.15],[3.71,1.84],[3.49,1.25],[3.31,.45],[3.16,-.25],[3.01,-1.51],[3.00,-1.73]],n,'jacket');
 if(high)for(let i=0;i<20;i++){
  const a=tau*i/20;
  const rows: Point3[][]=([[3.57,-1.32],[3.58,-.55],[3.68,.08],[3.72,.59],[3.93,1.42],[4.10,1.83]] as const).map(([r,z])=>
   ([[-.059,0],[-.042,.034],[.038,.034],[.061,0],[.044,-.013],[-.052,-.013]] as const).map(([t,h]): Point3 => [(r+h)*Math.cos(a)-t*Math.sin(a),(r+h)*Math.sin(a)+t*Math.cos(a),z]));
  const rib=model();const op=rib.loft({profiles:rows,match:'index',material:'recess'});if(op.status==='failed')throw op.error;body.append(rib);
 }
 attach('shell',body);
 const flange=turned([[3.88,1.90],[4.20,1.90],[4.27,1.98],[4.28,2.14],[4.22,2.23],[3.99,2.23],[3.99,2.12],[3.88,2.09],[3.88,1.90]],n,'bearing');
 for(let i=0;i<(high?32:16);i++){
  const a=tau*i/(high?32:16),stud=model();
  stud.cylinder({radiusBottom:.074,radiusTop:.068,height:.052,radialSegments:6,material:'steel'});stud.rotate(sel.all(),'x',90);
  flange.append(stud,{translate:[4.13*Math.cos(a),4.13*Math.sin(a),2.233]});
 }
 attach('split-flange',flange);
 attach('lip',turned([[3.70,1.62],[3.96,1.91],[4.05,2.13],[4.05,2.26],[3.98,2.34],[3.82,2.37],[3.68,2.29],[3.56,2.11],[3.40,1.79],[3.23,1.16],[3.08,.37],[3.00,-.18],[3.08,-.32],[3.28,.46],[3.49,1.32],[3.70,1.62]],n,'rim'));
 const hub=turned([[.08,.82],[.83,.82],[.99,1.04],[1,1.43],[.93,1.61],[.72,1.76],[.57,1.78],[.53,1.86],[.21,1.93],[.08,1.94],[.08,.82]],high?96:40,'jacket');
 if(high)for(let i=0;i<8;i++){
  const a=tau*i/8,stud=model();stud.cylinder({radiusBottom:.047,radiusTop:.039,height:.058,radialSegments:6,material:'bronze'});stud.rotate(sel.all(),'x',90);hub.append(stud,{translate:[.62*Math.cos(a),.62*Math.sin(a),1.78]});
 }
 attach('hub',hub);
 attach('grease-cover',turned([[.06,1.916],[.225,1.916],[.248,1.95],[.242,1.989],[.181,2.008],[.06,2.008],[.06,1.916]],high?64:24,'bearing'));
 return root;
}
export function fanCastingModel(resolution: number): { readonly base: Model; readonly detail: Model } {
 const base=cast(false),detail=cast(true);
 for(const m of [base,detail]){m.orient(sel.all());m.markSharp(sel.edges.dihedral('>',43));}
 detail.uv.project({mode:'box',scale:1});base.assign(sel.all(),'atlas');base.uv.auto({resolution,padding:6,respectSharp:true});
 return {base,detail};
}
export function fanWeather(maps: Readonly<Record<string, TextureAsset>>, bounds: BakeBounds): void {
 const col=maps.baseColor!.data,orm=maps.ormh!.data,pos=maps.position!.data,cavity=maps.cavity!.data,edge=maps.edgeWear!.data;
 const ds=bounds.max.map((n,i)=>(n-bounds.min[i]!)/255) as [number, number, number];
 for(let i=0;i<col.length;i+=4){
  const x=bounds.min[0]+ds[0]*pos[i]!,y=bounds.min[1]+ds[1]*pos[i+1]!,z=bounds.min[2]+ds[2]*pos[i+2]!,r=Math.hypot(x,y),a=Math.atan2(y,x),salt=.5+.5*Math.sin(5.7*x+.20*y+.64*Math.sin(2.1*x));
  const oxidize=.13*cavity[i]!/255+.080*salt*Math.max(0,-y/3.9);
  for(let c=0;c<3;c++)col[i+c]=col[i+c]!*(1-oxidize);
  if(z>2.18&&r>3.62&&r<4.05&&a>-2.76&&a<-2.10){
   const phase=r*2.3+a*14,stripe=phase-Math.floor(phase);
   if(stripe<.61&&stripe>.11){col[i]=155;col[i+1]=116;col[i+2]=59;orm[i+1]=168;orm[i+2]=50;}
  }
  const scuff=Math.max(0,edge[i]!/255-.62)*.34;
  for(let c=0;c<3;c++)col[i+c]=col[i+c]!+(145-col[i+c]!)*scuff;
 }
}
export const fanFingerprint={fanFinish,functions:[turned,cast,fanCastingModel,fanWeather].map(f=>f.toString())};
