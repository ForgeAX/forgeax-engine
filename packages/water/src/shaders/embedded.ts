/// <reference path="../wgsl-raw.d.ts" />
import { WATER_DEFORMATION_INPUTS } from '@forgeax/engine-types';
import fluidBakeComputeSource from './fluid/bake-compute.wgsl?raw';
import fluidBakeCoreSource from './fluid/bake-core.wgsl?raw';
import fluidBakeRasterSource from './fluid/bake-raster.wgsl?raw';
import fluidBedSamplingSource from './fluid/bed-sampling.wgsl?raw';
import fluidBuildShallowComputeSource from './fluid/build-shallow-compute.wgsl?raw';
import fluidElevationSource from './fluid/elevation.wgsl?raw';
import fluidFieldComputeExpandShaderTemplateSource from './fluid/field-compute-expand-shader-template.wgsl?raw';
import fluidFieldComputeFluidKernelFeatureSource from './fluid/field-compute-fluid-kernel-feature.wgsl?raw';
import fluidFieldEvalSource from './fluid/field-eval.wgsl?raw';
import fluidFieldRasterExpandShaderTemplateSource from './fluid/field-raster-expand-shader-template.wgsl?raw';
import fluidFieldRasterFragmentSource from './fluid/field-raster-fragment.wgsl?raw';
import fluidFieldStructSource from './fluid/field-struct.wgsl?raw';
import fluidFieldUniformsSource from './fluid/field-uniforms.wgsl?raw';
import fluidFullscreenVsSource from './fluid/fullscreen-vs.wgsl?raw';
import fluidShallowCoreSource from './fluid/shallow-core.wgsl?raw';
import fluidShallowRasterSource from './fluid/shallow-raster.wgsl?raw';
import fluidStepUniformsSource from './fluid/step-uniforms.wgsl?raw';
import oceanFftFieldSource from './ocean-fft/ocean-field.wgsl?raw';
import oceanFftHashSource from './ocean-fft/ocean-hash.wgsl?raw';
import oceanFftMulSource from './ocean-fft/ocean-mul.wgsl?raw';
import slwCausticsSource from './slw/caustics.wgsl?raw';
import slwMediumTransportSource from './slw/medium-transport.wgsl?raw';
import slwSceneSamplingSource from './slw/scene-sampling.wgsl?raw';
import slwShadingModelSource from './slw/shading-model.wgsl?raw';
import waterAdvancedSamplingSource from './water-advanced-sampling.wgsl?raw';
import waterDeformationDefaultSource from './water-deformation-default.wgsl?raw';
import waterDeformationInputSource from './water-deformation-input.wgsl?raw';
import waterFluidSource from './water-fluid.wgsl?raw';
import waterInfoComputeSource from './water-info/compute.wgsl?raw';
import waterInfoMergeCommonSource from './water-info/merge-common.wgsl?raw';
import waterInfoMergeRasterSource from './water-info/merge-raster.wgsl?raw';
import waterInfoStreamRasterSource from './water-info/stream-raster.wgsl?raw';
import waterNormalFieldSource from './water-normal-field.wgsl?raw';
import waterSurfaceSource from './water-surface.wgsl?raw';
import waterUnderwaterSource from './water-underwater.wgsl?raw';
import waterWavesSource from './water-waves.wgsl?raw';

