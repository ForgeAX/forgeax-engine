import type { World } from '@forgeax/engine-ecs';
import type { BindGroupLayout, Buffer, RhiDevice, Sampler, TextureView } from '@forgeax/engine-rhi';
import { RhiError } from '@forgeax/engine-rhi';
import { WATER_BODY_DATA_STRIDE_BYTES } from '@forgeax/engine-water';
import type { RenderSystemInternals } from '../record/render-context';
import type { PipelineState } from '../render-system';
import {
  type WaterInfoFramePublication,
  waterInfoMaterialBindingSnapshots,
} from '../water/water-info-feature';
import {
  buildWaterMaterialFrameUpload,
  createWaterMaterialFrameBindings,
  uploadWaterMaterialFrame,
  WATER_BODY_ONLY_BINDING_KEY,
  type WaterMaterialFrameBindings,
  type WaterMaterialFrameGpuBuffers,
  type WaterMeshInstanceDrawUpload,
  waterMaterialFrameBindingResources,
} from '../water/wave-material';
import { retireAfterSubmission } from '../world/submission-systems';
import { completeFrameFailure } from './renderer-frame-transaction';
import type { WebGPURendererInternals } from './webgpu-renderer-bootstrap';

export interface WaterMaterialFrameEntry {
  lifetime: 'active' | 'retiring' | 'destroyed';
  readonly viewIdentity: string;
  readonly frameGeneration: number;
  readonly deviceGeneration: number;
  readonly publication: WaterInfoFramePublication;
  readonly bindings: ReadonlyMap<string, WaterMaterialFrameBindings>;
  readonly waterMeshDraws: ReadonlyMap<string, WaterMeshInstanceDrawUpload>;
  readonly waterMeshDrawUploads: readonly WaterMeshInstanceDrawUpload[];
  readonly viewOriginM: readonly [number, number, number];
  readonly pipelineState: PipelineState;
  readonly retiredBuffers: readonly (readonly Buffer[])[];
}
function waterMaterialBuffers(bindings: WaterMaterialFrameGpuBuffers): Buffer[] {
  return [
    bindings.bodyDataBuffer,
    bindings.waveDataBuffer,
    bindings.drawDataBuffer,
    bindings.waterInfoDescriptorBuffer,
    bindings.waterMeshInstanceBuffer,
    bindings.bakedDescriptorBuffer,
    bindings.bakedSamplesBuffer,
  ];
}
export function destroyWaterMaterialFrameEntry(
  internals: WebGPURendererInternals,
  device: RhiDevice,
  entry: WaterMaterialFrameEntry,
): void {
  if (entry.lifetime === 'destroyed') return;
  entry.lifetime = 'destroyed';
  const destroy = (buffer: Buffer): void => {
    try {
      const result = device.destroyBuffer(buffer);
      if (!result.ok) internals.errorRegistry.fire(result.error);
    } catch (cause) {
      internals.errorRegistry.fire(completeFrameFailure(undefined, entry.deviceGeneration, cause));
    }
  };
  const buffers = new Set<Buffer>();
  for (const bindings of entry.bindings.values())
    for (const buffer of waterMaterialBuffers(bindings)) buffers.add(buffer);
  for (const retired of entry.retiredBuffers) for (const buffer of retired) buffers.add(buffer);
  for (const buffer of buffers) destroy(buffer);
}

export function retirePreviousWaterFrames(
  key: string,
  frameGeneration: number,
  renderWorld: World,
  device: RhiDevice,
  internals: WebGPURendererInternals,
  entries: Map<string, WaterMaterialFrameEntry>,
) {
  for (const [previousKey, previous] of entries) {
    if (
      previousKey === key ||
      previous.frameGeneration === frameGeneration ||
      previous.lifetime !== 'active'
    )
      continue;
    previous.lifetime = 'retiring';
    retireAfterSubmission(renderWorld, {
      generation: previous.deviceGeneration,
      queue: device.queue,
      onFailure: (cause) =>
        internals.errorRegistry.fire(
          completeFrameFailure(previous.frameGeneration, previous.deviceGeneration, cause),
        ),
      release: () => {
        destroyWaterMaterialFrameEntry(internals, device, previous);
        if (entries.get(previousKey) === previous) entries.delete(previousKey);
      },
    });
  }
}

