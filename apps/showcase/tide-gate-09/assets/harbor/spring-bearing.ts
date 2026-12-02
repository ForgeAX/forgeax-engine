import {model,sel} from '@forgeax/engine/modeling';
import type {MeshAsset} from '@forgeax/engine/types';
import {Kit} from './kit.ts';

type Point2=[number,number];
type Point3=[number,number,number];

// The maintenance-side spring has an accessible rocker pin. Section coordinates
// are axial distance out of the pier, elevation and distance along the arch.
function casting(profiles:readonly (readonly Point3[])[]):MeshAsset{
 const part=model();part.loft({profiles,match:'index',segments:1,material:'cast'});
 part.orient(sel.all());part.markSharp(sel.edges.dihedral('>',39));
 part.uv.project({mode:'box',scale:1});
 return part.toMesh({normals:{mode:'autoSmooth',angle:39}}).unwrap().mesh;
}
function journal(k:Kit,mat:string,section:readonly Point2[]):void{
 // Closed radial section leaves a real bore around the projecting spindle.
 const profiles:Point3[][]=Array.from({length:49},(_,i)=>{
  const t=i*Math.PI/24;
  return section.map(([x,r]):Point3=>[-x,1.99+r*Math.cos(t),r*Math.sin(t)]);
 });
 k.add(mat,casting(profiles),[0,0,0]);
}
export function springBearing():MeshAsset{
 const k=new Kit();
 const contour:readonly Point2[]=[[-.29,-.28],[-.17,-.37],[.18,-.37],[.31,-.24],[.33,.09],[.18,.30],[-.18,.30],[-.33,.10]];
 const plate=casting(([[.28,.92],[.43,1],[.54,1],[.59,.92]] as readonly Point2[]).map(([x,s])=>contour.map(([z,y]):Point3=>[-x,1.99+s*y,z*s])));
 k.add('verdigris',plate,[0,0,0]);
 journal(k,'tread',[[.56,.256],[.59,.292],[.674,.288],[.686,.244],[.685,.173],[.56,.17]]);
 journal(k,'bronze',[[.667,.235],[.69,.253],[.734,.249],[.747,.224],[.741,.162],[.675,.162]]);
 journal(k,'metal',[[.704,.155],[.775,.156],[.793,.139],[.793,.105],[.774,.096],[.705,.096]]);
 k.pipe('optic',[-.747,1.99,0],[-.775,1.99,0],.105);
 k.box('bronze',-.79,1.99,0,.033,.041,.134);
 for(let i=0;i<6;i++){
  const a=(i+.5)*Math.PI/3,y=1.99+.268*Math.cos(a),z=.268*Math.sin(a);
  k.pipe('metal',[-.578,y,z],[-.687,y,z],.035);
 }
 // Oil level is visible in the recess between two guards, fed from the
 // rocker boss. Cap, elbows and straps seat against the tapered pier.
 const line:readonly Point3[]=[[-.594,1.77,-.15],[-.53,1.64,-.20],[-.365,1.48,-.20],[-.317,1.04,-.18],[-.30,.94,-.10]];
 for(let i=1;i<line.length;i++)k.pipe('bronze',line[i-1],line[i],.023);
 k.pipe('metal',[-.37,1.42,-.20],[-.346,1.19,-.19],.040);
 k.pipe('lantern-glaze',[-.371,1.41,-.20],[-.350,1.23,-.19],.044);
 for(const h of [1.22,1.40])k.pipe('bronze',[-.356,h,-.20],[-.356,h+.022,-.20],.052);
 for(const h of [.99,1.55])k.box('verdigris',h>1.1?-.416:-.298,h,-.13,.082,.052,.24);
 // The front shows the load path from two keeper plates into the rocker.
 // A relieved saddle leaves daylight between the cheeks above the roller.
 for(const side of [-1,1]){
  const shape:readonly Point2[]=[[-.21,1.75],[-.22,1.96],[-.17,2.15],[-.10,2.26],[.12,2.31],[.17,2.22],[.10,2.10],[-.035,2.05],[-.09,1.79]];
  const profiles:Point3[][]=[.29,.376,.419].map((z,i)=>shape.map(([x,y]):Point3=>[side*(.20+x*(i===2?.89:1)),y,z]));
  k.add('verdigris',casting(profiles),[0,0,0]);
  for(const y of [1.85,2.205]){
   const x=side*(y<2?.058:.258);
   k.pipe('tread',[x,y,.406],[x,y,.436],.046);
   k.pipe('bronze',[x,y,.430],[x,y,.47],.031);
  }
 }
 k.pipe('tread',[-.257,2.085,.404],[.246,2.085,.404],.126);
 k.pipe('metal',[-.104,2.085,.405],[.103,2.085,.405],.131);
 for(const x of [-.172,.172])k.pipe('bronze',[x-.018,2.085,.404],[x+.018,2.085,.404],.137);
 const toe=casting(([[-.39,.87],[-.28,1],[.28,1],[.39,.87]] as readonly Point2[]).map(([x,s]):Point3[]=>
  [[x,2.24,.28],[x,2.315,.30],[x,2.316,.49*s],[x,2.278,.51*s],[x,2.228,.46*s]]));
 k.add('metal',toe,[0,0,0]);
 return k.finish();
}
