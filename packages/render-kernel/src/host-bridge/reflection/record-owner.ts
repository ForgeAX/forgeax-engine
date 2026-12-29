import type { TextureFormat } from '@forgeax/engine-types';
import {
  type BindingSetId,
  type BufferId,
  type KernelAssetApi,
  type KernelOwnedAssetApi,
  type KernelSceneLighting,
  MAX_SCENE_REFLECTION_PROBES,
  REFLECTION_PROBE_TABLE_UNIFORM_BYTES,
  type RenderKernelExecutionTarget,
  type SamplerId,
  type ShaderProgramId,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TextureFormatCode,
  type TextureId,
} from '../../core-index.js';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../contracts/gpu-texture-usage.js';

const GPU_BUFFER_USAGE_COPY_DST = 0x0008;
const GPU_BUFFER_USAGE_UNIFORM = 0x0040;

import { PMREM_FACES_PER_STEP, pmremExtent, pmremLevelCount, pmremViewport } from '../pmrem.js';
import {
  advanceProbeFilter,
  commitProbeFilterStep,
  createProbeFilterState,
  type ProbeFilterState,
  probeFilterIsSteady,
} from './filter.js';
import { buildReflectionProbeTable, type ReflectionProbeTable } from './gpu-table.js';
import type { PmremArrayPoolInspection } from './pmrem-array.js';
import { DEFAULT_REFLECTION_PROBE_LIMITS } from './projection.js';

const MAX_PREFILTER_LEVELS = 12;
const PROBE_DEFAULT_BLEND_BAND = 0.15;
const GPU_STAGE_FRAGMENT = 0x2;

export interface ActiveSceneReflectionProbe {
  readonly entityKey: number;
  readonly center: readonly [number, number, number];
  readonly halfExtents: readonly [number, number, number];
  readonly intensity: number;
  readonly priority: number;
  readonly boxProjection: boolean;
  readonly generation: number;
  readonly blendBand?: number | undefined;
}

export interface KernelPmremArrayLayer {
  readonly classKey: string;
  readonly arrayTextureId: TextureId;
  readonly baseArrayLayer: number;
  readonly arrayLayerCount: number;
  readonly generation: number;
  readonly size: number;
  readonly format: TextureFormat;
}

interface ProbeLeaseRecord {
  readonly layer: number;
  readonly classSize: number;
  readonly generation: number;
}

interface ActiveProbeFilterJob {
  readonly entityKey: number;
  readonly rawCubeTextureId: TextureId;
  readonly targetLayer: number;
  readonly classSize: number;
  readonly generation: number;
  readonly isNewLease: boolean;
  state: ProbeFilterState;
}

export type ProbeFilterStepResult =
  | { readonly status: 'busy' }
  | { readonly status: 'in-progress' }
  | { readonly status: 'complete'; readonly layer: KernelPmremArrayLayer }
  | { readonly status: 'failed' };

/**
 * Pure kernel-ID GPU ReflectionProbe PMREM Array owner.
 *
 * Manages CubeUV `texture_2d_array<f32>` storage via `KernelAssetApi`, runs single-authority GPU
 * GGX prefiltering (`IBL_PREFILTER_PMREM_WGSL`) directly on the device-owning kernel, migrates
 * array capacities cleanly on `FrameRecorder`, and publishes up to 16 active probes via
 * `KernelSceneLighting.setReflectionProbes` (`@group(2) @binding(20..21)`).
 */
