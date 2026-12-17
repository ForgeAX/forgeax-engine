import {sharePackedVertices} from './compact-vertices.ts';
import {definePack,definePackageId} from '@forgeax/engine/pack/source';
import {ok} from '@forgeax/engine/types';
import {Kit} from './kit.ts';
import {airFreighter} from './air-freighter.ts';
import {materialRef} from './material-ids.ts';
import {ferry} from './zones.ts';
// Each physical surface retains its original draw section. Separating the
// painted fittings lets both rigid meshes address their vertices with 16 bits.
function passengerMesh(kit:Kit){
 const mesh=sharePackedVertices(kit.finish({glass:materialRef('laminated-glass')}));
 const vertexCount=mesh.submeshes.reduce((sum,section)=>sum+section.vertexCount,0);
 return vertexCount<=65535 && mesh.indices instanceof Uint32Array
  ? {...mesh,indices:new Uint16Array(mesh.indices)} : mesh;
}
export default definePack({schemaVersion:'2.0.0',packageId:definePackageId('6349d52f-3745-580e-acf5-f28a0bdfa9e3'),build(){
 const cabin=new Kit(),fittings=new Kit(),cargo=new Kit();
 ferry(cabin);airFreighter(cargo);
 const painted=cabin.sections.get('port-palette');
 if(!painted)throw new Error('Passenger ferry requires a painted fittings section');
 fittings.sections.set('port-palette',painted);
 cabin.sections.delete('port-palette');
 return ok({'mesh/ferry':passengerMesh(cabin),'mesh/ferry-fittings':passengerMesh(fittings),
  'mesh/freighter':sharePackedVertices(cargo.finish())});
}});
