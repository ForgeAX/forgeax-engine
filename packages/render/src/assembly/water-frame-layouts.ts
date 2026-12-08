import {
  type BindGroupLayout,
  type BindGroupLayoutEntry,
  type PipelineLayout,
  type RhiDevice,
  RhiError,
  type TextureView,
} from '@forgeax/engine-rhi';
import type { ShaderEntryPointReads } from '@forgeax/engine-types';
import { projectViewLayout, type viewEntryReads } from '../environment/bindings';
import { createHdrpBindGroupLayoutDescriptor } from '../pbr-pipeline';
import type { PipelineState } from '../render-system';
import { isOwnedWaterMeshAdmissionUpload } from '../water/mesh-source-admission';
import {
  WATER_BODY_ONLY_BINDING_KEY,
  waterMaterialFrameBindGroupLayoutEntries,
} from '../water/wave-material';
import { bglBuf, getOrInit, STAGE_VF } from './bgl-helpers';
import { resolveMaterialPipelineBindGroups } from './material/pipeline-helpers';
import type { LayoutKind } from './material-shader-policy';
import type { WebGPURendererInternals } from './webgpu-renderer-contract';

export function runSameWaterMeshDraw(
  left: import('../water/wave-material').WaterMeshInstanceDrawUpload,
  right: import('../water/wave-material').WaterMeshInstanceDrawUpload,
): boolean {
  if (left === right && isOwnedWaterMeshAdmissionUpload(left)) return true;
  if (
    left.bodyGuid !== right.bodyGuid ||
    left.bodyGeneration !== right.bodyGeneration ||
    left.zoneGeneration !== right.zoneGeneration ||
    left.viewIdentity !== right.viewIdentity ||
    left.transitionTargets.length !== right.transitionTargets.length ||
    left.transitionTargets.some((target, index) => {
      const other = right.transitionTargets[index];
      return (
        other === undefined ||
        target.instanceIndex !== other.instanceIndex ||
        target.bodyGuid !== other.bodyGuid ||
        target.bodyGeneration !== other.bodyGeneration ||
        target.zoneGeneration !== other.zoneGeneration
      );
    }) ||
    left.layout.schemaVersion !== right.layout.schemaVersion ||
    left.layout.strideBytes !== right.layout.strideBytes ||
    left.layout.byteLength !== right.layout.byteLength ||
    left.layout.coverageByteLength !== right.layout.coverageByteLength ||
    left.layout.layoutHash !== right.layout.layoutHash ||
    left.layout.dataHash !== right.layout.dataHash ||
    left.layout.coverageDataHash !== right.layout.coverageDataHash ||
    left.bytes.byteLength !== right.bytes.byteLength ||
    left.coverageBytes.byteLength !== right.coverageBytes.byteLength ||
    Object.keys(left.layout.offsets).length !== Object.keys(right.layout.offsets).length ||
    Object.entries(left.layout.offsets).some(
      ([name, offset]) => right.layout.offsets[name] !== offset,
    )
  )
    return false;
  const compareWaterMeshDrawBytes = () => {
    for (let index = 0; index < left.bytes.byteLength; index++)
      if (left.bytes[index] !== right.bytes[index]) return false;
    for (let index = 0; index < left.coverageBytes.byteLength; index++)
      if (left.coverageBytes[index] !== right.coverageBytes[index]) return false;
    return true;
  };
  return compareWaterMeshDrawBytes();
}

export function runWaterMaterialFrameTargetsMatch(
  bindings: ReadonlyMap<string, import('../water/wave-material').WaterMaterialFrameBindings>,
  views: ReadonlyMap<string, TextureView>,
): boolean {
  for (const [targetName, view] of views)
    if (bindings.get(targetName)?.waterInfoTextureView !== view) return false;
  for (const targetName of bindings.keys())
    if (targetName !== WATER_BODY_ONLY_BINDING_KEY && !views.has(targetName)) return false;
  return true;
}

