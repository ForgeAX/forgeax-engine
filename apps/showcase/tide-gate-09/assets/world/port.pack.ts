import {carriageReadingLights} from '../harbor/lock-service-gallery.ts';
import {lookoutLamps,mooredPoint,mooredPose} from '../harbor/lookout-lighting.ts';
import {vesselBerths,vesselBase,waterfrontDistricts} from '../harbor/working-waterfront.ts';
import {liftSeat,liftSize} from '../harbor/lift-pump-skid.ts';
import {recoveryLights,recoverySite,recoveryWorld} from '../harbor/recovery-hall.ts';
import {condenserLamps,condenserWorld,fanPosition,fanYaw,fanScale,housingPose} from '../harbor/condenser-layout.ts';
import {recorderKeys,recorderAnchors} from '../harbor/recorder-motion.ts';
import {passageLights} from '../harbor/market-crossing.ts';
import {cargoBerth} from '../harbor/flight.ts';
import {chartLamp,chartTarget} from '../harbor/chart-house.ts';
import {chartWorld,headworksPoint,serviceLampAim,collectorRailLamp,lanternSites,marketWorld,streetPoint,pilotRoof,pilotAngle} from '../harbor/market-route.ts';
import {proofLights} from '../harbor/cable-proof-bay.ts';
import {surgeFloodlights} from '../harbor/surge-crown.ts';
import {baggageLane,baggagePosition,sorterOrigin} from '../harbor/baggage-lane.ts';
import {sheaveSeat} from '../harbor/rope-loft.ts';
import {filtrationSites} from '../harbor/discharge-layout.ts';
import {AssetGuid,definePack,definePackageId} from '@forgeax/engine/pack/source';
import {AmbientOcclusion,Camera,DirectionalLight,Fog,Lines,Points,MeshFilter,MeshRenderer,PlanarReflection,PointLight,SpotLight,Skylight,SkyboxBackground,perspective,TONEMAP_ACES_FILMIC,ANTIALIAS_FXAA} from '@forgeax/engine/render';
import {Name,Transform,Mobility,MobilityKindValue} from '@forgeax/engine/scene';
import {quat} from '@forgeax/engine/math';
import {ok} from '@forgeax/engine/types';
import {feederPiers,feederZ} from '../harbor/feeder-layout.ts';
import {staffLampLens,staffLampTarget} from '../harbor/gate-bearing-pier.ts';
import {openingView} from '../harbor/route.ts';
import {deckHeight,basketBase} from '../harbor/walkable.ts';
import {zoneIds} from '../harbor/zone-ids.ts';
const guid=(id:string,key:string)=>AssetGuid.format(AssetGuid.derive(definePackageId(id),key));
export default definePack({schemaVersion:'2.0.0',packageId:definePackageId('29c42f72-2f51-5ab2-b410-8219b615ec1f'),sceneComponents:[AmbientOcclusion,Mobility,Camera,DirectionalLight,Fog,Lines,Points,MeshFilter,MeshRenderer,Name,PlanarReflection,PointLight,SpotLight,Skylight,SkyboxBackground,Transform],build(){
 const entities:Record<string,any>={};
 const mesh=(key:string,zone:keyof typeof zoneIds,pos:readonly number[]=[0,0,0],angle=0,scale:number|readonly number[]=1,assetKey:string=zone)=>entities[key]={components:{Name:{value:key},Transform:{pos,quat:[0,Math.sin(angle*.5),0,Math.cos(angle*.5)],scale:Array.isArray(scale)?scale:[scale,scale,scale]},MeshFilter:{assetHandle:guid(zoneIds[zone],'mesh/'+assetKey)},MeshRenderer:{materials:[]},...(['shuttle','skimmer','baggage','basket'].includes(key)?{}:{Mobility:{kind:MobilityKindValue.static}})}};
 for(const zone of ['workshop','gate','conservatory','terminal','city','quays','basin','intake'] as const)mesh(zone,zone);
 for(const side of [-1,1])mesh('ring-bearing-'+(side>0?'east':'west'),'gate',[8+side*8.3,0,-15],side>0?0:Math.PI,1,'bearing-pier');
 mesh('terminal-fittings','terminal',[0,0,0],0,1,'terminal-fittings');
 for(const [i,[x,z,size]] of vesselBerths.entries())mesh('tide-vessel-'+i,'city',[x,vesselBase,z],0,size,'tide-vessel');
 for(const name of ['waterfront-surfaces',...Object.keys(waterfrontDistricts)])mesh(name,'city',[0,0,0],0,1,name);
 mesh('canal-quays','city',[0,0,0],0,1,'canal-quays');
 function placeDistrictsAndCrossings() {
  for(const [district,pos,angle,scale,style] of lanternSites)mesh(String(district),'city',pos,Number(angle),Number(scale),'lantern-quarter-'+style);
  const [garden,gardenPos,gardenAngle,gardenScale]=lanternSites[0]!;
  mesh(garden+'-fittings','city',gardenPos,Number(gardenAngle),Number(gardenScale),'lantern-quarter-0-fittings');
  const west=lanternSites[0],a=streetPoint(0,0,2),b=streetPoint(0,0,3);
  const counterCenter=marketWorld(a.map((v:number,i:number)=>(v+b[i])*.5));
  mesh('culture-rain-catcher','rain-catcher',counterCenter,Number(west[2])+Math.atan2(a[2]-b[2],b[0]-a[0]),Number(west[3]));
  for(const [i,key] of recorderKeys.entries()){
   const name='recorder-'+key;mesh(name,'city',recorderAnchors[i],Number(west[2]),Number(west[3]),name);
   delete entities[name].components.Mobility;
  }
  mesh('recorder-float-standard','recorder-drive',chartWorld([-1.46,1.12,.72]),Number(west[2]),Number(west[3]));
  mesh('garden-accumulator-bell','accumulator',headworksPoint(.35,2.83,-.55),Number(west[2]),Number(west[3]));
  mesh('pilot-weather-lookout','city',pilotRoof,Number(pilotAngle),1,'pilot-lookout');
  mesh('market-crossing','city',[0,0,0],0,1,'market-crossing');
  mesh('feeder-crossing','city',[0,0,0],0,1,'feeder-crossing');
  for(const [i,x] of feederPiers.entries())for(const side of [-1,1])
   mesh('feeder-bearing-'+i+'-'+side,'dock-castings',[x+side*.26,.10,feederZ+side*.45],side>0?0:Math.PI,[.46,1,1],'rocker-spring');
  mesh('cable-loft-sheave','rope-sheave',sheaveSeat,Math.PI/2,1,'sheave');
  mesh('filter-door-castings','pressure-valve',[0,0,0],0,1,'valve');
  mesh('cable-shop-portal-frames','dock-castings',[0,0,0],0,1,'dock-portals');
  // Separate placed meshes give the renderer independent frustum bounds and
  // share the same authored concourse or condenser geometry across the ridge.
  for(const [i,[x,y,z,angle,size]] of [[11,2,-75,.14,1.0],[39,4,-96,.26,1.17],[68,5,-82,-.54,.87],recoverySite,[-66,4,-51,.95,.89],[87,6,44,-1.38,1.05]].entries()){
   mesh('ridge-concourse-'+i,'city',[x,y,z],angle,size,i===3?'recovery-hall':'ridge-terrace');
   if(i===3)mesh('service-separator','city',[x,y,z],angle,size,'service-separator');
  }
  mesh('sorter-casing','sorter-skin',sorterOrigin,0,1,'sorter-skin');
  mesh('ridge-propagation-house','city',[11,2,-75],.14,1,'ridge-propagation');
  for(const [i,[x,y,z,angle,size]] of [[68,3,-104,-.26,1],housingPose,[28,6,-120,.20,.73],[83,4,63,-1.23,.78]].entries())
   mesh('ridge-condenser-'+i,'city',[x,y,z],angle,size,i===1?'quay-condenser':'ridge-intake');
 }
 placeDistrictsAndCrossings();
 function placeWorkingHarbor() {
  for(const [i,[x,z]] of filtrationSites.entries()){
   const bank=i===0?'western':'eastern';
   mesh(bank+'-terraces','city',[x,0,z],0,1,'terrace-shell');
   mesh(bank+'-filter-house','pumphouse',[x,0,z]);
  }
  mesh('recovery-lift-pump','lift-pump',recoveryWorld(liftSeat),recoverySite[3],liftSize*recoverySite[4]);
  mesh('quay-fan-jacket','fan-casting',fanPosition,fanYaw,fanScale,'fan-casting');
  mesh('quay-fan-rotor','city',fanPosition,fanYaw,fanScale,'quay-fan-rotor');
  delete entities['quay-fan-rotor'].components.Mobility;
  mesh('basket','intake',basketBase,0,1,'basket');
  mesh('baggage','baggage',baggagePosition(0),baggageLane.heading);mesh('technician','technician',[-10,0,18],2.45);mesh('skimmer','skimmer',[0,-.25,3]);
  for(const [entity,asset] of [['moored','ferry'],['moored-fittings','ferry-fittings']] as const){
   mesh(entity,'ferry',mooredPose.position,mooredPose.yaw,mooredPose.scale,asset);
  }
  mesh('shuttle','ferry',cargoBerth,-Math.PI/2,1.42,'freighter');
  entities.sampler={components:{Name:{value:'Sampling carousel'},Transform:{pos:[0,0,0]},MeshFilter:{assetHandle:guid(zoneIds.conservatory,'mesh/sampler')},MeshRenderer:{materials:[]}}};
 }
 placeWorkingHarbor();
 const weather='21a73516-c467-4399-a32c-753cffbb0393';
 for(const key of ['rain','dust'])entities[key]={components:{Transform:{pos:[0,0,0]},MeshFilter:{assetHandle:guid(weather,'mesh/'+key)},MeshRenderer:{materials:[guid(weather,'material/'+key)]},...(key==='dust'?{Points:{size:.019,minPixelSize:.55,sizeUnits:1,shape:2}}:{Lines:{width:.65,widthUnits:0}})}};
 const equirect=guid('113d30ea-615a-4733-bd23-a96d5caa7524','sky/blue-hour');
 const [startX,startZ,targetX,targetY,targetZ]=openingView;
 const eye=[startX,deckHeight(startX,startZ)+1.68,startZ] as const;
 entities.camera={components:{Transform:{pos:eye,quat:Array.from(quat.fromLookAt(quat.create(),eye,[targetX,targetY,targetZ],[0,1,0]))},Camera:{...perspective({fov:1.05,aspect:16/9,near:.08,far:350}),tonemap:TONEMAP_ACES_FILMIC,antialias:ANTIALIAS_FXAA,bloom:1,bloomIntensity:.12,bloomThreshold:1.4},AmbientOcclusion:{enabled:true,quality:50,radius:.56,intensity:1.16},PlanarReflection:{distance:0,captureExtraFovDegrees:8,resolutionScale:.45,updateIntervalFrames:2,distortion:2.9,generateMipmaps:true,distanceFadeStartM:.34,distanceFadeEndM:.84}}};
 entities.sun={components:{DirectionalLight:{direction:[.48,-.72,.50],color:[.64,.75,1],intensity:.86,castShadow:true,shadowDistance:42,contactShadowLength:.16}}};
 entities.sky={components:{SkyboxBackground:{equirect},Skylight:{equirect,intensity:.87,ambientIrradiance:[.082,.097,.13]}}};
 entities.haze={components:{Fog:{color:[.049,.071,.109],density:.013,heightFalloff:.035,maxOpacity:.8}}};
 const lights=[[-8.9,7.55,-54.2,[.46,.86,.84],87,14],[2.8,8.28,-54.0,[1,.62,.31],83,13],[-20.8,6.76,-36.98,[.72,1,.74],4.8,7],[-12.1,9.81,-36.0,[1,.72,.44],17,9],[-16.1,21.26,-40.65,[.46,.86,.75],63,14],[26.3,8.1,-31,[.55,.87,.86],295,27],[33,19.5,-32,[.86,.67,.45],340,26],[-11.9,3.5,-33.5,[.57,.87,.75],19,11],[-10.5,4.90,-30.9,[1,.67,.38],43,10],[-22.22,3.32,-32.42,[1,.64,.39],14.0,9],[-16.2,10.6,-35.3,[.53,.85,.71],165,20],[-11,3.6,19,[1,.54,.25],34,10],[-14.94,3.17,22.37,[1,.61,.34],39,8],[-14,2,-3,[.25,.82,.59],18,8],[-15,1.7,-8,[.48,.3,.88],16,7],[27,3,18,[1,.54,.27],54,12],[24,3,-8,[.51,.37,1],25,12],[6,3,-12,[1,.12,.075],98,18],[15,5,-15,[1,.16,.08],85,14],[-4.2,2.22,14.5,[1,.56,.22],16,6],[-4.2,2.22,-3.5,[1,.56,.22],16,6],[22.8,2.22,-17.5,[1,.56,.22],16,6],[15,2.22,27.4,[1,.56,.22],16,6],[18.0,4.36,8.1,[1,.76,.52],8.2,6],[-12.2,3.08,-2.6,[.39,.80,.92],7.5,6],[-17.35,4.36,-31.63,[.43,.78,.63],7.5,8]];
 // Shielded lamps above the working bays light their contents and the sides
 // of the arches. Only the districts immediately behind the quay need them.
 for(const [cx,cy,cz,angle,size] of [[11,2,-75,.14,1],[39,4,-96,.26,1.17],recoverySite]){
  for(const [bay,level] of [[3,0],[5,1],[6,2]]){
   const a=(-.28+(bay+.46)/10*1.49)*Math.PI;
   const x=-level*1.17+(19-level*2.15-.92)*Math.cos(a);
   const z=-level*1.63+(11-level*1.35-.92)*Math.sin(a);
   lights.push([cx+size*(x*Math.cos(angle)+z*Math.sin(angle)),cy+size*(2+level*5.05+3.41),cz+size*(z*Math.cos(angle)-x*Math.sin(angle)),bay===5?[.47,.78,.76]:[1,.71,.43],91*size*size,9*size]);
  }
 }
 for(const bay of [1,3]){
  const a=streetPoint(0,0,bay),b=streetPoint(0,0,bay+1),mid=a.map((v,i)=>(v+b[i])*.5);
  const rear=marketWorld([mid[0]+1.45,mid[1]+2.53,mid[2]-4.91]);
  lights.push([...rear,[.83,.83,.71],21,5.4]);
 }
 lights.forEach(([x,y,z,color,intensity,range],i)=>entities['lamp'+i]={components:{Transform:{pos:[x,y,z]},PointLight:{color,intensity,range}}});
 const workshopTaskLamp=[-10.25,5.05,17.25];
 const spots: (readonly [readonly number[], readonly number[], readonly number[], number, number, number, number])[] = [
  // Paired shielded lamps face the inclined register from the two glazed bays.
  [[10.83,7.55,-16.20],[.135,-.924,.358],[1,.88,.70],14,3.1,26,61],
  [[10.83,7.55,-13.80],[.135,-.924,-.358],[1,.79,.54],15,3.1,25,62],
  ...carriageReadingLights,...surgeFloodlights,...proofLights,...passageLights,
  [[18.76,2.93,37.43],[.18,-.60,.73],[1,.72,.48],126,11,27,56],
  [[30.79,2.33,10.38],[.05,-.86,.51],[.80,.94,1.0],28,4.8,22,53],
  [[28.54,4.10,12.16],[.62,-.58,-.52],[1.0,.78,.56],62,7.1,23,51],
  [[10.6,22.1,-67.2],[-.40,-.45,-.80],[.49,.88,.71],91,11,25,59],
  [[17.0,21.5,-69.3],[-.13,-.65,-.74],[.98,.67,.41],72,9,25,55],
  [[-3.32,3.69,30.82],[-.43,.60,.66],[1,.71,.38],105,8,22,53],
  [[-9.18,5.04,30.46],[-.63,-.21,.75],[.54,.78,.84],91,12,26,58],
  [[-9.24,5.98,25.42],[-.87,-.46,-.14],[.69,.88,.95],148,14,22,49],
  [[-14.72,5.70,20.82],[-.42,.57,.69],[1,.72,.46],123,12,18,47],
  [[26.9,6.3,9.6],[-.84,-.50,-.11],[.56,.78,1],290,21,21,42],
  [workshopTaskLamp,[.08,-.94,.29],[1,.8,.60],63,11,19,39],
  [[-15,7.82,-3.2],[.28,-.94,.08],[.63,.94,.83],76,12,16,42],
  [[7.48,2.33,-6.7],[.20,.71,-.68],[.94,.36,.21],620,28,20,47],
  [[9.55,1.39,-33.00],[.96,-.33,.18],[1,.76,.50],13,4.9,25,62],
  [[-17.1,6.60,-37.64],[-.22,-.67,.70],[1,.78,.51],21,7,18,44],
  [[-18.67,4.45,-33.68],[.34,-.88,.34],[1,.76,.51],14,7,16,33],
  [[-3.45,.42,26.12],[-.40,.84,-.35],[1,.68,.39],26,6.9,24,48],
  [[-3.45,.42,30.72],[-.40,.84,-.35],[.59,.83,.89],32,6.9,24,48],
  [[-12.6,3.17,22.37],[-.33,-.68,.65],[1,.76,.54],33,7.6,24,49]
 ];
 function aimArchitecturalSpotlights() {
  // A shielded reading light covers the outside staff on each battered pier.
  for(const side of [-1,1]){
   const at=([x,y,z]:number[])=>[8+side*(8.3+x),y,-15+side*z];
   const pos=at(staffLampLens),target=at(staffLampTarget);
   const delta=target.map((v,i)=>v-pos[i]),length=Math.hypot(...delta);
   spots.push([pos,delta.map(v=>v/length),[1,.82,.61],19,5.1,14,38]);
  }
  for(const bay of [1,2,3]){
   const a=streetPoint(0,0,bay),b=streetPoint(0,0,bay+1),center=a.map((x,i)=>(x+b[i])*.5);
   if(bay===2){
    const local=(u:number,h:number,d:number)=>marketWorld([a[0]+(b[0]-a[0])*u,a[1]+(b[1]-a[1])*u+h,a[2]+(b[2]-a[2])*u+d]);
    const pivot=local(.78,2.43,-5.26),lens=local(.734,2.55,-4.95);
    const direction=lens.map((v:number,i:number)=>v-pivot[i]),length=Math.hypot(...direction);
    spots.push([lens,direction.map((v:number)=>v/length),[1,.72,.47],80,9.5,23,54]);
    const {face,target}=serviceLampAim(local),delta=target.map((v:number,i:number)=>v-face[i]);
    const frontLength=Math.hypot(...delta);
    spots.push([face,delta.map((v:number)=>v/frontLength),[.89,.86,.76],12,9.4,34,67]);
   }else if(bay===1){
    const lamp=collectorRailLamp(),lens=marketWorld(lamp.lens),target=marketWorld(lamp.target);
    const direction=target.map((v:number,i:number)=>v-lens[i]),length=Math.hypot(...direction);
    spots.push([lens,direction.map((v:number)=>v/length),[.65,.85,1],132,13,20,46]);
   }else{
    const pos=marketWorld([center[0],center[1]+2.97,center[2]-2.6]);
    spots.push([pos,[-.13,-.89,-.39],[1,.77,.54],32,8.5,25,56]);
   }
  }
  // Two shielded sections of the propagation strip illuminate the growing
  // beds from above. Their beams follow the cabinet instead of the back wall.
  {
   const a=streetPoint(0,0,2),b=streetPoint(0,0,3);
   const dx=b[0]-a[0],dz=b[2]-a[2],span=Math.hypot(dx,dz);
   const origin=[a[0]+.265*dx,a[1]+.265*(b[1]-a[1])+1.04,a[2]+.265*dz-5.92];
   const at=(x:number,y:number,z:number)=>marketWorld([origin[0]+(dx*x-dz*z)/span,origin[1]+y,origin[2]+(dz*x+dx*z)/span]);
   for(const x of [-.79,.75]){
    const lamp=at(x,1.415,.158),target=at(x,.39,.19);
    spots.push([lamp,target.map((v:number,i:number)=>v-lamp[i]),[.90,1,.81],3.8,1.80,28,60]);
   }
  }
  {
   const lamp=headworksPoint(-2.85,10.80,2.16),aim=headworksPoint(.35,9.91,-.55);
   const delta=aim.map((v:number,i:number)=>v-lamp[i]),length=Math.hypot(...delta);
   spots.push([lamp,delta.map((v:number)=>v/length),[.78,.89,1],112,12,26,62]);
   const uplight=headworksPoint(-2.01,2.35,-2.43),neck=headworksPoint(-1.58,8.23,-1.3),lift=neck.map((v:number,i:number)=>v-uplight[i]),len=Math.hypot(...lift);
   spots.push([uplight,lift.map((v:number)=>v/len),[1,.78,.55],88,12.5,27,62]);
  }
  {
   const lamp=chartWorld(chartLamp),target=chartWorld(chartTarget),d=target.map((v:number,i:number)=>v-lamp[i]),l=Math.hypot(...d);
   spots.push([lamp,d.map((v:number)=>v/l),[1,.84,.64],34,6.1,24,62]);
   const face=chartWorld([-2.32,4.06,1.95]),drive=chartWorld([-1.44,2.55,1.03]);
   const v=drive.map((k:number,i:number)=>k-face[i]),len=Math.hypot(...v);
   spots.push([face,v.map((k:number)=>k/len),[.65,.85,.98],23,4.75,29,62]);
  }
  for(const light of recoveryLights){
   const lamp=recoveryWorld(light.at),target=recoveryWorld(light.aim);
   const delta=target.map((v:number,j:number)=>v-lamp[j]),length=Math.hypot(...delta);
   spots.push([lamp,delta.map((v:number)=>v/length),light.rgb,light.power,light.range??12,26,58]);
  }
  for(const light of condenserLamps){
   const lamp=condenserWorld(light.seat),target=condenserWorld(light.aim);
   const delta=target.map((v:number,j:number)=>v-lamp[j]),length=Math.hypot(...delta);
   spots.push([lamp,delta.map((v:number)=>v/length),light.color,light.power,11,27,58]);
  }
  for(const {lens,aim,color,power} of lookoutLamps){
   const source=mooredPoint(lens),target=mooredPoint(aim);
   const delta=target.map((v:number,i:number)=>v-source[i]),length=Math.hypot(...delta);
   spots.push([source,delta.map((v:number)=>v/length),color,power,2.65,22,43]);
  }
 }
 aimArchitecturalSpotlights();
 spots.forEach(([pos,direction,color,intensity,range,innerConeDeg,outerConeDeg],i)=>entities['floodlight'+i]={components:{Transform:{pos},SpotLight:{direction,color,intensity,range,innerConeDeg,outerConeDeg,...(pos===workshopTaskLamp?{castShadow:true,staticShadowCache:true,mapSize:512,normalBias:.018}: {})}}});
 return ok({'world/empty':{kind:'scene',entities}});
}});
