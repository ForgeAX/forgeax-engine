import {assetsJobSources} from '@forgeax/engine/modeling';
import {definePack,definePackageId} from '@forgeax/engine/pack/source';
import {catcherJob,catcherOutputs} from './rain-catcher-job.ts';
export default definePack({schemaVersion:'2.0.0',packageId:definePackageId('3aa1f9ce-d408-5595-854a-d69d7779a67e'),
 name:'Garden market rainwater collector',parameters:[{name:'resolution',type:'u32',default:1024,minimum:512,maximum:2048}],
 build:ctx=>assetsJobSources(catcherJob,{key:'market-rain-catcher',packageId:ctx.packageId,params:{resolution:ctx.values.resolution},outputs:catcherOutputs}),
});
