import {roofJoint} from './observation-roof.ts';
import {cabinFixtures} from './ferry-interior.ts';
import {patch} from './kit.ts';
import type {Kit} from './kit.ts';
import {lettering} from './port-fittings.ts';
import {gangway} from './walkable.ts';
const pi=Math.PI;

export function ferryCabin(k:Kit):void{cabinFixtures(k);
 k.box('cabin-floor',.05,.015,0,7.55,.15,2.64,undefined,1.35);
 k.box('liner',(3.85+roofJoint)*.5,.88,0,3.85-roofJoint,.13,2.23,undefined,2.4);
 for(const s of [-1,1]){
  const lower=s*1.38,upper=s*1.05;
  k.pipe('bronze',[-3.65,.065,lower],[3.85,.065,lower],.049);
  k.pipe('metal',[roofJoint,.77,upper],[3.87,.77,upper],.062);
  for(let bay=3;bay<7;bay++){
   const xx=-2.98+bay*1.01,zz=s*.71;
   k.box('verdigris',xx,.789,zz,.945,.037,.069);
   k.box('satin-lens',xx,.768,zz,.832,.014,.043);
   for(const end of [-1,1]){
    k.box('tread',xx+end*.447,.777,zz,.040,.028,.083);
    k.pipe('metal',[xx+end*.448,.759,zz],[xx+end*.448,.765,zz],.007);
   }
  }
  for(let j=3;j<11;j++){
   const x=-3.59+j*.68;
   if(j>3&&(s>0||j!==5))k.pipe('navy',[x,.025,lower],[x+.055,.785,upper],.045);
   if(j<10){
    const xx=x+.335;
    if(s===1||(j!==4&&j!==5)){
     const left=Math.max(roofJoint,xx-.325),right=xx+.325;
     const pane=patch(1,1,(u,v)=>[[left+(right-left)*u,.062+.692*v,s*(1.377-.307*v)],[0,.405,s*.914]]);
     k.add('glass',pane,[0,0,0]);
    }

    if(j===7)k.box('warm-lens',xx,.805,s*.48,.145,.015,.054);
   }
  }
  for(const x of [-4.26,3.68]){
    for(let j=0;j<6;j++)k.box('navy',x+j*.058,-.41,s*.98,.033,.10,.045);
    k.ell('signal',x,-.22,s*1.40,.041,.058,.049);
  }
  k.pipe('bronze',[-3.26,-.59,s*1.0],[2.95,-.58,s*1.0],.069);
 }
 // The double sliding doorway has clear jambs and a lit threshold facing the gangway.
 const center=-.19;
 for(const xx of [center-.65,center+.65]){
  k.pipe('shell',[xx,.055,-1.39],[xx,.87,-1.07],.087);
  k.pipe('amber',[xx-.062,.07,-1.427],[xx-.062,.83,-1.12],.021);
 }
 k.box('navy',center,.894,-1.11,1.51,.19,.16,undefined,1);
 lettering(k,'BOARD',center,.848,-1.204,.085,'amber',Math.PI);
 k.box('deck',center,.059,-1.30,1.25,.077,.59,undefined,.75);
 for(let j=0;j<5;j++)k.box('ochre',center-.46+j*.23,.106,-1.52,.13,.013,.15);
 k.box('shell',center-.99,.49,-1.32,.57,.75,.071);
 k.box('optic',center-.99,.63,-1.367,.44,.32,.04);
 k.box('metal',center-.76,.39,-1.38,.034,.19,.035);
 for(const side of [-1,1]){const zz=side*.59;k.box('navy',center+1.65,.49,zz,.105,.89,.73);k.box('liner',center+1.586,.64,zz,.018,.24,.34);k.box('mint',center+1.569,.666,zz,.013,.014,.22);}
 k.box('navy',2.9,.48,0,.16,.8,1.98);
 k.box('schedule',2.73,.53,.4,.04,.23,.28);
 for(const x of [1.26,3.1]){
   k.box('steel',x,.983,0,.65,.12,.84,undefined,1.1);
   for(let j=0;j<5;j++)k.box('navy',x-.23+j*.112,1.057,0,.047,.035,.52);
 }
}

