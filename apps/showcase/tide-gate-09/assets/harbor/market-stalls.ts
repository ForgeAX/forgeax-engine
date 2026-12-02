import {sampleInlet} from './sample-inlet.ts';
import {cultureInstruments} from './culture-instruments.ts';
import {model,sel} from '@forgeax/engine/modeling';
import {serviceLampAim,collectorRailLamp,streetPoint} from './market-route.ts';
import {patch} from './kit.ts';
import type {Kit,Vec3} from './kit.ts';
import {lettering} from './port-fittings.ts';

function press(k:Kit,material:string,profiles:readonly (readonly Vec3[])[],tile=1):void{
 const form=model(),op=form.loft({profiles:profiles as readonly (readonly [number,number,number][])[],segments:1,match:'index',material:'pan'});
 if(op.status==='failed')throw op.error;
 form.orient(sel.all());form.markSharp(sel.edges.dihedral('>',44));form.uv.project({mode:'box',scale:tile});
 k.add(material,form.toMesh({normals:{mode:'autoSmooth',angle:44}}).unwrap().mesh,[0,0,0],[1,1,1],undefined,tile);
}
// The folding inspection head is mounted on the sloping front column.
function inspectionLight(k:Kit,p:(u:number,h:number,depth:number)=>[number,number,number]):void{
 const {face,target}=serviceLampAim(p),axis=target.map((x,i)=>x-face[i]);
 const len=Math.hypot(...axis),f=axis.map(x=>x/len),horizontal=Math.hypot(f[0],f[2]);
 const right=[-f[2]/horizontal,0,f[0]/horizontal];
 const up=[-f[1]*right[2],horizontal,f[1]*right[0]];
 const at=(x:number,y:number,d:number):Vec3=>face.map((v,i)=>v+x*right[i]+y*up[i]+d*f[i]) as [number,number,number];
 const ring=(z:number,w:number,h:number,b:number):Vec3[]=>([[-w+b,-h],[w-b,-h],[w,-h+b],[w,h-b],[w-b,h],[-w+b,h],[-w,h-b],[-w,-h+b]] as const).map(([x,y])=>at(x,y,z));
 press(k,'cabin-coating',[ring(-.315,.104,.072,.031),ring(-.286,.132,.105,.045),ring(-.089,.164,.121,.039),ring(-.060,.156,.115,.032)],.31);
 for(const d of [-.256,-.209,-.162,-.115]){
  press(k,'cabin-alloy',[ring(d,.130,.100,.035),ring(d+.005,.163,.125,.045),ring(d+.017,.163,.125,.045),ring(d+.021,.133,.101,.036)],.21);
 }
 press(k,'grip-rubber',[ring(-.079,.153,.118,.028),ring(-.057,.171,.131,.031),ring(-.041,.169,.128,.032)],.28);
 press(k,'ochre',[ring(-.058,.168,.127,.030),ring(-.042,.177,.136,.036),ring(-.009,.178,.137,.035),ring(.003,.168,.127,.032)]);
 press(k,'cabin-coating',[ring(.001,.154,.113,.028),ring(.005,.148,.108,.024)],.22);
 press(k,'satin-lens',[ring(.005,.141,.098,.023),ring(.012,.135,.092,.022)]);
 for(const x of [-.10,0,.10])k.pipe('metal',at(x,-.104,.017),at(x,.104,.017),.006,.006,8);
 const seat=p(.054,2.64,-2.18-.5*2.64/3.25),mid=p(.174,2.72,-2.39);
 const armSection=(c:Vec3,w:number,h:number):Vec3[]=>([[-w,-h*.66],[-w*.77,-h],[w*.77,-h],[w,-h*.66],[w,h*.66],[w*.77,h],[-w*.77,h],[-w,h*.66]] as const).map(([z,y]):Vec3=>[c[0],c[1]+y,c[2]+z]);
 for(const dy of [-.082,.081]){
  k.pipe('cabin-alloy',[seat[0],seat[1]+dy-.028,seat[2]],[seat[0],seat[1]+dy+.028,seat[2]],.149,.149,20);
 }
 press(k,'cabin-coating',[armSection(seat,.066,.116),armSection(mid,.050,.075),armSection(at(0,.045,-.36),.065,.057)],.34);
 for(const side of [-1,1]){
  const ear=(x:number):Vec3[]=>([[-.349,.095],[-.262,.106],[-.169,.072],[-.140,.026],[-.150,-.034],[-.201,-.051],[-.255,-.011],[-.350,.018]] as const).map(([d,y])=>at(x,y,d));
  press(k,'ochre',[ear(side*.147),ear(side*.170)]);
  k.pipe('cabin-alloy',at(side*.166,.009,-.193),at(side*.180,.009,-.193),.051,.051,16);
  k.pipe('metal',at(side*.179,.009,-.193),at(side*.195,.009,-.193),.032,.030,6);
 }
 const lead:readonly Vec3[]=[p(.054,2.81,-2.57),p(.108,2.79,-2.49),p(.175,2.77,-2.42),at(.075,.045,-.415),at(.062,-.012,-.354),at(.062,-.012,-.297)];
 for(let i=1;i<lead.length;i++)k.pipe('grip-rubber',lead[i-1],lead[i],.016,.016,8);
 k.pipe('metal',at(.062,-.012,-.356),at(.062,-.012,-.306),.031,.029,8);
}
export function marketStall(k:Kit,bay:number):void{
 const a=streetPoint(0,0,bay),b=streetPoint(0,0,bay+1);
 const p=(u:number,h:number,depth:number):[number,number,number]=>[a[0]+(b[0]-a[0])*u,a[1]+(b[1]-a[1])*u+h,a[2]+(b[2]-a[2])*u+depth];
 const section=(u:number,h:number,w:number):Vec3[]=>([[h-.15,-6.4],[h+.06,-6.44],[h+.36,-5.87],[h+.26,-2.21],[h+.14,w],[h-.065,w],[h-.025,-2.3]] as const).map(([y,z])=>p(u,y,z));
 if(bay===2){
  // The fan is this bay's roof. A folded counterflashing closes the rear wall.
  const flashing=(u:number,h:number):Vec3[]=>([[h-.15,-6.4],[h+.07,-6.44],[h+.31,-5.94],[h+.24,-4.43],[h+.18,-4.18],[h+.07,-4.18],[h+.12,-4.44]] as const).map(([y,z])=>p(u,y,z));
  press(k,'seam-metal',[flashing(.025,3.14),flashing(.11,3.32),flashing(.69,3.48),flashing(.97,3.12)],2.3);
 }else{
  press(k,'seam-metal',[section(.025,3.14,-1.42),section(.11,3.32,-1.03),section(.69,3.48,-.92),section(.97,3.12,-1.37)],2.3);
 }
 const counter=(u:number,h:number):Vec3[]=>([[.065,-3.64],[.065,-2.65],[h-.18,-2.49],[h+.015,-2.48],[h+.055,-2.54],[h+.055,-3.67],[h-.13,-3.71]] as const).map(([y,z])=>p(u,y,z));
 press(k,'pressure-enamel',[counter(.19,.97),counter(.23,1.02),counter(.73,1.02),counter(.79,.86)]);
 const back=patch(1,1,(u,v)=>[p(.04+.91*u,3.25*v,-6.31),[0,0,1]]);
 k.add(bay===2?'cabin-coating':'limestone',back,[0,0,0],[1,1,1],undefined,1.87);
 const floor=patch(1,1,(u,v)=>[p(.01+.98*u,-.005,-1.56-v*4.83),[0,1,0]]);
 k.add('deck',floor,[0,0,0],[1,1,1],undefined,1.43);
 function buildPostsAndBraces():void {
  for(const u of [.054,.914]){
   const foot=p(u,0,-2.18),head=p(u,3.25,-2.68);
   k.pipe('seam-metal',foot,head,.145,.108,10);
   const root=p(u,2.30,-2.53),seat=p(u,3.16,bay===2?-4.26:-1.48);
   k.pipe('seam-metal',root,seat,.061,.052,12);
   for(const pin of [root,seat]){
    k.pipe('bronze',[pin[0]-.089,pin[1],pin[2]],[pin[0]+.089,pin[1],pin[2]],.085,.085,12);
    k.pipe('metal',[pin[0]-.105,pin[1],pin[2]],[pin[0]-.089,pin[1],pin[2]],.051,.051,6);
   }
   k.pipe('verdigris',p(u,0,-5.75),p(u,3.29,-5.56),.187,.15,8);
  }
  for(const v of [.04,.52,.91]){
   k.pipe('bronze',p(v,2.8,-5.92),p(v,2.8,-4.91),.049,.049,8);
  }
 }
 buildPostsAndBraces();
 function buildTaskLightsAndInlet():void {
  // The culture bay mounts its working strip beneath the rear flashing to
  // leave the hopper, downpipe and removable screen accessible from the street.
  const lampDepth=bay===2?-4.37:-2.39;
  k.pipe('verdigris',p(.09,2.98,lampDepth),p(.87,2.98,lampDepth),.13,.13,10);
  k.pipe('warm-lens',p(.16,2.91,lampDepth-.05),p(.83,2.91,lampDepth-.05),.047,.047,8);
  if(bay===2)for(const u of [.09,.87])k.pipe('bronze',p(u,2.99,lampDepth),p(u,3.29,lampDepth-.19),.045,.058,8);
  if(bay===1){
   const {seat,lens,target}=collectorRailLamp(),axis=target.map((x,i)=>x-lens[i]);
   const magnitude=Math.hypot(...axis),hood=lens.map((x,i)=>x-.21*axis[i]/magnitude);
   const glass=lens.map((x,i)=>x+.009*axis[i]/magnitude);
   const bracket=[hood[0],seat[1],hood[2]];
   k.pipe('cabin-coating',seat,bracket,.047,.047,12);
   k.pipe('cabin-coating',bracket,hood,.047,.038,12);
   k.pipe('cabin-coating',hood,lens,.076,.117,16);
   k.pipe('satin-lens',lens,glass,.096,.092,16);
  }
  if(bay===2){
   inspectionLight(k,p);
   const heading=Math.atan2(a[2]-b[2],b[0]-a[0]);
   sampleInlet(k,a.map((v,i)=>(v+b[i])*.5) as [number,number,number],heading);
   // A hooded maintenance lamp rakes the underside of the wet collector.
   const rear=p(.78,2.45,-5.86),pivot=p(.78,2.43,-5.26),lens=p(.734,2.55,-4.95);
   k.pipe('bronze',rear,pivot,.052,.064,12);
   k.pipe('rubber',pivot,lens,.084,.137,16);
   const front=lens.map((v,i)=>v+(v-pivot[i])*.061);
   k.pipe('warm-lens',lens,front,.116,.107,16);
  }
 }
 buildTaskLightsAndInlet();
 const names=['','SEED','CULTURE','FILTER'],sign=p(.48,2.22,-6.17);
 k.box('optic',sign[0],sign[1]+.14,sign[2],3.02,.71,.10);
 lettering(k,names[bay],sign[0],sign[1]+.08,sign[2]+.065,.265,'ice');
 function buildWorkingCounter():void {
  if(bay===2)cultureInstruments(k,p);
  else for(let j=0;j<6;j++){
   const u=.257+j*.083,h=.29+((j+bay)%3)*.125;
   const foot=p(u,1.09,-3.05+(j%2)*.18);
   const at=(dh:number,dz=0):Vec3=>[foot[0],foot[1]+dh,foot[2]+dz];
   if(bay===1){
    k.box('cabin-alloy',foot[0],foot[1]+.055,foot[2],.45,.11,.44);
    for(let stalk=0;stalk<3;stalk++){
     const dx=(stalk-1)*.104,top=[foot[0]+dx*.8,foot[1]+h+.095,foot[2]+.061*(stalk-1)];
     k.pipe('stem',[foot[0]+dx,foot[1]+.11,foot[2]],top,.018,.012,6);
     for(const side of [-1,1])k.add(side===1?'reed':'leaf',patch(3,4,(v,w)=>{
      const breadth=Math.sin(Math.PI*w)*.072*(2*v-1);
      return [[top[0]+side*.145*w,top[1]+.102*Math.sin(Math.PI*w)-.085*w,top[2]+breadth+.064*w],[side*.18,.91,.14]];
     }),[0,0,0]);
    }
   }else{
    k.pipe('tread',at(0),at(.075),.21,.192,12);
    k.pipe('cabin-alloy',at(.075),at(h+.08),.170,.176,16);
    k.pipe('bronze',at(h+.085),at(h+.138),.181,.16,12);
    k.pipe('porcelain',at(h+.139),at(h+.155),.131,.125,12);
    k.box('amber',foot[0],foot[1]+h*.6+.05,foot[2]+.163,.136,.070,.015);
   }
  }
  if(bay===2){
   // The scanning arm rides on a real bearing and looks down at the culture jars.
   const bearing=p(.70,1.24,-3.50),elbow=p(.75,1.98,-3.35),head=p(.64,1.85,-2.99);
   k.pipe('seam-metal',p(.70,1.07,-3.50),bearing,.242,.189,14);
   k.pipe('ochre',bearing,elbow,.123,.08,10);k.pipe('porcelain',elbow,head,.125,.094,10);
   k.pipe('rubber',head,lift(head,-.18),.139,.094,12);
   k.pipe('mint',lift(head,-.185),lift(head,-.198),.073,.073,10);
   for(const joint of [bearing,elbow,head]){
    for(const z of [-.10,.10]){
     k.pipe('rubber',[joint[0],joint[1],joint[2]+z-.018],[joint[0],joint[1],joint[2]+z+.018],.099,.099,14);
     k.pipe('bronze',[joint[0],joint[1],joint[2]+z+.019],[joint[0],joint[1],joint[2]+z+.034],.067,.067,8);
    }
   }
   const run=[p(.72,1.02,-3.57),p(.72,1.16,-3.60),p(.78,1.85,-3.48),p(.75,2.055,-3.34),p(.64,1.90,-3.06)];
   for(let j=1;j<run.length;j++)k.pipe('rubber',run[j-1],run[j],.031,.031,7);
  }
 }
 buildWorkingCounter();
}
const lift=(p:Vec3,h:number):Vec3=>[p[0],p[1]+h,p[2]];
