import {model,sel} from '@forgeax/engine/modeling';
import type {Kit} from './kit.ts';
import {lettering} from './port-fittings.ts';

type Point2=[number,number];
type Point3=[number,number,number];

function casting(kit:Kit,finish:string,profiles:readonly (readonly Point3[])[],closed=false,tile=1):void{
 const casting=model();
 const result=casting.loft({profiles,closed,match:'index',segments:1,material:'casting'});
 if(result.status==='failed')throw result.error;
 casting.orient(sel.all());casting.markSharp(sel.edges.dihedral('>',48));casting.uv.project({mode:'box',scale:tile});
 kit.add(finish,casting.toMesh({normals:{mode:'autoSmooth',angle:48}}).unwrap().mesh,[0,0,0],[1,1,1],undefined,tile);
}

// Cast spandrels carry the sorting conveyor above its apron. The rail follows
// the return belt into the building; the open nose exposes both belt drums.
export function transferHouse(kit:Kit):void{
 const x=30.83;
 const opening:readonly Point2[]=[[-1.45,.48],[-1.49,1.7],[-1.40,2.0],[-1.09,2.34],[-.52,2.57],[.12,2.63],[.79,2.49],[1.18,2.20],[1.44,1.78],[1.47,.50]];
 const at=(u:number,d:number,z:number):Point3=>[x+opening[u][0]*(1+d*.38),opening[u][1]+d*(u===0||u===9?0:1),z];
 const shell=(z:number,d:number,thickness:number):Point3[]=>opening.map((_,j)=>at(j,d,z)).concat(opening.map((_,j)=>at(j,d-thickness,z)).reverse());
 for(const [z,r] of [[8.43,.35],[9.19,.51],[9.89,.43],[10.61,.18]] as const){
  casting(kit,'metal',[shell(z-.058,r,.038),shell(z-.043,r+.031,.079),shell(z+.03,r+.034,.078),shell(z+.055,r,.04)]);
 }
 for(const dz of [0,.38]){
  casting(kit,'rubber',[shell(10.67-dz,.02,.073),shell(10.72-dz,.03,.073)]);
 }
 for(const side of [-1,1]){
  const xx=x+side*1.37;
  kit.box('tread',xx,.10,9.41,.46,.20,2.80);
  kit.pipe('metal',[xx,.28,8.59],[xx,.65,8.88],.115,.095);
  kit.pipe('metal',[xx,.28,10.53],[xx,.65,10.31],.115,.095);
  for(let j=0;j<6;j++){
   const z=8.57+j*.33;
   kit.pipe('bronze',[xx+side*.14,.34,z],[xx+side*.18,.34,z],.045,.037,6);
  }
  const profile=(z:number,y:number,w:number):Point3[]=>([[-w,0],[-w,.092],[-w*.57,.14],[w,.13],[w,-.027]] as readonly Point2[]).map(([a,b]):Point3=>[xx+a,y+b,z]);
  casting(kit,'ochre',[profile(8.62,.67,.106),profile(9.48,.72,.106),profile(10.55,.73,.13),profile(11.38,.73,.13),profile(11.52,.68,.094)]);
  kit.pipe('mint',[xx,.88,10.55],[xx,.88,11.37],.019,.019,8);
 }
 kit.box('tread',x,.70,9.72,2.56,.18,2.28);
 for(let j=0;j<11;j++){
  const z=10.19+j*.119;
  kit.pipe(j===0||j===10?'metal':'steel',[x-1.26,.768,z],[x+1.26,.768,z],j===10?.094:.055,j===10?.094:.055,16);
 }
 // Each cantilever returns the drum load to the column at the tunnel mouth.
 // The adjuster screw and bearing end cap can be reached outside the belt.
 for(const side of [-1,1]){
  const xx=x+side*1.315;
  const girder=(depth:number,z:number,y:number,h:number):Point3[]=>([[y-h,-.049],[y+h,-.055],[y+h+.013,.043],[y+h-.003,.060],[y-h,.055]] as readonly Point2[]).map(([yy,d]):Point3=>[xx+side*(depth+d),yy,z]);
  casting(kit,'verdigris',[girder(0,10.29,.512,.136),girder(0,10.48,.47,.18),girder(0,10.93,.535,.093),girder(0,11.39,.67,.06)],false,.70);
  const centre=11.38;
  const cheek=(d:number):Point3[]=>([[-.17,-.095],[-.16,.027],[-.102,.088],[.06,.098],[.128,.054],[.16,-.091]] as readonly Point2[]).map(([u,v]):Point3=>[xx+side*d,.765+v,centre+u]);
  casting(kit,'marine-enamel',[cheek(-.10),cheek(-.078),cheek(.048),cheek(.065)],false,.43);
  const axis=(d:number):Point3=>[xx+side*d,.766,centre];
  kit.pipe('rubber',axis(.060),axis(.077),.075,.073,20);
  kit.pipe('metal',axis(.076),axis(.099),.061,.053,20);
  kit.pipe('bronze',axis(.098),axis(.111),.032,.030,6);
  for(const dz of [-.115,.095]){
   const a:Point3=[xx+side*.064,.747,centre+dz],b:Point3=[xx+side*.087,.747,centre+dz];
   kit.pipe('metal',a,b,.024,.022,6);
  }
  kit.pipe('metal',[xx,.68,11.17],[xx,.68,10.99],.024,.024,10);
  kit.pipe('bronze',[xx,.68,11.10],[xx,.68,11.07],.037,.037,6);
 }
 // A staggered pair of scanning curtains keeps the tunnel open between strips.
 for(let j=0;j<12;j++){
  const u=(j-5.5)/5.5,xx=x+u*1.19,top=2.53-.32*u*u;
  const bottom=1.48+.17*Math.sin(j*.83)+.12*Math.abs(u);
  const profile=(y:number,z:number,w:number):Point3[]=>[[xx-w,y,z],[xx-w+.017,y,z+.016],[xx+w-.016,y,z+.016],[xx+w,y,z],[xx,y,z-.026]];
  casting(kit,j%3===0?'navy':'rubber',[profile(top,10.60,.096),profile(2.08,10.58,.095),profile(bottom+.05,10.51+.021*Math.sin(j),.095),profile(bottom,10.50,.077)]);
 }
 kit.box('steel',x,1.28,8.34,2.53,1.24,.20);
 for(const side of [-1,1]){
  kit.pipe('ice',[x+side*.97,2.18,9.38],[x+side*.97,2.18,10.43],.041,.041,10);
 }
 // Recess the reading light behind an angled brow above the curtain.
 kit.box('steel',x,2.38,10.44,1.76,.13,.19,[-.27,0,0]);
 kit.box('ice',x,2.314,10.48,1.57,.025,.082,[-.27,0,0]);
 kit.box('navy',x,2.79,10.30,1.42,.235,.065);
 lettering(kit,'BAG 03',x,2.72,10.34,.132,'ice');
}

