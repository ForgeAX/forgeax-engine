import {lockServiceGallery} from './lock-service-gallery.ts';
import {roofJoint} from './observation-roof.ts';
import {cargoPontoon} from './cargo-pontoon.ts';
import {lockLookout} from './lock-lookout.ts';
import {cableProofBay} from './cable-proof-bay.ts';
import {escarpment} from './escarpment.ts';
import {basinSurface} from './basin-surface.ts';
import {glasshouseRoof} from './glasshouse-roof.ts';
import {drainageRidge} from './drainage-ridge.ts';
import {ropeLoft} from './rope-loft.ts';
import {maintenanceRoof} from './slip-roof.ts';
import {transferBearer,transferHouse} from './transfer-hall.ts';
import {terminalRoof} from './terminal-roof.ts';
import {repairBench} from './repair-bench.ts';
import {estuary} from './estuary.ts';
import {ferryCabin,boardingRamp,gateMachinery,samplingGantry,floodgateCladding} from './harbor-machines.ts';
import {flightControl} from './flight-control.ts';
import {streetHardware} from './canal-architecture.ts';
import {patch} from './kit.ts';
import type {Kit} from './kit.ts';
import {shopFit,labFit,terminalFit,gateFit} from './port-fittings.ts';
import {mechanism,opticalHead,undercarriage} from './service-parts.ts';
import {paths} from './walkable.ts';
type Point3=[number,number,number];
const pi=Math.PI;
let state=90451;function random():number{state=(Math.imul(state,1664525)+1013904223)>>>0;return state/4294967296;}
function post(k:Kit,x:number,z:number,tint:string):void{
  k.pipe('rubber',[x,.02,z],[x,.16,z],.19);k.pipe('metal',[x,.15,z],[x,1.08,z],.065);
  k.pipe('navy',[x,.8,z],[x,1.08,z],.11);k.ell(tint,x,1.08,z,.075,.038,.075);
}
function balustrade(k:Kit,x:number,z:number,ex:number,ez:number,count:number,tint:string):void{
  for(let i=0;i<=count;i++)post(k,x+(ex-x)*i/count,z+(ez-z)*i/count,tint);
  for(const h of [.39,.98])k.pipe('metal',[x,h,z],[ex,h,ez],h===.98?.045:.025);
}
export function gate(k:Kit):void{gateFit(k);gateMachinery(k);floodgateCladding(k);
  const x=8,y=9,z=-15,r=9.9;
  for(const d of [-1.22,1.22]){
    k.ring('red',x,y,z+d,r,.53);k.ring('rubber',x,y,z+d,r-.64,.23);k.ring('red',x,y,z+d,r+.58,.19);
    for(let i=0;i<64;i++){
      const a=i*2*pi/64,cs=Math.cos(a),sn=Math.sin(a);
      k.box('red',x+cs*r,y+sn*r,z+d,1.03,.91,.78,[0,0,a]);
      if(i%2===0)k.box('metal',x+cs*(r+.58),y+sn*(r+.58),z+d,.12,.58,.43,[0,0,a]);
    }
  }
  for(let i=0;i<56;i++){
    const a=i*2*pi/56,b=a+2*pi/56,A:Point3=[x+r*Math.cos(a),y+r*Math.sin(a),z-1.22],B:Point3=[x+r*Math.cos(b),y+r*Math.sin(b),z+1.22];
    k.pipe('red',A,B,.115);k.pipe('metal',A,[A[0],A[1],z+1.22],.11);
    if(i%7===0){k.box('steel',B[0],B[1]+.32,B[2],.61,.4,.58);k.ell('signal',B[0],B[1]+.6,B[2],.16,.12,.16);}
  }
  for(const dx of [-7.2,7.2]){
    k.pipe('verdigris',[x+dx,5.28,z],[x+dx+Math.sign(dx)*1.58,4.96,z],.26,.34,10);
    k.box('red',x+dx,5.3,z,1.32,1.1,2.9);
    k.pipe('rubber',[x+dx,5.5,z],[x+dx,15.7,z],.16);
  }
  k.box('steel',x,13.2,z,16,.66,2.2,undefined,2.1);
  for(let i=-7;i<=7;i++){k.pipe('red',[x+i,13.5,z+1],[x+i+.5,14,z+1],.065);}
  lockServiceGallery(k);
}
export function workshop(k:Kit):void{shopFit(k);repairBench(k);maintenanceRoof(k);cableProofBay(k);

  k.box('steel',-20,2.8,23,.42,5.6,19,undefined,3);
  ropeLoft(k);
  for(const z of [16.6,22,27.4,32.8]){
    k.pipe('metal',[-14.1,5.09,z],[-9.46,5.09,z],.10);
    k.pipe('bronze',[-19.45,4.8,z],[-4.3,4.8,z],.09);k.box('amber',-11.2,5.22,z,2.2,.07,.13);
  }
  for(let i=0;i<10;i++){
    const x=-18+i*1.44;k.box('navy',x,1.09,32.88,1.35,2.18,.97);
    k.box('steel',x,1.18,32.36,1.22,1.92,.06,undefined,1.35);
    k.box('amber',x+.41,1.67,32.3,.034,.18,.02);
  }
  k.box('rubber',-18.6,1,22,1.5,.18,10);for(let i=0;i<19;i++){
    const z=17.6+i*.47;k.box('metal',-19.58,2.13,z,.12,.42,.07,[.16,0,0]);k.box('ochre',-18.4,1.22,z,.2,.25,.24);
  }
  for(let i=0;i<7;i++)k.ring('rubber',-18.9,3.35,24+i*.09,.59-i*.008,.042,2*pi,[0,pi/2,0]);
}
export function conservatory(k:Kit,distant=false):void{state=172;labFit(k,random,distant);samplingGantry(k);
  const x=-13;
  for(let z=-12;z<=10;z+=2){
    k.pipe('metal',[x-6,0,z],[x-6,2.9,z],.09);
    if((z+12)%6===0){
     k.pipe('shell',[x+4.78,.02,z],[x+4.99,2.43,z],.112,.086);
     k.pipe('metal',[x+4.99,2.43,z],[x+6,2.91,z],.086);
     k.pipe('bronze',[x+4.98,2.17,z],[x+5.68,2.81,z],.043);
    }
    k.ring('metal',x,2.9,z,6,.1,pi,[0,0,0],40);
    if(z%8===0)k.pipe('ice',[x-1,8.65,z],[x+1,8.65,z],.045);
  }
  glasshouseRoof(k);
  for(let i=0;i<14;i++){
    const a=i*pi/14;
    k.pipe('metal',[x+6*Math.cos(a),2.9+6*Math.sin(a),-12],[x+6*Math.cos(a),2.9+6*Math.sin(a),10],.034);
    if(i>=5&&i<9)continue;
    for(const [za,zb] of [[-12,-5.45],[-5.45,1.90],[1.90,10]] as const){
     const pane=patch(4,1,(u,v)=>{
      const theta=(i+.008+.984*u)*pi/14,c=Math.cos(theta),d=Math.sin(theta);
      return [[x+6*c,2.9+6*d,za+.025+v*(zb-za-.050)],[c,d,0]];
     });
     k.add('glass',pane,[0,0,0]);
    }
  }
  for(let j=0;j<3;j++){
    const z=-8+j*6.4;k.box('shell',-16.6,.28,z,5.8,.56,5.8,undefined,3.4);
    k.box('filter-water',-16.6,.580,z,5.4,.04,5.4,undefined,1);k.box('mint',-13.78,.55,z,.055,.085,5.6);
  }
  k.pipe('navy',[-15,5.8,-11],[-15,5.8,9],.2);
  k.box('shell',-13.9,5.58,-3,3.5,.7,1.12);k.box('shell',-12.4,4.59,-3,.46,1.89,.6);
  k.pipe('metal',[-12.4,4.5,-3],[-12.4,2.05,-3],.11);
  k.box('rubber',-18.7,1.72,-7,1.05,.77,2.05);k.box('violet',-18.1,1.72,-7,.13,.48,1.71);
}
export function terminal(k:Kit):void{terminalFit(k);boardingRamp(k);terminalRoof(k);transferHouse(k);

  for(let z=-23;z<30;z+=6){
    if(z===13||z===19)transferBearer(k,z);
    else k.pipe('shell',[28.8,0,z],[28.25,3.45,z],.42,.27);

    k.box('ice',27.6,6.52,z,1.7,.04,.11);
    if(z!==13&&z!==19){
     k.box('bronze',31,0.52,z,1.16,.11,2.1);
     for(const dz of [-.71,.71])k.box('rubber',31,.28,z+dz,.9,.51,.13);
    }
  }
  for(const z of [-16,-11,-6]){
    k.box('shell',26.1,.57,z,.46,1.14,1.5);k.box('mint',26.1,1.15,z,.22,.06,.52);
  }

}
export function city(k:Kit):void{
 estuary(k);flightControl(k);drainageRidge(k);escarpment(k);cargoPontoon(k);
}

