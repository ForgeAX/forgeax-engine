import {definePack,definePackageId} from '@forgeax/engine/pack/source';
import {ok} from '@forgeax/engine/types';
import {Kit} from './kit.ts';
import {skimmer} from './zones.ts';
export default definePack({schemaVersion:'2.0.0',packageId:definePackageId('ca6f6baf-6795-59e4-85be-8c2917e23d7b'),build(){
 const kit=new Kit();skimmer(kit);return ok({'mesh/skimmer':kit.finish()});
}});
