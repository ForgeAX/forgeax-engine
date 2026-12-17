import type {Kit,Vec3} from './kit.ts';

type Point3=[number,number,number];

// Generate the complete rope in its reeved position. Arc-length UVs keep the
// diagonal lay and fibres at the same scale on the drum and the outgoing line.
export function mooringLine(k:Kit,x:number,y:number,z:number,guide:Vec3,tail:Vec3):void{
 const tau=2*Math.PI,points:Point3[]=[];
 for(let j=0;j<=320;j++){
  const t=j/320,a=t*tau*7.5-.55;
  points.push([x-.315+.63*t,y+.362*Math.sin(a),z+.362*Math.cos(a)]);
 }
 const curve=(p:Vec3,c:Vec3,q:Vec3,count:number):void=>{
  for(let j=1;j<=count;j++){const t=j/count,u=1-t;points.push(p.map((v,i)=>u*u*v+2*u*t*c[i]+t*t*q[i]) as Point3);}
 };
 const end=points.at(-1)!,start=points.at(-2)!,length=Math.hypot(...end.map((v,i)=>v-start[i]));
 const tangent=end.map((v,i)=>(v-start[i])/length);
 const top:Point3=[guide[0],guide[1]+.054,guide[2]+.022];
 curve(end,end.map((v,i)=>v+tangent[i]*.25) as Point3,top,18);
 curve(top,[top[0]+.12,top[1]-.013,top[2]-.23],tail,18);
 const pos:number[]=[],normal:number[]=[],uv:number[]=[],indices:number[]=[],sides=20;
 let arc=0,axis:number[]=[1,0,0];
 for(let j=0;j<points.length;j++){
  const p=points[j],a=points[Math.max(0,j-1)],b=points[Math.min(points.length-1,j+1)];
  if(j)arc+=Math.hypot(...p.map((v,i)=>v-a[i]));
  const d=b.map((v,i)=>v-a[i]),dl=Math.hypot(...d);for(let i=0;i<3;i++)d[i]/=dl;
  const dot=d.reduce((sum,v,i)=>sum+v*axis[i],0);
  axis=axis.map((v,i)=>v-d[i]*dot);const al=Math.hypot(...axis);axis=axis.map(v=>v/al);
  const cross=[d[1]*axis[2]-d[2]*axis[1],d[2]*axis[0]-d[0]*axis[2],d[0]*axis[1]-d[1]*axis[0]];
  for(let m=0;m<=sides;m++){
   const u=m/sides,t=u*tau,lay=3*t-arc*tau/.145,r=.038+.0036*Math.cos(lay),dr=-.0108*Math.sin(lay);
   const cs=Math.cos(t),sn=Math.sin(t),len=Math.hypot(r,dr);
   for(let i=0;i<3;i++){
    const outward=cs*axis[i]+sn*cross[i],around=-sn*axis[i]+cs*cross[i];
    pos.push(p[i]+r*outward);normal.push((r*outward-dr*around)/len);
   }
   uv.push(u,arc/.145);
   if(j>0&&m>0){const i=j*(sides+1)+m;indices.push(i-sides-2,i-sides-1,i,i-sides-2,i,i-1);}
  }
 }
 k.add('hawser',{attributes:{position:pos,normal,uv},indices},[0,0,0]);
}
