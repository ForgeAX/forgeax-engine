import { describe,it,expect } from 'vitest';
import { buildReferenceHarborMeshes } from '../geometry/reference-harbor.ts';
import { buildReferenceHumanMeshes } from '../geometry/reference-human.ts';
import { buildReferenceHarbor, harborMaterialKeys,humanMaterialKeys } from '../world/reference-harbor.ts';
import { groundHeight,walkable,moveOnHarbor,dryLand,standBaseY } from '../shared/harbor-navigation.ts';
import { GameConfig, HarborReference as cfg } from '../shared/game-config.ts';
import { MeshBatch } from '../geometry/reference-mesh.ts';
import { islandVegetationPlan } from '../shared/island-layout.ts';
import { inRect } from '../shared/harbor-navigation.ts';
import { buildSeabedEcologyMeshes, seabedMeshHeight, seabedPlan, seabedRegions } from '../geometry/seabed-ecology.ts';
import { bakeReefPatrols, reefFishAt, reefFishHorizontalAt, reefFishPlan } from '../shared/reef-fish.ts';

describe('reference harbor reconstruction',()=>{
 it('scatters deterministic rock and mixed coral habitats below the water and around the pier',()=>{
  const plan=seabedPlan();
  expect(plan).toEqual(seabedPlan());
  const nearPier=(item: {x:number;z:number})=>item.x>=-12&&item.x<=16&&item.z>=-42&&item.z<=-23;
  expect(plan.rocks.filter(nearPier).length).toBeGreaterThan(30);
  expect(plan.corals.filter(nearPier).length).toBeGreaterThan(8);
  expect(new Set(plan.corals.map(c=>c.kind))).toEqual(new Set(['branch','mound','plate']));
  expect(plan.habitats).toHaveLength(GameConfig.seabedEcology.featured_reefs.length);
  const [spotX,,spotZ]=GameConfig.fishingSpots.spot_l0_reef!.world_pos;
  const nearOffshoreSpot=({x,z}: {x:number;z:number})=>Math.hypot(x-spotX!,z-spotZ!)<60;
  expect(plan.habitats.filter(({center})=>nearOffshoreSpot(center))).toHaveLength(0);
  expect([...plan.rocks,...plan.corals].filter(nearOffshoreSpot)).toHaveLength(0);
  expect(seabedRegions(plan).reduce((count,region)=>count+region.objects.length,0)).toBe(plan.rocks.length+plan.corals.length);
  for(const reef of plan.habitats){
   expect(reef.center.featured).toBe(true);
   expect(reef.center.height).toBeGreaterThanOrEqual(2);
   expect(reef.center.radius).toBeGreaterThanOrEqual(1.5);
   expect(reef.objects.length).toBeGreaterThanOrEqual(5);
  }
  for(const item of [...plan.rocks,...plan.corals]){
   expect(item.y).toBeCloseTo(seabedMeshHeight(item.x,item.z),6);
   expect(item.y+item.height).toBeLessThanOrEqual(-GameConfig.seabedEcology.minimum_cover_m);
   expect(dryLand(item.x,item.z)).toBe(false);
  }
 });
 it('keeps small resident fish around their own near-shore reef and swimming below the surface',()=>{
  const {habitats}=seabedPlan();
  const fish=reefFishPlan(habitats);
  expect(fish).toHaveLength(habitats.reduce((sum,reef)=>sum+reef.fishCount,0));
  expect(reefFishPlan(habitats)).toEqual(fish);
  const baked: ReturnType<typeof bakeReefPatrols> = JSON.parse(JSON.stringify(bakeReefPatrols()));
  expect(baked.flatMap(({habitat,members})=>members.map(member=>({...member,habitat})))).toEqual(fish);
  for(const habitat of habitats){
   const members=fish.filter(member=>member.habitat.id===habitat.id);
   expect(new Set(members.map(member=>JSON.stringify(member.path.points))).size).toBe(members.length);
   expect(new Set(members.map(member=>member.direction)).size).toBe(2);
   const speeds=members.map(member=>member.cruiseSpeed);
   expect(Math.max(...speeds)-Math.min(...speeds)).toBeGreaterThan(0.2);
   // Independent routes change the spacing between neighbours as they swim.
   const separations=members.slice(1).map((member,index)=>{
    const other=members[index]!;
    const distances=[0,2,4,6].map(time=>{
     const a=reefFishHorizontalAt(member,time),b=reefFishHorizontalAt(other,time);
     return Math.hypot(a.x-b.x,a.z-b.z);
    });
    return Math.max(...distances)-Math.min(...distances);
   });
   expect(separations.filter(value=>value>0.5).length).toBeGreaterThan(members.length/2);
  }
  const ecology=GameConfig.seabedEcology;
  for(const member of fish){
   const a=reefFishHorizontalAt(member,0), b=reefFishHorizontalAt(member,1);
   expect(Math.hypot(a.x-b.x,a.z-b.z)).toBeGreaterThan(0.1);
   for(let time=0;time<60;time+=0.7){
    const horizontal=reefFishHorizontalAt(member,time);
    const sample=reefFishAt(member,horizontal,time,-ecology.reef_fish_wave_margin_m);
    expect(dryLand(horizontal.x,horizontal.z)).toBe(false);
    expect(sample.visible).toBe(true);
    expect(sample.position[1]).toBeLessThanOrEqual(-ecology.reef_fish_surface_clearance_m-ecology.reef_fish_wave_margin_m);
    expect(sample.position[1]).toBeGreaterThan(seabedMeshHeight(horizontal.x,horizontal.z));
    expect(Math.hypot(horizontal.x-member.habitat.center.x,horizontal.z-member.habitat.center.z))
     .toBeLessThanOrEqual(member.habitat.center.radius+ecology.reef_fish_habitat_margin_m[1]!);
    const next=reefFishHorizontalAt(member,time+0.05);
    const dx=next.x-horizontal.x,dz=next.z-horizontal.z;
    expect(Math.hypot(dx,dz)).toBeLessThan(horizontal.speed*0.05*1.15+0.01);
    expect((dx*Math.sin(horizontal.yaw)+dz*Math.cos(horizontal.yaw))/Math.hypot(dx,dz)).toBeGreaterThan(0.9);
   }
  }
 });
 it('cooks finite, fully submerged colored meshes for the seabed rocks and coral',()=>{
  const meshes=buildSeabedEcologyMeshes();
  for(const key of ['rocks','coral']){
   const mesh=meshes[`mesh/seabed/${key}`]!;
   expect(mesh.indices!.length).toBeGreaterThan(0);
   expect(mesh.aabb![4]).toBeLessThan(0);
   expect(mesh.vertices.every(Number.isFinite)).toBe(true);
   expect(mesh.attributes.color).toBeDefined();
  }
 });
 it('plants the island pines, grass, ferns and boulders deterministically outside the harbor',()=>{
  const plan=islandVegetationPlan();
  const again=islandVegetationPlan();
  expect(plan).toEqual(again);
  const v=cfg.vegetation as typeof cfg.vegetation & {pine_count?:number;grass_count?:number;shrub_count?:number;boulder_count?:number};
  expect(plan.pines.length).toBeGreaterThan(100);
  expect(plan.pines.length).toBeLessThanOrEqual(v.pine_count ?? 205);
  expect(plan.grass.length).toBeGreaterThan(3000);
  expect(plan.grass.length).toBeLessThanOrEqual(v.grass_count ?? 4500);
  expect(plan.shrubs.length).toBeGreaterThan(500);
  expect(plan.shrubs.length).toBeLessThanOrEqual(v.shrub_count ?? 900);
  expect(plan.boulders.length).toBeGreaterThan(200);
  expect(plan.boulders.length).toBeLessThanOrEqual(v.boulder_count ?? 300);
  for(const p of plan.pines){
   expect(p.y).toBeGreaterThanOrEqual(2.2);
   expect(p.y).toBeCloseTo(groundHeight(p.x,p.z),6);
   expect(inRect(p.x,p.z,cfg.plaza.bounds,0)).toBe(false);
  }
 });
 it('keeps the sea-wall shelf shallow enough to reveal bottom detail',()=>{
  const depth=-groundHeight(40,-32);
  expect(depth).toBeGreaterThan(0);
  expect(depth).toBeLessThan(cfg.water.shallowDepthMeters);
  const cos=Math.sqrt(1-1/(cfg.water.ior*cfg.water.ior));
  const transmitted=Math.exp(-cfg.water.blendExtinction[0]!*depth/cos);
  expect(transmitted).toBeGreaterThan(0.75);
  const berthDepth = -groundHeight(7.7,-29.9);
  expect(berthDepth).toBeLessThan(cfg.water.shallowDepthMeters);
  const berthTransmission = Math.exp(-cfg.water.blendExtinction[0]!*berthDepth/cos);
  expect(berthTransmission).toBeGreaterThan(0.55);
  expect(berthTransmission).toBeLessThan(0.68);
  expect(cfg.water.baseOpacity).toBeLessThan(0.15);
  expect(cfg.water.shoreTurbidityStrength).toBeLessThan(0.1);
 });
 it('cooks every referenced harbor material batch without invalid tangents',()=>{
  const meshes=buildReferenceHarborMeshes();
  for(const key of harborMaterialKeys)expect(meshes[`mesh/reference/${key}`],key).toBeDefined();
  expect(meshes['mesh/reference/island_window']).toBeUndefined();
  expect(meshes['mesh/reference/quay_front_cap']).toBeDefined();
  const quayCap=buildReferenceHarbor().reference_quay_front_cap;
  expect(quayCap!.components.ShadowParticipation).toEqual({ cast: cfg.lighting.frontCapCastShadow, receive: true });

  // The submerged ground continues beyond the old 80 m island mesh into opaque deep sea.
  const ground=meshes['mesh/reference/ground']!;
  const extent=cfg.terrain.ground.seabed_half_extent_m;
  expect(ground.aabb?.[0]).toBeCloseTo(-extent);
  expect(ground.aabb?.[2]).toBeCloseTo(-extent);
  expect(ground.aabb?.[3]).toBeCloseTo(extent);
  expect(ground.aabb?.[5]).toBeCloseTo(extent);
  expect(groundHeight(0,-extent)).toBeLessThan(-cfg.water.deepDepthMeters);
 },20000);
 it('builds one continuous T-shaped pier surface with no overlapping floor triangles',()=>{
  const { island, pier } = GameConfig.harborLayout;
  const mesh = buildReferenceHarborMeshes()['mesh/reference/bc_deck']!;
  const pos = mesh.attributes.position as Float32Array;
  const normal = mesh.attributes.normal as Float32Array;
  const uv = mesh.attributes.uv as Float32Array;
  const indices = mesh.indices as Uint16Array | Uint32Array;
  const cx = island.center[0]!;
  const zCenter = pier.root_z - pier.main_length_m / 2;
  const top = pier.deck_y + pier.deck_surface_offset_m;
  let area = 0;
  for(let i=0;i<indices.length;i+=3){
   const vertices = [indices[i]!,indices[i+1]!,indices[i+2]!];
   if(!vertices.every(v=>Math.abs(pos[v*3+1]!-top)<1e-4))continue;
   const [a,b,c] = vertices.map(v=>[pos[v*3]!,pos[v*3+2]!] as const) as [readonly [number,number],readonly [number,number],readonly [number,number]];
   const signedArea = ((b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]))/2;
   expect(signedArea).toBeLessThan(0);
   area -= signedArea;
   for(const v of vertices){
    expect(normal[v*3+1]).toBeCloseTo(1);
    expect(uv[v*2]).toBeCloseTo((cx-pos[v*3]!)*pier.deck_uv_scale,4);
    expect(uv[v*2+1]).toBeCloseTo((zCenter-pos[v*3+2]!)*pier.deck_uv_scale,4);
   }
  }
  const expectedArea = pier.main_width_m * (pier.main_length_m - pier.cross_width_m) + pier.cross_length_m * pier.cross_width_m;
  expect(area).toBeCloseTo(expectedArea,3);
 },20000);
 it('cooks continuous human anatomy with grounded shoes and finite facial normals',()=>{
  const meshes=buildReferenceHumanMeshes();
  const heights = (name: string) => {
   const positions = meshes[`mesh/human/${name}`]!.attributes.position as Float32Array;
   const values = Array.from(positions).filter((_, index) => index % 3 === 1);
   return { bottom: Math.min(...values), top: Math.max(...values) };
  };
  for(const key of humanMaterialKeys) {
   const part = meshes[`mesh/human/${key}`]!;
   expect(part,key).toBeDefined();
   const normals = part.attributes.normal as Float32Array;
   for (let i = 0; i < normals.length; i += 3) {
    expect(Math.hypot(normals[i]!,normals[i+1]!,normals[i+2]!),key).toBeCloseTo(1,4);
   }
  }
  const sole=heights('guide_sole'), shoe=heights('shoe'), trousers=heights('pants');
  expect(sole.bottom).toBeCloseTo(0,5);
  expect(shoe.bottom).toBeLessThan(sole.top);
  expect(shoe.top).toBeGreaterThan(trousers.bottom);
  expect(heights('hair').top-heights('guide_sole').bottom).toBeGreaterThan(1.7);
 });
 it('has finite unit surface normals at the spherical poles',()=>{
  const b=new MeshBatch();b.ellipsoid([0,0,0],[1,2,.5]);
  for(let i=0;i<b.vertices.length;i+=8){expect(b.vertices.slice(i,i+8).every(Number.isFinite)).toBe(true);expect(Math.hypot(...b.vertices.slice(i+3,i+6))).toBeCloseTo(1,6);}
  expect(()=>b.build()).not.toThrow();
 });
 it('keeps the sea around the island open and flattens the harbor plaza',()=>{
  expect(groundHeight(0,-100)).toBeLessThan(-5);
  expect(groundHeight(-12,42)).toBeGreaterThan(10);
  for(const x of [-10,0,10])expect(groundHeight(x,-15)).toBeCloseTo(cfg.plaza.height_m,4);
 });
 it('connects pier, cross-arm and plaza without allowing entry into the sea or buildings',()=>{
  expect(walkable(2.5,-30)).toBe(true);expect(walkable(2.5,-40.5)).toBe(true);expect(walkable(-10,-15)).toBe(true);
  expect(walkable(10.5,-14.8)).toBe(true);expect(walkable(-4.8,-13.2)).toBe(false);expect(walkable(-4.8,-16.2)).toBe(true);expect(walkable(0,-60)).toBe(false);
  const [x,z]=moveOnHarbor(2.5,-18,0,-20);expect(x).toBe(2.5);expect(z).toBeCloseTo(-38);
  const [,blocked]=moveOnHarbor(-10,-15,0,-20);expect(blocked).toBeGreaterThan(-23.1);
  expect(dryLand(0,-70)).toBe(false);expect(dryLand(-10,-15)).toBe(true);
 });
 it('allows crossing the stone coping along both safe edges of the main wooden pier',()=>{
  const {pier,island}=GameConfig.harborLayout;
  const radius=cfg.walk.radius_m;
  const half=pier.main_width_m/2-radius;
  const cx=island.center[0]!;
  const startZ=cfg.walk.rectangles[1]![3]!+.5;
  const endZ=pier.root_z-1;
  for(const x of [cx-half+.02,cx+half-.02]){
   const [forwardX,forwardZ]=moveOnHarbor(x,startZ,0,endZ-startZ);
   expect(forwardX).toBeCloseTo(x);
   expect(forwardZ).toBeCloseTo(endZ);
   expect(moveOnHarbor(x,endZ,0,startZ-endZ)[1]).toBeCloseTo(startZ);
  }
  for(const x of [cx-half-.08,cx+half+.08]){
   expect(walkable(x,pier.root_z)).toBe(false);
   expect(walkable(x,endZ)).toBe(false);
  }
 });
 it('opens the back mountain to first-person walking through the seawall road gap',()=>{
  expect(walkable(2.5,-7.0)).toBe(true);
  expect(walkable(2.5,-3)).toBe(true);
  const [x,z]=moveOnHarbor(2.5,-8.0,0,10.0);
  expect(x).toBeCloseTo(2.5,3);
  expect(z).toBeGreaterThan(1.0);
  // 视线高度跟随地形抬升：岛上取地面高度，码头平台保持平台面高
  expect(standBaseY(2.5,-3,cfg.plaza.height_m)).toBeCloseTo(groundHeight(2.5,-3),6);
  expect(standBaseY(2.5,-3,cfg.plaza.height_m)).toBeGreaterThan(cfg.plaza.height_m+1);
  expect(standBaseY(2.5,-30,cfg.plaza.height_m)).toBeCloseTo(cfg.plaza.height_m,6);
  // 海面与港池仍然不可步行进入
  expect(walkable(0,120)).toBe(false);
 });
});
