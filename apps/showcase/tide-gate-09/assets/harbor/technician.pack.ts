import {sharePackedVertices} from './compact-vertices.ts';
import {definePack,definePackageId} from '@forgeax/engine/pack/source';
import {ok} from '@forgeax/engine/types';
import {Kit} from './kit.ts';
import {technician} from './zones.ts';
export default definePack({schemaVersion:'2.0.0',packageId:definePackageId('e83d8d28-5d6a-5b4e-9d73-1213561d5263'),build(){
 const kit=new Kit();technician(kit);return ok({'mesh/technician':sharePackedVertices(kit.finish())});
}});
