import {
  buildVisibilityCompactShadeProgram,
  packVisibilityDrawRows,
  packVisibilityMeshSlices,
  packVisibilityShadeUniform,
  VISIBILITY_DRAW_ROW_BYTES,
  VISIBILITY_INDEX_KIND_NONE,
  VISIBILITY_INDEX_KIND_UINT16,
  VISIBILITY_INDIRECT_ARGS_STRIDE_BYTES,
  VISIBILITY_MESH_SLICE_BYTES,
  VISIBILITY_SHADE_BINDING_BIN_META,
  VISIBILITY_SHADE_BINDING_DRAW_ROWS,
  VISIBILITY_SHADE_BINDING_HIT_TEXTURE,
  VISIBILITY_SHADE_BINDING_INDEX_WORDS,
  VISIBILITY_SHADE_BINDING_MATERIAL_UNIFORM,
  VISIBILITY_SHADE_BINDING_MESH_SLICES,
  VISIBILITY_SHADE_BINDING_OUT_GBUFFER_A,
  VISIBILITY_SHADE_BINDING_OUT_GBUFFER_B,
  VISIBILITY_SHADE_BINDING_OUT_GBUFFER_C,
  VISIBILITY_SHADE_BINDING_OUT_GBUFFER_D,
  VISIBILITY_SHADE_BINDING_OUT_HDR,
  VISIBILITY_SHADE_BINDING_SCENE_OBJECTS,
  VISIBILITY_SHADE_BINDING_SHADE_UNIFORM,
  VISIBILITY_SHADE_BINDING_VERTEX_WORDS,
  VISIBILITY_SHADE_BINDING_VIEW_UNIFORM,
  VISIBILITY_SHADE_BINDING_WORK_ITEMS,
} from '@forgeax/engine-shader/feature-vis-buffer';
import {
  type BuiltCompactShadeProgram,
  buildStandardMaterial4BglWgsl,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packFiveStreamStatic24B,
  packKernelMeshChannels,
  packKernelMeshVertices,
  packStandardViewTailUniforms,
  packWaveETier1MaterialParams,
  resolveMaterialGroup1Plan,
  type StandardMaterialShaderBuildInput,
  StandardMaterialTextureSlot,
  type VisibilityDrawRow,
  type VisibilityMeshSlice,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { KernelViewUniform } from '../pipeline/shared-shaders.js';
import {
  VERTEX_LAYOUT_ID_LEGACY_STATIC_48,
  VERTEX_LAYOUT_ID_STATIC_PACKED_24,
} from '../pso-key.js';
import {
  type CompactGbufferTargetBuffers,
  evaluateCompactGbufferParity,
} from './visibility-buffer-parity-helpers.js';

const SCENE_OBJECT_FLOATS = 24;
const SCENE_OBJECT_BYTES = 96;

interface MipTextureInput {
  readonly width: number;
  readonly height: number;
  readonly format?: GPUTextureFormat | undefined;
  readonly mips: readonly Uint8Array[];
}

interface DrawSpec {
  readonly bin: number;
  readonly materialIndex: number;
  readonly meshIndex: number;
  readonly objectIndex: number;
  readonly frontFace?: 'ccw' | 'cw' | undefined;
}

interface MeshResourceSpec {
  readonly rawVertexBytes: Uint8Array;
  readonly vertexLayoutId: number;
  readonly vertexStride: number;
  readonly vertexCount: number;
  readonly firstVertex?: number | undefined;
  readonly vertexStreams?:
    | readonly {
        readonly offset: number;
        readonly arrayStride: number;
        readonly attributes: readonly GPUVertexAttribute[];
      }[]
    | undefined;
  readonly indexArray?: Uint16Array | Uint32Array | undefined;
  readonly firstIndex?: number | undefined;
  readonly indexCount?: number | undefined;
  readonly baseVertex?: number | undefined;
}

interface MaterialSpec {
  readonly shaderInput: StandardMaterialShaderBuildInput;
  readonly paramInput: Parameters<typeof packWaveETier1MaterialParams>[0];
  readonly slotTextures?: Partial<Record<number, GPUTextureView>> | undefined;
  readonly sampler?: GPUSampler | undefined;
  readonly frontFace?: 'ccw' | 'cw' | undefined;
}

interface ParityRunConfig {
  readonly width: number;
  readonly height: number;
  readonly viewport?: readonly [number, number, number, number] | undefined;
  readonly maxWorkgroupsX?: number | undefined;
  readonly viewUniform: KernelViewUniform;
  readonly objects: readonly {
    readonly world: Float32Array;
    readonly tint?: readonly [number, number, number, number] | undefined;
    readonly receiveShadows?: boolean | undefined;
  }[];
  readonly meshes: readonly MeshResourceSpec[];
  readonly materials: readonly MaterialSpec[];
  readonly draws: readonly DrawSpec[];
}

interface ParityRunOutput {
  readonly hit: Uint32Array;
  readonly binMeta: Uint32Array;
  readonly indirectArgs: Uint32Array;
  readonly reference: CompactGbufferTargetBuffers;
  readonly candidate: CompactGbufferTargetBuffers;
}

function align256(bytes: number): number {
  return (bytes + 255) & ~255;
}

function align4(bytes: number): number {
  return (bytes + 3) & ~3;
}

async function requestStorageCapableDevice(): Promise<GPUDevice> {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Dawn WebGPU adapter unavailable');
  const maxStorageTex = Math.max(5, Math.min(8, adapter.limits.maxStorageTexturesPerShaderStage));
  return adapter.requestDevice({
    requiredLimits: {
      maxStorageTexturesPerShaderStage: maxStorageTex,
    },
  });
}

function uploadBuffer(
  device: GPUDevice,
  bytes: ArrayBufferView,
  usage: GPUBufferUsageFlags,
  minSize = 16,
): GPUBuffer {
  const byteLen = Math.max(minSize, align4(bytes.byteLength));
  const buf = device.createBuffer({ size: byteLen, usage: usage | GPUBufferUsage.COPY_DST });
  const padded = new Uint8Array(byteLen);
  padded.set(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  device.queue.writeBuffer(buf, 0, padded);
  return buf;
}

function createSolidTextureView(
  device: GPUDevice,
  rgba: readonly [number, number, number, number],
  format: GPUTextureFormat = 'rgba8unorm',
): GPUTextureView {
  const tex = device.createTexture({
    size: [2, 2],
    format,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const data = new Uint8Array(2 * 2 * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = rgba[0];
    data[i + 1] = rgba[1];
    data[i + 2] = rgba[2];
    data[i + 3] = rgba[3];
  }
  device.queue.writeTexture({ texture: tex }, data, { bytesPerRow: 8 }, [2, 2]);
  return tex.createView();
}

function createMipTextureView(device: GPUDevice, spec: MipTextureInput): GPUTextureView {
  const tex = device.createTexture({
    size: [spec.width, spec.height],
    mipLevelCount: spec.mips.length,
    format: spec.format ?? 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  for (let level = 0; level < spec.mips.length; level++) {
    const mw = Math.max(1, spec.width >> level);
    const mh = Math.max(1, spec.height >> level);
    const data = spec.mips[level];
    if (data !== undefined) {
      device.queue.writeTexture({ texture: tex, mipLevel: level }, data, { bytesPerRow: mw * 4 }, [
        mw,
        mh,
      ]);
    }
  }
  return tex.createView();
}

function packSceneObjectsBuffer(objects: ParityRunConfig['objects']): Uint8Array {
  const f32 = new Float32Array(Math.max(1, objects.length) * SCENE_OBJECT_FLOATS);
  const u32 = new Uint32Array(f32.buffer);
  for (let i = 0; i < objects.length; i++) {
    const obj = objects[i];
    if (obj === undefined) continue;
    const base = i * SCENE_OBJECT_FLOATS;
    f32.set(obj.world, base);
    const tint = obj.tint ?? [1, 1, 1, 1];
    f32[base + 16] = tint[0];
    f32[base + 17] = tint[1];
    f32[base + 18] = tint[2];
    f32[base + 19] = tint[3];
    // params1: x = lodCoverage (0.0), y = ~receiverMask (0 -> 0xffffffff), z = receiveShadows (1.0), w = slot (0)
    f32[base + 20] = 0;
    u32[base + 21] = 0;
    f32[base + 22] = obj.receiveShadows === false ? 2.0 : 1.0;
    f32[base + 23] = 0;
  }
  return new Uint8Array(f32.buffer);
}

const VISIBILITY_RASTER_PULL_WGSL = /* wgsl */ `
struct ViewUniformHead {
  view_proj: mat4x4<f32>,
};
struct SceneObjectGpu {
  world: mat4x4<f32>,
  params0: vec4<f32>,
  params1: vec4<f32>,
};
struct VisDrawUniform {
  // x: drawRow, y: bin, z: objectIndex, w: indexKind (0=none, 1=u16, 2=u32)
  drawMeta: vec4<u32>,
  // x: vertexByteBase, y: vertexStride, z: vertexCount, w: indexByteBase
  sliceMeta0: vec4<u32>,
  // x: baseVertex (bitcast i32), y: splitTf32 (0 or 1), z: firstVertex, w: pad
  sliceMeta1: vec4<u32>,
};
struct VisOut {
  @invariant @builtin(position) pos: vec4<f32>,
  @location(0) @interpolate(flat) hit: vec2<u32>,
  @location(1) @interpolate(flat) mask: u32,
};

@group(0) @binding(0) var<uniform> u_view: ViewUniformHead;
@group(0) @binding(1) var<uniform> u_draw: VisDrawUniform;
@group(0) @binding(2) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(0) @binding(3) var<storage, read> s_vertices: array<u32>;
@group(0) @binding(4) var<storage, read> s_indices: array<u32>;

fn loadPulledVertexIndex(corner: u32) -> u32 {
  let kind = u_draw.drawMeta.w;
  if (kind == 0u) {
    return u_draw.sliceMeta1.z + corner;
  }
  var rawIdx = 0u;
  if (kind == 1u) {
    let byteOff = u_draw.sliceMeta0.w + corner * 2u;
    let word = s_indices[byteOff >> 2u];
    rawIdx = select(word & 0xffffu, (word >> 16u) & 0xffffu, (byteOff & 2u) != 0u);
  } else {
    rawIdx = s_indices[(u_draw.sliceMeta0.w >> 2u) + corner];
  }
  return u32(i32(rawIdx) + bitcast<i32>(u_draw.sliceMeta1.x));
}

@vertex
fn vs_vis(@builtin(vertex_index) corner: u32) -> VisOut {
  let vIdx = loadPulledVertexIndex(corner);
  let baseWord = u_draw.sliceMeta0.x >> 2u;
  let isSplit = u_draw.sliceMeta1.y != 0u;
  let strideWords = select(u_draw.sliceMeta0.y >> 2u, 3u, isSplit);
  let pw = baseWord + vIdx * strideWords;
  let localPos = vec3<f32>(
    bitcast<f32>(s_vertices[pw]),
    bitcast<f32>(s_vertices[pw + 1u]),
    bitcast<f32>(s_vertices[pw + 2u]),
  );
  let obj = s_objects[u_draw.drawMeta.z];
  let clip = u_view.view_proj * (obj.world * vec4<f32>(localPos, 1.0));
  return VisOut(clip, vec2<u32>(u_draw.drawMeta.x + 1u, corner / 3u), u_draw.drawMeta.y + 1u);
}

struct VisFragOut {
  @location(0) hit: vec2<u32>,
  @location(1) mask: u32,
};

@fragment
fn fs_vis(in: VisOut) -> VisFragOut {
  return VisFragOut(in.hit, in.mask);
}
`;

const MATERIAL_BINNING_WGSL = /* wgsl */ `
struct BinningUniform {
  // x: viewOriginX, y: viewOriginY, z: viewWidth, w: viewHeight
  viewRect: vec4<u32>,
  // x: binCount, y: maxWorkgroupsX, z: pad, w: pad
  limits: vec4<u32>,
};
struct VisibilityBinMeta {
  start: u32,
  count: u32,
  gx: u32,
  flags: u32,
};

@group(0) @binding(0) var<uniform> u_bin: BinningUniform;
@group(0) @binding(1) var t_mask: texture_2d<u32>;
@group(0) @binding(2) var<storage, read_write> s_counts: array<atomic<u32>>;
@group(0) @binding(3) var<storage, read_write> s_cursors: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> s_allocator: atomic<u32>;
@group(0) @binding(5) var<storage, read_write> s_meta: array<VisibilityBinMeta>;
@group(0) @binding(6) var<storage, read_write> s_args: array<u32>;
@group(0) @binding(7) var<storage, read_write> s_work: array<u32>;

@compute @workgroup_size(8, 8)
fn cs_count(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= u_bin.viewRect.z || gid.y >= u_bin.viewRect.w) {
    return;
  }
  let px = vec2<i32>(i32(u_bin.viewRect.x + gid.x), i32(u_bin.viewRect.y + gid.y));
  let m = textureLoad(t_mask, px, 0).x;
  if (m != 0u && (m - 1u) < u_bin.limits.x) {
    atomicAdd(&s_counts[m - 1u], 1u);
  }
}

@compute @workgroup_size(64)
fn cs_reserve(@builtin(global_invocation_id) gid: vec3<u32>) {
  let bin = gid.x;
  if (bin >= u_bin.limits.x) {
    return;
  }
  let n = atomicLoad(&s_counts[bin]);
  let start = atomicAdd(&s_allocator, n);
  let groups = (n + 63u) >> 6u;
  let maxGx = max(u_bin.limits.y, 1u);
  let gx = min(groups, maxGx);
  let gy = select((groups + gx - 1u) / gx, 1u, groups == 0u);
  s_meta[bin] = VisibilityBinMeta(start, n, gx, 0u);
  let argBase = bin * 4u;
  s_args[argBase] = gx;
  s_args[argBase + 1u] = gy;
  s_args[argBase + 2u] = 1u;
  s_args[argBase + 3u] = 0u;
}

@compute @workgroup_size(8, 8)
fn cs_scatter(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= u_bin.viewRect.z || gid.y >= u_bin.viewRect.w) {
    return;
  }
  let px = vec2<i32>(i32(u_bin.viewRect.x + gid.x), i32(u_bin.viewRect.y + gid.y));
  let m = textureLoad(t_mask, px, 0).x;
  if (m != 0u && (m - 1u) < u_bin.limits.x) {
    let bin = m - 1u;
    let slot = atomicAdd(&s_cursors[bin], 1u);
    let bin_meta = s_meta[bin];
    if (slot < bin_meta.count) {
      s_work[bin_meta.start + slot] = gid.y * u_bin.viewRect.z + gid.x;
    }
  }
}
`;

function createCompactGbufferTextures(
  device: GPUDevice,
  width: number,
  height: number,
  withStorage: boolean,
): {
  readonly hdr: GPUTexture;
  readonly a: GPUTexture;
  readonly b: GPUTexture;
  readonly c: GPUTexture;
  readonly d: GPUTexture;
} {
  const usage =
    GPUTextureUsage.RENDER_ATTACHMENT |
    GPUTextureUsage.COPY_SRC |
    GPUTextureUsage.TEXTURE_BINDING |
    (withStorage ? GPUTextureUsage.STORAGE_BINDING : 0);
  const mk = (format: GPUTextureFormat) =>
    device.createTexture({ size: [width, height], format, usage });
  return {
    hdr: mk('rgba16float'),
    a: mk('r32uint'),
    b: mk('r32uint'),
    c: mk('r32uint'),
    d: mk('r32uint'),
  };
}

function copyCompactTargetsToReadback(
  encoder: GPUCommandEncoder,
  device: GPUDevice,
  width: number,
  height: number,
  targets: ReturnType<typeof createCompactGbufferTextures>,
): {
  readonly hdrBuf: GPUBuffer;
  readonly wordBufs: readonly [GPUBuffer, GPUBuffer, GPUBuffer, GPUBuffer];
  readonly hdrRowBytes: number;
  readonly wordRowBytes: number;
} {
  const hdrRowBytes = align256(width * 8);
  const wordRowBytes = align256(width * 4);
  const hdrBuf = device.createBuffer({
    size: hdrRowBytes * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  encoder.copyTextureToBuffer(
    { texture: targets.hdr },
    { buffer: hdrBuf, bytesPerRow: hdrRowBytes, rowsPerImage: height },
    [width, height],
  );
  const texList = [targets.a, targets.b, targets.c, targets.d] as const;
  const wordBufs = texList.map((texture) => {
    const buf = device.createBuffer({
      size: wordRowBytes * height,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    encoder.copyTextureToBuffer(
      { texture },
      { buffer: buf, bytesPerRow: wordRowBytes, rowsPerImage: height },
      [width, height],
    );
    return buf;
  }) as unknown as readonly [GPUBuffer, GPUBuffer, GPUBuffer, GPUBuffer];
  return { hdrBuf, wordBufs, hdrRowBytes, wordRowBytes };
}

async function mapCompactTargets(
  width: number,
  height: number,
  copied: ReturnType<typeof copyCompactTargetsToReadback>,
): Promise<CompactGbufferTargetBuffers> {
  await copied.hdrBuf.mapAsync(GPUMapMode.READ);
  const hdrRaw = new Uint8Array(copied.hdrBuf.getMappedRange());
  const hdrColor = new Uint16Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const rowU16 = new Uint16Array(
      hdrRaw.buffer,
      hdrRaw.byteOffset + y * copied.hdrRowBytes,
      width * 4,
    );
    hdrColor.set(rowU16, y * width * 4);
  }
  copied.hdrBuf.unmap();

  const unpackWords = async (buf: GPUBuffer): Promise<Uint32Array> => {
    await buf.mapAsync(GPUMapMode.READ);
    const raw = new Uint8Array(buf.getMappedRange());
    const out = new Uint32Array(width * height);
    for (let y = 0; y < height; y++) {
      const rowU32 = new Uint32Array(raw.buffer, raw.byteOffset + y * copied.wordRowBytes, width);
      out.set(rowU32, y * width);
    }
    buf.unmap();
    return out;
  };

  const [gbufferA, gbufferB, gbufferC, gbufferD] = await Promise.all(
    copied.wordBufs.map((b) => unpackWords(b)),
  );
  return { hdrColor, gbufferA, gbufferB, gbufferC, gbufferD };
}

function buildRasterGroup1Entries(
  plan: ReturnType<typeof resolveMaterialGroup1Plan>,
  matUbo: GPUBuffer,
  slotViews: Partial<Record<number, GPUTextureView>>,
  defaultWhite: GPUTextureView,
  defaultFlatNormal: GPUTextureView,
  sampler: GPUSampler,
): GPUBindGroupEntry[] {
  const viewForSlot = (slot: number) =>
    slotViews[slot] ??
    (slot === StandardMaterialTextureSlot.normal ||
    slot === StandardMaterialTextureSlot.clearcoatNormal
      ? defaultFlatNormal
      : defaultWhite);

  if (plan.tierIndex === 0) {
    return [
      { binding: 0, resource: { buffer: matUbo } },
      { binding: 1, resource: viewForSlot(StandardMaterialTextureSlot.baseColor) },
      { binding: 2, resource: sampler },
      { binding: 3, resource: viewForSlot(StandardMaterialTextureSlot.normal) },
      { binding: 4, resource: viewForSlot(StandardMaterialTextureSlot.metallicRoughness) },
      { binding: 5, resource: viewForSlot(StandardMaterialTextureSlot.emissive) },
      { binding: 6, resource: viewForSlot(StandardMaterialTextureSlot.occlusion) },
    ];
  }
  const entries: GPUBindGroupEntry[] = [{ binding: 0, resource: { buffer: matUbo } }];
  for (const slot of plan.activeSlots) {
    const b = plan.textureBindingBySlot.get(slot);
    if (b !== undefined) entries.push({ binding: b, resource: viewForSlot(slot) });
  }
  const seenSmp = new Set<number>();
  for (const slot of plan.activeSlots) {
    const sb = plan.samplerBindingBySlot.get(slot);
    if (sb !== undefined && !seenSmp.has(sb)) {
      seenSmp.add(sb);
      entries.push({ binding: sb, resource: sampler });
    }
  }
  return entries;
}

function buildComputeGroup0Entries(
  prog: BuiltCompactShadeProgram,
  coreResources: Readonly<Record<number, GPUBindingResource>>,
  slotViews: Partial<Record<number, GPUTextureView>>,
  defaultWhite: GPUTextureView,
  defaultFlatNormal: GPUTextureView,
  sampler: GPUSampler,
): GPUBindGroupEntry[] {
  const entries: GPUBindGroupEntry[] = [];
  for (const bDesc of prog.bindings) {
    const core = coreResources[bDesc.binding];
    if (core !== undefined) {
      entries.push({ binding: bDesc.binding, resource: core });
      continue;
    }
    if (bDesc.kind === 'material-sampler') {
      entries.push({ binding: bDesc.binding, resource: sampler });
      continue;
    }
    if (bDesc.kind === 'material-texture') {
      const slot = bDesc.materialSlot ?? 0;
      const view =
        slotViews[slot] ??
        (slot === StandardMaterialTextureSlot.normal ||
        slot === StandardMaterialTextureSlot.clearcoatNormal
          ? defaultFlatNormal
          : defaultWhite);
      entries.push({ binding: bDesc.binding, resource: view });
    }
  }
  return entries;
}

interface PackedGpuMeshPages {
  readonly meshSlices: readonly VisibilityMeshSlice[];
  readonly meshVbOffsets: readonly number[];
  readonly meshIbOffsets: readonly number[];
  readonly vertexPageBuf: GPUBuffer;
  readonly indexPageBuf: GPUBuffer;
  readonly meshSlicesBuf: GPUBuffer;
}

interface PreparedGpuParityMaterial {
  readonly spec: GpuMaterialSpec;
  readonly plan: ReturnType<typeof resolveMaterialGroup1Plan>;
  readonly matUbo: GPUBuffer;
  readonly rasterPso: GPURenderPipeline;
  readonly hasInstancePayload: boolean;
  readonly computeProgram: VisibilityCompactShadeProgram;
  readonly computePso: GPUComputePipeline;
}

interface DefaultGpuTextureResources {
  readonly defaultWhite: GPUTextureView;
  readonly defaultFlatNormal: GPUTextureView;
  readonly defaultSampler: GPUSampler;
}

function concatPaddedByteChunks(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
  const merged = new Uint8Array(Math.max(16, totalBytes));
  let cursor = 0;
  for (const chunk of chunks) {
    merged.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return merged;
}

function resolveMeshIndexKind(indexArray: Uint16Array | Uint32Array | undefined): 0 | 1 | 2 {
  if (indexArray === undefined) return VISIBILITY_INDEX_KIND_NONE;
  return indexArray instanceof Uint32Array ? 2 : VISIBILITY_INDEX_KIND_UINT16;
}

function packSingleMeshEntry(
  m: GpuMeshSpec,
  vByteCursor: number,
  iByteCursor: number,
): {
  readonly slice: VisibilityMeshSlice;
  readonly vPadded: Uint8Array;
  readonly ibPadded: Uint8Array | undefined;
} {
  const vPadded = new Uint8Array(align4(m.rawVertexBytes.byteLength));
  vPadded.set(m.rawVertexBytes);

  const firstVertex = m.firstVertex ?? 0;
  const indexKind = resolveMeshIndexKind(m.indexArray);
  const isIndexed = indexKind !== VISIBILITY_INDEX_KIND_NONE;
  const indexElemBytes = indexKind === 2 ? 4 : 2;
  const firstIndex = m.firstIndex ?? 0;
  const indexCount =
    m.indexArray !== undefined ? (m.indexCount ?? m.indexArray.length - firstIndex) : 0;

  let sliceIndexByteBase = 0;
  let ibPadded: Uint8Array | undefined;
  if (m.indexArray !== undefined) {
    sliceIndexByteBase = iByteCursor + firstIndex * indexElemBytes;
    const rawIb = new Uint8Array(
      m.indexArray.buffer,
      m.indexArray.byteOffset,
      m.indexArray.byteLength,
    );
    ibPadded = new Uint8Array(align4(rawIb.byteLength));
    ibPadded.set(rawIb);
  }

  const shiftNonIndexed = !isIndexed && firstVertex > 0;
  const slice: VisibilityMeshSlice = {
    vertexByteBase: shiftNonIndexed ? vByteCursor + firstVertex * m.vertexStride : vByteCursor,
    vertexStride: m.vertexStride,
    vertexCount: shiftNonIndexed ? m.vertexCount - firstVertex : m.vertexCount,
    indexByteBase: sliceIndexByteBase,
    indexCount,
    indexKind,
    baseVertex: m.baseVertex ?? 0,
    layoutId: m.vertexLayoutId,
  };
  return { slice, vPadded, ibPadded };
}

function packGpuMeshPages(device: GPUDevice, meshes: readonly GpuMeshSpec[]): PackedGpuMeshPages {
  const vChunks: Uint8Array[] = [];
  const iChunks: Uint8Array[] = [];
  let vByteCursor = 0;
  let iByteCursor = 0;
  const meshSlices: VisibilityMeshSlice[] = [];
  const meshVbOffsets: number[] = [];
  const meshIbOffsets: number[] = [];

  for (const m of meshes) {
    meshVbOffsets.push(vByteCursor);
    meshIbOffsets.push(iByteCursor);
    const entry = packSingleMeshEntry(m, vByteCursor, iByteCursor);
    meshSlices.push(entry.slice);
    vChunks.push(entry.vPadded);
    vByteCursor += entry.vPadded.byteLength;
    if (entry.ibPadded !== undefined) {
      iChunks.push(entry.ibPadded);
      iByteCursor += entry.ibPadded.byteLength;
    }
  }

  const vertexPageBuf = uploadBuffer(
    device,
    concatPaddedByteChunks(vChunks, vByteCursor),
    GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE,
  );
  const indexPageBuf = uploadBuffer(
    device,
    concatPaddedByteChunks(iChunks, iByteCursor),
    GPUBufferUsage.INDEX | GPUBufferUsage.STORAGE,
  );
  const meshSlicesBuf = uploadBuffer(
    device,
    packVisibilityMeshSlices(meshSlices),
    GPUBufferUsage.STORAGE,
    VISIBILITY_MESH_SLICE_BYTES,
  );
  return {
    meshSlices,
    meshVbOffsets,
    meshIbOffsets,
    vertexPageBuf,
    indexPageBuf,
    meshSlicesBuf,
  };
}

function prepareSingleGpuParityMaterial(
  device: GPUDevice,
  mat: GpuMaterialSpec,
  matIdx: number,
): PreparedGpuParityMaterial {
  const rasterBuilt = buildStandardMaterial4BglWgsl({
    ...mat.shaderInput,
    pass: 'deferred-gbuffer-compact',
  });
  const plan = resolveMaterialGroup1Plan(mat.shaderInput, rasterBuilt.programKey);
  const uboFloats = packWaveETier1MaterialParams(mat.paramInput, plan);
  const matUbo = uploadBuffer(device, uboFloats, GPUBufferUsage.UNIFORM, 320);

  const rasterMod = device.createShaderModule({
    label: `ref-gbuf-${matIdx}`,
    code: rasterBuilt.wgsl,
  });
  const rasterPso = device.createRenderPipeline({
    label: `ref-pso-${matIdx}`,
    layout: 'auto',
    vertex: {
      module: rasterMod,
      entryPoint: rasterBuilt.vertexEntryPoint,
      buffers: [...rasterBuilt.vertexBufferLayouts],
    },
    fragment: {
      module: rasterMod,
      entryPoint: rasterBuilt.fragmentEntryPoint,
      targets: [
        { format: 'rgba16float' },
        { format: 'r32uint' },
        { format: 'r32uint' },
        { format: 'r32uint' },
        { format: 'r32uint' },
      ],
    },
    primitive: {
      topology: 'triangle-list',
      frontFace: mat.frontFace ?? 'ccw',
      cullMode: 'back',
    },
    depthStencil: {
      format: 'depth32float',
      depthWriteEnabled: true,
      depthCompare: 'greater-equal',
    },
  });

  const computeRes = buildVisibilityCompactShadeProgram({
    ...mat.shaderInput,
    includeIndexBuffer: true,
  });
  if (!computeRes.ok) {
    throw new Error(`Material ${matIdx} rejected unexpectedly: ${computeRes.rejection.detail}`);
  }
  const computeMod = device.createShaderModule({
    label: `cand-shade-${matIdx}`,
    code: computeRes.program.wgsl,
  });
  const computePso = device.createComputePipeline({
    label: `cand-compute-pso-${matIdx}`,
    layout: 'auto',
    compute: { module: computeMod, entryPoint: computeRes.program.entryPoint },
  });

  return {
    spec: mat,
    plan,
    matUbo,
    rasterPso,
    hasInstancePayload: rasterBuilt.wgsl.includes('_fx_instance_meta('),
    computeProgram: computeRes.program,
    computePso,
  };
}

function createCompactColorClearAttachments(
  targets: ReturnType<typeof createCompactGbufferTextures>,
): GPURenderPassColorAttachment[] {
  return [targets.hdr, targets.a, targets.b, targets.c, targets.d].map((tex) => ({
    view: tex.createView(),
    loadOp: 'clear',
    clearValue: [0, 0, 0, 0],
    storeOp: 'store',
  }));
}

function bindAndIssueReferenceMeshDraw(
  pass: GPURenderPassEncoder,
  drawIdx: number,
  meshIndex: number,
  meshSpec: GpuMeshSpec,
  pages: PackedGpuMeshPages,
): void {
  const vbBase = pages.meshVbOffsets[meshIndex] ?? 0;
  if (meshSpec.vertexStreams !== undefined) {
    meshSpec.vertexStreams.forEach((st, slotIdx) => {
      pass.setVertexBuffer(slotIdx, pages.vertexPageBuf, vbBase + st.offset);
    });
  } else {
    pass.setVertexBuffer(0, pages.vertexPageBuf, vbBase);
  }

  if (meshSpec.indexArray === undefined) {
    const firstVertex = meshSpec.firstVertex ?? 0;
    pass.draw(meshSpec.vertexCount - firstVertex, 1, firstVertex, drawIdx);
    return;
  }
  const ibBase = pages.meshIbOffsets[meshIndex] ?? 0;
  const fmt = meshSpec.indexArray instanceof Uint32Array ? 'uint32' : 'uint16';
  const firstIndex = meshSpec.firstIndex ?? 0;
  const indexCount = meshSpec.indexCount ?? meshSpec.indexArray.length - firstIndex;
  pass.setIndexBuffer(pages.indexPageBuf, fmt, ibBase);
  pass.drawIndexed(indexCount, 1, firstIndex, meshSpec.baseVertex ?? 0, drawIdx);
}

function encodeReferenceRasterPass(
  encoder: GPUCommandEncoder,
  device: GPUDevice,
  cfg: ParityRunConfig,
  vp: readonly [number, number, number, number],
  refTargets: ReturnType<typeof createCompactGbufferTextures>,
  refDepth: GPUTexture,
  preparedMats: readonly PreparedGpuParityMaterial[],
  pages: PackedGpuMeshPages,
  viewBuf: GPUBuffer,
  objectsBuf: GPUBuffer,
  instanceRowsBuf: GPUBuffer,
  defaults: DefaultGpuTextureResources,
): void {
  const [vpX, vpY, vpW, vpH] = vp;
  const pass = encoder.beginRenderPass({
    colorAttachments: createCompactColorClearAttachments(refTargets),
    depthStencilAttachment: {
      view: refDepth.createView(),
      depthLoadOp: 'clear',
      depthClearValue: 0,
      depthStoreOp: 'store',
    },
  });
  pass.setViewport(vpX, vpY, vpW, vpH, 0, 1);

  const instancePayloadBuf = uploadBuffer(device, new Uint32Array(4), GPUBufferUsage.STORAGE, 16);

  for (let drawIdx = 0; drawIdx < cfg.draws.length; drawIdx++) {
    const d = cfg.draws[drawIdx];
    const pm = d !== undefined ? preparedMats[d.materialIndex] : undefined;
    const meshSpec = d !== undefined ? cfg.meshes[d.meshIndex] : undefined;
    if (d === undefined || pm === undefined || meshSpec === undefined) continue;

    pass.setPipeline(pm.rasterPso);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: pm.rasterPso.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: viewBuf } }],
      }),
    );
    pass.setBindGroup(
      1,
      device.createBindGroup({
        layout: pm.rasterPso.getBindGroupLayout(1),
        entries: buildRasterGroup1Entries(
          pm.plan,
          pm.matUbo,
          pm.spec.slotTextures ?? {},
          defaults.defaultWhite,
          defaults.defaultFlatNormal,
          pm.spec.sampler ?? defaults.defaultSampler,
        ),
      }),
    );
    pass.setBindGroup(
      2,
      device.createBindGroup({
        layout: pm.rasterPso.getBindGroupLayout(2),
        entries: pm.hasInstancePayload
          ? [
              { binding: 0, resource: { buffer: objectsBuf } },
              { binding: 29, resource: { buffer: instancePayloadBuf } },
            ]
          : [{ binding: 0, resource: { buffer: objectsBuf } }],
      }),
    );
    pass.setBindGroup(
      3,
      device.createBindGroup({
        layout: pm.rasterPso.getBindGroupLayout(3),
        entries: [{ binding: 0, resource: { buffer: instanceRowsBuf } }],
      }),
    );
    bindAndIssueReferenceMeshDraw(pass, drawIdx, d.meshIndex, meshSpec, pages);
  }
  pass.end();
}

function packVisibilityDrawPullUniform(
  drawIdx: number,
  d: GpuDrawSpec,
  meshSpec: GpuMeshSpec,
  slice: VisibilityMeshSlice,
  rawVbBase: number,
): Uint32Array {
  const isSplit = (meshSpec.vertexLayoutId & 0xff) === VERTEX_LAYOUT_ID_STATIC_PACKED_24;
  const drawUboWords = new Uint32Array(12);
  const dv = new DataView(drawUboWords.buffer);
  drawUboWords[0] = drawIdx;
  drawUboWords[1] = d.bin;
  drawUboWords[2] = d.objectIndex;
  drawUboWords[3] = slice.indexKind;
  drawUboWords[4] = rawVbBase;
  drawUboWords[5] = slice.vertexStride;
  drawUboWords[6] = meshSpec.vertexCount;
  drawUboWords[7] = slice.indexByteBase;
  dv.setInt32(32, slice.baseVertex, true);
  drawUboWords[9] = isSplit ? 1 : 0;
  drawUboWords[10] = meshSpec.firstVertex ?? 0;
  return drawUboWords;
}

function encodeVisibilityRasterPass(
  encoder: GPUCommandEncoder,
  device: GPUDevice,
  cfg: ParityRunConfig,
  vp: readonly [number, number, number, number],
  candTargets: ReturnType<typeof createCompactGbufferTextures>,
  visHitTex: GPUTexture,
  visMaskTex: GPUTexture,
  visDepth: GPUTexture,
  preparedMats: readonly PreparedGpuParityMaterial[],
  pages: PackedGpuMeshPages,
  viewBuf: GPUBuffer,
  objectsBuf: GPUBuffer,
): void {
  const [vpX, vpY, vpW, vpH] = vp;
  const initPass = encoder.beginRenderPass({
    colorAttachments: createCompactColorClearAttachments(candTargets),
  });
  initPass.end();

  const visMod = device.createShaderModule({
    label: 'vis-raster-pull',
    code: VISIBILITY_RASTER_PULL_WGSL,
  });
  const makeVisPso = (frontFace: 'ccw' | 'cw') =>
    device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: visMod, entryPoint: 'vs_vis' },
      fragment: {
        module: visMod,
        entryPoint: 'fs_vis',
        targets: [{ format: 'rg32uint' }, { format: 'r32uint' }],
      },
      primitive: { topology: 'triangle-list', frontFace, cullMode: 'back' },
      depthStencil: {
        format: 'depth32float',
        depthWriteEnabled: true,
        depthCompare: 'greater-equal',
      },
    });
  const visPsoCcw = makeVisPso('ccw');
  const visPsoCw = makeVisPso('cw');

  const visPass = encoder.beginRenderPass({
    colorAttachments: [
      {
        view: visHitTex.createView(),
        loadOp: 'clear',
        clearValue: [0, 0, 0, 0],
        storeOp: 'store',
      },
      {
        view: visMaskTex.createView(),
        loadOp: 'clear',
        clearValue: [0, 0, 0, 0],
        storeOp: 'store',
      },
    ],
    depthStencilAttachment: {
      view: visDepth.createView(),
      depthLoadOp: 'clear',
      depthClearValue: 0,
      depthStoreOp: 'store',
    },
  });
  visPass.setViewport(vpX, vpY, vpW, vpH, 0, 1);

  for (let drawIdx = 0; drawIdx < cfg.draws.length; drawIdx++) {
    const d = cfg.draws[drawIdx];
    const meshSpec = d !== undefined ? cfg.meshes[d.meshIndex] : undefined;
    const slice = d !== undefined ? pages.meshSlices[d.meshIndex] : undefined;
    const pm = d !== undefined ? preparedMats[d.materialIndex] : undefined;
    if (d === undefined || meshSpec === undefined || slice === undefined || pm === undefined) {
      continue;
    }

    const ff = d.frontFace ?? pm.spec.frontFace ?? 'ccw';
    const pso = ff === 'cw' ? visPsoCw : visPsoCcw;
    const rawVbBase = pages.meshVbOffsets[d.meshIndex] ?? 0;
    const drawUbo = uploadBuffer(
      device,
      packVisibilityDrawPullUniform(drawIdx, d, meshSpec, slice, rawVbBase),
      GPUBufferUsage.UNIFORM,
      48,
    );

    visPass.setPipeline(pso);
    visPass.setBindGroup(
      0,
      device.createBindGroup({
        layout: pso.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: viewBuf } },
          { binding: 1, resource: { buffer: drawUbo } },
          { binding: 2, resource: { buffer: objectsBuf } },
          { binding: 3, resource: { buffer: pages.vertexPageBuf } },
          { binding: 4, resource: { buffer: pages.indexPageBuf } },
        ],
      }),
    );
    const cornerCount =
      slice.indexKind === VISIBILITY_INDEX_KIND_NONE ? slice.vertexCount : slice.indexCount;
    visPass.draw(cornerCount, 1, 0, 0);
  }
  visPass.end();
}

