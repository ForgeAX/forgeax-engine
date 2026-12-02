import {sectionMesh} from './section-mesh.ts';
import {definePack,definePackageId} from '@forgeax/engine/pack/source';
import {ok} from '@forgeax/engine/types';
import {sharePackedVertices} from './compact-vertices.ts';
import {Kit} from './kit.ts';
import {terminal} from './zones.ts';

export default definePack({schemaVersion:'2.0.0',packageId:definePackageId('172fc4ef-70de-5313-945b-488f89e96d53'),build(){
 const kit=new Kit();terminal(kit);
 const mesh=sharePackedVertices(kit.finish()),painted=mesh.submeshes[0];
 if(mesh.materialSlots[painted.materialSlot].slotName!=='port-palette')throw new Error('Expected the terminal fittings first');
 return ok({'mesh/terminal':sectionMesh(mesh,1,mesh.submeshes.length,painted.vertexCount),'mesh/terminal-fittings':sectionMesh(mesh,0,1,0)});
}});
