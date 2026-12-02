import {model,sel,textStrokes} from '@forgeax/engine/modeling';
import {basinMeshHeight} from './basin-surface.ts';
import {pierFaceX} from './gate-bearing-pier.ts';
import type {Kit} from './kit.ts';

type Point2=[number,number];
type Point3=[number,number,number];

const westPierX=-.30,faceZ=-14.53,datum=-1,headY=2.78;
const zero:Point3=[0,0,0];
const wall=(u:number,y:number,depth=0):Point3=>[westPierX-pierFaceX(y)-depth,y,faceZ+u];
const face=(u:number,v:number,depth:number):Point3=>[westPierX-pierFaceX(headY)-depth,headY+v,faceZ+u];

// Differential-pressure tap and local indicator on the accessible west pier.
// Sample at the enamel gauge so both instruments use the same chart datum.
export function westTideTransmitter(k:Kit):void{
 let water=-.38;
 for(let i=0;i<3;i++){
  const x=westPierX-pierFaceX(water)-.089;
  water=basinMeshHeight(x,-15.39);
 }
 const reading=(water-datum).toFixed(2);
 function casting(mat:string,rings:readonly (readonly Point3[])[]):void{
  const m=model(),loft=m.loft({profiles:rings,match:'index',segments:1,material:'cast'});
  if(loft.status==='failed')throw loft.error;
  m.orient(sel.all());m.markSharp(sel.edges.dihedral('>',42));
  const mesh=m.toMesh({normals:{mode:'autoSmooth',angle:42}}).unwrap().mesh;
  k.add(mat,mesh,zero);
 }
 const frame=(u:number,v:number,w:number,h:number,cut:number,d:number):Point3[]=>([
  [-w+cut,-h],[w-cut,-h],[w,-h+cut],[w,h-cut],
  [w-cut,h],[-w+cut,h],[-w,h-cut],[-w,-h+cut]
 ] as readonly Point2[]).map(([a,b])=>face(u+a,v+b,d));
 // Two stand-off lugs carry the upright weather enclosure clear of the sloping wall.
 for(const v of [-.20,.21])for(const u of [-.37,.37]){
  const anchor=wall(u,headY+v,-.012);
  k.pipe('tread',anchor,face(u,v,.134),.079,.068,12);
 }
 casting('verdigris',[frame(0,0,.46,.255,.08,.108),frame(0,0,.515,.30,.08,.18),
  frame(0,0,.522,.30,.075,.283),frame(0,0,.497,.28,.067,.309)]);
 casting('rubber',[frame(0,0,.497,.28,.07,.305),frame(0,0,.496,.278,.07,.327)]);
 casting('bronze',[frame(0,0,.505,.284,.075,.323),frame(0,0,.50,.280,.070,.343),
  frame(0,0,.479,.260,.065,.353)]);
 casting('tread',[frame(0,.004,.458,.242,.043,.351),frame(0,.004,.450,.234,.038,.360)]);
 casting('metal',[frame(-.012,.015,.398,.163,.026,.358),frame(-.012,.015,.395,.155,.024,.379)]);
 casting('optic',[frame(-.012,.015,.381,.142,.017,.378),frame(-.012,.015,.376,.139,.015,.383)]);
 // Sloped drip edge with returned ends. The dial stays open from below.
 const brim=(v:number,half:number,tip:number):Point3[]=>[face(-half,v,.27),face(half,v,.27),face(half,v,tip-.045),
  face(half-.044,v,tip),face(-half+.044,v,tip),face(-half,v,tip-.045)];
 casting('verdigris',[brim(.270,.516,.438),brim(.295,.525,.452),brim(.322,.503,.414)]);
 for(const u of [-.433,.433])for(const v of [-.210,.205]){
  k.pipe('metal',face(u,v,.343),face(u,v,.372),.027,.025,12);
  k.pipe('bronze',face(u,v,.370),face(u,v,.392),.018,.017,6);
 }
 function stroke(mat:string,u0:number,v0:number,u1:number,v1:number,half:number,depth:number):void{
  const dx=u1-u0,dy=v1-v0,len=Math.hypot(dx,dy);
  if(!len)return;
  const a=-dy*half/len,b=dx*half/len;
  // Upright text lies in the YZ plane, facing out toward the quay (-X).
  const p:readonly Point2[]=[[u0+a,v0+b],[u0-a,v0-b],[u1-a,v1-b],[u1+a,v1+b]];
  k.add(mat,{attributes:{position:p.flatMap(([u,v])=>face(u,v,depth)),
   normal:[-1,0,0,-1,0,0,-1,0,0,-1,0,0],uv:[0,0,0,0,0,0,0,0]},indices:[0,1,2,0,2,3]},zero);
 }
 function legend(text:string,u:number,v:number,height:number,ink:string,width:number,depth:number):void{
  for(const path of textStrokes(text,{height,tracking:.06,align:'center'}).unwrap()){
   for(let j=1;j<path.length;j++){
    const [a,b]=path[j-1],[c,d]=path[j];stroke(ink,u+a,v+b,u+c,v+d,width,depth);
   }
  }
 }
 legend('TIDE',-.212,.166,.057,'porcelain',.0045,.363);
 legend('M',.296,-.061,.096,'spindrift',.007,.388);
 const segments=['abcedf','bc','abged','abgcd','fgbc','afgcd','afgecd','abc','abcdefg','abcdfg'];
 const shape:Record<string,readonly [number,number,number,number]>={a:[-.049,.10,.049,.10],b:[.058,.088,.058,.014],c:[.058,-.012,.058,-.087],
  d:[-.049,-.10,.049,-.10],e:[-.058,-.088,-.058,-.013],f:[-.058,.014,-.058,.088],g:[-.047,0,.047,0]};
 let pen=-.265;
 for(const ch of reading){
  if(ch==='.'){stroke('mint',pen-.053,-.090,pen-.034,-.090,.013,.388);pen+=.046;continue;}
  for(const key of segments[Number(ch)]){
   const [u0,v0,u1,v1]=shape[key];
   stroke('mint',pen+u0,.014+v0,pen+u1,.014+v1,.011,.388);
  }
  pen+=.163;
 }
 // A perforated inlet feeds the protected impulse line. Collars and saddle
 // clamps hold it to the pier; the last elbow enters the enclosure from below.
 const u=.605,line=(y:number,d=.10):Point3=>wall(u,y,d);
 k.pipe('metal',line(-.83),line(-.32),.060,.052,16);
 for(let i=0;i<5;i++){
  const y=-.79+i*.079;k.pipe('tread',line(y),line(y+.023),.062,.061,12);
 }
 const elbow=face(u,-.48,.178),inlet=face(.254,-.413,.174),gland=face(.254,-.24,.174);
 const joints:readonly Point3[]=[line(-.33),line(.78),line(1.10),elbow,inlet,gland];
 for(let i=1;i<joints.length;i++)k.pipe('bronze',joints[i-1],joints[i],.029,.029,12);
 k.pipe('metal',face(.254,-.346,.174),face(.254,-.270,.174),.065,.062,6);
 for(const y of [.39,1.36,2.11]){
  k.pipe('tread',wall(u,y,-.008),line(y),.081,.076,12);
  k.pipe('metal',line(y-.035),line(y+.035),.047,.048,12);
 }
}
