import type {Model} from '@forgeax/engine/modeling';

type Point3 = [number, number, number];
type AddFn = (name: string, part: Model) => void;
type LoftFn = (loops: readonly (readonly Point3[])[], material: string, closed?: boolean) => Model;

// The first-flush spout clears the public face of the counter. The removable
// screen sits below its mouth; a side branch takes filtered water to the beds.
export function strainerAssembly(add: AddFn, loft: LoftFn, high: boolean): void {
 const tube=(name: string, centers: readonly (readonly [number, number, number])[], radii: number | readonly number[], slot: string, sides = high ? 24 : 16): void => {
  const rings: Point3[][]=centers.map((p,i)=>{
   const before=centers[Math.max(0,i-1)]!,after=centers[Math.min(centers.length-1,i+1)]!;
   const axis=after.map((v,j)=>v-before[j]!),length=Math.hypot(...axis),t=axis.map(v=>v/length);
   const side=Math.abs(t[0]!)>.92?[t[2]!,0,-t[0]!]:[0,t[2]!,-t[1]!];
   const magnitude=Math.hypot(...side),u=side.map(s=>s/magnitude);
   const v=[t[1]!*u[2]!-t[2]!*u[1]!,t[2]!*u[0]!-t[0]!*u[2]!,t[0]!*u[1]!-t[1]!*u[0]!];
   const radius=typeof radii==='number'?radii:radii[i]!;
   return Array.from({length:sides},(_,j): Point3 => {
    const a=j*Math.PI*2/sides;return p.map((x,k)=>x+radius*(u[k]!*Math.cos(a)+v[k]!*Math.sin(a))) as Point3;
   });
  });
  add(name,loft(rings,slot));
 };
 const x=-1.10,z=-2.60;
 const reach=Math.hypot(.255,.525),point=(s: number, y: number): Point3 => [x+s*.255/reach,y,z+s*.525/reach];
 const spout: Point3[]=[point(0,2.080),point(0,2.045)],turns=high?14:7;
 for(let j=1;j<=turns;j++){
  const a=Math.PI*.5*j/turns;
  spout.push(point(.126*(1-Math.cos(a)),2.045-.126*Math.sin(a)));
 }
 spout.push(point(reach-.12,1.919));
 for(let j=1;j<=turns;j++){
  const a=Math.PI*.5*j/turns;
  spout.push(point(reach-.12+.12*Math.sin(a),1.919-.12*(1-Math.cos(a))));
 }
 spout.push(point(reach,1.753));
 tube('first-flush-spout',spout,.112,'copper',high?36:22);
 tube('compression-sleeve',[.238,.247,.271,.281,.325,.333,.356,.366].map(s=>point(s,1.919)),[.113,.131,.131,.122,.122,.131,.131,.113],'brass',high?32:20);
 // A gasketed break flange lets the operator remove the complete spout.
 tube('hopper-flange',[[x,2.133,z],[x,2.121,z],[x,2.077,z],[x,2.064,z],[x,2.036,z]],[.19,.273,.273,.192,.151],'oxide',high?32:20);
 for(let j=0;j<6;j++){
  const a=(j+.5)*Math.PI/3,px=x+.220*Math.cos(a),pz=z+.220*Math.sin(a);
  tube('flange-stud-'+j,[[px,2.087,pz],[px,2.059,pz],[px,2.050,pz]],[.033,.033,.026],'tin',6);
 }
 const tip=spout.at(-1)!;
 tube('nozzle-union',[[tip[0],1.845,tip[2]],[tip[0],1.827,tip[2]],[tip[0],1.772,tip[2]],[tip[0],1.749,tip[2]]],[.111,.142,.142,.115],'brass',12);
 const cx=-.83,cz=-2.10,levels: readonly (readonly [number, number, number])[]=[[1.075,.37,.20],[1.105,.42,.232],[1.278,.57,.339],[1.373,.612,.37],
  [1.403,.605,.364],[1.410,.571,.335],[1.392,.554,.321],[1.300,.526,.298],[1.175,.397,.214],[1.167,.348,.184]];
 const contour=(y: number, rx: number, rz: number): Point3[] => Array.from({length:high?88:56},(_,j): Point3 => {
  const a=j*2*Math.PI/(high?88:56),c=Math.cos(a),s=Math.sin(a);
  return [cx+rx*Math.sign(c)*Math.sqrt(Math.abs(c)),y,cz+rz*Math.sign(s)*Math.sqrt(Math.abs(s))];
 });
 add('strainer-sink',loft(levels.map(v=>contour(...v)),'porcelain'));
 // A curved splashback protects the reagent shelf beyond the removable bowl.
 // Its shallow rolled rim rises behind the spout and drops at the service side.
 const guard: Point3[][]=[],edge: Point3[][]=[],stations=high?20:12;
 for(let j=0;j<=stations;j++){
  const u=j/stations,a=(-99+141*u)*Math.PI/180,cs=Math.cos(a),sn=Math.sin(a);
  const wall=(d: number, y: number): Point3 => [cx+(.623+d)*cs,y,cz+(.381+d)*sn];
  const top=1.49+.31*Math.sin(Math.PI*u)**.72;
  guard.push([wall(0,1.354),wall(.017,1.333),wall(.030,1.365),wall(.038,top-.031),wall(.025,top),wall(.002,top-.008)]);
  edge.push([wall(-.009,top-.021),wall(-.010,top+.004),wall(.012,top+.019),wall(.036,top+.014),wall(.046,top-.010),wall(.033,top-.031)]);
 }
 add('splashback',loft(guard,'baffle'));
 add('splashback-rolled-rim',loft(edge,'tin'));
 const supports: readonly Point3[]=[[cx-.30,1.073,cz+.06],[cx-.29,.96,cz+.08],[cx-.27,.79,cz-.04],[cx-.26,.75,cz-.22]];
 tube('sink-brace',supports,.057,'oxide');
 // The front edge sits in the bowl. Rear shoes pitch the screen toward the
 // service aisle. The two bail handles lift the entire cassette out as one piece.
 const height=(dx: number, dz: number): number => 1.487+.082*dx-.147*dz;
 const onScreen=(dx: number, dz: number, lift = 0): Point3 => [cx+dx,height(dx,dz)+lift,cz+dz];
 const perimeter: readonly (readonly [number, number])[]=[[-.43,-.26],[.41,-.26],[.51,-.195],[.53,.155],[.434,.247],[-.43,.247],[-.527,.171],[-.527,-.166]];
 const rim: Point3[][]=[];
 for(const [dx,dz] of perimeter){
  rim.push(([[1.02,-.038],[1.023,.006],[1.008,.027],[.919,.027],[.898,.009],[.898,-.025]] as const)
   .map(([s,h])=>onScreen(dx*s,dz*s,h)));
 }
 add('cassette-folded-frame',loft(rim,'tin',true));
 for(let i=-5;i<=5;i++){
  const dx=i*.082,reach=.218-(Math.abs(i)===5?.029:0);
  const profile=(dz: number): Point3[] => ([[-.019,.007],[.019,.007],[.022,-.001],[.008,-.026],[-.008,-.026],[-.022,-.001]] as const).map(([w,h])=>onScreen(dx+w,dz,h));
  add('wedge-wire-'+i,loft([profile(-reach),profile(reach)],'filterSteel'));
 }
 for(const side of [-1,1]){
  const dx=side*.484;
  tube('cassette-bail-'+side,([[dx,-.121,.011],[dx,-.121,.082],[dx,-.090,.134],[dx,-.055,.144],[dx,.056,.144],[dx,.091,.133],[dx,.118,.095],[dx,.118,.011]] as readonly (readonly [number, number, number])[]).map(q=>onScreen(...q)),.021,'brass',high?16:10);
  for(const dz of [-.127,.121]){
   tube('bail-socket-'+side+'-'+dz,[onScreen(dx,dz,-.001),onScreen(dx,dz,.021),onScreen(dx,dz,.028)],[.041,.041,.031],'oxide',10);
  }
  const dz=side*.124;
  tube('screen-transom-'+side,[onScreen(-.49,dz,-.038),onScreen(.49,dz,-.038)],.021,'oxide',8);
  for(const zSeat of [-.160,.160]){
   const inner=height(side*.497,zSeat)-.022;
   const path: readonly (readonly [number, number])[]=[[.478,inner],[.526,inner],[.567,1.416],[.604,1.416],[.619,1.409],[.619,1.387]];
   const bends: Point3[][]=path.map(([w,y],j)=>{
    const before=path[Math.max(0,j-1)]!,after=path[Math.min(path.length-1,j+1)]!;
    const sx=side*(after[0]-before[0]),sy=after[1]-before[1],length=Math.hypot(sx,sy);
    return ([[-.008,-.027],[.008,-.027],[.008,.027],[-.008,.027]] as const)
     .map(([g,d]): Point3 => [cx+side*w-sy*g/length,y+sx*g/length,cz+zSeat+d]);
   });
   add('rim-hook-'+side+'-'+zSeat,loft(bends,'brass'));
  }
 }
 const bx=cx-.14,bz=cz+.14;
 tube('filtered-outlet',[[bx,1.084,bz],[bx,1.025,bz],[bx-.04,.977,bz-.04],[bx-.10,.954,bz-.055],[bx-.51,.90,bz-.09],[bx-.59,.82,bz-.18],[bx-.59,.80,bz-.31],[bx-.59,.80,-2.61]],.064,'copper');
 tube('drain-bulkhead',[[bx-.59,.80,-2.51],[bx-.59,.80,-2.475],[bx-.59,.80,-2.405],[bx-.59,.80,-2.389]],[.107,.156,.156,.093],'oxide',18);
 for(let j=0;j<4;j++){
  const a=(j+.5)*Math.PI/2,px=bx-.59+.119*Math.cos(a),py=.80+.119*Math.sin(a);
  tube('bulkhead-bolt-'+j,[[px,py,-2.411],[px,py,-2.382]],[.024,.022],'tin',6);
 }
 tube('service-pin',[[cx+.40,1.398,cz+.286],[cx+.40,1.441,cz+.286]],[.045,.041],'brass',8);
}
