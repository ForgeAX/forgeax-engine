import {sectionMesh} from './section-mesh.ts';
import {recoveryHall,recoverySeparator} from './recovery-hall.ts';
import {sharePackedVertices,omitCollapsedTriangles} from './compact-vertices.ts';
import {condensingHouse,condenserRotor} from './condensing-house.ts';
import {recorderMovingModels} from './recorder-moving-models.ts';
import {ridgeCore} from './ridge-core.ts';
import {weatherLookout} from './weather-lookout.ts';
import {marketCrossing} from './market-crossing.ts';
import {lanternQuarter} from './lantern-quarter.ts';
import {propagationGallery} from './propagation-gallery.ts';
import {AssetGuid,definePack,definePackageId} from '@forgeax/engine/pack/source';
import {ok} from '@forgeax/engine/types';
import {filtrationSites} from './discharge-layout.ts';
import {feederCrossing} from './feeder-crossing.ts';
import {Kit} from './kit.ts';
import {terracedConcourse,windIntake} from './ridge-port.ts';
import {hydroTerrace} from './estuary.ts';
import {tideVessel} from './working-waterfront.ts';
import {portArchitecture} from './canal-architecture.ts';
import {waterfrontMeshes} from './waterfront-meshes.ts';
export default definePack({schemaVersion:'2.0.0',packageId:definePackageId('4c3d4bd6-d51d-5b14-afcf-cc10353b0a85'),build:({packageId})=>{
 const terrace=new Kit(),intake=new Kit();
 terracedConcourse(terrace);ridgeCore(terrace);windIntake(intake);
 const condenser=new Kit();condensingHouse(condenser);
 const vessel=new Kit();tideVessel(vessel);
 const quayWorks=new Kit();portArchitecture(quayWorks);
 const hall=new Kit({pipeSides:8});recoveryHall(hall);
 const separator=new Kit({pipeSides:8});recoverySeparator(separator);
 const rotor=new Kit();condenserRotor(rotor);
 const ridgeFarKit=new Kit({pipeSides:6});terracedConcourse(ridgeFarKit,true);ridgeCore(ridgeFarKit,true);
 const ridgeNear=terrace.finish(),ridgeFar=ridgeFarKit.finish();
 const terraceMesh=(far:boolean)=>{
  const model=new Kit();
  // Keep the quay-facing tower's tiled UV origin while publishing local bounds.
  const [x,z]=filtrationSites[0];hydroTerrace(model,x,z,far);
  for(const section of model.sections.values())for(let v=0;v<section.p.length;v+=3){section.p[v]-=x;section.p[v+2]-=z;}
  return omitCollapsedTriangles(model.finish());
 };
 const crossing=(far:boolean)=>{const mesh=new Kit();feederCrossing(mesh,far);return mesh.finish();};
 const propagation=(far:boolean)=>{const mesh=new Kit();propagationGallery(mesh,far);return mesh.finish();};
 const propagationNear=propagation(false),propagationFar=propagation(true);
 const crossingNear=crossing(false),crossingFar=crossing(true);
 const detailed=terraceMesh(false),distant=terraceMesh(true);
 const indices=detailed.indices instanceof Uint32Array&&distant.indices instanceof Uint16Array?new Uint32Array(distant.indices):distant.indices;
 const footbridge=new Kit();marketCrossing(footbridge);
 const lookout=new Kit();weatherLookout(lookout);
 const districts:Record<string,ReturnType<typeof terrace.finish>>={};
 for(const style of [0,1,2]){
  const quarter=new Kit();lanternQuarter(quarter,style);
  const full=quarter.finish();
  if(style===0){
   const garden=sharePackedVertices(full),painted=garden.submeshes[0];
   if(garden.materialSlots[painted.materialSlot].slotName!=='port-palette')throw new Error('Expected the garden fittings first');
   districts['mesh/lantern-quarter-0']=sectionMesh(garden,1,garden.submeshes.length,painted.vertexCount);
   districts['mesh/lantern-quarter-0-fittings']=sectionMesh(garden,0,1,0);
  }else districts['mesh/lantern-quarter-'+style]=full;
 }
 const models={'mesh/recovery-hall':hall.finish(),'mesh/service-separator':separator.finish(),'mesh/quay-condenser':condenser.finish(),'mesh/quay-fan-rotor':rotor.finish(),...recorderMovingModels(),...districts,'mesh/pilot-lookout':lookout.finish(),'mesh/market-crossing':footbridge.finish(),'mesh/ridge-propagation':{...propagationNear,lods:[{mesh:AssetGuid.derive(packageId,'mesh/ridge-propagation-far'),screenSize:.13}],lodHysteresis:.05},
  'mesh/ridge-propagation-far':{...propagationFar,indices:new Uint32Array(propagationFar.indices!)},'mesh/feeder-crossing':{...crossingNear,lods:[{mesh:AssetGuid.derive(packageId,'mesh/feeder-crossing-far'),screenSize:.23}],lodHysteresis:.06},
  'mesh/feeder-crossing-far':crossingFar,'mesh/terrace-shell':{...detailed,lods:[{mesh:AssetGuid.derive(packageId,'mesh/terrace-shell-distant'),screenSize:.205}],lodHysteresis:.06},
  'mesh/terrace-shell-distant':{...distant,indices},'mesh/tide-vessel':omitCollapsedTriangles(vessel.finish()),'mesh/canal-quays':omitCollapsedTriangles(quayWorks.finish()),...waterfrontMeshes(),'mesh/ridge-terrace':{...ridgeNear,lods:[{mesh:AssetGuid.derive(packageId,'mesh/ridge-terrace-far'),screenSize:.19}],lodHysteresis:.045},
  'mesh/ridge-terrace-far':{...ridgeFar,indices:ridgeNear.indices instanceof Uint32Array?new Uint32Array(ridgeFar.indices!):ridgeFar.indices},'mesh/ridge-intake':intake.finish()};
 return ok(Object.fromEntries(Object.entries(models).map(([key,mesh])=>[key,sharePackedVertices(mesh)])));
}});
