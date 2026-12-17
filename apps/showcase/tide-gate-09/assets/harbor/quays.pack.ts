import {sharePackedVertices} from './compact-vertices.ts';
import {definePack,definePackageId} from '@forgeax/engine/pack/source';
import {ok} from '@forgeax/engine/types';
import {Kit} from './kit.ts';
import {quays} from './zones.ts';
export default definePack({schemaVersion:'2.0.0',packageId:definePackageId('e9bf957c-cf1b-5869-8b9c-b22f3745f957'),build(){
 const kit=new Kit();quays(kit);return ok({'mesh/quays':sharePackedVertices(kit.finish())});
}});
