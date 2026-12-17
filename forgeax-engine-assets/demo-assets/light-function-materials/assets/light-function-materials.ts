import { AssetGuid } from '@forgeax/engine/pack/guid';
import { definePackageId } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import type {
  AssetGuid as AssetGuidType,
  MaterialAsset,
  MaterialChildAsset,
} from '@forgeax/engine/types';
import { LF_MATERIAL_KEYS, LF_MATERIAL_REFS } from './identity.ts';

function parseExternalGuid(guid: string): AssetGuidType {
  const parsed = AssetGuid.parse(guid);
  if (!parsed.ok) {
    throw new Error(`Invalid external AssetGuid: ${guid}`);
  }
  return parsed.value;
}

// Deterministic GUID references to assets published by `@forgeax-assets/light-function`.
const LF_TEXTURES_PACKAGE_ID = definePackageId('019fc100-1100-7000-8000-000000000000');

const LF_SAMPLER_REFS = Object.freeze({
  clampLinear: AssetGuid.derive(LF_TEXTURES_PACKAGE_ID, 'sampler/lf-clamp-linear'),
  repeatLinear: AssetGuid.derive(LF_TEXTURES_PACKAGE_ID, 'sampler/lf-repeat-linear'),
  curveLut: AssetGuid.derive(LF_TEXTURES_PACKAGE_ID, 'sampler/lf-curve-lut'),
});

const LF_MEDIA_REFS = Object.freeze({
  sanhuLogo: parseExternalGuid('019fc100-7000-7000-8000-000000000001'),
  wallWebm: parseExternalGuid('019fc100-7000-7000-8000-000000000004'),
});

const LF_TEXTURE_REFS = Object.freeze({
  radialFan: AssetGuid.derive(LF_TEXTURES_PACKAGE_ID, 'gpu-texture/lf-radial-fan/pattern'),
  clouds: AssetGuid.derive(LF_TEXTURES_PACKAGE_ID, 'gpu-texture/lf-clouds/density'),
  blinds: AssetGuid.derive(LF_TEXTURES_PACKAGE_ID, 'gpu-texture/lf-blinds/pattern'),
  orthogonalGrid: AssetGuid.derive(LF_TEXTURES_PACKAGE_ID, 'gpu-texture/lf-orthogonal-grid/pattern'),
  cubeLantern: AssetGuid.derive(LF_TEXTURES_PACKAGE_ID, 'gpu-texture/lf-cube-lantern/cube'),
  curveLut: AssetGuid.derive(LF_TEXTURES_PACKAGE_ID, 'gpu-texture/lf-curve-lut/lut'),
  noise3d: AssetGuid.derive(LF_TEXTURES_PACKAGE_ID, 'gpu-texture/lf-noise-3d/volume'),
});

/**
 * All 10 daily Light Function showcase materials (+ parent root for corridor MIC)
 * and 10 unique MaterialChildAsset instances for the +10 over-slot eviction stress test.
 *
 * Slot allocation mapping (4x4 = 16 slots; slot 0 = built-in white sentinel):
 *   Slot 1:  M_LF_MoonClouds        (L_D1 DirectionalLight — highest priority)
 *   Slot 2:  M_LF_RadialFan         (L_A1 Pool SpotLight)
 *   Slot 3:  M_LF_VideoWall         (L_A2 Brick Wall SpotLight — VideoAsset / Dawn 4x4 sheet)
 *   Slot 4:  M_LF_SanhuLogo         (L_A3 Wood Deck SpotLight — static clamp logo)
 *   Slot 5:  M_LF_CubeLantern       (L_B1 Pavilion PointLight — native TextureCube)
 *   Slot 6:  M_LF_RectBlinds        (L_C1 Gallery RectAreaLight)
 *   Slot 7:  M_LF_RT2DRipple        (L_C2 Gallery SpotLight — dynamic offscreen RT2D)
 *   Slot 8:  M_LF_VolumeNoise3D     (L_C3 Alcove PointLight — 32^3 Texture3D HDR > 1.0)
 *   Slot 9:  MIC_LF_CorridorFlicker (L_E1..L_E6 — 6 sconces deduplicated to 1 slot)
 *   Slot 10: M_LF_OrthogonalGrid    (L_E7 Orthogonal Pedestal — IES x Cookie x LF)
 *   Slots 11..15: free until +10 stress test activates unique stress MICs -> eviction.
 */
