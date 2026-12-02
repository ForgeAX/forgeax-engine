import {model,sel} from '@forgeax/engine/modeling';
import {type Kit, patch, type Vec3} from './kit.ts';
import {dischargeSlots,outletPoint,landingRun,basinLevel} from './discharge-layout.ts';

type Point3 = [number, number, number];
type OutletFn = (across: number, run: number, y: number) => Point3;

// Each outlet consists of a flared spill box, a shear lip and separated jets.
// The channel surface receives the matching footprint from discharge-layout.
function spillBox(k: Kit, P: OutletFn, width: number, far: boolean): void {
 const half=width*.5;
 // Cross sections run from the tower wall to the outlet. Folded free edges,
 // sloping cheeks and the bottom plate form one open trough with thickness.
 const loop=(u: number, h: number, w: number): Point3[] => {
  const profile: readonly (readonly [number, number])[]=[[-w-.066,h+.34],[-w+.022,h+.34],[-w+.022,h+.285],[-w-.012,h+.285],[-w+.045,h+.062],[w-.045,h+.062],[w+.012,h+.285],[w-.022,h+.285],[w-.022,h+.34],[w+.066,h+.34],[w+.061,h+.25],[w+.005,h-.022],[-w-.005,h-.022],[-w-.061,h+.25]];
  return profile.map(([side,y])=>P(side,u,y));
 };
 const m=model(),op=m.loft({profiles:[loop(-1.20,4.51,half*.80),loop(-.49,4.53,half*.91),loop(.018,4.53,half+.025)],segments:1,match:'index',material:'formed'});
 if(op.status==='failed')throw op.error;
 m.orient(sel.all());m.markSharp(sel.edges.dihedral('>',42));m.uv.project({mode:'box',scale:.65});
 k.add('marine-enamel',m.toMesh({normals:{mode:'autoSmooth',angle:42}}).unwrap().mesh,[0,0,0],[1,1,1],undefined,.91);
 k.pipe('rail-brass',P(-half-.045,.018,4.595),P(half+.045,.018,4.595),.034,.034,far?8:16);
 for(const side of [-1,1]){
  k.pipe('verdigris',P(side*(half+.025),-.81,4.00),P(side*half,-.08,4.53),.058,.075,8);
  k.pipe('metal',P(side*half,-.68,4.52),P(side*half,-.68,4.83),.057,.052,8);
  if(!far)for(const u of [-.77,-.36,-.08]){
   const tx=side*(half*(1+.14*u)+.050);k.pipe('bronze',P(tx,u,4.66),P(tx+side*.029,u,4.66),.032,.032,6);
  }
 }
}
function pressedSection(k: Kit, P: OutletFn, material: string, sections: readonly (readonly Vec3[])[]): void {
 const m=model(),op=m.loft({profiles:sections.map(s=>s.map(([x,d,y])=>P(x,d,y))),segments:1,match:'index',material:'formed'});
 if(op.status==='failed')throw op.error;
 m.orient(sel.all());m.markSharp(sel.edges.dihedral('>',44));m.uv.project({mode:'box',scale:.5});
 k.add(material,m.toMesh({normals:{mode:'autoSmooth',angle:44}}).unwrap().mesh,[0,0,0],[1,1,1],undefined,.8);
}
// A rising gate regulates the head above the spill lip. Guide shoes slide
// inside the side channels; the captive nut sits on the upper crossbeam.
function penstock(k: Kit, P: OutletFn, width: number, far: boolean): void {
 const beam=(x: number, scale: number): Point3[] => ([[-.33,5.44],[-.42,5.51],[-.42,5.67],[-.36,5.75],[-.18,5.75],[-.14,5.69],[-.14,5.50],[-.18,5.44]] as const).map(([d,y]): Point3 => [x,d,5.60+(y-5.60)*scale]);
 const half=width*.5+.077;
 pressedSection(k,P,'marine-enamel',[beam(-half-.06,.72),beam(-half+.04,1),beam(0,1.12),beam(half-.04,1),beam(half+.06,.72)]);
 const plate=(x: number): Point3[] => ([[-.57,4.77],[-.43,4.77],[-.36,4.82],[-.36,5.19],[-.40,5.24],[-.56,5.24]] as const).map(([d,y]): Point3 => [x,d,y]);
 pressedSection(k,P,'marine-enamel',[plate(-half+.046),plate(half-.046)]);
 for(const side of [-1,1]){
  const x=side*half;
  const shoe=(y: number): Point3[] => ([[-.063,-.58],[.064,-.58],[.064,-.21],[-.063,-.21],[-.063,-.27],[.004,-.27],[.004,-.52],[-.063,-.52]] as const).map(([s,d]): Point3 => [x+side*s,d,y]);
  pressedSection(k,P,'verdigris',[shoe(4.52),shoe(5.56)]);
  k.pipe('bronze',P(x,-.21,4.91),P(x,-.14,4.91),.064,.052,far?6:12);
  k.pipe('bronze',P(x,-.21,5.45),P(x,-.14,5.45),.064,.052,far?6:12);
  const gauge=x+side*.071;
  for(let i=0;i<(far?3:7);i++){
   const y=4.90+i*(far?.19:.079);
   k.pipe('porcelain',P(gauge,-.24,y),P(gauge,-.24+(i%2?.038:.065),y),.012,.012,4);
  }
 }
 k.pipe('metal',P(0,-.455,5.19),P(0,-.455,5.96),.049,.049,far?8:16);
 k.pipe('bronze',P(0,-.455,5.60),P(0,-.455,5.83),.113,.086,far?8:16);
 const [cx,cy,cz]=P(0,-.455,5.96);
 k.ring('red',cx,cy,cz,.213,.025,Math.PI*2,[Math.PI/2,0,0],far?14:32);
 for(let j=0;j<3;j++){const a=j*2*Math.PI/3;k.pipe('verdigris',[cx,cy-.039,cz],[cx+.20*Math.cos(a),cy,cz+.20*Math.sin(a)],.018,.014,6);}
 for(let i=0;i<3;i++){
  const x=(i-1)*width*.295;
  const flange=(y: number, w: number): Point3[] => ([[-w,-.36],[-w*.62,-.312],[w*.62,-.312],[w,-.36]] as const).map(([s,d]): Point3 => [x+s,d,y]);
  pressedSection(k,P,'verdigris',[flange(4.81,.042),flange(4.88,.046),flange(5.16,.041),flange(5.21,.021)]);
 }
}
function addFlow(k: Kit, angle: number, cols: number, rows: number, point: (u: number, v: number) => Point3, mapUV: (u: number, v: number) => readonly [number, number]): void {
 const sheet=patch(cols,rows,(u,v): readonly [Vec3, Vec3] => {
  const p=point(u,v),a=point(u+.0001,v),b=point(u,v+.0001);
  const x=a.map((c,i)=>c-p[i]!),y=b.map((c,i)=>c-p[i]!),q: Point3=[x[1]!*y[2]!-x[2]!*y[1]!,x[2]!*y[0]!-x[0]!*y[2]!,x[0]!*y[1]!-x[1]!*y[0]!];
  const len=Math.hypot(...q)||1;if(q[0]*Math.cos(angle)+q[2]*Math.sin(angle)<0)q.forEach((s,i)=>{q[i]=-s;});
  return [p,q.map(c=>c/len) as Point3];
 });
 const uv=sheet.attributes.uv as number[];
 for(let i=0;i<uv.length;i+=2){const [u,v]=mapUV(uv[i]!,uv[i+1]!);uv[i]=u;uv[i+1]=v;}
 k.add('falling-stream',sheet,[0,0,0]);
}
function fallingWater(k: Kit, P: OutletFn, width: number, angle: number, far: boolean): void {
 const cuts=width>1.5?[0,.20,.57,.71,1]:[0,.37,1];
 for(let j=1;j<cuts.length;j++){
  const lo=cuts[j-1]!,hi=cuts[j]!,seed=j*8.56+angle*6.2,taper=.09+.31*(.5+.5*Math.sin(seed));
  const sheet=(u: number, v: number): Point3 => {
   const t=lo+u*(hi-lo),fall=v*v,free=Math.max(0,(v-.35)/.65),meander=.084*Math.sin(seed+v*6.8)*free;
   const side=(t-.5)*width*(1-.045*v)+(u-.5)*width*(hi-lo)*(-taper*free)+meander;
   const flute=.082*Math.sin(t*width*8.7+v*5.2)+.044*Math.sin(t*width*17.-v*6.3);
   return [side,landingRun*v+.32*Math.sin(Math.PI*v)+v*flute+free*.11*Math.sin(seed),4.604-5.08*fall];
  };
  addFlow(k,angle,far?4:9,far?12:24,(u,v)=>P(...sheet(u,v)),(u,v)=>[(lo+u*(hi-lo))*width,v]);
  // The visible edge rolls under the sheet. Below the lip it tightens into
  // a cord, with a real cross section at the point where it hits the basin.
  for(const edge of [0,1]){
   const radius=.022+.024*Math.min(1,(hi-lo)*width);
   const roll=patch(far?6:10,far?12:26,(u,v): readonly [Vec3, Vec3] => {
    const a=u*Math.PI*2,[across,run,h]=sheet(edge,v),twist=a+v*2.57+seed;
    const r=radius*(.67+.36*v)*(.86+.14*Math.cos(3*twist));
    const sn=Math.sin(a),cs=Math.cos(a),theta=angle+a;
    return [P(across+r*sn,run+r*cs,h),[Math.cos(theta),.03,Math.sin(theta)]];
   });
   const uv=roll.attributes.uv as number[];
   for(let i=0;i<uv.length;i+=2)uv[i]=(lo+edge*(hi-lo))*width+(uv[i]!-.5)*radius*3.6;
   k.add('falling-stream',roll,[0,0,0]);
  }

 }

}
// A hydraulic jump lifts the surface at each actual foot. The radial
// section rolls into a low, broken crest before crossing back below the
// analytic basin surface. Adjacent plumes share a continuous foam footprint.
function impactVolume(k: Kit, P: OutletFn, width: number, angle: number, far: boolean): void {
 const lobes=width>1.5?3:2;
 for(let j=0;j<lobes;j++){
  const phase=j*2.37+angle,offset=((j+.5)/lobes-.5)*width*.90;
  const sample=(turn: number, r: number): Point3 => {
   const a=turn*Math.PI*2,cs=Math.cos(a),sn=Math.sin(a),split=.88+.11*Math.sin(3*a+phase)+.08*Math.sin(5*a-phase);
   const side=offset+cs*r*(.48*width/lobes+.16)*split;
   const run=landingRun+.085+sn*r*(sn>0?.77:.43)*split+.19*r*r;
   const [x,,z]=P(side,run,0);
   const shoulder=.44+.085*Math.sin(3*a+phase);
   const curling=Math.exp(-((r-shoulder)**2)/.032)*(.095+.12*(.5+.5*Math.cos(2*a+phase)));
   const lift=(.20+.045*width)*(1-r*r)+curling-.105*r**4;
   return [x,basinLevel(x,z)+lift,z];
  };
  const shape=patch(far?16:36,far?5:10,(u,v): readonly [Vec3, Vec3] => {
   const r=.006+.994*v,p=sample(u,r),a=sample(u+.0002,r),b=sample(u,r+.0002);
   const dx=a.map((x,i)=>x-p[i]!),dr=b.map((x,i)=>x-p[i]!);
   let n: Point3=[dx[1]!*dr[2]!-dx[2]!*dr[1]!,dx[2]!*dr[0]!-dx[0]!*dr[2]!,dx[0]!*dr[1]!-dx[1]!*dr[0]!];
   if(n[1]<0)n=n.map(q=>-q) as Point3;const l=Math.hypot(...n)||1;
   return [p,n.map(q=>q/l) as Point3];
  });
  const uv=shape.attributes.uv as number[];
  for(let i=0;i<uv.length;i+=2)uv[i+1]=uv[i+1]!+2;
  k.add('falling-stream',shape,[0,0,0]);
 }
}
export function galleryDischarge(k: Kit, x: number, z: number, far = false): void {
 for(const [a,w] of dischargeSlots){
  const P: OutletFn=(across,run,y)=>outletPoint(x,z,a,across,run,y);
  spillBox(k,P,w,far);penstock(k,P,w,far);fallingWater(k,P,w,a,far);impactVolume(k,P,w,a,far);
 }
}