const withoutImportPath = (moduleSource: string): string =>
  moduleSource.replace(/^\s*#define_import_path[^\n]*\n?/m, '');

export type WgslPreprocessorDefines = ReadonlySet<string> | Readonly<Record<string, boolean>>;

function isDefineEnabled(defines: WgslPreprocessorDefines, key: string): boolean {
  return defines instanceof Set
    ? defines.has(key)
    : (defines as Readonly<Record<string, boolean>>)[key] === true;
}

function evalWgslIfExpr(expr: string, defines: WgslPreprocessorDefines): boolean {
  const c = expr.trim();
  const eq = /^([A-Za-z_][A-Za-z0-9_]*)\s*(==|!=)\s*(true|false|1|0)$/.exec(c);
  if (eq !== null) {
    const same = isDefineEnabled(defines, eq[1] ?? '') === (eq[3] === 'true' || eq[3] === '1');
    return eq[2] === '==' ? same : !same;
  }
  return c.startsWith('!')
    ? !isDefineEnabled(defines, c.slice(1).trim())
    : isDefineEnabled(defines, c);
}

/**
 * Unified WGSL conditional preprocessor supporting `#if EXPR == true/false/1/0`, `#if !EXPR`,
 * `#elif`, `#ifdef`, `#ifndef`, `#else`, `#endif`, `#define_import_path` stripping, and optional
 * `#import` / `#pragma` stripping (`stripImportsAndPragmas = true` by default).
 */
interface WgslBranchFrame {
  parentActive: boolean;
  branchTaken: boolean;
  active: boolean;
}

function stepWgslDirective(
  trimmed: string,
  stack: WgslBranchFrame[],
  parentActive: boolean,
  defines: WgslPreprocessorDefines,
): boolean {
  if (
    trimmed.startsWith('#ifdef ') ||
    trimmed.startsWith('#ifndef ') ||
    trimmed.startsWith('#if ')
  ) {
    const raw = trimmed.startsWith('#ifdef ')
      ? isDefineEnabled(defines, trimmed.slice(7).trim())
      : trimmed.startsWith('#ifndef ')
        ? !isDefineEnabled(defines, trimmed.slice(8).trim())
        : evalWgslIfExpr(trimmed.slice(4), defines);
    const cond = parentActive && raw;
    stack.push({ parentActive, branchTaken: cond, active: cond });
    return true;
  }
  const top = stack[stack.length - 1];
  if (trimmed.startsWith('#elif ')) {
    if (top) {
      const cond =
        top.parentActive && !top.branchTaken && evalWgslIfExpr(trimmed.slice(6), defines);
      top.active = cond;
      if (cond) top.branchTaken = true;
    }
    return true;
  }
  if (trimmed === '#else' || trimmed.startsWith('#else ')) {
    if (top) {
      top.active = top.parentActive && !top.branchTaken;
      top.branchTaken = true;
    }
    return true;
  }
  if (trimmed === '#endif' || trimmed.startsWith('#endif ')) {
    stack.pop();
    return true;
  }
  return false;
}

export function preprocessWaterWgslModule(
  source: string,
  defines: WgslPreprocessorDefines,
  stripImportsAndPragmas = true,
): string {
  const out: string[] = [];
  const stack: WgslBranchFrame[] = [];

  for (const line of source.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('#define_import_path')) continue;
    if (stripImportsAndPragmas && (trimmed.startsWith('#import') || trimmed.startsWith('#pragma')))
      continue;
    const active = stack.length === 0 ? true : (stack[stack.length - 1]?.active ?? true);
    if (stepWgslDirective(trimmed, stack, active, defines)) continue;
    if (active) out.push(line);
  }
  return out.join('\n');
}

/** Single-source authoritative Water waves module (`water-waves.wgsl`, ABI-3 #1). */
export const WATER_WAVES_WGSL: string = withoutImportPath(waterWavesSource);

/** Single-source authoritative Water default deformation module (`water-deformation-default.wgsl`, ABI-3 #2). */
export const WATER_DEFORMATION_DEFAULT_WGSL: string = withoutImportPath(
  waterDeformationDefaultSource,
);

/** Single-source authoritative Water deformation input helper (`water-deformation-input.wgsl`, ABI-3 #3). */
export const WATER_DEFORMATION_INPUT_WGSL: string = withoutImportPath(waterDeformationInputSource);

/** Single-source authoritative Water surface module (`water-surface.wgsl`, ABI-3 #4). */
export const WATER_SURFACE_WGSL: string = withoutImportPath(waterSurfaceSource);

/** Single-source authoritative Water fluid sampling module (`water-fluid.wgsl`, ABI-3 #5). */
export const WATER_FLUID_RAW_WGSL: string = withoutImportPath(waterFluidSource);

/** Single-source authoritative WaterAdvanced sampling module (`water-advanced-sampling.wgsl`, ABI-3 #6). */
export const WATER_ADVANCED_SAMPLING_RAW_WGSL: string = withoutImportPath(
  waterAdvancedSamplingSource,
);

/** Single-Layer Water scene depth/backdrop sampling module (`slw/scene-sampling.wgsl`). */
export const WATER_SLW_SCENE_SAMPLING_RAW_WGSL: string = withoutImportPath(slwSceneSamplingSource);

