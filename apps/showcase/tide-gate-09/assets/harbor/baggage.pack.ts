import {definePack,definePackageId} from '@forgeax/engine/pack/source';
import {ok} from '@forgeax/engine/types';
import {baggageRobot} from './baggage.ts';
import {Kit} from './kit.ts';
export default definePack({schemaVersion:'2.0.0',packageId:definePackageId('0ebdad36-3c43-48d9-9b7a-5044b207464f'),build(){
 const kit=new Kit();baggageRobot(kit);return ok({'mesh/baggage':kit.finish()});
}});
