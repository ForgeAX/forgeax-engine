// WaterInfo captures on the kernel render graph: a top-down picture of a water Zone that holds
// the ground height, the water height and the flow velocity at every texel.
//
// The source side prepares, per capture, three triangle streams already projected onto the
// capture image (ground, water, dilation). This feature rasterises them and merges the result
// into one published texture per capture:
//
//   R, G  flow velocity (x, z) as v / 20.48 + 0.5
//   B     water height as (y - waterYMinM) / (waterYMaxM - waterYMinM); 0 means no water
//   A     ground height as (y - groundYMinM) / (waterYMaxM - groundYMinM)
//
// Captures that share a target (one view and one format) form a group. A group is rasterised
// whole, in one frame, when the digest of any of its captures changed. Groups that did not
// change keep their published textures and run no pass.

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
  type TextureId,
} from '@forgeax/engine-render-kernel';

export const WATER_INFO_KERNEL_FEATURE = 'kernel.water-info';
/** Canonical WGSL authority module for non-compute WaterInfo raster capture. */
export const WATER_INFO_RASTER_SHADER_AUTHORITY = 'forgeax::water-info-raster' as const;
const WATER_INFO_MERGE_RASTER_LABEL = 'water-info-merge-raster' as const;

export { WATER_INFO_MERGE_RASTER_LABEL as WATER_INFO_MERGE_RASTER_PASS };
export const MAX_WATER_INFO_CAPTURES = 8;
/** Largest vertex upload of one capture: all three streams together. */
export const MAX_WATER_INFO_VERTEX_BYTES = 64 * 1024 * 1024;
/** Meters a dilation band sits below the surface it extends. */
export const WATER_INFO_DILATION_OFFSET_M = 0.64;
export const WATER_INFO_MAX_VELOCITY_M_PER_SEC = 10.24;

export type WaterInfoExecutionMode = 'compute' | 'raster';

export interface WaterInfoKernelFeatureOptions {
  /** When `false` (WebGL2), runs the 2-MRT fullscreen raster fallback instead of compute merge. */
  readonly supportsCompute?: boolean | undefined;
  /** Whether `rgba32float` render attachments are supported in raster mode (defaults to `true`). */
  readonly rgba32floatRenderable?: boolean | undefined;
}

const FLOATS_PER_VERTEX = 6;
const BYTES_PER_VERTEX = FLOATS_PER_VERTEX * 4;
const GPU_BUF_VERTEX = 0x20;
const GPU_BUF_COPY_DST = 0x08;
const VB_SLOT_BUFFER_FLAG = 0x8000_0000;
// COPY_SRC | TEXTURE_BINDING | RENDER_ATTACHMENT for raster targets; STORAGE_BINDING for compute published textures.
const USAGE_WORK = 0x01 | 0x04 | 0x10;
const USAGE_PUBLISHED_COMPUTE = 0x01 | 0x04 | 0x08;
const USAGE_PUBLISHED_RASTER = 0x01 | 0x04 | 0x10;
// Distinguishes these pipelines from the scene's in the pipeline cache.
const PASS_ATTACHMENT_ID = 0x5749;

// Aligned to packages/shader/src/water-info-raster.wgsl vertex contract:
// `@location(0) position: vec4<f32>` (clip.xyz + captureDepth in w) and `@location(1) flow: vec2<f32>`.
const WGSL_RASTER = /* wgsl */ `
struct Raster {
  a: vec4<f32>, // x = height of the capture plane, m
};
@group(0) @binding(0) var<uniform> u: Raster;

struct VertexInput {
  @location(0) position: vec4<f32>,
  @location(1) flow: vec2<f32>,
};

struct VsOut {
  @builtin(position) position: vec4<f32>,
  @location(0) captureDepth: f32,
  @location(1) flow: vec2<f32>,
};

@vertex
fn vs_main(input: VertexInput) -> VsOut {
  var out: VsOut;
  out.position = vec4<f32>(input.position.xyz, 1.0);
  out.captureDepth = input.position.w;
  out.flow = input.flow;
  return out;
}

// R height in meters (capture plane minus captureDepth), GB flow (x, z) in m/s, A covered.
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  return vec4<f32>(u.a.x - in.captureDepth, in.flow, 1.0);
}
`;