function validateWaterFrameBufferRequirements(
  device: RhiDevice,
  upload: ReturnType<typeof buildWaterMaterialFrameUpload>,
): void {
  const maxBufferSize = Number(device.limits.maxBufferSize ?? 256 * 1024 * 1024);
  const maxStorageBindingSize = Number(
    device.limits.maxStorageBufferBindingSize ?? 128 * 1024 * 1024,
  );
  const maxUniformBindingSize = Number(device.limits.maxUniformBufferBindingSize ?? 65536);
  const reqs: readonly [string, number, number, 'storage' | 'uniform', number | undefined][] = [
    [
      'body data storage',
      upload.bodyData.byteLength,
      WATER_BODY_DATA_STRIDE_BYTES,
      'storage',
      undefined,
    ],
    ['wave data storage', upload.waveData.byteLength, 48, 'storage', undefined],
    ['WaterInfo descriptors uniform', upload.waterInfoDescriptors.byteLength, 256, 'uniform', 48],
    ['draw data uniform', upload.drawData.byteLength, 256, 'uniform', 16],
    [
      'WaterMesh tile storage',
      upload.waterMeshInstances.bytes.byteLength,
      96,
      'storage',
      upload.waterMeshInstances.bindingSize,
    ],
    ['Baked descriptors storage', upload.bakedDescriptors.byteLength, 48, 'storage', undefined],
    ['Baked samples storage', upload.bakedSamples.byteLength, 16, 'storage', undefined],
  ];
  for (const [label, byteLength, minimumSize, kind, explicitBindingSize] of reqs) {
    const bufferSize = Math.max(minimumSize, byteLength);
    const actualBindingSize = explicitBindingSize ?? bufferSize;
    const bindingLimit = kind === 'storage' ? maxStorageBindingSize : maxUniformBindingSize;
    if (bufferSize > maxBufferSize || actualBindingSize > bindingLimit)
      throw new RangeError(
        `${label} requires ${bufferSize} buffer bytes and a ${actualBindingSize}-byte binding; limits are ${maxBufferSize}/${bindingLimit}`,
      );
  }
}

function ensureWaterFrameSampler(
  device: RhiDevice,
  samplers: WeakMap<object, Sampler>,
  internals: WebGPURendererInternals,
): Sampler | undefined {
  const existing = samplers.get(device);
  if (existing !== undefined) return existing;
  const created = device.createSampler({ minFilter: 'nearest', magFilter: 'nearest' });
  if (!created.ok) {
    internals.errorRegistry.fire(created.error);
    return undefined;
  }
  samplers.set(device, created.value);
  return created.value;
}

