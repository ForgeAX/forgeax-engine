// @forgeax/engine-shader-compiler — package entrypoint.

// === re-exports =====================================================================

export {
  type CookedMaterialRecord,
  collectMaterialCookRefs,
  createMaterialArtifactDigest,
  type MaterialCookArtifact,
  type MaterialCookReceipt,
  type MaterialCookRefs,
} from '@forgeax/engine-pack/material-cook';
export type { ParamSchemaEntry } from '@forgeax/engine-types';
export { type ResolvedMaterial, resolveMaterialAsset } from '@forgeax/engine-types';
export { checkBindGroupOverflow, compareMaterialBindings } from './compare-param-schema.js';
export {
  type CompileOptions,
  type CompileResult,
  compileShader,
  reachableShaderImportIds,
} from './compile.js';
export { getShaderCompilerFingerprint } from './compiler-fingerprint.js';
export { projectShaderConditionals } from './conditionals.js';
export {
  type EngineShaderSource,
  engineMaterialArtifactReceipt,
  engineMaterialForwardFog,
  engineMaterialParamSchema,
  engineShaderDefines,
  engineShaderSourceImports,
  filterImportsByDefines,
  type PreparedEngineShaderSource,
  prepareEngineShaderSource,
  resolveImportModuleId,
  SURFACE_SLOT_MODULE,
} from './engine-program.js';
export {
  compileFailed,
  err,
  initFailed,
  manifestMalformed,
  ok,
  type Result,
  type ResultErr,
  type ResultOk,
  ShaderError,
  type ShaderErrorCode,
  type ShaderErrorDetail,
  shaderNotFound,
} from './errors.js';
export {
  type ComposedMaterial,
  composeLightFunctionSource,
  composeMaterial,
  composeSurfaceSource,
  digestMaterialSourceClosure,
  type MaterialComposeCompiler,
  type MaterialComposedSource,
  type PreparedStandardSource,
  prepareStandardSource,
  type SurfaceComposition,
  type SurfaceCompositionRequest,
  type SurfaceCompositionStage,
  waterDeformationAbiSource,
} from './material/compose.js';
export {
  type CookedLightFunctionMaterial,
  compileLightFunctionMaterial,
  cookLightFunctionMaterial,
  cookMaterialAsset,
  type GeneratedMaterialParameterProjection,
  generateParameterModule,
  type LightFunctionBakeVariant,
  type LightFunctionCookRequest,
  type MaterialCookError,
  type MaterialCookedAsset,
  type MaterialCookedPass,
  type MaterialCookRequest,
  materialVertexInputs,
} from './material/cook.js';
export * from './material/dynamic-input.js';
export {
  LIGHT_FUNCTION_ABI_MODULE,
  LIGHT_FUNCTION_BAKE_FORMAT_DEFINES,
  LIGHT_FUNCTION_BAKE_PASS_PREFIX,
  LIGHT_FUNCTION_FRAGMENT_ENTRY,
  LIGHT_FUNCTION_INPUT_FIELDS,
  LIGHT_FUNCTION_SCREEN_PASS_NAME,
  LIGHT_FUNCTION_SCREEN_TEMPLATE_MODULE,
  LIGHT_FUNCTION_SLOT,
  LIGHT_FUNCTION_TEMPLATE_MODULE,
  LIGHT_FUNCTION_VERTEX_ENTRY,
  type LightFunctionContract,
  type LightFunctionContractError,
  type LightFunctionContractRequest,
  type LightFunctionDynamicReflection,
  lightFunctionAbiSource,
  lightFunctionBakePassName,
  lightFunctionSourceReadsFrameTime,
  reflectLightFunctionDynamic,
  validateLightFunctionDependency,
  validateLightFunctionSource,
} from './material/light-function-contract.js';
export {
  type LoweredStandardContract,
  lowerStandardContract,
  lowerStandardPhysicalBindings,
  standardMaterialDefines,
} from './material/lower-standard-contract.js';
export * from './material/pack-cooker.js';
export {
  characterizeMaterialWgslProfile,
  MATERIAL_WGSL_PROFILE,
  MATERIAL_WGSL_PROFILE_CAPABILITIES,
  type MaterialProfileError,
  type MaterialWgslProfileCapability,
  type MaterialWgslProfileFeature,
  validateMaterialWgslSource,
} from './material/profile.js';
export {
  type CookedRayMaterial,
  cookRayMaterial,
  type RayMaterialCookRequest,
} from './material/ray-material.js';
export { validateMaterialProgramBindings } from './material/resource-contract.js';
export { lowerSceneMaterialAddresses } from './material/scene-material-address.js';
export * from './material/source-catalog.js';
export * from './material/specialization-key.js';
export {
  SINGLE_LAYER_MEDIUM_SURFACE_MODULE,
  type SurfaceContract,
  type SurfaceContractRequest,
  validateSurfaceSource,
} from './material/surface-contract.js';
export { terrainProgramSource } from './material/terrain-program.js';
export {
  lowerMaterialVariantContext,
  type MaterialVariantContext,
} from './material/variant-context.js';
export { createShaderProgramCompiler } from './program-compiler.js';
export { prepareShaderProgramCompiler } from './program-template.js';
export {
  compareDerivedMaterialInterface,
  type ParsedReflection,
  parseReflection,
} from './reflection.js';
export { stockShaderVariants } from './stock-shader-families.js';
export { createTextureGeneratorPackCooker } from './texture-generator-cooker.js';

import { definePlugin, type Plugin } from '@forgeax/engine-plugin/core';

/** Descriptor plugin for the WGSL/material shader compiler service. */
export function shaderCompilerPlugin(): Plugin {
  return definePlugin(
    {
      id: 'forgeax.shader-compiler',
      displayName: 'Shader Compiler',
      realm: 'shared',
      origin: 'engine',
      summary:
        'Build-time and optional runtime WGSL composition, reflection, and material cooking.',
    },
    {
      name: 'shader-compiler',
      apply() {
        // Compiler initializes lazily when an un-cooked shader or template is requested.
      },
    },
  );
}
