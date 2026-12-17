import {bridgeEdges,bridgePath} from './market-route.ts';
import {patch} from './kit.ts';
import type {Kit,Vec3} from './kit.ts';
import {lettering} from './port-fittings.ts';

export type PassageSpotLight=[[number,number,number],[number,number,number],[number,number,number],number,number,number,number];

const mix=(a:Vec3,b:Vec3,t:number):[number,number,number]=>a.map((n,i)=>n+(b[i]-n)*t) as [number,number,number];
const lift=(p:Vec3,h:number):[number,number,number]=>[p[0],p[1]+h,p[2]];
export const passageLights:PassageSpotLight[]=[];
for(const i of [2,4,6,8,10]){
 const p=bridgeEdges[i][1];passageLights.push([[p[0],p[1]+3.09,p[2]],[-.12,-1,.07],i===6?[.60,.88,.81]:[1,.72,.48],38,9,25,58]);
}
export function marketCrossing(k:Kit):void{
 for(let i=1;i<bridgePath.length;i++){
  const [al,ar]=bridgeEdges[i-1],[bl,br]=bridgeEdges[i],a=bridgePath[i-1],b=bridgePath[i];
  const dist=Math.hypot(b[0]-a[0],b[2]-a[2]),rise=b[1]-a[1],stepped=Math.abs(rise)>dist*.13;
  const count=stepped?Math.ceil(Math.abs(rise)/.14):Math.ceil(dist/2.8);
  const point=(u:number,v:number):[number,number,number]=>mix(mix(al,ar,v),mix(bl,br,v),u);
  function panel(mat:string,corners:readonly [Vec3,Vec3,Vec3,Vec3],normal:Vec3,scale:number):void{k.add(mat,patch(1,1,(u,v)=>[mix(mix(corners[0],corners[1],u),mix(corners[2],corners[3],u),v),normal]),[0,0,0],[1,1,1],undefined,scale);}
  for(let n=0;n<count;n++){
   const t=n/count,u=(n+1)/count,p=point(t,0),q=point(t,1),r=point(u,0),s=point(u,1);
   if(stepped){
    const h=a[1]+rise*(n+.5)/count;r[1]=s[1]=h;p[1]=q[1]=h;
    const [frontLeft,frontRight]=rise>0?[p,q]:[r,s];
    panel('verdigris',[frontLeft,frontRight,lift(frontLeft,-Math.abs(rise/count)),lift(frontRight,-Math.abs(rise/count))],[(a[0]-b[0])*Math.sign(rise),.01,(a[2]-b[2])*Math.sign(rise)],1.6);
   }
   panel('deck',[p,r,q,s],[0,1,0],1.46);
   k.pipe(n%5===0?'bronze':'metal',lift(p,.013),lift(q,.013),.018,.018,6);
  }
  for(const v of [0,1]){
   const left=point(0,v),right=point(1,v);
   k.pipe('verdigris',lift(left,-.26),lift(right,-.26),.20,.20,7);
   k.pipe('rail-brass',lift(left,.97),lift(right,.97),.043,.043,8);
   k.pipe('metal',lift(left,.42),lift(right,.42),.024,.024,6);
   const pieces=Math.ceil(dist/2.2);
   for(let j=0;j<pieces;j++){
    const p=point(j/pieces,v);k.pipe('metal',lift(p,-.10),lift(p,.97),.039,.039,7);
   }
  }
  const sub=Math.ceil(dist/7);
  for(let j=0;j<sub;j++){
   const u=j/sub,left=point(u,0),right=point(u,1),center=point(u,.5);
   k.pipe('porcelain',lift(left,-.38),lift(right,-.38),.21,.21,7);
   const footing=[center[0]+.55,-1.7,center[2]-.76],shaft=lift(center,-2.7);
   k.pipe('verdigris',footing,shaft,.41,.28,8);
   for(const p of [left,right])k.pipe('metal',shaft,lift(p,-.24),.20,.16,7);
  }
  if(i===4||i===7||i===10){
   // High windows remain open between the ribs of these short rain shelters.
   for(const t of [.12,.42,.72]){
    const l=point(t,.02),c=point(t,.51),r=point(t,.98);
    k.pipe('verdigris',l,lift(l,2.64),.085,.065,8);
    k.pipe('bronze',lift(l,2.64),lift(c,3.44),.081,.067,8);
    k.pipe('metal',lift(c,3.44),lift(r,3.11),.071,.054,8);
   }
   for(const [near,far,low,high] of [[0,.5,2.66,3.46],[.5,1,3.46,3.13]]){
    panel('seam-metal',[lift(point(.09,near),low),lift(point(.75,near),low),lift(point(.09,far),high),lift(point(.75,far),high)],[0,1,0],2);
   }
  }
 }
 for(const [pos] of passageLights){
  const [x,y,z]=pos;k.pipe('verdigris',[x,y-3.10,z],[x,y+.15,z],.088,.062,8);
  k.pipe('bronze',[x,y+.21,z],[x,y+.05,z],.081,.21,10);
  k.pipe('warm-lens',[x,y+.051,z],[x,y+.021,z],.19,.18,10);
 }
 const p=bridgeEdges[2][1];k.box('navy',p[0],p[1]+2.11,p[2],.10,.54,2.17);
 lettering(k,'GARDEN 09',p[0]+.07,p[1]+2.06,p[2],.16,'ice',Math.PI/2);
}
