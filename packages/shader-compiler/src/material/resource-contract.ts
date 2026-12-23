import {
  type BindGroupLayoutDescriptor,
  err,
  isPostProcessBinding,
  MATERIAL_POST_PROCESS_SCENE_INPUTS,
  type MaterialProgram,
  type MaterialProgramSystemInputs,
  ok,
  type Result,
} from '@forgeax/engine-types';
import { ShaderError } from '../errors.js';
import type { MaterialSourceCatalog } from './source-catalog.js';

const TRUSTED_WATER_SYSTEM_MODULES = [
  'forgeax_material::water_waves',
  'forgeax_material::water_fluid',
  'forgeax_material::water_advanced_sampling',
] as const;

function isWater2dFloatTextureEntry(entry: BindGroupLayoutDescriptor['entries'][number]): boolean {
  return (
    entry.texture?.viewDimension === '2d' &&
    entry.texture.multisampled !== true &&
    (entry.texture.sampleType === 'float' || entry.texture.sampleType === 'unfilterable-float')
  );
}

function isWaterNonComparisonSamplerEntry(
  entry: BindGroupLayoutDescriptor['entries'][number],
): boolean {
  return entry.sampler !== undefined && entry.sampler.type !== 'comparison';
}

function isValidWaterWaveGroup1Entry(entry: BindGroupLayoutDescriptor['entries'][number]): boolean {
  switch (entry.binding) {
    case 1:
    case 2:
    case 7:
    case 8:
    case 9:
      return entry.buffer?.type === 'read-only-storage';
    case 3:
      return isWater2dFloatTextureEntry(entry);
    case 4:
      return isWaterNonComparisonSamplerEntry(entry);
    case 5:
    case 6:
      return entry.buffer?.type === 'uniform';
    default:
      return false;
  }
}

function isValidWaterSimGroup1Entry(entry: BindGroupLayoutDescriptor['entries'][number]): boolean {
  switch (entry.binding) {
    case 13:
      return isWater2dFloatTextureEntry(entry);
    case 18:
      return entry.buffer?.type === 'uniform';
    case 19:
    case 20:
    case 21:
    case 22:
      return (
        isWater2dFloatTextureEntry(entry) ||
        isWaterNonComparisonSamplerEntry(entry) ||
        entry.buffer?.type === 'uniform' ||
        entry.buffer?.type === 'read-only-storage'
      );
    default:
      return false;
  }
}

function isValidWaterGroup1Entry(
  entry: BindGroupLayoutDescriptor['entries'][number],
  hasWaveModule: boolean,
  hasSimModule: boolean,
): boolean {
  if (hasWaveModule && isValidWaterWaveGroup1Entry(entry)) return true;
  if (hasSimModule && isValidWaterSimGroup1Entry(entry)) return true;
  return false;
}

/** Trusted module provenance grants the role; reflection only checks its actual interface. */
export function materialSystemInputs(
  sources: MaterialSourceCatalog,
  closure: readonly string[],
  groups: readonly BindGroupLayoutDescriptor[],
): Result<MaterialProgramSystemInputs | undefined, ShaderError> {
  const activeModules = TRUSTED_WATER_SYSTEM_MODULES.filter((module) => closure.includes(module));
  if (activeModules.length === 0) return ok(undefined);
  const provenanceTrusted = activeModules.every((module) => {
    const record = sources.get(module);
    return record?.ok === true && record.value.provenance === 'engine';
  });
  const legacyGroup2Entries =
    groups
      .find((group) => group.label === '@group(2)')
      ?.entries.filter((entry) => entry.binding >= 16 && entry.binding <= 24) ?? [];
  const hasWaveModule = closure.includes('forgeax_material::water_waves');
  const hasSimModule =
    closure.includes('forgeax_material::water_fluid') ||
    closure.includes('forgeax_material::water_advanced_sampling');
  const entries =
    groups
      .find((group) => group.label === '@group(1)')
      ?.entries.filter(
        (entry) =>
          (hasWaveModule && entry.binding >= 1 && entry.binding <= 9) ||
          (hasSimModule && (entry.binding === 13 || (entry.binding >= 18 && entry.binding <= 22))),
      ) ?? [];
  if (legacyGroup2Entries.length === 0 && entries.length === 0) {
    return provenanceTrusted
      ? ok(undefined)
      : err(
          new ShaderError({
            code: 'shader-compile-failed',
            expected: 'trusted Engine Water modules with @group(1) water-frame/3 bindings',
            message:
              'material Water system inputs do not match their engine-owned resource contract',
            hint: 'import the Engine Water module and re-cook instead of declaring system bindings in project WGSL',
          }),
        );
  }
  const valid =
    provenanceTrusted &&
    legacyGroup2Entries.length === 0 &&
    entries.every((entry) => isValidWaterGroup1Entry(entry, hasWaveModule, hasSimModule));
  return valid
    ? ok({ water: 'water-frame/3' })
    : err(
        new ShaderError({
          code: 'shader-compile-failed',
          expected: 'trusted Engine Water modules with @group(1) 2D water-frame/3 bindings',
          message: 'material Water system inputs do not match their engine-owned resource contract',
          hint: 'import the Engine Water module and re-cook instead of declaring system bindings in project WGSL',
        }),
      );
}