export function transferBearer(kit:Kit,z:number):void{
 // A recurved plate girder picks up the existing canopy forks above the belt.
 const toe=32.30;
 const sections:readonly (readonly [number,number,number,number])[]=[[toe,.14,.32,.39],[toe,.46,.27,.34],[32.23,1.41,.225,.29],[31.94,2.24,.23,.26],[31.48,2.87,.26,.241],[30.65,3.27,.245,.22],[29.64,3.45,.195,.202],[28.24,3.45,.162,.18]];
 const frame=sections.map(([x,y,w,d],i)=>{
  const before=sections[Math.max(0,i-1)],after=sections[Math.min(sections.length-1,i+1)];
  const dx=after[0]-before[0],dy=after[1]-before[1],length=Math.hypot(dx,dy);
  return (a:number,b:number):Point3=>[x+a*w*dy/length,y-a*w*dx/length,z+b*d];
 });
 const section:readonly Point2[]=[[-.76,-1],[-1,-.65],[-1,.76],[-.74,1],[.71,1],[1,.72],[1,-.65],[.75,-1]];
 casting(kit,'porcelain',frame.map(point=>section.map(([a,b])=>point(a,b))),false,1.86);
 for(const side of [-1,1]){
  const flange=frame.map(point=>([[-.82,.92],[-.82,1.07],[-.66,1.13],[.65,1.13],[.85,1.07],[.85,.92]] as readonly Point2[]).map(([a,b])=>point(a,side*b)));
  casting(kit,'verdigris',flange);
 }
 kit.box('steel',toe,.086,z,.82,.17,1.04);
 for(const sx of [-1,1])for(const sz of [-1,1])kit.pipe('bronze',[toe+sx*.28,.16,z+sz*.39],[toe+sx*.28,.21,z+sz*.39],.06,.055,6);
}
