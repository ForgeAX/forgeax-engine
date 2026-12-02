import {model,sel} from '@forgeax/engine/modeling';
import type {BakeSlot,Model} from '@forgeax/engine/modeling';
import {finish} from './pump-model.ts';

type Vec2 = readonly [number, number];
type Vec3 = [number, number, number];

export const driveFinish={...finish,enamel:{baseColor:[.095,.205,.245,1],metallic:.43,roughness:.45},ivory:{baseColor:[.53,.48,.35,1],metallic:.18,roughness:.55}} as const satisfies Record<string, BakeSlot>;
function mould(outline: readonly Vec2[],back: number,front: number,bevel: number,material: string): Model{
 const cx=outline.reduce((s,p)=>s+p[0],0)/outline.length,cy=outline.reduce((s,p)=>s+p[1],0)/outline.length;
 const ring=(depth: number,inset: number): [number, number, number][]=>outline.map(([x,y]): [number, number, number]=>[x+(cx-x)*inset,y+(cy-y)*inset,depth]);
 const m=model(),op=m.loft({profiles:[ring(back,.045),ring(back+bevel,0),ring(front-bevel,0),ring(front,.053)],match:'index',material});if(op.status==='failed')throw op.error;return m;
}
function turned(profile: readonly Vec2[],high: boolean,material: string): Model{
 const m=model(),op=m.revolve({points:profile,segments:high?92:36,material});if(op.status==='failed')throw op.error;
 m.rotate(sel.all(),'x',90);return m;
}
function drive(high: boolean): Model{
 const root=model();const fit=(name: string,m: Model,at: Vec3=[0,0,0])=>root.append(m,{translate:at,tag:'bake:'+name});
 // Two bolted mounting lugs support a cored casting. The opening lets the
 // counterweight run below the drum and gives the operator a clean sightline.
 const leg: readonly Vec2[]=[[-.58,.12],[-.39,.12],[-.29,.30],[-.36,.97],[-.31,1.48],[-.13,1.91],[.25,2.13],[.44,2.38],[.45,2.70],[.28,2.88],[-.08,2.90],[-.30,2.73],[-.38,2.44],[-.49,2.06],[-.62,1.58],[-.70,.82]];
 fit('curved-standard',mould(leg,-.23,.12,.052,'enamel'));
 const foot: readonly Vec2[]=[[-.82,0],[-.07,0],[.035,.06],[-.009,.18],[-.10,.23],[-.73,.23],[-.84,.14]];
 fit('anchor-foot',mould(foot,-.34,.44,.035,'ivory'));
 const web: readonly Vec2[]=[[-.51,.32],[-.47,.32],[-.46,1.30],[-.33,1.81],[-.24,2.08],[-.31,2.05],[-.47,1.69],[-.55,1.20]];
 fit('stiffening-web',mould(web,.088,.168,.018,'ivory'));
 const bearing=turned([[.095,0],[.36,0],[.39,.033],[.38,.085],[.33,.118],[.29,.125],[.29,.165],[.25,.182],[.21,.178],[.165,.153],[.10,.151],[.095,0]],high,'bronze');
 if(high)for(let i=0;i<8;i++){
  const a=i*Math.PI/4,bolt=model();bolt.cylinder({height:.019,radiusBottom:.032,radiusTop:.029,radialSegments:6,material:'steel'});bolt.rotate(sel.all(),'x',90);bearing.append(bolt,{translate:[.318*Math.cos(a),.318*Math.sin(a),.102]});
 }
 fit('upper-bearing',bearing,[.12,2.64,.096]);
 // The takeoff sprocket sits forward of the main casting on its own bearing.
 fit('idler-seat',turned([[.052,0],[.224,0],[.242,.021],[.242,.067],[.187,.091],[.157,.15],[.134,.173],[.069,.176],[.052,0]],high,'steel'),[-.36,1.84,.121]);
 const panel: readonly Vec2[]=[[-.175,-.081],[.15,-.081],[.181,-.048],[.172,.08],[-.145,.08],[-.179,.049]];
 fit('service-plate',mould(panel,0,.024,.006,'bronze'),[-.47,.89,.146]);
 return root;
}
export function recorderDriveModel(resolution: number): { base: Model; detail: Model }{
 const base=drive(false),detail=drive(true);
 for(const s of [base,detail]){s.orient(sel.all());s.markSharp(sel.edges.dihedral('>',43));}
 detail.uv.project({mode:'box',scale:.4});base.assign(sel.all(),'atlas');base.uv.auto({resolution,padding:6,respectSharp:true});return {base,detail};
}
export const recorderFingerprint={driveFinish,functions:[mould,turned,drive,recorderDriveModel].map(f=>f.toString())};
