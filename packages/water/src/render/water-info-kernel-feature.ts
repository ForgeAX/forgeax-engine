// Single-track GPU WaterInfo capture feature on the kernel render graph (UE 5.8 WaterInfoRendering.cpp).
import {
  type BindingSetId,
  type BufferId,
  type KernelAssetApi,
  type KernelError,
  type KernelGraphTextureHandle,
  type KernelRenderFeature,
  type KernelRenderGraphBuilderLike,
  type KernelStandardPipelineFrame,
  ok,
  type Result,
  type ShaderProgramId,
  TEXTURE_FORMAT_DEPTH32_FLOAT,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  TEXTURE_FORMAT_RGBA32_FLOAT,
  type TextureFormatCode,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { RENDER_WGSL_ASSETS } from '@forgeax/engine-shader';
import type { WaterInfoFormat } from '../water-info.js';

export const WATER_INFO_FEATURE_IDENTITY = 'water-info-producer';
export const WATER_INFO_KERNEL_FEATURE = 'kernel.water-info';
export const WATER_INFO_RASTER_SHADER_AUTHORITY = 'forgeax::water-info-raster' as const;
export const WATER_INFO_MERGE_RASTER_PASS = 'water-info-merge-raster' as const;
export const MAX_WATER_INFO_CAPTURES = 8;
export const MAX_WATER_INFO_VERTEX_BYTES = 64 * 1024 * 1024;
export const WATER_INFO_DILATION_OFFSET_M = 0.64;
export const WATER_INFO_MAX_VELOCITY_M_PER_SEC = 10.24;

export type WaterInfoExecutionMode = 'compute' | 'raster';

export interface WaterInfoKernelFeatureOptions {
  readonly supportsCompute?: boolean | undefined;
  readonly rgba32floatRenderable?: boolean | undefined;
}

export interface WaterInfoCaptureContext {
  readonly centerXZ: readonly [number, number];
  readonly extentXZ: readonly [number, number];
  readonly widthPx: number;
  readonly heightPx: number;
  readonly format: WaterInfoFormat;
  readonly waterYMinM: number;
  readonly waterYMaxM: number;
  readonly groundYMinM: number;
  readonly blurRadius: number;
  readonly sourceDigest: string;
}

export interface WaterInfoCapture {
  readonly key: string;
  readonly group: string;
  readonly waterDraws?: readonly { readonly firstVertex: number; readonly vertexCount: number }[];
  readonly context: WaterInfoCaptureContext;
  readonly captureZM: number;
  readonly waterVertices: Float32Array;
  readonly groundVertices: Float32Array;
  readonly dilationVertices: Float32Array;
}

export type WaterInfoRefusal =
  | 'capture-capacity'
  | 'size-unsupported'
  | 'vertex-capacity'
  | 'group-mismatch'
  | 'texture-failed';

export interface WaterInfoBed {
  readonly texture: TextureId;
  readonly minX: number;
  readonly minZ: number;
  readonly invSpanX: number;
  readonly invSpanZ: number;
  readonly levelY: number;
}

export interface WaterInfoPublished {
  readonly texture: TextureId;
  readonly context: WaterInfoCaptureContext;
  readonly bed: WaterInfoBed;
}

export interface WaterInfoKernelInspection {
  readonly mode: WaterInfoExecutionMode;
  readonly captures: number;
  readonly pending: number;
  readonly bytes: number;
  readonly rasterised: number;
}

export interface WaterInfoFrameWork {
  readonly groups: readonly string[];
  readonly captures: readonly {
    readonly key: string;
    readonly group: string;
    readonly groundDraws: number;
    readonly waterDraws: number;
    readonly dilationDraws: number;
  }[];
}

export interface WaterInfoKernelFeatureHandle {
  readonly mode: WaterInfoExecutionMode;
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  set(captures: readonly WaterInfoCapture[]): {
    readonly accepted: readonly string[];
    readonly refused: readonly { readonly key: string; readonly reason: WaterInfoRefusal }[];
  };
  published(key: string): WaterInfoPublished | undefined;
  frameWork(): WaterInfoFrameWork | undefined;
  submitted(): void;
  inspect(): WaterInfoKernelInspection;
  dispose(): void;
}

const FLOATS_PER_VERTEX = 6;
const BYTES_PER_VERTEX = 24;
const VB_SLOT_BUFFER_FLAG = 0x8000_0000;
const WORK_TEXTURE_USAGE = 0x01 | 0x04 | 0x10;
const COMPUTE_PUBLISHED_USAGE = 0x01 | 0x04 | 0x08;
const PASS_ATTACHMENT_ID = 0x5749;
const WATER_INFO_FORMATS: readonly WaterInfoFormat[] = ['rgba16f', 'rgba32f'];

const WGSL_STREAM_RASTER = RENDER_WGSL_ASSETS['water/water-info/stream-raster'];
const WGSL_MERGE_COMMON = RENDER_WGSL_ASSETS['water/water-info/merge-common'].replaceAll(
  '__FX_RTPL_0__',
  (WATER_INFO_MAX_VELOCITY_M_PER_SEC * 2).toFixed(2),
);
const WGSL_MERGE_RASTER = RENDER_WGSL_ASSETS['water/water-info/merge-raster'].replaceAll(
  '__FX_RTPL_0__',
  WGSL_MERGE_COMMON,
);

function buildComputeMergeWgsl(gpuFormat: 'rgba16float' | 'rgba32float'): string {
  return RENDER_WGSL_ASSETS['water/water-info/compute']
    .replaceAll('__FX_RTPL_0__', WGSL_MERGE_COMMON)
    .replaceAll('__FX_RTPL_1__', gpuFormat);
}

interface CaptureSlot {
  capture: WaterInfoCapture;
  readonly texture: TextureId;
  readonly bed: TextureId;
  readonly width: number;
  readonly height: number;
  readonly format: WaterInfoFormat;
  renderedDigest: string;
  renderedContext: WaterInfoCaptureContext | undefined;
}

interface WorkRenderTargets {
  readonly width: number;
  readonly height: number;
  readonly textures: readonly [TextureId, TextureId, TextureId, TextureId];
}

interface ScheduledCaptureEntry {
  readonly slot: CaptureSlot;
  readonly firstGround: number;
  readonly firstWater: number;
  readonly firstDilation: number;
}

type GraphBuilder = KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;

function vertexCountOf(stream: Float32Array): number {
  return Math.floor(stream.length / FLOATS_PER_VERTEX);
}

function isValidTextureDimension(sizePx: number): boolean {
  return Number.isInteger(sizePx) && sizePx >= 1 && sizePx <= 4096;
}

function createTextureBatch(
  assets: KernelAssetApi,
  width: number,
  height: number,
  specs: readonly (readonly [label: string, format: TextureFormatCode, usage: number])[],
): TextureId[] | undefined {
  const created: TextureId[] = [];
  for (const [label, format, usage] of specs) {
    const res = assets.createTexture({ width, height, format, usage, label });
    if (!res.ok) {
      for (const id of created) assets.destroyTexture(id);
      return undefined;
    }
    created.push(res.value);
  }
  return created;
}

function validateCaptureInput(
  capture: WaterInfoCapture,
  allCaptures: readonly WaterInfoCapture[],
): WaterInfoRefusal | undefined {
  const { widthPx, heightPx, format } = capture.context;
  if (!isValidTextureDimension(widthPx) || !isValidTextureDimension(heightPx)) {
    return 'size-unsupported';
  }
  const totalVertices =
    vertexCountOf(capture.groundVertices) +
    vertexCountOf(capture.waterVertices) +
    vertexCountOf(capture.dilationVertices);
  if (totalVertices * BYTES_PER_VERTEX > MAX_WATER_INFO_VERTEX_BYTES) {
    return 'vertex-capacity';
  }
  const leader = allCaptures.find((other) => other.group === capture.group);
  if (
    leader &&
    (leader.context.widthPx !== widthPx ||
      leader.context.heightPx !== heightPx ||
      leader.context.format !== format)
  ) {
    return 'group-mismatch';
  }
  return undefined;
}

function registerMergeShaders(
  assets: KernelAssetApi,
  supportsCompute: boolean,
  allowFloat32Target: boolean,
  registeredPrograms: ShaderProgramId[],
): Result<Map<WaterInfoFormat, ShaderProgramId>, KernelError> {
  const programsByFormat = new Map<WaterInfoFormat, ShaderProgramId>();
  for (const format of WATER_INFO_FORMATS) {
    const gpuFormat = format === 'rgba32f' && allowFloat32Target ? 'rgba32float' : 'rgba16float';
    const label = `${WATER_INFO_KERNEL_FEATURE}.${supportsCompute ? 'merge' : 'merge-raster'}.${format}`;
    const res = supportsCompute
      ? assets.registerShaderProgram({
          code: buildComputeMergeWgsl(gpuFormat),
          computeEntryPoint: 'cs_main',
          layoutFamilyId: 0,
          label,
        })
      : assets.registerShaderProgram({
          code: WGSL_MERGE_RASTER,
          vertexEntryPoint: 'vs_main',
          fragmentEntryPoint: 'fs_main',
          layoutFamilyId: 0,
          colorFormats: [gpuFormat, 'rgba16float'],
          primitiveTopology: 'triangle-list',
          label,
        });
    if (!res.ok) return res;
    registeredPrograms.push(res.value);
    programsByFormat.set(format, res.value);
  }
  return ok(programsByFormat);
}

export function createWaterInfoKernelFeature(
  assets: KernelAssetApi,
  options: WaterInfoKernelFeatureOptions = {},
): Result<WaterInfoKernelFeatureHandle, KernelError> {
  const supportsCompute = options.supportsCompute !== false;
  const mode: WaterInfoExecutionMode = supportsCompute ? 'compute' : 'raster';
  const allowFloat32Target = supportsCompute || options.rgba32floatRenderable !== false;
  const workTextureFormat: 'rgba32float' | 'rgba16float' = allowFloat32Target
    ? 'rgba32float'
    : 'rgba16float';
  const workFormatCode = allowFloat32Target
    ? TEXTURE_FORMAT_RGBA32_FLOAT
    : TEXTURE_FORMAT_RGBA16_FLOAT;
  const publishedUsage = supportsCompute ? COMPUTE_PUBLISHED_USAGE : WORK_TEXTURE_USAGE;

  const registeredPrograms: ShaderProgramId[] = [];
  const destroyRegisteredPrograms = () => {
    for (const id of registeredPrograms) assets.destroyShaderProgram(id);
  };

  const rasterProgramRes = assets.registerShaderProgram({
    code: WGSL_STREAM_RASTER,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    vertexBufferLayouts: [
      {
        arrayStride: BYTES_PER_VERTEX,
        attributes: [
          { shaderLocation: 0, offset: 0, format: 'float32x4' },
          { shaderLocation: 1, offset: 16, format: 'float32x2' },
        ],
      },
    ],
    colorFormats: [workTextureFormat],
    cullMode: 'none',
    primitiveTopology: 'triangle-list',
    depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less-equal' },
    label: `${WATER_INFO_KERNEL_FEATURE}.raster`,
  });
  if (!rasterProgramRes.ok) return rasterProgramRes;
  const rasterProgram = rasterProgramRes.value;
  registeredPrograms.push(rasterProgram);

  const mergeProgramsRes = registerMergeShaders(
    assets,
    supportsCompute,
    allowFloat32Target,
    registeredPrograms,
  );
  if (!mergeProgramsRes.ok) {
    destroyRegisteredPrograms();
    return mergeProgramsRes;
  }
  const mergePrograms = mergeProgramsRes.value;

  const idleDepthRes = assets.createTexture({
    width: 1,
    height: 1,
    format: TEXTURE_FORMAT_DEPTH32_FLOAT,
    usage: 0x10,
    label: `${WATER_INFO_KERNEL_FEATURE}.idle-depth`,
  });
  if (!idleDepthRes.ok) {
    destroyRegisteredPrograms();
    return idleDepthRes;
  }
  const idleDepthTexture = idleDepthRes.value;

  const slots = new Map<string, CaptureSlot>();
  const workTargets: (WorkRenderTargets | undefined)[] = [];
  let vertexBuffer: BufferId | undefined;
  let vertexBufferBytes = 0;
  let scheduled: ScheduledCaptureEntry[] = [];
  let scheduledGroups: string[] = [];
  let verticesUploaded = false;
  let rasterisedCount = 0;

  const rasterUniform = new Float32Array(4);
  const rasterUniformBytes = new Uint8Array(rasterUniform.buffer);
  const mergeUniform = new Float32Array(8);
  const mergeUniformBytes = new Uint8Array(mergeUniform.buffer);

  const releaseSlot = (slot: CaptureSlot) => {
    assets.destroyTexture(slot.texture);
    assets.destroyTexture(slot.bed);
  };

  const releaseWorkTarget = (slotIndex: number) => {
    const existing = workTargets[slotIndex];
    if (existing) {
      for (const id of existing.textures) assets.destroyTexture(id);
    }
    workTargets[slotIndex] = undefined;
  };

  const releaseAllScratch = () => {
    for (let i = 0; i < workTargets.length; i++) releaseWorkTarget(i);
    if (vertexBuffer !== undefined) {
      assets.destroyBuffer(vertexBuffer);
      vertexBuffer = undefined;
      vertexBufferBytes = 0;
    }
  };

  const ensureWorkTarget = (slotIndex: number, width: number, height: number): boolean => {
    const current = workTargets[slotIndex];
    if (current?.width === width && current.height === height) return true;
    releaseWorkTarget(slotIndex);
    const created = createTextureBatch(assets, width, height, [
      [`${WATER_INFO_KERNEL_FEATURE}.ground.${slotIndex}`, workFormatCode, WORK_TEXTURE_USAGE],
      [`${WATER_INFO_KERNEL_FEATURE}.water.${slotIndex}`, workFormatCode, WORK_TEXTURE_USAGE],
      [`${WATER_INFO_KERNEL_FEATURE}.dilation.${slotIndex}`, workFormatCode, WORK_TEXTURE_USAGE],
      [`${WATER_INFO_KERNEL_FEATURE}.depth.${slotIndex}`, TEXTURE_FORMAT_DEPTH32_FLOAT, 0x10],
    ]);
    if (!created) return false;
    workTargets[slotIndex] = {
      width,
      height,
      textures: created as unknown as WorkRenderTargets['textures'],
    };
    return true;
  };

  const ensureVertexBuffer = (requiredBytes: number): boolean => {
    if (vertexBuffer !== undefined && vertexBufferBytes >= requiredBytes) return true;
    if (vertexBuffer !== undefined) assets.destroyBuffer(vertexBuffer);
    const size = Math.max(64 * 1024, 2 ** Math.ceil(Math.log2(requiredBytes)));
    const created = assets.createBuffer({
      size,
      usage: 0x20 | 0x08,
      label: `${WATER_INFO_KERNEL_FEATURE}.vertices`,
    });
    vertexBuffer = created.ok ? created.value : undefined;
    vertexBufferBytes = created.ok ? size : 0;
    return created.ok;
  };

  const obtainCaptureSlot = (
    capture: WaterInfoCapture,
    liveCount: number,
  ): CaptureSlot | WaterInfoRefusal => {
    const { widthPx: width, heightPx: height, format } = capture.context;
    const existing = slots.get(capture.key);
    if (existing?.width === width && existing.height === height && existing.format === format) {
      return existing;
    }
    if (existing) {
      releaseSlot(existing);
      slots.delete(capture.key);
    }
    if (liveCount >= MAX_WATER_INFO_CAPTURES) return 'capture-capacity';

    const publishedCode =
      format === 'rgba32f' && allowFloat32Target
        ? TEXTURE_FORMAT_RGBA32_FLOAT
        : TEXTURE_FORMAT_RGBA16_FLOAT;
    const created = createTextureBatch(assets, width, height, [
      [`${WATER_INFO_KERNEL_FEATURE}.published`, publishedCode, publishedUsage],
      [`${WATER_INFO_KERNEL_FEATURE}.bed`, TEXTURE_FORMAT_RGBA16_FLOAT, publishedUsage],
    ]);
    if (!created) return 'texture-failed';
    const slot: CaptureSlot = {
      capture,
      texture: created[0] as TextureId,
      bed: created[1] as TextureId,
      width,
      height,
      format,
      renderedDigest: '',
      renderedContext: undefined,
    };
    slots.set(capture.key, slot);
    return slot;
  };

  const uploadScheduledVertices = () => {
    if (verticesUploaded || vertexBuffer === undefined) return;
    for (const entry of scheduled) {
      const streams = [
        [entry.firstGround, entry.slot.capture.groundVertices],
        [entry.firstWater, entry.slot.capture.waterVertices],
        [entry.firstDilation, entry.slot.capture.dilationVertices],
      ] as const;
      for (const [firstVertex, vertices] of streams) {
        const alignedFloats = vertexCountOf(vertices) * FLOATS_PER_VERTEX;
        if (alignedFloats > 0) {
          assets.writeBuffer(
            vertexBuffer,
            firstVertex * BYTES_PER_VERTEX,
            new Uint8Array(vertices.buffer, vertices.byteOffset, alignedFloats * 4),
          );
        }
      }
    }
    verticesUploaded = true;
  };

  const addStreamRasterPass = (
    builder: GraphBuilder,
    slotIndex: number,
    streamName: string,
    colorTarget: KernelGraphTextureHandle,
    depthTarget: KernelGraphTextureHandle,
    rangesForEntry: (
      entry: ScheduledCaptureEntry,
    ) => readonly { firstVertex: number; vertexCount: number }[],
  ) => {
    let passBindings: BindingSetId | 0 = 0;
    return builder.addRasterPass(`${WATER_INFO_KERNEL_FEATURE}.${streamName}.${slotIndex}`, {
      colorAttachments: [
        { target: colorTarget, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
      ],
      depthAttachment: { target: depthTarget, loadOp: 'clear', storeOp: 'store', clearDepth: 1 },
      when: () => scheduled[slotIndex] !== undefined && workTargets[slotIndex] !== undefined,
      prepare(_frame, resources) {
        const entry = scheduled[slotIndex];
        if (!entry) return;
        uploadScheduledVertices();
        rasterUniform[0] = entry.slot.capture.captureZM;
        const slice = resources.writeUniform(rasterUniformBytes);
        passBindings = resources
          .beginBindingSet()
          .bindUniformSlice(0, slice.offset, slice.length)
          .finish();
      },
      encode(pass) {
        const entry = scheduled[slotIndex];
        if (!entry || vertexBuffer === undefined || passBindings === 0) return;
        let bound = false;
        for (const range of rangesForEntry(entry)) {
          if (range.vertexCount <= 0) continue;
          if (!bound) {
            pass.setShaderPipeline(rasterProgram, 0, PASS_ATTACHMENT_ID, 1);
            pass.setBindGroup(0, passBindings);
            pass.setVertexBuffer((0 | VB_SLOT_BUFFER_FLAG) >>> 0, vertexBuffer);
            bound = true;
          }
          pass.draw(range.vertexCount, 1, range.firstVertex, 0);
        }
      },
    });
  };

  const addSlotMergePass = (
    builder: GraphBuilder,
    slotIndex: number,
    format: WaterInfoFormat,
    inputs: readonly [KernelGraphTextureHandle, KernelGraphTextureHandle, KernelGraphTextureHandle],
    outputs: readonly [KernelGraphTextureHandle, KernelGraphTextureHandle],
  ) => {
    const mergeProgram = mergePrograms.get(format) as ShaderProgramId;
    let passBindings: BindingSetId | 0 = 0;
    const when = () =>
      workTargets[slotIndex] !== undefined && scheduled[slotIndex]?.slot.format === format;

    const prepareBindings = (
      resources: Parameters<
        NonNullable<Parameters<GraphBuilder['addComputePass']>[1]['prepare']>
      >[1],
      bindOutputs: boolean,
    ) => {
      const slot = scheduled[slotIndex]?.slot;
      if (!slot) return;
      const ctx = slot.capture.context;
      mergeUniform.set([
        slot.width,
        slot.height,
        Math.max(0, Math.min(8, Math.trunc(ctx.blurRadius))),
        0,
        ctx.waterYMinM,
        ctx.waterYMaxM,
        ctx.groundYMinM,
        WATER_INFO_DILATION_OFFSET_M,
      ]);
      const slice = resources.writeUniform(mergeUniformBytes);
      const b = resources.beginBindingSet();
      b.bindUniformSlice(0, slice.offset, slice.length);
      for (let i = 0; i < inputs.length; i++) {
        resources.bindTexture(b, i + 1, inputs[i] as KernelGraphTextureHandle);
      }
      if (bindOutputs) {
        resources.bindTexture(b, 4, outputs[0]);
        resources.bindTexture(b, 5, outputs[1]);
      }
      passBindings = b.finish();
    };

    const markRendered = (slot: CaptureSlot) => {
      slot.renderedDigest = slot.capture.context.sourceDigest;
      slot.renderedContext = slot.capture.context;
      rasterisedCount++;
    };

    if (!supportsCompute) {
      return builder.addRasterPass(`${WATER_INFO_MERGE_RASTER_PASS}.${slotIndex}.${format}`, {
        reads: [...inputs],
        colorAttachments: [
          {
            target: outputs[0],
            loadOp: 'clear',
            storeOp: 'store',
            clearColor: [0.5, 0.5, 0, 0],
          },
          { target: outputs[1], loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        when,
        prepare: (_frame, res) => prepareBindings(res, false),
        encode(pass) {
          const slot = scheduled[slotIndex]?.slot;
          if (slot && passBindings !== 0) {
            pass.drawFullscreen(mergeProgram, passBindings);
            markRendered(slot);
          }
        },
      });
    }

    return builder.addComputePass(`${WATER_INFO_KERNEL_FEATURE}.merge.${slotIndex}.${format}`, {
      textureReads: [...inputs],
      textureWrites: [...outputs],
      when,
      prepare: (_frame, res) => prepareBindings(res, true),
      encode(pass) {
        const slot = scheduled[slotIndex]?.slot;
        if (slot && passBindings !== 0) {
          pass.dispatch(
            mergeProgram,
            passBindings,
            0,
            0,
            Math.ceil(slot.width / 8),
            Math.ceil(slot.height / 8),
            1,
          );
          markRendered(slot);
        }
      },
    });
  };

  const installSlot = (builder: GraphBuilder, slotIndex: number): Result<void, KernelError> => {
    const importTex = (
      label: string,
      format: 'rgba32float' | 'rgba16float' | 'depth32float',
      pick: () => TextureId | undefined,
    ) =>
      builder.importTexture(
        `${WATER_INFO_KERNEL_FEATURE}.${label}`,
        { format },
        (frame) =>
          pick() ?? (format === 'depth32float' ? idleDepthTexture : frame.defaultWhiteTexture),
      );

    const workHandles: KernelGraphTextureHandle[] = [];
    const workSpecs = [
      ['ground', workTextureFormat, 0],
      ['water', workTextureFormat, 1],
      ['dilation', workTextureFormat, 2],
      ['depth', 'depth32float', 3],
    ] as const;
    for (const [name, fmt, idx] of workSpecs) {
      const res = importTex(
        `${name}.${slotIndex}`,
        fmt,
        () => workTargets[slotIndex]?.textures[idx],
      );
      if (!res.ok) return res;
      workHandles.push(res.value);
    }
    const [ground, water, dilation, depth] = workHandles as [
      KernelGraphTextureHandle,
      KernelGraphTextureHandle,
      KernelGraphTextureHandle,
      KernelGraphTextureHandle,
    ];

    const streamPasses = [
      [
        'ground',
        ground,
        (e: ScheduledCaptureEntry) => [
          { firstVertex: e.firstGround, vertexCount: vertexCountOf(e.slot.capture.groundVertices) },
        ],
      ],
      [
        'water',
        water,
        (e: ScheduledCaptureEntry) =>
          (
            e.slot.capture.waterDraws ?? [
              { firstVertex: 0, vertexCount: vertexCountOf(e.slot.capture.waterVertices) },
            ]
          ).map((r) => ({ firstVertex: e.firstWater + r.firstVertex, vertexCount: r.vertexCount })),
      ],
      [
        'dilation',
        dilation,
        (e: ScheduledCaptureEntry) => [
          {
            firstVertex: e.firstDilation,
            vertexCount: vertexCountOf(e.slot.capture.dilationVertices),
          },
        ],
      ],
    ] as const;

    for (const [name, target, ranges] of streamPasses) {
      const res = addStreamRasterPass(builder, slotIndex, name, target, depth, ranges);
      if (!res.ok) return res;
    }

    for (const format of WATER_INFO_FORMATS) {
      const gpuFormat = format === 'rgba32f' && allowFloat32Target ? 'rgba32float' : 'rgba16float';
      const published = importTex(`published.${slotIndex}.${format}`, gpuFormat, () =>
        scheduled[slotIndex]?.slot.format === format
          ? scheduled[slotIndex]?.slot.texture
          : undefined,
      );
      if (!published.ok) return published;
      const bed = importTex(`bed.${slotIndex}.${format}`, 'rgba16float', () =>
        scheduled[slotIndex]?.slot.format === format ? scheduled[slotIndex]?.slot.bed : undefined,
      );
      if (!bed.ok) return bed;
      const mergeRes = addSlotMergePass(
        builder,
        slotIndex,
        format,
        [ground, water, dilation],
        [published.value, bed.value],
      );
      if (!mergeRes.ok) return mergeRes;
    }
    return ok(undefined);
  };

  return ok({
    mode,
    feature: {
      name: WATER_INFO_KERNEL_FEATURE,
      stage: 'before-shadow',
      enabled: false,
      install(builder) {
        for (let slotIndex = 0; slotIndex < MAX_WATER_INFO_CAPTURES; slotIndex++) {
          const res = installSlot(builder, slotIndex);
          if (!res.ok) return res;
        }
        return ok(undefined);
      },
    },
    set(captures) {
      const accepted: string[] = [];
      const refused: { key: string; reason: WaterInfoRefusal }[] = [];
      const liveKeys = new Set<string>();

      for (const capture of captures) {
        const slotOrRefusal =
          validateCaptureInput(capture, captures) ?? obtainCaptureSlot(capture, liveKeys.size);
        if (typeof slotOrRefusal === 'string') {
          refused.push({ key: capture.key, reason: slotOrRefusal });
        } else {
          slotOrRefusal.capture = capture;
          liveKeys.add(capture.key);
          accepted.push(capture.key);
        }
      }
      for (const [key, slot] of slots) {
        if (!liveKeys.has(key)) {
          releaseSlot(slot);
          slots.delete(key);
        }
      }

      scheduled = [];
      scheduledGroups = [];
      verticesUploaded = false;

      const slotsByGroup = new Map<string, CaptureSlot[]>();
      for (const slot of slots.values()) {
        const list = slotsByGroup.get(slot.capture.group);
        if (list) list.push(slot);
        else slotsByGroup.set(slot.capture.group, [slot]);
      }

      let totalVertices = 0;
      for (const [groupKey, groupSlots] of slotsByGroup) {
        if (!groupSlots.some((s) => s.renderedDigest !== s.capture.context.sourceDigest)) continue;
        scheduledGroups.push(groupKey);
        for (const slot of groupSlots) {
          const firstGround = totalVertices;
          const firstWater = firstGround + vertexCountOf(slot.capture.groundVertices);
          const firstDilation = firstWater + vertexCountOf(slot.capture.waterVertices);
          totalVertices = firstDilation + vertexCountOf(slot.capture.dilationVertices);
          scheduled.push({ slot, firstGround, firstWater, firstDilation });
        }
      }

      const exceedsVertexBudget = totalVertices * BYTES_PER_VERTEX > MAX_WATER_INFO_VERTEX_BYTES;
      if (
        scheduled.length > 0 &&
        (exceedsVertexBudget ||
          !scheduled.every(({ slot }, idx) => ensureWorkTarget(idx, slot.width, slot.height)) ||
          !ensureVertexBuffer(Math.max(1, totalVertices) * BYTES_PER_VERTEX))
      ) {
        const reason: WaterInfoRefusal = exceedsVertexBudget ? 'vertex-capacity' : 'texture-failed';
        for (const { slot } of scheduled) refused.push({ key: slot.capture.key, reason });
        scheduled = [];
        scheduledGroups = [];
      }
      if (slots.size === 0) releaseAllScratch();
      return { accepted, refused };
    },
    published(key) {
      const slot = slots.get(key);
      const context = slot?.renderedContext;
      if (!slot || !context) return undefined;
      return {
        texture: slot.texture,
        context,
        bed: {
          texture: slot.bed,
          minX: context.centerXZ[0] - context.extentXZ[0] * 0.5,
          minZ: context.centerXZ[1] - context.extentXZ[1] * 0.5,
          invSpanX: 1 / context.extentXZ[0],
          invSpanZ: 1 / context.extentXZ[1],
          levelY: context.waterYMaxM,
        },
      };
    },
    frameWork() {
      if (scheduled.length === 0) return undefined;
      const nonEmptyDraws = (stream: Float32Array) => (vertexCountOf(stream) > 0 ? 1 : 0);
      return {
        groups: scheduledGroups,
        captures: scheduled.map(({ slot: { capture } }) => ({
          key: capture.key,
          group: capture.group,
          groundDraws: nonEmptyDraws(capture.groundVertices),
          waterDraws:
            capture.waterDraws?.filter((r) => r.vertexCount > 0).length ??
            nonEmptyDraws(capture.waterVertices),
          dilationDraws: nonEmptyDraws(capture.dilationVertices),
        })),
      };
    },
    submitted() {
      scheduled = [];
      scheduledGroups = [];
    },
    inspect() {
      let bytes = vertexBufferBytes;
      for (const target of workTargets) {
        if (target) bytes += target.width * target.height * (3 * 16 + 4);
      }
      let pending = 0;
      for (const slot of slots.values()) {
        if (slot.renderedDigest !== slot.capture.context.sourceDigest) pending++;
        bytes += slot.width * slot.height * ((slot.format === 'rgba32f' ? 16 : 8) + 8);
      }
      return { mode, captures: slots.size, pending, bytes, rasterised: rasterisedCount };
    },
    dispose() {
      for (const slot of slots.values()) releaseSlot(slot);
      slots.clear();
      releaseAllScratch();
      assets.destroyTexture(idleDepthTexture);
      destroyRegisteredPrograms();
    },
  });
}
