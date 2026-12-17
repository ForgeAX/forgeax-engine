import {Kit} from './kit.ts';
import {omitCollapsedTriangles} from './compact-vertices.ts';
import type {IndexedMeshAsset} from './compact-vertices.ts';
import {city} from './zones.ts';
import {waterfrontDistricts} from './working-waterfront.ts';

// Keep each district's large palette section within a 16-bit index range.
// The smaller textured sections can share draws across the waterfront.
export function waterfrontMeshes():Record<string,IndexedMeshAsset>{
 const surfaces=new Kit(),outputs:Record<string,IndexedMeshAsset>={};
 for(const [name,build] of Object.entries({city,...waterfrontDistricts})){
  build(surfaces);
  const shell=new Kit(),palette=surfaces.sections.get('port-palette');
  shell.sections.set('port-palette',palette!);
  surfaces.sections.delete('port-palette');
  outputs['mesh/'+name]=omitCollapsedTriangles(shell.finish());
 }
 outputs['mesh/waterfront-surfaces']=omitCollapsedTriangles(surfaces.finish());
 return outputs;
}