const WGSL_MERGE_COMMON = /* wgsl */ `
struct Merge {
  a: vec4<f32>, // x = width, y = height, z = blur radius in texels
  b: vec4<f32>, // x = waterYMin, y = waterYMax, z = groundYMin, w = dilation offset m
};
struct WaterInfoMergeResult {
  info: vec4<f32>,
  bed: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: Merge;
@group(0) @binding(1) var t_ground: texture_2d<f32>;
@group(0) @binding(2) var t_water: texture_2d<f32>;
@group(0) @binding(3) var t_dilation: texture_2d<f32>;

fn eval_water_info_merge(p: vec2<i32>, size: vec2<i32>) -> WaterInfoMergeResult {
  let ground = textureLoad(t_ground, p, 0);
  let water = textureLoad(t_water, p, 0);
  let dilation = textureLoad(t_dilation, p, 0);
  let water_span = max(u.b.y - u.b.x, 1e-6);
  let ground_span = max(u.b.y - u.b.z, 1e-6);

  var flow = vec2<f32>(0.0);
  var height = 0.0;
  if (water.a > 0.5) {
    // Flow is averaged over the water texels of the blur window; the window stops at the edge.
    let radius = i32(u.a.z);
    var sum = vec2<f32>(0.0);
    var count = 0.0;
    for (var dy = -radius; dy <= radius; dy++) {
      for (var dx = -radius; dx <= radius; dx++) {
        let s = textureLoad(t_water, clamp(p + vec2<i32>(dx, dy), vec2<i32>(0), size - vec2<i32>(1)), 0);
        if (s.a > 0.5) {
          sum += s.yz;
          count += 1.0;
        }
      }
    }
    flow = sum / max(count, 1.0);
    height = clamp((water.r - u.b.x) / water_span, 0.0, 1.0);
  } else if (dilation.a > 0.5) {
    height = clamp((dilation.r - u.b.w - u.b.x) / water_span, 0.0, 1.0);
  }
  let ground_height = select(0.0, clamp((ground.r - u.b.z) / ground_span, 0.0, 1.0), ground.a > 0.5);
  let encoded_flow = clamp(flow / ${(WATER_INFO_MAX_VELOCITY_M_PER_SEC * 2).toFixed(2)} + vec2<f32>(0.5), vec2<f32>(0.0), vec2<f32>(1.0));
  let info = vec4<f32>(encoded_flow, height, ground_height);
  // The bed as water surfaces and the shallow solver read it: depth below the highest water
  // level at two ranges, and whether ground was drawn here.
  let bed_depth = u.b.y - ground.r;
  let has_ground = select(0.0, 1.0, ground.a > 0.5);
  let bed = vec4<f32>(
    clamp((bed_depth + 4.0) / 64.0, 0.0, 1.0) * has_ground,
    clamp((bed_depth + 1.0) / 6.0, 0.0, 1.0) * has_ground,
    has_ground,
    1.0,
  );
  return WaterInfoMergeResult(info, bed);
}
`;

const wgslMerge = (format: 'rgba16float' | 'rgba32float') => /* wgsl */ `
${WGSL_MERGE_COMMON}
@group(0) @binding(4) var out_info: texture_storage_2d<${format}, write>;
@group(0) @binding(5) var out_bed: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let size = vec2<i32>(i32(u.a.x), i32(u.a.y));
  let p = vec2<i32>(gid.xy);
  if (p.x >= size.x || p.y >= size.y) {
    return;
  }
  let merged = eval_water_info_merge(p, size);
  textureStore(out_info, p, merged.info);
  textureStore(out_bed, p, merged.bed);
}
`;

const WGSL_MERGE_RASTER = /* wgsl */ `
${WGSL_MERGE_COMMON}
struct MergeRasterOut {
  @location(0) info: vec4<f32>,
  @location(1) bed: vec4<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
  var positions = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0),
  );
  return vec4<f32>(positions[vid], 0.0, 1.0);
}

@fragment
fn fs_main(@builtin(position) pos: vec4<f32>) -> MergeRasterOut {
  let size = max(vec2<i32>(i32(u.a.x), i32(u.a.y)), vec2<i32>(1));
  let p = clamp(vec2<i32>(pos.xy), vec2<i32>(0), size - vec2<i32>(1));
  let merged = eval_water_info_merge(p, size);
  return MergeRasterOut(merged.info, merged.bed);
}
`;

