import {
  LF_MATERIAL_KEYS,
  LF_MATERIAL_PACKAGE_ID,
} from '@forgeax-assets/light-function-materials/references';
import { definePack } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import { type MaterialRootAsset, ok } from '@forgeax/engine/types';
import {
  LF_MEDIA_REFS,
  LF_SAMPLER_REFS,
  LF_TEXTURE_REFS,
} from '../shared/asset-refs.ts';

function corridorFlickerMaterial(
  curveRowV: number,
  curveSpeed: number,
  tint: readonly [number, number, number],
): MaterialRootAsset {
  return Materials.lightFunction({
    module: 'courtyard::lf_corridor_flicker',
    parameters: [
      { name: 'curveRowV', type: 'f32', default: 0.125 },
      { name: 'curveSpeed', type: 'f32', default: 0.28 },
      { name: 'tint', type: 'vec3', default: [1.0, 0.92, 0.78] },
      { name: 'curveLut', type: 'texture' },
    ],
    values: {
      curveRowV,
      curveSpeed,
      tint: [tint[0], tint[1], tint[2]],
      curveLut: { texture: LF_TEXTURE_REFS.curveLut, sampler: LF_SAMPLER_REFS.curveLut },
    },
  });
}

function stressPatternMaterial(spokes: number, huePhase: number): MaterialRootAsset {
  return Materials.lightFunction({
    module: 'courtyard::lf_stress_pattern',
    parameters: [
      { name: 'spokes', type: 'f32', default: 6.0 },
      { name: 'huePhase', type: 'f32', default: 0.0 },
    ],
    values: {
      spokes,
      huePhase,
    },
  });
}

function buildFlatLightFunctionMaterials(): Record<string, MaterialRootAsset> {
  const stressVariants: Record<string, MaterialRootAsset> = {};
  for (const [i, key] of LF_MATERIAL_KEYS.stressMics.entries()) {
    stressVariants[key] = stressPatternMaterial(4 + (i % 7) * 2, i * 0.6283185);
  }

  return {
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
    [LF_MATERIAL_KEYS.corridorFlickerRoot]: corridorFlickerMaterial(0.125, 0.28, [1.0, 0.92, 0.78]),
    [LF_MATERIAL_KEYS.corridorFlickerMic]: corridorFlickerMaterial(0.125, 0.32, [1.0, 0.86, 0.62]),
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
    [LF_MATERIAL_KEYS.stressRoot]: stressPatternMaterial(6.0, 0.0),
    ...stressVariants,
  };
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: LF_MATERIAL_PACKAGE_ID,
  name: 'Light Function / Materials',
  build: () => ok(buildFlatLightFunctionMaterials()),
});