export function prepareWaterFrameBindingCohorts(
  publication: WaterInfoFramePublication,
  internals: WebGPURendererInternals,
  waterMaterialFrameSamplers: WeakMap<object, Sampler>,
  device: RhiDevice,
  waterInfoTextureViews: Map<string, TextureView>,
  waterMeshDraws: Map<string, WaterMeshInstanceDrawUpload>,
  input: Parameters<NonNullable<RenderSystemInternals['getWaterMaterialFrameBindings']>>[0],
  waterMaterialFrameLayout: (
    state: PipelineState,
    format: 'rgba16float' | 'rgba32float' | 'none',
  ) => BindGroupLayout | undefined,
  key: string,
  cached: WaterMaterialFrameEntry | undefined,
  entries: Map<string, WaterMaterialFrameEntry>,
  pipelineState: PipelineState,
) {
  const snapshots = waterInfoMaterialBindingSnapshots(publication);
  if (!snapshots.ok) {
    internals.errorRegistry.fire(snapshots.error);
    return undefined;
  }
  const sampler = ensureWaterFrameSampler(device, waterMaterialFrameSamplers, internals);
  if (sampler === undefined) return undefined;
  const nextBindings = new Map<string, WaterMaterialFrameBindings>();
  const createdBuffers: Buffer[] = [];
  const fail = (error?: RhiError): undefined => {
    for (const buffer of createdBuffers) device.destroyBuffer(buffer);
    if (error !== undefined) internals.errorRegistry.fire(error);
    return undefined;
  };
  for (const snapshot of snapshots.value) {
    const target = snapshot.targets[0];
    const waterInfoTextureView =
      target === undefined ? undefined : waterInfoTextureViews.get(target.targetName);
    if (target !== undefined && waterInfoTextureView === undefined) continue;
    const descriptors = new Map<
      string,
      (typeof snapshot.rows extends ReadonlyMap<string, infer R> ? R : never)['descriptor']
    >();
    const bodyTargetNames = new Map<string, string>();
    const bodyTargetFormats = new Map<string, 'rgba16float' | 'rgba32float'>();
    for (const [rowKey, row] of snapshot.rows) {
      descriptors.set(rowKey, row.descriptor);
      bodyTargetNames.set(rowKey, row.targetName);
      bodyTargetFormats.set(rowKey, row.targetFormat);
    }
    const cohortDraws = [...waterMeshDraws.values()].filter(
      (draw) =>
        snapshot.rows.has(draw.bodyGuid) &&
        draw.transitionTargets.every((peer) => snapshot.rows.has(peer.bodyGuid)),
    );
    let upload: ReturnType<typeof buildWaterMaterialFrameUpload>;
    try {
      upload = buildWaterMaterialFrameUpload(
        snapshot.waveUploadPlan,
        descriptors,
        cohortDraws,
        Number(device.limits.minStorageBufferOffsetAlignment ?? 256),
        input.viewOriginM,
      );
      validateWaterFrameBufferRequirements(device, upload);
    } catch (cause) {
      return fail(
        RhiError.runtimeFailure(
          'water frame buffers within device buffer and binding limits and one complete WaterInfo target cohort',
          'reduce the per-view water body, wave, Baked sample or WaterMesh draw data before upload',
          {
            error: {
              code: 'water-material-frame-upload-invalid',
              message: cause instanceof Error ? cause.message : String(cause),
            },
          },
        ),
      );
    }
    const uploaded = uploadWaterMaterialFrame(device, upload);
    if (!uploaded.ok) return fail(uploaded.error);
    createdBuffers.push(...waterMaterialBuffers(uploaded.value));
    const layout = waterMaterialFrameLayout(pipelineState, target?.targetFormat ?? 'none');
    if (layout === undefined) return fail();
    const resources = waterMaterialFrameBindingResources({
      upload,
      buffers: uploaded.value,
      ...(target === undefined || waterInfoTextureView === undefined
        ? {}
        : {
            waterInfoContentFrameGeneration: target.contentFrameGeneration,
            waterInfoContentGraphResourceVersion: target.graphResourceVersion,
            waterInfoTextureView,
            waterInfoTargetName: target.targetName,
            waterInfoFormat: target.targetFormat,
            waterInfoSampler: sampler,
          }),
      bodyTargetNames,
      bodyTargetFormats,
      viewIdentity: input.viewIdentity,
      deviceGeneration: input.deviceGeneration,
      frameGeneration: input.frameGeneration,
    });
    const bound = createWaterMaterialFrameBindings(device, layout, resources);
    if (!bound.ok) return fail(bound.error);
    nextBindings.set(target?.targetName ?? WATER_BODY_ONLY_BINDING_KEY, bound.value);
  }
  if (nextBindings.size === 0) return fail();
  entries.set(key, {
    lifetime: 'active',
    viewIdentity: input.viewIdentity,
    frameGeneration: input.frameGeneration,
    deviceGeneration: input.deviceGeneration,
    publication,
    bindings: nextBindings,
    waterMeshDraws,
    waterMeshDrawUploads: input.waterMeshDraws,
    viewOriginM: Object.freeze([...input.viewOriginM]) as readonly [number, number, number],
    pipelineState,
    retiredBuffers:
      cached === undefined
        ? []
        : [...cached.retiredBuffers, ...[...cached.bindings.values()].map(waterMaterialBuffers)],
  });
  return nextBindings;
}
