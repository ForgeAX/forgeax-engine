import {assetsJobSources} from '@forgeax/engine/modeling';
import {definePack,definePackageId} from '@forgeax/engine/pack/source';
import {bellJob,bellOutputs} from './accumulator-job.ts';
export default definePack({schemaVersion:'2.0.0',packageId:definePackageId('2b39d6df-2f93-40e7-b5b7-dd81f095f5d9'),
 name:'Garden market hydraulic accumulator',parameters:[{name:'resolution',type:'u32',default:1024,minimum:512,maximum:2048}],
 build:ctx=>assetsJobSources(bellJob,{key:'garden-surge-bell',packageId:ctx.packageId,params:{resolution:ctx.values.resolution},outputs:bellOutputs}),
});
