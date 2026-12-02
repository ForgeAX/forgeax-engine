import {assetsJobSources} from '@forgeax/engine/modeling';
import {definePack,definePackageId} from '@forgeax/engine/pack/source';
import {liftJob,liftOutputs} from './lift-pump-job.ts';
export default definePack({schemaVersion:'2.0.0',packageId:definePackageId('a338740e-35b2-4338-872e-f7fb2a26fed3'),
 name:'Recovery hall recirculation pump',parameters:[{name:'resolution',type:'u32',default:512,minimum:256,maximum:2048}],
 build:ctx=>assetsJobSources(liftJob,{key:'recovery-lift-pump',packageId:ctx.packageId,params:{resolution:ctx.values.resolution},outputs:liftOutputs}),
});
