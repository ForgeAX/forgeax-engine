import { createMeshBuilder } from '@forgeax/engine/geometry';
import { AssetGuid, definePack, definePackageId } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import type { Asset, MeshAsset } from '@forgeax/engine/types';
import { ok } from '@forgeax/engine/types';
import { LIGHTING } from '../shared/time-of-day.ts';
import { DAM_PACKAGE } from './dam.pack.ts';
import { type Buffers, section } from './mesh-kit.ts';
import { apronTexture } from './threshold-apron.pack.ts';
import {
  block,
  conduits,
  doorWindow,
  hallFittings,
  leafCard,
  pendantLamp,
  rail,
  slab,
  stalk,
  tuft,
  wallHero,
  wallLamp,
} from './threshold-parts.ts';
import { bake, castIron, leafTexture, meshTexture, railSteel, type Texel, zincSteel } from './threshold-surfaces.ts';
import { wallTexture } from './threshold-wall.pack.ts';

// The service portal of shot 2: meshes in site coordinates (see threshold-parts.ts) and
// their materials. The wall and apron textures are baked in their own Packs.
export const THRESHOLD_PACKAGE = definePackageId('019fb7ce-4b00-7000-8000-000000000000');
const guid = (key: string) => AssetGuid.derive(THRESHOLD_PACKAGE, key);
const text = (key: string) => AssetGuid.format(guid(key));
export const thresholdAsset = (key: string) => guid(key);
export const TUFT_VARIANTS = 3;

const DAM_CONCRETE = AssetGuid.derive(DAM_PACKAGE, 'material/concrete');

function meshOf(parts: readonly (readonly [Buffers, string])[]): MeshAsset {
  const used = parts.filter(([b]) => b.indices.length > 0);
  const mesh = createMeshBuilder({
    materialSlots: used.map(([, material]) => ({ slotName: material })),
    sections: used.map(([b], i) => section(b, i)),
  })
    .build()
    .unwrap();
  return {
    ...mesh,
    materialSlots: used.map(([, material]) => ({
      slotName: material,
      sourceKey: `highlands:threshold:${material}`,
      defaultMaterial: material === 'concrete' ? DAM_CONCRETE : guid(`material/${material}`),
    })),
  };
}

