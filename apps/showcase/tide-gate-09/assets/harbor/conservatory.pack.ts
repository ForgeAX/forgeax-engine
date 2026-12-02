import {sharePackedVertices} from './compact-vertices.ts';
import {AssetGuid,definePack,definePackageId} from '@forgeax/engine/pack/source';
import {ok} from '@forgeax/engine/types';
import {samplingHead} from './harbor-machines.ts';
import {Kit} from './kit.ts';
import {conservatory} from './zones.ts';
const packageId=definePackageId('06b7f1a0-8c63-5e43-bf33-dc04db9129d6');
export default definePack({schemaVersion:'2.0.0',packageId,build(){
 const nearby=new Kit(),distant=new Kit(),moving=new Kit();
 conservatory(nearby);conservatory(distant,true);samplingHead(moving);
 const near=sharePackedVertices(nearby.finish()),far=sharePackedVertices(distant.finish());
 // The renderer packs both levels into one index buffer.
 const indices=near.indices instanceof Uint32Array && far.indices instanceof Uint16Array
  ? new Uint32Array(far.indices) : far.indices;
 return ok({
  'mesh/conservatory':{...near,lods:[{mesh:AssetGuid.derive(packageId,'mesh/conservatory-distant'),screenSize:.23}],lodHysteresis:.06},
  'mesh/conservatory-distant':{...far,indices},'mesh/sampler':sharePackedVertices(moving.finish()),
 });
}});
