export * from './asset.js';
export * from './clipping.js';
export {
  compileMaterialColorProjection,
  linearChannelToSrgb,
  type MaterialColorParameterSchema,
  type MaterialColorSpace,
  materialValuesToLinearRuntime,
  srgbChannelToLinear,
} from './color-space.js';
export * from './deformation.js';
export {
  createMaterialError,
  type GltfMaterialUvSetMissingDetail,
  MATERIAL_PARALLAX_HINTS,
  type MaterialDerivedInterfaceMismatchDetail,
  type MaterialError,
  type MaterialErrorCode,
  type MaterialErrorDetail,
  type MaterialErrorFor,
  type MaterialGenerationVector,
  type MaterialParallaxContractInvalidDetail,
  type MaterialParameterTypeUnsupportedDetail,
  type MaterialPayloadBoundsDetail,
  type MaterialPhysicalContractInvalidDetail,
  type MaterialSurfaceAbiMismatchDetail,
  type MaterialSurfaceForbiddenInterfaceDetail,
  type MaterialSurfaceSlotMissingDetail,
  type MaterialTangentRequiredDetail,
  type MaterialTextureCoordinateInvalidDetail,
} from './errors.js';
export * from './particle-input.js';
export * from './pass-tags.js';
export type * from './program-context.js';
export * from './resolve.js';
export * from './standard-layer-plan.js';
export * from './standard-schema.js';
export * from './static-switches.js';
export * from './surface-model.js';
export { TERRAIN_MATERIAL_PARAMETERS, TERRAIN_WEIGHT_DETAIL_PARAMETERS } from './terrain-schema.js';

export { unlitMaterialParameters } from './unlit-parameters';