export class ReflectionProbeRecordOwner {
  private readonly outputFormat: TextureFormat;
  private readonly formatCode: number;
  private readonly shaderProgramId: ShaderProgramId | undefined;
  private readonly samplerId: SamplerId | undefined;
  private readonly tableBufferId: BufferId | undefined;
  private readonly tableScratch = new ArrayBuffer(REFLECTION_PROBE_TABLE_UNIFORM_BYTES);
  private readonly tableU32 = new Uint32Array(this.tableScratch);
  private readonly tableF32 = new Float32Array(this.tableScratch);
  private readonly lastUploadedF32 = new Float32Array(REFLECTION_PROBE_TABLE_UNIFORM_BYTES / 4);
  private readonly uniformScratch = new Float32Array(4);
  private lastUploadedCount = -1;
  private lastBoundArrayTextureId: TextureId | undefined;
  private readonly leases = new Map<number, ProbeLeaseRecord>();
  private readonly freeLayers: number[] = [];
  private arrayTextureId: TextureId | undefined;
  private scratchTextureId: TextureId | undefined;
  private arrayCapacity = 0;
  private arrayGeneration = 0;
  private activeClassSize = 0;
  private filterFrameSeq = 0x4100_0000;
  private activeFilter: ActiveProbeFilterJob | undefined;
  private disposed = false;

  constructor(
    private readonly kernel: RenderKernelExecutionTarget,
    private readonly assets: KernelAssetApi & KernelOwnedAssetApi,
    private readonly sceneLighting: Pick<KernelSceneLighting, 'setReflectionProbes'>,
    hdrFormat: GPUTextureFormat = 'rgba16float',
    prefilterWgsl?: string,
  ) {
    this.outputFormat = hdrFormat === 'rgba16float' ? 'rgba16float' : 'rgba8unorm';
    this.formatCode =
      this.outputFormat === 'rgba16float'
        ? TEXTURE_FORMAT_RGBA16_FLOAT
        : TEXTURE_FORMAT_RGBA8_UNORM;

    const progRes =
      prefilterWgsl === undefined || prefilterWgsl.length === 0
        ? undefined
        : this.assets.registerShaderProgram({
            label: 'reflection-probe.pmrem-prefilter',
            code: prefilterWgsl,
            vertexEntryPoint: 'cubemap_vs',
            fragmentEntryPoint: 'prefilterEnv_fs',
            layoutFamilyId: 0,
            colorFormats: [this.outputFormat],
            bindGroupLayouts: [
              [
                {
                  binding: 1,
                  visibility: GPU_STAGE_FRAGMENT,
                  buffer: { type: 'uniform', minBindingSize: 16 },
                },
              ],
              [
                {
                  binding: 0,
                  visibility: GPU_STAGE_FRAGMENT,
                  texture: { sampleType: 'float', viewDimension: 'cube' },
                },
                {
                  binding: 1,
                  visibility: GPU_STAGE_FRAGMENT,
                  sampler: { type: 'filtering' },
                },
                {
                  binding: 2,
                  visibility: GPU_STAGE_FRAGMENT,
                  texture: { sampleType: 'float', viewDimension: '2d' },
                },
              ],
            ],
          });
    if (progRes?.ok) {
      this.shaderProgramId = progRes.value;
    }

    const smpRes = this.assets.createSampler({
      label: 'reflection-probe.pmrem-sampler',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      addressModeW: 'clamp-to-edge',
    });
    if (smpRes.ok) {
      this.samplerId = smpRes.value;
    }

    const tblRes = this.assets.createBuffer(
      {
        label: 'reflection-probe.table-uniform',
        size: REFLECTION_PROBE_TABLE_UNIFORM_BYTES,
        usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
      },
      new Uint8Array(this.tableScratch),
    );
    if (tblRes.ok) {
      this.tableBufferId = tblRes.value;
    }
  }

  get ready(): boolean {
    return (
      !this.disposed &&
      this.shaderProgramId !== undefined &&
      this.samplerId !== undefined &&
      this.tableBufferId !== undefined &&
      this.sceneLighting.setReflectionProbes !== undefined
    );
  }

  get format(): TextureFormat {
    return this.outputFormat;
  }

