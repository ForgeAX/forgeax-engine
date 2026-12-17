// Optional native output: compile the same authoring Pack through ForgeAX's production loader.
import {loadScriptablePack,inventoryScriptablePackSource} from '@forgeax/engine/pack/source-node';
import {buildScriptablePack,createStandardAssetOutputProducerRegistry} from '@forgeax/engine/import';
import {finalizePackageProduct} from '@forgeax/engine/pack/build';
import {dirname,resolve,sep} from 'node:path';
import {mkdirSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
const target=process.argv[2];if(!target)throw Error('Usage: node cook.mjs OUTPUT_DIRECTORY');
const dest=resolve(target),sourcePath=fileURLToPath(new URL('./ashen-hunter.pack.ts',import.meta.url));
const sourceClosure=await inventoryScriptablePackSource(sourcePath);
const definition=await loadScriptablePack(sourcePath,{timeoutMs:30000,buildTimeoutMs:60000});if(!definition.ok)throw definition.error;
const built=await buildScriptablePack({definition:definition.value,sourcePath,sourceClosure,outputs:createStandardAssetOutputProducerRegistry()});if(!built.ok)throw built.error;
const sink=(name,data)=>{const path=resolve(dest,name);if(!path.startsWith(dest+sep))throw Error('unexpected output path');mkdirSync(dirname(path),{recursive:true});writeFileSync(path,data)};
const native=await finalizePackageProduct(built.value.product,{base:'.',packagePath:'ashen-hunter.package.json',artifactPath:(guid,key)=>'artifacts/'+guid+'/'+key,sink});if(!native.ok)throw native.error;
sink('asset-index.json',JSON.stringify({digest:native.value.digest,package:'ashen-hunter.package.json',outputs:built.value.stagedOutputs.map(x=>({key:x.sourceKey,guid:x.guid,kind:x.asset.kind}))},null,2)+'\n');
console.log('Cooked',built.value.stagedOutputs.length,'ForgeAX outputs;',native.value.digest);
