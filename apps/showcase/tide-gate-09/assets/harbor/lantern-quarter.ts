import {chartHouse} from './chart-house.ts';
import {pressureStair} from './pressure-stair.ts';
import {accumulatorStation} from './accumulator-station.ts';
import {marketStall} from './market-stalls.ts';
import {streetPoint,galleryOpening} from './market-route.ts';
import {model,sel} from '@forgeax/engine/modeling';
import {patch} from './kit.ts';
import type {Kit,Vec3} from './kit.ts';

// Each row faces its own landing. The roofs drain towards the cistern side;
// pedestrian bridges link the roofs to the next inhabited terrace.
export function skin(k:Kit,material:string,profiles:readonly (readonly Vec3[])[]):void{
 const shell=model(),result=shell.loft({profiles:profiles as readonly (readonly [number,number,number][])[],segments:1,match:'index',material:'cladding'});
 if(result.status==='failed')throw result.error;
 shell.orient(sel.all());shell.markSharp(sel.edges.dihedral('>',48));shell.uv.project({mode:'box',scale:2});
 k.add(material,shell.toMesh({normals:{mode:'autoSmooth',angle:48}}).unwrap().mesh,[0,0,0]);
}
function homestead(k:Kit,x:number,y:number,z:number,width:number,height:number,depth:number,seed:number):void{
 const perimeter:readonly (readonly [number,number])[]=[[-.52,-.35],[-.37,-.55],[.35,-.52],[.52,-.32],[.50,.23],[.32,.49],[-.23,.56],[-.48,.33]];
 const point=(i:number,level:number,scale:number):Vec3=>[x+perimeter[i][0]*width*scale,y+level,z+perimeter[i][1]*depth*scale-.12*level];
 const ring=(level:number,scale:number):Vec3[]=>perimeter.map((_,i)=>point(i,level,scale));
 skin(k,'verdigris',[ring(-.8,.85),ring(1.1,.91),ring(1.55,1.03),ring(height-.78,.96),ring(height,.84)]);
 skin(k,seed%3?'porcelain':'bronze',[ring(height-.4,.94),ring(height-.12,1.13),ring(height+.25,1.08),ring(height+.44,.78)]);
 for(let side=3;side<=7;side++){
  const next=(side+1)%perimeter.length;
  const panel=(u:number,h:number):Vec3=>{
   const a=point(side,h,1.035),b=point(next,h,1.035);
   return a.map((v,i)=>v+(b[i]-v)*u) as [number,number,number];
  };
  const left=point(side,2,1),right=point(next,2,1),dx=right[0]-left[0],dz=right[2]-left[2],length=Math.hypot(dx,dz);
  const bays=Math.max(1,Math.round(length/1.62));
  for(let i=0;i<bays;i++){
   const lower=1.73+((seed+side)%4)*.13,top=height-1.02;
   const mat=(seed+side*3+i*7)%11;
   const glass=patch(1,1,(u,v)=>[panel((i+.13+.74*u)/bays,lower+(top-lower)*v),[dz/length,0,-dx/length]]);
   k.add(mat<3?'amber':mat===5?'ice':mat===8?'mint':mat===9?'bronze':'lantern-glaze',glass,[0,0,0]);
  }
  if(side===5){
   // The front loggia projects over the stair street and shelters its doors.
   const a=panel(.08,1.41),b=panel(.92,1.41);
   for(const h of [0,.72])k.pipe(h?'metal':'porcelain',[a[0],a[1]+h,a[2]+.64],[b[0],b[1]+h,b[2]+.64],h?.065:.23,undefined,6);
   for(const u of [.10,.51,.88]){const p=panel(u,1.41);k.pipe('bronze',[p[0],p[1],p[2]+.64],[p[0],p[1]+.72,p[2]+.64],.068,.068,6);}
  }
 }
}
function buildEdgeRails(k:Kit,a:Vec3,b:Vec3,i:number,kind:string,market:boolean):void {
 for(const offset of [-1.6,1.6]){
  const at=(p:readonly number[],h:number):Vec3=>[p[0],p[1]+h,p[2]+offset];
  const gap=market&&offset>0&&i===4;
  const spans:readonly (readonly [number,number])[]=gap?[[0,galleryOpening[0]],[galleryOpening[1],1]]:[[0,1]];
  for(const [start,end] of spans){
   const p=a.map((v,j)=>v+(b[j]-v)*start),q=a.map((v,j)=>v+(b[j]-v)*end);
   k.pipe('porcelain',at(p,-.21),at(q,-.21),.36,.36,6);
   if(!(market&&offset<0&&i>=2&&i<=4))k.pipe('metal',at(p,.92),at(q,.92),market?.055:.12,market?.055:.12,8);
   if(offset>0&&i%3!==0)k.pipe(kind,at(p,.14),at(q,.14),.10,.10,6);
  }
 }
}

