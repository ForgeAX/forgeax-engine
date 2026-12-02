import {lettering} from './port-fittings.ts';
import {model,sel} from '@forgeax/engine/modeling';
import type {Kit, Vec3} from './kit.ts';

type Point3 = [number, number, number];
type ProofLight = readonly [Vec3, Vec3, Vec3, number, number, number, number];

const z0=26.9;
function casting(k: Kit, name: string, profiles: readonly (readonly Point3[])[], tile = 1): void {
 const form=model(),op=form.loft({profiles,match:'index',segments:1,material:'body'});
 if(op.status==='failed')throw op.error;
 form.orient(sel.all());form.markSharp(sel.edges.dihedral('>',35));form.uv.project({mode:'box',scale:tile});
 k.add(name,form.toMesh({normals:{mode:'autoSmooth',angle:35}}).unwrap().mesh,[0,0,0],[1,1,1],undefined,tile);
}
function bowedFrame(k: Kit, x: number): void {
 const levels: readonly (readonly [number, number, number])[]=[[0,.79,.38],[.15,.78,.36],[.26,.58,.27],[.53,.54,.19],[1.2,.34,.22],[1.48,.27,.21],[1.55,.20,.16]];
 const ring=([y,w,d]: readonly [number, number, number]): Point3[] => ([[-d,-w+.10],[-d+.07,-w],[d-.07,-w],[d,-w+.10],[d,w-.10],[d-.07,w],[-d+.07,w],[-d,w-.10]] as const).map(([dx,dz]): Point3 => [x+dx,y,z0+dz]);
 casting(k,'pressure-enamel',levels.map(ring),1.31);
 for(const side of [-1,1]){
  const shoe: Point3[][]=([[.012,.77,.39],[.083,.765,.386],[.11,.71,.36]] as const).map(([y,w,d]): Point3[] => [[x-d,y,z0+side*(w-.17)],[x+d,y,z0+side*(w-.17)],[x+d,y,z0+side*w],[x-d,y,z0+side*w]]);
  casting(k,'marine-enamel',shoe,.55);
 }
 for(const side of [-1,1]){
  const z=z0+.62*side;k.pipe('metal',[x,.17,z],[x,.25,z],.096,.085,6);
  k.pipe('rubber',[x,.26,z],[x,.33,z],.050,.050,6);
 }
}
export function cableProofBay(k: Kit): void {
 // The winch feeds the tensile test bed behind the open quay aisle. The
 // opposing grips share an axis and the actuator returns into its rear cradle.
 const a=-14.07,b=-12.10,h=1.32;
 k.pipe('bronze',[-11.71,6.86,26.75],[-11.71,4.33,26.75],.031);
 k.pipe('verdigris',[-11.71,4.33,26.75],[-11.71,4.15,26.75],.09,.22,12);
 k.pipe('ice',[-11.71,4.15,26.75],[-11.71,4.12,26.75],.20,.18,12);
 for(const x of [a,b])bowedFrame(k,x);
 for(const s of [-1,1]){
  const z=z0+s*.415;k.pipe('metal',[a-.58,.57,z],[b+.57,.57,z],.071,.071,10);
 }
 const rod=(from: number, to: number, r: number, mat: string, tip = r): void => k.pipe(mat,[from,h,z0],[to,h,z0],r,tip,16);
 rod(a-1.04,a-.17,.29,'pressure-enamel');rod(a-.18,a-.035,.35,'bronze');
 rod(a+.012,a+.53,.17,'metal');rod(a+.49,a+.69,.255,'ochre',.127);
 rod(b-.48,b-.23,.135,'bronze',.27);rod(b-.23,b+.21,.27,'seam-metal');rod(b+.19,b+.225,.285,'rubber');
 const capProfile: readonly (readonly [number, number])[]=[[0,.206],[.21,.206],[.268,.211],[.303,.226],[.311,.252],[.312,.295],[.305,.319],[.285,.331],[.205,.331],[.183,.312],[.161,.311],[.135,.335],[.112,.349],[0,.349]];
 const cap=model(),op=cap.revolve({points:capProfile,segments:48,material:'cap'});
 if(op.status==='failed')throw op.error;
 cap.orient(sel.all());cap.uv.project({mode:'cylinder',axis:'y',scale:1});
 k.add('seam-metal',cap.toMesh({normals:{mode:'autoSmooth',angle:46}}).unwrap().mesh,[b,h,z0],[1,1,1],[0,0,-Math.PI/2],.64);
 for(let j=0;j<8;j++){
  const rad=.244,angle=(j+.5)*Math.PI/4,y=h+rad*Math.sin(angle),z=z0+rad*Math.cos(angle);
  k.pipe('rubber',[b+.323,y,z],[b+.339,y,z],.037,.037,16);
  k.pipe('bronze',[b+.339,y,z],[b+.367,y,z],.030,.028,6);
 }
 k.pipe('bronze',[b+.349,h,z0],[b+.369,h,z0],.081,.072,6);
 k.box('rubber',b+.370,h,z0,.004,.012,.077,[.48,0,0]);
 rod(a+.69,b-.48,.042,'hawser');
 for(let j=0;j<5;j++)rod(a-.86+j*.13,a-.83+j*.13,.307,'verdigris');
 // The indicator faces the quay. A hood protects the calibrated load arc.
 const x=b+.34,y=1.77,z=z0+.16;
 k.pipe('bronze',[x-.26,1.18,z],[x-.18,y,z],.086);
 k.pipe('seam-metal',[x-.28,y,z],[x,y,z],.315,.345,22);
 k.pipe('porcelain',[x+.003,y,z],[x+.023,y,z],.30,.30,24);
 for(let i=0;i<13;i++){
  const a=-.64+i*.356,at=(r: number): Point3 => [x+.031,y+r*Math.sin(a),z+r*Math.cos(a)];
  k.pipe(i>9?'signal':'rubber',at(i%3?.232:.196),at(.271),.011,.011,5);
 }
 for(const [angle,label] of [[-.64,'0'],[1.14,'50'],[2.92,'100']] as const){
  lettering(k,label,x+.034,y+.178*Math.sin(angle)-.015,z+.178*Math.cos(angle),.030,'rubber',Math.PI/2);
 }
 lettering(k,'kN',x+.036,y-.101,z,.046,'rubber',Math.PI/2);
 for(const zz of [-.204,.204])k.pipe('metal',[x+.021,y-.17,z+zz],[x+.034,y-.17,z+zz],.018,.014,8);
 k.pipe('ochre',[x+.042,y,z],[x+.042,y+.16,z-.11],.023,.012,6);
 k.pipe('bronze',[x+.024,y,z],[x+.055,y,z],.045,.045,8);
 // A recessed service door terminates the sightline, with its jambs and
 // lintel stepping back to the seal. The passage to its right remains open.
 const path: readonly (readonly [number, number])[]=[[-1.48,.03],[-1.48,2.62],[-1.27,3.15],[-.84,3.46],[.63,3.46],[1.18,3.15],[1.48,2.62],[1.48,.03]];
 const section=([w,y]: readonly [number, number], i: number): Point3[] => {
  const previous=path[Math.max(0,i-1)]!,next=path[Math.min(path.length-1,i+1)]!;
  const dw=next[0]-previous[0],dh=next[1]-previous[1],length=Math.hypot(dw,dh);
  const normalZ=-dh/length,normalY=dw/length;
  return ([[-18.20,0],[-18.32,.16],[-19.32,.16],[-19.32,-.14],[-18.48,-.14],[-18.34,-.09]] as const)
   .map(([x,offset]): Point3 => [x,y+normalY*offset,z0+w+normalZ*offset]);
 };
 casting(k,'seam-metal',path.map(section));
 for(const side of [-1,1]){
  const zz=z0+side*1.38;k.pipe('warm-lens',[-18.16,.89,zz],[-18.16,2.53,zz],.051,.051,8);
 }
 k.pipe('bronze',[-18.31,3.45,27.74],[-17.42,3.41,27.74],.064);
 k.pipe('verdigris',[-17.42,3.42,27.74],[-17.42,3.26,27.74],.081,.16,10);
 k.pipe('warm-lens',[-17.42,3.26,27.74],[-17.42,3.235,27.74],.145,.127,10);
 k.box('rubber',-19.45,1.6,z0,.16,3.2,2.65);
 for(let i=0;i<9;i++)k.box('steel',-19.31,.32+i*.31,z0,.12,.245,2.48,undefined,1.50);
 k.box('lantern-glaze',-19.19,2.2,z0,.08,.31,1.16);
}
export const proofLights: readonly ProofLight[]=[
 [[-11.71,4.12,26.75],[-.43,-.89,.08],[.68,.87,1],115,9,22,54],
 [[-17.42,3.24,27.74],[-.76,-.52,-.16],[1,.69,.36],48,6,26,55],
];
