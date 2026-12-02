import {assetsJobSources} from '@forgeax/engine/modeling';
import {definePack,definePackageId} from '@forgeax/engine/pack/source';
import {recorderJob,recorderOutputs} from './recorder-drive-job.ts';
export default definePack({schemaVersion:'2.0.0',packageId:definePackageId('2499102a-3186-4d34-9a05-c09f68486311'),
 name:'Tide recorder float drive',parameters:[{name:'resolution',type:'u32',default:1024,minimum:512,maximum:2048}],
 build:ctx=>assetsJobSources(recorderJob,{key:'tide-recorder-drive',packageId:ctx.packageId,params:{resolution:ctx.values.resolution},outputs:recorderOutputs}),
});
