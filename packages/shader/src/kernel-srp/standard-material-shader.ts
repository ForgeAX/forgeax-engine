import { linkForwardPass, type SceneShaderSource } from '../kernel/forward-pass-variant.js';
import {
  type AnalyzedSurfaceV1Module,
  analyzeSurfaceV1Module,
} from '../kernel/standard-material-lobes-wgsl.js';
import {
  buildWaveEVertexBufferLayouts,
  resolveStandardMaterialPassEntryPoints,
  synthesizeStandardMaterialPass,
} from '../kernel/standard-material-wgsl.js';
import type { StandardMaterialProgramKey } from './standard-material-contract.js';
import {
  collectExtendedMapSlotsFromMaterialInput,
  computeMaterialRenderStateBits,
  deriveStandardMaterialProgramKey,
  type ExtendedCustomMaterialLayoutEntry,
  MaterialResourceBudgetError,
  packWaveETier1MaterialParams,
  type ResolvedMaterialGroup1Plan,
  resolveCompanionPassList,
  resolveMaterialGroup1Plan,
  resolvePassLayoutFamilyId,
  resolveWaveETier1CustomBindings,
  type StandardMaterialShaderBuildInput,
  type StandardMaterialShaderPass,
  WAVE_E_TIER1_SCALAR_FLOATS,
} from './standard-material-shader-layout.js';

export {
  type AnalyzedSurfaceV1Module,
  analyzeSurfaceV1Module,
  collectExtendedMapSlotsFromMaterialInput,
  computeMaterialRenderStateBits,
  deriveStandardMaterialProgramKey,
  type ExtendedCustomMaterialLayoutEntry,
  MaterialResourceBudgetError,
  packWaveETier1MaterialParams,
  type ResolvedMaterialGroup1Plan,
  resolveMaterialGroup1Plan,
  resolveWaveETier1CustomBindings,
  type StandardMaterialShaderBuildInput,
  type StandardMaterialShaderPass,
  WAVE_E_TIER1_SCALAR_FLOATS,
};

export interface BuiltStandardMaterial4BglProgram {
  readonly source: SceneShaderSource;
  readonly wgsl: string;
  readonly tier: 0 | 1;
  readonly pass: StandardMaterialShaderPass;
  readonly programKey: StandardMaterialProgramKey;
  readonly layoutFamilyId: number;
  readonly customMaterialLayout: readonly ExtendedCustomMaterialLayoutEntry[];
  readonly kernelCustomMaterialLayout: readonly ExtendedCustomMaterialLayoutEntry[];
  readonly activeSlots: readonly number[];
  readonly extraVec4Count: number;
  readonly totalUboFloats: number;
  readonly fragmentTextureCount: number;
  readonly fragmentSamplerCount: number;
  readonly vertexEntryPoint: string;
  readonly fragmentEntryPoint: string;
  readonly requiresMaskedPrepass: boolean;
  readonly companionPasses: readonly StandardMaterialShaderPass[];
  readonly vertexBufferLayouts: readonly GPUVertexBufferLayout[];
}

export function buildStandardMaterial4BglWgsl(
  input: StandardMaterialShaderBuildInput,
): BuiltStandardMaterial4BglProgram {
  const key = deriveStandardMaterialProgramKey(input);
  const plan = resolveMaterialGroup1Plan(input, key);
  const pass = input.pass ?? 'forward';
  const surface = analyzeSurfaceV1Module(
    input.surfaceModuleWgsl,
    key.shadingModel,
    input.surfaceSwitches,
    pass === 'shadow-caster' ? 'shadow' : 'scene',
  );
  const { vs: vertexEntryPoint, fs: fragmentEntryPoint } = resolveStandardMaterialPassEntryPoints(
    pass,
    key.skinned,
  );
  const { requiresMaskedPrepass, companionPasses } = resolveCompanionPassList(
    input,
    key,
    surface.hasDeformVertex,
    surface.hasFinishSurface,
  );
  const source = synthesizeStandardMaterialPass(
    pass,
    input,
    key,
    plan,
    surface,
    vertexEntryPoint,
    fragmentEntryPoint,
  );

  return {
    source,
    get wgsl() {
      return linkForwardPass(source, false).code;
    },
    tier: plan.tierIndex,
    pass,
    programKey: key,
    layoutFamilyId: resolvePassLayoutFamilyId(pass),
    customMaterialLayout: plan.customMaterialLayout,
    kernelCustomMaterialLayout: plan.kernelCustomMaterialLayout,
    activeSlots: plan.activeSlots,
    extraVec4Count: Math.max(0, Math.ceil((plan.totalUboFloats - 80) / 4)),
    totalUboFloats: plan.totalUboFloats,
    fragmentTextureCount: plan.fragmentTextureCount,
    fragmentSamplerCount: plan.fragmentSamplerCount,
    vertexEntryPoint,
    fragmentEntryPoint,
    requiresMaskedPrepass,
    companionPasses,
    vertexBufferLayouts: buildWaveEVertexBufferLayouts(key),
  };
}

export function buildStandardMaterialCompanionPrograms(
  input: StandardMaterialShaderBuildInput,
): ReadonlyMap<StandardMaterialShaderPass, BuiltStandardMaterial4BglProgram> {
  const primary = buildStandardMaterial4BglWgsl({ ...input, pass: 'forward' });
  const map = new Map<StandardMaterialShaderPass, BuiltStandardMaterial4BglProgram>([
    ['forward', primary],
  ]);
  for (const pass of primary.companionPasses) {
    map.set(pass, buildStandardMaterial4BglWgsl({ ...input, pass }));
  }
  return map;
}