  inspectArrays(): PmremArrayPoolInspection {
    if (this.arrayTextureId === undefined || this.activeClassSize === 0) {
      return {
        activeBytes: 0,
        migrationBytes: 0,
        retiringBytes: 0,
        scratchBytes: 0,
        totalBytes: 0,
        classes: [],
      };
    }
    const ext = pmremExtent(this.activeClassSize);
    const bpp = this.outputFormat === 'rgba16float' ? 8 : 4;
    const layerBytes = ext.width * ext.height * bpp;
    const activeBytes = layerBytes * this.arrayCapacity;
    const scratchBytes = this.scratchTextureId !== undefined ? layerBytes : 0;
    return {
      activeBytes,
      migrationBytes: 0,
      retiringBytes: 0,
      scratchBytes,
      totalBytes: activeBytes + scratchBytes,
      classes: [
        {
          key: `${this.activeClassSize}:${this.outputFormat}`,
          size: this.activeClassSize,
          capacity: this.arrayCapacity,
          leasedLayers: this.leases.size,
          generation: this.arrayGeneration,
          pendingGrowth: false,
        },
      ],
    };
  }

  hasActiveLayer(entityKey: number): boolean {
    return this.leases.has(entityKey) && this.arrayTextureId !== undefined;
  }

  getLayer(entityKey: number): KernelPmremArrayLayer | undefined {
    const rec = this.leases.get(entityKey);
    if (rec === undefined || this.arrayTextureId === undefined) return undefined;
    return {
      classKey: `${rec.classSize}:${this.outputFormat}`,
      arrayTextureId: this.arrayTextureId,
      baseArrayLayer: rec.layer,
      arrayLayerCount: this.arrayCapacity,
      generation: this.arrayGeneration,
      size: rec.classSize,
      format: this.outputFormat,
    };
  }

  /**
   * Computes a uniform power-of-two CubeUV array class resolution that fits all live probes
   * within `DEFAULT_REFLECTION_PROBE_LIMITS.maxBytes`.
   */
  resolveArrayClassSize(requestedResolution: number, liveProbeCount: number): number {
    if (this.activeClassSize > 0 && this.leases.size > 0) {
      return this.activeClassSize;
    }
    const bytesPerTexel = this.outputFormat === 'rgba16float' ? 8 : 4;
    const capacity = Math.max(2, Math.min(MAX_SCENE_REFLECTION_PROBES, liveProbeCount + 1));
    let size = Math.min(128, Math.max(16, requestedResolution));
    while (size > 16) {
      const ext = pmremExtent(size);
      if (
        ext.width * ext.height * bytesPerTexel * (capacity + 1) <=
        DEFAULT_REFLECTION_PROBE_LIMITS.maxBytes
      ) {
        break;
      }
      size >>= 1;
    }
    this.activeClassSize = size;
    return size;
  }

  private ensureScratchTextureForClass(
    classSize: number,
    ext: { readonly width: number; readonly height: number },
  ): boolean {
    if (this.scratchTextureId !== undefined && this.activeClassSize === classSize) return true;
    const scratchRes = this.assets.createTexture({
      width: ext.width,
      height: ext.height,
      arrayLayerCount: 1,
      format: this.formatCode as TextureFormatCode,
      usage: GPU_TEXTURE_USAGE_TEXTURE_BINDING | GPU_TEXTURE_USAGE_COPY_DST,
      label: `reflection-probe.pmrem-scratch.${classSize}`,
    });
    if (!scratchRes.ok) return false;
    if (this.scratchTextureId !== undefined) this.assets.destroyTexture(this.scratchTextureId);
    this.scratchTextureId = scratchRes.value;
    return true;
  }

