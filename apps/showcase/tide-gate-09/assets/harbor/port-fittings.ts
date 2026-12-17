import {terminalSeats} from './terminal-seats.ts';
import {growFilterBed} from './wetland.ts';
import {textStrokes} from '@forgeax/engine/modeling';
import type {Kit} from './kit.ts';
const pi=Math.PI;
export function lettering(k: Kit,text: string,x: number,y: number,z: number,height: number,mat='white',yaw=0): void{
 const paths=textStrokes(text,{height,align:'center',tracking:.04}).unwrap(),c=Math.cos(yaw),s=Math.sin(yaw);
 for(const path of paths)for(let i=1;i<path.length;i++){
  const at=([u,v]: readonly [number, number]): [number, number, number]=>[x+c*u,y+v,z-s*u];k.pipe(mat,at(path[i-1]),at(path[i]),height*.043);
 }
}
function cabinet(k: Kit,x: number,z: number,w: number,id: string): void{
 k.box('navy',x,1.08,z,w,2.15,.68);k.box('rubber',x,1.14,z-.349,w*.91,1.8,.045);
 for(let col=0;col<3;col++)for(let row=0;row<4;row++){
  const a=x-w*.3+col*w*.3,b=.53+row*.35;k.box(row%2?'metal':'shell',a,b,z-.39,w*.26,.29,.055);
  k.box('rubber',a+.079,b+.045,z-.428,.064,.014,.02);k.ell('mint',a-.09,b+.058,z-.431,.012,.012,.011);
 }
 lettering(k,id,x,1.88,z-.435,.12,'white',pi);
}
function hose(k: Kit,mat: string,pts: readonly (readonly [number, number, number])[],r: number): void{
 for(let j=1;j<pts.length;j++)k.pipe(mat,pts[j-1],pts[j],r);
}
function trolley(k: Kit,x: number,z: number): void{
 for(const xx of [-.62,.62])for(const zz of [-.28,.28]){k.pipe('metal',[x+xx,.19,z+zz],[x+xx,1.16,z+zz],.042);k.ell('rubber',x+xx,.12,z+zz,.115,.115,.056);}
 for(const y of [.25,.65,1.12])k.box('navy',x,y,z,1.46,.075,.71);
 for(let i=0;i<4;i++){const xx=x-.43+i*.28;k.pipe('metal',[xx,1.16,z-.05],[xx,1.16,z+.18],.038);k.pipe('ochre',[xx,1.16,z-.19],[xx,1.16,z-.04],.049);}
}
export function shopFit(k: Kit): void{
 for(let i=0;i<4;i++)cabinet(k,-16+i*2.15,31.93,1.86,'S0'+i);
 trolley(k,-11.85,18.6);trolley(k,-15,24.2);
 for(let j=0;j<3;j++){
  const z=21.5+j*.26;k.pipe('metal',[-16,.04,z],[-13,.04,z],.038);
  hose(k,'rubber',[[-13,.04,z],[-11.5,.042,z-.7],[-10.8,.045,z-1.4],[-10.51,.05,19.23]],.031);
 }
 k.box('steel',-10,.021,18,2.8,.041,2.05,undefined,1.85);
 for(const x of [-11.47,-8.53])k.box('ochre',x,.032,18,.075,.037,2.18);
 k.box('rubber',-13.9,3.2,33.48,5.4,1.18,.07);lettering(k,'CABLE 09',-13.9,3,33.42,.48,'amber',pi);
}
export function labFit(k: Kit,rng: () => number,distant=false): void{
 for(let j=0;j<3;j++){
  const z=-8+j*6.4;
  growFilterBed(k,z,rng,distant);
  for(const edge of [-1,1])k.pipe('metal',[-19.3,.68,z+edge*2.71],[-13.8,.68,z+edge*2.71],.047);
 }
 k.box('steel',-15.8,1.1,9.2,1.74,2.2,.53);
 k.box('rubber',-15.8,1.44,9.49,1.47,.83,.05);
 const graph: [number, number, number][]=[];for(let i=0;i<34;i++)graph.push([-16.45+i*.039,1.44+.21*Math.sin(i*.17)+.04*Math.sin(i*.84),9.528]);hose(k,'mint',graph,.011);
 lettering(k,'02 SALINITY',-15.8,.82,9.51,.107,'white');
 k.box('navy',-11.8,3.24,9.8,3.8,.8,.08);lettering(k,'WATER LAB',-11.8,3.01,9.86,.34,'ice');
}
export function terminalFit(k: Kit): void{
 terminalSeats(k);
 k.box('navy',26.4,3.9,8.6,4.6,1,.15);lettering(k,'BERTH 03',26.4,3.64,8.69,.38,'violet');
 for(const x of [24.45,28.35]){
  k.pipe('metal',[x,4.43,8.6],[x,6.53,8.6],.04);
  k.box('rubber',x,6.51,8.6,.35,.12,.28,undefined,.65);
 }
 for(const z of [6,10]){
  k.pipe('metal',[22.7,0,z],[20.4,1.8,z],.24);k.pipe('navy',[20.4,1.8,z],[19.65,2.16,z],.2);
  k.pipe('ochre',[20.8,1.22,z+.25],[20.05,1.96,z+.25],.067);k.ell('rubber',20.4,1.8,z,.31,.31,.3);
 }
}
export function gateFit(k: Kit): void{
 k.box('red',8,18.69,-13.35,3.28,1.52,.25);
 lettering(k,'09',8,18.1,-13.19,1.16,'white');
 k.box('navy',8,17.8,-13.31,3.61,.39,.22);
 lettering(k,'TIDE CONTROL',8,17.69,-13.18,.205,'ice');
 k.box('red',8.1,14.28,-13.88,4,1.7,.28);lettering(k,'09',8.1,13.73,-13.69,1.12,'white');
}
