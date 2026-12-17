import { createMeshBuilder } from '@forgeax/engine/geometry';
import { AssetGuid, definePack, definePackageId } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import type { Asset, MeshAsset } from '@forgeax/engine/types';
import { ok } from '@forgeax/engine/types';
import { fenceMesh, stationMesh } from './approach-models.ts';
import { APPROACH_ORIGIN, boulder, fireweed, ground, pebble, posy, puddles, rapids, shrub, stationIvy, tuft, wakes } from './approach-parts.ts';
import { RIVER_STONES, riverFlow } from './approach-scatter.ts';
import { TIME_OF_DAY } from '../shared/time-of-day.ts';
import { granite, STATION_WALL_TILE, stationWall, gravel, ivyTexture, moss, postTimber, rapidsTexture, rustPlate, wakeTexture } from './approach-surfaces.ts';
import { gorgeWallMesh } from './gorge.ts';
import { type Buffers, section } from './mesh-kit.ts';
import { PROPS_PACKAGE } from './props.pack.ts';
import { terrainHeightAt } from './terrain-field.ts';
import { bake, type Texel } from './threshold-surfaces.ts';

// Shot 1 ("Approach"): the hero ground with its track, the fence, the station building and
// the plants and boulders along the way. Made objects are modelling sessions
// (approach-models.ts); ground, rock and plants are parametric (approach-parts.ts).
export const APPROACH_PACKAGE = definePackageId('019fb7ce-4c00-7000-8000-000000000000');
const guid = (key: string) => AssetGuid.derive(APPROACH_PACKAGE, key);
const text = (key: string) => AssetGuid.format(guid(key));
export const approachAsset = (key: string) => guid(key);
export const APPROACH_VARIANTS = Object.freeze({ tuft: 3, fireweed: 3, posy: 2, boulder: 3, shrub: 2, pebble: 6 });

const ROCK = AssetGuid.derive(PROPS_PACKAGE, 'material/rock');
const slot = (name: string) => ({
  slotName: name,
  sourceKey: `highlands:approach:${name}`,
  defaultMaterial: name === 'rock' ? ROCK : guid(`material/${name}`),
});

function meshOf(parts: readonly (readonly [Buffers, string])[]): MeshAsset {
  const used = parts.filter(([b]) => b.indices.length > 0);
  const mesh = createMeshBuilder({
    materialSlots: used.map(([, material]) => ({ slotName: material })),
    sections: used.map(([b], i) => section(b, i)),
  })
    .build()
    .unwrap();
  return { ...mesh, materialSlots: used.map(([, material]) => slot(material)) };
}

/** One buffer holding both parts. */
function merge(a: Buffers, b: Buffers): Buffers {
  const offset = a.position.length / 3;
  return {
    position: [...a.position, ...b.position],
    normal: [...a.normal, ...b.normal],
    uv: [...a.uv, ...b.uv],
    color: [...a.color, ...b.color],
    indices: [...a.indices, ...b.indices.map((i) => i + offset)],
  };
}

