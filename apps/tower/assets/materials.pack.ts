import { definePack, gpuTextureOutputs } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import {
  ok,
  type AssetGuid,
  type GeneratedTextureDescriptor,
  type MaterialRenderState,
  type MaterialRootAsset,
  type MaterialTextureCoordinates,
  type SamplerAsset,
} from '@forgeax/engine/types';
import {
  PACKAGE_IDS,
  SAMPLER_GUIDS,
  SHADER_MODULES,
  TEXTURE_GUIDS,
  type EmissivePbrTextureSetGuids,
  type PbrTextureSetGuids,
} from './shared/asset-refs.ts';
import { DEFAULT_LOOKDEV_STATE } from './shared/lookdev-contract.ts';
import {
  ROSE_DEFAULT_SATURATION,
  ROSE_GLASS_PALETTE,
  applyLinearSaturation,
  type RoseGlassColor,
} from './shared/rose-window-pattern.ts';

const TRANSPARENT_QUEUE = 3000;

const STRAIGHT_ALPHA_BLEND = {
  color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
} as const;

function shape2d(size: number) {
  return { viewDimension: '2d' as const, extent: { width: size, height: size } } as const;
}

function srgbOutput(size: number): GeneratedTextureDescriptor {
  return {
    shape: shape2d(size),
    format: 'rgba8unorm-srgb',
    colorSpace: 'srgb',
    mips: { kind: 'generate' },
  };
}

function linearOutput(size: number): GeneratedTextureDescriptor {
  return {
    shape: shape2d(size),
    format: 'rgba8unorm',
    colorSpace: 'linear',
    mips: { kind: 'generate' },
  };
}

function pbrGenerator(
  name: string,
  size: number,
  module: string,
  fragmentEntry: string,
  values: Readonly<Record<string, number | readonly number[]>>,
) {
  return gpuTextureOutputs(PACKAGE_IDS.materials, name, {
    values,
    inputs: {},
    transient: {},
    outputs: {
      albedo: srgbOutput(size),
      normal: linearOutput(size),
      'metallic-roughness': linearOutput(size),
      occlusion: linearOutput(size),
    },
    passes: [
      {
        kind: 'raster',
        program: { module, fragmentEntry },
        reads: {},
        writes: ['albedo', 'normal', 'metallic-roughness', 'occlusion'],
      },
    ],
  });
}

/**
 * 5-output PBR + Emissive GPU texture generator split into two <= 4 MRT raster passes
 * so it stays within every WebGPU/Dawn color-attachment budget while emitting all 5 outputs
 * declared by `emissivePbrTextureSet` in `asset-refs.ts`.
 */
function emissivePbrGenerator(
  name: string,
  size: number,
  module: string,
  surfaceEntry: string,
  emissiveEntry: string,
  values: Readonly<Record<string, number | readonly number[]>>,
) {
  return gpuTextureOutputs(PACKAGE_IDS.materials, name, {
    values,
    inputs: {},
    transient: {},
    outputs: {
      albedo: srgbOutput(size),
      normal: linearOutput(size),
      'metallic-roughness': linearOutput(size),
      occlusion: linearOutput(size),
      emissive: srgbOutput(size),
    },
    passes: [
      {
        kind: 'raster',
        program: { module, fragmentEntry: surfaceEntry },
        reads: {},
        writes: ['albedo', 'normal', 'metallic-roughness', 'occlusion'],
      },
      {
        kind: 'raster',
        program: { module, fragmentEntry: emissiveEntry },
        reads: {},
        writes: ['emissive'],
      },
    ],
  });
}

interface PbrMaterialOptions {
  readonly baseColor?: readonly [number, number, number, number];
  readonly metallic: number;
  readonly roughness?: number;
  readonly roughnessChannel?: number;
  readonly normalScale: readonly [number, number];
  readonly occlusionStrength: number;
  readonly emissive?: readonly [number, number, number];
  readonly emissiveIntensity?: number;
  readonly alphaCutoff?: number;
  readonly renderState?: MaterialRenderState;
  readonly queue?: number;
}

