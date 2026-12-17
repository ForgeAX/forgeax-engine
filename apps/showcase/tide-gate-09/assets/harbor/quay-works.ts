import {mooringLine} from './winch-line.ts';
import {model,sel} from '@forgeax/engine/modeling';
import type {MeshAsset} from '@forgeax/engine/types';
import type {Kit} from './kit.ts';
import {lettering} from './port-fittings.ts';

const tau=2*Math.PI;

// Build a bent suction main on the centre line of its circular sections.
// The submerged bell is flared. At the embankment this passes over the coping
// and turns through a ninety-degree elbow into the plant, without any mitres.
function suctionMain(): MeshAsset{
 const stations: [number, number, number][]=[[-1.07,0,.91],[-.94,0,.99],[-.78,0,.94],[-.53,0,.70],[.18,0,.62],[1.82,0,.62]];
 for(let i=1;i<=14;i++){
  const a=i*Math.PI/28;
  stations.push([1.82+1.20*Math.sin(a),-1.20*(1-Math.cos(a)),.62]);
 }
 stations.push([3.02,-2.42,.62],[3.02,-4.32,.62],[3.02,-6.24,.62]);
 const profiles=stations.map(([y,z,r],i)=>{
  const a=stations[Math.max(0,i-1)],b=stations[Math.min(stations.length-1,i+1)];
  const len=Math.hypot(b[0]-a[0],b[1]-a[1]),dy=(b[0]-a[0])/len,dz=(b[1]-a[1])/len;
  return Array.from({length:28},(_,j): [number, number, number]=>{
   const v=j*tau/28;return [r*Math.cos(v),y-dz*r*Math.sin(v),z+dy*r*Math.sin(v)];
  });
 });
 const m=model();m.loft({profiles,match:'index',segments:1,material:'cast-iron'});
 m.orient(sel.all());m.markSharp(sel.edges.dihedral('>',45));m.uv.project({mode:'box',scale:1});
 return m.toMesh({normals:{mode:'autoSmooth',angle:45}}).unwrap().mesh;
}

export function tidalForebay(k: Kit,x: number,z: number): void{
 const bend=suctionMain(),edge=z+10.79,deckY=2.23;
 for(const [i,dx] of [-6.34,0,6.34].entries()){
  const xx=x+dx;
  k.add('seam-metal',bend,[xx,0,edge],[1,1,1],undefined,2.35);
  // Flange rings, fixed bearing and split valve operators all sit on the main.
  for(const y of [.35,1.27]){
   k.pipe('verdigris',[xx,y-.075,edge],[xx,y+.075,edge],.76);
   for(let j=0;j<8;j++){
    const a=j*tau/8,px=xx+.69*Math.cos(a),pz=edge+.69*Math.sin(a);
    k.pipe('bronze',[px,y+.065,pz],[px,y+.125,pz],.061);
   }
  }
  for(const off of [2.44,4.23,6.12]){
   k.pipe('verdigris',[xx,3.02,edge-off-.07],[xx,3.02,edge-off+.07],.755);
  }
  k.pipe('bronze',[xx,3.02,edge-6.21],[xx,3.02,z-.85],.60);
  const axle=edge-3.39;
  k.pipe('metal',[xx,3.47,axle],[xx,3.99,axle],.18);
  k.ring('bronze',xx,4.01,axle,.45,.048,tau,[Math.PI/2,0,0],32);
  for(let j=0;j<5;j++){
   const a=j*tau/5;
   k.pipe('verdigris',[xx,4.015,axle],[xx+.43*Math.cos(a),4.015,axle+.43*Math.sin(a)],.038);
  }
  for(const dz of [1.82,5.22]){
   k.box('steel',xx,2.28,edge-dz,1.43,.70,.47,undefined,1.9);
   k.box('bronze',xx,2.62,edge-dz,1.34,.12,.56);
  }
  k.box('metal',xx+1.50,deckY,edge-1.53,1.16,.16,3.27);
  k.pipe('metal',[xx+1.94,deckY,edge-.04],[xx+1.94,3.17,edge-.04],.052);
  k.pipe('metal',[xx+1.94,deckY,edge-3.05],[xx+1.94,3.17,edge-3.05],.052);
  k.pipe('bronze',[xx+1.94,3.17,edge-.04],[xx+1.94,3.17,edge-3.05],.052);
  k.box('navy',xx+1.5,1.54,edge-.02,1.12,.69,.16);
  lettering(k,'0'+(i+1),xx+1.5,1.28,edge+.075,.43,'white');
 }
 const gaugeX=x+9.24,gaugeZ=z+9.88;
 k.box('ochre',gaugeX,.78,gaugeZ,.40,2.56,.08);
 for(let j=0;j<11;j++)k.box('rubber',gaugeX+(j%5===0?0:-.07),-.36+j*.235,gaugeZ+.047,j%5===0?.38:.23,.064,.018);
}

