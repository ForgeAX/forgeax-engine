import {assetsJobSources} from '@forgeax/engine/modeling';
import {definePack,definePackageId} from '@forgeax/engine/pack/source';
import {sorterJob,sorterOutputs} from './sorter-job.ts';
export default definePack({schemaVersion:'2.0.0',packageId:definePackageId('5e3b74ad-2375-445a-9367-000e54585b53'),
 name:'Air terminal pressed transfer housing',parameters:[{name:'resolution',type:'u32',default:1024,minimum:512,maximum:2048}],
 build:ctx=>assetsJobSources(sorterJob,{key:'pressed-sorter-casing',packageId:ctx.packageId,params:{resolution:ctx.values.resolution},outputs:sorterOutputs}),
});
