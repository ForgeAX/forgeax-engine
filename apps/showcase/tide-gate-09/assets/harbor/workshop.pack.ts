import {sharePackedVertices} from './compact-vertices.ts';
import {definePack,definePackageId} from '@forgeax/engine/pack/source';
import {ok} from '@forgeax/engine/types';
import {Kit} from './kit.ts';
import {workshop} from './zones.ts';
export default definePack({schemaVersion:'2.0.0',packageId:definePackageId('97825350-1bf1-5306-b2d8-dcc2cbf9f8fa'),build(){
 const kit=new Kit();workshop(kit);return ok({'mesh/workshop':sharePackedVertices(kit.finish())});
}});
