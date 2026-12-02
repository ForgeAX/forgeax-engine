import {sharePackedVertices} from './compact-vertices.ts';
import {definePack,definePackageId} from '@forgeax/engine/pack/source';
import {ok} from '@forgeax/engine/types';
import {Kit} from './kit.ts';
import {bearingPier} from './gate-bearing-pier.ts';
import {westTideTransmitter} from './tide-transmitter.ts';
import {gate} from './zones.ts';
function finishStandalone(kit:Kit){
 const mesh=sharePackedVertices(kit.finish()),indices=mesh.indices;
 return indices instanceof Uint32Array && indices.every(index=>index<=0xffff)
  ?{...mesh,indices:new Uint16Array(indices)}:mesh;
}
export default definePack({schemaVersion:'2.0.0',packageId:definePackageId('fb80ffba-7852-50ae-8940-42f41141ef92'),build(){
 const ring=new Kit(),pier=new Kit();
 gate(ring);westTideTransmitter(ring);bearingPier(pier);
 return ok({'mesh/gate':finishStandalone(ring),'mesh/bearing-pier':finishStandalone(pier)});
}});
