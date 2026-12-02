import {model,sel} from '@forgeax/engine/modeling';
import {patch} from './kit.ts';
import type {Kit,RawKitShape,Vec3} from './kit.ts';

const cxScale=1.58,cyScale=2.56,czScale=1.63;
const angle=79*Math.PI/180,cs=Math.cos(angle),sn=Math.sin(angle);
function casting(k:Kit,mat:string,rings:readonly (readonly [number,number,number][])[]):void{
 const m=model(),result=m.loft({profiles:rings,segments:1,match:'index',material:'pressing'});
 if(result.status==='failed')throw result.error;
 m.orient(sel.all());m.markSharp(sel.edges.dihedral('>',42));m.uv.project({mode:'box',scale:.4});
 k.add(mat,m.toMesh({normals:{mode:'autoSmooth',angle:42}}).unwrap().mesh,[0,0,0],[1,1,1],undefined,.82);
}
function capsule(length:number,radius:number):[number,number][]{
 const ring:[number,number][]=[];
 for(const [center,start] of [[length*.5,-Math.PI/2],[-length*.5,Math.PI/2]] as const){
  for(let j=0;j<=8;j++){const v=start+j*Math.PI/8;ring.push([center+radius*Math.cos(v),radius*Math.sin(v)]);}
 }
 return ring;
}
// Press the sheet between the rectangular outer band and an elongated recessed
// handhold. The return lip runs into the open bore, exposing its depth on edge.
function handlePanel(k:Kit,P:(u:number,y:number,d:number)=>Vec3,w:number,d:number,l:number,r:number):void{
 const points:Vec3[]=[],opening:Vec3[]=[],inset:Vec3[]=[];
 const ex=(w/2)/cxScale,ez=(d/2)/czScale,offset=.286;
 const rad=r/cxScale,len=l/cxScale;
 for(const [dx,arcZ] of capsule(len,rad)){
  const dz=arcZ*cxScale/czScale,t=Math.min(ex/Math.max(.00001,Math.abs(dx)),ez/Math.max(.00001,Math.abs(dz)));
  points.push(P(dx*t,-.026,offset+dz*t));opening.push(P(dx,-.026,offset+dz));inset.push(P(dx,-.009,offset+dz));
 }
 const n=points.length;
 const strip=(a:readonly Vec3[],b:readonly Vec3[],normal:Vec3):RawKitShape=>patch(n,1,(u,v)=>[(v>.5?b:a)[Math.round(u*n)%n],normal]);
 k.add('cabin-coating',strip(points,opening,[0,-cs,-sn]),[0,0,0],[1,1,1],undefined,.73);
 for(let j=0;j<n;j++){
  const i=(j+1)%n;const mid=opening[j].map((x,h)=>(x+opening[i][h])*.5);const center=P(0,-.026,offset);
  const dx=center[0]-mid[0],dy=center[1]-mid[1],dz=center[2]-mid[2],m=Math.hypot(dx,dy,dz)||1;
  k.add('cabin-alloy',patch(1,1,(u,v)=>[(v>.5?inset:opening)[u>.5?i:j],[dx/m,dy/m,dz/m]]),[0,0,0]);
 }
}
export function foldedSeat(k:Kit,x:number,width:number,side:number):void{
 const pivotY=.235,pivotZ=.989,span=.399;
 const P=(u:number,y:number,d:number):[number,number,number]=>[x+u,pivotY+(d*czScale*sn+y*cyScale*cs)/cyScale,pivotZ-d*cs+y*(cyScale/czScale)*sn];
 const corners:readonly (readonly [number,number])[]=[[-.5,.039],[-.47,.008],[.47,.008],[.5,.039],[.5,span-.033],[.43,span],[-.43,span],[-.5,span-.033]];
 // A flanged perimeter pressing surrounds a separate, removable handhold panel.
 const frame=(w:number,y:number,contraction:number):[number,number,number][]=>corners.map(([xx,zz])=>P(xx*w,y,.202+(zz-.202)*contraction));
 const outer=frame(width,-.026,1),inner=frame(width*.90,-.023,.88);
 const rail=(a:readonly Vec3[],b:readonly Vec3[]):RawKitShape=>patch(8,1,(u,v)=>[(v>.5?b:a)[Math.round(u*8)%8],[0,-cs,-sn]]);
 k.add('cabin-coating',rail(outer,inner),[0,0,0],[1,1,1],undefined,.83);
 casting(k,'upholstery',[frame(width*.92,.010,.95),frame(width*.97,.020,1),frame(width*.95,.044,.98),frame(width*.87,.050,.93)]);
 const plateWidth=width*.90;
 handlePanel(k,P,plateWidth*cxScale,.181*czScale,.165,.025);
 casting(k,'cabin-coating',([[-.022,.055],[-.020,.196]] as const).map(([yy,d])=>
  ([[-.50,yy],[-.46,yy-.009],[.46,yy-.009],[.50,yy],[.46,yy+.011],[-.46,yy+.011]] as const).map(([u,h])=>P(u*plateWidth,h,d))));
 for(const u of [-.32,0,.32]){
  const w=.022;casting(k,'verdigris',[.081,.109,.174,.194].map((d,i)=>{
   const h=i===0||i===3?.001:.011;
   return ([[-1,0],[-.68,-h],[.68,-h],[1,0],[.63,.004],[-.63,.004]] as const).map(([s,y])=>P(u*width+s*w,-.029+y,d));
  }));
 }
 for(const s of [-1,1]){
  for(const d of [.092,.354])k.pipe('metal',P(s*width*.4,-.029,d),P(s*width*.4,-.037,d),.009,.009,6);
  const h=s*width*.409;
  k.pipe('cabin-alloy',[x+h-.022,pivotY,pivotZ],[x+h+.022,pivotY,pivotZ],.030,.030,16);
  k.pipe('bronze',[x+h-.028,pivotY,pivotZ],[x+h-.022,pivotY,pivotZ],.034,.034,12);
  k.pipe('verdigris',[x+h,pivotY,.992],[x+h,.146,1.085],.025,.034,10);
 }
 // A red release lever hangs from the labelled side of each backpan.
 const lx=side*width*.30;
 k.pipe('metal',P(lx,-.045,.205),P(lx,-.060,.205),.016,.018,12);
 k.pipe('red',P(lx,-.062,.205),P(lx-side*.066,-.067,.244),.011,.014,10);
}
export function dockingRail(k:Kit,first:number,last:number):void{
 // Two inset deck anchors lie flush so luggage can roll through the open bay.
 for(const x of [first+.13,last-.13]){
  k.pipe('tread',[x,.093,.69],[x,.101,.69],.069,.063,16);
  k.pipe('metal',[x-.036,.108,.69],[x+.036,.108,.69],.009,.009,12);
 }
 k.box('rail-brass',(first+last)/2,.111,.511,last-first-.10,.005,.010);
}
