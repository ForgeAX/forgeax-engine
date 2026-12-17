import {condenserLamps,condenserPoint as point,housingPose} from './condenser-layout.ts';
import {headworksPoint} from './market-route.ts';
import {type Kit, patch, type Vec3} from './kit.ts';
import {lettering} from './port-fittings.ts';
import {model,sel} from '@forgeax/engine/modeling';

type Point3 = [number, number, number];
type ProfileRow = readonly [number, number, number, number, number, number?];

function skin(k: Kit, material: string, profiles: readonly (readonly Point3[])[], caps = true): void {
 const part=model(),result=part.loft({profiles,caps,segments:1,match:'index',sharpAngle:44,material});
 if(result.status==='failed')throw result.error;
 part.orient(sel.all());part.uv.project({mode:'box',scale:1.8});
 k.add(material,part.toMesh({normals:{mode:'autoSmooth',angle:44}}).unwrap().mesh,[0,0,0]);
}

const tau=2*Math.PI;
const chamfer: readonly (readonly [number, number])[]=[[-.76,-1],[.63,-1],[1,-.61],[1,.52],[.60,1],[-.70,1],[-1,.58],[-1,-.56]];
const profile=(u: number, y: number, d: number, w: number, depth: number, tilt = 0): Point3[] => chamfer.map(([a,b])=>point(u+a*w,y+tilt*b,d+b*depth));
const pipe=(k: Kit, m: string, a: Vec3, b: Vec3, r: number, rb = r, n = 12, _openEnded?: boolean): void => k.pipe(m,point(...a),point(...b),r,rb,n);

