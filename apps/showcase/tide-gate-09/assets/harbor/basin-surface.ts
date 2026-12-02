import {basinLevel} from './discharge-layout.ts';
import type {RawKitShape} from './kit.ts';
import {paths} from './walkable.ts';

const cols=128,rows=120,width=92,length=113,left=-41,north=57;
const gridX=(i: number): number => left+(i/cols)*width;
const gridZ=(j: number): number => north-(j/rows)*length;

// Use the same triangle diagonal as the rendered plate for pressure instruments.
export function basinMeshHeight(x: number, z: number): number {
 const u=(x-left)*cols/width,v=(north-z)*rows/length;
 const i=Math.floor(u),j=Math.floor(v),s=u-i,t=v-j;
 const x0=gridX(i),x1=gridX(i+1),z0=gridZ(j),z1=gridZ(j+1);
 const b=basinLevel(x1,z0),c=basinLevel(x0,z1);
 return s+t<=1 ? (1-s-t)*basinLevel(x0,z0)+s*b+t*c
  : (1-t)*b+(1-s)*c+(s+t-1)*basinLevel(x1,z1);
}

export function basinSurface(): RawKitShape {
 const position: number[]=[],normal: number[]=[],uv: number[]=[],indices: number[]=[];
 const vertices=new Int32Array((cols+1)*(rows+1)).fill(-1);
 function vertex(i: number, j: number): number {
  const key=j*(cols+1)+i;
  if(vertices[key]!>=0)return vertices[key]!;
  const x=gridX(i),z=gridZ(j),a=x*1.3+z*1.8,b=.8*x-2.92*z;
  const nx=-.0455*Math.cos(a)-.0248*Math.cos(b),nz=-.063*Math.cos(a)+.0905*Math.cos(b);
  const n=Math.hypot(nx,1,nz),id=position.length/3;
  position.push(x,basinLevel(x,z),z);normal.push(nx/n,1/n,nz/n);uv.push(i/cols,j/rows);
  vertices[key]=id;return id;
 }
 for(let j=0;j<rows;j++)for(let i=0;i<cols;i++){
  // Every omitted cell and its tangent neighbourhood lie inside an opaque
  // solid from -1.14 to 0 m. Keep the full perimeter along every quay.
  if(paths.some(([x0,x1,z0,z1])=>gridX(i)>x0+1.25&&gridX(i+1)<x1-1.25&&
   gridZ(j+1)>z0+1.25&&gridZ(j)<z1-1.25))continue;
  const a=vertex(i,j),b=vertex(i+1,j),c=vertex(i,j+1),d=vertex(i+1,j+1);
  indices.push(a,b,c,b,d,c);
 }
 return {attributes:{position,normal,uv},indices};
}
