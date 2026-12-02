import {roofJoint} from './observation-roof.ts';
import {patch} from './kit.ts';
import type {Kit} from './kit.ts';

// One fitted black backing covers the whole width. The removable liners end
// at formed returns on either side of each continuous lighting trough.
export function headlining(k:Kit):void{
 const start=roofJoint,length=3.87-start,edge=1.10;
 const height=(z:number):number=>.814-.066*(z/edge)**2;
 function panel(mat:string,x:number,w:number,z0:number,z1:number,offset:number):void{
  const skin=patch(3,12,(u,v)=>{
   const z=z0+(z1-z0)*v;
   return [[x+u*w,height(z)+offset,z],[0,-1,-.132*z/(edge*edge)]];
  });
  k.add(mat,skin,[0,0,0],[1,1,1],undefined,mat==='ceiling-felt'?1.16:0);
 }
 panel('tread',start,length,-edge,edge,.018);
 for(let j=0;j<6;j++){
  const xx=start+.84*j+.006;
  for(const [a,b] of [[-edge,-.598],[-.468,.468],[.598,edge]])
   panel('ceiling-felt',xx,.828,a,b,0);
  for(const sign of [-1,1]){
   // A folded frame recesses the slats so the vent has a shadowed throat.
   const z=sign*.313,at=height(z)-.009;
   k.box('tread',xx+.414,at,z,.36,.015,.072);
   for(let l=0;l<7;l++)k.box('verdigris',xx+.274+l*.046,at-.009,z,.021,.011,.054,[0,0,-.20]);
  }
 }
 for(const sign of [-1,1]){
  for(const z of [.468,.598]){
   k.pipe('verdigris',[start,height(z)-.004,sign*z],[start+length,height(z)-.004,sign*z],.012);
  }
  for(let i=2;i<6;i++){
   const x=-3.07+i*1.24,z=sign*.533;
   k.box('rubber',x,.790,z,1.09,.041,.108);
   k.box('warm-lens',x,.765,z,.915,.012,.061);
   for(const s of [-1,1]){
    k.box('metal',x+s*.483,.772,z,.045,.016,.085);
    k.pipe('tread',[x-.46,.765,z+s*.038],[x+.46,.765,z+s*.038],.006);
   }
  }
 }
}
