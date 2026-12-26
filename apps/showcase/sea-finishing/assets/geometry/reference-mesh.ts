import { meshFromInterleaved, withVertexColors } from '@forgeax/engine/geometry';
import type { MeshAsset } from '@forgeax/engine/types';

export type Vec = [number, number, number];
export const vec = (a: readonly number[]): Vec => [a[0]!,a[1]!,a[2]!];
export const plus = (a: Vec,b: Vec): Vec => [a[0]+b[0],a[1]+b[1],a[2]+b[2]];
export const minus = (a: Vec,b: Vec): Vec => [a[0]-b[0],a[1]-b[1],a[2]-b[2]];
export const times = (a: Vec,s: number): Vec => [a[0]*s,a[1]*s,a[2]*s];
export const cross = (a: Vec,b: Vec): Vec => [a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
export const normalize = (a: Vec): Vec => times(a,1/(Math.hypot(...a)||1));
export function seeded(seed: number) { return () => { seed |= 0; seed = seed + 0x6d2b79f5 | 0; let t=Math.imul(seed ^ seed>>>15,1|seed); t^=t+Math.imul(t^t>>>7,61|t); return ((t^t>>>14)>>>0)/4294967296; }; }

export class MeshBatch {
  vertices: number[] = [];
  indices: number[] = [];
  /** 可选：逐顶点线性 RGB（长度 = 顶点数 × 3），有值时输出网格带 color 属性（对应 THREE vertexColors / instanceColor）。 */
  colors: number[] = [];
  triangle(a: Vec,b: Vec,c: Vec, normals?: [Vec,Vec,Vec]) {
    const n=normalize(cross(minus(b,a),minus(c,a))), base=this.vertices.length/8;
    const axis=Math.abs(n[1])>=Math.max(Math.abs(n[0]),Math.abs(n[2]))?1:Math.abs(n[0])>Math.abs(n[2])?0:2;
    for(const [i,p] of [a,b,c].entries()) this.vertices.push(...p,...(normals?.[i]??n),axis===0?p[2]:p[0],axis===1?p[2]:p[1]);
    this.indices.push(base,base+1,base+2);
  }
  quad(a: Vec,b: Vec,c: Vec,d: Vec) { this.triangle(a,b,c); this.triangle(a,c,d); }
  box(center: Vec,size: Vec,yaw=0) {
    const c=Math.cos(yaw),s=Math.sin(yaw);
    const p=(x:number,y:number,z:number):Vec=>[center[0]+x*size[0]*c+z*size[2]*s,center[1]+y*size[1],center[2]-x*size[0]*s+z*size[2]*c];
    const a=p(-.5,-.5,-.5),b=p(.5,-.5,-.5),d=p(-.5,-.5,.5),e=p(.5,-.5,.5);
    const A=p(-.5,.5,-.5),B=p(.5,.5,-.5),D=p(-.5,.5,.5),E=p(.5,.5,.5);
    this.quad(a,A,B,b);this.quad(d,e,E,D);this.quad(a,d,D,A);this.quad(b,B,E,e);this.quad(A,D,E,B);this.quad(a,b,e,d);
  }
  surface(fn:(u:number,v:number)=>Vec,nu:number,nv:number,flip=false) {
    const base=this.vertices.length/8;
    for(let j=0;j<=nv;j++) for(let i=0;i<=nu;i++) {
      const u=i/nu,v=j/nv,p=fn(u,v),e=1e-5;
      const vv=Math.max(e,Math.min(1-e,v)),uu=Math.max(e,Math.min(1-e,u));
      const du=minus(fn(uu+e,vv),fn(uu-e,vv)),dv=minus(fn(uu,vv+e),fn(uu,vv-e));
      const n=times(normalize(cross(du,dv)),flip?-1:1);
      this.vertices.push(...p,...n,u,v);
    }
    for(let j=0;j<nv;j++) for(let i=0;i<nu;i++) {
      const a=base+j*(nu+1)+i,b=a+1,c=a+nu+2,d=a+nu+1;
      this.indices.push(...(flip?[a,c,b,a,d,c]:[a,b,c,a,c,d]));
    }
  }
  ellipsoid(center:Vec,radius:Vec,segments=20,rings=14) {
    this.surface((u,v)=>{const p=u*Math.PI*2,t=v*Math.PI;return [center[0]+Math.sin(t)*Math.cos(p)*radius[0],center[1]+Math.cos(t)*radius[1],center[2]+Math.sin(t)*Math.sin(p)*radius[2]];},segments,rings);
  }
  tube(a:Vec,b:Vec,r0:number,r1=r0,sides=12) {
    const dir=normalize(minus(b,a)),x=normalize(cross(dir,Math.abs(dir[1])<.9?[0,1,0]:[1,0,0])),z=cross(dir,x);
    const point=(t:number,angle:number):Vec=>plus(plus(a,times(minus(b,a),t)),plus(times(x,Math.cos(angle)*(r0*(1-t)+r1*t)),times(z,Math.sin(angle)*(r0*(1-t)+r1*t))));
    this.surface((u,v)=>point(v,u*Math.PI*2),sides,1);
    for(let i=0;i<sides;i++) {const t=i/sides*Math.PI*2,n=(i+1)/sides*Math.PI*2;this.triangle(a,point(0,n),point(0,t));this.triangle(b,point(1,t),point(1,n));}
  }
  loft(profile: readonly (readonly number[])[], segments:number, ripple=0, frequency=0) {
    for(let i=0;i<profile.length-1;i++) {
      const a=profile[i]!,b=profile[i+1]!;
      this.surface((u,v)=>{const angle=u*Math.PI*2,y=a[0]!*(1-v)+b[0]!*v;const r=ripple*Math.sin(y*frequency+angle*3);return [(a[1]!*(1-v)+b[1]!*v+r)*Math.cos(angle),y,(a[3]!*(1-v)+b[3]!*v)+(a[2]!*(1-v)+b[2]!*v+r)*Math.sin(angle)];},segments,3,true);
    }
  }
  append(mesh:MeshAsset,offset:Vec=[0,0,0],scale:Vec=[1,1,1],yaw=0) {
    const attrs=mesh.attributes as Record<string,{data:ArrayLike<number>}>;
    const p=attrs.position!.data,n=attrs.normal!.data,uv=attrs.uv?.data;
    const base=this.vertices.length/8,c=Math.cos(yaw),s=Math.sin(yaw);
    for(let i=0;i<p.length/3;i++) {
      const x=p[i*3]!*scale[0],y=p[i*3+1]!*scale[1],z=p[i*3+2]!*scale[2];
      const nn=normalize([n[i*3]!/scale[0],n[i*3+1]!/scale[1],n[i*3+2]!/scale[2]]);
      this.vertices.push(offset[0]+x*c+z*s,offset[1]+y,offset[2]-x*s+z*c,nn[0]*c+nn[2]*s,nn[1],-nn[0]*s+nn[2]*c,uv?.[i*2]??0,uv?.[i*2+1]??0);
    }
    const indices=mesh.indices as unknown as {data:ArrayLike<number>};
    const data=indices.data??mesh.indices as unknown as ArrayLike<number>;
    for(let i=0;i<data.length;i++)this.indices.push(base+data[i]!);
  }
  build():MeshAsset { return meshFromInterleaved(new Float32Array(this.vertices),new Uint32Array(this.indices)).unwrap(); }
}
export class Batches {
  parts=new Map<string,MeshBatch>();
  get(key:string):MeshBatch { let b=this.parts.get(key);if(!b){b=new MeshBatch();this.parts.set(key,b);}return b; }
  assets(prefix:string):Record<string,MeshAsset> {
    return Object.fromEntries([...this.parts].filter(([,v])=>v.indices.length).map(([k,v])=>{
      const mesh=v.build();
      return [`${prefix}/${k}`, v.colors.length>0 ? withVertexColors(mesh, v.colors).unwrap() : mesh];
    }));
  }
}