  private ensureArrayStorage(classSize: number, neededCapacity: number): boolean {
    const clampedCap = Math.max(2, Math.min(MAX_SCENE_REFLECTION_PROBES, neededCapacity));
    const ext = pmremExtent(classSize);
    if (
      this.arrayTextureId !== undefined &&
      this.scratchTextureId !== undefined &&
      this.activeClassSize === classSize &&
      this.arrayCapacity >= clampedCap
    ) {
      return true;
    }
    const newArrRes = this.assets.createTexture({
      width: ext.width,
      height: ext.height,
      arrayLayerCount: clampedCap,
      format: this.formatCode as TextureFormatCode,
      usage:
        GPU_TEXTURE_USAGE_RENDER_ATTACHMENT |
        GPU_TEXTURE_USAGE_TEXTURE_BINDING |
        GPU_TEXTURE_USAGE_COPY_SRC |
        GPU_TEXTURE_USAGE_COPY_DST,
      label: `reflection-probe.pmrem-array.${classSize}x${clampedCap}`,
    });
    if (!newArrRes.ok) return false;
    const newArrId = newArrRes.value;

    if (!this.ensureScratchTextureForClass(classSize, ext)) {
      this.assets.destroyTexture(newArrId);
      return false;
    }

    const oldArrId = this.arrayTextureId;
    if (oldArrId !== undefined && this.activeClassSize === classSize && this.leases.size > 0) {
      const recRes = this.kernel.beginFrame(this.filterFrameSeq++, ext.width, ext.height);
      if (recRes.ok) {
        const rec = recRes.value;
        for (const lease of this.leases.values()) {
          if (lease.layer < clampedCap) {
            rec.copyTexture(
              oldArrId,
              newArrId,
              ext.width,
              ext.height,
              1,
              0,
              lease.layer,
              0,
              lease.layer,
            );
          }
        }
        const sub = this.kernel.submitFrame(rec);
        if (!sub.ok) {
          this.assets.destroyTexture(newArrId);
          return false;
        }
      }
    }

    if (oldArrId !== undefined) {
      this.assets.destroyTexture(oldArrId);
    }
    const prevCap = this.activeClassSize === classSize ? this.arrayCapacity : 0;
    if (this.activeClassSize !== classSize) {
      this.activeFilter = undefined;
      this.leases.clear();
      this.freeLayers.length = 0;
    }
    for (let layer = prevCap; layer < clampedCap; layer++) {
      this.freeLayers.push(layer);
    }
    this.arrayTextureId = newArrId;
    this.arrayCapacity = clampedCap;
    this.activeClassSize = classSize;
    this.arrayGeneration += 1;
    return true;
  }

  hasActiveFilterFor(entityKey: number): boolean {
    return this.activeFilter?.entityKey === entityKey;
  }

  cancelActiveFilter(entityKey: number): void {
    const job = this.activeFilter;
    if (job === undefined || job.entityKey !== entityKey) return;
    if (job.isNewLease) {
      this.freeLayers.push(job.targetLayer);
    }
    this.activeFilter = undefined;
  }

  /**
   * Advances GPU GGX PMREM prefiltering by a single bounded step (`PMREM_FACES_PER_STEP` faces of
   * one mip level) so no single frame submits all 60 convolution faces onto software/CPU Vulkan.
   * Only one probe may own `scratchTextureId` at a time.
   */
  private startProbeFilterJob(
    entityKey: number,
    rawCubeTextureId: TextureId,
    requestedResolution: number,
    liveProbeCount: number,
    generation: number,
  ): NonNullable<ReflectionProbeRecordOwner['activeFilter']> | undefined {
    const classSize = this.resolveArrayClassSize(requestedResolution, liveProbeCount);
    const existing = this.leases.get(entityKey);
    const neededCapacity = Math.min(
      MAX_SCENE_REFLECTION_PROBES,
      Math.max(2, liveProbeCount, this.leases.size + (existing === undefined ? 1 : 0)),
    );
    if (!this.ensureArrayStorage(classSize, neededCapacity)) return undefined;
    const targetLayer = existing?.layer ?? this.freeLayers.shift();
    if (targetLayer === undefined) return undefined;
    const levels = Math.min(MAX_PREFILTER_LEVELS, pmremLevelCount(classSize));
    const job = {
      entityKey,
      rawCubeTextureId,
      targetLayer,
      classSize,
      generation,
      isNewLease: existing === undefined,
      state: createProbeFilterState({ probeIndex: 0, mipCount: levels }),
    };
    this.activeFilter = job;
    return job;
  }

