// The west-hand door gives access to the indexing motor. Bolts, a shielded
// air inlet and the isolator sit on two separate panels between the roof ribs.
import {model} from '@forgeax/engine/modeling';
import type {Model} from '@forgeax/engine/modeling';

type Point2=[number,number];
type Point3=[number,number,number];

function side(y:number,z:number):number{
 const stations:readonly Point2[]=[[0,.08],[.26,.34],[1,.51],[1.71,.43],[2.35,.22],[2.56,.12]];
 const index=stations.findIndex(([zz])=>zz>=z);
 const [za,fa]=stations[Math.max(0,index-1)],[zb,fb]=stations[Math.max(0,index)];
 const f=za===zb?fa:fa+(fb-fa)*(z-za)/(zb-za);
 return (-1.45-.04*(y-.48)/(1.22+f))*(1+.38*f);
}
function plate(profiles:readonly (readonly Point3[])[],mat:string,closed=false):Model{
 const piece=model(),r=piece.loft({profiles,match:'index',segments:1,closed,material:mat});if(r.status==='failed')throw r.error;return piece;
}
const port=(z:number,y:number,d:number):Point3=>[side(y,z)-d,y,z];
function perimeter(z:number,y:number,w:number,h:number,corner:number,depth:number):Point3[]{
 const hw=w*.5,hh=h*.5;
 return ([[-hw+corner,-hh],[hw-corner,-hh],[hw,-hh+corner],[hw,hh-corner],[hw-corner,hh],[-hw+corner,hh],[-hw,hh-corner],[-hw,-hh+corner]] as readonly Point2[]).map(([a,b])=>port(z+a,y+b,depth));
}
function flange(z:number,y:number,w:number,h:number,high:boolean):Model{
 const p:readonly Point2[]=high?[[0,.026],[.009,.044],[.029,.062],[.060,.062],[.072,.046],[.072,.020]]:[[0,.026],[.022,.060],[.060,.060],[.072,.020]];
 const loops=p.map(([inset,depth])=>perimeter(z,y,w-2*inset,h-2*inset,.051,depth));
 return plate(loops[0].map((_,i)=>loops.map(q=>q[i])),'porcelain',true);
}
function disc(z:number,y:number,r:number,high:boolean,finish:string,outer=12):Model{
 const n=high?outer*2:outer;
 const levels:readonly Point2[]=[[r*.82,.038],[r,.048],[r,.063],[r*.78,.074]];
 return plate(levels.map(([radius,d])=>Array.from({length:n},(_,j)=>{const a=j*Math.PI*2/n;return port(z+radius*Math.cos(a),y+radius*Math.sin(a),d);})),finish);
}
export function transferService(root:Model,high:boolean):void{
 const add=(name:string,m:Model)=>root.append(m,{tag:'bake:drive-'+name});
 const z=1.354,y=1.27,width=.595,height=.77;
 add('gasket',plate([perimeter(z,y,width+.028,height+.028,.060,.001),perimeter(z,y,width+.025,height+.025,.059,.028)],'rubber'));
 add('flange',flange(z,y,width,height,high));
 add('filter',plate([perimeter(z,y,width-.105,height-.105,.043,.022),perimeter(z,y,width-.105,height-.105,.043,.037)],'kick'));
 const vents=6;
 for(let j=0;j<vents;j++){
  const yy=y-.201+j*.083;
  const profile=(u:number,cap:number):Point3[]=>([[yy+.038,.040],[yy+.040,.062],[yy+.003,.108],[yy-.013,.102],[yy-.018,.086],[yy+.017,.048]] as readonly Point2[]).map(([h,d])=>port(z+u,h,d*cap));
  const ribs=[profile(-.212,.69),profile(-.183,1),profile(.165,1),profile(.211,.72)];
  add('inlet-'+j,plate(ribs,j===0?'porcelain':'enamel'));
 }
 for(const [i,h] of [-.229,.228].entries()){
  const zz=z+.263,shape:readonly Point2[]=[[-.034,-.07],[.016,-.07],[.032,-.045],[.032,.043],[.012,.075],[-.034,.075]];
  const dog=(depth:number):Point3[]=>shape.map(([a,b])=>port(zz+a,y+h+b,depth));
  add('fixed-dog-'+i,plate([dog(.015),dog(.057),dog(.067)],'kick'));
  for(let j=0;j<3;j++){
   const n=high?20:10,cy=y+h+j*.044-.044;
   const hinge=(height:number,r:number):Point3[]=>Array.from({length:n},(_,k)=>{const a=k*2*Math.PI/n;return port(zz+Math.cos(a)*r,height,.076+Math.sin(a)*r);});
   add('hinge-'+i+'-'+j,plate([hinge(cy-.020,.018),hinge(cy-.015,.024),hinge(cy+.017,.024),hinge(cy+.020,.018)],'metal'));
  }
  const boltZ=z-.257;add('lock-'+i,disc(boltZ,y+h,.032,high,'metal',8));
  const tongue=(depth:number,shape:readonly Point2[]):Point3[]=>shape.map(([u,v])=>port(boltZ+u,y+h+v,depth));
  const cut:readonly Point2[]=[[-.017,-.004],[.016,-.004],[.016,.004],[-.017,.004]];
  add('key-'+i,plate([tongue(.073,cut),tongue(.076,cut)],'rubber'));
 }
 const zz=2.014,yy=1.31;
 add('isolator-back',plate([perimeter(zz,yy,.295,.48,.042,.006),perimeter(zz,yy,.29,.475,.04,.052),perimeter(zz,yy,.268,.450,.035,.060)],'porcelain'));
 add('isolator-dial',disc(zz,yy+.015,.102,high,'safety',18));
 const handle=(d:number,w:number):Point3[]=>([[-w,-.071],[-w,.074],[0,.088],[w,.071],[w,-.069],[0,-.080]] as readonly Point2[]).map(([a,b])=>port(zz+a+.36*b,yy+.015+b,d));
 add('isolating-lever',plate([handle(.075,.025),handle(.132,.030),handle(.154,.021)],'kick'));
}
export const serviceFingerprint:readonly string[]=[side,plate,port,perimeter,flange,disc,transferService].map(f=>f.toString());