export function boardingRamp(k:Kit):void{
 // A lifter with hydraulic feet bears the telescopic gangway above the quay.
 const {x0,x1,z,y,end}=gangway,angle=Math.atan2(y-end,x0-x1),len=Math.hypot(x0-x1,end-y);
 k.box('navy',(x0+x1)/2,(end+y)/2,z,len,.19,1.85,[0,0,angle]);
 for(let j=0;j<=15;j++){
  const u=j/15,x=x0+(x1-x0)*u,h=y+(end-y)*u;
  k.box('deck',x,h+.085,z,(x0-x1)/15+.025,.083,1.72,undefined,.83);
  k.box('bronze',x+(x0-x1)/33,h+.132,z,.035,.017,1.67);
  if(j%3===0)for(const s of [-1,1])k.pipe('metal',[x,h+.1,z+s*.89],[x,h+.93,z+s*.89],.041);
 }
 for(const s of [-1,1])for(const h of [.54,.96])k.pipe('metal',[x0,y+h,z+s*.89],[x1,end+h,z+s*.89],.042);
 for(const s of [-1,1]){
  const zz=z+s*.89;
  k.box('steel',22.8,.115,zz,.73,.23,.54,undefined,.9);
  for(const dx of [-.24,.24])for(const dz of [-.16,.16])k.pipe('metal',[22.8+dx,.22,zz+dz],[22.8+dx,.28,zz+dz],.043);
  k.pipe('ochre',[22.5,.14,zz],[20.2,1.86,zz],.13);
  k.pipe('metal',[20.2,1.86,zz],[19.86,2.47,zz],.09);
 }
}

export function gateMachinery(k:Kit):void{
 for(const s of [-1,1]){
  const x=8+7.73*s;
  k.box('steel',x,5.39,-13.5,2.48,.38,2.54,undefined,2.4);
  for(let i=0;i<10;i++)k.box('deck',x,5.61,-14.52+i*.224,2.37,.065,.16,undefined,.8);
  for(let i=0;i<7;i++){
   const a=(s<0?.60:.08)*pi+i*.047*pi,xx=8+10.5*Math.cos(a),yy=9+10.5*Math.sin(a);
   k.pipe('bronze',[xx,yy,-13.43],[xx,yy,-13.08],.135);
   k.ring('metal',xx,yy,-13.075,.091,.025,2*pi,undefined,16);
  }
  for(const z of [-16.71,-13.29]){
   k.pipe('rubber',[x,4.27,z],[x,5.32,z],.42);
   for(let i=0;i<7;i++)k.ring('metal',x,4.38+i*.13,z,.415,.031,2*pi,[pi/2,0,0],24);
  }
 }
 for(const z of [-16.29,-13.71]){
  for(const y of [13.48,14.24])k.pipe('red',[.18,y,z],[15.82,y,z],.087);
  for(let i=0;i<13;i++){
   const x=.3+i*1.16;k.pipe('metal',[x,13.52,z],[x+.56,14.19,z],.045);
   k.pipe('red',[x+.56,14.19,z],[x+1.12,13.52,z],.059);
  }
 }
}
export function samplingGantry(k:Kit):void{
 const x=-12.4,z=-3;
 // Two articulated parallelogram links keep the pipette head vertical above its bath.
 for(const dz of [-.38,.38]){
  const zz=z+dz;
  k.pipe('shell',[x-2.59,5.47,zz],[x-.51,4.73,zz],.22,.17);
  k.pipe('bronze',[x-2.52,5.74,zz],[x-.39,5.04,zz],.07);
  k.pipe('navy',[x-.49,4.72,zz],[x,3.43,zz],.19,.14);
  k.pipe('metal',[x-.47,4.31,zz],[x-.17,3.58,zz],.071);
  for(const [xx,yy] of [[x-2.55,5.51],[x-.48,4.76],[x,3.45]]){
   k.pipe('rubber',[xx,yy,zz-.13],[xx,yy,zz+.13],.245);
   k.pipe('metal',[xx,yy,zz-.15],[xx,yy,zz+.15],.114);
  }
 }
 // The wet well and two feed lines join the analyser to the growing beds.
 k.pipe('steel',[x,.04,z],[x,.55,z],.88);
 k.pipe('water',[x,.55,z],[x,.579,z],.817);
 k.ring('bronze',x,.6,z,.854,.054,2*pi,[pi/2,0,0],48);
 for(const zz of [z-.28,z+.28]){
  k.pipe('metal',[-14.22,.31,zz],[x,.31,zz],.084);
  for(const xx of [-14,-13.3])k.ring('ochre',xx,.31,zz,.097,.024,2*pi,[0,pi/2,0],16);
 }
 k.pipe('metal',[x,2.41,z],[x,3.63,z],.169);
}
export function samplingHead(k:Kit):void{
 const x=-12.4,z=-3;
 for(let j=0;j<7;j++){
  const a=j*2*pi/7,xx=x+.47*Math.cos(a),zz=z+.47*Math.sin(a);
  k.pipe('navy',[xx,2.3,zz],[xx,2.57,zz],.105);
  k.pipe('glass',[xx,1.75,zz],[xx,2.31,zz],.10);
  k.pipe('water',[xx,1.76,zz],[xx,1.96+j*.024,zz],.083);
  k.ring('bronze',xx,2.24,zz,.107,.017,2*pi,[pi/2,0,0],20);
  k.ring('metal',xx,1.77,zz,.103,.015,2*pi,[pi/2,0,0],20);
 }
 k.box('navy',x,3.12,z,1.14,.68,.81,undefined,1.15);
 k.box('shell',x,2.99,z+.43,.91,.31,.07,undefined,.93);
 for(let j=0;j<7;j++)k.box('rubber',x-.35+j*.113,3.21,z+.46,.062,.061,.04);
 k.box('liner',x+.575,3.12,z,.025,.53,.74,undefined,1.4);
 k.box('navy',x+.595,3.17,z,.036,.31,.52);
 k.box('schedule',x+.619,3.17,z,.013,.246,.432);
 for(const dz of [-.29,.29])k.pipe('metal',[x+.599,2.98,z+dz],[x+.63,2.98,z+dz],.027);
 for(let j=0;j<4;j++){const xx=x-.34+j*.21;k.pipe('rubber',[xx,2.83,z+.29],[xx,2.69,z+.37],.028);k.ring('bronze',xx,2.83,z+.29,.041,.008,2*pi,[pi/2,0,0],18);}
 for(const s of [-1,1]){
  k.pipe('bronze',[x+s*.38,2.81,z],[x+s*.38,1.86,z],.045);
  k.pipe('metal',[x+s*.38,1.85,z],[x+s*.38,1.52,z],.021);
  k.ell('ice',x+s*.38,1.52,z,.033,.019,.033);
 }
 for(let j=0;j<12;j++){
  const a=j/12*pi*2;
  k.pipe('metal',[x+.44*Math.cos(a),2.36,z+.44*Math.sin(a)],[x+.44*Math.cos(a),2.44,z+.44*Math.sin(a)],.032);
 }
}