/** A tiling surface: triplanar over real-size parts, `tile` metres per repeat. */
function tiling(outputs: Record<string, Asset>, key: string, recipe: (u: number, v: number) => Texel, size: number, tile: number, relief: number, space: 'object' | 'world' = 'object', base: readonly [number, number, number, number] = [1, 1, 1, 1]) {
  Object.assign(outputs, bake(key, size, size, recipe, relief));
  outputs[`material/${key}`] = Materials.standard({
    baseColor: [base[0], base[1], base[2], base[3]],
    baseColorTexture: text(`texture/${key}/albedo`),
    normalTexture: text(`texture/${key}/normal`),
    metallicRoughnessTexture: text(`texture/${key}/orm`),
    triplanar: { space, scale: 1 / tile, sharpness: 8 },
    metallic: 1,
    roughness: 1,
  });
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: APPROACH_PACKAGE,
  name: 'Highlands / Approach',
  build: () => {
    const outputs: Record<string, Asset> = {};
    tiling(outputs, 'ground', gravel, 512, 1.4, 6);
    // Round 38: the station wall laid once up its height (approach-surfaces.ts `stationWall`).
    // Warm grey: at full albedo the shaded end took the cool sky fill as a pale blue panel.
    tiling(outputs, 'concrete', stationWall, 1024, STATION_WALL_TILE, 3, 'object', [0.42, 0.39, 0.34, 1]);
    // Timber posts (concept), not the cast concrete of round 31.
    tiling(outputs, 'post', postTimber, 256, 0.8, 3);
    tiling(outputs, 'moss', moss, 256, 0.6, 4, 'world');
    // Boulders and crags of every size share one grain, so it is laid in world space.
    // The boulders by the eye face away from the low sun and take the bright sky: at full
    // albedo they read as pale plastic (round 30). Mid grey instead.
    tiling(outputs, 'granite', granite, 512, 2.4, 3, 'world', [0.72, 0.71, 0.68, 1]);
    tiling(outputs, 'rust', rustPlate, 256, 1.2, 3);
    for (const key of ['rail', 'steel', 'roof-rail']) outputs[`material/${key}`] = outputs['material/rust'] as Asset;
    // Round 41: the station door its own darker, finer rust (the shared 1.2 m rust tile read as
    // orange camouflage patches on a flat leaf; concept: a dark rusted door in a dark recess).
    outputs['material/door'] = Materials.standard({
      baseColor: [0.42, 0.34, 0.3, 1],
      baseColorTexture: text('texture/rust/albedo'),
      normalTexture: text('texture/rust/normal'),
      metallicRoughnessTexture: text('texture/rust/orm'),
      triplanar: { space: 'object', scale: 1 / 0.45, sharpness: 8 },
      metallic: 1,
      roughness: 1,
    });
    // Standing water filled to the brim: a still mirror of the sky over a muddy bed.
    outputs['material/puddle'] = Materials.standard({ baseColor: [0.05, 0.043, 0.034, 1], metallic: 0, roughness: 0.02, specular: 0.7 });
    outputs['material/glass'] = Materials.standard({ baseColor: [0.03, 0.045, 0.05, 1], metallic: 0, roughness: 0.07 });
    outputs['material/dark'] = Materials.standard({ baseColor: [0.006, 0.006, 0.006, 1], metallic: 0, roughness: 1 });
    outputs['texture/ivy'] = ivyTexture(256, 7001, (shade, id) => [0.012 + 0.04 * shade + 0.02 * id, 0.03 + 0.09 * shade, 0.008 + 0.02 * shade]);
    // Autumn-turned leaves, olive-rust rather than red: the shrub by the eye still read as a
    // saturated red boulder (rounds 30 and 31).
    outputs['texture/leaf-red'] = ivyTexture(256, 7003, (shade, id) => [0.055 + 0.1 * shade + 0.04 * id, 0.04 + 0.075 * shade * (1 - 0.3 * id), 0.018 + 0.028 * shade]);
    for (const [key, texture] of [['ivy', 'ivy'], ['leaf-red', 'leaf-red']] as const)
      outputs[`material/${key}`] = Materials.standard({
        baseColor: [1, 1, 1, 1],
        baseColorTexture: text(`texture/${texture}`),
        alphaCutoff: 0.5,
        alphaMode: 'opaque',
        metallic: 0,
        roughness: 0.6,
        specular: 0.3,
        // Thin leaves: backlit by the low sun they glow at the edges.
        diffuseTransmission: 0.1,
        diffuseTransmissionColor: [0.55, 0.62, 0.2],
        renderState: { cullMode: 'none' },
      });
    outputs['material/wood'] = Materials.standard({ baseColor: [0.07, 0.05, 0.035, 1], metallic: 0, roughness: 0.9 });
    // Blades and petals carry their colour in the vertices.
    outputs['material/grass'] = Materials.standard({ baseColor: [1, 1, 1, 1], metallic: 0, roughness: 0.8, specular: 0.3, renderState: { cullMode: 'none' } });

    // White water on the river and round the stones in it: coverage read stochastically.
    outputs['texture/rapids'] = rapidsTexture(256);
    outputs['texture/wake'] = wakeTexture(128);
    for (const key of ['rapids', 'wake'])
      // Foam is a diffuse froth: at roughness 0.45 the wakes below the toe mirrored the low sun
      // as a white-hot patch (HDR 12) at the frame's lower right (round 30 "specular blob").
      outputs[`material/${key}`] = Materials.standard({
        baseColor: [1, 1, 1, 1],
        // Round 38: the rapids drift downstream (v); both cut out at 0.5, as the spill and jet
        // since round 36: hashed partial coverage read as speckled snow from shot 1.
        baseColorTexture: key === 'rapids' ? { texture: text(`texture/${key}`), coordinates: { transform: { scroll: [0, -0.12] } } } : text(`texture/${key}`),
        alphaCutoff: 0.5,
        alphaMode: 'opaque',
        metallic: 0,
        roughness: 0.9,
        specular: 0.2,
        renderState: { cullMode: 'none' },
      });
    outputs['mesh/rapids'] = meshOf([[rapids(), 'rapids']]);
    // Round 43, dawn: white water round the boulders under shot 2 as well.
    // Round 45: no shot 2 river rocks (they read as black blobs), so no wakes for them either:
    // without the rocks the wakes printed oval rings on the river.
    outputs['mesh/wakes'] = meshOf([[wakes(RIVER_STONES, riverFlow), 'wake']]);
    // The far gorge wall: the same grain, darker and bare, streaked by seepage in the shade.
    outputs['material/cliff'] = Materials.standard({
      baseColor: [0.42, 0.42, 0.4, 1],
      baseColorTexture: text('texture/granite/albedo'),
      normalTexture: text('texture/granite/normal'),
      metallicRoughnessTexture: text('texture/granite/orm'),
      triplanar: { space: 'world', scale: 1 / 4.8, sharpness: 8 },
      metallic: 1,
      roughness: 1,
    });
    // The far gorge wall (gorge.ts): the granite grain toned by the mesh's vertex colour
    // (beds, seepage, wet foot, moss on the ledges).
    outputs['material/gorge-rock'] = Materials.standard({
      baseColor: [1, 1, 1, 1],
      baseColorTexture: text('texture/granite/albedo'),
      normalTexture: text('texture/granite/normal'),
      metallicRoughnessTexture: text('texture/granite/orm'),
      triplanar: { space: 'world', scale: 1 / 3.2, sharpness: 8 },
      metallic: 1,
      roughness: 1,
    });
    outputs['mesh/gorge-wall'] = meshOf([[gorgeWallMesh(APPROACH_ORIGIN, terrainHeightAt), 'gorge-rock']]);
    // Stones in the river: the boulder grain, dark and glossy with water, no moss.
    outputs['material/wet-granite'] = Materials.standard({
      baseColor: [0.32, 0.32, 0.3, 1],
      baseColorTexture: text('texture/granite/albedo'),
      normalTexture: text('texture/granite/normal'),
      metallicRoughnessTexture: text('texture/granite/orm'),
      triplanar: { space: 'world', scale: 1 / 2.4, sharpness: 8 },
      metallic: 1,
      roughness: 0.4,
    });
    // Loose stones on the track: the boulder grain, pale and dry.
    outputs['material/pebble'] = Materials.standard({
      // Warm grey: the granite grain alone read blue-grey against the sky.
      baseColor: [0.85, 0.8, 0.73, 1],
      baseColorTexture: text('texture/granite/albedo'),
      normalTexture: text('texture/granite/normal'),
      triplanar: { space: 'object', scale: 3, sharpness: 6 },
      metallic: 0,
      roughness: 0.85,
    });
    for (let i = 0; i < APPROACH_VARIANTS.pebble; i++) outputs[`mesh/pebble/${i}`] = meshOf([[pebble(401 + i * 13), 'pebble']]);
    outputs['mesh/ground'] = meshOf([[ground(), 'ground']]);
    outputs['mesh/puddles'] = meshOf([[puddles(), 'puddle']]);
    const fence = fenceMesh(slot);
    if (!fence.ok) return fence;
    outputs['mesh/fence'] = fence.value;
    const station = stationMesh(slot);
    if (!station.ok) return station;
    outputs['mesh/station'] = station.value;
    outputs['mesh/station-ivy'] = meshOf([[stationIvy(), 'ivy']]);
    for (let i = 0; i < APPROACH_VARIANTS.shrub; i++) {
      const s = shrub(310 + i * 17, 1.1 + i * 0.25, 1.5 - i * 0.2);
      outputs[`mesh/shrub/${i}`] = meshOf([[s.leaves, i === 1 ? 'leaf-red' : 'ivy'], [s.wood, 'wood']]);
    }
    for (let i = 0; i < APPROACH_VARIANTS.tuft; i++) outputs[`mesh/tuft/${i}`] = meshOf([[tuft(140 + i, 22 + i * 5, 0.26 + i * 0.1, 0.1 + i * 0.03), 'grass']]);
    for (let i = 0; i < APPROACH_VARIANTS.fireweed; i++) outputs[`mesh/fireweed/${i}`] = meshOf([[fireweed(240 + i * 3, 1), 'grass']]);
    outputs['mesh/posy/0'] = meshOf([[posy(251, [0.85, 0.82, 0.7], 0.2), 'grass']]);
    outputs['mesh/posy/1'] = meshOf([[posy(253, [0.8, 0.55, 0.06], 0.16), 'grass']]);
    for (let i = 0; i < APPROACH_VARIANTS.boulder; i++) {
      const b = boulder(31 + i * 7);
      outputs[`mesh/boulder/${i}`] = meshOf([[b.rock, 'granite'], [b.moss, 'moss']]);
      outputs[`mesh/stone-wet/${i}`] = meshOf([[merge(b.rock, b.moss), 'wet-granite']]);
      outputs[`mesh/cliff/${i}`] = meshOf([[merge(b.rock, b.moss), 'cliff']]);
    }
    return ok(outputs);
  },
});
