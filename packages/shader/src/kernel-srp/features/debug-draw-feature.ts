// Immediate-Mode 3D Wireframe DebugDraw KernelRenderFeature on KernelRenderGraph:
// Unified replacement for dual RHI vs kernel debug line paths.
// Supports depth-tested (`less-equal` against shared `targets.sceneDepth`) and X-ray (`always`) modes
// with zero per-frame JS allocations within capacity, across both Dawn WebGPU and Native Rust wgpu.

import { PIPELINE_WGSL_ASSETS } from '../../kernel/index.js';
import type {
  KernelAssetApi,
  KernelRenderFeature,
  KernelRenderFeatureStage,
} from '../kernel-interfaces.js';
import type { BindingSetId, BufferId, ShaderProgramId } from '../kernel-primitives.js';
import { type KernelError, ok, type Result } from '../kernel-primitives.js';

const KERNEL_VERTEX_LAYOUT_DEBUG_LINES: readonly GPUVertexBufferLayout[] = [
  {
    arrayStride: 28,
    attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x3' },
      { shaderLocation: 1, offset: 12, format: 'float32x4' },
    ],
  },
];
const WGSL_KERNEL_DEBUG_LINES = PIPELINE_WGSL_ASSETS['pbr/shared/debug-view-uniform'];

import type { KernelStandardPipelineFrame } from '../pipeline-types.js';

const GPU_BUF_VERTEX = 0x20;
const GPU_BUF_COPY_DST = 0x08;
const VB_SLOT_BUFFER_FLAG = 0x8000_0000;
const FLOATS_PER_VERTEX = 7; // pos(3) + rgba(4) = 28 bytes
const BYTES_PER_VERTEX = FLOATS_PER_VERTEX * 4;

const PACKED_STRIDE_BYTES = 16; // DebugDrawSource layout: float32x3 pos + unorm8x4 rgba

export interface DebugDrawPackedBatch {
  readonly bytes: Uint8Array;
  readonly vertexCount: number;
}

/** Structural port satisfied by `@forgeax/engine-render/debug-draw`'s `DebugDrawSource`. */
export interface DebugDrawBatchSource {
  /** Non-destructive check for staged vertices so empty frames skip the raster pass. */
  hasPending?(): boolean;
  take(): DebugDrawPackedBatch | null;
}

export interface DebugDrawKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly maxVertices?: number | undefined;
  readonly depthMode?: 'less-equal' | 'always' | undefined;
  readonly autoClear?: boolean | undefined;
  readonly enabled?: boolean | undefined;
  readonly source?: DebugDrawBatchSource | undefined;
}

export interface DebugDrawKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly vertexCount: number;
  line(
    a: readonly [number, number, number],
    b: readonly [number, number, number],
    color: readonly [number, number, number, number],
  ): void;
  aabb(
    min: readonly [number, number, number],
    max: readonly [number, number, number],
    color: readonly [number, number, number, number],
  ): void;
  sphere(
    center: readonly [number, number, number],
    radius: number,
    color: readonly [number, number, number, number],
    segments?: number,
  ): void;
  axes(origin: readonly [number, number, number], length: number): void;
  /** Appends a 16-byte packed `[f32x3, unorm8x4]` batch (compatible with `DebugDrawSource.take()`). */
  uploadPackedBatch(bytes: Uint8Array, vertexCount: number): void;
  /** Replaces staged vertices from a flat 7-float `[x,y,z,r,g,b,a]` array. */
  uploadFloatVertices(vertices: Float32Array): void;
  /** Binds or unbinds an automatic per-frame `DebugDrawBatchSource` (e.g. `DebugDrawSource`). */
  bindSource(source: DebugDrawBatchSource | null): void;
  clear(): void;
  dispose(): void;
}

/**
 * Creates a unified `DebugDrawKernelFeature` operating directly on `KernelRenderGraph`
 * with shared `targets.sceneDepth` occlusion support and zero `packages/rhi` coupling.
 */
