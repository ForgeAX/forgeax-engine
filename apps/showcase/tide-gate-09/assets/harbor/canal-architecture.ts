import {type Kit, patch, type Vec3} from './kit.ts';
const tau=2*Math.PI;
function lamp(k: Kit, x: number, y: number, z: number): void {
 k.pipe('rubber',[x,y+.45,z],[x,y,z],.035);
 k.pipe('bronze',[x,y-.13,z],[x,y,z],.25,.09);
 k.ell('amber',x,y-.18,z,.14,.12,.14);
 for(let i=0;i<6;i++){const a=i*tau/6;k.pipe('metal',[x+.16*Math.cos(a),y-.12,z+.16*Math.sin(a)],[x+.09*Math.cos(a),y-.33,z+.09*Math.sin(a)],.009);}
}
function branches(k: Kit, x: number, y: number, z: number, seed: number): void {
 for(let vine=0;vine<10;vine++){
  const dz=.29*vine,phase=seed+vine*2.39,length=.8+.74*(1+Math.sin(phase));
  let prev: Vec3=[x,y,z+dz];
  for(let j=1;j<=7;j++){
   const t=j/7,at: Vec3=[x+.15*Math.sin(phase+5*t),y-t*length,z+dz+.11*Math.cos(phase+6*t)];
   if(j%2)k.pipe('reed',prev,at,.015);
   for(let side=-1;side<=1;side+=2){
    const v=.13+.044*Math.sin(j+phase),tip: Vec3=[at[0]+.13,at[1]-.20,at[2]+side*v*1.4];
    k.add(j%4?'leaf':'reed',patch(2,2,(u,w): readonly [Vec3, Vec3] => {
     const breadth=Math.sin(w*Math.PI)*.083*(u-.5)*2;
     return [[at[0]+(tip[0]-at[0])*w+breadth,at[1]+(tip[1]-at[1])*w+Math.sin(w*Math.PI)*.04,at[2]+(tip[2]-at[2])*w+breadth*.48],[.7,.55,side*.25]];
    }),[0,0,0]);
   }
   prev=at;
  }
 }
}
function facade(k: Kit, x: number, z: number, bays: number, market: boolean): void {
 for(let n=0;n<bays;n++){
  const cz=z+n*5.4;
  const top=market?6.1:9.2;
  k.box('steel',x-2.17,top*.5,cz,4.3,top,5.35,undefined,2.5);
  for(const h of [0,3.3,top]){
   k.box('rubber',x+.14,h+.18,cz,.86,.39,5.36);
   k.box('shell',x+.31,h+.35,cz,.59,.12,5.27,undefined,2.2);
  }
  k.box('navy',x+.055,1.73,cz,.14,2.69,4.6);
  if(market){
   k.box('bronze',x+.2,1.04,cz,.81,.17,4.48);
   for(let b=0;b<12;b++){const zz=cz-1.96+b*.35;k.pipe('metal',[x+.05,1.13,zz],[x+.05,1.36+((n+b)%4)*.11,zz],.075);}
   for(const side of [-1,1])k.pipe('steel',[x+.29,.1,cz+side*2.1],[x+.29,3.28,cz+side*2.1],.13);
   lamp(k,x+.83,2.8,cz);
  }else{
   // Three valve heads emerge from the pump-room wall beneath a single service arch.
   for(let i=0;i<3;i++){const zz=cz-1.24+i*1.24;
    k.pipe('verdigris',[x+.10,1.51,zz],[x+.50,1.51,zz],.38);
    k.ring('bronze',x+.52,1.51,zz,.39,.049,tau,[0,Math.PI/2,0],24);
   }
  }
  const awning=(y: number): void => {k.box('deck',x+.78,y,cz,2.07,.19,5.26,[0,0,-.065],2.8);
   k.pipe('bronze',[x+1.78,y-.10,cz-2.61],[x+1.78,y-.10,cz+2.61],.058);};
  awning(3.55);
  k.ring('porcelain',x+.38,4.14,cz,1.72,.17,Math.PI,[0,-Math.PI/2,0],24);
  for(const dz of [-1.72,1.72])k.pipe('porcelain',[x+.38,3.55,cz+dz],[x+.38,4.18,cz+dz],.17);
  k.box('verdigris',x+.18,4.52,cz,.17,1.23,2.98);
  k.pipe('amber',[x+.31,5.04,cz-1.21],[x+.31,5.04,cz+.84],.041);
  for(const side of [-1,1]){
   const zz=cz+side*2.18;k.pipe('steel',[x+1.37,3.64,zz],[x+1.37,4.49,zz],.036);
   k.pipe('ochre',[x+.09,2.36,zz],[x+1.72,3.48,zz],.058);
  }
  for(const h of [4.06,4.52])k.pipe('metal',[x+1.37,h,cz-2.24],[x+1.37,h,cz+2.24],.039);
  if(n%2===0){k.box('navy',x+1.26,3.77,cz,.5,.35,3.38);branches(k,x+1.52,3.96,cz-1.4,n+4);}
  if(!market){
   const eave=6.25+(n%4)*.46;
   awning(eave);k.pipe('verdigris',[x+.25,eave+.55,cz-2.55],[x+.25,eave+.55,cz+2.55],.335);
   k.pipe('bronze',[x+.28,eave+.54,cz-1.6],[x+.28,top+.35,cz-1.6],.19);
   k.ell('leaf',x,eave+.34,cz+.55,.63,.42,1.42);
  }
  if(n%2===1)for(const h of [4.64,5.42]){
    k.box('shell',x+.41,h,cz+1.41,.56,.65,1.2,undefined,1.7);
    k.pipe('rubber',[x+.7,h,cz+1.42],[x+.74,h,cz+1.42],.262);
    for(let i=-3;i<=3;i++)k.box('metal',x+.757,h+i*.067,cz+1.42,.021,.022,.44);}
 }
}
export function portArchitecture(k: Kit): void {
 facade(k,-21.2,-25,9,false);
 facade(k,-19.7,14.1,4,true);
 // Freight loading apron; open arches allow sightlines from the berths into the yard.
 for(let n=0;n<6;n++){
  const z=-21+n*8.3,x=35;
  k.ring('verdigris',x,2.8,z,3.9,.32,Math.PI,[0,Math.PI/2,0],28);
  for(const s of [-1,1])k.pipe('porcelain',[x+.8,0,z+s*3.9],[x,2.84,z+s*3.9],.42,.32);
  k.pipe('ochre',[x,5.58,z-2.5],[x+7.4,5.58,z-2.5],.19);
  k.pipe('metal',[x+3.7,.09,z-2.1],[x+3.7,.09,z+2.1],.07);
 }
}
export function streetHardware(k: Kit): void {
 for(const [x,z] of [[-4.2,14],[-4.2,-4],[-4.2,-21],[22.8,22],[22.8,-18],[4,-26.6],[15,26.9]] as const){
  k.box('navy',x,.095,z,.47,.19,.55);
  k.pipe('metal',[x,.17,z],[x,2.57,z],.082,.052);
  k.pipe('bronze',[x,2.15,z],[x,2.72,z+.46],.045);
  k.pipe('navy',[x,2.64,z],[x,2.74,z+.56],.097);
  lamp(k,x,2.5,z+.5);
 }
 for(let i=0;i<5;i++){
  const z=13-i*6.2;
  for(const x of [-5.32,-5.95])k.box('metal',x,.019,z,.035,.033,4.42);
  k.box('rubber',-5.635,.0125,z,.57,.025,4.42);
  for(let j=0;j<24;j++)k.box('metal',-5.635,.028,z-2.13+j*.184,.59,.023,.054);
 }
}
