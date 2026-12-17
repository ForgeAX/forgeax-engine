import {assetsJobSources} from '@forgeax/engine/modeling';
import {definePack,definePackageId} from '@forgeax/engine/pack/source';
import {sheaveJob,sheaveOutputs} from './sheave-job.ts';
export default definePack({schemaVersion:'2.0.0',packageId:definePackageId('0c8d691c-df25-4caf-a0b5-b0d2ecde2fa9'),
 name:'Cable loft return sheaves',parameters:[{name:'resolution',type:'u32',default:1024,minimum:512,maximum:2048}],
 build:ctx=>assetsJobSources(sheaveJob,{key:'double-groove-wheel',packageId:ctx.packageId,params:{resolution:ctx.values.resolution},outputs:sheaveOutputs}),
});