function encodeMaterialBinningPasses(
  encoder: GPUCommandEncoder,
  device: GPUDevice,
  vp: readonly [number, number, number, number],
  binCount: number,
  maxWorkgroupsX: number,
  visMaskTex: GPUTexture,
): {
  readonly binMetaBuf: GPUBuffer;
  readonly indirectArgsBuf: GPUBuffer;
  readonly workBuf: GPUBuffer;
} {
  const [vpX, vpY, vpW, vpH] = vp;
  const countsBuf = device.createBuffer({
    size: Math.max(16, binCount * 4),
    usage: GPUBufferUsage.STORAGE,
  });
  const cursorsBuf = device.createBuffer({
    size: Math.max(16, binCount * 4),
    usage: GPUBufferUsage.STORAGE,
  });
  const allocatorBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE });
  const binMetaBuf = device.createBuffer({
    size: Math.max(16, binCount * 16),
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const indirectArgsBuf = device.createBuffer({
    size: Math.max(16, binCount * VISIBILITY_INDIRECT_ARGS_STRIDE_BYTES),
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC,
  });
  const workBuf = device.createBuffer({
    size: Math.max(16, vpW * vpH * 4),
    usage: GPUBufferUsage.STORAGE,
  });

  const binUniformWords = new Uint32Array([vpX, vpY, vpW, vpH, binCount, maxWorkgroupsX, 0, 0]);
  const binUbo = uploadBuffer(device, binUniformWords, GPUBufferUsage.UNIFORM, 32);
  const binMod = device.createShaderModule({ label: 'mat-binning', code: MATERIAL_BINNING_WGSL });
  const countPso = device.createComputePipeline({
    layout: 'auto',
    compute: { module: binMod, entryPoint: 'cs_count' },
  });
  const reservePso = device.createComputePipeline({
    layout: 'auto',
    compute: { module: binMod, entryPoint: 'cs_reserve' },
  });
  const scatterPso = device.createComputePipeline({
    layout: 'auto',
    compute: { module: binMod, entryPoint: 'cs_scatter' },
  });

  const gx8 = Math.ceil(vpW / 8);
  const gy8 = Math.ceil(vpH / 8);

  const pCount = encoder.beginComputePass();
  pCount.setPipeline(countPso);
  pCount.setBindGroup(
    0,
    device.createBindGroup({
      layout: countPso.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: binUbo } },
        { binding: 1, resource: visMaskTex.createView() },
        { binding: 2, resource: { buffer: countsBuf } },
      ],
    }),
  );
  pCount.dispatchWorkgroups(gx8, gy8);
  pCount.end();

  const pReserve = encoder.beginComputePass();
  pReserve.setPipeline(reservePso);
  pReserve.setBindGroup(
    0,
    device.createBindGroup({
      layout: reservePso.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: binUbo } },
        { binding: 2, resource: { buffer: countsBuf } },
        { binding: 4, resource: { buffer: allocatorBuf } },
        { binding: 5, resource: { buffer: binMetaBuf } },
        { binding: 6, resource: { buffer: indirectArgsBuf } },
      ],
    }),
  );
  pReserve.dispatchWorkgroups(Math.ceil(binCount / 64));
  pReserve.end();

  const pScatter = encoder.beginComputePass();
  pScatter.setPipeline(scatterPso);
  pScatter.setBindGroup(
    0,
    device.createBindGroup({
      layout: scatterPso.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: binUbo } },
        { binding: 1, resource: visMaskTex.createView() },
        { binding: 3, resource: { buffer: cursorsBuf } },
        { binding: 5, resource: { buffer: binMetaBuf } },
        { binding: 7, resource: { buffer: workBuf } },
      ],
    }),
  );
  pScatter.dispatchWorkgroups(gx8, gy8);
  pScatter.end();

  return { binMetaBuf, indirectArgsBuf, workBuf };
}