/** Single-Layer Water participating media transport, refraction, and planar reflection helpers (`slw/medium-transport.wgsl`). */
export const WATER_SLW_MEDIUM_TRANSPORT_RAW_WGSL: string =
  withoutImportPath(slwMediumTransportSource);

/** Single-Layer Water procedural seabed caustics module (`slw/caustics.wgsl`). */
export const WATER_SLW_CAUSTICS_RAW_WGSL: string = withoutImportPath(slwCausticsSource);

/** Single-Layer Water macro-driven 4-BGL ShadingModel implementation (`slw/shading-model.wgsl`). */
export const WATER_SLW_SHADING_MODEL_RAW_WGSL: string = withoutImportPath(slwShadingModelSource);

/** Single-source authoritative Underwater Post-Process WGSL (1x `texture_depth_2d`, ABI-3 #7). */
export const WATER_UNDERWATER_WGSL: string = preprocessWaterWgslModule(
  waterUnderwaterSource,
  new Set(),
  false,
);

/** Single-source authoritative Underwater Post-Process WGSL (4x `texture_depth_multisampled_2d`, ABI-3 #7). */
export const WATER_UNDERWATER_MSAA_WGSL: string = preprocessWaterWgslModule(
  waterUnderwaterSource,
  new Set(['WATER_UNDERWATER_MSAA_DEPTH']),
  false,
);

/**
 * Single-source authoritative procedural water detail normal/flow/foam/noise generator (`water-normal-field.wgsl`).
 * Stripped of `#define_import_path` so runtime procedural bakers compile directly through `embedded.ts`
 * without violating `check-runtime-boundaries.mjs`.
 */
export const WATER_NORMAL_FIELD_WGSL: string = withoutImportPath(waterNormalFieldSource);

/** Single-source authoritative Water deformation V1 ABI structs. */
export const WATER_DEFORMATION_V1_ABI_WGSL: string = `struct WaterDeformationInput {
  ${WATER_DEFORMATION_INPUTS.map((field) => `${field.name}: ${field.type},`).join('\n  ')}
};
struct WaterDeformationOutput {
  currentPositionM: vec3<f32>,
  previousPositionM: vec3<f32>,
  currentNormalYUp: vec3<f32>,
  previousNormalYUp: vec3<f32>,
  waterMask: f32,
  bodyRenderIndex: u32,
};`;

/** Authoritative Water plugin render-graph & procedural WGSL assets (WaterInfo, ShallowWater Fluid, OceanFFT, NormalField). */
export const WATER_RENDER_WGSL_ASSETS = Object.freeze({
  'fluid/bake-compute': fluidBakeComputeSource,
  'fluid/bake-core': fluidBakeCoreSource,
  'fluid/bake-raster': fluidBakeRasterSource,
  'fluid/bed-sampling': fluidBedSamplingSource,
  'fluid/build-shallow-compute': fluidBuildShallowComputeSource,
  'fluid/elevation': fluidElevationSource,
  'fluid/field-compute-expand-shader-template': fluidFieldComputeExpandShaderTemplateSource,
  'fluid/field-compute-fluid-kernel-feature': fluidFieldComputeFluidKernelFeatureSource,
  'fluid/field-eval': fluidFieldEvalSource,
  'fluid/field-raster-expand-shader-template': fluidFieldRasterExpandShaderTemplateSource,
  'fluid/field-raster-fragment': fluidFieldRasterFragmentSource,
  'fluid/field-struct': fluidFieldStructSource,
  'fluid/field-uniforms': fluidFieldUniformsSource,
  'fluid/fullscreen-vs': fluidFullscreenVsSource,
  'fluid/shallow-core': fluidShallowCoreSource,
  'fluid/shallow-raster': fluidShallowRasterSource,
  'fluid/step-uniforms': fluidStepUniformsSource,
  'ocean-fft/ocean-field': oceanFftFieldSource,
  'ocean-fft/ocean-hash': oceanFftHashSource,
  'ocean-fft/ocean-mul': oceanFftMulSource,
  'water-info/compute': waterInfoComputeSource,
  'water-info/merge-common': waterInfoMergeCommonSource,
  'water-info/merge-raster': waterInfoMergeRasterSource,
  'water-info/stream-raster': waterInfoStreamRasterSource,
  'water-normal-field': WATER_NORMAL_FIELD_WGSL,
} as const);