function pbrMaterial(
  textures: PbrTextureSetGuids,
  sampler: AssetGuid,
  options: PbrMaterialOptions,
): MaterialRootAsset {
  return Materials.standard({
    baseColor: options.baseColor ?? [1, 1, 1, 1],
    baseColorTexture: { texture: textures.albedo, sampler },
    normalTexture: { texture: textures.normal, sampler },
    normalScale: options.normalScale,
    metallicRoughnessTexture: { texture: textures.metallicRoughness, sampler },
    occlusionTexture: { texture: textures.occlusion, sampler },
    occlusionStrength: options.occlusionStrength,
    metallic: options.metallic,
    roughness: options.roughness ?? 1,
    ...(options.roughnessChannel === undefined
      ? {}
      : { roughnessChannel: options.roughnessChannel }),
    ...(options.emissive === undefined ? {} : { emissive: options.emissive }),
    ...(options.emissiveIntensity === undefined
      ? {}
      : { emissiveIntensity: options.emissiveIntensity }),
    ...(options.alphaCutoff === undefined ? {} : { alphaCutoff: options.alphaCutoff }),
    ...(options.renderState === undefined ? {} : { renderState: options.renderState }),
    ...(options.queue === undefined ? {} : { queue: options.queue }),
  });
}

const JEWEL_GLASS_EMISSIVE: Readonly<Record<RoseGlassColor, readonly [number, number, number]>> = {
  red: [0.62, 0.045, 0.055],
  blue: [0.05, 0.22, 0.72],
  amber: [0.68, 0.36, 0.04],
  violet: [0.34, 0.08, 0.62],
};

function stainedGlassMaterial(
  textures: EmissivePbrTextureSetGuids,
  sampler: AssetGuid,
  color: RoseGlassColor,
): MaterialRootAsset {
  const spec = ROSE_GLASS_PALETTE[color];
  // Purer jewel backlit emissive so the rose window glows richly & reflects cleanly in PlanarReflection.
  const tonedBase = applyLinearSaturation(spec.linearTransmittance, ROSE_DEFAULT_SATURATION);
  return backlitGlass(textures, sampler, {
    baseColor: [tonedBase[0] * 0.48, tonedBase[1] * 0.48, tonedBase[2] * 0.48, 1],
    normalScale: [1.35, 1.35],
    occlusionStrength: 0.85,
    emissive: JEWEL_GLASS_EMISSIVE[color],
    emissiveIntensity: 2.2,
  });
}

