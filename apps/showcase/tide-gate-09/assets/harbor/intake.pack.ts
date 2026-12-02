import {definePack,definePackageId} from '@forgeax/engine/pack/source';
import {ok} from '@forgeax/engine/types';
import {sharePackedVertices} from './compact-vertices.ts';
import {Kit} from './kit.ts';
import {intakeDock,screenBasket} from './intake-dock.ts';

export default definePack({schemaVersion:'2.0.0',packageId:definePackageId('9f06cb73-eadc-44bc-803e-b4e1196ac899'),build(){
 const landing=new Kit(),basket=new Kit();intakeDock(landing);screenBasket(basket);
 return ok({'mesh/intake':sharePackedVertices(landing.finish()),'mesh/basket':sharePackedVertices(basket.finish())});
}});