export function createDebugDrawKernelFeature(
  assets: KernelAssetApi,
  options: DebugDrawKernelFeatureOptions = {},
): Result<DebugDrawKernelFeatureHandle, KernelError> {
  const maxVertices = Math.max(2, (options.maxVertices ?? 16384) | 0);
  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const rawDepthMode = options.depthMode ?? 'less-equal';
  const depthMode: GPUCompareFunction =
    rawDepthMode === 'less-equal' ? 'greater-equal' : rawDepthMode;
  const autoClear = options.autoClear ?? false;
  const prefix = options.name ?? 'kernel.debug-draw';

  const shaderRes = assets.registerShaderProgram({
    code: WGSL_KERNEL_DEBUG_LINES,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    vertexBufferLayouts: KERNEL_VERTEX_LAYOUT_DEBUG_LINES,
    colorFormats: [hdrFormat],
    blendMode: 'alpha',
    primitiveTopology: 'line-list',
    depthStencil: {
      format: 'depth32float',
      depthWriteEnabled: false,
      depthCompare: depthMode,
    },
    label: `${prefix}.lines`,
  });
  if (!shaderRes.ok) return shaderRes;

  const staging = new Float32Array(maxVertices * FLOATS_PER_VERTEX);
  const stagingBytes = new Uint8Array(staging.buffer);
  const bufRes = assets.createBuffer({
    size: stagingBytes.byteLength,
    usage: GPU_BUF_VERTEX | GPU_BUF_COPY_DST,
    label: `${prefix}.vb`,
  });
  if (!bufRes.ok) return bufRes;

  const shader: ShaderProgramId = shaderRes.value;
  const vertexBuffer: BufferId = bufRes.value;
  const uboF32 = new Float32Array(20);
  const uboBytes = new Uint8Array(uboF32.buffer);

  let count = 0;
  let dirty = false;
  let uploadedCount = 0;
  let boundSource: DebugDrawBatchSource | null = options.source ?? null;

  const pushVertex = (
    x: number,
    y: number,
    z: number,
    r: number,
    g: number,
    b: number,
    a: number,
  ): void => {
    if (count >= maxVertices) return;
    const base = count * FLOATS_PER_VERTEX;
    staging[base] = x;
    staging[base + 1] = y;
    staging[base + 2] = z;
    staging[base + 3] = r;
    staging[base + 4] = g;
    staging[base + 5] = b;
    staging[base + 6] = a;
    count++;
    dirty = true;
  };

  const appendPackedBatch = (bytes: Uint8Array, vertexCount: number): void => {
    const avail = Math.min(vertexCount, Math.floor(bytes.byteLength / PACKED_STRIDE_BYTES));
    const n = Math.min(avail, maxVertices - count);
    if (n <= 0) return;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, n * PACKED_STRIDE_BYTES);
    const inv255 = 1 / 255;
    for (let i = 0; i < n; i++) {
      const off = i * PACKED_STRIDE_BYTES;
      const base = (count + i) * FLOATS_PER_VERTEX;
      staging[base] = dv.getFloat32(off, true);
      staging[base + 1] = dv.getFloat32(off + 4, true);
      staging[base + 2] = dv.getFloat32(off + 8, true);
      staging[base + 3] = (bytes[off + 12] ?? 255) * inv255;
      staging[base + 4] = (bytes[off + 13] ?? 255) * inv255;
      staging[base + 5] = (bytes[off + 14] ?? 255) * inv255;
      staging[base + 6] = (bytes[off + 15] ?? 255) * inv255;
    }
    count += n;
    dirty = true;
  };

  const addLine = (
    a: readonly [number, number, number],
    b: readonly [number, number, number],
    c: readonly [number, number, number, number],
  ): void => {
    if (count + 2 > maxVertices) return;
    pushVertex(a[0], a[1], a[2], c[0], c[1], c[2], c[3]);
    pushVertex(b[0], b[1], b[2], c[0], c[1], c[2], c[3]);
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: prefix,
    stage: options.stage ?? 'after-transparent',
    after: [
      'kernel.oit',
      'kernel.vfx',
      'kernel.volumetric-fog',
      'kernel.water-advanced',
      'kernel.depth-of-field',
      'standard-light-shafts',
    ],
    enabled: options.enabled ?? true,
    install(builder, targets) {
      if (targets.sceneDepth === undefined) return ok(undefined);
      const sceneDepth = targets.sceneDepth;
      const colorTarget = targets.currentColor ?? targets.sceneColor;
      let bg = 0;
      let drawCount = 0;
      let drainedSourceThisFrame = false;

      const passName = options.name ? `${options.name}.pass` : 'debug-overlay';
      return builder.addRasterPass(passName, {
        colorAttachments: [{ target: colorTarget, loadOp: 'load', storeOp: 'store' }],
        depthAttachment: { target: sceneDepth, readOnly: true },
        when: () => count > 0 || (boundSource !== null && (boundSource.hasPending?.() ?? true)),
        prepare: (frame, res) => {
          drainedSourceThisFrame = false;
          if (boundSource !== null) {
            const batch = boundSource.take();
            if (batch !== null && batch.vertexCount > 0) {
              appendPackedBatch(batch.bytes, batch.vertexCount);
              drainedSourceThisFrame = true;
            }
          }
          drawCount = count;
          if (drawCount <= 0) {
            bg = 0;
            return;
          }
          if (dirty) {
            assets.writeBuffer(
              vertexBuffer,
              0,
              stagingBytes.subarray(0, drawCount * BYTES_PER_VERTEX),
            );
            uploadedCount = drawCount;
            dirty = false;
          }
          uboF32.set(frame.camera.viewProj, 0);
          uboF32[16] = frame.camera.exposure ?? 1.0;
          const uboSlice = res.writeUniform(uboBytes);
          bg = res.beginBindingSet().bindUniformSlice(0, uboSlice.offset, uboSlice.length).finish();
        },
        encode: (pass) => {
          const n = Math.min(drawCount, uploadedCount);
          if (n > 0 && bg !== 0) {
            pass.setShaderPipeline(shader, 0, 2, 1);
            pass.setBindGroup(0, bg as BindingSetId);
            pass.setVertexBuffer((0 | VB_SLOT_BUFFER_FLAG) >>> 0, vertexBuffer);
            pass.draw(n, 1, 0, 0);
          }
          if (autoClear || drainedSourceThisFrame) {
            count = 0;
            dirty = false;
          }
        },
      });
    },
  };

  let disposed = false;
  return ok({
    feature,
    get vertexCount() {
      return count;
    },
    line: addLine,
    aabb(min, max, color) {
      const c000: readonly [number, number, number] = [min[0], min[1], min[2]];
      const c100: readonly [number, number, number] = [max[0], min[1], min[2]];
      const c010: readonly [number, number, number] = [min[0], max[1], min[2]];
      const c110: readonly [number, number, number] = [max[0], max[1], min[2]];
      const c001: readonly [number, number, number] = [min[0], min[1], max[2]];
      const c101: readonly [number, number, number] = [max[0], min[1], max[2]];
      const c011: readonly [number, number, number] = [min[0], max[1], max[2]];
      const c111: readonly [number, number, number] = [max[0], max[1], max[2]];
      addLine(c000, c100, color);
      addLine(c010, c110, color);
      addLine(c001, c101, color);
      addLine(c011, c111, color);
      addLine(c000, c010, color);
      addLine(c100, c110, color);
      addLine(c001, c011, color);
      addLine(c101, c111, color);
      addLine(c000, c001, color);
      addLine(c100, c101, color);
      addLine(c010, c011, color);
      addLine(c110, c111, color);
    },
    sphere(center, radius, color, segments = 16) {
      const n = Math.max(6, segments | 0);
      for (let i = 0; i < n; i++) {
        const a0 = (i / n) * Math.PI * 2;
        const a1 = ((i + 1) / n) * Math.PI * 2;
        const c0 = Math.cos(a0) * radius;
        const s0 = Math.sin(a0) * radius;
        const c1 = Math.cos(a1) * radius;
        const s1 = Math.sin(a1) * radius;
        addLine(
          [center[0] + c0, center[1] + s0, center[2]],
          [center[0] + c1, center[1] + s1, center[2]],
          color,
        );
        addLine(
          [center[0] + c0, center[1], center[2] + s0],
          [center[0] + c1, center[1], center[2] + s1],
          color,
        );
        addLine(
          [center[0], center[1] + c0, center[2] + s0],
          [center[0], center[1] + c1, center[2] + s1],
          color,
        );
      }
    },
    axes(origin, length) {
      addLine(origin, [origin[0] + length, origin[1], origin[2]], [1, 0, 0, 1]);
      addLine(origin, [origin[0], origin[1] + length, origin[2]], [0, 1, 0, 1]);
      addLine(origin, [origin[0], origin[1], origin[2] + length], [0, 0, 1, 1]);
    },
    uploadPackedBatch: appendPackedBatch,
    uploadFloatVertices(vertices) {
      const n = Math.min(Math.floor(vertices.length / FLOATS_PER_VERTEX), maxVertices);
      if (n <= 0) {
        count = 0;
        dirty = false;
        return;
      }
      staging.set(vertices.subarray(0, n * FLOATS_PER_VERTEX), 0);
      count = n;
      dirty = true;
    },
    bindSource(source) {
      boundSource = source;
    },
    clear() {
      count = 0;
      dirty = false;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      boundSource = null;
      assets.destroyBuffer(vertexBuffer);
    },
  });
}
