import {model,sel} from '@forgeax/engine/modeling';
import {type Kit, patch, type Vec3} from './kit.ts';
import {growingRaft} from './nursery-plug.ts';
import {nurseryPlant} from './nursery-plant.ts';

type Point3 = [number, number, number];
type PointFn = (u: number, y: number, d: number) => Vec3;

// A wall-hung hydroponic propagation case feeds the sampling counter. The
// front sash parks on the right so the operator can lift out the seed trays.
export function cultureCase(k: Kit, p: PointFn): void {
 const origin=p(.265,1.04,-5.92),east=p(.365,1.04,-5.92);
 const dx=east[0]-origin[0],dz=east[2]-origin[2],length=Math.hypot(dx,dz),cs=dx/length,sn=dz/length;
 const at=(x: number, y: number, z: number): Point3 => [origin[0]+cs*x-sn*z,origin[1]+y,origin[2]+sn*x+cs*z];
 const facing=(x: number, y: number, z: number): Point3 => [cs*x-sn*z,y,sn*x+cs*z];
 const pipe=(mat: string, a: Vec3, b: Vec3, r: number, end = r, n = 12): void => k.pipe(mat,at(...a),at(...b),r,end,n);
 function folded(mat: string, profiles: readonly (readonly Vec3[])[], tile = .7): void {
  const sheet=model(),op=sheet.loft({profiles:profiles.map(loop=>loop.map(v=>at(...v))),segments:1,match:'index',material:'pressing'});
  if(op.status==='failed')throw op.error;
  sheet.orient(sel.all());sheet.markSharp(sel.edges.dihedral('>',43));sheet.uv.project({mode:'box',scale:tile});
  k.add(mat,sheet.toMesh({normals:{mode:'autoSmooth',angle:43}}).unwrap().mesh,[0,0,0],[1,1,1],undefined,tile);
 }
 const hoodProfile=(x: number): Point3[] => [[x,1.39,-.32],[x,1.61,-.31],[x,1.68,-.19],[x,1.66,.28],[x,1.57,.50],[x,1.46,.52],[x,1.43,.46],[x,1.51,.27],[x,1.50,-.20]];
 folded('cabin-coating',[-1.61,-1.42,1.23,1.52].map(hoodProfile));
 const sideProfile=(x: number): Point3[] => [[x,.07,-.31],[x,.07,.45],[x,.15,.48],[x,.18,.37],[x,1.39,.31],[x,1.51,.23],[x,1.52,-.27]];
 for(const side of [-1,1]){
  folded('cabin-alloy',[sideProfile(side*1.49),sideProfile(side*1.56)]);
  for(const h of [.35,1.17])pipe('bronze',[side*1.53,h,-.24],[side*1.53,h,-.45],.054,.077);
 }
 // A stepped, drainable sill seats the three removable growing troughs.
 const sill=(x: number): Point3[] => [[x,.02,-.28],[x,.02,.40],[x,.08,.53],[x,.17,.55],[x,.205,.48],[x,.146,.37],[x,.12,-.27]];
 folded('cabin-coating',[-1.56,-1.30,1.30,1.55].map(sill));
 pipe('rail-brass',[-1.49,.165,.474],[1.49,.165,.474],.024);
 const backing=patch(1,1,(u,v): readonly [Vec3, Vec3] => [at(-1.50+3*u,.14+1.39*v,-.285),facing(0,0,1)]);
 k.add('grip-rubber',backing,[0,0,0],[1,1,1],undefined,1.17);
 pipe('metal',[-1.42,1.485,.126],[1.39,1.485,.126],.044);
 pipe('satin-lens',[-1.40,1.452,.158],[1.36,1.452,.158],.030);
 pipe('rail-brass',[-1.44,1.43,-.10],[1.40,1.43,-.10],.029);
 pipe('rubber',[-1.44,.13,-.10],[-1.44,1.43,-.10],.028);
 pipe('metal',[-1.44,.13,-.10],[-1.28,.13,.05],.031);
 for(const x of [-1.33,.24,1.36]){
  pipe('rubber',[x,1.43,-.10],[x,1.23,-.10],.020);
  pipe('bronze',[x,1.233,-.10],[x,1.19,-.10],.031,.045);
 }
 const trough=(x: number, half: number, pots: readonly (readonly [number, number])[]): void => {
  const end=(y: number): Point3[] => ([[-.89,-.77],[.87,-.77],[1,-.51],[1,.67],[.87,.90],[-.88,.90],[-1,.64],[-1,-.53]] as const).map(([u,v]): Point3 => [x+u*half,y,.09+v*.29]);
  folded('pressure-enamel',[end(.177),end(.238),end(.265)],.55);
  growingRaft(k,at,facing,x,pots);
  pipe('bronze',[x-.095,.253,.373],[x+.095,.253,.373],.019);
 };
 for(const [index,x] of [-.98,.02,1.01].entries()){
  const pots: [number, number][]=Array.from({length:7},(_,j): [number, number] => [
   x+(j<4?j-1.5:j-5)*.207+.014*Math.sin(j*3.1+index),
   (j<4?-.019:.204)+.012*Math.sin(j+2*index),
  ]);
  trough(x,.467,pots);
  for(const [j,[px,pz]] of pots.entries()){
   nurseryPlant(k,at,facing,px,pz,.61+.37*index+.18*Math.sin(2.6*j+index),index*7+j);
  }
 }
 // The closed leaf has a slim metal edge and pull. Its guide continues
 // across the open side. The dark gasket separates it from the cabinet body.
 const sash=patch(1,1,(u,v): readonly [Vec3, Vec3] => [at(.23+u*1.20,.22+v*1.16,.413-.047*v),facing(0,.04,1)]);
 k.add('glass',sash,[0,0,0]);
 for(const x of [.23,1.43])pipe('metal',[x,.213,.414],[x,1.385,.366],.022);
 for(const [y,z] of [[.217,.414],[1.38,.366]] as const)pipe('metal',[.23,y,z],[1.43,y,z],.020);
 for(const y of [.67,.86])pipe('bronze',[.32,y,.395],[.32,y,.46],.018);
 pipe('rubber',[.32,.67,.46],[.32,.86,.46],.024);
 // Two supply lines terminate at the manifold underneath the trays.
 for(const x of [-1.28,-1.09]){
  pipe('metal',[x,-.29,-.49],[x,-.29,.05],.039);
  pipe('cabin-alloy',[x,-.29,.05],[x,.14,.05],.044);
  pipe('bronze',[x,-.020,.05],[x,.043,.05],.064,.064,8);
 }
}