function promenade(k:Kit,points:readonly Vec3[],kind:string,market=false,cultureOverhang=false):void{
 for(let i=1;i<points.length;i++){
  const a=points[i-1],b=points[i];
  const stone=patch(1,1,(u,v)=>[[a[0]+(b[0]-a[0])*u,a[1]+(b[1]-a[1])*u,a[2]+(b[2]-a[2])*u+(v-.5)*3.2],[0,1,0]]);
  k.add(market?'deck':'verdigris',stone,[0,0,0],[1,1,1],undefined,market?1.34:0);
  buildEdgeRails(k,a,b,i,kind,market);
  if(i%2===1){
   if(cultureOverhang&&i===5){
    // A rear corbel transfers the deck load around the tide recorder.
    const rear=a[2]-4.22,seat=a[1]-.27;
    k.pipe('limestone',[a[0]-.48,-.8,rear-.26],[a[0],seat,rear],.69,.43,10);
    k.pipe('cabin-alloy',[a[0],seat,rear],[a[0],seat,a[2]+.04],.33,.25,8);
    k.pipe('pressure-enamel',[a[0]-.06,seat-2.3,rear],[a[0],seat-.16,a[2]-.27],.20,.16,8);
    continue;
   }
   // Anchor the upper gallery pier behind the nursery's rear wall.
   const footOffset=cultureOverhang&&i===3?-6.70:-.70;
   k.pipe('verdigris',[a[0]-.7,-.8,a[2]+footOffset],[a[0],a[1]-.2,a[2]],.89,.47,7);
   k.pipe('metal',[a[0]-.46,a[1]-3.8,a[2]],[a[0]+2.2,a[1]-.24,a[2]],.22,.22,6);
  }
 }
}
function publicHall(k:Kit,x:number,y:number,z:number,style:number):void{
 const n=18,arcs:Vec3[][]=[];
 const outline=(a:number,scale:number,h:number):Vec3=>[x+scale*(7.9*Math.cos(a)+1.45*Math.cos(2*a)),y+h,z+scale*4.23*Math.sin(a)-.10*h];
 const ring=(scale:number,h:number):Vec3[]=>Array.from({length:n},(_,i)=>outline(i*2*Math.PI/n,scale,h));
 skin(k,'porcelain',[ring(.55,0),ring(1.0,3.5),ring(1.06,4.15)]);
 skin(k,'lantern-glaze',[ring(.99,4.18),ring(.84,8.29)]);
 for(let i=0;i<n;i++){
  const a=i*2*Math.PI/n,b=(i+1)*2*Math.PI/n;
  k.pipe('metal',outline(a,.99,4.18),outline(a+.08,.84,8.29),.14,.14,6);
  if(i%3!==1)k.pipe(style===1?'ice':'amber',outline(a,1.01,4.6),outline(b,1.01,4.6),.18,.18,6);
 }
 for(let i=0;i<=12;i++){
  const u=i/12,s=Math.sin(Math.PI*u),xx=x-8.7+17.7*u,w=.34+4.59*s,yy=y+7.3+2.8*s+u*2.0;
  arcs.push([[xx,yy-.30,z-w],[xx,yy+.1,z-w],[xx,yy+.96,z-.36*w],[xx,yy+1.50,z+.31*w],[xx,yy+1.19,z+w],[xx,yy+.76,z+w],[xx,yy+.70,z-.12*w]]);
 }
 skin(k,'bronze',arcs);
 const mast=outline(.38,.52,9);
 k.pipe('metal',mast,[mast[0]-.85,mast[1]+5,mast[2]],.28,.14,8);
 k.pipe('signal',[mast[0]-.85,mast[1]+5,mast[2]],[mast[0]-.87,mast[1]+5.5,mast[2]],.21,.18,6);
}
function plantServiceRoof(k:Kit,x:number,y:number,z:number,h:number,seed:number):void {
 // A short bed of shrubs follows the drained edge of the service roof.
 for(let i=0;i<3;i++){
  const cx=x-1.68+i*1.36,cz=z-.64+.31*Math.sin(seed+i);
  k.pipe(i%2?'leaf':'garden',[cx,y+h+.36,cz],[cx+.13,y+h+1.38+i*.18,cz],.81,.49,7);
 }
}

