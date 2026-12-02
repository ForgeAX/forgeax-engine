import {model,sel} from '@forgeax/engine/modeling';
import type {Kit,Vec3} from './kit.ts';

// The crane can take a cable drum straight out onto the quay. The first
// transverse rafter hangs from the tied overhang; the two rear frames carry
// its load into their existing spring bearings.
function rolled(k:Kit,make:readonly (readonly [number,number,number][])[],mat:string):void{
 const m=model(),rep=m.loft({profiles:make,segments:1,match:'index',material:'rolled'});
 if(rep.status==='failed')throw rep.error;
 m.orient(sel.all());m.markSharp(sel.edges.dihedral('>',43));m.uv.project({mode:'box',scale:1.15});
 k.add(mat,m.toMesh({normals:{mode:'autoSmooth',angle:43}}).unwrap().mesh,[0,0,0],[1,1,1],undefined,1.15);
}
function flange(w:number,h:number):[number,number][]{
 const t=.027,b=.045;
 return [[-w,-h],[w,-h],[w,-h+t],[b,-h+t],[b,h-t],[w,h-t],[w,h],[-w,h],[-w,h-t],[-b,h-t],[-b,-h+t],[-w,-h+t]];
}
export function launchCantilever(k:Kit):void{
 const z0=16.22;
 const span:readonly Vec3[]=[[-12.13,7.13,.216],[-11.21,7.23,.254],[-9.36,7.19,.29],[-7.61,6.95,.323],[-5.81,6.38,.304],[-4.84,5.95,.226],[-3.97,5.63,.099]];
 rolled(k,span.map(([x,y,h])=>flange(.155,h).map(([z,d]):[number,number,number]=>[x,y+d,z0+z])),'marine-enamel');
 for(const [x,y,h] of span.slice(1,-1)){
  k.box('verdigris',x,y,z0,.081,2*h-.055,.245);
  k.pipe('bronze',[x,y+.015,z0+.059],[x,y+.015,z0+.14],.048,.038,6);
 }
 // A pair of stayed longitudinal girders continue over the first rear
 // spring, so the overhung end has a compressive and a tensile return path.
 for(const lane of [-.21,.21]){
  const truss:readonly Vec3[]=[[-4.40+lane,5.82,16.22],[-4.44+lane,5.89,20.82],[-4.46+lane,5.94,25.42]];
  const crown:readonly Vec3[]=[[-4.40+lane,5.90,16.22],[-4.44+lane,6.82,20.82],[-4.46+lane,5.98,25.42]];
  for(let i=1;i<3;i++){
   k.pipe('verdigris',truss[i-1],truss[i],.095,.093,10);
   k.pipe('bronze',crown[i-1],crown[i],.068,.068,10);
  }
  for(let j=1;j<=7;j++){
   const t=j/8,xx=-4.4+lane-.06*t,zz=16.22+t*9.2;
   const y=5.83+.11*t,yy=y+.89*(1-Math.abs(2*t-1));
   k.pipe('metal',[xx,y,zz],[xx,yy,zz],.033,.035,6);
   k.pipe('verdigris',[xx,y,zz],[xx,yy,zz+(t<.5?.54:-.54)],.031,.039,6);
  }
  for(const z of [20.82,25.42]){
   k.pipe('marine-enamel',[-4.43+lane,5.88,z],[-4.35+lane,2.50,z],.102,.137,12);
   k.pipe('bronze',[-4.35+lane,2.46,z],[-4.35+lane,2.59,z],.15,.15,12);
  }
 }
 for(const [x,y] of [[-7.61,6.95],[-5.81,6.38],[-4.40,5.82]]){
  k.pipe('metal',[x,y+.14,z0],[x,y+.31,z0],.052,.052,8);
  k.box('verdigris',x,y+.30,z0,.28,.09,.40);
 }
}