/** A tiling steel: triplanar over real-size parts, `tile` metres per repeat. */
function tiling(key: string, recipe: (u: number, v: number, period: number) => Texel, period: number, tile: number, relief: number) {
  const size = 512;
  return {
    textures: bake(key, size, size, (u, v) => recipe(u, v, period), relief),
    material: Materials.standard({
      baseColor: [1, 1, 1, 1],
      baseColorTexture: text(`texture/${key}/albedo`),
      normalTexture: text(`texture/${key}/normal`),
      metallicRoughnessTexture: text(`texture/${key}/orm`),
      triplanar: { space: 'object', scale: 1 / tile, sharpness: 8 },
      metallic: 1,
      roughness: 1,
    }),
  };
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: THRESHOLD_PACKAGE,
  name: 'Highlands / Threshold',
  build: () => {
    const outputs: Record<string, Asset> = {};
    for (const [key, recipe, tile, relief] of [
      ['rail', railSteel, 0.3, 5],
      ['zinc', zincSteel, 0.5, 3],
      ['iron', castIron, 0.35, 3],
    ] as const) {
      const made = tiling(key, recipe, 4, tile, relief);
      Object.assign(outputs, made.textures);
      outputs[`material/${key}`] = made.material;
    }
    outputs['texture/leaf'] = leafTexture(256);
    outputs['texture/mesh'] = meshTexture(256);

    outputs['material/wall'] = Materials.standard({
      baseColor: [1, 1, 1, 1],
      baseColorTexture: wallTexture('albedo'),
      normalTexture: wallTexture('normal'),
      metallicRoughnessTexture: wallTexture('orm'),
      metallic: 1,
      roughness: 1,
    });
    outputs['material/apron'] = Materials.standard({
      baseColor: [1, 1, 1, 1],
      baseColorTexture: apronTexture('albedo'),
      normalTexture: apronTexture('normal'),
      metallicRoughnessTexture: apronTexture('orm'),
      metallic: 1,
      roughness: 1,
      // Damp concrete under a bright dawn sky: at full dielectric specular the grazing sheen of
      // the painted sky (where reflection rays leave the screen) turned the slab lavender.
      specular: 0.45,
    });
    // The hall walls: the dam's concrete, darkened by damp and soot; the lamps carry them.
    outputs['material/hall-wall'] = Materials.standard({
      // Limewashed concrete gone dull: a warm glow, not the brightest thing in the frame.
      // Round 41: darker and grimier (was 0.36 / 0.32 / 0.27): pools under the pendants with dark
      // wall between them, so the longer hall reads in layers (concept) and not as a pale box.
      baseColor: [0.22, 0.19, 0.155, 1],
      baseColorTexture: AssetGuid.format(AssetGuid.derive(DAM_PACKAGE, 'texture/concrete/albedo')),
      normalTexture: AssetGuid.format(AssetGuid.derive(DAM_PACKAGE, 'texture/concrete/normal')),
      triplanar: { space: 'object', scale: 1 / 4, sharpness: 8 },
      metallic: 0,
      roughness: 0.8,
    });
    // The hall floor: worn damp concrete with a soft sheen; at low roughness its normal map
    // sparkled as a field of speckles under TSR.
    outputs['material/hall-floor'] = Materials.standard({
      // Dark: the spill light stands a metre over it and washed a paler floor out to white.
      baseColor: [0.085, 0.074, 0.062, 1],
      baseColorTexture: AssetGuid.format(AssetGuid.derive(DAM_PACKAGE, 'texture/concrete/albedo')),
      normalTexture: AssetGuid.format(AssetGuid.derive(DAM_PACKAGE, 'texture/concrete/normal')),
      triplanar: { space: 'object', scale: 1 / 3, sharpness: 8 },
      normalScale: [0.35, 0.35],
      metallic: 0,
      // Above the reflection cutoff: traced, it mirrored the lamp-lit ceiling as white noise.
      // Round 41: at 0.3 it mirrored the outdoor sky probe as a pale grey sheet down the hall.
      roughness: 0.6,
      specular: 0.3,
    });
    // Round 38: the door's cast surround, weathered concrete of the wall's tone (on the dam's
    // dark wet concrete it read as a painted steel frame).
    outputs['material/surround'] = Materials.standard({
      baseColor: [0.6, 0.58, 0.54, 1],
      baseColorTexture: AssetGuid.format(AssetGuid.derive(DAM_PACKAGE, 'texture/concrete/albedo')),
      normalTexture: AssetGuid.format(AssetGuid.derive(DAM_PACKAGE, 'texture/concrete/normal')),
      triplanar: { space: 'object', scale: 1 / 3, sharpness: 8 },
      metallic: 0,
      roughness: 0.82,
    });
    outputs['material/mesh'] = Materials.standard({
      baseColor: [1, 1, 1, 1],
      baseColorTexture: text('texture/mesh'),
      alphaCutoff: 0.5,
      alphaMode: 'opaque',
      metallic: 0.6,
      roughness: 0.7,
      renderState: { cullMode: 'none' },
    });
    outputs['material/glass'] = Materials.standard({
      baseColor: [1, 0.8, 0.55, 1],
      emissive: [1, 0.46, 0.13],
      // Under the clip point: at 0.3 per lamp unit the globes burned out white (round 30).
      emissiveIntensity: Math.max(1.5, LIGHTING.lamps * 0.17),
      metallic: 0,
      roughness: 0.35,
    });
    outputs['material/pit'] = Materials.standard({ baseColor: [0.004, 0.004, 0.004, 1], metallic: 0, roughness: 1 });
    outputs['material/grass'] = Materials.standard({
      baseColor: [1, 1, 1, 1],
      metallic: 0,
      // Round 44: matt (0.85 / 0.3 before): the thin blades sparkled under TSR.
      roughness: 0.95,
      specular: 0.1,
      renderState: { cullMode: 'none' },
    });
    outputs['material/leaf'] = Materials.standard({
      baseColor: [1, 1, 1, 1],
      baseColorTexture: text('texture/leaf'),
      alphaCutoff: 0.5,
      alphaMode: 'opaque',
      metallic: 0,
      // Sodden leaves: matt enough not to mirror the pale sky.
      roughness: 0.7,
      specular: 0.3,
      renderState: { cullMode: 'none' },
    });

    outputs['mesh/wall'] = meshOf([[wallHero(), 'wall']]);
    const b = block();
    outputs['mesh/block'] = meshOf([
      [b.concrete, 'concrete'],
      [b.surround, 'surround'],
      [b.floor, 'hall-floor'],
      [b.hall, 'hall-wall'],
    ]);
    const fit = hallFittings();
    outputs['mesh/hall-fittings'] = meshOf([
      [fit.zinc, 'zinc'],
      [fit.iron, 'iron'],
      [fit.pit, 'pit'],
      [fit.lamp, 'glass'],
    ]);
    const c = conduits();
    outputs['mesh/conduits'] = meshOf([
      [c.zinc, 'zinc'],
      [c.iron, 'iron'],
    ]);
    const lamp = wallLamp();
    outputs['mesh/lamp'] = meshOf([
      [lamp.iron, 'iron'],
      [lamp.glass, 'glass'],
    ]);
    const pendant = pendantLamp(0.12);
    outputs['mesh/pendant'] = meshOf([
      [pendant.iron, 'iron'],
      [pendant.glass, 'glass'],
    ]);
    // The leaf and frame are cooked (threshold-door.ts); only the window mesh is drawn here.
    outputs['mesh/door'] = meshOf([[doorWindow(), 'mesh']]);
    const s = slab();
    outputs['mesh/slab'] = meshOf([
      [s.apron, 'apron'],
      [s.concrete, 'concrete'],
    ]);
    outputs['mesh/rail'] = meshOf([[rail(), 'rail']]);
    for (let i = 0; i < TUFT_VARIANTS; i++) outputs[`mesh/tuft/${i}`] = meshOf([[tuft(40 + i, 52 + i * 14, 0.18 + i * 0.075), 'grass']]);
    outputs['mesh/stalk'] = meshOf([[stalk(3, 1), 'grass']]);
    outputs['mesh/leaf'] = meshOf([[leafCard(), 'leaf']]);
    return ok(outputs);
  },
});