  private encodeProbeFilterStepPass(
    rec: Extract<
      ReturnType<RenderKernelExecutionTarget['beginFrame']>,
      { readonly ok: true }
    >['value'],
    arrayTextureId: TextureId,
    inputSet: BindingSetId,
    targetLayer: number,
    classSize: number,
    step: NonNullable<ReturnType<typeof advanceProbeFilter>>,
  ): number {
    const facesThisStep = Math.min(PMREM_FACES_PER_STEP, 6 - step.faceIndex);
    const group0Sets: BindingSetId[] = [];
    for (let offset = 0; offset < facesThisStep; offset++) {
      this.uniformScratch[0] = step.mipLevel;
      this.uniformScratch[1] = step.faceIndex + offset;
      this.uniformScratch[2] = 1.0;
      this.uniformScratch[3] = 0.0;
      const slice = rec.writeUniform(this.uniformScratch);
      group0Sets.push(
        rec.beginBindingSet().bindUniformSlice(1, slice.offset, slice.length).finish(),
      );
    }
    rec.beginRenderPass({
      colorAttachments: [
        {
          texture: arrayTextureId,
          arrayLayer: targetLayer,
          loadOp: step.mipLevel === 0 && step.faceIndex === 0 ? 'clear' : 'load',
          storeOp: 'store',
          clearColor: [0, 0, 0, 1],
        },
      ],
    });
    rec.setShaderPipeline(this.shaderProgramId as ShaderProgramId);
    rec.rhiSetBindGroup(1, inputSet);
    for (let offset = 0; offset < facesThisStep; offset++) {
      const vp = pmremViewport(classSize, step.mipLevel, step.faceIndex + offset);
      rec.rhiSetBindGroup(0, group0Sets[offset] as BindingSetId);
      rec.setViewport(vp.x, vp.y, vp.width, vp.height, 0, 1);
      rec.setScissor(vp.x, vp.y, vp.width, vp.height);
      rec.rhiDraw(3);
    }
    rec.endRenderPass();
    return facesThisStep;
  }

