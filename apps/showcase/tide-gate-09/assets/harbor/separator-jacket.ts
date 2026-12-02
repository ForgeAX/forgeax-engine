import {model,sel} from '@forgeax/engine/modeling';
import type {Model,ProjectOptions} from '@forgeax/engine/modeling';
import type {MeshAsset} from '@forgeax/engine/types';
import type {Kit,Mat3} from './kit.ts';
import {lettering} from './port-fittings.ts';

type Point2=[number,number];
type Point3=[number,number,number];

const tau=2*Math.PI;

function publish(part:Model,projection:ProjectOptions):MeshAsset{
 part.orient(sel.all());
 part.uv.project(projection);
 return part.toMesh({normals:{mode:'autoSmooth',angle:40}}).unwrap().mesh;
}

function spin(profile:readonly Point2[],segments:number,material:string):MeshAsset{
 const part=model();
 const op=part.revolve({points:profile,segments,material});
 if(op.status==='failed')throw op.error;
 return publish(part,{mode:'cylinder',axis:'y',scale:1.5});
}

// The service face points toward the crew door. Every face tool uses its
// local height and tangent so that the hatch and its hinge share a seating plane.
export function jacketedSeparator(k:Kit,x:number,y:number,z:number,h:number,r:number):void{
 const center:Point3=[x,y,z];
 const radiusAt=(angle:number,radius:number,height:number):Point3=>[x+Math.sin(angle)*radius,y+height,z-Math.cos(angle)*radius];
 const turn=(profile:readonly Point2[],m:string,n=40):void=>k.add(m,spin(profile,n,m),center);
 const headBase=h-.89;
 const side=r+.018;
 // A shallow dished head sits above the removable blanket. The narrower lower
 // skirt has four anchored pads, leaving the deck clear around the drain.
 turn([[.22*r,.18],[.52*r,.23],[.78*r,.36],[.95*r,.57],[r,.73],[r,headBase],
  [.993*r,headBase+.14],[.965*r,headBase+.29],[.90*r,headBase+.47],
  [.78*r,headBase+.64],[.61*r,headBase+.77],[.40*r,h-.045],[.24*r,h]],'separator-ceramic',56);
 turn([[.86*r,.01],[.89*r,.07],[.88*r,.16],[.82*r,.19],[.82*r,.48],[.89*r,.55]],'cabin-alloy');
 for(let j=0;j<4;j++){
  const a=(j+.42)*tau/4,foot=radiusAt(a,.86*r,.06),tip=radiusAt(a,1.02*r,.13);
  k.box('seam-metal',...foot,.37,.12,.62,[0,-a,0]);
  k.pipe('rail-brass',tip,[tip[0],tip[1]+.061,tip[2]],.061,.059,6);
 }
 // Forged lifting eyes have a real bore and a filleted foot that follows the
 // dished shoulder. An open eye also reads against the skylight from the quay.
 for(const angle of [-1.78,.88]){
  const eye=model(),ct=radiusAt(angle,.73*r,h-.17);
  const c=Math.cos(angle),s=Math.sin(angle);
  const contours:readonly Point2[]=[[.095,-.051],[.117,-.066],[.183,-.052],[.196,-.031],
   [.196,.031],[.183,.052],[.117,.066],[.095,.051]];
  const rings:Point3[][]=contours.map(([radius,thick])=>Array.from({length:28},(_,j):Point3=>{
   const t=tau*j/28,down=Math.min(0,Math.sin(t)),u=radius*Math.cos(t)*(1-.21*down);
   const v=radius*Math.sin(t)+(radius>.15?.12:0)*down;
   return [ct[0]+c*u+s*thick,ct[1]+v,ct[2]+s*u-c*thick];
  }));
  const op=eye.loft({profiles:rings,match:'index',closed:true,material:'cabin-alloy',sharpAngle:40});
  if(op.status==='failed')throw op.error;
  k.add('cabin-alloy',publish(eye,{mode:'box',scale:1}),[0,0,0]);
 }
 const beltY=h*.50;
 for(const b of [.70,beltY,headBase]){
  turn([[r-.018,b-.075],[r+.032,b-.074],[r+.063,b-.048],[r+.069,b+.043],
   [r+.05,b+.068],[r+.009,b+.077]],'cabin-alloy');
 }
 // Rolled seams stop against the bands. The shell uses a staggered course
 // to keep a removable upper panel independent of the manway.
 for(let j=0;j<8;j++){
  for(const [a,lo,hi] of [[tau*j/8+.24,.75,beltY-.073],[tau*(j+.5)/8+.24,beltY+.07,headBase-.075]] as const){
   const section=(b:number):Point3[]=>([
    [-.018,side-.018],[-.017,side+.012],[-.006,side+.025],[.006,side+.025],[.013,side+.003],[.016,side-.018]
   ] as readonly Point2[]).map(([offset,d])=>radiusAt(a+offset/r,d,b));
   const p=model(),op=p.loft({profiles:[section(lo),section(hi)],caps:true,match:'index',material:'separator-ceramic'});
   if(op.status==='failed')throw op.error;
   k.add('separator-ceramic',publish(p,{mode:'box',scale:1}),[0,0,0]);
  }
 }
 // The machined flange and hatch cover are distinct forgings. The blind is
 // hinged to the left of the bolt circle so it can be swung clear for cleaning.
 const a=-.77,radial:Point3=[Math.sin(a),0,-Math.cos(a)],tangent:Point3=[Math.cos(a),0,Math.sin(a)];
 const face=(t:number,v:number,d:number):Point3=>[x+radial[0]*(r+d)+tangent[0]*t,y+v,z+radial[2]*(r+d)+tangent[2]*t];
 const frame:Mat3=[tangent[0],radial[0],0,0,0,1,tangent[2],radial[2],0];
 const mount=(profile:readonly Point2[],m:string,d:number,v:number,n=40):void=>k.add(m,spin(profile,n,m),face(0,v,d),[1,1,1],frame);
 const mid=h*.66;
 mount([[.22,-.17],[.31,-.15],[.33,.034],[.366,.062],[.411,.082],[.427,.11],[.427,.166],[.409,.18]],'marine-enamel',0,mid);
 mount([[.32,0],[.413,.001],[.413,.024],[.32,.027]],'rubber',.179,mid);
 mount([[.318,.004],[.405,.004],[.422,.023],[.42,.071],[.391,.09],[.33,.105],[.275,.141],[.16,.160],[.001,.165]],'cabin-alloy',.201,mid);
 const washer=spin([[.024,.001],[.052,.001],[.055,.005],[.052,.014],[.024,.014]],12,'metal');
 const head=spin([[.001,.005],[.041,.005],[.047,.016],[.047,.043],[.037,.053],[.001,.053]],6,'rail-brass');
 for(let j=0;j<8;j++){
  const phi=(j+.5)*tau/8,p=face(.358*Math.cos(phi),mid+.358*Math.sin(phi),.294);
  k.add('metal',washer,p,[1,1,1],frame);k.add('rail-brass',head,p,[1,1,1],frame);
 }
 for(const dy of [-.19,.19]){
  k.pipe('cabin-alloy',face(-.27,mid+dy,.24),face(-.48,mid+dy,.222),.065,.067,10);
  k.pipe('rail-brass',face(-.47,mid+dy-.075,.222),face(-.47,mid+dy+.075,.222),.078,.078,14);
 }
 k.pipe('metal',face(-.47,mid-.29,.222),face(-.47,mid+.29,.222),.036,.036,12);
 // The enamelled identification plate follows the service face. Its feet
 // reach the curved jacket while the face remains flat for legible lettering.
 const tagY=beltY-.49,tagW=.90,tagH=.38;
 const tag=(width:number,height:number,d:number,bevel:number):Point3[]=>([
  [-width/2+bevel,-height/2],[width/2-bevel,-height/2],[width/2,-height/2+bevel],
  [width/2,height/2-bevel],[width/2-bevel,height/2],[-width/2+bevel,height/2],[-width/2,height/2-bevel],[-width/2,-height/2+bevel]
 ] as readonly Point2[]).map(([t,v])=>face(t,tagY+v,d));
 const plate=model(),op=plate.loft({profiles:[tag(tagW-.03,tagH-.03,-.12,.037),tag(tagW,tagH,.028,.05),tag(tagW-.014,tagH-.014,.044,.05)],caps:true,match:'index',material:'marine-enamel'});
 if(op.status==='failed')throw op.error;
 k.add('marine-enamel',publish(plate,{mode:'box',scale:1}),[0,0,0]);
 lettering(k,'S-02',...face(.015,tagY-.114,.047),.225,'porcelain',Math.PI-a);
 for(const t of [-.391,.391])k.pipe('rail-brass',face(t,tagY,.044),face(t,tagY,.059),.023,.021,8);
 // The differential level gauge sits beside the hatch on its own two process
 // connections. Its slotted protective channel leaves the fluid visible.
 const ga=-.10,root=(v:number):Point3=>radiusAt(ga,r-.035,v),arm=(v:number,off=0):Point3=>radiusAt(ga,r+.17+off,v);
 const low=.87,high=headBase-.16;
 for(const v of [low,high]){
  k.pipe('rail-brass',root(v),arm(v),.105,.089,16);
  k.pipe('cabin-alloy',arm(v-.081),arm(v+.081),.12,.12,12);
 }
 k.pipe('cabin-alloy',arm(low,-.045),arm(high,-.045),.078,.078,20);
 k.pipe('lantern-glaze',arm(low,.026),arm(high,.026),.052,.052,16);
 k.pipe('verdigris',arm(low,.067),arm(low+.53*(high-low),.067),.030,.030,12);
 const scaleAt=(v:number,t:number):Point3=>{const p=arm(v,.013);return [p[0]+Math.cos(ga)*t,p[1],p[2]+Math.sin(ga)*t];};
 k.pipe('rail-brass',scaleAt(low,-.098),scaleAt(high,-.098),.022,.022,8);
 for(let i=0;i<=16;i++){const v=low+(high-low)*i/16;k.pipe('porcelain',scaleAt(v,-.117),scaleAt(v,i%4?-.087:-.055),.009,.009,6);}
 turn([[.13,h-.02],[.31,h-.02],[.33,h+.022],[.327,h+.078],[.264,h+.097],[.235,h+.13],[.22,h+.48],[.28,h+.52],[.29,h+.59],[.22,h+.615],[.215,h+.71]],'rail-brass',36);
}
