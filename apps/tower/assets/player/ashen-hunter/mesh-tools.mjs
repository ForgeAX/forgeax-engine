// Local surface vocabulary for ForgeAX MeshBuilder. Y is up; +Z is forward, +X is anatomical left.
import {HUNTER_BIND} from '../contracts/hunter-bind.ts';
import {createMeshBuilder} from '@forgeax/engine/geometry';
export const T=Math.PI*2, sin=Math.sin,cos=Math.cos,abs=Math.abs,sgn=Math.sign, pow=Math.pow;
export const mix=(a,b,t)=>a+(b-a)*t, clamp=(a,l=0,h=1)=>Math.max(l,Math.min(h,a)), smooth=t=>{t=clamp(t);return t*t*(3-2*t)};
export const add=(a,b)=>a.map((v,i)=>v+b[i]),sub=(a,b)=>a.map((v,i)=>v-b[i]),mul=(a,b)=>a.map(v=>v*b),dot=(a,b)=>a.reduce((s,v,i)=>s+v*b[i],0),cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]],unit=a=>mul(a,1/(Math.hypot(...a)||1)),vmix=(a,b,t)=>a.map((v,i)=>mix(v,b[i],t));
export const rand=n=>{const v=sin(n*126.717+.351)*43758.54531;return v-Math.floor(v)};
export const curve=(ps,t)=>{t=clamp(t)*(ps.length-1);const j=Math.min(ps.length-2,Math.floor(t)),u=t-j,a=ps[Math.max(0,j-1)],b=ps[j],c=ps[j+1],d=ps[Math.min(ps.length-1,j+2)];return b.map((e,i)=>.5*(2*e+(-a[i]+c[i])*u+(2*a[i]-5*e+4*c[i]-d[i])*u*u+(-a[i]+3*e-3*c[i]+d[i])*u*u*u))};
export const at=(rows,y)=>{const k=rows.findIndex(r=>r[0]>=y);if(k===0)return rows[0].slice(1);if(k<0)return rows.at(-1).slice(1);const a=rows[k-1],b=rows[k];return a.slice(1).map((v,i)=>mix(v,b[i+1],(y-a[0])/(b[0]-a[0])))};
export const boneList=HUNTER_BIND.map(([name,par,pos])=>({name,par,pos})),bmap=Object.fromEntries(boneList.map((b,i)=>[b.name,i]));
export const ax=s=>s>0?'L':'R';
// A change to a procedural finger or cloth pivot must update the gameplay bind contract, too.
export function bone(name,par,pos){const b=boneList[bmap[name]];if(!b||b.par!==par||Math.hypot(...sub(b.pos,pos))>1e-6)throw Error('Hunter bind pivot mismatch: '+name);return name}
export const weights=(a,b,t)=>t<=0?a:t>=1?b:[[a,1-t],[b,t]];
export const AS=['Body','Coat','Scarf','Hat','Greatsword'];
const registry=new Map();let active='',joint='root';export function part(name,b='root'){active=name;joint=b}export function bind(b){joint=b}
function bucket(m){if(!registry.has(active))registry.set(active,new Map());const buckets=registry.get(active);if(!buckets.has(m))buckets.set(m,{p:[],n:[],u:[],c:[],j:[],w:[],i:[]});return buckets.get(m)}
function pushV(b,p,n,uv,col,w){b.p.push(...p);b.n.push(...n);b.u.push(...uv);b.c.push(col[0],col[1],col[2],1);let j=[],v=[];const pairs=typeof w==='string'?[[w,1]]:w;for(const [bn,f] of pairs){if(bmap[bn]==null)throw Error('missing '+bn);j.push(bmap[bn]);v.push(f)}while(j.length<4){j.push(0);v.push(0)}b.j.push(...j);b.w.push(...v)}
function appendGridVertices(b,ps,ns,nu,nv,stride,o){
 for(let j=0;j<=nv;j++)for(let i=0;i<=nu;i++){const k=j*stride+i,u=i/nu,v=j/nv,p=ps[k],n=o.normal?.(p,u,v)??unit(ns[k]);pushV(b,p,Math.hypot(...n)>.1?n:[0,1,0],o.uv?.(u,v,p)??[u*(o.us??1),v*(o.vs??1)],o.col?.(u,v,p)??[1,1,1],o.weight?.(u,v,p)??joint)}
}
export function grid(mat,nu,nv,f,o={}){
 const origU=nu,origV=nv;
 // Spend facets on silhouettes; small round wire and trim use a triangular or square section.
 const density=active==='Greatsword'?.65:active==='Body'?.65:active==='Hat'?.72:.72;
 if(!o.keepU&&nu>3)nu=Math.max(o.wrap&&origU>10?8:3,Math.round(nu*density));
 if(!o.keepV&&nv>3)nv=Math.max(3,Math.round(nv*(active==='Body'?.66:.73)));
 const b=bucket(mat),off=b.p.length/3,ps=[],ns=[],ids=[],stride=nu+1;
 for(let j=0;j<=nv;j++){for(let i=0;i<=nu;i++){ps.push(f(i/nu,j/nv,Math.round(i/nu*origU),Math.round(j/nv*origV)));ns.push([0,0,0]);}}
 function tri(a,bb,c){if(o.rev)[bb,c]=[c,bb];const n=cross(sub(ps[bb],ps[a]),sub(ps[c],ps[a]));if(dot(n,n)<1e-24)return;ids.push(a,bb,c);for(const k of [a,bb,c])ns[k]=add(ns[k],n)}
 for(let j=0;j<nv;j++)for(let i=0;i<nu;i++){if(o.skip?.((i+.5)/nu,(j+.5)/nv,Math.floor((i+.5)/nu*origU),Math.floor((j+.5)/nv*origV)))continue;const a=j*stride+i;tri(a,a+1,a+stride);tri(a+1,a+stride+1,a+stride)}
 if(o.wrap)for(let j=0;j<=nv;j++){const a=j*stride,n=add(ns[a],ns[a+nu]);ns[a]=n;ns[a+nu]=n}
 appendGridVertices(b,ps,ns,nu,nv,stride,o);
 for(const k of ids)b.i.push(off+k);
}
export function rings(mat,rows,n=20,o={}){ // rows: Y, radius X, radius Z, X, Z
 const expo=o.exp??1;
 grid(mat,n,rows.length-1,(u,v,i,j)=>{const [y,rx,rz,x=0,z=0]=rows[j],a=u*T,p=[x+rx*sgn(sin(a))*pow(abs(sin(a)),expo),y,z+rz*sgn(cos(a))*pow(abs(cos(a)),expo)];return o.mod?o.mod(p,a,j,v):p},{wrap:true,rev:rows.at(-1)[0]<rows[0][0],...o});
}
export function ell(mat,p,r,n=12,m=7,o={}){grid(mat,n,m,(u,v)=>{const a=T*u,h=(v-.5)*Math.PI;return add(p,[sin(a)*cos(h)*r[0],sin(h)*r[1],cos(a)*cos(h)*r[2]])},{wrap:true,normal:(v)=>unit(v.map((x,i)=>(x-p[i])/(r[i]*r[i]))),...o})}
export function tube(mat,path,r,n=6,steps=path.length?path.length-1:12,o={}){const fn=typeof path==='function'?path:t=>curve(path,t);
 // Simplify only the centreline of each rib. Endpoints, curves and changes of radius survive;
 // nearly straight seams do not pay for several identical intermediate ring sections.
 const m=steps>3?Math.max(3,Math.round(steps*(active==='Body'?.66:.73))):steps;
 const rows=Array.from({length:m+1},(_,i)=>{const t=i/m,rv=typeof r==='function'?r(t):r;return [...fn(t),...(Array.isArray(rv)?rv:[rv,rv])]});
 const keep=[0];function refine(a,b){let best=0,bi=-1;const d=sub(rows[b],rows[a]),d2=dot(d,d);for(let i=a+1;i<b;i++){const v=sub(rows[i],rows[a]),t=d2?clamp(dot(v,d)/d2):0,e=sub(v,mul(d,t)),v2=dot(e,e);if(v2>best){best=v2;bi=i}}
 if(best>.00057**2&&bi>0){refine(a,bi);keep.push(bi);refine(bi,b)}}
 refine(0,m);keep.push(m);const sample=v=>{const a=v*(keep.length-1),i=Math.min(keep.length-2,Math.floor(a));return mix(keep[i],keep[i+1],a-i)/m};
 grid(mat,n,keep.length-1,(u,v)=>{v=sample(v);const p=fn(v),t=unit(sub(fn(Math.min(1,v+.0007)),fn(Math.max(0,v-.0007))));let ref=o.ref??[1,0,0];if(abs(dot(ref,t))>.96)ref=[0,0,1];if(abs(dot(ref,t))>.97)ref=[0,1,0];const X=unit(sub(ref,mul(t,dot(ref,t)))),Z=cross(X,t),rr=typeof r==='function'?r(v):r,[a,b]=Array.isArray(rr)?rr:[rr,rr];return add(add(p,mul(X,sin(u*T)*a)),mul(Z,cos(u*T)*b))},{wrap:true,keepV:true,...o,...(o.weight?{weight:(u,v,p)=>o.weight(u,sample(v),p)}:{})});
}
export function loop(mat,fn,r,seg=32,n=5){tube(mat,t=>fn(t*T),r,n,seg)}
export function line(mat,ps,r=.0017,steps=8,n=5){tube(mat,t=>curve(ps,t),r,n,steps)}
export function lace(mat,fn,r=.0013,seg=14){tube(mat,fn,r,3,Math.max(2,Math.round(seg*.86)))}
export function stud(mat,p,r=.004,flatten=1){ell(mat,p,[r,r,r*flatten],6,3)}
export function rectLoop(mat,C,X,Y,rx,ry,r=.0022){const pts=[[-rx*.82,-ry],[rx*.82,-ry],[rx,-ry*.75],[rx,ry*.75],[rx*.82,ry],[-rx*.82,ry],[-rx,ry*.75],[-rx,-ry*.75],[-rx*.82,-ry]];tube(mat,t=>{const q=t*(pts.length-1),i=Math.min(pts.length-2,Math.floor(q)),p=vmix(pts[i],pts[i+1],q-i);return add(add(C,mul(X,p[0])),mul(Y,p[1]))},r,5,16)}
export function disk(mat,C,X,Y,rx,ry,depth,n=16){const Z=unit(cross(X,Y));grid(mat,n,3,(u,v,i,j)=>{const rad=[.01,.96,1,.01][j],z=[-depth*.5,-depth*.5,depth*.15,depth*.62][j],a=u*T;return add(add(add(C,mul(X,cos(a)*rx*rad)),mul(Y,sin(a)*ry*rad)),mul(Z,z))},{wrap:true})}
export function builds(mats,getGuid){const out={};for(const [asset,bks] of registry){let sections=[],slots=[],sectionInfo=[];for(const [mat,b] of bks){if(!mats[mat])throw Error('unknown surface: '+mat);const slot=slots.length,at={position:Float32Array.from(b.p),normal:Float32Array.from(b.n),uv:Float32Array.from(b.u),color:Float32Array.from(b.c)};
 if(asset!=='Greatsword'){at.skinIndex=Uint16Array.from(b.j);at.skinWeight=Float32Array.from(b.w)}
 sections.push({materialSlot:slot,attributes:at,indices:b.i});slots.push({slotName:mat,sourceKey:asset+':'+mat,defaultMaterial:getGuid(mat,asset)});sectionInfo.push({mat,n:b.p.length/3,tri:b.i.length/3});}
 const mesh=createMeshBuilder({sections,materialSlots:slots}).build();if(!mesh.ok)throw mesh.error;out[asset]={mesh:mesh.value,sections:sectionInfo}}return out}
export function reset(){registry.clear()}
