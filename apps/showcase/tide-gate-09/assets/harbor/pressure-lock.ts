import {model,sel} from '@forgeax/engine/modeling';
import type {Kit} from './kit.ts';
import {bentRail} from './rail-fittings.ts';

type Vec2 = readonly [number, number];
type Vec3 = readonly [number, number, number];

// Lateral distance, level and depth are measured from the face of the door.
// The hinges carry the weight. The wheel drives the two header/sill dogs.
export function pressureLock(
 k: Kit,
 at: (side: number, height: number, projection: number) => Vec3,
 yaw: number,
): void{
 const p=(side: number,height: number,projection: number): Vec3=>at(side,height,-projection);
 function plate(mat: string,x: number,h: number,contour: readonly Vec2[],levels: readonly Vec2[]): void{
  const tool=model();
  const profiles=levels.map(([z,scale])=>contour.map(([dx,dy]): [number, number, number]=>[dx*scale,dy*scale,z]));
  const op=tool.loft({profiles,segments:1,match:'index',material:'casting'});
  if(op.status==='failed')throw op.error;
  tool.orient(sel.all());tool.markSharp(sel.edges.dihedral('>',40));tool.uv.project({mode:'box',scale:.45});
  k.add(mat,tool.toMesh({normals:{mode:'autoSmooth',angle:40}}).unwrap().mesh,p(x,h,0),[1,1,1],[0,yaw,0]);
 }
 function rod(mat: string,a: Vec3,b: Vec3,r: number,t=r): void{k.pipe(mat,p(...a),p(...b),r,t);}
 function stud(x: number,h: number,z: number,r=.016): void{
  rod('tread',[x,h,z-.006],[x,h,z+.003],r*1.38);
  rod('bronze',[x,h,z+.002],[x,h,z+.018],r);
 }
 const seal: readonly Vec2[]=[[-.40,4.54],[-.85,4.54],[-.85,6.48],[-.71,6.64],[.71,6.64],[.85,6.48],[.85,4.54],[-.33,4.54]];
 bentRail(k,seal.map(([x,h])=>p(x,h,-.019)),.021,.038,'rubber');
 rod('rubber',[-.40,4.54,-.019],[-.33,4.54,-.019],.021);
 rod('rubber',[-.015,4.54,-.018],[-.015,6.66,-.018],.019);
 const astragal: readonly Vec2[]=[[-.024,-1.055],[.014,-1.055],[.033,-1.02],[.033,1.02],[.01,1.05],[-.024,1.05]];
 plate('verdigris',.006,5.60,astragal,[[-.043,1],[.002,1],[.012,.985]]);
 for(const side of [-1,1]){
  for(const h of [4.89,6.32]){
   const hingeX=side*.831;
   const strap: readonly Vec2[]=[[-.02,-.077],[.083,-.097],[.138,-.068],[.34,-.036],[.374,-.010],[.369,.021],[.327,.049],[.128,.071],[.080,.103],[-.02,.079]];
   plate('verdigris',hingeX,h,strap.map(([x,y]): Vec2=>[-side*x,y]),[[-.041,1],[.020,1],[.037,.92]]);
   plate('metal',side*.921,h,[[-.071,-.154],[.054,-.154],[.071,-.127],[.071,.124],[.048,.155],[-.068,.155]],[[-.026,.95],[.048,1],[.065,.91]]);
   for(const dh of [-.116,.116])stud(side*.935,h+dh,.067);
   rod('metal',[hingeX,h-.172,.077],[hingeX,h+.172,.077],.027);
   for(const [a,b,mat] of [[-.15,-.076,'bronze'],[-.067,.067,'verdigris'],[.076,.15,'bronze']] as const){
    rod(mat,[hingeX,h+a,.077],[hingeX,h+b,.077],.048);
    rod(mat,[hingeX,h+(a+b)/2,.077],[hingeX+side*(a>0||b<0?.069:-.082),h+(a+b)/2,.016],.040);
   }
   for(const dx of [.078,.279])stud(hingeX-side*dx,h,.038);
  }
  // Reverse-pressed arrow ribs give the thin lower panels bending stiffness.
  for(const h of [4.67,6.51]){
   plate('verdigris',side*.44,h,[[-.309,-.039],[-.12,-.017],[.22,.063],[.31,.075],[.29,.038],[.081,-.015],[-.255,-.067]], [[-.044,1],[-.007,1],[.004,.88]]);
  }
 }
 const x=-.270,h=5.29;
 const gearbox: readonly Vec2[]=[[-.172,-.092],[-.12,-.143],[.093,-.143],[.151,-.101],[.20,-.074],[.211,.059],[.14,.097],[.092,.141],[-.11,.141],[-.166,.092]];
 plate('rubber',x,h,gearbox,[[-.044,1.035],[-.013,1.035]]);
 plate('verdigris',x,h,gearbox,[[-.016,1],[.066,1],[.093,.86]]);
 for(const dx of [-.126,.125])for(const dh of [-.074,.074])stud(x+dx,h+dh,.087);
 // The baked keyed spindle and dished handwheel mate to this gearbox face.
 // Linkage slides on the active leaf. Keepers are separately anchored on the frame.
 const line=-.093;
 for(const s of [-1,1]){
  const end=s<0?4.59:6.60;
  rod('metal',[line,h+s*.10,.049],[line,end,.049],.020);
  for(const y of [h+s*.23,end-s*.13]){
   for(const dx of [-.04,.04])stud(line+dx,y,-.006,.012);
   bentRail(k,[p(line-.044,y,-.025),p(line-.035,y,.065),p(line+.036,y,.065),p(line+.045,y,-.025)],.011,.019,'bronze');
  }
  plate('metal',line,end,[[-.038,-.055],[.023,-.068],[.141,-.003],[.144,.039],[.104,.052],[-.030,.026]],[[.037,1],[.074,1],[.081,.91]]);
  stud(line,end,.082);
  const keeper=p(line+.14,end+.006,.026);
  k.box('bronze',...keeper,.072,.129,.116,[0,yaw,0]);
 }
}