// The berth-side messenger winch lives on an overhanging service platform.
// A helical winding leads from its horizontal drum through a roller fairlead.
export function quayLineStation(k: Kit,x: number,z: number): void{
 const m=model(),section: readonly (readonly [number, number])[]=[[.008,-.59],[.44,-.59],[.51,-.54],[.51,-.48],[.37,-.45],
  [.32,-.33],[.32,.34],[.37,.46],[.51,.48],[.51,.54],[.44,.59],[.008,.59]];
 m.revolve({points:section,segments:44,material:'barrel'});m.rotate(sel.all(),'z',90);
 m.markSharp(sel.edges.dihedral('>',40));m.uv.project({mode:'box',scale:1});
 const drum=m.toMesh({normals:{mode:'autoSmooth',angle:40}}).unwrap().mesh;
 const ax=x,ay=.91,az=z-.48;
 k.box('deck',x,-.06,z-.69,3.64,.18,1.94,undefined,2.35);
 k.box('ochre',x,.047,z-1.62,3.64,.062,.075);
 for(const side of [-1,1]){
  const xx=x+side*.72;
  k.box('seam-metal',xx,.29,az,.32,.50,1.03,undefined,1.3);
  k.pipe('verdigris',[xx,.22,az-.37],[xx,ay,az],.14,.19);
  k.pipe('verdigris',[xx,.22,az+.37],[xx,ay,az],.14,.19);
  k.pipe('bronze',[xx-.16,ay,az],[xx+.16,ay,az],.19);
  k.pipe('metal',[xx,0,z-1.48],[xx,-.61,z+.05],.12);
 }
 k.add('marine-enamel',drum,[ax,ay,az],[1,1,1],undefined,.63);
 const lead: readonly [number, number, number]=[ax+.84,.40,z-1.35];
 mooringLine(k,ax,ay,az,lead,[ax+1.35,-.39,z-2.24]);
 for(const side of [-1,1]){
  const xx=x+side*.72;
  k.box('marine-enamel',xx,.099,az,.47,.14,1.15,undefined,.57);
  for(const dz of [-.43,.43])for(const dx of [-.15,.15]){
   k.pipe('rubber',[xx+dx,.163,az+dz],[xx+dx,.183,az+dz],.053);
   k.pipe('bronze',[xx+dx,.180,az+dz],[xx+dx,.212,az+dz],.040);
  }
  k.ring('metal',ax+side*.508,ay,az,.496,.022,tau,[0,Math.PI/2,0],48);
 }
 // A shielded service light throws a raking light across the winding.
 const mast=x-1.40;
 k.pipe('marine-enamel',[mast,.05,z-.96],[mast,1.42,z-.96],.045);
 k.pipe('bronze',[mast,1.42,z-.96],[mast+.23,1.49,z-.87],.038);
 k.box('marine-enamel',mast+.24,1.46,z-.86,.34,.15,.24,[0,-.34,-.32],.29);
 k.box('warm-lens',mast+.27,1.395,z-.85,.25,.025,.176,[0,-.34,-.32]);
 k.pipe('metal',[lead[0]-.29,.32,lead[2]],[lead[0]+.29,.32,lead[2]],.098);
 for(const side of [-1,1]){
  k.pipe('verdigris',[lead[0]+side*.31,.04,lead[2]],[lead[0]+side*.31,.43,lead[2]],.12);
  k.pipe('metal',[lead[0]+side*.31,.38,lead[2]],[lead[0]+side*.31,.56,lead[2]],.13);
 }
 const gear=x-1.04;
 k.pipe('seam-metal',[gear-.20,ay,az],[gear+.18,ay,az],.33);
 k.pipe('bronze',[gear-.21,ay,az],[gear-.13,ay,az],.35);
 k.box('ochre',gear,.36,az,.67,.12,.66);
 k.box('navy',x-.9,.08,z+.13,.68,.04,.29);
}
