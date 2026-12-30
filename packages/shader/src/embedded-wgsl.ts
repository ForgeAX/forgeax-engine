// Pure re-export barrel over per-feature modules in `./embedded/*` (zero top-level computation).
export * from './embedded/auto-exposure.js';
export * from './embedded/barrel-distortion.js';
export * from './embedded/bloom.js';
export * from './embedded/capsule-shadow.js';
export * from './embedded/cloud.js';
export * from './embedded/core.js';
export * from './embedded/decal.js';
export * from './embedded/dof.js';
export * from './embedded/editor-assistance.js';
export * from './embedded/gtao.js';
export {
  type ComposeWgslOptions,
  composeWgslModules,
  preprocessWgsl,
  preprocessWgslDefines,
  type SurfaceV1PreambleSwitches,
  stripShaderDirectives,
  type WgslDefines,
} from './embedded/helpers.js';
export * from './embedded/hzb-occlusion.js';
export * from './embedded/ibl-pmrem.js';
export * from './embedded/light-shafts.js';
export * from './embedded/morph.js';
export * from './embedded/oit.js';
export * from './embedded/planar.js';
export * from './embedded/points-lines.js';
export * from './embedded/sky.js';
export * from './embedded/smaa.js';
export * from './embedded/stereo.js';
export * from './embedded/volumetric-fog.js';
export * from './embedded/water.js';
export {
  buildStandardOutputV2KernelWgsl,
  createNeutralStandardOutputCandidateBytes,
  packStandardOutputCandidate,
  STANDARD_OUTPUT_CANDIDATE_BYTE_SIZE,
  STANDARD_OUTPUT_CANDIDATE_FLOATS,
  STANDARD_OUTPUT_NEUTRAL_CANDIDATE,
  STANDARD_OUTPUT_V2_DITHER_POLICY,
  STANDARD_OUTPUT_V2_ENTRY_POINTS,
  STANDARD_OUTPUT_V2_GAMUT,
  STANDARD_OUTPUT_V2_PARAMS_FLOATS,
  STANDARD_OUTPUT_V2_WGSL,
  type StandardOutputV2EntryPoint,
  type StandardOutputV2KernelOptions,
  type StandardOutputV2StageSelection,
  selectStandardOutputV2EntryPoint,
} from './standard-output-source.js';
