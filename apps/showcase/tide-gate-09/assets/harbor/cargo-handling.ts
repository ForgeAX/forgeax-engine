import type {Kit, Vec3} from './kit.ts';
import {lettering} from './port-fittings.ts';

// The outboard bay keeps cold-chain pallets clear of the freighter's hull.
// Two roller tracks feed the sample containers to the covered reading station.
export function cargoHandling(k: Kit): void {
 const x=18.44,z=39.32;
 k.box('navy',x,-.40,z,4.70,.83,10.1,undefined,2.35);
 k.box('deck',x,.292,z,4.78,.31,10.22,undefined,1.63);
 k.box('deck',15.99,.367,34.05,1.69,.156,1.43,undefined,1.63);
 for(const xx of [15.35,16.64])k.pipe('metal',[xx,.04,33.53],[xx,.26,34.66],.13,.13,8);
 for(const end of [-1,1]){
  k.pipe('metal',[16.32,.11,z+end*3.92],[20.42,.11,z+end*3.92],.19,.17,8);
  k.pipe('tread',[20.78,-.19,z+end*3.29],[20.78,.34,z+end*3.29],.219,.19,14);
 }
 const px=19.25,pz=40.10;
 for(const side of [-1,1])k.box('ochre',px+side*.91,.61,pz,.13,.28,5.53,undefined,.9);
 for(let j=0;j<14;j++){
  const zz=pz-2.53+.39*j;
  k.pipe('metal',[px-.88,.74,zz],[px+.88,.74,zz],.087,.087,12);
 }
 for(let n=0;n<2;n++){
  const zz=pz-1.25+n*2.20,h=n?.98:1.40;
  k.box('tread',px,.885,zz,1.62,.13,1.87);
  k.box(n?'pressure-enamel':'cabin-alloy',px,.93+h*.5,zz,1.48,h,1.74,undefined,1.1);
  k.box('rubber',px,1.0+h,zz,1.54,.067,1.82);
  k.box('seam-metal',px,1.07+h,zz,1.58,.105,1.85,undefined,1.4);
  for(const sx of [-1,1])for(const sz of [-1,1]){
   k.box('bronze',px+sx*.73,1.03+h*.5,zz+sz*.85,.088,h+.16,.088,undefined,.69);
   k.box('ochre',px+sx*.776,1.0+h*.68,zz+sz*.64,.081,.203,.122);
  }
  for(let j=0;j<6;j++)k.box('metal',px-.745,1.1+.083*j,zz-.37,.041,.035,.71);
  k.box('optic',px-.77,1.18+h*.45,zz+.39,.079,.31,.55);
  lettering(k,n?'B 02':'C 09',px-.819,1.11+h*.45,zz+.39,.103,'ice',-Math.PI/2);
 }
 const t: Vec3=[19.93,.46,36.98];
 k.pipe('navy',t,[19.93,3.34,36.98],.124,.086,10);
 k.pipe('bronze',[19.93,3.34,36.98],[18.84,3.06,37.38],.11,.085,10);
 k.box('seam-metal',18.76,3.04,37.43,.77,.17,.48);
 k.box('warm-lens',18.76,2.945,37.43,.67,.025,.395);
 k.box('navy',19.92,1.76,36.86,.21,.83,.46);
 k.box('schedule',19.798,1.81,36.86,.03,.60,.38);
 for(let j=0;j<5;j++)k.box('amber',17.05+j*.48,.454,35.30,.26,.012,.077);
}
