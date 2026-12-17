import {model,sel} from '@forgeax/engine/modeling';
import type {MeshAsset} from '@forgeax/engine/types';
import type {Kit, Vec3} from './kit.ts';
import {lettering} from './port-fittings.ts';
const pi=Math.PI;
const castings=new Map<string, MeshAsset>();
function casting(k: Kit, mat: string, pos: Vec3, size: [number, number, number], radius: number): void {
 const key=[...size,radius].join('/');
 let mesh=castings.get(key);
 if(!mesh){
  const part=model();part.box({size,tag:'casting'});part.bevel(sel.edges.all(),{width:radius,segments:3,label:'machined-radius'});
  part.uv.project({mode:'box',scale:1});mesh=part.toMesh({normals:{mode:'weighted'}}).unwrap().mesh;castings.set(key,mesh);
 }
 k.add(mat,mesh,pos);
}
function wheel(k: Kit, x: number, y: number, z: number, s: number): void {
 k.pipe('tread',[x-.135,y,z],[x+.135,y,z],.274);
 for(let j=0;j<18;j++){
  const a=2*pi*j/18;
  k.box('rubber',x,y+.275*Math.cos(a),z+.275*Math.sin(a),.267,.037,.066,[a,0,0]);
 }
 const xx=x+s*.138;
 k.pipe('metal',[xx,y,z],[xx+s*.017,y,z],.187);k.pipe('navy',[xx+s*.018,y,z],[xx+s*.037,y,z],.126);
 for(let n=0;n<5;n++){
  const a=n*pi*.4;k.pipe('bronze',[xx+s*.016,y+.153*Math.cos(a),z+.153*Math.sin(a)],[xx+s*.04,y+.153*Math.cos(a),z+.153*Math.sin(a)],.018);
 }
}
function crate(k: Kit, x: number, z: number, color: string, number: string): void {
 casting(k,color,[x,1.03,z],[1.03,.68,.72],.054);
 casting(k,'navy',[x,1.39,z],[1.065,.082,.755],.024);
 for(const side of [-1,1]){
  const xx=x+side*.386;
  k.box('rubber',xx,1.034,z,.053,.72,.761);
  k.box('bronze',xx,1.426,z,.053,.014,.748);
  for(const zz of [z-.391,z+.391])k.box('metal',xx,1.23,zz,.115,.13,.041);
 }
 k.box('liner',x,1.046,z+.38,.54,.268,.027);
 lettering(k,number,x,.997,z+.398,.104,'navy');
}
export function baggageRobot(k: Kit): void {
 casting(k,'navy',[0,.486,0],[1.74,.34,2.72],.115);
 casting(k,'shell',[0,.675,0],[1.85,.162,2.85],.063);
 for(const side of [-1,1]){
  for(const z of [-.87,0,.87])wheel(k,side*.821,.29,z,side);
  k.pipe('bronze',[side*.923,.602,-1.17],[side*.923,.602,1.17],.047);
  for(const z of [-1.21,1.21])casting(k,'ochre',[side*.75,.635,z],[.31,.185,.32],.075);
 }
 crate(k,-.12,-.84,'shell','A17');crate(k,-.12,.04,'navy','B02');
 for(const xx of [-.50,.50]){
  k.pipe('metal',[xx,.76,.97],[xx,1.34,.87],.061);
  k.pipe('navy',[xx,1.27,.88],[xx,1.60,.84],.077);
 }
 casting(k,'ochre',[0,1.54,.86],[1.17,.19,.26],.062);
 k.box('optic',0,1.535,1.012,.96,.106,.054);
 for(const xx of [-.372,-.22,.22,.372])k.ell('ice',xx,1.55,1.046,.028,.029,.014);
 for(let i=0;i<8;i++)k.box('rubber',-.62+i*.18,.502,1.36,.095,.062,.022);
 k.pipe('navy',[.60,.76,-.61],[.60,1.51,-.61],.047);k.ell('signal',.60,1.535,-.61,.065,.059,.065);
}