export function buildLightFunctionMaterials(): Record<string, MaterialAsset> {
  const stressChildren: Record<string, MaterialChildAsset> = {};
  for (let i = 0; i < LF_MATERIAL_KEYS.stressMics.length; i += 1) {
    const key = LF_MATERIAL_KEYS.stressMics[i]!;
    stressChildren[key] = {
      kind: 'material',
      parent: LF_MATERIAL_REFS.stressRoot,
      values: {
        spokes: 4 + (i % 7) * 2,
        huePhase: i * 0.6283185,
      },
    };
  }

  return {
    // Slot 1: L_D1 — Dual-layer drifting moonlight clouds
    [LF_MATERIAL_KEYS.moonClouds]: Materials.lightFunction({
      module: 'courtyard::lf_moon_clouds',
      parameters: [
        { name: 'driftSpeed', type: 'f32', default: 1.0 },
        { name: 'minBrightness', type: 'f32', default: 0.28 },
        { name: 'cloudTex', type: 'texture' },
      ],
      values: {
        driftSpeed: 1.0,
        minBrightness: 0.28,
        cloudTex: { texture: LF_TEXTURE_REFS.clouds, sampler: LF_SAMPLER_REFS.repeatLinear },
      },
    }),

    // Slot 2: L_A1 — Rotating dual-ring fan blades gobo
    [LF_MATERIAL_KEYS.radialFan]: Materials.lightFunction({
      module: 'courtyard::lf_radial_fan',
      parameters: [
        { name: 'spinSpeed', type: 'f32', default: 0.55 },
        { name: 'tint', type: 'vec3', default: [1.0, 1.0, 1.0] },
        { name: 'fanTex', type: 'texture' },
      ],
      values: {
        spinSpeed: 0.55,
        tint: [1.0, 1.0, 1.0],
        fanTex: { texture: LF_TEXTURE_REFS.radialFan, sampler: LF_SAMPLER_REFS.clampLinear },
      },
    }),

    // Slot 3: L_A2 — Live Browser VideoAsset projection on relief brick wall (`wall-projection.webm`)
    [LF_MATERIAL_KEYS.videoWall]: Materials.lightFunction({
      module: 'courtyard::lf_video_wall',
      parameters: [
        { name: 'gain', type: 'f32', default: 1.18 },
        { name: 'videoTex', type: 'texture' },
      ],
      values: {
        gain: 1.18,
        videoTex: { texture: LF_MEDIA_REFS.wallWebm, sampler: LF_SAMPLER_REFS.clampLinear },
      },
    }),

    // Slot 4: L_A3 — Crisp static Sanhu/ForgeAX logo (uvMode='clamp')
    [LF_MATERIAL_KEYS.sanhuLogo]: Materials.lightFunction({
      module: 'courtyard::lf_sanhu_logo',
      parameters: [
        { name: 'gain', type: 'f32', default: 1.08 },
        { name: 'logoTex', type: 'texture' },
      ],
      values: {
        gain: 1.08,
        logoTex: { texture: LF_MEDIA_REFS.sanhuLogo, sampler: LF_SAMPLER_REFS.clampLinear },
      },
    }),

    // Slot 5: L_B1 — 360-deg stained-glass lantern native TextureCube
    [LF_MATERIAL_KEYS.cubeLantern]: Materials.lightFunction({
      module: 'courtyard::lf_cube_lantern',
      parameters: [
        { name: 'spinSpeed', type: 'f32', default: 0.28 },
        { name: 'gain', type: 'f32', default: 1.25 },
        { name: 'lanternCube', type: 'texture_cube' },
      ],
      values: {
        spinSpeed: 0.28,
        gain: 1.25,
        lanternCube: { texture: LF_TEXTURE_REFS.cubeLantern, sampler: LF_SAMPLER_REFS.clampLinear },
      },
    }),

    // Slot 6: L_C1 — Animated stained Venetian blinds for East Window RectAreaLight
    [LF_MATERIAL_KEYS.rectBlinds]: Materials.lightFunction({
      module: 'courtyard::lf_rect_blinds',
      parameters: [
        { name: 'scanSpeed', type: 'f32', default: 1.4 },
        { name: 'blindsTex', type: 'texture' },
      ],
      values: {
        scanSpeed: 1.4,
        blindsTex: { texture: LF_TEXTURE_REFS.blinds, sampler: LF_SAMPLER_REFS.clampLinear },
      },
    }),

    // Slot 7: L_C2 — Dynamic offscreen RT2D ripple projection
    // Pack persists a valid fallback GUID; runtime engine plugin binds renderFeatureTextureSource('rt2d-ripple').
    [LF_MATERIAL_KEYS.rt2dRipple]: Materials.lightFunction({
      module: 'courtyard::lf_rt2d_ripple',
      parameters: [
        { name: 'gain', type: 'f32', default: 1.15 },
        { name: 'rippleTex', type: 'texture' },
      ],
      values: {
        gain: 1.15,
        rippleTex: {
          texture: LF_TEXTURE_REFS.radialFan,
          sampler: LF_SAMPLER_REFS.clampLinear,
        },
      },
    }),

    // Slot 8: L_C3 — 32^3 3D Volumetric Noise Aurora with HDR > 1.0 peak
    [LF_MATERIAL_KEYS.volumeNoise3d]: Materials.lightFunction({
      module: 'courtyard::lf_volume_noise_3d',
      parameters: [
        { name: 'flowSpeed', type: 'f32', default: 0.85 },
        { name: 'hdrBoost', type: 'f32', default: 2.6 },
        { name: 'noise3dTex', type: 'texture_3d' },
      ],
      values: {
        flowSpeed: 0.85,
        hdrBoost: 2.6,
        noise3dTex: { texture: LF_TEXTURE_REFS.noise3d, sampler: LF_SAMPLER_REFS.repeatLinear },
      },
    }),

    // Slot 9 (Root + Shared MIC): L_E1..L_E6 — 6 corridor sconces share ONE MIC -> 1 Atlas slot!
    [LF_MATERIAL_KEYS.corridorFlickerRoot]: Materials.lightFunction({
      module: 'courtyard::lf_corridor_flicker',
      parameters: [
        { name: 'curveRowV', type: 'f32', default: 0.125 },
        { name: 'curveSpeed', type: 'f32', default: 0.28 },
        { name: 'tint', type: 'vec3', default: [1.0, 0.92, 0.78] },
        { name: 'curveLut', type: 'texture' },
      ],
      values: {
        curveRowV: 0.125,
        curveSpeed: 0.28,
        tint: [1.0, 0.92, 0.78],
        curveLut: { texture: LF_TEXTURE_REFS.curveLut, sampler: LF_SAMPLER_REFS.curveLut },
      },
    }),

    [LF_MATERIAL_KEYS.corridorFlickerMic]: {
      kind: 'material',
      parent: LF_MATERIAL_REFS.corridorFlickerRoot,
      values: {
        // Row 0 = warm candle flicker (center of row 0 in 256x4 LUT is v = 0.5 / 4 = 0.125)
        curveRowV: 0.125,
        curveSpeed: 0.32,
        tint: [1.0, 0.86, 0.62],
      },
    } satisfies MaterialChildAsset,

    // Slot 10: L_E7 — Orthogonal stack (IES x Cookie x LightFunction x Shadow)
    [LF_MATERIAL_KEYS.orthogonalGrid]: Materials.lightFunction({
      module: 'courtyard::lf_orthogonal_grid',
      parameters: [
        { name: 'spinSpeed', type: 'f32', default: 0.35 },
        { name: 'tint', type: 'vec3', default: [1.0, 0.95, 0.86] },
        { name: 'gridTex', type: 'texture' },
      ],
      values: {
        spinSpeed: 0.35,
        tint: [1.0, 0.95, 0.86],
        gridTex: { texture: LF_TEXTURE_REFS.orthogonalGrid, sampler: LF_SAMPLER_REFS.clampLinear },
      },
    }),

    // Over-slot (+10) eviction stress test root + 10 unique MaterialChildAssets
    [LF_MATERIAL_KEYS.stressRoot]: Materials.lightFunction({
      module: 'courtyard::lf_stress_pattern',
      parameters: [
        { name: 'spokes', type: 'f32', default: 6.0 },
        { name: 'huePhase', type: 'f32', default: 0.0 },
      ],
      values: {
        spokes: 6.0,
        huePhase: 0.0,
      },
    }),

    ...stressChildren,
  };
}
