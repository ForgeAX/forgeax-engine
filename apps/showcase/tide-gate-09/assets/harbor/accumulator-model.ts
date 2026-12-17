import { type BakeSlot, type Model, model, sel } from '@forgeax/engine/modeling';
import type { TextureAsset } from '@forgeax/engine/types';
import { finish } from './pump-model.ts';

type Point2 = readonly [number, number];
type Point3 = [number, number, number];
type BakeBounds = { readonly min: readonly [number, number, number]; readonly max: readonly [number, number, number] };

// The expansion bell separates trapped air from the district's surge main.
export const bellFinish: Record<string, BakeSlot> = {
 ...finish,
 oxide: { baseColor: [.51, .124, .046, 1], metallic: .27, roughness: .39 },
};
function turning(profile: readonly Point2[], sides: number, material: string): Model {
 const shape=model();
 const op=shape.revolve({points:profile,segments:sides,material});
 if(op.status==='failed')throw op.error;
 return shape;
}
function bell(high: boolean): Model {
 const root=model(),sides=high?144:56;
 const attach=(name: string, shape: Model)=>root.append(shape,{tag:'bake:'+name});
 const barrel=turning([[.10,2.80],[.74,2.80],[.79,3.22],[1.48,3.55],[2.12,4.10],[2.47,4.85],[2.57,5.34],[2.58,7.71],[2.54,8.38],[2.42,8.92],[2.21,9.45],[1.86,9.91],[1.39,10.27],[.83,10.51],[.48,10.58],[.10,10.58],[.10,2.80]],sides,'oxide');
 // Pressed longitudinal seams rise into the shoulder and finish below the vent.
 if(high)for(let i=0;i<16;i++){
  const a=2*Math.PI*i/16;
  const profiles: Point3[][] = ([[2.47,4.86],[2.575,5.34],[2.585,7.70],[2.55,8.38],[2.43,8.92],[2.22,9.45],[1.87,9.91],[1.40,10.27],[.84,10.51]] as const).map(([r,y])=>
   ([[-.078,-.012],[.078,-.012],[.068,.006],[.027,.019],[-.027,.019],[-.068,.006]] as const).map(([u,h]): Point3 => [(r+h)*Math.cos(a)-u*Math.sin(a),y,(r+h)*Math.sin(a)+u*Math.cos(a)]));
  const seam=model(),result=seam.loft({profiles,match:'index',material:'bronze'});if(result.status==='failed')throw result.error;
  barrel.append(seam);
 }
 attach('pressed-bell',barrel);
 for(const [i,y] of [5.40,7.74].entries()){
  const hoop=turning([[2.54,y-.15],[2.67,y-.15],[2.72,y-.105],[2.72,y-.045],[2.67,y-.023],[2.67,y+.026],[2.72,y+.051],[2.72,y+.112],[2.67,y+.15],[2.54,y+.15],[2.54,y-.15]],sides,'ivory');
  if(high)for(let n=0;n<32;n++){
   const a=n*Math.PI/16,bolt=model();bolt.cylinder({radiusTop:.067,radiusBottom:.074,height:.077,radialSegments:6,material:'steel'});
   bolt.rotate(sel.all(),'x',90);bolt.rotate(sel.all(),'y',90-a*180/Math.PI);
   hoop.append(bolt,{translate:[2.688*Math.cos(a),y,2.688*Math.sin(a)]});
  }
  attach('bolted-band-'+i,hoop);
 }
 attach('relief-seat',turning([[.07,10.54],[.73,10.54],[.79,10.62],[.79,10.79],[.53,10.84],[.43,11.17],[.70,11.22],[.74,11.33],[.68,11.42],[.31,11.53],[.07,11.53],[.07,10.54]],sides,'bronze'));
 return root;
}
export function bellModel(resolution: number): { readonly base: Model; readonly detail: Model } {
 const base=bell(false),detail=bell(true);
 for(const mesh of [base,detail]){mesh.orient(sel.all());mesh.markSharp(sel.edges.dihedral('>',45));}
 detail.uv.project({mode:'box',scale:1});base.assign(sel.all(),'atlas');base.uv.auto({resolution,padding:6,respectSharp:true});
 return {base,detail};
}
export const bellFingerprint={bellFinish,recipe:[turning,bell,bellModel,bellWeather].map(fn=>fn.toString()),version:1};

// The cream course carries the pressure-vessel registry. Its lower edge traps
// spray and its upper face exposes the top coat to rain running off the dome.
export function bellWeather(maps: Readonly<Record<string, TextureAsset>>, bounds: BakeBounds): void {
 const color=maps.baseColor!.data,orm=maps.ormh!.data,position=maps.position!.data,wear=maps.edgeWear!.data;
 const scale=bounds.max.map((v,i)=>(v-bounds.min[i]!)/255);
 const numerals=[['111','101','101','101','111'],['111','101','111','001','111']];
 function registryGlyph(stripe: boolean, row: number, column: number): boolean {
  return stripe&&row>=0&&row<5&&column>=0&&column<7&&column!==3&&numerals[column<3?0:1]![row]![column%4]==='1';
 }
 for(let i=0;i<color.length;i+=4){
  const pos=(c: 0 | 1 | 2)=>bounds.min[c]+position[i+c]!*scale[c]!;
  const x=pos(0),y=pos(1),z=pos(2),theta=Math.atan2(z,x),r=Math.hypot(x,z);
  if(r<1.12)continue;
  const stripe=y>6.02&&y<7.44,shoulder=y>8.55&&y<8.78;
  const horizontal=-Math.atan2(Math.sin(theta+2.94),Math.cos(theta+2.94))*2.58;
  const column=Math.floor((horizontal+.95)/.278),row=Math.floor((7.32-y)/.236);
  const glyph=registryGlyph(stripe,row,column);
  const noise=Math.imul(i>>>2,0x4d3f295b),grain=((noise^noise>>>11)>>>0)/4294967296;
  const run=Math.max(0,Math.cos(theta*55+.38*Math.sin(y*.7)))**7* (.28+.72*Math.max(0,Math.cos(theta*17+.82)));
  const scaleMark=stripe&&Math.abs(horizontal)>1.28&&Math.abs(horizontal)<2.27&&Math.cos(horizontal*17+y*3.2)>.28;
  const tint: readonly [number, number, number] | null=glyph?[51,62,62]:scaleMark?[185,121,57]:stripe?[201,199,168]:shoulder?[184,150,94]:null;
  const chip=Math.max(0,(wear[i]!/255-.56)*2)*grain;
  for(let c=0;c<3;c++){
   const paint=tint?tint[c]!:color[i+c]!*.95;
   color[i+c]=Math.max(0,Math.min(255,paint*(1-.13*run-.07*grain)+(152-paint)*chip*.43));
  }
  orm[i+1]=Math.max(65,Math.min(218,orm[i+1]!+(stripe?33:22)-22*run+grain*14));
  if(stripe)orm[i+2]=Math.min(orm[i+2]!,52);
 }
}
