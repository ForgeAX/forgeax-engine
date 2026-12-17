import {patch} from './kit.ts';
import type {Kit,Vec3} from './kit.ts';

// The atlas reserves the left column for iris leaves, the middle for petals and
// the right for the brown, ripening wetland seed heads. Each surface keeps its
// own longitudinal UVs through placement and mesh assembly.
function blade(k:Kit,point:(u:number,t:number)=>Vec3,column:number,rows:number,cols:number):void{
 const shape=patch(cols,rows,(u,t)=>{
  const p=point(u,t),a=point(Math.min(1,u+.001),t),b=point(u,Math.min(1,t+.001));
  const x=u>=.999?point(u-.001,t).map((v,i)=>p[i]-v):a.map((v,i)=>v-p[i]);
  const y=t>=.999?point(u,t-.001).map((v,i)=>p[i]-v):b.map((v,i)=>v-p[i]);
  const n:Vec3=[y[1]*x[2]-y[2]*x[1],y[2]*x[0]-y[0]*x[2],y[0]*x[1]-y[1]*x[0]];
  const l=Math.hypot(...n)||1;return [p,n.map(v=>v/l)];
 });
 const uvs=shape.attributes.uv as number[];
 for(let i=0;i<uvs.length;i+=2){uvs[i]=(column+.045+.91*uvs[i])/3;uvs[i+1]=.025+.95*uvs[i+1];}
 k.add('filter-botany',shape,[0,0,0]);
}
function irisLeaf(k:Kit,x:number,y:number,z:number,angle:number,height:number,width:number,lean:number,far:boolean,age:number,phase:number):void{
 // New leaves emerge folded; mature blades spread and twist around their midrib.
 // The oldest outer leaves buckle downward and carry small asymmetric edge scars.
 const curl=(.12+.81*age)*Math.sin(phase),droop=.13+.45*age;
 const fold=.16+.59*(1-age),scar=age>.72,crease=.52+.12*Math.sin(phase*3);
 blade(k,(u,t)=>{
  const across=2*u-1,a=angle+curl*t*t+.13*Math.sin(phase+t*3.6)*t;
  const damaged=scar?Math.exp(-(((t-crease)/.047)**2))*Math.max(0,across)*.42:0;
  const outline=Math.sin(Math.PI*(.017+.978*t))**(.53+.39*age);
  const span=width*(.035+outline)*(1-.96*t**9)*(1-damaged);
  const flank=across*span*(1+.09*Math.sin(phase+t*7)*across);
  const ridge=(1-Math.abs(across))*(fold+.19*(1-t))*span;
  const tipTwist=.41*Math.sin(phase)*t*t,tipHeight=flank*tipTwist;
  const reach=height*(.035*t+lean*t*t+Math.max(0,t-.56)**2*.68*age)+ridge;
  const yy=y+height*(t-droop*t**3)+span*(.19+.12*Math.sin(phase))*(1-across*across)+tipHeight;
  return [x+reach*Math.cos(a)-flank*Math.sin(a),yy,z+reach*Math.sin(a)+flank*Math.cos(a)];
 },0,far?4:8,far?2:4);
}
function irisFlower(k:Kit,x:number,y:number,z:number,a:number,scale:number,far:boolean):void{
 for(let j=0;j<6;j++){
  const upright=j%2===0,angle=a+j*Math.PI/3,c=Math.cos(angle),s=Math.sin(angle);
  blade(k,(u,t)=>{
   const q=2*u-1,fan=Math.pow(Math.sin(Math.PI*(.018+.957*t)),.75);
   const span=scale*(upright?.245:.35)*fan*(1+.063*Math.cos(22*t+q*2));
   const l=scale*((upright?.10:.34)*t+(upright?.36:.79)*Math.sin(t*1.67));
   const height=scale*(upright?(.98*t-.19*t*t):(.41*Math.sin(3.25*t)-.44*t*t));
   const ripple=.033*scale*Math.sin(t*14+q*5)*q*q;
   return [x+l*c-q*span*s,y+height+ripple+(.065*scale)*(1-q*q)*fan,z+l*s+q*span*c];
  },1,far?4:7,far?2:5);
 }
}
function growSocket(k:Kit,x:number,y:number,z:number,seed:number,far:boolean):void{
 const r=.171,a0=seed*2.4;
 k.pipe('rubber',[x,y-.021,z],[x,y+.041,z],r*.82,r);
 if(!far)k.ring('verdigris',x,y+.046,z,r,.022,Math.PI*2,[Math.PI/2,0,0],20);
 k.pipe('garden',[x,y+.038,z],[x,y+.057,z],r*.89);
 for(let i=0;i<(far?0:8);i++){
  const a=i*2.40+a0,d=r*(.27+.53*((i+seed)%5)/4),xx=x+d*Math.cos(a),zz=z+d*Math.sin(a);
  const w=.024+.010*((i+seed)%4);
  const chip=patch(7,2,(u,t)=>{
   const angle=2*Math.PI*u,cr=w*(1-t*.68)*(1+.13*Math.sin(angle*3+a));
   return [[xx+cr*Math.cos(angle),y+.051+.029*t,zz+cr*.79*Math.sin(angle)],[.55*Math.cos(angle),.81,.55*Math.sin(angle)]];
  });k.add(i%3===0?'stem':'garden',chip,[0,0,0]);
 }
 if(!far){
  const ax=x+r*.75,zz=z-.20;
  k.pipe('rubber',[ax,y+.075,zz-.14],[ax,y+.10,zz],.019);
  k.pipe('metal',[ax,y+.10,zz],[x+.08,y+.12,z-.07],.014);
  k.pipe('bronze',[x+.08,y+.12,z-.07],[x+.08,y+.085,z-.07],.020);
 }
}
export function plantClump(k:Kit,metal:Kit,x:number,y:number,z:number,seed:number,far=false,distant=false):void{
 if(distant)metal.pipe('garden',[x,y+.02,z],[x,y+.057,z],.15,.17,6);
 else growSocket(metal,x,y,z,seed,far);
 y+=.053;
 const rand=(i:number):number=>.5+.5*Math.sin(seed*1.73+i*17.21),a=seed*2.39996;
 const count=distant?3:far?4:6+seed%3;
 for(let j=0;j<count;j++){
  const age=(j+.32)/count,phase=(seed*3.71+j*2.399);
  const narrow=seed%4===0?.69:1;
  const height=(.59+.46*rand(j))*(.65+.61*Math.sin(age*Math.PI*.87));
  const width=(.032+.023*rand(j+12))*narrow*(.62+.63*age);
  irisLeaf(k,x,y,z,a+j*2.399+.22*Math.sin(phase),height,width,.11+.23*rand(j+21)+.31*age,far,age,phase);
 }
 if(seed%3===1||distant&&seed%3===0)return;
 const h=.69+.27*rand(4),c=Math.cos(a),s=Math.sin(a);
 if(!distant)metal.pipe('stem',[x,y,z],[x+.052*c,y+h*.64,z+.052*s],.013,.011);
 const tip:Vec3=[x+.098*c,y+h,z+.098*s];
 metal.pipe('stem',distant?[x,y,z]:[x+.052*c,y+h*.64,z+.052*s],tip,.011,.008,distant?4:12);
 if(seed%3===2){
  blade(k,(u,t)=>{
   const az=u*2*Math.PI,r=.046*Math.pow(Math.sin(Math.PI*(.001+.998*t)),.53);
   return [tip[0]+Math.cos(az)*r+.024*c*t,tip[1]-.10+.25*t,tip[2]+Math.sin(az)*r+.024*s*t];
  },2,far?4:8,far?6:12);
 }else{
  irisFlower(k,...tip,a,.129+.032*rand(7),far);
  irisFlower(k,tip[0]-.047*c,tip[1]-.108,tip[2]-.047*s,a+1.04,.078,far);
 }
}
