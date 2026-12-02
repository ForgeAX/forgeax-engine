import {assetsJobSources} from '@forgeax/engine/modeling';
import {definePack,definePackageId} from '@forgeax/engine/pack/source';
import {valveJob,valveOutputs} from './valve-job.ts';
export default definePack({schemaVersion:'2.0.0',packageId:definePackageId('1ca8a66f-028d-4286-8862-a3af3d980b18'),
 name:'Filter door valve and sight glass',parameters:[{name:'resolution',type:'u32',default:1024,minimum:512,maximum:2048}],
 build:ctx=>assetsJobSources(valveJob,{key:'pressure-door',packageId:ctx.packageId,params:{resolution:ctx.values.resolution},outputs:valveOutputs}),
});
