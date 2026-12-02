import {model,path,sel} from '@forgeax/engine/modeling';
import type {Kit} from './kit.ts';

// The passenger rail returns into the vehicle structure. Sweep UVs measure
// perimeter and arc length, so brushing follows the metal through each bend.
export function bentRail(k: Kit,points: readonly (readonly [number, number, number])[],radius: number,bend: number,mat='rail-brass'): void{
 const m=model(),section=Array.from({length:20},(_,i): [number, number]=>{
  const a=i*Math.PI/10;return [radius*Math.cos(a),radius*Math.sin(a)];
 });
 const op=m.sweep({profile:section,path:path.polyline(points as [number, number, number][],{radius:bend,segments:6}),frame:'rmf',material:'tube'});
 if(op.status==='failed')throw op.error;
 m.orient(sel.all());k.add(mat,m.toMesh({normals:{mode:'autoSmooth',angle:42}}).unwrap().mesh,[0,0,0]);
}
