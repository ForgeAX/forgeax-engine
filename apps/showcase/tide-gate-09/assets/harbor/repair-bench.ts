import {textStrokes} from '@forgeax/engine/modeling';
import type {Kit} from './kit.ts';
const tau=Math.PI*2;
function label(k: Kit,text: string,x: number,y: number,z: number,height: number,material: string): void{
 for(const line of textStrokes(text,{height,align:'center',tracking:.018}).unwrap()){
  for(let i=1;i<line.length;i++){const a=line[i-1],b=line[i];k.pipe(material,[x-a[0],y+a[1],z],[x-b[0],y+b[1],z],height*.04);}
 }
}
function cable(k: Kit,points: readonly (readonly [number, number, number])[],r: number,tint='rubber'): void{
 for(let j=1;j<points.length;j++)k.pipe(tint,points[j-1],points[j],r);
}
function hangingLight(k: Kit,x: number,y: number,z: number): void{
 k.pipe('rubber',[x,5.5,z],[x,y+.19,z],.026);
 k.pipe('bronze',[x,y,z],[x,y+.21,z],.33,.09);
 k.ell('amber',x,y-.025,z,.26,.054,.26);
 k.ring('metal',x,y-.046,z,.269,.017,tau,[Math.PI/2,0,0],20);
 for(let i=0;i<6;i++){const a=i*tau/6;k.pipe('metal',[x+.25*Math.cos(a),y-.03,z+.25*Math.sin(a)],[x+.145*Math.cos(a),y-.19,z+.145*Math.sin(a)],.012);}
}
export function repairBench(k: Kit): void{
 const x=-13.55,z=22.85;
 // The worktop terminates a cable-testing station, with the live tester at its left end.
 k.box('steel',x,.52,z,3.74,1.03,.87,undefined,2);
 k.box('rubber',x,1.1,z,4.04,.16,1.2);
 k.box('bronze',x,1.2,z,4.06,.047,1.22);
 for(let col=0;col<3;col++)for(let row=0;row<4;row++){
  const xx=x-1.2+col*1.18,yy=.2+row*.216;
  k.box(col===1?'ochre':'navy',xx,yy,z-.456,1.1,.188,.036,undefined,1.17);
  k.box('metal',xx,yy+.044,z-.489,.43,.032,.029);
 }
 for(const s of [-1,1])k.pipe('rubber',[x+s*1.86,1.16,z+.37],[x+s*1.86,3.45,z+.37],.07);
 k.box('steel',x,2.32,z+.36,3.85,1.94,.13,undefined,1.7);
 k.box('navy',x-1.22,2.38,z+.14,1.12,.8,.23,undefined,1.2);
 k.box('optic',x-1.22,2.4,z+.012,.96,.63,.035);
 for(let i=1;i<28;i++){
  const at=(j: number): [number, number, number]=>[x-1.65+j*.032,2.39+.11*Math.sin(j*.39)+.038*Math.sin(j*1.45),z-.014];
  k.pipe('mint',at(i-1),at(i),.009);
 }
 label(k,'FEED 09',x-1.21,2.04,z-.016,.081,'white');
 for(let i=0;i<11;i++){
  const xx=x-.48+i*.211,yy=2.66+.12*Math.sin(i*2.79);
  k.pipe('metal',[xx,yy,z+.24],[xx-.038,yy-.48,z+.17],.025);
  if(i%3===0)k.ring('metal',xx,yy,z+.17,.07,.019,tau,undefined,16);
  else k.box(i%2?'ochre':'navy',xx-.039,yy-.43,z+.17,.068,.19,.056);
  k.pipe('bronze',[xx,yy,z+.15],[xx,yy,z+.26],.017);
 }
 for(let i=0;i<4;i++){const xx=x+.33+i*.32;k.pipe('shell',[xx,1.24,z-.11],[xx,1.58+(i%2)*.13,z-.11],.107);k.box('red',xx,1.47,z-.227,.12,.062,.013);}
 for(const xx of [x-1.39,x+.95])hangingLight(k,xx,3.38,z-.48);
 for(let i=0;i<3;i++){
  const pts: [number, number, number][]=[];for(let j=0;j<=12;j++){const u=j/12;pts.push([x-1.44+2.85*u,4.75-1.31*Math.sin(Math.PI*u),z+.12+i*.065]);}cable(k,pts,.024);
 }
 // A hose connects the service robot to its actual reel underneath the diagnostic station.
 for(let j=0;j<11;j++)k.ring('rubber',x+1.34,.63,z-.69-j*.038,.38,.032,tau,undefined,24);
 for(const dz of [-.67,-1.12])k.ring('ochre',x+1.34,.63,z+dz,.44,.05,tau,undefined,32);
 const pts: [number, number, number][]=[];for(let j=0;j<=40;j++){
  const a=j/40,u=a*4.9;
  pts.push([x+1.34+2.61*a+.22*Math.sin(u*2),.055+.53*Math.exp(-a*15),z-1.09-3.34*a+.16*Math.sin(u*2.6)]);
 }cable(k,pts,.032);
 for(let i=0;i<7;i++)k.box('ochre',-12.4+i*.39,.034,20.29,.13,.017,.46,[0,-.46,0]);
 for(const sx of [-1,1]){
  const xx=-10.02+sx*.34;
  for(let j=0;j<8;j++)k.box('metal',xx+.042*Math.sin(j),.045,18.83+j*.065,.14,.011,.030);
 }
}