  stepFilterProbeFromRawCube(
    entityKey: number,
    rawCubeTextureId: TextureId,
    requestedResolution: number,
    liveProbeCount: number,
    generation: number,
  ): ProbeFilterStepResult {
    if (!this.ready || this.shaderProgramId === undefined || this.samplerId === undefined) {
      return { status: 'failed' };
    }
    if (this.activeFilter !== undefined && this.activeFilter.entityKey !== entityKey) {
      return { status: 'busy' };
    }
    if (
      this.activeFilter !== undefined &&
      this.activeFilter.rawCubeTextureId !== rawCubeTextureId
    ) {
      this.cancelActiveFilter(entityKey);
    }

    const job =
      this.activeFilter ??
      this.startProbeFilterJob(
        entityKey,
        rawCubeTextureId,
        requestedResolution,
        liveProbeCount,
        generation,
      );
    if (job === undefined) return { status: 'failed' };

    const arrayTextureId = this.arrayTextureId;
    const scratchTextureId = this.scratchTextureId;
    if (arrayTextureId === undefined || scratchTextureId === undefined) {
      this.cancelActiveFilter(entityKey);
      return { status: 'failed' };
    }

    const step = advanceProbeFilter(job.state);
    if (step !== undefined) {
      const ext = pmremExtent(job.classSize);
      const recRes = this.kernel.beginFrame(this.filterFrameSeq++, ext.width, ext.height);
      if (!recRes.ok) {
        this.cancelActiveFilter(entityKey);
        return { status: 'failed' };
      }
      const rec = recRes.value;
      const inputSet = rec
        .beginBindingSet()
        .bindTextureView(0, job.rawCubeTextureId, { dimension: 'cube' })
        .bindSampler(1, this.samplerId)
        .bindTexture(2, scratchTextureId)
        .finish();

      const facesThisStep = this.encodeProbeFilterStepPass(
        rec,
        arrayTextureId,
        inputSet,
        job.targetLayer,
        job.classSize,
        step,
      );

      for (let offset = 0; offset < facesThisStep; offset++) {
        const tile = pmremViewport(job.classSize, step.mipLevel, step.faceIndex + offset);
        rec.copyTexture(
          arrayTextureId,
          scratchTextureId,
          tile.width,
          tile.height,
          1,
          0,
          job.targetLayer,
          0,
          0,
          tile.x,
          tile.y,
          tile.x,
          tile.y,
        );
      }

      const sub = this.kernel.submitFrame(rec);
      if (!sub.ok) {
        this.cancelActiveFilter(entityKey);
        return { status: 'failed' };
      }
      job.state = commitProbeFilterStep(job.state, true);
    }

    if (!probeFilterIsSteady(job.state)) {
      return { status: 'in-progress' };
    }

    this.activeFilter = undefined;
    this.leases.set(entityKey, {
      layer: job.targetLayer,
      classSize: job.classSize,
      generation: job.generation,
    });
    const layer = this.getLayer(entityKey);
    return layer === undefined ? { status: 'failed' } : { status: 'complete', layer };
  }

  /**
   * Filters a 6-face raw HDR cubemap directly on the GPU into a leased layer of the CubeUV PMREM
   * 2D-array texture using progressive 512-sample GGX VNDF convolution (`ibl-prefilter.wgsl`).
   */
  filterProbeFromRawCube(
    entityKey: number,
    rawCubeTextureId: TextureId,
    requestedResolution: number,
    liveProbeCount: number,
    generation: number,
  ): KernelPmremArrayLayer | undefined {
    for (;;) {
      const res = this.stepFilterProbeFromRawCube(
        entityKey,
        rawCubeTextureId,
        requestedResolution,
        liveProbeCount,
        generation,
      );
      if (res.status === 'complete') return res.layer;
      if (res.status !== 'in-progress') return undefined;
    }
  }

  releaseProbe(entityKey: number): void {
    this.cancelActiveFilter(entityKey);
    const prev = this.leases.get(entityKey);
    if (prev === undefined) return;
    this.leases.delete(entityKey);
    this.freeLayers.push(prev.layer);
    if (this.leases.size === 0) {
      this.activeClassSize = 0;
    }
  }