/** The capture facts the passes read; a `WaterInfoContext` satisfies it. */
export interface WaterInfoCaptureContext {
  readonly centerXZ: readonly [number, number];
  readonly extentXZ: readonly [number, number];
  readonly widthPx: number;
  readonly heightPx: number;
  readonly format: 'rgba16f' | 'rgba32f';
  readonly waterYMinM: number;
  readonly waterYMaxM: number;
  readonly groundYMinM: number;
  readonly blurRadius: number;
  /** Changes whenever the streams or the facts above would give another picture. */
  readonly sourceDigest: string;
}

export interface WaterInfoCapture {
  /** Stable name of the capture: one Zone seen by one view. */
  readonly key: string;
  /** Captures of one group share size and format and are rasterised in the same frame. */
  readonly group: string;
  /** Vertex ranges of the water stream to draw; the whole stream when absent. */
  readonly waterDraws?: readonly { readonly firstVertex: number; readonly vertexCount: number }[];
  readonly context: WaterInfoCaptureContext;
  /** Height of the capture plane the streams measure their distance from, m. */
  readonly captureZM: number;
  /** Six floats per vertex: clip x, clip y, depth, distance below the plane, flow x, flow z. */
  readonly waterVertices: Float32Array;
  readonly groundVertices: Float32Array;
  readonly dilationVertices: Float32Array;
}

export type WaterInfoRefusal =
  | 'capture-capacity'
  /** Not a whole size between 1 and 4096 texels a side. */
  | 'size-unsupported'
  | 'vertex-capacity'
  /** Its size or format differs from the first capture of its group. */
  | 'group-mismatch'
  | 'texture-failed';

/**
 * The ground of a capture as water surfaces and the shallow solver sample it: R holds
 * `(d + 4) / 64` and G `(d + 1) / 6` for the depth `d` below `levelY`, B is 1 where ground
 * was drawn. RGBA16F, so it can be filtered on every device.
 */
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
  /** Captures whose current digest has not been rasterised yet. */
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
  /** Sets this frame's captures. A capture left out is retired and its texture freed. */
  set(captures: readonly WaterInfoCapture[]): {
    readonly accepted: readonly string[];
    readonly refused: readonly { readonly key: string; readonly reason: WaterInfoRefusal }[];
  };
  /** The published picture of a capture, once its current digest has been rasterised. */
  published(key: string): WaterInfoPublished | undefined;
  /**
   * The groups this frame rasterises, with their captures in pass order and the draws each
   * pass set encodes. Valid from `set` until the next `set`; the frame must still be submitted.
   */
  frameWork(): WaterInfoFrameWork | undefined;
  /** The frame that carried the work was submitted: a later frame without `set` encodes none. */
  submitted(): void;
  inspect(): WaterInfoKernelInspection;
  dispose(): void;
}

interface Slot {
  capture: WaterInfoCapture;
  texture: TextureId;
  /** The ground of the capture in the bed encoding, RGBA16F. */
  bed: TextureId;
  width: number;
  height: number;
  format: 'rgba16f' | 'rgba32f';
  /** Digest of the picture the texture holds; empty before the first raster. */
  renderedDigest: string;
  renderedContext: WaterInfoCaptureContext | undefined;
}

interface Work {
  readonly width: number;
  readonly height: number;
  readonly ground: TextureId;
  readonly water: TextureId;
  readonly dilation: TextureId;
  readonly depth: TextureId;
}

const texelBytes = (format: 'rgba16f' | 'rgba32f') => (format === 'rgba32f' ? 16 : 8);

function registerWaterInfoMergeShaders(
  assets: KernelAssetApi,
  supportsCompute: boolean,
  allowFloat32: boolean,
  programs: ShaderProgramId[],
): Result<Map<'rgba16f' | 'rgba32f', ShaderProgramId>, KernelError> {
  const merges = new Map<'rgba16f' | 'rgba32f', ShaderProgramId>();
  for (const format of ['rgba16f', 'rgba32f'] as const) {
    const gpuFormat: 'rgba16float' | 'rgba32float' =
      format === 'rgba32f' && allowFloat32 ? 'rgba32float' : 'rgba16float';
    const program = supportsCompute
      ? assets.registerShaderProgram({
          code: wgslMerge(gpuFormat),
          computeEntryPoint: 'cs_main',
          layoutFamilyId: 0,
          label: `${WATER_INFO_KERNEL_FEATURE}.merge.${format}`,
        })
      : assets.registerShaderProgram({
          code: WGSL_MERGE_RASTER,
          vertexEntryPoint: 'vs_main',
          fragmentEntryPoint: 'fs_main',
          layoutFamilyId: 0,
          colorFormats: [gpuFormat, 'rgba16float'],
          primitiveTopology: 'triangle-list',
          label: `${WATER_INFO_KERNEL_FEATURE}.merge-raster.${format}`,
        });
    if (!program.ok) return program;
    programs.push(program.value);
    merges.set(format, program.value);
  }
  return ok(merges);
}

function addWaterInfoMergePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  supportsCompute: boolean,
  index: number,
  format: 'rgba16f' | 'rgba32f',
  handles: {
    readonly ground: KernelGraphTextureHandle;
    readonly water: KernelGraphTextureHandle;
    readonly dilation: KernelGraphTextureHandle;
    readonly published: KernelGraphTextureHandle;
    readonly bed: KernelGraphTextureHandle;
  },
  mergeShader: ShaderProgramId,
  getSlot: () => Slot | undefined,
  hasWork: () => boolean,
  mergeUniform: Float32Array,
  mergeBytes: Uint8Array,
  onRasterised: () => void,
): Result<void, KernelError> {
  const fillMergeUniform = (slot: Slot): void => {
    const context = slot.capture.context;
    mergeUniform.set([
      slot.width,
      slot.height,
      Math.max(0, Math.min(8, Math.trunc(context.blurRadius))),
      0,
      context.waterYMinM,
      context.waterYMaxM,
      context.groundYMinM,
      WATER_INFO_DILATION_OFFSET_M,
    ]);
  };
  let bindings: BindingSetId | 0 = 0;
  if (!supportsCompute) {
    return builder.addRasterPass(`${WATER_INFO_MERGE_RASTER_LABEL}.${index}.${format}`, {
      reads: [handles.ground, handles.water, handles.dilation],
      colorAttachments: [
        {
          target: handles.published,
          loadOp: 'clear',
          storeOp: 'store',
          clearColor: [0.5, 0.5, 0, 0],
        },
        { target: handles.bed, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
      ],
      when: () => hasWork() && getSlot()?.format === format,
      prepare(_frame, res) {
        const slot = getSlot();
        if (slot === undefined) return;
        fillMergeUniform(slot);
        const slice = res.writeUniform(mergeBytes);
        const b = res.beginBindingSet();
        b.bindUniformSlice(0, slice.offset, slice.length);
        res.bindTexture(b, 1, handles.ground);
        res.bindTexture(b, 2, handles.water);
        res.bindTexture(b, 3, handles.dilation);
        bindings = b.finish();
      },
      encode(pass) {
        const slot = getSlot();
        if (slot === undefined || bindings === 0) return;
        pass.drawFullscreen(mergeShader, bindings);
        slot.renderedDigest = slot.capture.context.sourceDigest;
        slot.renderedContext = slot.capture.context;
        onRasterised();
      },
    });
  }
  return builder.addComputePass(`${WATER_INFO_KERNEL_FEATURE}.merge.${index}.${format}`, {
    textureReads: [handles.ground, handles.water, handles.dilation],
    textureWrites: [handles.published, handles.bed],
    when: () => hasWork() && getSlot()?.format === format,
    prepare(_frame, res) {
      const slot = getSlot();
      if (slot === undefined) return;
      fillMergeUniform(slot);
      const slice = res.writeUniform(mergeBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, slice.offset, slice.length);
      res.bindTexture(b, 1, handles.ground);
      res.bindTexture(b, 2, handles.water);
      res.bindTexture(b, 3, handles.dilation);
      res.bindTexture(b, 4, handles.published);
      res.bindTexture(b, 5, handles.bed);
      bindings = b.finish();
    },
    encode(pass) {
      const slot = getSlot();
      if (slot === undefined || bindings === 0) return;
      pass.dispatch(
        mergeShader,
        bindings,
        0,
        0,
        Math.ceil(slot.width / 8),
        Math.ceil(slot.height / 8),
        1,
      );
      slot.renderedDigest = slot.capture.context.sourceDigest;
      slot.renderedContext = slot.capture.context;
      onRasterised();
    },
  });
}

export function createWaterInfoKernelFeature(
  assets: KernelAssetApi,
  options: WaterInfoKernelFeatureOptions = {},
): Result<WaterInfoKernelFeatureHandle, KernelError> {
  const supportsCompute = options.supportsCompute !== false;
  const mode: WaterInfoExecutionMode = supportsCompute ? 'compute' : 'raster';
  const allowFloat32 = supportsCompute || options.rgba32floatRenderable !== false;
  const workFormat: 'rgba32float' | 'rgba16float' = allowFloat32 ? 'rgba32float' : 'rgba16float';
  const workFormatCode = allowFloat32 ? TEXTURE_FORMAT_RGBA32_FLOAT : TEXTURE_FORMAT_RGBA16_FLOAT;
  const publishedUsage = supportsCompute ? USAGE_PUBLISHED_COMPUTE : USAGE_PUBLISHED_RASTER;

  const programs: ShaderProgramId[] = [];
  const fail = (error: Result<never, KernelError>) => {
    for (const id of programs) assets.destroyShaderProgram(id);
    return error;
  };
  const raster = assets.registerShaderProgram({
    code: WGSL_RASTER,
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
    colorFormats: [workFormat],
    cullMode: 'none',
    primitiveTopology: 'triangle-list',
    // The highest surface is the nearest to the capture plane.
    // Less-or-equal: a surface exactly at the capture's lowest level has depth 1, the cleared value.
    depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less-equal' },
    label: `${WATER_INFO_KERNEL_FEATURE}.raster`,
  });
  if (!raster.ok) return raster;
  programs.push(raster.value);
  const mergesRes = registerWaterInfoMergeShaders(assets, supportsCompute, allowFloat32, programs);
  if (!mergesRes.ok) return fail(mergesRes);
  const merges = mergesRes.value;

  // What the depth attachment resolves to while no capture is being rasterised.
  const idleDepth = assets.createTexture({
    width: 1,
    height: 1,
    format: TEXTURE_FORMAT_DEPTH32_FLOAT,
    usage: 0x10,
    label: `${WATER_INFO_KERNEL_FEATURE}.idle-depth`,
  });
  if (!idleDepth.ok) return fail(idleDepth);

  const slots = new Map<string, Slot>();
  /** Work textures of each pass set, kept while captures exist. */
  const work: (Work | undefined)[] = [];
  let vertexBuffer: BufferId | undefined;
  let vertexBufferBytes = 0;
  /** The captures this frame rasterises, and where their streams start in the vertex buffer. */
  let current: {
    readonly slot: Slot;
    readonly firstGround: number;
    readonly firstWater: number;
    readonly firstDilation: number;
  }[] = [];
  let currentGroups: string[] = [];
  let uploaded = false;
  let rasterised = 0;
  const rasterUniform = new Float32Array(4);
  const mergeUniform = new Float32Array(8);
  const bytesOf = (floats: Float32Array) => new Uint8Array(floats.buffer);

  const releaseWork = (index: number): void => {
    const set = work[index];
    if (set === undefined) return;
    for (const id of [set.ground, set.water, set.dilation, set.depth]) assets.destroyTexture(id);
    work[index] = undefined;
  };
  const releaseAllWork = (): void => {
    for (let index = 0; index < work.length; index++) releaseWork(index);
  };

  const ensureWork = (index: number, width: number, height: number): boolean => {
    const held = work[index];
    if (held !== undefined && held.width === width && held.height === height) return true;
    releaseWork(index);
    const made: TextureId[] = [];
    for (const [label, format] of [
      ['ground', workFormatCode],
      ['water', workFormatCode],
      ['dilation', workFormatCode],
      ['depth', TEXTURE_FORMAT_DEPTH32_FLOAT],
    ] as const) {
      const texture = assets.createTexture({
        width,
        height,
        format,
        usage: label === 'depth' ? 0x10 : USAGE_WORK,
        label: `${WATER_INFO_KERNEL_FEATURE}.work.${label}`,
      });
      if (!texture.ok) {
        for (const id of made) assets.destroyTexture(id);
        return false;
      }
      made.push(texture.value);
    }
    work[index] = {
      width,
      height,
      ground: made[0] as TextureId,
      water: made[1] as TextureId,
      dilation: made[2] as TextureId,
      depth: made[3] as TextureId,
    };
    return true;
  };

  const ensureVertexBuffer = (bytes: number): boolean => {
    if (vertexBuffer !== undefined && vertexBufferBytes >= bytes) return true;
    if (vertexBuffer !== undefined) assets.destroyBuffer(vertexBuffer);
    vertexBuffer = undefined;
    // Grows in steps so a slowly growing capture does not reallocate every time.
    const size = Math.max(64 * 1024, 2 ** Math.ceil(Math.log2(bytes)));
    const buffer = assets.createBuffer({
      size,
      usage: GPU_BUF_VERTEX | GPU_BUF_COPY_DST,
      label: `${WATER_INFO_KERNEL_FEATURE}.vertices`,
    });
    if (!buffer.ok) return false;
    vertexBuffer = buffer.value;
    vertexBufferBytes = size;
    return true;
  };

  const vertexCount = (stream: Float32Array) => Math.floor(stream.length / FLOATS_PER_VERTEX);

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: WATER_INFO_KERNEL_FEATURE,
    stage: 'before-shadow',
    enabled: false,
    install(builder) {
      const imported = (
        label: string,
        format: 'rgba32float' | 'rgba16float' | 'depth32float',
        pick: () => TextureId | undefined,
      ) =>
        builder.importTexture(`${WATER_INFO_KERNEL_FEATURE}.${label}`, { format }, (frame) => {
          const picked = pick();
          return (
            picked ?? (format === 'depth32float' ? idleDepth.value : frame.defaultWhiteTexture)
          );
        });
      type Entry = (typeof current)[number];
      const waterRanges = (entry: Entry) =>
        entry.slot.capture.waterDraws ?? [
          { firstVertex: 0, vertexCount: vertexCount(entry.slot.capture.waterVertices) },
        ];
      const upload = (): void => {
        if (uploaded || vertexBuffer === undefined) return;
        for (const entry of current) {
          const { groundVertices, waterVertices, dilationVertices } = entry.slot.capture;
          for (const [first, data] of [
            [entry.firstGround, groundVertices],
            [entry.firstWater, waterVertices],
            [entry.firstDilation, dilationVertices],
          ] as const) {
            const length = vertexCount(data) * FLOATS_PER_VERTEX;
            if (length > 0)
              assets.writeBuffer(
                vertexBuffer,
                first * BYTES_PER_VERTEX,
                new Uint8Array(data.buffer, data.byteOffset, length * 4),
              );
          }
        }
        uploaded = true;
      };
      for (let index = 0; index < MAX_WATER_INFO_CAPTURES; index++) {
        // Each pass set has its own work textures, so sets never depend on each other's order.
        const ground = imported(`ground.${index}`, workFormat, () => work[index]?.ground);
        if (!ground.ok) return ground;
        const water = imported(`water.${index}`, workFormat, () => work[index]?.water);
        if (!water.ok) return water;
        const dilation = imported(`dilation.${index}`, workFormat, () => work[index]?.dilation);
        if (!dilation.ok) return dilation;
        const depth = imported(`depth.${index}`, 'depth32float', () => work[index]?.depth);
        if (!depth.ok) return depth;
        const streams = [
          {
            name: 'ground',
            target: ground.value,
            ranges: (entry: Entry) => [
              {
                firstVertex: entry.firstGround,
                vertexCount: vertexCount(entry.slot.capture.groundVertices),
              },
            ],
          },
          {
            name: 'water',
            target: water.value,
            ranges: (entry: Entry) =>
              waterRanges(entry).map((range) => ({
                firstVertex: entry.firstWater + range.firstVertex,
                vertexCount: range.vertexCount,
              })),
          },
          {
            name: 'dilation',
            target: dilation.value,
            ranges: (entry: Entry) => [
              {
                firstVertex: entry.firstDilation,
                vertexCount: vertexCount(entry.slot.capture.dilationVertices),
              },
            ],
          },
        ] as const;
        for (const stream of streams) {
          let bindings: BindingSetId | 0 = 0;
          const pass = builder.addRasterPass(
            `${WATER_INFO_KERNEL_FEATURE}.${stream.name}.${index}`,
            {
              colorAttachments: [
                {
                  target: stream.target,
                  loadOp: 'clear',
                  storeOp: 'store',
                  clearColor: [0, 0, 0, 0],
                },
              ],
              depthAttachment: {
                target: depth.value,
                loadOp: 'clear',
                storeOp: 'store',
                clearDepth: 1,
              },
              when: () => current[index] !== undefined && work[index] !== undefined,
              prepare(_frame, res) {
                const entry = current[index];
                if (entry === undefined) return;
                upload();
                rasterUniform[0] = entry.slot.capture.captureZM;
                const slice = res.writeUniform(bytesOf(rasterUniform));
                bindings = res
                  .beginBindingSet()
                  .bindUniformSlice(0, slice.offset, slice.length)
                  .finish();
              },
              encode(pass) {
                const entry = current[index];
                if (entry === undefined || vertexBuffer === undefined || bindings === 0) return;
                let bound = false;
                for (const range of stream.ranges(entry)) {
                  if (range.vertexCount <= 0) continue;
                  if (!bound) {
                    pass.setShaderPipeline(raster.value, 0, PASS_ATTACHMENT_ID, 1);
                    pass.setBindGroup(0, bindings);
                    pass.setVertexBuffer((0 | VB_SLOT_BUFFER_FLAG) >>> 0, vertexBuffer);
                    bound = true;
                  }
                  pass.draw(range.vertexCount, 1, range.firstVertex, 0);
                }
              },
            },
          );
          if (!pass.ok) return pass;
        }

        for (const format of ['rgba16f', 'rgba32f'] as const) {
          const published = imported(
            `published.${index}.${format}`,
            format === 'rgba32f' && allowFloat32 ? 'rgba32float' : 'rgba16float',
            () =>
              current[index]?.slot.format === format ? current[index]?.slot.texture : undefined,
          );
          if (!published.ok) return published;
          const bed = imported(`bed.${index}.${format}`, 'rgba16float', () =>
            current[index]?.slot.format === format ? current[index]?.slot.bed : undefined,
          );
          if (!bed.ok) return bed;
          const merge = addWaterInfoMergePass(
            builder,
            supportsCompute,
            index,
            format,
            {
              ground: ground.value,
              water: water.value,
              dilation: dilation.value,
              published: published.value,
              bed: bed.value,
            },
            merges.get(format) as ShaderProgramId,
            () => current[index]?.slot,
            () => work[index] !== undefined,
            mergeUniform,
            bytesOf(mergeUniform),
            () => {
              rasterised++;
            },
          );
          if (!merge.ok) return merge;
        }
      }
      return ok(undefined);
    },
  };

  const releaseSlot = (slot: Slot): void => {
    assets.destroyTexture(slot.texture);
    assets.destroyTexture(slot.bed);
  };

  const bytes = (): number => {
    let total = vertexBufferBytes;
    for (const set of work) if (set !== undefined) total += set.width * set.height * (3 * 16 + 4);
    for (const slot of slots.values())
      total += slot.width * slot.height * (texelBytes(slot.format) + 8);
    return total;
  };

  const isPending = (slot: Slot) => slot.renderedDigest !== slot.capture.context.sourceDigest;

  return ok({
    mode,
    feature,
    set(captures) {
      const accepted: string[] = [];
      const refused: { key: string; reason: WaterInfoRefusal }[] = [];
      const live = new Set<string>();
      type Capture = (typeof captures)[number];
      /** Why a capture cannot be taken as described, before any slot is touched. */
      const refusalOf = (capture: Capture): WaterInfoRefusal | undefined => {
        const { widthPx: width, heightPx: height, format } = capture.context;
        if (
          !Number.isInteger(width) ||
          !Number.isInteger(height) ||
          width < 1 ||
          height < 1 ||
          width > 4096 ||
          height > 4096
        )
          return 'size-unsupported';
        const vertexBytes =
          (vertexCount(capture.groundVertices) +
            vertexCount(capture.waterVertices) +
            vertexCount(capture.dilationVertices)) *
          BYTES_PER_VERTEX;
        if (vertexBytes > MAX_WATER_INFO_VERTEX_BYTES) return 'vertex-capacity';
        const peer = captures.find((other) => other.group === capture.group);
        return peer !== undefined &&
          (peer.context.widthPx !== width ||
            peer.context.heightPx !== height ||
            peer.context.format !== format)
          ? 'group-mismatch'
          : undefined;
      };
      /** The capture's slot, replaced when its size or format changed and created when new. */
      const obtainSlot = (capture: Capture): Slot | WaterInfoRefusal => {
        const { widthPx: width, heightPx: height, format } = capture.context;
        const held = slots.get(capture.key);
        if (
          held !== undefined &&
          held.width === width &&
          held.height === height &&
          held.format === format
        )
          return held;
        if (held !== undefined) {
          releaseSlot(held);
          slots.delete(capture.key);
        }
        if (live.size >= MAX_WATER_INFO_CAPTURES) return 'capture-capacity';
        const texture = assets.createTexture({
          width,
          height,
          format:
            format === 'rgba32f' && allowFloat32
              ? TEXTURE_FORMAT_RGBA32_FLOAT
              : TEXTURE_FORMAT_RGBA16_FLOAT,
          usage: publishedUsage,
          label: `${WATER_INFO_KERNEL_FEATURE}.published`,
        });
        const bed = assets.createTexture({
          width,
          height,
          format: TEXTURE_FORMAT_RGBA16_FLOAT,
          usage: publishedUsage,
          label: `${WATER_INFO_KERNEL_FEATURE}.bed`,
        });
        if (!texture.ok || !bed.ok) {
          if (texture.ok) assets.destroyTexture(texture.value);
          if (bed.ok) assets.destroyTexture(bed.value);
          return 'texture-failed';
        }
        const slot: Slot = {
          capture,
          texture: texture.value,
          bed: bed.value,
          width,
          height,
          format,
          renderedDigest: '',
          renderedContext: undefined,
        };
        slots.set(capture.key, slot);
        return slot;
      };
      for (const capture of captures) {
        const slot = refusalOf(capture) ?? obtainSlot(capture);
        if (typeof slot === 'string') {
          refused.push({ key: capture.key, reason: slot });
          continue;
        }
        slot.capture = capture;
        live.add(capture.key);
        accepted.push(capture.key);
      }
      for (const [key, slot] of slots) {
        if (live.has(key)) continue;
        releaseSlot(slot);
        slots.delete(key);
      }
      // Every group that holds an out-of-date picture is rasterised whole, this frame.
      current = [];
      currentGroups = [];
      uploaded = false;
      let vertices = 0;
      for (const pendingSlot of slots.values()) {
        const group = pendingSlot.capture.group;
        if (!isPending(pendingSlot) || currentGroups.includes(group)) continue;
        currentGroups.push(group);
        for (const slot of slots.values()) {
          if (slot.capture.group !== group) continue;
          const firstGround = vertices;
          const firstWater = firstGround + vertexCount(slot.capture.groundVertices);
          const firstDilation = firstWater + vertexCount(slot.capture.waterVertices);
          vertices = firstDilation + vertexCount(slot.capture.dilationVertices);
          current.push({ slot, firstGround, firstWater, firstDilation });
        }
      }
      const overCapacity = vertices * BYTES_PER_VERTEX > MAX_WATER_INFO_VERTEX_BYTES;
      if (
        current.length > 0 &&
        (overCapacity ||
          !current.every(({ slot }, index) => ensureWork(index, slot.width, slot.height)) ||
          !ensureVertexBuffer(Math.max(1, vertices) * BYTES_PER_VERTEX))
      ) {
        for (const { slot } of current)
          refused.push({
            key: slot.capture.key,
            reason: overCapacity ? 'vertex-capacity' : 'texture-failed',
          });
        current = [];
        currentGroups = [];
      }
      if (slots.size === 0) {
        releaseAllWork();
        if (vertexBuffer !== undefined) assets.destroyBuffer(vertexBuffer);
        vertexBuffer = undefined;
        vertexBufferBytes = 0;
      }
      return { accepted, refused };
    },
    published(key) {
      const slot = slots.get(key);
      const context = slot?.renderedContext;
      if (slot === undefined || context === undefined) return undefined;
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
      if (current.length === 0) return undefined;
      const draws = (stream: Float32Array) => (vertexCount(stream) > 0 ? 1 : 0);
      return {
        groups: currentGroups,
        captures: current.map(({ slot }) => ({
          key: slot.capture.key,
          group: slot.capture.group,
          groundDraws: draws(slot.capture.groundVertices),
          waterDraws:
            slot.capture.waterDraws?.filter((range) => range.vertexCount > 0).length ??
            draws(slot.capture.waterVertices),
          dilationDraws: draws(slot.capture.dilationVertices),
        })),
      };
    },
    submitted() {
      current = [];
      currentGroups = [];
    },
    inspect() {
      let pending = 0;
      for (const slot of slots.values()) if (isPending(slot)) pending++;
      return { mode, captures: slots.size, pending, bytes: bytes(), rasterised };
    },
    dispose() {
      for (const slot of slots.values()) releaseSlot(slot);
      slots.clear();
      releaseAllWork();
      if (vertexBuffer !== undefined) assets.destroyBuffer(vertexBuffer);
      vertexBuffer = undefined;
      assets.destroyTexture(idleDepth.value);
      for (const id of programs) assets.destroyShaderProgram(id);
    },
  });
}
