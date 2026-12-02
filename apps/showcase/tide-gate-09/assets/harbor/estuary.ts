import {galleryEntry} from './gallery-entry.ts';
import {pumpGallery,trailingBed} from './pump-gallery.ts';
import {galleryStair,inStairDoor} from './gallery-access.ts';
import {collectorRoof} from './nursery.ts';
import {type Kit, patch, type Vec3} from './kit.ts';
const tau=Math.PI*2;
function perimeter(k: Kit, material: string, x: number, y: number, z: number, rx: number, rz: number, r: number, segments = 48, start = 0, arc = tau): void {
 let last: Vec3=[x+rx*Math.cos(start),y,z+rz*Math.sin(start)];
 for(let j=1;j<=segments;j++){const a=start+arc*j/segments,next: Vec3=[x+rx*Math.cos(a),y,z+rz*Math.sin(a)];k.pipe(material,last,next,r);last=next;}
}
function drum(k: Kit, m: string, x: number, y: number, z: number, rx: number, rz: number, h: number, repeat = 1, entrance = false): void {
 const mesh=patch(52,1,(u,v): readonly [Vec3, Vec3] => {const a=-u*tau;return [[Math.cos(a),v-.5,Math.sin(a)],[Math.cos(a),0,Math.sin(a)]];},(i)=>!entrance||!inStairDoor(-tau*(i+.5)/52));
 k.add(m,mesh,[x,y,z],[rx,h,rz],undefined,repeat);
 k.ell('deck',x,y+h*.49,z,rx,.09,rz);
}
export function hydroTerrace(k: Kit, x: number, z: number, far = false): void {
 // The retaining plinth, aqueducts and aeration pools connect the terraced roof farms.
 pumpGallery(k,x,z,far);
 for(let n=0;n<4;n++){
  const y=4.5+n*3.6,rx=13.8-n*2.03,rz=8.6-n*.97;
  drum(k,'seam-metal',x,y+1.5,z,rx-2.10,rz-1.90,2.83,4.9,n===0);
  drum(k,'shell',x,y+2.88,z,rx+.75,rz+.75,.42,2.2);
  drum(k,'navy',x,y+2.64,z,rx+.63,rz+.63,.21,2);
  perimeter(k,n%2?'mint':'ice',x,y+2.73,z,rx+.66,rz+.66,.043);
  for(let j=0;j<26;j++){
   const a=tau*j/26,c=Math.cos(a),s=Math.sin(a),xx=x+(rx+.18)*c,zz=z+(rz+.18)*s;
   if(n===0&&inStairDoor(a))continue;
   k.pipe('bronze',[xx,y+.12,zz],[xx-.21*c,y+2.64,zz-.21*s],.083);
   if(j%2===0 && !(n===0&&j>=6&&j<=10)){
    const outerX=x+(rx+.71)*c,outerZ=z+(rz+.71)*s;
    if(j%4===0)trailingBed(k,outerX,y+3.06,outerZ,a,n*17+j,far);
    else k.ell('garden',outerX,y+3.10,outerZ,.94,.21,.65);
   }
  }
 }
 collectorRoof(k,x,z);
}
export function estuary(k: Kit): void {
 // Continuous occupied embankments prevent isolated towers from standing above an empty horizon.
 for(const [x,z,w,d] of [[0,-57,134,19],[-59,3,19,118],[62,3,21,120],[0,62,137,17]] as const){
  k.box('steel',x,-.9,z,w,4.9,d,undefined,4.6);
  k.box('navy',x,1.73,z,w+.7,.39,d+.65,undefined,3.2);
 }
 galleryStair(k);galleryEntry(k);
 // The same access bay on the far tower is reached by a service ladder.
 k.box('deck',37.47,4.39,46.13,4.86,.18,2.81,undefined,1.46);
 for(const xx of [35.31,39.59])k.pipe('verdigris',[xx,-.71,47.12],[xx,4.41,47.12],.173);
 k.pipe('bronze',[35.31,5.42,47.30],[38.44,5.42,47.30],.055);
 for(const xx of [35.31,36.86,38.44])k.pipe('metal',[xx,4.44,47.30],[xx,5.42,47.30],.041);
 for(const xx of [38.79,39.47])k.pipe('verdigris',[xx,-.39,47.67],[xx,5.32,47.67],.054);
 for(let i=0;i<15;i++)k.pipe('metal',[38.79,.03+i*.32,47.67],[39.47,.03+i*.32,47.67],.034);
}
