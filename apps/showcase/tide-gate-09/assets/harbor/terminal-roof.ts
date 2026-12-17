import {patch} from './kit.ts';
import type {Kit} from './kit.ts';

type Point3=[number,number,number];

function roofPoint(u:number,z:number):Point3{
 const x=21.53+u*12.42+.32*Math.cos(z*.095)*(1-u);
 const y=6.42+1.88*(u-.24)**2+.42*Math.sin(z*.109)*(1-u)+.22*Math.cos(z*.112)*u;
 return [x,y,z];
}
export function terminalRoof(k:Kit):void{
 for(let bay=0;bay<10;bay++){
  const z0=-26.2+bay*6.02;
  for(let band=0;band<6;band++){
   const left=band/6,right=(band+1)/6;
   const mat=band===2||band===4?'glass':'shell';
   for(const underside of [false,true]){
    if(mat==='glass'&&underside)continue;
    const surface=patch(5,5,(u,v)=>{
     const xx=left+(right-left)*(underside?u:1-u),pos=roofPoint(xx,z0+v*5.99);
     const a=roofPoint(xx+.001,pos[2]),b=roofPoint(xx,pos[2]+.01),dydu=(a[1]-pos[1])/(a[0]-pos[0]),dydz=(b[1]-pos[1])/.01;
     const n:Point3=[-dydu,1,-dydz],l=Math.hypot(...n),sgn=underside?-1:1;
     return [[pos[0],pos[1]-(underside?.16:0),pos[2]],n.map(v=>v*sgn/l)];
    });
    k.add(underside?'steel':mat,surface,[0,0,0],[1,1,1],undefined,2.5);
   }
   for(const zz of [z0+.075,z0+3.0]){
    let prev=roofPoint(left,zz);
    for(let n=1;n<=5;n++){
     const pt=roofPoint(left+(right-left)*n/5,zz);
     k.pipe('metal',[prev[0],prev[1]-.16,zz],[pt[0],pt[1]-.16,zz],.063);
     prev=pt;
    }
   }
   for(let n=0;n<4;n++){
    const zz=z0+n*1.5,a=roofPoint(left,zz),b=roofPoint(left,zz+1.5);
    k.pipe(band===0?'violet':'bronze',[a[0],a[1]-.19,a[2]],[b[0],b[1]-.19,b[2]],band===0?.07:.036);
   }
  }
  const zz=z0+2.44;
  for(const u of [.2,.89]){
   const end=roofPoint(u,zz),start:Point3=[28.22,3.25,zz+.76];
   for(let j=0;j<6;j++){
    const f=j/6,g=(j+1)/6;
    const pos=(t:number):Point3=>[start[0]+(end[0]-start[0])*(t*t*.39+t*.61),start[1]+(end[1]-start[1])*(1-(1-t)**1.65),start[2]+(end[2]-start[2])*t];
    k.pipe('shell',pos(f),pos(g),.256-.112*f,.256-.112*g);
   }
  }
 }
}
