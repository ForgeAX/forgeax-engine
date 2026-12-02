import {assetsJobSources} from '@forgeax/engine/modeling';
import {definePack,definePackageId} from '@forgeax/engine/pack/source';
import {pumpJob,pumpOutputs} from './pump-job.ts';
export default definePack({schemaVersion:'2.0.0',packageId:definePackageId('3256a64c-8886-4459-9b21-4a264cb444e0'),
 name:'Pressure gallery castings and glazing',parameters:[{name:'resolution',type:'u32',default:2048,minimum:512,maximum:2048}],
 build:ctx=>assetsJobSources(pumpJob,{key:'pump-house-facade',packageId:ctx.packageId,params:{resolution:ctx.values.resolution},outputs:pumpOutputs}),
});
