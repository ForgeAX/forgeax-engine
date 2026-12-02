import {model,sel} from '@forgeax/engine/modeling';
import type {Model} from '@forgeax/engine/modeling';

type Point2=[number,number];
type Point3=[number,number,number];

const axis:Point3=[0,0,0];
function outwardLoop(profile:readonly Point2[]):readonly Point2[]{
 const n=profile.length;
 if(n<4||profile[0][0]!==profile[n-1][0]||profile[0][1]!==profile[n-1][1])return profile;
 let area=0;
 for(let i=0;i+1<n;i++)area+=profile[i][0]*profile[i+1][1]-profile[i+1][0]*profile[i][1];
 return area<0?[...profile].reverse():profile;
}
function turned(profile:readonly Point2[],segments:number,material:string):Model{
 const m=model(),op=m.revolve({points:outwardLoop(profile),segments,material});
 if(op.status==='failed')throw op.error;
 m.rotate(sel.all(),'x',90);return m;
}
function pin(r:number,depth:number,segments:number,material:string):Model{
 const m=model();m.cylinder({radiusTop:r,radiusBottom:r*1.02,height:depth,radialSegments:segments,material});
 m.rotate(sel.all(),'x',90);return m;
}
function rib(angle:number):Model{
 const m=model(),rings:Point3[][]=[];
 const c=Math.cos(angle),s=Math.sin(angle);
 for(const [r,w,z] of [[.27,.116,.089],[.40,.129,.11],[.49,.102,.084],[.85,.079,.061],[1.22,.082,.069],[1.39,.127,.097],[1.48,.137,.113]] as const){
  const sweep=.13*Math.sin((r-.27)*2.42);
  const section:readonly Point2[]=[[-w*.77,-z],[-w,-z*.69],[-w*.68,z*.13],[-w*.78,z*.69],[-w*.52,z],[w*.52,z],[w*.78,z*.69],[w*.68,z*.13],[w,-z*.69],[w*.77,-z]];
  rings.push(section.map(([u,h]):Point3=>[(r*c-(u+sweep)*s),(r*s+(u+sweep)*c),h]));
 }
 const op=m.loft({profiles:rings,segments:1,match:'index',material:'enamel'});if(op.status==='failed')throw op.error;

 return m;
}
function wheel(high:boolean):Model{
 const root=model(),attach=(name:string,m:Model,pos:Point3=axis)=>root.append(m,{translate:pos,tag:'bake:'+name});
 const rim:readonly Point2[]=[[1.37,-.127],[1.45,-.171],[1.57,-.171],[1.61,-.147],[1.61,-.110],[1.547,-.077],[1.53,-.042],[1.544,-.016],[1.58,.008],[1.58,.027],[1.544,.053],[1.53,.085],[1.55,.111],[1.61,.136],[1.61,.170],[1.58,.188],[1.44,.188],[1.37,.137],[1.338,.085],[1.338,-.079],[1.37,-.127]];
 const rimModel=turned(rim,high?128:48,'bronze');
 if(high){
  for(const z of [-.154,.154])rimModel.append(turned([[1.51,z],[1.52,z+.008],[1.53,z],[1.52,z-.009],[1.51,z]],112,'steel'));
  for(let j=0;j<36;j++){
   const a=j*Math.PI/18,r=1.44;
   rimModel.append(pin(.023,.020,6,'recess'),{translate:[r*Math.cos(a),r*Math.sin(a),.174]});
  }
 }
 attach('double-rope-rim',rimModel);
 for(let j=0;j<7;j++){
  const a=(j+.14)*Math.PI*2/7,m=rib(a);
  if(high)for(const r of [.41,1.35]){
   const t=.13*Math.sin((r-.27)*2.42);
   const at:Point3=[r*Math.cos(a)-t*Math.sin(a),r*Math.sin(a)+t*Math.cos(a),.112];
   m.append(pin(.041,.021,12,'bronze'),{translate:at});m.append(pin(.025,.024,6,'steel'),{translate:[at[0],at[1],.127]});
  }
  attach('spoke-'+j,m);
 }
 const hub=turned([[.084,-.20],[.19,-.20],[.26,-.15],[.34,-.12],[.35,-.07],[.35,.065],[.325,.095],[.30,.146],[.26,.18],[.20,.19],[.19,.26],[.135,.28],[.094,.27],[.084,.24],[.084,-.20]],high?80:32,'ivory');
 for(let i=0;i<7;i++){
  const a=i*2*Math.PI/7,r=.238;
  const pos:Point3=[r*Math.cos(a),r*Math.sin(a),.184];
  const stud=pin(.033,.031,high?12:6,'bronze');
  if(high)stud.append(pin(.020,.024,6,'steel'),{translate:[0,0,.022]});
  attach('bearing-stud-'+i,stud,pos);
 }
 attach('bearing',hub);
 return root;
}
export function sheaveModel(resolution:number):{base:Model;detail:Model}{
 const base=wheel(false),detail=wheel(true);
 for(const m of [base,detail]){m.orient(sel.all());m.markSharp(sel.edges.dihedral('>',43));}
 detail.uv.project({mode:'box',scale:.75});base.assign(sel.all(),'atlas');base.uv.auto({resolution,padding:6,respectSharp:true});return {base,detail};
}
export const sheaveFingerprint:readonly string[]=[turned,pin,rib,wheel,sheaveModel].map(f=>f.toString());