export function quays(k:Kit):void{streetHardware(k);
  for(const [a,b,c,d] of paths)k.box('paving',(a+b)/2,-.57,(c+d)/2,b-a,1.14,d-c,undefined,3.1);
  for(const [x,z,ex,ez,n] of [[-3.12,-24.9,-3.12,24.9,17],[22.12,-24.9,22.12,6.38,12],[22.12,8.64,22.12,24.9,6],[-3,-25.1,22,-25.1,10],[-3,25.1,22,25.1,9]] as const)balustrade(k,x,z,ex,ez,n,'ice');
  for(let i=0;i<20;i++){
    const z=-27+i*3;k.box('bronze',-4.75,.011,z,.07,.022,2.9);
    k.box('deck',-4.94,.013,z,.23,.024,2.9,undefined,.72);
  }
}

export function technician(k:Kit):void{
  mechanism(k);opticalHead(k);undercarriage(k);
  for(const sx of [-1,1])for(const sz of [-1,1]){
    const hip:Point3=[sx*.44,.74,sz*.27],knee:Point3=[sx*.65,.43,sz*.46],foot:Point3=[sx*.61,.12,sz*.55];
    k.pipe('ochre',hip,knee,.106);k.pipe('metal',knee,foot,.067);

  }
  k.pipe('metal',[.13,.95,.04],[.19,1.29,.05],.07);
  k.box('rubber',.2,1.39,.248,.54,.19,.08);
  for(const xx of [.07,.33]){k.pipe('metal',[xx,1.4,.23],[xx,1.4,.314],.1);k.ell('mint',xx,1.4,.322,.065,.065,.021);}
  for(let i=0;i<14;i++)k.ring('rubber',-.32,.91,-.27+i*.04,.28,.033);
  for(const zz of [-.32,.31])k.ring('ochre',-.32,.91,zz,.33,.045);
  for(let i=0;i<6;i++)k.box('rubber',-.28+i*.1,.83,.42,.048,.12,.025);
}