function encodeCandidateShadePass(
  encoder: GPUCommandEncoder,
  device: GPUDevice,
  cfg: ParityRunConfig,
  vp: readonly [number, number, number, number],
  binCount: number,
  candTargets: ReturnType<typeof createCompactGbufferTextures>,
  visHitTex: GPUTexture,
  binning: {
    readonly binMetaBuf: GPUBuffer;
    readonly indirectArgsBuf: GPUBuffer;
    readonly workBuf: GPUBuffer;
  },
  pages: PackedGpuMeshPages,
  drawRowsBuf: GPUBuffer,
  viewBuf: GPUBuffer,
  objectsBuf: GPUBuffer,
  preparedMats: readonly PreparedGpuParityMaterial[],
  defaults: DefaultGpuTextureResources,
): void {
  const [vpX, vpY, vpW, vpH] = vp;
  const shadePass = encoder.beginComputePass();
  const candHdrView = candTargets.hdr.createView();
  const candAView = candTargets.a.createView();
  const candBView = candTargets.b.createView();
  const candCView = candTargets.c.createView();
  const candDView = candTargets.d.createView();
  const hitView = visHitTex.createView();

  for (let bin = 0; bin < binCount; bin++) {
    const drawForBin = cfg.draws.find((d) => d.bin === bin);
    const matIdx = drawForBin?.materialIndex ?? Math.min(bin, preparedMats.length - 1);
    const pm = preparedMats[matIdx];
    if (pm === undefined) continue;

    const shadeUbo = uploadBuffer(
      device,
      packVisibilityShadeUniform({
        binIndex: bin,
        workWidth: vpW,
        viewportOriginX: vpX,
        viewportOriginY: vpY,
        viewportWidth: vpW,
        viewportHeight: vpH,
        frontFace: drawForBin?.frontFace ?? pm.spec.frontFace ?? 'ccw',
      }),
      GPUBufferUsage.UNIFORM,
      32,
    );

    const coreResources: Record<number, GPUBindingResource> = {
      [VISIBILITY_SHADE_BINDING_VIEW_UNIFORM]: { buffer: viewBuf },
      [VISIBILITY_SHADE_BINDING_SHADE_UNIFORM]: { buffer: shadeUbo },
      [VISIBILITY_SHADE_BINDING_MATERIAL_UNIFORM]: { buffer: pm.matUbo },
      [VISIBILITY_SHADE_BINDING_HIT_TEXTURE]: hitView,
      [VISIBILITY_SHADE_BINDING_BIN_META]: { buffer: binning.binMetaBuf },
      [VISIBILITY_SHADE_BINDING_WORK_ITEMS]: { buffer: binning.workBuf },
      [VISIBILITY_SHADE_BINDING_DRAW_ROWS]: { buffer: drawRowsBuf },
      [VISIBILITY_SHADE_BINDING_MESH_SLICES]: { buffer: pages.meshSlicesBuf },
      [VISIBILITY_SHADE_BINDING_SCENE_OBJECTS]: { buffer: objectsBuf },
      [VISIBILITY_SHADE_BINDING_VERTEX_WORDS]: { buffer: pages.vertexPageBuf },
      [VISIBILITY_SHADE_BINDING_INDEX_WORDS]: { buffer: pages.indexPageBuf },
      [VISIBILITY_SHADE_BINDING_OUT_HDR]: candHdrView,
      [VISIBILITY_SHADE_BINDING_OUT_GBUFFER_A]: candAView,
      [VISIBILITY_SHADE_BINDING_OUT_GBUFFER_B]: candBView,
      [VISIBILITY_SHADE_BINDING_OUT_GBUFFER_C]: candCView,
      [VISIBILITY_SHADE_BINDING_OUT_GBUFFER_D]: candDView,
    };

    const entries = buildComputeGroup0Entries(
      pm.computeProgram,
      coreResources,
      pm.spec.slotTextures ?? {},
      defaults.defaultWhite,
      defaults.defaultFlatNormal,
      pm.spec.sampler ?? defaults.defaultSampler,
    );
    shadePass.setPipeline(pm.computePso);
    shadePass.setBindGroup(
      0,
      device.createBindGroup({
        layout: pm.computePso.getBindGroupLayout(0),
        entries,
      }),
    );
    shadePass.dispatchWorkgroupsIndirect(
      binning.indirectArgsBuf,
      bin * VISIBILITY_INDIRECT_ARGS_STRIDE_BYTES,
    );
  }
  shadePass.end();
}