  /**
   * Publishes up to `MAX_SCENE_REFLECTION_PROBES` active probes into the scene's 4-BGL
   * `@group(2) @binding(20..21)` bindings, sorted by `priority DESC, entityKey ASC`.
   */
  publishActiveProbes(probes: readonly ActiveSceneReflectionProbe[]): ReflectionProbeTable {
    if (this.disposed || this.tableBufferId === undefined) {
      return buildReflectionProbeTable([]);
    }
    const eligible: {
      readonly probe: ActiveSceneReflectionProbe;
      readonly layer: KernelPmremArrayLayer;
    }[] = [];
    for (const probe of probes) {
      const layer = this.getLayer(probe.entityKey);
      if (layer !== undefined) {
        eligible.push({ probe, layer });
      }
    }
    eligible.sort((a, b) => {
      if (b.probe.priority !== a.probe.priority) return b.probe.priority - a.probe.priority;
      return a.probe.entityKey - b.probe.entityKey;
    });
    const count = Math.min(MAX_SCENE_REFLECTION_PROBES, eligible.length);
    if (count === 0) {
      if (this.lastBoundArrayTextureId !== undefined || this.lastUploadedCount !== 0) {
        this.tableU32.fill(0);
        this.assets.writeBuffer(this.tableBufferId, 0, new Uint8Array(this.tableScratch));
        this.lastUploadedF32.fill(0);
        this.lastUploadedCount = 0;
        this.lastBoundArrayTextureId = undefined;
        this.sceneLighting.setReflectionProbes?.(undefined);
      }
      return buildReflectionProbeTable([]);
    }

    const firstEligible = eligible[0];
    if (firstEligible === undefined) {
      return buildReflectionProbeTable([]);
    }
    this.tableU32[0] = count >>> 0;
    this.tableU32[1] = 0;
    this.tableU32[2] = 0;
    this.tableU32[3] = 0;

    const tableRows = [];
    for (let i = 0; i < count; i++) {
      const item = eligible[i];
      if (item === undefined) continue;
      const { probe, layer } = item;
      const base = 4 + i * 12;
      this.tableF32[base] = probe.center[0];
      this.tableF32[base + 1] = probe.center[1];
      this.tableF32[base + 2] = probe.center[2];
      this.tableF32[base + 3] = Math.max(0, probe.intensity);
      this.tableF32[base + 4] = Math.max(0.001, probe.halfExtents[0]);
      this.tableF32[base + 5] = Math.max(0.001, probe.halfExtents[1]);
      this.tableF32[base + 6] = Math.max(0.001, probe.halfExtents[2]);
      this.tableF32[base + 7] = probe.boxProjection ? 1.0 : 0.0;
      this.tableF32[base + 8] = layer.baseArrayLayer;
      this.tableF32[base + 9] = probe.priority;
      this.tableF32[base + 10] = probe.blendBand ?? PROBE_DEFAULT_BLEND_BAND;
      this.tableF32[base + 11] = 0.0;

      tableRows.push({
        index: i,
        entityKey: probe.entityKey,
        center: probe.center,
        halfExtents: probe.halfExtents,
        intensity: probe.intensity,
        boxProjection: probe.boxProjection,
        generation: probe.generation,
      });
    }

    let dirty = this.lastUploadedCount !== count;
    if (!dirty) {
      const usedFloats = 4 + count * 12;
      for (let i = 4; i < usedFloats; i++) {
        if (this.tableF32[i] !== this.lastUploadedF32[i]) {
          dirty = true;
          break;
        }
      }
    }
    if (dirty) {
      this.assets.writeBuffer(this.tableBufferId, 0, new Uint8Array(this.tableScratch));
      this.lastUploadedF32.set(this.tableF32);
      this.lastUploadedCount = count;
    }

    if (this.lastBoundArrayTextureId !== firstEligible.layer.arrayTextureId) {
      this.lastBoundArrayTextureId = firstEligible.layer.arrayTextureId;
      this.sceneLighting.setReflectionProbes?.({
        pmremArray: firstEligible.layer.arrayTextureId,
        table: this.tableBufferId,
      });
    }

    return buildReflectionProbeTable(tableRows);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.sceneLighting.setReflectionProbes?.(undefined);
    this.lastBoundArrayTextureId = undefined;
    this.activeFilter = undefined;
    this.leases.clear();
    this.freeLayers.length = 0;
    if (this.arrayTextureId !== undefined) {
      this.assets.destroyTexture(this.arrayTextureId);
      this.arrayTextureId = undefined;
    }
    if (this.scratchTextureId !== undefined) {
      this.assets.destroyTexture(this.scratchTextureId);
      this.scratchTextureId = undefined;
    }
    if (this.tableBufferId !== undefined) {
      this.assets.destroyBuffer(this.tableBufferId);
    }
    if (this.samplerId !== undefined) {
      this.assets.destroySampler(this.samplerId);
    }
    if (this.shaderProgramId !== undefined) {
      this.assets.destroyShaderProgram(this.shaderProgramId);
    }
  }
}
