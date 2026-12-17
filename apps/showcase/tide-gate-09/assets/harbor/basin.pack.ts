import {definePack,definePackageId} from '@forgeax/engine/pack/source';
import {ok} from '@forgeax/engine/types';
import {Kit} from './kit.ts';
import {basin} from './zones.ts';
export default definePack({schemaVersion:'2.0.0',packageId:definePackageId('1349137a-6f86-5a24-bfcc-e3ee48e597cf'),build(){
 const kit=new Kit();basin(kit);return ok({'mesh/basin':kit.finish()});
}});
