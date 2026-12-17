import { AssetGuid } from '@forgeax/engine/pack/guid';
import { KIT_PACKAGE_IDS } from '../contracts/package-guids.ts';
import {gameMesh} from './game-materials.mjs';
import { reset,builds,boneList,bmap } from './mesh-tools.mjs';
import { face,cuirass,arms } from './armour.mjs';
import { legs,hands,harness } from './equipment.mjs';
import { coat,scarf,hat } from './textiles.mjs';
import { sword } from './sword.mjs';
import { M } from './surfaces.mjs';
export const packageId=KIT_PACKAGE_IDS.ashenHunter;
export const sourceKey=(key)=>key.replace(/[A-Z]/g, c=>'-'+c.toLowerCase());
export const guid=(key)=>AssetGuid.derive(packageId,sourceKey(key));
export function makeHunter(){
 reset();face();cuirass();arms();hands();legs();harness();coat();scarf();hat();sword();
 return builds(M,(m,part)=>guid('material/'+(part==='Greatsword'?'weapon-':'')+m));
}
export function publish(){
 const assets={};const meshes=makeHunter();
 assets['sampler/repeat']={kind:'sampler',magFilter:'linear',minFilter:'linear',mipmapFilter:'linear',addressModeU:'repeat',addressModeV:'repeat',addressModeW:'repeat'};
 for(const [name,o] of Object.entries(meshes))assets['mesh/'+name.toLowerCase()]=gameMesh(name,o,assets,guid);
 const names=boneList.map(b=>b.name);
 const parents=boneList.map(b=>b.par==null?-1:bmap[b.par]);
 const rest=boneList.map((b,i)=>({position: b.pos.map((n,k)=>n-(parents[i]<0?0:boneList[parents[i]].pos[k])),rotation:[0,0,0,1],scale:[1,1,1]}));
 const inverse=boneList.map(b=>[1,0,0,0,0,1,0,0,0,0,1,0,-b.pos[0],-b.pos[1],-b.pos[2],1]);
 assets['skeleton/ashen-hunter']={kind:'skeleton',jointCount:names.length,inverseBindMatrices:Float32Array.from(inverse.flat())};
 const paths=[];for(let i=0;i<names.length;i++)paths.push(parents[i]<0?names[i]:paths[parents[i]]+'/'+names[i]);
 assets['skin/ashen-hunter']={kind:'skin',skeletonGuid:AssetGuid.format(guid('skeleton/ashen-hunter')),jointPaths:paths};
 return {assets,meshes,names,parents,rest,inverse};
}
