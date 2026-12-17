import {cultureCase} from './culture-case.ts';
import {model,sel} from '@forgeax/engine/modeling';
import type {MeshAsset} from '@forgeax/engine/types';
import {type Kit, patch, type Vec3} from './kit.ts';
import {lettering} from './port-fittings.ts';

type Point2 = readonly [number, number];
type PointFn = (u: number, y: number, d: number) => Vec3;

function lathe(profile: readonly Point2[], n: number): MeshAsset {
 const piece=model(),r=piece.revolve({points:profile,segments:n,material:'vessel'});
 if(r.status==='failed')throw r.error;
 piece.orient(sel.all());piece.uv.project({mode:'cylinder',axis:'y',scale:1});
 return piece.toMesh({normals:{mode:'autoSmooth',angle:40}}).unwrap().mesh;
}
function jar(k: Kit, [x,y,z]: Vec3, r: number, h: number, index: number): void {
 const body=lathe([[r*.69,.07],[r*.86,.091],[r,.139],[r,h*.74],[r*.91,h*.82],[r*.56,h*.89],[r*.49,h*.94]],28);
 k.add('glass',body,[x,y,z]);
 const closure=lathe([[0,h*.93],[r*.57,h*.93],[r*.65,h*.96],[r*.65,h+.033],[r*.48,h+.063],[0,h+.063]],20);
 k.add('bronze',closure,[x,y,z]);
 for(let j=0;j<12;j++){
  const a=j*Math.PI/6;k.pipe('metal',[x+r*.642*Math.cos(a),y+h*.985,z+r*.642*Math.sin(a)],[x+r*.642*Math.cos(a),y+h+.025,z+r*.642*Math.sin(a)],.012,.010,5);
 }
 k.pipe('tread',[x,y+.012,z],[x,y+.097,z],r*.99,r*1.045,18);
 k.pipe('metal',[x,y+.099,z],[x,y+.134,z],r*1.04,r*.99,20);
 const liquid=index===0?.41:index===1?.53:.62;
 k.pipe(index===1?'lantern-glaze':'garden',[x,y+.125,z],[x,y+h*liquid,z],r*.88,r*.91,24);
 k.pipe(index===1?'ice':'reed',[x,y+h*liquid,z],[x,y+h*liquid+.014,z],r*.91,r*.91,24);
 for(let i=0;i<3;i++){
  const base: Vec3=[x+(i-1)*r*.31,y+.14,z+.02*(i%2)],tip: Vec3=[base[0]+.04*Math.cos(index+i),y+h*(.48+.10*i),z+(i-1)*.044];
  k.pipe('stem',base,tip,.014,.010,6);
  for(const side of [-1,1])k.add(i%2?'reed':'frond',patch(3,4,(u,v): readonly [Vec3, Vec3] => {
   const w=Math.sin(v*Math.PI)*.072*(2*u-1);
   return [[tip[0]+side*.12*v,tip[1]-.15*v+.046*Math.sin(v*Math.PI),tip[2]+w],[side*.28,.88,.13]];
  }),[0,0,0]);
 }
 for(let j=1;j<=5;j++){
  const yy=y+.17+j*h*.082,xx=x+r*.49;
  k.pipe('porcelain',[xx,yy,z+r*.891],[xx+(j%2?.039:.068),yy,z+r*.83],.008,.008,5);
 }
}
export function cultureInstruments(k: Kit, p: PointFn): void {
 const heights=[.49,.82,.62],radii=[.205,.245,.171];
 for(let i=0;i<3;i++)jar(k,p([.24,.43,.535][i]!,1.082,-3.07),radii[i]!,heights[i]!,i);
 const foot=p(.322,1.08,-2.83);
 k.box('seam-metal',foot[0],foot[1]+.065,foot[2],.63,.13,.475,undefined,.5);
 for(let i=0;i<5;i++){
  const x=foot[0]-.235+i*.112,z=foot[2]+.061*(i%2);
  k.pipe('lantern-glaze',[x,foot[1]+.12,z],[x,foot[1]+.31+(i%3)*.055,z],.034,.034,10);
  k.pipe(i%2?'bronze':'ice',[x,foot[1]+.316+(i%3)*.055,z],[x,foot[1]+.351+(i%3)*.055,z],.039,.035,10);
 }
 const tablet=p(.76,1.19,-2.93);
 k.box('navy',tablet[0],tablet[1],tablet[2],.49,.33,.125,[-.26,0,0]);
 k.box('optic',tablet[0],tablet[1]+.01,tablet[2]+.069,.409,.243,.025,[-.26,0,0]);
 lettering(k,'09',tablet[0]-.06,tablet[1]-.04,tablet[2]+.097,.116,'mint');
 cultureCase(k,p);
 const service=p(.61,.55,-2.47);
 k.box('seam-metal',service[0],service[1],service[2],1.29,.61,.075,undefined,1.16);
 for(let i=0;i<6;i++)k.box('bronze',service[0],service[1]-.204+i*.075,service[2]+.057,1.01,.03,.052,[.27,0,0]);
}