export function skimmer(k:Kit):void{
  for(const a of [-.57,.57]){k.ell('navy',a,0,0,.24,.25,1.37);k.box('shell',a,.16,0,.32,.17,1.78);k.ell('mint',a,.28,.72,.07,.05,.07);}
  k.box('rubber',0,.09,0,1.24,.15,1.3);
  for(let n=0;n<18;n++)k.box('metal',0,.14+n*.013,.86-n*.078,.79,.038,.034);
  k.box('ochre',0,.38,-.54,.81,.36,.52);k.pipe('metal',[0,.5,-.6],[0,.97,-.6],.042);k.ell('ice',0,.98,-.6,.15,.05,.15);
}

export function ferry(k:Kit):void{
  const sections:readonly Point3[]=[[-6,.16,.24],[-5,.81,.7],[-3.6,1.31,1],[1.8,1.42,1.08],[3.8,1.24,.91],[5,.94,.65],[6,.3,.32],[6.15,.03,.09]];
  // Split the old central shell at the glazing joint so its hidden crown
  // cannot run through the observation bay. Retain the old longitudinal UVs.
  const split=(roofJoint-sections[2][0])/(sections[3][0]-sections[2][0]);
  const rows=[0,1,2,2+split,3,4,5,6,7];
  const hull=patch(32,rows.length-1,(u,v)=>{
   const t=rows[Math.round(v*(rows.length-1))],i=Math.min(6,Math.floor(t)),f=t-i;
   const [x,rz,ry]=sections[i].map((n,j)=>n+(sections[i+1][j]-n)*f),a=-u*2*pi;
   return [[x,ry*Math.sin(a),rz*Math.cos(a)],[0,Math.sin(a),Math.cos(a)]];
  },(i,j)=>!(j<=2&&i>=16)&&!((j===3||j===4)&&(i>=28||(i>=16&&i<20))));
  const uv=hull.attributes.uv as number[];
  for(let j=0;j<rows.length;j++)for(let i=0;i<=32;i++)uv[2*(33*j+i)+1]=rows[j]/7;
  k.add('shell',hull,[0,0,0]);ferryCabin(k);lockLookout(k);
  for(const side of [-1,1]){
    k.ell('navy',-.3,-.28,side*1.17,4.55,.22,.26);
    k.ell('optic',3.95,.27,side*.89,1.33,.36,.32);
    for(const xx of [-3.6,2]){
      k.pipe('navy',[xx,-.24,side*.94],[xx-.35,-.48,side*1.81],.2);
      // The rotating outrigger runs on a clamped axle. A separate damper
      // bears on the rail above it and retracts as the fan folds into its shoe.
      for(const zoff of [1.36,1.67]){
        const a=(zoff-.94)/(.87),px=xx-.35*a,py=-.24-.24*a;
        k.pipe('verdigris',[px-.11,py,side*zoff],[px+.11,py,side*zoff],.227);
        k.pipe('bronze',[px+.097,py,side*zoff],[px+.139,py,side*zoff],.183);
        for(let b=0;b<6;b++){
          const angle=2*pi*b/6,yy=py+.14*Math.cos(angle),sz=side*zoff+.14*Math.sin(angle);
          k.pipe('metal',[px+.139,yy,sz],[px+.162,yy,sz],.026);
        }
      }
      k.pipe('ochre',[xx+.32,-.16,side*1.12],[xx+.17,-.31,side*1.47],.077);
      k.pipe('metal',[xx+.17,-.31,side*1.47],[xx+.04,-.43,side*1.73],.051);
      const zz=side*1.92;
      k.ring('shell',xx,-.47,zz,.59,.16,2*pi,[pi/2,0,0],32);
      k.pipe('rubber',[xx,-.56,zz],[xx,-.48,zz],.53);
      for(let i=0;i<10;i++){const a=i*pi/5;k.box('metal',xx+.26*Math.cos(a),-.465,zz+.26*Math.sin(a),.44,.035,.11,[0,-a,0]);}
      k.box('ice',xx,-.65,zz,.36,.04,.13);
    }
  }
  for(const side of [-1,1])k.ell('navy',-5.14,-.27,side*.53,.69,.34,.075,[0,0,-.34]);
  k.box('signal',-5.53,1.345,0,.10,.035,.07);
}
export function basin(k:Kit):void{
 k.add('channel',basinSurface(),[0,0,0]);
}
