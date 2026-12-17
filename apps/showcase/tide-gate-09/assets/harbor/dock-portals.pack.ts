import {assetsJobSources} from '@forgeax/engine/modeling';
import {definePack,definePackageId} from '@forgeax/engine/pack/source';
import {dockJob,dockOutputs} from './dock-rib-job.ts';
export default definePack({schemaVersion:'2.0.0',packageId:definePackageId('a4151d05-f274-4a64-9855-9de8c864f902'),
 name:'Cable shop cast portal frames',parameters:[{name:'resolution',type:'u32',default:1024,minimum:512,maximum:2048}],
 build:ctx=>assetsJobSources(dockJob,{key:'dock-arch',packageId:ctx.packageId,params:{resolution:ctx.values.resolution},outputs:dockOutputs}),
});