// The intake bell faces the quay. Salt air crosses the demister and the
// cooling bank below it. Condensate drains into the instrument district.
export function condensingHouse(k: Kit): void {
 const shell=(m: string, rows: readonly ProfileRow[]): void => skin(k,m,rows.map(row=>profile(...row)));
 shell('seam-metal',[[0,-3,0,5.84,4.8],[0,.55,0,5.84,4.8],[.18,1.5,-.1,5.30,4.2],[.42,8.3,-.75,4.95,3.66],[.85,11.1,-1.12,4.04,3.38]]);
 shell('bronze',[[.38,7.70,-.72,5,3.75],[.39,7.98,-.72,5.06,3.79],[.4,8.1,-.73,5.01,3.74]]);
 function buildExhaustCrown(): void {
  // Two different exhaust trunks form an open, raked crown. Each mouth has a
  // rolled lip and a dark internal throat recessed below the cut of its cowl.
  const trunks: readonly (readonly ProfileRow[])[]=[
   [[-3.56,1,-.52,1.48,2.71],[-4.67,9,-.72,1.46,2.46],[-4.99,17,-1.2,1.2,2.05],[-4.68,24,-.86,.98,1.80],[-4.03,29,.68,1.07,2],[-4.65,33.2,2.45,2.12,2.51,1.55]],
   [[3.41,1,-.80,1.53,2.80],[4.54,11,-1.45,1.50,2.62],[5.14,19,-1.82,1.30,2.36],[4.75,26.4,-2.24,1.0,2.02],[3.10,31.10,-1.20,.98,1.90],[2.10,35.3,.12,1.22,2.13],[2.90,38.60,1.46,2.59,2.81,1.88]]
  ];
  for(const rows of trunks){
   skin(k,'verdigris',rows.map(row=>profile(...row)),false);
   const [u,y,d,w,l,t]=rows.at(-1)!,polygons: Point3[][]=[];
   for(const [dy,sw,sd] of [[-.84,.91,.91],[-.27,1.025,1.025],[.04,1.04,1.04],[.18,.98,.98],[.11,.81,.78],[-1.12,.71,.68]] as const)
    polygons.push(profile(u,y+dy,d,w*sw,l*sd,t));
   skin(k,'bronze',polygons,false);
   skin(k,'tread',[profile(u,y-.99,d,w*.711,l*.681,t),profile(u,y-1.89,d,w*.61,l*.57,t)]);
   for(let n=0;n<rows.length-1;n++){
    const a=rows[n]!,b=rows[n+1]!;
    for(const fraction of [-.54,.48]){
     const at=(row: ProfileRow): Point3 => [row[0]+fraction*row[3],row[1],row[2]+row[4]*1.016];
     pipe(k,fraction<0?'bronze':'metal',at(a),at(b),n<2?.122:.090);
    }
    if(n>0)shell('cabin-alloy',[a.map((v,i)=>i===1?v!-.205:i===3||i===4?v!*1.042:v) as unknown as ProfileRow,a.map((v,i)=>i===1?v!+.15:i===3||i===4?v!*1.044:v) as unknown as ProfileRow]);
   }
  }
 }
 buildExhaustCrown();
 const cx=-.13,cy=21.52;
 function buildFanPlenumAndGuard(): void {
  // The branch plenum widens to meet both exhaust risers behind the fan.
  shell('seam-metal',[[.23,16.38,-2.28,2.70,1.50],[.03,19.19,-2.08,3.66,1.66],[-.14,23.16,-2.37,3.96,1.88],[-.24,25.55,-2.65,4.33,1.55],[.25,27.29,-2.91,3.90,1.15]]);
  for(const side of [-1,1]){
   shell('verdigris',[[side*2.19,23.06,-2.53,1.27,1.23],[side*3.13,25.16,-2.48,1.22,1.31],[side*4.18,26.40,-2.02,1.14,1.30],[side*4.45,28.29,-1.67,1.10,1.33]]);
   for(const y of [23.74,24.39,25.07])pipe(k,'metal',[side*2.17,y,-1.02],[side*4.04,y+.56,-.97],.045);
  }
  for(let i=0;i<9;i++){
   const y=19.20+i*.56;
   pipe(k,'tread',[-2.83,y,-1.12],[2.62,y,-1.12],.13,.13,8);
  }
  for(let i=0;i<3;i++){
   const a=tau*(i/3+.10);
   const vane=(r: number, b: number, d: number, width: number): Point3[] => ([[-.54,0],[-.32,.10],[.39,.083],[.55,-.022],[-.27,-.069]] as const).map(([w,h])=>point(cx+r*(Math.cos(b)-Math.sin(b)*w*width),cy+r*(Math.sin(b)+Math.cos(b)*w*width),d+h));
   skin(k,'verdigris',[vane(.81,a,1.71,.24),vane(1.87,a+.125,1.79,.14),vane(3.32,a+.24,1.90,.063)]);
  }
  // A removable dished debris guard stays forward of the spinning impeller.
  // Its outer clips seat on the split flange while the center stands proud.
  const guardDepth=(r: number): number => 2.43+.64*(1-(r/3.98)**2);
  const guardPoint=(r: number, a: number, h = 0): Point3 => point(cx+r*Math.cos(a),cy+r*Math.sin(a),guardDepth(r)+h);
  for(const [r,wire] of [[.91,.047],[1.50,.031],[2.12,.036],[2.76,.041],[3.36,.043],[3.86,.071]] as const){
   const hoop=patch(54,6,(u,v): readonly [Vec3, Vec3] => {
    const a=u*tau,b=v*tau,c=Math.cos(a),d=Math.sin(a);
    return [guardPoint(r+wire*Math.cos(b),a,wire*Math.sin(b)),point(c*Math.cos(b),d*Math.cos(b),Math.sin(b))];
   });
   k.add(r===3.86?'bronze':'verdigris',hoop,[0,0,0]);
  }
  for(let i=0;i<8;i++){
   const a=tau*(i+.40)/8,stations=[.88,1.50,2.12,2.76,3.36,3.90];
   for(let j=1;j<stations.length;j++)k.pipe('metal',guardPoint(stations[j-1]!,a+.11*stations[j-1]!,.018),guardPoint(stations[j]!,a+.11*stations[j]!,.018),.036,.036,6);
   const end=a+.11*3.90;
   k.pipe('bronze',guardPoint(3.85,end,.023),point(cx+4.13*Math.cos(end),cy+4.13*Math.sin(end),2.24),.076,.093,8);
  }
 }
 buildFanPlenumAndGuard();
 function buildServiceLobby(): void {
  // An enclosed service lobby steps out to the landing instead of leaving
  // the fan on an isolated balcony. The door faces the operator on the quay.
  const booth=(mat: string, rows: readonly (readonly [number, number, number, number])[]): void => shell(mat,rows.map(([y,w,d,shift]): ProfileRow => [-4.49+shift,y,.45,w,d]));
  booth('seam-metal',[[16.71,.85,1.36,0],[17.48,1.70,2.01,-.31],[17.65,1.74,2.14,-.35],[20.87,1.56,2.02,-.52],[21.18,1.48,1.83,-.44]]);
  booth('verdigris',[[20.82,1.71,2.24,-.47],[21,1.79,2.33,-.46],[21.29,1.68,2.18,-.48],[21.61,1.22,1.41,-.30]]);
  const door=(mat: string, rows: readonly (readonly [number, number, number])[]): void => shell(mat,rows.map(([y,w,d]): ProfileRow => [-4.81,y,2.45,w,d]));
  door('bronze',[[17.51,.78,.15],[17.67,.82,.20],[20.11,.82,.20],[20.32,.66,.18]]);
  door('rubber',[[17.59,.68,.22],[17.69,.73,.22],[20.04,.73,.22],[20.18,.60,.22]]);
  door('cabin-coating',[[17.68,.61,.24],[17.78,.66,.24],[19.99,.66,.24],[20.10,.56,.24]]);
  door('optic',[[18.99,.46,.246],[19.09,.52,.25],[19.60,.52,.25],[19.71,.40,.246]]);
  pipe(k,'bronze',[-5.24,18.38,2.75],[-5.24,18.84,2.75],.049);
  pipe(k,'warm-lens',[-5.32,20.23,2.72],[-4.31,20.23,2.72],.062);
  // Pressure duct with an accessible seam and a framed clerestory above it.
  const sill=(u: number, h: number, d: number, w: number, l: number): Point3[] => profile(u,h,d,w,l);
  skin(k,'bronze',[sill(.6,26.31,-1.71,3.81,1.92),sill(.48,26.69,-1.61,4.21,2.08),sill(.40,26.79,-1.61,4.18,2.09)]);
  skin(k,'lantern-glaze',[sill(.40,26.82,-1.61,4.06,1.96),sill(-.01,28.21,-1.67,3.59,1.72)]);
  skin(k,'verdigris',[sill(-.01,28.15,-1.67,3.64,1.79),sill(-.16,28.41,-1.55,3.97,2.00),sill(-.40,28.78,-1.63,3.61,1.83)]);
  for(const u of [-2.13,-.93,.32,1.63,2.75])pipe(k,'bronze',[u,26.73,.43],[u-.24,28.28,.14],.07,.064);
  const plate=(mat: string, y: number, width: number, depth: number): void => skin(k,mat,[profile(-4.76,y-.132,depth,width,.058),profile(-4.76,y+.143,depth,width,.058)]);
  plate('tread',20.66,1.34,2.62);
  const label=point(-4.76,20.54,2.70);
  lettering(k,'INTAKE 4',...label,.24,'porcelain',Math.atan2(-.7846,-.62));
 }
 buildServiceLobby();
 function buildCondenserBankAndLanding(): void {
  // Stacked condenser plates and return bends descend to the sump. Alternating
  // end connections make the coolant path visible from the pressure platform.
  shell('navy',[[0,8.65,-1.2,3.34,1.80],[0,9.15,-1.08,3.58,1.95],[0,17.59,-1.07,3.56,1.89],[0,18.04,-1.20,3.29,1.73]]);
  for(let i=0;i<14;i++){
   const y=9.37+i*.57;
   shell('verdigris',[[0,y,-.44,3.33,1.44],[0,y+.092,-.4,3.43,1.53],[0,y+.19,-.44,3.35,1.45]]);
   pipe(k,'bronze',[-3.17,y+.155,1.30],[3.17,y+.155,1.30],.108);
   if(i<13){
    const side=i%2===0?1:-1;
    const path=Array.from({length:9},(_,j): Point3 => [side*(3.17+.285*Math.sin(j*Math.PI/8)),y+.155+.285*(1-Math.cos(j*Math.PI/8)),1.30]);
    for(let j=1;j<path.length;j++)pipe(k,'bronze',path[j-1]!,path[j]!,.109,.109,10);
   }
  }
  for(const s of [-1,1]){
   pipe(k,'metal',[s*3.84,7.5,.58],[s*3.58,18.44,.77],.27,.194);
   pipe(k,'verdigris',[s*3.58,17.74,.76],[s*2.92,19.13,1.27],.35,.29);
  }
  // The service landing wraps the throat without crossing its mouth.
  const deck=(y: number, w: number, d: number): Point3[] => profile(0,y,1.58,w,d);
  skin(k,'seam-metal',[deck(17.17,5.18,2.34),deck(17.27,5.49,2.57),deck(17.49,5.47,2.55),deck(17.56,5.26,2.46)]);
  for(const u of [-4.34,-2.65,-.9,.91,2.66,4.34])pipe(k,'metal',[u,17.51,4.12],[u,18.62,4.12],.060);
  for(const y of [18.04,18.59])pipe(k,'bronze',[-4.34,y,4.12],[4.34,y,4.12],.072);
  for(const u of [-4.37,-3.72])pipe(k,'bronze',[u,8.32,3.08],[u,17.96,3.08],.073);
  for(let i=0;i<26;i++)pipe(k,'metal',[-4.37,8.65+i*.34,3.08],[-3.72,8.65+i*.34,3.08],.044);
 }
 buildCondenserBankAndLanding();
 function buildLightsAndCoolantConnections(): void {
  // Hinged task lights bolt to the catwalk and the two exhaust trunks.
  for(const {seat,bracket,aim} of condenserLamps){
   const [u,y,d]=bracket,elbow: Point3=[seat[0],seat[1]+.31,seat[2]-.31];
   pipe(k,'verdigris',[u,y,d-.24],[u,y,d+.17],.32,.28);
   pipe(k,'bronze',bracket,elbow,.098,.079);
   pipe(k,'metal',[u,y-.63,d],[elbow[0],elbow[1]-.08,elbow[2]-.29],.062);
   pipe(k,'metal',elbow,seat,.094);
   const delta=aim.map((v,j)=>v-seat[j]!) as Point3,len=Math.hypot(...delta);
   const axis=(t: number): Point3 => seat.map((v,j)=>v+delta[j]!/len*t) as Point3;
   pipe(k,'seam-metal',axis(-.24),axis(.28),.15,.30);
   pipe(k,'satin-lens',axis(.22),axis(.26),.24);
   pipe(k,'bronze',axis(.27),axis(.31),.30,.30,12,true);
  }
  // The two ends of the bank connect to the accumulator's hydraulic cooler.
  // Pipes stay below the access landing and take their supports from the piers.
  const [tx,ty,tz,angle,scale]=housingPose,worldToLocal=(p: Vec3): Point3 => {
   const x=(p[0]-tx)/scale,z=(p[2]-tz)/scale;
   return [Math.cos(angle)*x-Math.sin(angle)*z,(p[1]-ty)/scale,Math.sin(angle)*x+Math.cos(angle)*z];
  };
  for(const [i,y] of [11.23,15.18].entries()){
   const side=i?1:-1,p=worldToLocal(headworksPoint(side*1.66,1.02,2.31));
   const stations: Point3[]=[point(3.15,y,1.27),point(4.05,y,1.43),point(4.62,y-.56,1.51),
    point(4.76,y-.64,1.52),[p[0]+.91,p[1]-.62,p[2]+.08],[p[0]+.28,p[1]-.06,p[2]],p];
   for(let j=1;j<stations.length;j++)k.pipe('verdigris',stations[j-1]!,stations[j]!,.167,.167,12);
   for(const j of [1,3,5]){
    const a=stations[j-1]!,b=stations[j]!,l=Math.hypot(...b.map((v,n)=>v-a[n]!));
    const cuff=(t: number): Point3 => b.map((v,n)=>v+(v-a[n]!)/l*t) as Point3;
    k.pipe(i?'bronze':'porcelain',cuff(-.25),cuff(-.09),.224,.224,12);
   }
  }
  // Collect the trays into a trunk reaching the quay manifold.
  for(const [a,b,r] of [[[2.74,9.41,1.31],[3.30,8.47,2.13],.28],[[3.30,8.47,2.13],[3.30,3.13,2.13],.39],[[3.30,3.13,2.13],[2.18,1.87,3.16],.39],[[2.18,1.87,3.16],[-.83,1.87,3.16],.39]] as const)
   pipe(k,'verdigris',a,b,r);
 }
 buildLightsAndCoolantConnections();
}

// The rotor has its own transform around the fan shaft. Its normal changes
// continuously across each twisted blade from the root saddle to the tip.
export function condenserRotor(k: Kit): void {
 for(let i=0;i<12;i++){
  const a=tau*i/12;
  const blade=(r: number, sweep: number, chord: number, z: number, twist: number): Point3[] => ([[-.56,0],[-.38,-.075],[.52,-.049],[.60,.018],[.38,.077],[-.49,.069]] as const)
   .map(([s,h]): Point3 => [r*Math.cos(a+sweep)-s*chord*Math.sin(a+sweep),r*Math.sin(a+sweep)+s*chord*Math.cos(a+sweep),z+s*twist+h]);
  skin(k,i%4===1?'verdigris':'cabin-coating',[blade(.72,-.27,.54,1.34,.63),blade(1.41,-.12,.81,1.15,.71),blade(2.47,.009,.97,.94,.58),blade(3.12,.17,.65,.72,.36)]);
 }
}
