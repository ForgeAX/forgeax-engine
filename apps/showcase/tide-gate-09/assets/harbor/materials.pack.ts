import {nibWorldTangent} from './recorder-motion.ts';
import {dischargeFootprints} from './discharge-layout.ts';
import {AssetGuid,definePack,gpuTextureOutputs} from '@forgeax/engine/pack/source';
import {Materials} from '@forgeax/engine/render';
import {SPRITE_PREMULTIPLIED_ALPHA_BLEND} from '@forgeax/engine/render/authoring';
import {ok} from '@forgeax/engine/types';
import {paletteTextures} from './surface-palette.ts';
import {materialId} from './material-ids.ts';
export default definePack({schemaVersion:'2.0.0',packageId:materialId,name:'Port surface recipes',build({packageId}){
 const outputs:Record<string,any>={};const ref=(key:string)=>AssetGuid.derive(packageId,key);
 outputs['sampler/repeat']={kind:'sampler',addressModeU:'repeat',addressModeV:'repeat',magFilter:'linear',minFilter:'linear',mipmapFilter:'linear',maxAnisotropy:8};
 Object.assign(outputs,paletteTextures());
 outputs['sampler/swatch']={kind:'sampler',addressModeU:'clamp-to-edge',addressModeV:'clamp-to-edge',magFilter:'nearest',minFilter:'nearest',mipmapFilter:'nearest'};
 const swatch=(channel:string)=>({texture:ref('palette/'+channel),sampler:ref('sampler/swatch')});
 outputs['material/port-palette']=Materials.standard({baseColor:'#ffffff',baseColorTexture:swatch('base'),roughness:1,metallic:1,metallicRoughnessTexture:swatch('response'),emissive:[1,1,1],emissiveIntensity:1.9,emissiveTexture:swatch('emission')});
 const names=['paving','steel','shell','deck'];
 function texture(name:string){return {texture:ref('gpu-texture/'+name+'/albedo'),sampler:ref('sampler/repeat')};}
 function buildPavingAndConcrete() {
  for(const [kind,name] of names.entries()){
   Object.assign(outputs,gpuTextureOutputs(packageId,name,{values:{kind},inputs:{},transient:{},outputs:{albedo:{shape:{viewDimension:'2d',extent:{width:512,height:512}},format:'rgba8unorm-srgb',colorSpace:'srgb',mips:{kind:'generate'}}},passes:[{kind:'raster',program:{module:'tide_gate::port_surfaces',fragmentEntry:'swatch'},reads:{},writes:['albedo']}]}));
   if(kind<4){
    Object.assign(outputs,gpuTextureOutputs(packageId,name+'-response',{values:{kind},inputs:{},transient:{},outputs:{albedo:{shape:{viewDimension:'2d',extent:{width:512,height:512}},format:'rgba8unorm',colorSpace:'linear',mips:{kind:'generate'}}},passes:[{kind:'raster',program:{module:'tide_gate::port_surfaces',fragmentEntry:'wetMetal'},reads:{},writes:['albedo']}]}));
   }
   if(kind<4){
    Object.assign(outputs,gpuTextureOutputs(packageId,name+'-normal',{values:{kind},inputs:{},transient:{},outputs:{albedo:{shape:{viewDimension:'2d',extent:{width:512,height:512}},format:'rgba8unorm',colorSpace:'linear',mips:{kind:'generate'}}},passes:[{kind:'raster',program:{module:'tide_gate::port_surfaces',fragmentEntry:'normalDetail'},reads:{},writes:['albedo']}]}));
   }
   outputs['material/'+name]=Materials.standard({baseColor:'#fafafa',baseColorTexture:texture(name),roughness:kind<4?1:.55,metallic:kind<4?1:.18,...(kind<4?{metallicRoughnessTexture:texture(name+'-response'),normalTexture:texture(name+'-normal'),normalScale:[.66,.66]}:{}),...(kind===0?{planarReflection:true}:{})});
  }
  for(const [name,entry,width,height,srgb] of [
   ['cutwater-color','concreteColor',768,768,true],
   ['cutwater-response','concreteResponse',256,384,false],
   ['cutwater-normal','concreteNormal',768,768,false],
  ] as const){
   Object.assign(outputs,gpuTextureOutputs(packageId,name,{values:{},inputs:{},transient:{},
    outputs:{albedo:{shape:{viewDimension:'2d',extent:{width,height}},format:srgb?'rgba8unorm-srgb':'rgba8unorm',colorSpace:srgb?'srgb':'linear',mips:{kind:'generate'}}},
    passes:[{kind:'raster',program:{module:'tide_gate::cutwater_finish',fragmentEntry:entry},reads:{},writes:['albedo']}]}));
  }
  outputs['material/tidal-concrete']=Materials.standard({baseColor:'#ffffff',baseColorTexture:texture('cutwater-color'),
   metallicRoughnessTexture:texture('cutwater-response'),roughness:1,metallic:0,normalTexture:texture('cutwater-normal'),normalScale:[.70,.70]});
 }
 buildPavingAndConcrete();
 outputs['material/landing-caisson']=Materials.standard({surfaceModule:'tide_gate::landing_caisson',parameters:[],values:{}});
 outputs['material/scroll-enamel']=Materials.standard({surfaceModule:'tide_gate::scroll_enamel',parameters:[],values:{}});
 outputs['material/valve-grip']=Materials.standard({surfaceModule:'tide_gate::valve_grip',parameters:[],values:{}});
 outputs['material/recorder-ink']=Materials.standard({surfaceModule:'tide_gate::recorder_ink',parameters:[{name:'nibTangent',type:'vec4'}],values:{nibTangent:nibWorldTangent}});
 outputs['material/gauge-fluid']=Materials.standard({baseColor:[.025,.30,.30,.70],metallic:.13,roughness:.13,alphaMode:'premultiplied',queue:2998,renderState:{blend:SPRITE_PREMULTIPLIED_ALPHA_BLEND,depthWriteEnabled:false,cullMode:'back'}});
 outputs['material/laminated-glass']=Materials.standard({surfaceModule:'tide_gate::laminated_glass',parameters:[{name:'alphaMode',type:'f32',default:2}],values:{alphaMode:2},
  queue:3000,renderState:{blend:SPRITE_PREMULTIPLIED_ALPHA_BLEND,depthWriteEnabled:false,cullMode:'none'}});
 function buildColoredSurfacesAndPlants() {
  const colors={red:'#a82f28',ochre:'#db982c',navy:'#274356',water:'#214653',glass:'#abcdef'};
  for(const [name,baseColor] of Object.entries(colors)){
   outputs['material/'+name]=Materials.standard({baseColor:name==='glass'?[.23,.51,.62,.16]:baseColor,roughness:name==='water'?.16:name==='metal'?.28:.48,metallic:name==='metal'?.74:name==='water'?.46:.21,...(['red','ochre','navy'].includes(name)?{baseColorTexture:texture('shell'),normalTexture:texture('shell-normal'),normalScale:[.44,.44]}:{}) ,...(name==='water'?{planarReflection:true}:{}),...(name==='glass'?{alphaMode:'premultiplied',queue:3000,renderState:{blend:SPRITE_PREMULTIPLIED_ALPHA_BLEND,depthWriteEnabled:false,cullMode:'none'}}:{})});
  }
  for(const [name,entry] of [['limestone','mineral'],['seam-metal','seamMetal'],['upholstery','upholstery'],['schedule','information'],['tidal-chart','tidalChart'],['liner','liner'],['cabin-floor','cabFloor']]){
    Object.assign(outputs,gpuTextureOutputs(packageId,name,{values:{kind:9},inputs:{},transient:{},outputs:{albedo:{shape:{viewDimension:'2d',extent:{width:512,height:512}},format:'rgba8unorm-srgb',colorSpace:'srgb',mips:{kind:'generate'}}},passes:[{kind:'raster',program:{module:'tide_gate::port_surfaces',fragmentEntry:entry},reads:{},writes:['albedo']}]}));
    outputs['material/'+name]=Materials.standard({baseColor:'#ffffff',baseColorTexture:texture(name),roughness:name==='schedule'?.32:name==='liner'?.42:name==='seam-metal'?.41:.8,metallic:name==='seam-metal'?.61:.06,...(name==='upholstery'?{roughness:1,metallic:1,metallicRoughnessTexture:texture('seat-response'),normalTexture:texture('seat-normal'),normalScale:[.64,.64]}:{}),...(name==='schedule'?{emissive:[.8,.95,1],emissiveTexture:texture(name),emissiveIntensity:1.05}:{})});
  }
  for(const [key,fragment,linear] of [['botany','botanical',false],['botany-normal','botanicalNormal',true],['nursery-color','nurseryColor',false],['nursery-normal','nurseryNormal',true],['nursery-response','nurseryResponse',true]] as const){
   Object.assign(outputs,gpuTextureOutputs(packageId,key,{values:{kind:10},inputs:{},transient:{},outputs:{albedo:{shape:{viewDimension:'2d',extent:{width:512,height:512}},format:linear?'rgba8unorm':'rgba8unorm-srgb',colorSpace:linear?'linear':'srgb',mips:{kind:'generate'}}},passes:[{kind:'raster',program:{module:'tide_gate::port_surfaces',fragmentEntry:fragment},reads:{},writes:['albedo']}]}));
  }
  outputs['material/filter-botany']=Materials.standard({baseColor:'#ffffff',baseColorTexture:texture('botany'),normalTexture:texture('botany-normal'),normalScale:[.45,.45],roughness:.54,metallic:0,renderState:{cullMode:'none'}});
  outputs['material/nursery-leaf']=Materials.standard({baseColor:'#ffffff',baseColorTexture:texture('nursery-color'),normalTexture:texture('nursery-normal'),normalScale:[.68,.68],roughness:1,metallic:1,metallicRoughnessTexture:texture('nursery-response'),renderState:{cullMode:'none'}});
 }
 buildColoredSurfacesAndPlants();
 function buildFerryAndInstrumentSurfaces() {
  for(const [key,entry,linear] of [['hawser','hawserColor',false],['hawser-normal','hawserNormal',true],['marine-enamel','marineColor',false],['marine-response','marineResponse',true],
   ['pressure-enamel','pressureColor',false],['pressure-response','pressureResponse',true],
   ['cabin-coating','cabinCoating',false],['cabin-coat-response','cabinCoatResponse',true],['ceiling-felt','ceilingFelt',false],['cabin-alloy','cabinAlloy',false],['cabin-alloy-response','cabinAlloyResponse',true],['grip-rubber','gripRubber',false],['grip-response','gripResponse',true],
   ['rail-brass','railColor',false],['rail-response','railResponse',true],['seat-normal','seatNormal',true],['seat-response','seatResponse',true]] as const){
   Object.assign(outputs,gpuTextureOutputs(packageId,key,{values:{kind:11},inputs:{},transient:{},outputs:{albedo:{shape:{viewDimension:'2d',extent:{width:512,height:512}},format:linear?'rgba8unorm':'rgba8unorm-srgb',colorSpace:linear?'linear':'srgb',mips:{kind:'generate'}}},passes:[{kind:'raster',program:{module:'tide_gate::port_surfaces',fragmentEntry:entry},reads:{},writes:['albedo']}]}));
  }
  outputs['material/pressure-enamel']=Materials.standard({baseColor:'#ffffff',baseColorTexture:texture('pressure-enamel'),metallicRoughnessTexture:texture('pressure-response'),roughness:1,metallic:1});
  for(const [name,response] of [['cabin-coating','cabin-coat-response'],['cabin-alloy','cabin-alloy-response'],['grip-rubber','grip-response']] as const){
   outputs['material/'+name]=Materials.standard({baseColor:'#ffffff',baseColorTexture:texture(name),metallicRoughnessTexture:texture(response),roughness:1,metallic:1});
  }
  outputs['material/ceiling-felt']=Materials.standard({baseColor:'#ffffff',baseColorTexture:texture('ceiling-felt'),roughness:.92,metallic:.02});
  outputs['material/rail-brass']=Materials.standard({baseColor:'#ffffff',baseColorTexture:texture('rail-brass'),metallicRoughnessTexture:texture('rail-response'),roughness:1,metallic:1});
  outputs['material/hawser']=Materials.standard({baseColor:'#ffffff',baseColorTexture:texture('hawser'),normalTexture:texture('hawser-normal'),normalScale:[.62,.62],roughness:.88,metallic:0});
  outputs['material/marine-enamel']=Materials.standard({baseColor:'#ffffff',baseColorTexture:texture('marine-enamel'),metallicRoughnessTexture:texture('marine-response'),roughness:1,metallic:1});
  outputs['material/satin-lens']=Materials.standard({baseColor:'#bdcdcf',emissive:'#c9dfe4',emissiveIntensity:.62,roughness:.46,metallic:.07});
  outputs['material/warm-lens']=Materials.standard({baseColor:'#d0b59a',emissive:'#ffdfa3',emissiveIntensity:.48,roughness:.41});
  for(const [name,entry,linear] of [['separator-glaze','separatorGlaze',false],['separator-response','separatorResponse',true],['separator-normal','separatorNormal',true]] as const){
   Object.assign(outputs,gpuTextureOutputs(packageId,name,{values:{},inputs:{},transient:{},outputs:{albedo:{shape:{viewDimension:'2d',extent:{width:128,height:128}},format:linear?'rgba8unorm':'rgba8unorm-srgb',colorSpace:linear?'linear':'srgb',mips:{kind:'generate'}}},passes:[{kind:'raster',program:{module:'tide_gate::port_surfaces',fragmentEntry:entry},reads:{},writes:['albedo']}]}));
  }
  outputs['material/separator-ceramic']=Materials.standard({baseColor:'#ffffff',baseColorTexture:texture('separator-glaze'),metallicRoughnessTexture:texture('separator-response'),roughness:1,metallic:1,normalTexture:texture('separator-normal'),normalScale:[.74,.74]});
 }
 buildFerryAndInstrumentSurfaces();
 outputs['material/filter-water']=Materials.standard({surfaceModule:'tide_gate::filter_water',parameters:[{name:'bedTint',type:'color'}],values:{bedTint:[.025,.166,.138,1]}});
 outputs['material/spillway']=Materials.standard({surfaceModule:'tide_gate::spillway',parameters:[{name:'flowColor',type:'color'}],values:{flowColor:[.060,.18,.185,1]}});
 outputs['material/return-flow']=Materials.standard({surfaceModule:'tide_gate::return_flow',parameters:[{name:'alphaMode',type:'f32',default:2}],values:{alphaMode:2},
  queue:3000,renderState:{blend:SPRITE_PREMULTIPLIED_ALPHA_BLEND,depthWriteEnabled:false,cullMode:'back'}});
 outputs['material/falling-stream']=Materials.standard({surfaceModule:'tide_gate::falling_stream',parameters:[{name:'flowColor',type:'color'},{name:'alphaMode',type:'f32',default:2}],values:{flowColor:[.094,.20,.21,1],alphaMode:2},
  queue:3000,renderState:{blend:SPRITE_PREMULTIPLIED_ALPHA_BLEND,depthWriteEnabled:false,cullMode:'none'}});
 outputs['material/sample-inlet']=Materials.standard({surfaceModule:'tide_gate::sample_inlet',parameters:[{name:'waterTint',type:'color'},{name:'alphaMode',type:'f32',default:2}],values:{waterTint:[.094,.17,.18,1],alphaMode:2},
  queue:3000,renderState:{blend:SPRITE_PREMULTIPLIED_ALPHA_BLEND,depthWriteEnabled:false,cullMode:'none'}});
 const impact=dischargeFootprints() as Array<[number,number,number,number]>;
 const fields=impact.map((_,i)=>({name:'outlet'+i,type:'vec4' as const}));
 outputs['material/channel']=Materials.standard({surfaceModule:'tide_gate::channel_water',parameters:[{name:'channelTint',type:'color'},...fields],values:{channelTint:[.025,.069,.078,1],...Object.fromEntries(impact.map((v,i)=>['outlet'+i,v]))},planarReflection:true});
 return ok(outputs);
}});