export function floodgateCladding(k:Kit):void{
 const z=-15,cx=8,cy=9;
 const profile:readonly (readonly [number,number])[]=[[8.93,-1.05],[9.09,-1.49],[9.33,-1.63],[10.00,-1.64],[10.48,-1.41],[10.64,-1.08],[10.64,1.08],[10.48,1.41],[10,1.64],[9.33,1.63],[9.09,1.49],[8.93,1.05],[8.93,-1.05]];
 for(let i=0;i<48;i++){
   const a=i*2*pi/48+.006,span=2*pi/48-.012;
   const shell=patch(4,profile.length-1,(u,v)=>{
    const n=Math.round(v*(profile.length-1)),[r,dz]=profile[n],aa=a+u*span;
    const prev=profile[Math.max(0,n-1)],next=profile[Math.min(profile.length-1,n+1)];
    const nr=next[1]-prev[1],nz=prev[0]-next[0],mag=Math.hypot(nr,nz)||1;
    return [[cx+r*Math.cos(aa),cy+r*Math.sin(aa),z+dz],[nr/mag*Math.cos(aa),nr/mag*Math.sin(aa),nz/mag]];
   });
   k.add(i%8===0?'navy':'red',shell,[0,0,0]);
   const angle=a+span*.5,c=Math.cos(angle),s=Math.sin(angle);
   if(i%3===0){
    for(const dz of [-1.67,1.67]){
      for(const radius of [9.38,9.91])k.pipe('metal',[cx+radius*c,cy+radius*s,z+dz],[cx+radius*c,cy+radius*s,z+dz+Math.sign(dz)*.063],.071);
      k.box('bronze',cx+9.62*c,cy+9.62*s,z+dz,.11,.54,.042,[0,0,angle]);
    }
   }
   if(i%4!==0){
    for(const side of [-1,1]){
     const r=8.98,aa=a+.013,bb=a+span-.013;
     k.pipe(i%6?'signal':'amber',[cx+r*Math.cos(aa),cy+r*Math.sin(aa),z+side*1.23],[cx+r*Math.cos(bb),cy+r*Math.sin(bb),z+side*1.23],.029);
    }
   }
 }
}
