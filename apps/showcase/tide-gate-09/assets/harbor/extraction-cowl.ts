import {model,sel} from '@forgeax/engine/modeling';
import type {Kit, Vec3} from './kit.ts';

type Point3 = [number, number, number];
type CowlFrame = readonly [number, number, number, number, number];

// Roll the rectangular throat outwards. The terminal lip lies almost in a
// vertical plane, so spray cannot fall directly into the extraction shaft.
export function extractionCowl(k: Kit, roof: (u: number, v: number) => Vec3): void {
 const center=roof(.54,.5),steps=32;
 const frames: readonly CowlFrame[]=[[-.02,0,0,2.57,1.38],[.16,0,0,2.57,1.38],[.28,.03,.06,2.49,1.32],
  [.76,.18,.27,2.25,1.27],[1.31,.51,.56,1.94,1.22],[1.72,1.02,.89,1.61,1.19],
  [1.90,1.56,1.18,1.38,1.16],[1.99,2.10,1.39,1.29,1.18]];
 function point(frame: CowlFrame, i: number, offset = 0): Point3 {
  const [lift,shift,pitch,w,d]=frame,a=i*2*Math.PI/steps,c=Math.cos(a),s=Math.sin(a);
  const x=Math.sign(c)*Math.abs(c)**.58*(w+offset),z=Math.sign(s)*Math.abs(s)**.70*(d+offset);
  return [center[0]+shift+x*Math.cos(pitch),center[1]+lift-x*Math.sin(pitch)+z*.285*(1-pitch/1.4),center[2]+z];
 }
 function surface(mat: string, rings: readonly (readonly Point3[])[]): void {
  const m=model();const op=m.loft({profiles:rings,segments:1,match:'index',closed:true,material:'sheet'});
  if(op.status==='failed')throw op.error;
  m.orient(sel.all());m.uv.project({mode:'box',scale:1.2});k.add(mat,m.toMesh({normals:{mode:'autoSmooth',angle:54}}).unwrap().mesh,[0,0,0]);
 }
 const ring=(f: CowlFrame, offset = 0): Point3[] => Array.from({length:steps},(_,i)=>point(f,i,offset));
 // Outer and inner wall meet at turned lips around both open ends.
 surface('seam-metal',[...frames.map(f=>ring(f)),...[...frames].reverse().map((f,i)=>ring(f,-.069).map(([x,y,z]): Point3 => [x-(i===0?.042:0),y+(i===frames.length-1?.036:0),z]))]);
 for(const j of [0,2,5,7]){
  const f=frames[j]!,coords=ring(f,.021);
  for(let i=0;i<steps;i++)k.pipe(j===7?'bronze':'verdigris',coords[i]!,coords[(i+1)%steps]!,j===7?.073:.051);
 }
 for(let i=2;i<steps;i+=4){
  for(let j=1;j<frames.length;j++)k.pipe('metal',point(frames[j-1]!,i,.016),point(frames[j]!,i,.016),.021);
 }
 // Behind the louver blades the lit hub gives the duct a readable depth.
 const f=frames.at(-1)!,cx=center[0]+f[1],cy=center[1]+f[0],cz=center[2];
 for(let n=-3;n<=3;n++){
  const y=cy+n*.282,depth=1.11*Math.sqrt(1-(n/4.45)**2);
  k.box('verdigris',cx-.23,y,cz,.39,.065,depth*2,[0,0,.35]);
  k.pipe('bronze',[cx-.04,y+.065,cz-depth],[cx-.04,y+.065,cz+depth],.022);
 }
 k.pipe('rubber',[cx-.82,cy,cz],[cx-.42,cy,cz],.30,.24);
 k.pipe('amber',[cx-.45,cy,cz],[cx-.42,cy,cz],.106);
 for(const side of [-1,1]){
  k.pipe('metal',roof(.68,.5+side*.33),[cx-.35,cy-.33,cz+side*.99],.091);
 }
}