async function mapHitRg32UintBuffer(
  hitReadBuf: GPUBuffer,
  width: number,
  height: number,
  hitRowBytes: number,
): Promise<Uint32Array> {
  await hitReadBuf.mapAsync(GPUMapMode.READ);
  const hitRaw = new Uint8Array(hitReadBuf.getMappedRange());
  const hit = new Uint32Array(width * height * 2);
  for (let y = 0; y < height; y++) {
    const row = new Uint32Array(hitRaw.buffer, hitRaw.byteOffset + y * hitRowBytes, width * 2);
    hit.set(row, y * width * 2);
  }
  hitReadBuf.unmap();
  return hit;
}

async function mapUint32BufferCopy(readBuf: GPUBuffer): Promise<Uint32Array> {
  await readBuf.mapAsync(GPUMapMode.READ);
  const out = new Uint32Array(readBuf.getMappedRange().slice(0));
  readBuf.unmap();
  return out;
}

async function runCompactGbufferParityOnGpu(
  device: GPUDevice,
  cfg: ParityRunConfig,
): Promise<ParityRunOutput> {
  const { width, height } = cfg;
  const vp = cfg.viewport ?? [0, 0, width, height];
  device.pushErrorScope('validation');

  const defaults: DefaultGpuTextureResources = {
    defaultWhite: createSolidTextureView(device, [255, 255, 255, 255]),
    defaultFlatNormal: createSolidTextureView(device, [128, 128, 255, 255]),
    defaultSampler: device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      addressModeU: 'repeat',
      addressModeV: 'repeat',
    }),
  };

  const viewBuf = uploadBuffer(device, cfg.viewUniform.bytes, GPUBufferUsage.UNIFORM, 2048);
  const objectsBuf = uploadBuffer(
    device,
    packSceneObjectsBuffer(cfg.objects),
    GPUBufferUsage.STORAGE,
    SCENE_OBJECT_BYTES,
  );
  const instanceRowWords = new Uint32Array(Math.max(1, cfg.draws.length));
  cfg.draws.forEach((d, idx) => {
    instanceRowWords[idx] = d.objectIndex >>> 0;
  });
  const instanceRowsBuf = uploadBuffer(device, instanceRowWords, GPUBufferUsage.STORAGE, 16);

  const pages = packGpuMeshPages(device, cfg.meshes);
  const drawRows: VisibilityDrawRow[] = cfg.draws.map((d) => ({
    bin: d.bin,
    meshSlice: d.meshIndex,
    instanceRow: d.objectIndex,
    materialRow: d.materialIndex,
  }));
  const drawRowsBuf = uploadBuffer(
    device,
    packVisibilityDrawRows(
      drawRows.length > 0 ? drawRows : [{ bin: 0, meshSlice: 0, instanceRow: 0, materialRow: 0 }],
    ),
    GPUBufferUsage.STORAGE,
    VISIBILITY_DRAW_ROW_BYTES,
  );

  const preparedMats = cfg.materials.map((mat, matIdx) =>
    prepareSingleGpuParityMaterial(device, mat, matIdx),
  );

  const refTargets = createCompactGbufferTextures(device, width, height, false);
  const candTargets = createCompactGbufferTextures(device, width, height, true);
  const refDepth = device.createTexture({
    size: [width, height],
    format: 'depth32float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT,
  });
  const visDepth = device.createTexture({
    size: [width, height],
    format: 'depth32float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT,
  });
  const visHitTex = device.createTexture({
    size: [width, height],
    format: 'rg32uint',
    usage:
      GPUTextureUsage.RENDER_ATTACHMENT |
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.COPY_SRC,
  });
  const visMaskTex = device.createTexture({
    size: [width, height],
    format: 'r32uint',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });

  const encoder = device.createCommandEncoder();
  encodeReferenceRasterPass(
    encoder,
    device,
    cfg,
    vp,
    refTargets,
    refDepth,
    preparedMats,
    pages,
    viewBuf,
    objectsBuf,
    instanceRowsBuf,
    defaults,
  );
  encodeVisibilityRasterPass(
    encoder,
    device,
    cfg,
    vp,
    candTargets,
    visHitTex,
    visMaskTex,
    visDepth,
    preparedMats,
    pages,
    viewBuf,
    objectsBuf,
  );

  const maxBinFromDraws = cfg.draws.reduce((acc, d) => Math.max(acc, d.bin + 1), 0);
  const binCount = Math.max(1, cfg.materials.length, maxBinFromDraws);
  const binning = encodeMaterialBinningPasses(
    encoder,
    device,
    vp,
    binCount,
    cfg.maxWorkgroupsX ?? 65535,
    visMaskTex,
  );
  encodeCandidateShadePass(
    encoder,
    device,
    cfg,
    vp,
    binCount,
    candTargets,
    visHitTex,
    binning,
    pages,
    drawRowsBuf,
    viewBuf,
    objectsBuf,
    preparedMats,
    defaults,
  );

  const hitRowBytes = align256(width * 8);
  const hitReadBuf = device.createBuffer({
    size: hitRowBytes * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  encoder.copyTextureToBuffer(
    { texture: visHitTex },
    { buffer: hitReadBuf, bytesPerRow: hitRowBytes, rowsPerImage: height },
    [width, height],
  );
  const metaReadBuf = device.createBuffer({
    size: binning.binMetaBuf.size,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  encoder.copyBufferToBuffer(binning.binMetaBuf, 0, metaReadBuf, 0, binning.binMetaBuf.size);
  const argsReadBuf = device.createBuffer({
    size: binning.indirectArgsBuf.size,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  encoder.copyBufferToBuffer(
    binning.indirectArgsBuf,
    0,
    argsReadBuf,
    0,
    binning.indirectArgsBuf.size,
  );

  const refCopied = copyCompactTargetsToReadback(encoder, device, width, height, refTargets);
  const candCopied = copyCompactTargetsToReadback(encoder, device, width, height, candTargets);

  device.queue.submit([encoder.finish()]);
  const gpuError = await device.popErrorScope();
  if (gpuError !== null) {
    throw new Error(`GPU validation error in parity run: ${gpuError.message}`);
  }

  const [hit, binMeta, indirectArgs, reference, candidate] = await Promise.all([
    mapHitRg32UintBuffer(hitReadBuf, width, height, hitRowBytes),
    mapUint32BufferCopy(metaReadBuf),
    mapUint32BufferCopy(argsReadBuf),
    mapCompactTargets(width, height, refCopied),
    mapCompactTargets(width, height, candCopied),
  ]);
  return { hit, binMeta, indirectArgs, reference, candidate };
}

function buildBoxFilteredCheckerMipChain(
  baseSize: number,
  cells: number,
  colA: readonly [number, number, number],
  colB: readonly [number, number, number],
): readonly Uint8Array[] {
  const mips: Uint8Array[] = [];
  const mip0 = new Uint8Array(baseSize * baseSize * 4);
  const cellPx = Math.max(1, Math.floor(baseSize / cells));
  for (let y = 0; y < baseSize; y++) {
    for (let x = 0; x < baseSize; x++) {
      const even = ((Math.floor(x / cellPx) + Math.floor(y / cellPx)) & 1) === 0;
      const c = even ? colA : colB;
      const off = (y * baseSize + x) * 4;
      mip0[off] = c[0];
      mip0[off + 1] = c[1];
      mip0[off + 2] = c[2];
      mip0[off + 3] = 255;
    }
  }
  mips.push(mip0);
  let prev = mip0;
  let prevSize = baseSize;
  while (prevSize > 1) {
    const nextSize = prevSize >> 1;
    const next = new Uint8Array(nextSize * nextSize * 4);
    for (let y = 0; y < nextSize; y++) {
      for (let x = 0; x < nextSize; x++) {
        const dst = (y * nextSize + x) * 4;
        for (let c = 0; c < 4; c++) {
          const s00 = prev[(y * 2 * prevSize + x * 2) * 4 + c] ?? 0;
          const s10 = prev[(y * 2 * prevSize + (x * 2 + 1)) * 4 + c] ?? 0;
          const s01 = prev[((y * 2 + 1) * prevSize + x * 2) * 4 + c] ?? 0;
          const s11 = prev[((y * 2 + 1) * prevSize + (x * 2 + 1)) * 4 + c] ?? 0;
          next[dst + c] = Math.round((s00 + s10 + s01 + s11) * 0.25);
        }
      }
    }
    mips.push(next);
    prev = next;
    prevSize = nextSize;
  }
  return mips;
}

function buildDistinctColorMipChain(baseSize: number): readonly Uint8Array[] {
  const levelColors: readonly (readonly [number, number, number])[] = [
    [235, 65, 55],
    [55, 205, 115],
    [65, 130, 245],
    [235, 195, 45],
    [195, 75, 225],
    [70, 220, 225],
    [240, 240, 240],
  ];
  const mips: Uint8Array[] = [];
  let size = baseSize;
  let level = 0;
  while (size >= 1) {
    const data = new Uint8Array(size * size * 4);
    const tint = levelColors[Math.min(level, levelColors.length - 1)] ?? [200, 200, 200];
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const checker = ((x + y) & 1) === 0 ? 1.0 : 0.42;
        const off = (y * size + x) * 4;
        data[off] = Math.round(tint[0] * checker);
        data[off + 1] = Math.round(tint[1] * checker);
        data[off + 2] = Math.round(tint[2] * checker);
        data[off + 3] = 255;
      }
    }
    mips.push(data);
    if (size === 1) break;
    size >>= 1;
    level += 1;
  }
  return mips;
}

describe('Visibility Buffer real Dawn GPU analytic derivatives & 5-target Compact GBuffer parity', {
  timeout: 120_000,
}, () => {
  it('matches hardware fs_gbuffer_compact on oblique perspective checkerboard + mip pyramid + affine UV transform + jittered sub-viewport', async () => {
    const device = await requestStorageCapableDevice();
    const width = 120;
    const height = 88;
    const viewport: readonly [number, number, number, number] = [12, 8, 96, 72];

    const camPos: readonly [number, number, number] = [0, 0.25, 2.2];
    const view = new Float32Array(16);
    const proj = new Float32Array(16);
    const viewProj = new Float32Array(16);
    kernelMat4LookAt(camPos, [0, -0.1, -1.5], [0, 1, 0], view);
    kernelMat4Perspective((56 * Math.PI) / 180, viewport[2] / viewport[3], 0.15, 30, proj);
    // Sub-pixel TAA/TemporalUpscaler camera jitter baked into projection matrix
    proj[8] += 0.37 / viewport[2];
    proj[9] -= 0.29 / viewport[3];
    kernelMat4Multiply(proj, view, viewProj);

    const viewUbo = new KernelViewUniform();
    viewUbo.begin({ viewProj, position: camPos, exposure: 1.25 });

    // Oblique perspective quad receding from z = +0.9 (near camera) to z = -3.8 (far, higher mip!)
    const quadVerts = packKernelMeshVertices(
      [-1.35, -0.95, 0.9, 1.35, -0.95, 0.9, 1.85, 1.35, -3.8, -1.85, 1.35, -3.8],
      [0, 0.85, 0.5268, 0, 0.85, 0.5268, 0, 0.85, 0.5268, 0, 0.85, 0.5268],
      [0, 0, 1, 0, 1, 1, 0, 1],
    );
    const mipAlbedo = createMipTextureView(device, {
      width: 64,
      height: 64,
      mips: buildBoxFilteredCheckerMipChain(64, 16, [235, 220, 195], [45, 95, 185]),
    });
    // Rainbow mip-level diagnostic on emissive: mip 0 is red, mip 1 is green, mip 2 is blue!
    const emissiveTex = createMipTextureView(device, {
      width: 32,
      height: 32,
      mips: buildDistinctColorMipChain(32),
    });

    const rot = 0.42;
    const c = Math.cos(rot);
    const s = Math.sin(rot);
    // Affine UV transform with scale (3.2, 2.4), rotation 0.42 rad, AND large non-zero translation (0.73, -1.41)
    const uvTransform: readonly [number, number, number, number, number, number] = [
      3.2 * c,
      3.2 * s,
      -2.4 * s,
      2.4 * c,
      0.73,
      -1.41,
    ];

    const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const result = await runCompactGbufferParityOnGpu(device, {
      width,
      height,
      viewport,
      viewUniform: viewUbo,
      objects: [{ world: identity }],
      meshes: [
        {
          rawVertexBytes: new Uint8Array(quadVerts.buffer),
          vertexLayoutId: VERTEX_LAYOUT_ID_LEGACY_STATIC_48,
          vertexStride: 48,
          vertexCount: 4,
          indexArray: new Uint16Array([0, 1, 2, 0, 2, 3]),
        },
      ],
      materials: [
        {
          shaderInput: { shadingModel: 'standard' },
          paramInput: {
            key: 'mat:oblique-checker',
            baseColor: [0.95, 0.92, 0.88, 1],
            roughness: 0.34,
            metallic: 0.25,
            emissive: [0.18, 0.12, 0.22],
            uvTransform,
            flipYBaseColor: true,
          },
          slotTextures: {
            [StandardMaterialTextureSlot.baseColor]: mipAlbedo,
            [StandardMaterialTextureSlot.emissive]: emissiveTex,
          },
        },
      ],
      draws: [{ bin: 0, materialIndex: 0, meshIndex: 0, objectIndex: 0 }],
    });

    const summary = evaluateCompactGbufferParity(
      width,
      height,
      result.hit,
      result.reference,
      result.candidate,
    );
    expect(summary.hdrParity.foreground.pixelCount).toBeGreaterThan(1500);
    expect(summary.backgroundWordLeakPixels).toBe(0);
    expect(summary.hdrParity.backgroundLeakPixels).toBe(0);
    expect(summary.objectFlagMismatchPixels).toBe(0);
    expect(summary.shadingModelMismatchPixels).toBe(0);
    expect(summary.normalForegroundMaxAngleDeg).toBeLessThan(0.25);
    expect(summary.hdrParity.foreground.mae).toBeLessThan(0.005);
    // 2x2 hardware quad dpdx vs per-pixel exact analytic dUV on synthetic rainbow emissive mips stays < 0.02 in worst 8x8 tile
    expect(summary.hdrParity.worstRegion.mae).toBeLessThan(0.02);
    expect(summary.gbufferBUnormInteriorMaxStepDiff).toBeLessThanOrEqual(1);
    // Interior mean error is < 2.0 / 255 UNORM8 steps across the oblique checker;
    // single-pixel max at the Nyquist mip-2->mip-3 transition (hardware 2x2 quad dpdx vs per-pixel analytic dUV) is <= 22 / 255 (vs > 160 on wrong UV/mip!).
    expect(summary.gbufferCUnormInteriorMae).toBeLessThan(2.0);
    expect(summary.gbufferCUnormInteriorMaxStepDiff).toBeLessThanOrEqual(22);
    expect(summary.gbufferDUnormMaxStepDiff).toBe(0);
  });

  it('applies the packed view bias once alongside the local surface sample bias', async () => {
    const device = await requestStorageCapableDevice();
    const size = 16;
    const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const vertices = packKernelMeshVertices(
      [-1, -1, 0.5, 1, -1, 0.5, 1, 1, 0.5, -1, 1, 0.5],
      [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
      [0, 0, 1, 0, 1, 1, 0, 1],
    );
    const texture = createMipTextureView(device, {
      width: 64,
      height: 64,
      mips: buildDistinctColorMipChain(64),
    });
    const sample = async (bias?: number, local?: number) => {
      const viewUniform = new KernelViewUniform();
      const camera = { viewProj: identity, position: [0, 0, 2] as const, exposure: 1 };
      viewUniform.begin(camera);
      packStandardViewTailUniforms(
        viewUniform.f32,
        {
          camera,
          width: size,
          height: size,
          compactGbuffer: true,
          ...(bias === undefined ? {} : { surfaceMipBias: bias }),
        },
        undefined,
        0,
        undefined,
        false,
      );
      const call =
        local === undefined
          ? 'textureSample(t_albedo, s_mat_0, input.uv0)'
          : `textureSampleBias(t_albedo, s_mat_0, input.uv0, ${local})`;
      const surfaceModuleWgsl = `
        fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
          var d = default_surface_data(input);
          d.baseColor = ${call}.rgb;
          return d;
        }`;
      const { candidate } = await runCompactGbufferParityOnGpu(device, {
        width: size,
        height: size,
        viewUniform,
        objects: [{ world: identity }],
        meshes: [
          {
            rawVertexBytes: new Uint8Array(vertices.buffer),
            vertexLayoutId: VERTEX_LAYOUT_ID_LEGACY_STATIC_48,
            vertexStride: 48,
            vertexCount: 4,
            indexArray: new Uint16Array([0, 1, 2, 0, 2, 3]),
          },
        ],
        materials: [
          {
            shaderInput: { shadingModel: 'standard', surfaceModuleWgsl },
            paramInput: {
              key: 'mat:mip-bias',
              baseColor: [1, 1, 1, 1],
              roughness: 0.4,
              metallic: 0,
            },
            slotTextures: { [StandardMaterialTextureSlot.baseColor]: texture },
          },
        ],
        draws: [{ bin: 0, materialIndex: 0, meshIndex: 0, objectIndex: 0 }],
      });
      return candidate.gbufferC;
    };
    const neutral = await sample();
    const localOnly = await sample(0, -0.5);
    expect(localOnly).not.toEqual(neutral);
    expect(await sample(0)).toEqual(neutral);
    expect(await sample(-0.5)).toEqual(localOnly);
    expect(await sample(-0.5, 0.5)).toEqual(neutral);
  });

  it('matches hardware near-plane clipping when triangle straddles w <= 0 without NaNs, bogus normals, or mip-0 fallback', async () => {
    const device = await requestStorageCapableDevice();
    const width = 96;
    const height = 96;

    // Camera at z = +2.0 looking toward -Z (near = 0.15).
    // Vertex 2 sits at z = +2.45 (BEHIND the camera: clip.w = -0.45 < 0!), while vertices 0 & 1 sit at z = +0.2 (clip.w = +1.8 > 0).
    const camPos: readonly [number, number, number] = [0, 0, 2.0];
    const view = new Float32Array(16);
    const proj = new Float32Array(16);
    const viewProj = new Float32Array(16);
    kernelMat4LookAt(camPos, [0, 0, 0], [0, 1, 0], view);
    kernelMat4Perspective((60 * Math.PI) / 180, 1, 0.15, 25, proj);
    kernelMat4Multiply(proj, view, viewProj);

    const viewUbo = new KernelViewUniform();
    viewUbo.begin({ viewProj, position: camPos, exposure: 1.0 });

    const triVerts = packKernelMeshVertices(
      [-1.3, -0.95, 0.2, 1.3, -0.95, 0.2, 0.0, 0.55, 2.45],
      [-0.2, 0.55, 0.81, 0.2, 0.55, 0.81, 0.0, 0.78, 0.625],
      [0.0, 0.0, 3.0, 0.0, 1.5, 3.0],
    );
    const mipAlbedo = createMipTextureView(device, {
      width: 64,
      height: 64,
      mips: buildBoxFilteredCheckerMipChain(64, 16, [230, 195, 75], [55, 130, 215]),
    });
    const rainbowEmissive = createMipTextureView(device, {
      width: 64,
      height: 64,
      mips: buildDistinctColorMipChain(64),
    });

    const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const result = await runCompactGbufferParityOnGpu(device, {
      width,
      height,
      viewUniform: viewUbo,
      objects: [{ world: identity }],
      meshes: [
        {
          rawVertexBytes: new Uint8Array(triVerts.buffer),
          vertexLayoutId: VERTEX_LAYOUT_ID_LEGACY_STATIC_48,
          vertexStride: 48,
          vertexCount: 3,
          indexArray: new Uint16Array([0, 1, 2]),
        },
      ],
      materials: [
        {
          shaderInput: { shadingModel: 'standard' },
          paramInput: {
            key: 'mat:near-clip',
            baseColor: [1, 1, 1, 1],
            roughness: 0.42,
            metallic: 0.15,
            emissive: [0.15, 0.25, 0.35],
          },
          slotTextures: {
            [StandardMaterialTextureSlot.baseColor]: mipAlbedo,
            [StandardMaterialTextureSlot.emissive]: rainbowEmissive,
          },
        },
      ],
      draws: [{ bin: 0, materialIndex: 0, meshIndex: 0, objectIndex: 0 }],
    });

    const summary = evaluateCompactGbufferParity(
      width,
      height,
      result.hit,
      result.reference,
      result.candidate,
    );
    expect(summary.hdrParity.foreground.pixelCount).toBeGreaterThan(1200);
    expect(summary.backgroundWordLeakPixels).toBe(0);
    expect(summary.objectFlagMismatchPixels).toBe(0);
    expect(summary.shadingModelMismatchPixels).toBe(0);
    expect(summary.normalForegroundMaxAngleDeg).toBeLessThan(0.35);
    expect(summary.hdrParity.foreground.mae).toBeLessThan(0.005);
    expect(summary.gbufferBUnormInteriorMaxStepDiff).toBeLessThanOrEqual(1);
    // Interior mean error stays < 0.5 / 255 UNORM8 steps across all 8,832 foreground pixels.
    // On the bottom-most interior row y = 87 (1 px above the z_near = 0.15 clip boundary at (32, 87) and (39, 87)),
    // 2x2 quad secant dpdy + fast-log2 LOD (Metal: 5/255; Mesa Lavapipe llvmpipe: 7/255) vs exact 1/w^2 analytic
    // textureSampleGrad (Metal & Lavapipe candidate agree within 1/255) stays <= 8 UNORM8 steps (vs > 90 on mip-0 fallback).
    expect(summary.gbufferCUnormInteriorMae).toBeLessThan(0.5);
    expect(summary.gbufferCUnormInteriorMaxStepDiff).toBeLessThanOrEqual(8);
  });

  it('preserves inverse-transpose normal and tangent handedness on negative-determinant mirrored transforms (det < 0) with tangent-space normal maps', async () => {
    const device = await requestStorageCapableDevice();
    const width = 64;
    const height = 64;

    const camPos: readonly [number, number, number] = [0, 0, 2.8];
    const view = new Float32Array(16);
    const proj = new Float32Array(16);
    const viewProj = new Float32Array(16);
    kernelMat4LookAt(camPos, [0, 0, 0], [0, 1, 0], view);
    kernelMat4Perspective((50 * Math.PI) / 180, 1, 0.1, 20, proj);
    kernelMat4Multiply(proj, view, viewProj);

    const viewUbo = new KernelViewUniform();
    viewUbo.begin({ viewProj, position: camPos, exposure: 1.0 });

    // Explicit tangents with handedness -1.0 to stress both det_sign on normal cofactor AND raw_tangent.w * det_sign!
    const packed = packKernelMeshChannels(
      new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]),
      new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
      new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
      new Float32Array([1, 0, 0, -1, 1, 0, 0, -1, 1, 0, 0, -1, 1, 0, 0, -1]),
    );

    // Strongly tilted asymmetric tangent-space normal: RG = (212, 64) -> xy = (+0.66, -0.50)
    const tiltedNormalTex = createSolidTextureView(device, [212, 64, 210, 255]);

    // Negative-determinant non-uniform mirrored transform: scale (-1.2, 0.85, 1.0) rotated by 24 degrees around Z!
    const angle = (24 * Math.PI) / 180;
    const ca = Math.cos(angle);
    const sa = Math.sin(angle);
    const sx = -1.2;
    const sy = 0.85;
    const mirroredWorld = new Float32Array([
      ca * sx,
      sa * sx,
      0,
      0,
      -sa * sy,
      ca * sy,
      0,
      0,
      0,
      0,
      1,
      0,
      0,
      0,
      0,
      1,
    ]);

    const result = await runCompactGbufferParityOnGpu(device, {
      width,
      height,
      viewUniform: viewUbo,
      objects: [{ world: mirroredWorld }],
      meshes: [
        {
          rawVertexBytes: new Uint8Array(packed.vertices.buffer),
          vertexLayoutId: VERTEX_LAYOUT_ID_LEGACY_STATIC_48,
          vertexStride: 48,
          vertexCount: 4,
          indexArray: new Uint16Array([0, 1, 2, 0, 2, 3]),
        },
      ],
      materials: [
        {
          frontFace: 'cw',
          shaderInput: { shadingModel: 'standard' },
          paramInput: {
            key: 'mat:mirrored-normal',
            baseColor: [0.75, 0.82, 0.91, 1],
            roughness: 0.28,
            metallic: 0.4,
            normalTextureKey: 'tex:tilted-normal',
            normalScale: 1.0,
          },
          slotTextures: {
            [StandardMaterialTextureSlot.normal]: tiltedNormalTex,
          },
        },
      ],
      draws: [{ bin: 0, materialIndex: 0, meshIndex: 0, objectIndex: 0, frontFace: 'cw' }],
    });

    const summary = evaluateCompactGbufferParity(
      width,
      height,
      result.hit,
      result.reference,
      result.candidate,
    );
    expect(summary.hdrParity.foreground.pixelCount).toBeGreaterThan(900);
    expect(summary.backgroundWordLeakPixels).toBe(0);
    expect(summary.objectFlagMismatchPixels).toBe(0);
    expect(summary.shadingModelMismatchPixels).toBe(0);
    // If det_sign were wrong on either normal cofactor or tangent.w, normal angle error would exceed 55 degrees!
    expect(summary.normalForegroundMaxAngleDeg).toBeLessThan(0.25);
    expect(summary.gbufferBUnormInteriorMaxStepDiff).toBe(0);
    expect(summary.gbufferCUnormInteriorMaxStepDiff).toBe(0);
  });

  it('verifies u16 odd/even index unpacking, non-zero odd firstIndex, signed negative/positive baseVertex, triangle IDs 0/127/128/255/256, split TangentFrame32, and non-indexed draws', async () => {
    const device = await requestStorageCapableDevice();
    const width = 144;
    const height = 96;

    const camPos: readonly [number, number, number] = [0, 0, 3.0];
    const view = new Float32Array(16);
    const proj = new Float32Array(16);
    const viewProj = new Float32Array(16);
    kernelMat4LookAt(camPos, [0, 0, 0], [0, 1, 0], view);
    kernelMat4Perspective((50 * Math.PI) / 180, width / height, 0.1, 20, proj);
    kernelMat4Multiply(proj, view, viewProj);

    const viewUbo = new KernelViewUniform();
    viewUbo.begin({ viewProj, position: camPos, exposure: 1.0 });

    // Mesh 0: 18 x 8 grid = 144 cells = 288 triangles (triangleInDraw 0..287, covering 0, 127, 128, 255, 256!)
    // Stored with odd firstIndex = 3 (+6B unaligned halfword start!) and negative baseVertex = -3!
    const cols = 19;
    const rows = 9;
    const gridVertCount = cols * rows;
    const pos = new Float32Array(gridVertCount * 3);
    const norm = new Float32Array(gridVertCount * 3);
    const uv = new Float32Array(gridVertCount * 2);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const v = r * cols + c;
        pos[v * 3] = -1.75 + (c / 18) * 3.5;
        pos[v * 3 + 1] = 0.15 + (r / 8) * 1.05;
        pos[v * 3 + 2] = 0;
        norm[v * 3 + 2] = 1;
        uv[v * 2] = c / 18;
        uv[v * 2 + 1] = r / 8;
      }
    }
    const grid48 = packKernelMeshVertices(pos, norm, uv);
    const triCount = 18 * 8 * 2; // 288 triangles
    // Prepend 3 sentinel u16 values [60001, 60002, 60003], shift stored indices by +3, and apply baseVertex = -3!
    const u16WithOddPrefix = new Uint16Array(3 + triCount * 3 + 1);
    u16WithOddPrefix[0] = 60001;
    u16WithOddPrefix[1] = 60002;
    u16WithOddPrefix[2] = 60003;
    let ptr = 3;
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 18; c++) {
        const i0 = r * cols + c + 3;
        const i1 = i0 + 1;
        const i2 = i0 + cols;
        const i3 = i2 + 1;
        u16WithOddPrefix[ptr++] = i0;
        u16WithOddPrefix[ptr++] = i1;
        u16WithOddPrefix[ptr++] = i3;
        u16WithOddPrefix[ptr++] = i0;
        u16WithOddPrefix[ptr++] = i3;
        u16WithOddPrefix[ptr++] = i2;
      }
    }
    u16WithOddPrefix[ptr] = 60004; // trailing sentinel in shared u32 halfword!

    // Mesh 1: Positive baseVertex = +4 with 4 dummy prefix vertices + split 24B TangentFrame32 layout!
    const rawPosBaseVerts = packKernelMeshVertices(
      [
        0, 0, -99, 0, 0, -99, 0, 0, -99, 0, 0, -99, -1.7, -1.15, 0, -0.15, -1.15, 0, -0.15, -0.05,
        0, -1.7, -0.05, 0,
      ],
      [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
      [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1, 1, 0, 1],
    );
    const split24 = packFiveStreamStatic24B(rawPosBaseVerts, 8);

    // Mesh 2: Non-indexed mesh with firstVertex = 3 (3 dummy prefix vertices folded into vertexByteBase!)
    const nonIndexedVerts = packKernelMeshVertices(
      [
        0, 0, -99, 0, 0, -99, 0, 0, -99, 0.15, -1.15, 0, 1.7, -1.15, 0, 1.7, -0.05, 0, 0.15, -1.15,
        0, 1.7, -0.05, 0, 0.15, -0.05, 0,
      ],
      new Float32Array(9 * 3).fill(0).map((_, i) => (i % 3 === 2 ? 1 : 0)),
      [0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1],
    );

    const checkerTex = createMipTextureView(device, {
      width: 32,
      height: 32,
      mips: buildDistinctColorMipChain(32),
    });
    const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

    const result = await runCompactGbufferParityOnGpu(device, {
      width,
      height,
      viewUniform: viewUbo,
      objects: [{ world: identity }],
      meshes: [
        {
          rawVertexBytes: new Uint8Array(grid48.buffer),
          vertexLayoutId: VERTEX_LAYOUT_ID_LEGACY_STATIC_48,
          vertexStride: 48,
          vertexCount: gridVertCount,
          indexArray: u16WithOddPrefix,
          firstIndex: 3,
          indexCount: triCount * 3,
          baseVertex: -3,
        },
        {
          rawVertexBytes: split24.bytes,
          vertexLayoutId: VERTEX_LAYOUT_ID_STATIC_PACKED_24,
          vertexStride: 24,
          vertexCount: 8,
          vertexStreams: split24.streams,
          indexArray: new Uint16Array([999, 0, 1, 2, 0, 2, 3]),
          firstIndex: 1,
          indexCount: 6,
          baseVertex: 4,
        },
        {
          rawVertexBytes: new Uint8Array(nonIndexedVerts.buffer),
          vertexLayoutId: VERTEX_LAYOUT_ID_LEGACY_STATIC_48,
          vertexStride: 48,
          vertexCount: 9,
          firstVertex: 3,
        },
      ],
      materials: [
        {
          shaderInput: { shadingModel: 'standard' },
          paramInput: {
            key: 'mat:legacy48',
            baseColor: [0.95, 0.85, 0.75, 1],
            roughness: 0.35,
            metallic: 0.2,
          },
          slotTextures: { [StandardMaterialTextureSlot.baseColor]: checkerTex },
        },
        {
          shaderInput: { shadingModel: 'standard', tangentFrame32: true },
          paramInput: {
            key: 'mat:split24',
            baseColor: [0.65, 0.92, 0.88, 1],
            roughness: 0.5,
            metallic: 0.6,
          },
          slotTextures: { [StandardMaterialTextureSlot.baseColor]: checkerTex },
        },
      ],
      draws: [
        { bin: 0, materialIndex: 0, meshIndex: 0, objectIndex: 0 },
        { bin: 1, materialIndex: 1, meshIndex: 1, objectIndex: 0 },
        { bin: 0, materialIndex: 0, meshIndex: 2, objectIndex: 0 },
      ],
    });

    // Verify triangle IDs 0, 127, 128, 255, 256 are all observed in Hit.g on DrawRow 1!
    const seenDraw0Tris = new Set<number>();
    for (let p = 0; p < width * height; p++) {
      if (result.hit[p * 2] === 1) {
        seenDraw0Tris.add(result.hit[p * 2 + 1] ?? 0);
      }
    }
    for (const requiredTri of [0, 127, 128, 255, 256]) {
      expect(seenDraw0Tris.has(requiredTri), `observed triangleInDraw=${requiredTri}`).toBe(true);
    }

    const summary = evaluateCompactGbufferParity(
      width,
      height,
      result.hit,
      result.reference,
      result.candidate,
    );
    expect(summary.backgroundWordLeakPixels).toBe(0);
    expect(summary.objectFlagMismatchPixels).toBe(0);
    expect(summary.shadingModelMismatchPixels).toBe(0);
    expect(summary.normalForegroundMaxAngleDeg).toBeLessThan(0.3);
    expect(summary.hdrParity.foreground.mae).toBeLessThan(0.005);
    expect(summary.gbufferBUnormInteriorMaxStepDiff).toBeLessThanOrEqual(1);
    expect(summary.gbufferCUnormInteriorMaxStepDiff).toBeLessThanOrEqual(2);
  });

  it('dispatches 5 Compact GBuffer targets via 16B-stride indirect args across 0, 63, 64, 65, and 2D-wrapped 129 pixel bins (including custom surface_v1)', async () => {
    const device = await requestStorageCapableDevice();
    const width = 64;
    const height = 64;

    // Orthographic-like exact pixel-aligned quads in [-1, 1] NDC so each bin gets exact pixel counts:
    // Bin 0: empty (0 pixels)
    // Bin 1: 9 x 7 = 63 pixels
    // Bin 2: 8 x 8 = 64 pixels
    // Bin 3: 13 x 5 = 65 pixels
    // Bin 4 (custom surface_v1): 43 x 3 = 129 pixels -> 3 workgroups; with maxWorkgroupsX = 2 -> gx = 2, gy = 2 (4 dispatched groups, 1 padded tail group exits!)
    const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const orthoClipViewProj = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0.5, 1]);
    const viewUbo = new KernelViewUniform();
    viewUbo.begin({ viewProj: orthoClipViewProj, position: [0, 0, 2], exposure: 1.0 });

    const makePixelRectMesh = (x0: number, y0: number, wPx: number, hPx: number) => {
      const l = (x0 / width) * 2 - 1;
      const r = ((x0 + wPx) / width) * 2 - 1;
      const t = 1 - (y0 / height) * 2;
      const b = 1 - ((y0 + hPx) / height) * 2;
      const verts = packKernelMeshVertices(
        [l, b, 0, r, b, 0, r, t, 0, l, t, 0],
        [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
        [0, 0, 1, 0, 1, 1, 0, 1],
      );
      return {
        rawVertexBytes: new Uint8Array(verts.buffer),
        vertexLayoutId: VERTEX_LAYOUT_ID_LEGACY_STATIC_48,
        vertexStride: 48,
        vertexCount: 4,
        indexArray: new Uint16Array([0, 1, 2, 0, 2, 3]),
      };
    };

    const checkerTex = createMipTextureView(device, {
      width: 32,
      height: 32,
      mips: buildDistinctColorMipChain(32),
    });

    const customSurfaceWgsl = /* wgsl */ `
        fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
          var d = default_surface_data(input);
          let tiled = input.uv0 * vec2<f32>(2.0, 2.0) + vec2<f32>(0.125, 0.25);
          let cTex = textureSample(t_albedo, s_mat_0, tiled).rgb;
          let eGrad = textureSampleGrad(t_emissive, s_mat_0, input.uv0, vec2<f32>(1.0 / 16.0, 0.0), vec2<f32>(0.0, 1.0 / 16.0)).rgb;
          let eLvl = textureSampleLevel(t_emissive, s_mat_0, input.uv0, 1.0).rgb;
          d.baseColor = cTex * vec3<f32>(0.85, 0.95, 1.0);
          d.roughness = 0.27;
          d.metallic = 0.65;
          d.emissive = (eGrad + eLvl) * 0.18;
          return d;
        }
      `;

    const mkStdMat = (key: string, rgb: readonly [number, number, number]): MaterialSpec => ({
      shaderInput: { shadingModel: 'subsurface-profile' },
      paramInput: {
        key,
        shadingModel: 'subsurface-profile',
        baseColor: [rgb[0], rgb[1], rgb[2], 1],
        roughness: 0.38,
        metallic: 0.2,
        subsurfaceOpacity: 0.75,
        emissive: [rgb[0] * 0.2, rgb[1] * 0.2, rgb[2] * 0.2],
      },
      slotTextures: { [StandardMaterialTextureSlot.baseColor]: checkerTex },
    });

    const result = await runCompactGbufferParityOnGpu(device, {
      width,
      height,
      maxWorkgroupsX: 2, // Force 2D indirect grid when groups > 2!
      viewUniform: viewUbo,
      objects: [{ world: identity }],
      meshes: [
        makePixelRectMesh(2, 2, 9, 7), // 63 px
        makePixelRectMesh(20, 2, 8, 8), // 64 px
        makePixelRectMesh(36, 2, 13, 5), // 65 px
        makePixelRectMesh(4, 24, 43, 3), // 129 px
      ],
      materials: [
        mkStdMat('mat:bin0-empty', [0.2, 0.2, 0.2]),
        mkStdMat('mat:bin1-63', [0.9, 0.35, 0.25]),
        mkStdMat('mat:bin2-64', [0.25, 0.85, 0.45]),
        mkStdMat('mat:bin3-65', [0.3, 0.55, 0.95]),
        {
          shaderInput: { shadingModel: 'standard', surfaceModuleWgsl: customSurfaceWgsl },
          paramInput: {
            key: 'mat:bin4-custom-129',
            baseColor: [1, 1, 1, 1],
            roughness: 0.3,
            metallic: 0.5,
          },
          slotTextures: {
            [StandardMaterialTextureSlot.baseColor]: checkerTex,
            [StandardMaterialTextureSlot.emissive]: checkerTex,
          },
        },
      ],
      draws: [
        // Bin 0 intentionally has 0 draws (empty bin!)
        { bin: 1, materialIndex: 1, meshIndex: 0, objectIndex: 0 },
        { bin: 2, materialIndex: 2, meshIndex: 1, objectIndex: 0 },
        { bin: 3, materialIndex: 3, meshIndex: 2, objectIndex: 0 },
        { bin: 4, materialIndex: 4, meshIndex: 3, objectIndex: 0 },
      ],
    });

    // Verify exact GPU Reserve counts and 16-byte-stride IndirectArgs:
    // Bin 0: count=0, args=(0, 1, 1, 0)
    expect(result.binMeta[0 * 4 + 1]).toBe(0);
    expect(Array.from(result.indirectArgs.subarray(0, 4))).toEqual([0, 1, 1, 0]);
    // Bin 1: count=63, args=(1, 1, 1, 0)
    expect(result.binMeta[1 * 4 + 1]).toBe(63);
    expect(Array.from(result.indirectArgs.subarray(4, 8))).toEqual([1, 1, 1, 0]);
    // Bin 2: count=64, args=(1, 1, 1, 0)
    expect(result.binMeta[2 * 4 + 1]).toBe(64);
    expect(Array.from(result.indirectArgs.subarray(8, 12))).toEqual([1, 1, 1, 0]);
    // Bin 3: count=65, args=(2, 1, 1, 0)
    expect(result.binMeta[3 * 4 + 1]).toBe(65);
    expect(Array.from(result.indirectArgs.subarray(12, 16))).toEqual([2, 1, 1, 0]);
    // Bin 4: count=129 (3 groups), maxWorkgroupsX=2 -> gx=2, gy=2 -> args=(2, 2, 1, 0)!
    expect(result.binMeta[4 * 4 + 1]).toBe(129);
    expect(result.binMeta[4 * 4 + 2]).toBe(2);
    expect(Array.from(result.indirectArgs.subarray(16, 20))).toEqual([2, 2, 1, 0]);

    const summary = evaluateCompactGbufferParity(
      width,
      height,
      result.hit,
      result.reference,
      result.candidate,
    );
    expect(summary.hdrParity.foreground.pixelCount).toBe(63 + 64 + 65 + 129);
    expect(summary.backgroundWordLeakPixels).toBe(0);
    expect(summary.hdrParity.backgroundLeakPixels).toBe(0);
    expect(summary.objectFlagMismatchPixels).toBe(0);
    expect(summary.shadingModelMismatchPixels).toBe(0);
    expect(summary.normalForegroundMaxAngleDeg).toBeLessThan(0.1);
    expect(summary.hdrParity.foreground.mae).toBeLessThan(0.002);
    expect(summary.gbufferBUnormInteriorMaxStepDiff).toBeLessThanOrEqual(1);
    // Hardware Metal is 0/255 across all 4 active bins, and Lavapipe compute textureSampleGrad agrees with Metal within 1/255.
    // On anisotropic non-integer-LOD bins (Bin 1 9x7 lod=2.193 at (4,3), Bin 3 13x5 lod=2.678 at (38,3), Bin 4 43x3 custom
    // surface_v1 tiled=uv0*2 lod=4.415 at (40,25)), Mesa Lavapipe fragment implicit-quad lp_build_rho + lp_build_fast_log2
    // shifts trilinear blend across synthetic primary-color mip jumps + sRGB encodeCompactBaseColor by 4..6 / 255 steps
    // (0/255 on integer-LOD Bin 2 8x8 lod=2.0; > 110/255 if 2x UV gradient lowering or mip selection were wrong).
    expect(summary.gbufferCUnormInteriorMae).toBeLessThan(3.0);
    expect(summary.gbufferCUnormInteriorMaxStepDiff).toBeLessThanOrEqual(8);
    expect(summary.gbufferDUnormMaxStepDiff).toBeLessThanOrEqual(1);
  });
});