export function lanternQuarter(k:Kit,style:number):void{
 function buildTerraceBay(terrace:number,bay:number,x:number,y:number,z:number,seed:number):void {
  if(terrace===3&&bay===style+1){publicHall(k,x,y-.4,z,style);return;}
  if(style===0&&terrace===0&&bay===4){chartHouse(k,x,y,z);return;}
  if(style===0&&terrace===0&&bay===5){accumulatorStation(k,x+5,y,z+8.20);return;}
  const h=4.05+(seed%7)*.27,w=7+.30*(seed%6),d=5.9+(seed%3)*.63;
  if(style===0&&terrace===0&&bay>=1&&bay<=3)marketStall(k,bay);
  else homestead(k,x,y,z,w,h,d,seed);
  // Rain reaches the collector through an open bay in the upper terrace.
  const overCollector=style===0&&terrace===0&&bay===2;
  if(!overCollector&&(bay+terrace)%3!==0&&terrace!==3)homestead(k,x-.71,y+h+.33,z-.35,w*.73,h*.76,d*.78,seed+11);
  else if((bay+terrace)%3===0){
   plantServiceRoof(k,x,y,z,h,seed);
  }
 }

 for(let terrace=0;terrace<4;terrace++){
  const street:Vec3[]=[],foundation:Vec3[][]=[],bays=terrace===3?5:6;
  for(let bay=0;bay<bays;bay++){
   const seed=(bay+1)*31+terrace*17+style*13;
   const road=streetPoint(style,terrace,bay),x=road[0]+4.43,y=road[1]-1.3,z=road[2]-3.95-(style===0&&terrace===0&&bay>=4?1.86:0);
   street.push(road);
   const setback=style===0&&terrace===1?4.7:0;
   const section=(xx:number):Vec3[]=>[[xx,-4,z-5.45],[xx,-4,z+2.7-setback],[xx,y-2.65,z+2.23-setback],[xx,y-.66,z+3.57-setback],[xx,y-.60,z+3.57-setback],[xx,y-.60,z-5.33]];
   if(bay===0)foundation.push(section(x-4.57));
   foundation.push(section(x+4.57));
   buildTerraceBay(terrace,bay,x,y,z,seed);
  }
  skin(k,'verdigris',foundation);
  promenade(k,street,terrace===2?'mint':'amber',style===0&&terrace===0,style===0&&terrace===1);
  if(terrace>0){
   if(style===0&&terrace===1){
    const lower=streetPoint(style,0,5),upper=street.at(-1)!;
    pressureStair(k,lower,upper);
   }else{
    const a=street[0];
    promenade(k,[[a[0]-8,a[1]-7.04,a[2]+5.52],[a[0]-5.9,a[1]-4,a[2]+2.9],a],'amber');
   }
  }
 }
}
