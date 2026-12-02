import {patch} from './kit.ts';
import type {Kit,Vec3} from './kit.ts';

const tau=Math.PI*2;
function towerShell(k:Kit,mat:string,x:number,z:number,sections:readonly Vec3[],sides=16):void{
 const mesh=patch(sides,sections.length-1,(u,v)=>{
  const i=Math.round(v*(sections.length-1)),[y,rx,rz]=sections[i],a=-u*tau;
  return [[x+rx*Math.cos(a),y,z+rz*Math.sin(a)],[Math.cos(a),0,Math.sin(a)]];
 });
 k.add(mat,mesh,[0,0,0],[1,1,1],undefined,4.8);
}
function gallery(k:Kit,x:number,y:number,z:number,rx:number,rz:number,lights:string):void{
 towerShell(k,'shell',x,z,[[y-.65,rx*.81,rz*.81],[y-.15,rx,rz],[y+.05,rx,rz]],28);
 towerShell(k,'lantern-glaze',x,z,[[y+.05,rx*.974,rz*.974],[y+1.45,rx*.932,rz*.932]],28);
 towerShell(k,'navy',x,z,[[y+1.47,rx*.94,rz*.94],[y+1.73,rx*.98,rz*.98]],28);
 for(let n=0;n<28;n++){
  const a=tau*n/28,b=a+tau/28;
  const p=(angle:number,h:number,r:number):Vec3=>[x+rx*r*Math.cos(angle),h,z+rz*r*Math.sin(angle)];
  k.pipe('metal',p(a,y+.04,.982),p(a,y+1.47,.945),.082);
  k.pipe(lights,p(a,y-.03,1.001),p(b,y-.03,1.001),.04);
 }
}
function dish(k:Kit,x:number,y:number,z:number,a:number):void{
 const bowl=patch(24,6,(u,v)=>{
  const r=v*2.14,b=tau*u,sa=Math.sin(a),ca=Math.cos(a);
  const side=r*Math.cos(b),up=r*Math.sin(b),depth=r*r*.182;
  return [[x+side*ca+depth*sa,y+up,z+side*sa-depth*ca],[sa*.76,up*.29,-ca*.76]];
 });
 k.add('shell',bowl,[0,0,0]);
 k.pipe('metal',[x,y-.9,z],[x,y,z],.12);
}
export function flightControl(k:Kit):void{
 const x=35,z=-48;
 towerShell(k,'steel',x,z,[[-1,5.2,4.9],[4,6.0,5.7],[6,4.35,4.5],[25,2.4,2.65],[30,3.2,3.1]],12);
 for(let i=0;i<6;i++){
  const a=i*tau/6,c=Math.cos(a),s=Math.sin(a);
  k.pipe('shell',[x+5.6*c,.07,z+5.3*s],[x+2.68*c,24.4,z+2.85*s],.58,.30);
  k.pipe('bronze',[x+4.3*c,5.8,z+4.49*s],[x+2.52*c,24,z+2.68*s],.17);
 }
 gallery(k,x,21,z,5.8,4.9,'mint');gallery(k,x,28.7,z,8.1,6.15,'ice');
 gallery(k,x,31.4,z,7.0,5.4,'amber');
 towerShell(k,'shell',x,z,[[33.13,6.81,5.30],[34.55,3.76,3.35],[34.69,2.89,2.59]],28);
 k.pipe('metal',[x,34.65,z],[x,42.2,z],.295,.083);
 for(const side of [-1,1])k.pipe('bronze',[x+side*2.2,34.47,z],[x,39.87,z],.092);
 k.ell('signal',x,42.34,z,.17,.28,.17);dish(k,x-2.84,35.23,z+1.55,.36);
 for(let n=0;n<3;n++){
  const zz=z+1.2+n*.79;
  k.pipe('navy',[x+2.31,34.4,zz],[x+2.49,37.5+n*.5,zz],.092);
  k.ell('ice',x+2.49,37.53+n*.5,zz,.11,.06,.11);
 }
}
