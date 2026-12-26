import { crewMaterials } from '../geometry/crew-tailoring.ts';
import type { SceneEntity } from '@forgeax/engine/types';
import { assetGuid, guidText } from '../shared/asset-refs.ts';
import { PACKAGE_IDS } from '../shared/package-ids.ts';
import { HarborReference as cfg } from '../shared/game-config.ts';
import { tackleDoorSpec, tackleDoorEntityKey, tackleDoorMeshKey, TACKLE_DOOR_LEAF_MATERIALS } from '../shared/tackle-door.ts';

export const harborMaterialKeys=['ground','fbb_dock','fbb_dark_timber','fbb_steel','fbb_galv','fbb_dark_iron','fbb_ice','fbb_silver_fish','fbb_blue_crate','fbb_white_cooler','fbb_white','fbb_unload_label','fbb_chalkboard','fbb_rubber','fbb_hose','fbb_rope','fbb_lamp_glow','fbb_sign_bulb','fbb_main_sign','fbb_siding','fbb_tin','fbb_int_wall','fbb_ac_body','fbb_lpg1','fbb_lpg2','fbb_log','fbb_glass','fbb_scale_face','fbb_ledger','quay_stone','quay_cap','bc_deck','bc_dark','bc_iron','island_bulb','island_white','bc_cooler','bc_red','shop_teal','island_red','bark','island_pine_branch','island_grass','island_fern','island_rock','stone','bc_cedar','bc_int_wall','bc_light','bc_glow','white','bc_galv','bc_glass','bc_sign_side','coral','bc_rod_green','bc_brass','bc_tin','bc_sign_main','bc_fish_green','leaf_dark','bc_sign_af','bc_rod_dark','bc_sign_bait','bc_rope','bc_sign_cooler','bc_bulb','bc_pegboard','bc_sign_chalk','shop_ochre','bc_water','fish_silver'] as const;
export const humanMaterialKeys = crewMaterials('guide');
export function referenceMeshEntity(key:string,mesh:string,material:string,parent?:string):SceneEntity {
  return {components:{
    Name:{value:key},Transform:{pos:[0,0,0],quat:[0,0,0,1],scale:[1,1,1]},
    ...(parent?{ChildOf:{parent}}:{}),
    MeshFilter:{assetHandle:guidText(assetGuid(PACKAGE_IDS.geometry,mesh))},
    MeshRenderer:{materials:[guidText(assetGuid(PACKAGE_IDS.materials,`material/reference/${material}`))]},
  }};
}
export function buildReferenceHarbor():Record<string,SceneEntity> {
  const entities=Object.fromEntries(harborMaterialKeys.map(k=>[`reference_${k}`,referenceMeshEntity(`reference_${k}`,`mesh/reference/${k}`,k)]));
  const frontCap = referenceMeshEntity('reference_quay_front_cap', 'mesh/reference/quay_front_cap', 'quay_cap');
  entities.reference_quay_front_cap = {
    components: {
      ...frontCap.components,
      ShadowParticipation: { cast: cfg.lighting.frontCapCastShadow, receive: true },
    },
  };

  for(const building of cfg.buildings){
    entities[`interior_light_${building.id}`]={components:{
      Name:{value:`InteriorLight_${building.id}`},
      Transform:{pos:[building.center[0]!,cfg.plaza.height_m+cfg.lighting.interior_height_m,building.center[1]!],quat:[0,0,0,1],scale:[1,1,1]},
      PointLight:{color:cfg.lighting.interior_color,intensity:cfg.lighting.interior_intensity,range:cfg.lighting.interior_range_m},
    }};
    // 建筑专属附加点光源（如鲜鱼回收店门廊/后侧/招牌灯）：局部坐标以 DOCK_Y 为地面基准
    const extraLights=(building as typeof building & {dock_height_m?:number;lights?:readonly {name?:string;pos_local:readonly [number,number,number];color:readonly [number,number,number];intensity:number;range_m:number}[]}).lights;
    if(Array.isArray(extraLights)){
      const dockY=(building as typeof building & {dock_height_m?:number}).dock_height_m??0;
      extraLights.forEach((l,i)=>{
        const key=`extra_light_${building.id}_${l.name??i}`;
        entities[key]={components:{
          Name:{value:`ExtraLight_${building.id}_${l.name??i}`},
          Transform:{pos:[building.center[0]!-l.pos_local[0],cfg.plaza.height_m+(l.pos_local[1]-dockY),building.center[1]!-l.pos_local[2]],quat:[0,0,0,1],scale:[1,1,1]},
          PointLight:{color:[l.color[0],l.color[1],l.color[2]],intensity:l.intensity,range:l.range_m},
        }};
      });
    }
  }
  // 渔具店可开合双开门：每扇门的各材质拆分为独立实体，运行时绕铰链旋转。
  const door=tackleDoorSpec();
  for(const leaf of ['a','b'] as const){
    const hinge=leaf==='a'?door.hingeA:door.hingeB;
    for(const material of TACKLE_DOOR_LEAF_MATERIALS[leaf]){
      const key=tackleDoorEntityKey(leaf,material);
      entities[key]={components:{
        Name:{value:key},
        Transform:{pos:[hinge[0],hinge[1],hinge[2]],quat:[0,0,0,1],scale:[1,1,1]},
        MeshFilter:{assetHandle:guidText(assetGuid(PACKAGE_IDS.geometry,tackleDoorMeshKey(leaf,material)))},
        MeshRenderer:{materials:[guidText(assetGuid(PACKAGE_IDS.materials,`material/reference/${material}`))]},
      }};
    }
  }
  return entities;
}