/** Device-building state owns its Water layouts for as long as that state is live. */
export function createWaterFrameLayouts(
  internals: WebGPURendererInternals,
  currentBuildDevice: () => RhiDevice,
) {
  const waterWavesBindGroupLayouts = new WeakMap<object, Map<string, BindGroupLayout>>();
  const waterWavesPipelineLayouts = new WeakMap<
    object,
    Map<
      string,
      {
        readonly pipelineLayout: PipelineLayout;
        readonly group2Layout: BindGroupLayout;
        readonly view: BindGroupLayout;
      }
    >
  >();

  const getBgl = (
    state: PipelineState,
    key: string,
    label: string,
    buildEntries: () => readonly BindGroupLayoutEntry[],
  ): BindGroupLayout | undefined => {
    const layouts = getOrInit(waterWavesBindGroupLayouts, state as object, () => new Map());
    const cached = layouts.get(key);
    if (cached !== undefined) return cached;
    const created = currentBuildDevice().createBindGroupLayout({
      label,
      entries: [...buildEntries()],
    });
    if (!created.ok) {
      internals.errorRegistry.fire(created.error);
      return undefined;
    }
    layouts.set(key, created.value);
    return created.value;
  };

  function waterMaterialFrameLayout(
    state: PipelineState,
    waterInfoFormat: 'rgba16float' | 'rgba32float' | 'none',
  ): BindGroupLayout | undefined {
    return getBgl(
      state,
      `frame:${waterInfoFormat}`,
      `water-material-frame-layout:${waterInfoFormat}`,
      () =>
        waterMaterialFrameBindGroupLayoutEntries(
          waterInfoFormat === 'none' ? undefined : waterInfoFormat,
          0,
          undefined,
          waterInfoFormat !== 'none',
        ),
    );
  }

  function waterMaterialGroup2Layout(
    state: PipelineState,
    layoutKind: LayoutKind,
    waterInfoFormat: 'rgba16float' | 'rgba32float' | undefined,
    entryPoints?: readonly ShaderEntryPointReads[],
  ): BindGroupLayout | undefined {
    const waterEntries = waterMaterialFrameBindGroupLayoutEntries(waterInfoFormat, 16, entryPoints);
    const usesGeometry =
      entryPoints === undefined ||
      entryPoints.some((point) =>
        point.bindings.some((read) => read.group === 2 && read.binding < 16),
      );
    const key = `group2:${layoutKind}:${waterInfoFormat}:${usesGeometry}:${waterEntries.map((entry) => `${entry.binding}:${entry.visibility}`).join(',')}`;
    return getBgl(state, key, `water-waves-${layoutKind}-group2:${waterInfoFormat}`, () => {
      const storage = currentBuildDevice().caps.storageBuffer;
      const baseEntries: BindGroupLayoutEntry[] = !usesGeometry
        ? []
        : layoutKind === 'hdrp-pbr'
          ? createHdrpBindGroupLayoutDescriptor(storage).entries
          : [bglBuf(0, STAGE_VF, storage ? 'read-only-storage' : 'uniform', true)];
      return [...baseEntries, ...waterEntries];
    });
  }

  function admitsWaterWavesLayout(
    meshLayoutKind: 'pbr' | 'hdrp-pbr',
    layoutKind: LayoutKind,
    waterInfoFormat: 'rgba16float' | 'rgba32float' | undefined,
  ): boolean {
    const device = currentBuildDevice();
    const { limits } = device;
    const requiredLimits = {
      maxBindingsPerBindGroup:
        meshLayoutKind === 'hdrp-pbr' ? (device.caps.storageBuffer ? 16 : 12) : 10,
      maxUniformBuffersPerShaderStage: 7,
      maxSampledTexturesPerShaderStage: 1,
    } as const;
    const exceeded = Object.entries(requiredLimits).find(
      ([name, required]) => Number(limits[name as keyof typeof limits] ?? 0) < required,
    );
    if (!device.caps.storageBuffer || exceeded !== undefined) {
      const [name, required] = exceeded ?? ['storageBuffer', 1];
      const actual =
        name === 'storageBuffer'
          ? Number(device.caps.storageBuffer)
          : Number(limits[name as keyof typeof limits] ?? 0);
      internals.errorRegistry.fire(
        new RhiError({
          code: 'limit-exceeded',
          expected: `Water wave group(2) layout requires ${name} >= ${required}`,
          hint: `use a device satisfying the ${layoutKind} water layout limit ${name} >= ${required}; current value is ${actual} for ${waterInfoFormat}`,
        }),
      );
      return false;
    }
    return true;
  }

  function waterWavesPipelineLayout(
    state: PipelineState | null,
    layoutKind: LayoutKind,
    probeBlend: boolean,
    waterInfoFormat: 'rgba16float' | 'rgba32float' | undefined,
    materialBgl: BindGroupLayout | undefined,
    shaderIdentity: string,
    entryPoints?: readonly ShaderEntryPointReads[],
    reads?: ReturnType<typeof viewEntryReads>,
  ) {
    if (state === null) return null;
    const meshLayoutKind =
      layoutKind === 'hdrp-pbr' || layoutKind === 'surface-direct-cluster-pbr'
        ? 'hdrp-pbr'
        : layoutKind === 'pbr' || layoutKind === 'surface-direct-pbr'
          ? 'pbr'
          : undefined;
    if (meshLayoutKind === undefined) return null;
    if (!admitsWaterWavesLayout(meshLayoutKind, layoutKind, waterInfoFormat)) return null;
    const layouts = getOrInit(waterWavesPipelineLayouts, state as object, () => new Map());
    const readsGroup = (group: number) =>
      entryPoints === undefined ||
      entryPoints.some((point) => point.bindings.some((read) => read.group === group));
    const empty = getBgl(state, 'unused-group', 'water-unused-group', () => []);
    if (empty === undefined) return null;
    const view = !readsGroup(0)
      ? empty
      : reads === undefined
        ? state.viewBindGroupLayout
        : projectViewLayout(currentBuildDevice(), state.viewBindGroupLayout, reads);
    const key = `${shaderIdentity}:${layoutKind}:${probeBlend}:${waterInfoFormat}:${[...(reads ?? [])].map(([slot, stage]) => `${slot}:${stage}`).join(',')}`;
    const cached = layouts.get(key);
    if (cached !== undefined) return cached;
    const group2 = waterMaterialGroup2Layout(state, meshLayoutKind, waterInfoFormat, entryPoints);
    const group3 = !readsGroup(3)
      ? empty
      : resolveMaterialPipelineBindGroups(layoutKind, state, probeBlend)?.instancesLayout;
    if (group2 === undefined || group3 == null) return null;
    const created = currentBuildDevice().createPipelineLayout({
      label: `water-waves-${layoutKind}-pipeline-layout`,
      bindGroupLayouts: [
        view,
        !readsGroup(1) ? empty : (materialBgl ?? state.materialBindGroupLayout),
        group2,
        group3,
      ],
    });
    if (!created.ok) {
      internals.errorRegistry.fire(created.error);
      return null;
    }
    const layout = { pipelineLayout: created.value, group2Layout: group2, view };
    layouts.set(key, layout);
    return layout;
  }

  return { waterMaterialFrameLayout, waterWavesPipelineLayout };
}
