import {createMeshBuilder} from '@forgeax/engine/geometry';
import {definePack,definePackageId} from '@forgeax/engine/pack/source';
import {Materials} from '@forgeax/engine/render';
import {ok} from '@forgeax/engine/types';
export default definePack({schemaVersion:'2.0.0',packageId:definePackageId('21a73516-c467-4399-a32c-753cffbb0393'),parameters:[{name:'seed',type:'u32',default:9041}],build({values}){
 let seed=Number(values.seed);const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};
 const rain:number[]=[],dust:number[]=[];
 for(let i=0;i<1400;i++){
  const x=-18+random()*52,z=-33+random()*67,y=-1+random()*23;
  if((x<-3&&z>16)||(x<-6&&z>-12&&z<10)||(x>22&&z<31))continue;
  rain.push(x,y,z,x+.012,y+.06+random()*.11,z+.006);
 }
 for(let i=0;i<180;i++)dust.push(-17+random()*12,.12+random()*4.9,16+random()*16);
 function points(p:number[],type:'line-list'|'point-list'){return createMeshBuilder({attributes:{position:new Float32Array(p)},submeshes:[{topology:type,vertexCount:p.length/3}]}).build().unwrap();}
 return ok({'mesh/rain':points(rain,'line-list'),'mesh/dust':points(dust,'point-list'),'material/rain':Materials.unlit([.24,.32,.42,.19],{blendMode:'additive'}),'material/dust':Materials.unlit([.83,.59,.31,.40],{blendMode:'additive'})});
}});