/** Reflection checks declarations; it never chooses a resource's meaning. */
export function validateMaterialProgramBindings(
  program: MaterialProgram,
  groups: readonly BindGroupLayoutDescriptor[],
  _systemInputs?: MaterialProgramSystemInputs,
): ShaderError | undefined {
  const contract = program.bindings ?? 'render-material';
  if (isPostProcessBinding(contract)) {
    const usesDepth = contract === 'post-process';
    const validatePostProcessBindings = () => {
      const entries = groups[0]?.entries ?? [];
      const view = entries.find(
        (entry) => entry.binding === MATERIAL_POST_PROCESS_SCENE_INPUTS.view,
      );
      const color = entries.find(
        (entry) => entry.binding === MATERIAL_POST_PROCESS_SCENE_INPUTS.color,
      );
      const depth = entries.find(
        (entry) => entry.binding === MATERIAL_POST_PROCESS_SCENE_INPUTS.depth,
      );
      const passInputs = entries.find(
        (entry) => entry.binding === MATERIAL_POST_PROCESS_SCENE_INPUTS.passInputs,
      );
      if (
        program.sceneDepth !== (usesDepth ? 'before-pass' : undefined) ||
        entries.length !== (usesDepth ? 4 : 3) ||
        view?.buffer?.type !== 'uniform' ||
        passInputs?.buffer?.type !== 'uniform' ||
        color?.texture?.viewDimension !== '2d' ||
        (color.texture.sampleType !== 'float' &&
          color.texture.sampleType !== 'unfilterable-float') ||
        (usesDepth
          ? depth?.texture?.viewDimension !== '2d' || depth.texture.sampleType !== 'depth'
          : depth !== undefined) ||
        color.texture.multisampled === true ||
        depth?.texture?.multisampled === true ||
        groups.slice(2).some((group) => group.entries.length > 0)
      ) {
        return new ShaderError({
          code: 'shader-compile-failed',
          expected:
            'post-process View/color/depth/pass inputs at group(0) bindings 0/1/2/3 and ordinary material values at group(1)',
          message: `material ${program.module} has an incompatible fullscreen input ABI`,
          hint: 'declare a single-sample before-pass scene-depth input and repair the reflected post-process binding contract',
        });
      }
      return undefined;
    };
    return validatePostProcessBindings();
  }
  const validateDepthBindings = () => {
    const depthBinding =
      contract === 'group-0-resource' || contract === 'render-material-with-scene-depth'
        ? 0
        : contract === 'view-and-scene-depth' ||
            contract === 'render-material-and-scene-depth' ||
            contract === 'render-standard-material-and-scene-depth' ||
            contract === 'render-lit-material-and-scene-depth'
          ? 1
          : undefined;
    const depths =
      groups[0]?.entries.filter(
        (entry) => entry.binding <= 1 && entry.texture?.sampleType === 'depth',
      ) ?? [];
    const declaresDepth = depthBinding !== undefined;
    if (
      (program.sceneDepth !== undefined) !== declaresDepth ||
      (depths.length > 0 &&
        (!declaresDepth || depths.some((entry) => entry.binding !== depthBinding)))
    ) {
      return new ShaderError({
        code: 'shader-compile-failed',
        expected:
          'an explicit matching binding contract and sceneDepth version for scene-depth access',
        message: `material ${program.module} has inconsistent scene-depth declarations`,
        hint: 'declare program.bindings and program.sceneDepth (read-only or before-pass), then re-cook; resource names do not select a layout',
      });
    }

    return undefined;
  };
  const depthFailure = validateDepthBindings();
  if (depthFailure !== undefined) return depthFailure;
  const viewOnly = contract === 'view-only' || contract === 'view-and-scene-depth';
  const depthOnly =
    contract === 'group-0-resource' || contract === 'render-material-with-scene-depth';
  if (
    (contract === 'group-0' && groups.some((group) => group.entries.length > 0)) ||
    ((viewOnly || contract === 'group-0-resource') &&
      groups.slice(1).some((group) => group.entries.length > 0)) ||
    (depthOnly &&
      groups[0]?.entries.some(
        (entry) => entry.binding !== 0 || entry.texture?.sampleType !== 'depth',
      ))
  ) {
    return new ShaderError({
      code: 'shader-compile-failed',
      expected: 'reflected bindings contained in the declared material interface',
      message: `material ${program.module} uses resources outside ${contract}`,
      hint: 'repair the authored program.bindings declaration and re-cook',
    });
  }
  return undefined;
}
