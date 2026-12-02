import {assetsJobSources} from '@forgeax/engine/modeling';
import {definePack,definePackageId} from '@forgeax/engine/pack/source';
import {fanJob,fanOutputs} from './fan-casting-job.ts';
export default definePack({schemaVersion:'2.0.0',packageId:definePackageId('dc74e8a2-9804-4f8b-80b6-ad9cd068aa19'),
 name:'Salt-air condenser fan casting',parameters:[{name:'resolution',type:'u32',default:512,minimum:512,maximum:2048}],
 build:ctx=>assetsJobSources(fanJob,{key:'quay-fan-casting',packageId:ctx.packageId,params:{resolution:ctx.values.resolution},outputs:fanOutputs}),
});
