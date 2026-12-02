import {cargoHandling} from './cargo-handling.ts';
import {model,sel} from '@forgeax/engine/modeling';
import {cargoBerth} from './flight.ts';
import type {Kit} from './kit.ts';

type Point3 = [number, number, number];

function plate(k: Kit, material: string, rings: readonly (readonly Point3[])[]): void {
 const form=model(),result=form.loft({profiles:rings,segments:1,match:'index',material:'hull'});
 if(result.status==='failed')throw result.error;
 form.orient(sel.all());form.markSharp(sel.edges.dihedral('>',42));form.uv.project({mode:'box',scale:2.6});
 k.add(material,form.toMesh({normals:{mode:'autoSmooth',angle:42}}).unwrap().mesh,[0,0,0],[1,1,1],undefined,2.6);
}
export function cargoPontoon(k: Kit): void {
 const [x,,z]=cargoBerth;cargoHandling(k);
 const body=(dx: number, y: number, w: number, l: number): Point3[] => ([[-w+.8,-l],[w-.8,-l],[w,-l+1.48],[w,l-1.48],[w-.8,l],[-w+.8,l],[-w,l-1.48],[-w,-l+1.48]] as const).map(([u,v]): Point3 => [x+dx+u,y,z+v]);
 for(const side of [-1,1]){
  const dx=side*2.68;
  plate(k,'navy',[body(dx,-.91,.98,9.61),body(dx,-.45,1.31,9.84),body(dx,.05,1.4,9.98)]);
 }
 plate(k,'deck',[body(0,-.01,4.47,9.63),body(0,.37,4.65,9.82),body(0,.45,4.48,9.71)]);
 for(const s of [-1,1]){
  const xx=x+s*4.12;
  for(const zz of [-8.8,-5.9,-2.95,0,2.95,5.9,8.8]){
   k.box('rubber',xx,.485,z+zz,.32,.09,.83);
   k.box('mint',xx,.538,z+zz,.185,.025,.64);
  }
  for(const dz of [-5.4,-1.6,2.65]){
   const q=z+dz;
   k.pipe('bronze',[x+s*.91,.46,q],[x+s*.91,1.16,q],.26,.19,10);
   k.pipe('metal',[x+s*.91,1.12,q],[x+s*.76,1.46,q],.127,.15,10);
   k.box('tread',x+s*.76,1.52,q,.35,.12,.65);
  }
  for(const dz of [-8.7,8.7]){
   k.pipe('verdigris',[xx,.46,z+dz],[xx,.95,z+dz],.15,.12,8);
   k.pipe('bronze',[xx,.94,z+dz-.31],[xx,.94,z+dz+.31],.088,.088,8);
  }
 }
 // A hinged link spans the water gap between the quay and loading apron.
 const slope=Math.atan2(.40,1.65);
 k.box('seam-metal',x,.205,32.70,2.35,.25,1.87,[-slope,0,0],1.35);
 for(const s of [-1,1]){
  const xx=x+s*1.10;
  for(let i=0;i<=4;i++){
   const f=i/4,h=.12+.4*f,q=31.89+1.65*f;
   k.pipe('metal',[xx,h,q],[xx,h+.91,q],.051,.051,8);
  }
  k.pipe('bronze',[xx,1.05,31.89],[xx,1.45,33.54],.064,.064,8);
 }
}