function backlitGlass(
  textures: EmissivePbrTextureSetGuids,
  sampler: AssetGuid,
  options: Required<Pick<PbrMaterialOptions, 'baseColor' | 'normalScale' | 'occlusionStrength'>> & {
    emissive: readonly [number, number, number];
    emissiveIntensity: number;
  },
  coordinates?: MaterialTextureCoordinates,
): MaterialRootAsset {
  const bind = (texture: AssetGuid) =>
    coordinates ? { texture, sampler, coordinates } : { texture, sampler };
  return Materials.standard({
    ...options,
    metallic: 1,
    roughness: 1,
    baseColorTexture: bind(textures.albedo),
    normalTexture: bind(textures.normal),
    metallicRoughnessTexture: bind(textures.metallicRoughness),
    occlusionTexture: bind(textures.occlusion),
    emissiveTexture: bind(textures.emissive),
    renderState: { cullMode: 'none' },
  });
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: PACKAGE_IDS.materials,
  name: 'Astral Clocktower / Procedural PBR Materials',
  build: () => {
    return ok({
      // Anisotropic repeat sampler (maxAnisotropy: 16) for tiled flagstones, masonry, metal, wood, glass, and wax.
      'sampler/repeat': {
        kind: 'sampler',
        addressModeU: 'repeat',
        addressModeV: 'repeat',
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'linear',
        maxAnisotropy: 16,
      } satisfies SamplerAsset,

      // Clamp the rose disk, banner, and trim sheets at their UV bounds.
      'sampler/clamp': {
        kind: 'sampler',
        addressModeU: 'clamp-to-edge',
        addressModeV: 'clamp-to-edge',
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'linear',
        maxAnisotropy: 16,
      } satisfies SamplerAsset,

      // 1. Stone Floor (13_stone_floor.png): 2048x2048 irregular dark slate ashlar flagstones
      //    with dual wet-damp (G: 0.22..0.55) and dry altar (B: 0.72..0.90) roughness channels.
      ...pbrGenerator(
        'stone-floor',
        2048,
        SHADER_MODULES.stoneFloor,
        'stoneFloorSurface',
        { normalStrength: 10.5, dampAmount: 0.82 },
      ),

      // 2. Architectural Stone (14_architectural_stone.png): 1024x1024 weathered cold-grey gothic masonry + water streaks.
      ...pbrGenerator(
        'arch-stone',
        1024,
        SHADER_MODULES.archStone,
        'archStoneSurface',
        { normalStrength: 9.0, streakAmount: 0.72 },
      ),

      // 3. Architectural Stone Trim (14_architectural_stone.png): 1024x1024 pointed-arch arcade & quatrefoil relief trim sheet.
      ...pbrGenerator(
        'arch-stone-trim',
        1024,
        SHADER_MODULES.archStoneTrim,
        'archStoneTrimSurface',
        { normalStrength: 10.0, streakAmount: 0.62 },
      ),

      // 4. Aged Metal (05_clockwork.png, 12_candelabra_kit.png): 1024x1024 oxidized antique bronze + wrought iron base.
      ...pbrGenerator(
        'aged-metal',
        1024,
        SHADER_MODULES.agedMetal,
        'agedMetalSurface',
        { normalStrength: 6.5, patinaAmount: 0.7 },
      ),

      // 5. Carved Wood (08_boss_chair.png, 11_entrance_door.png): 1024x1024 dark gothic walnut/ebony grain & cracks.
      ...pbrGenerator(
        'carved-wood',
        1024,
        SHADER_MODULES.carvedWood,
        'carvedWoodSurface',
        { normalStrength: 7.5, crackAmount: 0.78 },
      ),

      // 6. Crimson Fabric (08_boss_chair.png, 11_entrance_door.png): 1024x1024 worn dark crimson velvet,
      //    faded antique-gold astral star damask, and torn lower hem alpha mask.
      ...pbrGenerator(
        'crimson-fabric',
        1024,
        SHADER_MODULES.crimsonFabric,
        'crimsonFabricSurface',
        { normalStrength: 5.5, embroideryAmount: 0.88 },
      ),

      // 7. Stained Glass (15_stained_glass_detail.png): 1024x1024 hammered antique cathedral glass,
      //    stress cracks, leaded quarry cames, border grime, and backlit transmittance modulation.
      ...emissivePbrGenerator(
        'stained-glass',
        1024,
        SHADER_MODULES.stainedGlass,
        'stainedGlassSurface',
        'stainedGlassEmissive',
        { normalStrength: 8.5, grimeAmount: 0.76 },
      ),

      // 8. Candle Wax & Flame (12_candelabra_kit.png): 512x512 creamy ivory melted beeswax + warm luminous flame.
      ...emissivePbrGenerator(
        'candle',
        512,
        SHADER_MODULES.candle,
        'candleSurface',
        'candleEmissive',
        { normalStrength: 6.0, dripAmount: 0.85 },
      ),

      // 9. One planar rose disk, including its colored backlight and silver fracture lips.
      ...emissivePbrGenerator(
        'rose-kaleidoscope',
        2048,
        SHADER_MODULES.roseKaleidoscope,
        'roseKaleidoscopeSurface',
        'roseKaleidoscopeEmissive',
        { normalStrength: 9.5, moonGlowBoost: 0.36, saturation: ROSE_DEFAULT_SATURATION },
      ),

      // ---------------------------------------------------------------------
      // Standard PBR MaterialAssets (17 materials matching MATERIAL_GUIDS)
      // ---------------------------------------------------------------------

      // Matte weathered cathedral floor below the 2 cm shallow water layer (roughness 0.60..0.88 via G channel).
      // Live-adjustable via Lookdev Inspector (`floorRoughness`) to separate diffuse LightFunction from puddles.
      'material/stone-floor': pbrMaterial(TEXTURE_GUIDS.stoneFloor, SAMPLER_GUIDS.repeat, {
        metallic: 0,
        roughness: DEFAULT_LOOKDEV_STATE.floorRoughness,
        roughnessChannel: 1,
        normalScale: [1.3, 1.3],
        occlusionStrength: 0.9,
      }),

      // Dry altar dais stone floor reusing stone-floor textures (clearly lighter dry tint + roughness 0.72..0.88 via B channel).
      'material/stone-floor-dry': pbrMaterial(TEXTURE_GUIDS.stoneFloor, SAMPLER_GUIDS.repeat, {
        baseColor: [1.65, 1.6, 1.54, 1],
        metallic: 0,
        roughness: 1,
        roughnessChannel: 2,
        normalScale: [1.25, 1.25],
        occlusionStrength: 0.88,
      }),

      // Cold weathered gothic stone masonry for piers, walls, arches, and ribbed vaults (roughness 0.65..0.88).
      'material/arch-stone': pbrMaterial(TEXTURE_GUIDS.archStone, SAMPLER_GUIDS.repeat, {
        metallic: 0,
        roughness: 1,
        normalScale: [1.35, 1.35],
        occlusionStrength: 0.92,
      }),

      // Carved pointed-arch & quatrefoil gothic trim sheet for column bases, balustrades, and cornices.
      'material/arch-stone-trim': pbrMaterial(TEXTURE_GUIDS.archStoneTrim, SAMPLER_GUIDS.repeat, {
        metallic: 0,
        roughness: 1,
        normalScale: [1.45, 1.45],
        occlusionStrength: 0.92,
      }),

      // Oxidized antique bronze for clockwork gears/hands, candelabra, chair filigree, and column collars.
      'material/aged-bronze': pbrMaterial(TEXTURE_GUIDS.agedMetal, SAMPLER_GUIDS.repeat, {
        baseColor: [0.46, 0.43, 0.39, 1],
        metallic: DEFAULT_LOOKDEV_STATE.clockworkMetallic,
        roughness: DEFAULT_LOOKDEV_STATE.clockworkRoughness,
        normalScale: [1.25, 1.25],
        occlusionStrength: 0.84,
      }),

      // Neutral cold forged wrought iron variant reusing aged-metal textures.
      'material/dark-iron': pbrMaterial(TEXTURE_GUIDS.agedMetal, SAMPLER_GUIDS.repeat, {
        baseColor: [0.32, 0.35, 0.40, 1],
        metallic: 0.35,
        roughness: 0.68,
        normalScale: [1.25, 1.25],
        occlusionStrength: 0.9,
      }),

      // Zero-light-cost cool-moonlit clockwork bronze & iron (replaces a scene-wide front PointLight
      // while preserving crisp gear/hand legibility against the backlit rose window at 60 FPS).
      'material/clockwork-bronze': pbrMaterial(TEXTURE_GUIDS.agedMetal, SAMPLER_GUIDS.repeat, {
        baseColor: [0.52, 0.47, 0.40, 1],
        metallic: DEFAULT_LOOKDEV_STATE.clockworkMetallic,
        roughness: DEFAULT_LOOKDEV_STATE.clockworkRoughness,
        emissive: [0.24, 0.21, 0.17],
        emissiveIntensity: Number(((DEFAULT_LOOKDEV_STATE.clockworkFillIntensity / 28) * 0.22).toFixed(3)),
        normalScale: [1.25, 1.25],
        occlusionStrength: 0.84,
      }),

      'material/clockwork-iron': pbrMaterial(TEXTURE_GUIDS.agedMetal, SAMPLER_GUIDS.repeat, {
        baseColor: [0.34, 0.37, 0.42, 1],
        metallic: 0.35,
        roughness: 0.68,
        emissive: [0.14, 0.16, 0.20],
        emissiveIntensity: Number(((DEFAULT_LOOKDEV_STATE.clockworkFillIntensity / 28) * 0.18).toFixed(3)),
        normalScale: [1.25, 1.25],
        occlusionStrength: 0.9,
      }),

      // Dark gothic walnut/ebony carved wood for entrance doors, Boss chair frame, and broken pews.
      'material/carved-wood': pbrMaterial(TEXTURE_GUIDS.carvedWood, SAMPLER_GUIDS.repeat, {
        metallic: 0,
        roughness: 1,
        normalScale: [1.2, 1.2],
        occlusionStrength: 0.9,
      }),

      // Opaque dark blood-crimson worn velvet with faint gold-thread damask for the Boss chair cushion & backrest.
      'material/crimson-velvet': pbrMaterial(TEXTURE_GUIDS.crimsonFabric, SAMPLER_GUIDS.repeat, {
        metallic: 1,
        roughness: 1,
        normalScale: [1.15, 1.15],
        occlusionStrength: 0.86,
      }),

      // Double-sided alpha-masked tattered sanctuary banner with 8-pointed astral star emblem & frayed lower hem.
      'material/crimson-banner': pbrMaterial(TEXTURE_GUIDS.crimsonFabric, SAMPLER_GUIDS.clamp, {
        baseColor: [0.92, 0.9, 0.9, 1],
        metallic: 1,
        roughness: 1,
        normalScale: [1.15, 1.15],
        occlusionStrength: 0.86,
        alphaCutoff: 0.45,
        renderState: { cullMode: 'none' },
      }),

      // Rose window stained glass (controlled cold-gothic backlit emissive aligned with rose-window-pattern.ts).
      'material/glass-red': stainedGlassMaterial(
        TEXTURE_GUIDS.stainedGlass,
        SAMPLER_GUIDS.repeat,
        'red',
      ),
      'material/glass-blue': stainedGlassMaterial(
        TEXTURE_GUIDS.stainedGlass,
        SAMPLER_GUIDS.repeat,
        'blue',
      ),
      'material/glass-amber': stainedGlassMaterial(
        TEXTURE_GUIDS.stainedGlass,
        SAMPLER_GUIDS.repeat,
        'amber',
      ),
      'material/glass-violet': stainedGlassMaterial(
        TEXTURE_GUIDS.stainedGlass,
        SAMPLER_GUIDS.repeat,
        'violet',
      ),

      // Side lancet glass matches side-lancet-lf.wgsl's 9 x 5 quarry lattice at the mesh's native 2.4 m UV tile.
      'material/glass-lancet': backlitGlass(
        TEXTURE_GUIDS.stainedGlass,
        SAMPLER_GUIDS.repeat,
        {
          baseColor: [0.30, 0.46, 0.72, 1],
          normalScale: [1.4, 1.4],
          occlusionStrength: 0.78,
          emissive: [0.26, 0.46, 0.78],
          emissiveIntensity: DEFAULT_LOOKDEV_STATE.lancetGlassEmissive,
        },
      ),

      'material/rose-kaleidoscope-glass': backlitGlass(
        TEXTURE_GUIDS.roseKaleidoscope,
        SAMPLER_GUIDS.clamp,
        {
          baseColor: [0.94, 0.96, 1.0, 1],
          normalScale: [1.45, 1.45],
          occlusionStrength: 0.85,
          emissive: [1, 1, 1],
          emissiveIntensity: DEFAULT_LOOKDEV_STATE.roseGlassEmissive,
        },
      ),

      // Creamy ivory melted beeswax for candle pillars and wax drip cascades.
      'material/candle-wax': pbrMaterial(TEXTURE_GUIDS.candle, SAMPLER_GUIDS.repeat, {
        metallic: 0,
        roughness: 1,
        normalScale: [1.1, 1.1],
        occlusionStrength: 0.78,
      }),

      // Tamed warm HDR emissive candle flame (double-sided, alpha-blended, depthWrite off; avoids blown-out fireballs).
      'material/candle-flame': Materials.standard({
        baseColor: [0.02, 0.01, 0, 0.92],
        baseColorTexture: { texture: TEXTURE_GUIDS.candle.albedo, sampler: SAMPLER_GUIDS.repeat },
        metallic: 0,
        roughness: 1,
        emissive: [1.85, 1.15, 0.42],
        emissiveIntensity: 1,
        emissiveTexture: { texture: TEXTURE_GUIDS.candle.emissive, sampler: SAMPLER_GUIDS.repeat },
        renderState: {
          cullMode: 'none',
          depthWriteEnabled: false,
          blend: STRAIGHT_ALPHA_BLEND,
        },
        queue: TRANSPARENT_QUEUE,
      }),
    });
  },
});
