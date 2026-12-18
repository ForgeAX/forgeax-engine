import type { FrameReceipt, ViewportHitRequest, ViewportHitResult } from '@forgeax/engine-render';
import {
  bindMeshVertexStreams,
  materialDepthStencil,
  materialRasterSource,
  type ViewportHitDraw,
  type ViewportHitPixel,
} from '@forgeax/engine-render/internal';
import { getOrInit } from '@forgeax/engine-render-kernel';
import { RENDER_WGSL_ASSETS } from '@forgeax/engine-shader';
import { stripWgslComments } from '@forgeax/engine-types';
import { textureReadbackLayout } from '@forgeax/engine-types/internal/rhi';
// GPU Viewport Hit Proxy draw feeder for owned-kernel WebGPU devices.
// Uploads mesh position/index buffers on the kernel's WebGPU device and populates
// `ViewportHitCapture` draws so `@forgeax/engine-render`'s `createViewportHitRequests`
// and `createViewportHitProxy` execute real GPU rasterized, Reverse-Z depth-occluded
// entity picking without CPU ray-casting.

import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { World } from '@forgeax/engine-ecs';
import { MeshFilter, MeshRenderer, Visibility, VisibilityStateValue } from '@forgeax/engine-render';
import type { ViewportHitCapture } from '@forgeax/engine-render/internal';

const GPU_TEXTURE_USAGE_COPY_SRC = 0x01;
const GPU_TEXTURE_USAGE_RENDER_ATTACHMENT = 0x10;
type HitPipeline = Pick<ViewportHitDraw, 'pipeline' | 'state'>;

import { GlobalTransform, propagateTransforms, Transform } from '@forgeax/engine-scene';
import type {
  AssetHandle,
  MaterialAsset,
  MaterialRenderState,
  MeshAsset,
} from '@forgeax/engine-types';
import type { SubmittedDisplayMapping } from './picking/display-picking';

const GPU_BUF_COPY_DST = 0x0008;
const GPU_BUF_INDEX = 0x0010;
const GPU_BUF_VERTEX = 0x0020;
const GPU_BUF_UNIFORM = 0x0040;
const GPU_STAGE_VERTEX = 0x1;
const UNIFORM_STRIDE_BYTES = 256;

const HIT_PROXY_VERTEX_WGSL = /* wgsl */ `
struct DrawUniform {
  mvp: mat4x4<f32>,
};
@group(0) @binding(0) var<uniform> u_draw: DrawUniform;

@vertex fn vs(@location(0) position: vec3<f32>) -> @builtin(position) vec4<f32> {
  return u_draw.mvp * vec4<f32>(position, 1.0);
}

@fragment fn fs_placeholder() -> @location(0) vec4<f32> {
  return vec4<f32>(1.0);
}
`;

interface CachedMeshGpuBuffers {
  readonly revision: number;
  readonly vertexBuffer: GPUBuffer;
  readonly indexBuffer: GPUBuffer | null;
  readonly indexFormat: 'uint16' | 'uint32';
  readonly drawCount: number;
}

function multiplyMat4(out: Float32Array, a: ArrayLike<number>, b: ArrayLike<number>): Float32Array {
  const a00 = a[0] ?? 1;
  const a01 = a[1] ?? 0;
  const a02 = a[2] ?? 0;
  const a03 = a[3] ?? 0;
  const a10 = a[4] ?? 0;
  const a11 = a[5] ?? 1;
  const a12 = a[6] ?? 0;
  const a13 = a[7] ?? 0;
  const a20 = a[8] ?? 0;
  const a21 = a[9] ?? 0;
  const a22 = a[10] ?? 1;
  const a23 = a[11] ?? 0;
  const a30 = a[12] ?? 0;
  const a31 = a[13] ?? 0;
  const a32 = a[14] ?? 0;
  const a33 = a[15] ?? 1;

  for (let col = 0; col < 4; col += 1) {
    const o = col * 4;
    const b0 = b[o] ?? 0;
    const b1 = b[o + 1] ?? 0;
    const b2 = b[o + 2] ?? 0;
    const b3 = b[o + 3] ?? 0;
    out[o] = a00 * b0 + a10 * b1 + a20 * b2 + a30 * b3;
    out[o + 1] = a01 * b0 + a11 * b1 + a21 * b2 + a31 * b3;
    out[o + 2] = a02 * b0 + a12 * b1 + a22 * b2 + a32 * b3;
    out[o + 3] = a03 * b0 + a13 * b1 + a23 * b2 + a33 * b3;
  }
  return out;
}

function composeTrsMat4(
  out: Float32Array,
  pos: ArrayLike<number> | undefined,
  q: ArrayLike<number> | undefined,
  scale: ArrayLike<number> | undefined,
): Float32Array {
  const x = q?.[0] ?? 0;
  const y = q?.[1] ?? 0;
  const z = q?.[2] ?? 0;
  const w = q?.[3] ?? 1;
  const sx = scale?.[0] ?? 1;
  const sy = scale?.[1] ?? 1;
  const sz = scale?.[2] ?? 1;
  const x2 = x + x;
  const y2 = y + y;
  const z2 = z + z;
  const xx = x * x2;
  const xy = x * y2;
  const xz = x * z2;
  const yy = y * y2;
  const yz = y * z2;
  const zz = z * z2;
  const wx = w * x2;
  const wy = w * y2;
  const wz = w * z2;
  out[0] = (1 - (yy + zz)) * sx;
  out[1] = (xy + wz) * sx;
  out[2] = (xz - wy) * sx;
  out[3] = 0;
  out[4] = (xy - wz) * sy;
  out[5] = (1 - (xx + zz)) * sy;
  out[6] = (yz + wx) * sy;
  out[7] = 0;
  out[8] = (xz + wy) * sz;
  out[9] = (yz - wx) * sz;
  out[10] = (1 - (xx + yy)) * sz;
  out[11] = 0;
  out[12] = pos?.[0] ?? 0;
  out[13] = pos?.[1] ?? 0;
  out[14] = pos?.[2] ?? 0;
  out[15] = 1;
  return out;
}

function readMeshAsset(
  assets: AssetRegistry,
  handle: AssetHandle,
): { readonly mesh: MeshAsset; readonly revision: number } | undefined {
  const rev = assets.revision(handle);
  if (!rev.ok) return undefined;
  const snap = assets.snapshot(handle);
  if (!snap.ok) return undefined;
  try {
    const readRes = snap.value.read<MeshAsset>(Number(handle));
    if (!readRes.ok || readRes.value.kind !== 'mesh') return undefined;
    return { mesh: readRes.value, revision: rev.value };
  } finally {
    snap.value.dispose();
  }
}

function readMaterialRenderState(
  assets: AssetRegistry,
  handle: AssetHandle | undefined,
): MaterialRenderState | undefined {
  if (handle === undefined || Number(handle) <= 0) return undefined;
  const snap = assets.snapshot(handle);
  if (!snap.ok) return undefined;
  try {
    const readRes = snap.value.read<MaterialAsset>(Number(handle));
    if (!readRes.ok || readRes.value.kind !== 'material') return undefined;
    return readRes.value.passes?.[0]?.renderState;
  } finally {
    snap.value.dispose();
  }
}

export interface KernelGpuHitProxyFeeder {
  populate(
    world: World,
    assets: AssetRegistry,
    mapping: SubmittedDisplayMapping | undefined,
    capture: ViewportHitCapture,
  ): void;
  dispose(): void;
}

export function createKernelGpuHitProxyFeeder(gpuDevice: GPUDevice): KernelGpuHitProxyFeeder {
  let bgl: GPUBindGroupLayout | undefined;
  let pipelineLayout: GPUPipelineLayout | undefined;
  let basePipeline: GPURenderPipeline | undefined;
  let basePipelineDescriptor: GPURenderPipelineDescriptor | undefined;
  let uniformBuffer: GPUBuffer | undefined;
  let uniformBindGroup: GPUBindGroup | undefined;
  let uniformCapacity = 0;
  const meshCache = new Map<number, CachedMeshGpuBuffers>();
  const viewProjScratch = new Float32Array(16);
  const modelScratch = new Float32Array(16);

  function ensureBasePipeline(): GPURenderPipeline {
    if (basePipeline !== undefined) return basePipeline;
    const module = gpuDevice.createShaderModule({
      label: 'forgeax::kernel-hit-proxy-vs',
      code: HIT_PROXY_VERTEX_WGSL,
    });
    bgl = gpuDevice.createBindGroupLayout({
      label: 'forgeax::kernel-hit-proxy-bgl',
      entries: [
        {
          binding: 0,
          visibility: GPU_STAGE_VERTEX,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 64 },
        },
      ],
    });
    pipelineLayout = gpuDevice.createPipelineLayout({
      label: 'forgeax::kernel-hit-proxy-layout',
      bindGroupLayouts: [bgl],
    });
    const descriptor: GPURenderPipelineDescriptor = {
      label: 'forgeax::kernel-hit-proxy-source',
      layout: pipelineLayout,
      vertex: {
        module,
        entryPoint: 'vs',
        buffers: [
          {
            arrayStride: 12,
            stepMode: 'vertex',
            attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
          },
        ],
      },
      primitive: { topology: 'triangle-list', cullMode: 'back' },
      fragment: {
        module,
        entryPoint: 'fs_placeholder',
        targets: [{ format: 'rgba8unorm' }],
      },
      depthStencil: {
        format: 'depth32float',
        depthWriteEnabled: true,
        depthCompare: 'greater',
      },
    };
    basePipeline = gpuDevice.createRenderPipeline(descriptor);
    basePipelineDescriptor = descriptor;
    return basePipeline;
  }

  function ensureUniformCapacity(drawCount: number): {
    readonly buffer: GPUBuffer;
    readonly bindGroup: GPUBindGroup;
  } {
    const needed = Math.max(16, drawCount);
    if (
      uniformBuffer !== undefined &&
      uniformBindGroup !== undefined &&
      needed <= uniformCapacity
    ) {
      return { buffer: uniformBuffer, bindGroup: uniformBindGroup };
    }
    if (uniformBuffer !== undefined) {
      uniformBuffer.destroy();
    }
    let nextCap = Math.max(16, uniformCapacity * 2);
    while (nextCap < needed) nextCap *= 2;
    uniformCapacity = nextCap;
    uniformBuffer = gpuDevice.createBuffer({
      label: 'forgeax::kernel-hit-proxy-uniforms',
      size: uniformCapacity * UNIFORM_STRIDE_BYTES,
      usage: GPU_BUF_UNIFORM | GPU_BUF_COPY_DST,
    });
    if (bgl === undefined) ensureBasePipeline();
    uniformBindGroup = gpuDevice.createBindGroup({
      label: 'forgeax::kernel-hit-proxy-bg',
      layout: bgl as GPUBindGroupLayout,
      entries: [
        {
          binding: 0,
          resource: { buffer: uniformBuffer, offset: 0, size: 64 },
        },
      ],
    });
    return { buffer: uniformBuffer, bindGroup: uniformBindGroup };
  }

  function ensureMeshBuffers(
    assets: AssetRegistry,
    handle: AssetHandle,
  ): CachedMeshGpuBuffers | undefined {
    const resolved = readMeshAsset(assets, handle);
    if (resolved === undefined) return undefined;
    const key = Number(handle);
    const cached = meshCache.get(key);
    if (cached !== undefined && cached.revision === resolved.revision) return cached;
    if (cached !== undefined) {
      cached.vertexBuffer.destroy();
      if (cached.indexBuffer !== null) cached.indexBuffer.destroy();
      meshCache.delete(key);
    }
    const positions = resolved.mesh.attributes?.position;
    let posFloats: Float32Array | undefined =
      positions instanceof Float32Array && positions.length >= 3 ? positions : undefined;
    if (posFloats === undefined && resolved.mesh.vertices instanceof Float32Array) {
      const verts = resolved.mesh.vertices;
      const count = Math.floor(verts.length / 12);
      if (count > 0) {
        posFloats = new Float32Array(count * 3);
        for (let i = 0; i < count; i += 1) {
          posFloats[i * 3] = verts[i * 12] ?? 0;
          posFloats[i * 3 + 1] = verts[i * 12 + 1] ?? 0;
          posFloats[i * 3 + 2] = verts[i * 12 + 2] ?? 0;
        }
      }
    }
    if (posFloats === undefined || posFloats.length < 3) return undefined;
    const posBytes = new Uint8Array(posFloats.buffer, posFloats.byteOffset, posFloats.byteLength);
    const alignedVertexBytes = Math.max(16, Math.ceil(posBytes.byteLength / 4) * 4);
    const vertexBuffer = gpuDevice.createBuffer({
      label: `forgeax::kernel-hit-proxy-vb:${key}`,
      size: alignedVertexBytes,
      usage: GPU_BUF_VERTEX | GPU_BUF_COPY_DST,
    });
    gpuDevice.queue.writeBuffer(vertexBuffer, 0, posBytes);

    let indexBuffer: GPUBuffer | null = null;
    let indexFormat: 'uint16' | 'uint32' = 'uint16';
    let drawCount = Math.floor(posFloats.length / 3);
    const indices = resolved.mesh.indices;
    if (indices !== undefined && indices.length > 0) {
      indexFormat = indices instanceof Uint32Array ? 'uint32' : 'uint16';
      const idxRaw = new Uint8Array(indices.buffer, indices.byteOffset, indices.byteLength);
      const alignedIdxBytes = Math.max(4, Math.ceil(idxRaw.byteLength / 4) * 4);
      const paddedIdx =
        alignedIdxBytes === idxRaw.byteLength
          ? idxRaw
          : (() => {
              const copy = new Uint8Array(alignedIdxBytes);
              copy.set(idxRaw);
              return copy;
            })();
      indexBuffer = gpuDevice.createBuffer({
        label: `forgeax::kernel-hit-proxy-ib:${key}`,
        size: alignedIdxBytes,
        usage: GPU_BUF_INDEX | GPU_BUF_COPY_DST,
      });
      gpuDevice.queue.writeBuffer(indexBuffer, 0, paddedIdx);
      drawCount = indices.length;
    }

    const entry: CachedMeshGpuBuffers = {
      revision: resolved.revision,
      vertexBuffer,
      indexBuffer,
      indexFormat,
      drawCount,
    };
    meshCache.set(key, entry);
    return entry;
  }

  return {
    populate(world, assets, mapping, capture) {
      propagateTransforms(world);
      const camera = mapping?.camera;
      if (camera === undefined) return;
      multiplyMat4(viewProjScratch, camera.projectionMatrix, camera.viewMatrix);
      const pipeline = ensureBasePipeline();
      if (basePipelineDescriptor !== undefined) {
        capture.registerSource(pipeline, {
          descriptor: basePipelineDescriptor,
          fragmentSource: HIT_PROXY_VERTEX_WGSL,
          fragmentEffects: undefined,
        });
      }
      const worldAssets =
        (world as { readonly assets?: AssetRegistry | undefined }).assets ?? assets;
      const query = world.query({
        read: [MeshFilter, MeshRenderer],
        optional: [Transform, GlobalTransform, Visibility],
      });
      if (!query.ok) return;

      const entries: {
        readonly entity: number;
        readonly mesh: CachedMeshGpuBuffers;
        readonly state: MaterialRenderState | undefined;
        readonly mvp: Float32Array;
      }[] = [];

      query.value.forEach((row) => {
        const vis = row.get(Visibility);
        if (vis !== undefined && vis.state === VisibilityStateValue.hidden) return;
        const filter = row.get(MeshFilter);
        const renderer = row.get(MeshRenderer);
        if (filter.assetHandle === undefined || Number(filter.assetHandle) <= 0) return;
        const meshBuffers = ensureMeshBuffers(worldAssets, filter.assetHandle);
        if (meshBuffers === undefined || meshBuffers.drawCount <= 0) return;
        const globalTx = row.get(GlobalTransform);
        const localTx = row.get(Transform);
        const worldMat =
          globalTx?.world !== undefined && globalTx.world.length >= 16
            ? globalTx.world
            : composeTrsMat4(modelScratch, localTx?.pos, localTx?.quat, localTx?.scale);
        const mvp = new Float32Array(16);
        multiplyMat4(mvp, viewProjScratch, worldMat);
        const state = readMaterialRenderState(worldAssets, renderer.materials?.[0]);
        entries.push({
          entity: Number(row.entity),
          mesh: meshBuffers,
          state,
          mvp,
        });
      });

      if (entries.length === 0) return;
      const { buffer, bindGroup } = ensureUniformCapacity(entries.length);
      const staged = new Uint8Array(entries.length * UNIFORM_STRIDE_BYTES);
      for (let i = 0; i < entries.length; i += 1) {
        const item = entries[i];
        if (item === undefined) continue;
        staged.set(
          new Uint8Array(item.mvp.buffer, item.mvp.byteOffset, 64),
          i * UNIFORM_STRIDE_BYTES,
        );
        if (capture.warmup) {
          capture.recordPipeline({ pipeline, state: item.state });
        } else {
          capture.record({
            entity: item.entity,
            pipeline,
            state: item.state,
            bindings: [{ group: bindGroup, offsets: [i * UNIFORM_STRIDE_BYTES] }],
            vertex: item.mesh.vertexBuffer,
            indices:
              item.mesh.indexBuffer === null
                ? null
                : { buffer: item.mesh.indexBuffer, format: item.mesh.indexFormat },
            first: 0,
            count: item.mesh.drawCount,
            baseVertex: 0,
            instanceCount: 1,
            firstInstance: 0,
          });
        }
      }
      gpuDevice.queue.writeBuffer(buffer, 0, staged);
    },
    dispose() {
      if (uniformBuffer !== undefined) {
        uniformBuffer.destroy();
        uniformBuffer = undefined;
      }
      uniformBindGroup = undefined;
      uniformCapacity = 0;
      for (const cached of meshCache.values()) {
        cached.vertexBuffer.destroy();
        if (cached.indexBuffer !== null) cached.indexBuffer.destroy();
      }
      meshCache.clear();
      bgl = undefined;
      pipelineLayout = undefined;
      basePipeline = undefined;
      basePipelineDescriptor = undefined;
    },
  };
}

const SHADER = RENDER_WGSL_ASSETS['assembly/viewport-hit-proxy'];
const MAX_ATTACHMENT_BYTES = 64 * 1024 * 1024,
  MAX_DRAWS = 16384;
const WARMUP_CONCURRENCY = 2;
const row = textureReadbackLayout(1, 1, { blockWidth: 1, blockHeight: 1, bytesPerBlock: 4 });
export function viewportHitFragmentSource(source: string, entry: string): string | undefined {
  if (!/^[A-Za-z_][A-Za-z_0-9]*$/u.test(entry)) return undefined;
  const code = stripWgslComments(source);
  const declaration = new RegExp(`\\bfn\\s+${entry}\\s*\\(`, 'u').exec(code);
  if (declaration === null) return undefined;
  const close = code.indexOf('->', declaration.index + declaration[0].length);
  const bodyStart = code.indexOf('{', declaration.index + declaration[0].length);
  if (bodyStart < 0 || close < 0 || close > bodyStart) return undefined;
  let nesting = 1,
    end = bodyStart + 1;
  while (end < code.length && nesting > 0) {
    if (code[end] === '{') nesting++;
    if (code[end] === '}') nesting--;
    end++;
  }
  if (nesting !== 0) return undefined;
  const body = code.slice(bodyStart + 1, end - 1),
    returns = /\breturn\s+([^;]+);/gu;
  if (!returns.test(body)) return undefined;
  return `${code.slice(0, close)}-> @location(0) vec4f {
${body.replace(returns, (_statement, expression) => `{ _ = ${expression}; return vec4f(1.0); }`)}
}${code.slice(end)}`;
}
type Preparation<T> =
  | { readonly kind: 'pending'; readonly completion: Promise<void> }
  | { readonly kind: 'failed'; readonly reason: 'material-coverage' | 'hit-pass' }
  | { readonly kind: 'ready'; readonly value: T };
const PENDING = { kind: 'pending' } as const;
const COVERAGE_FAILED = { kind: 'failed', reason: 'material-coverage' } as const;
const PIPELINE_FAILED = { kind: 'failed', reason: 'hit-pass' } as const;
const hitDepth = (state: MaterialRenderState | undefined) =>
  materialDepthStencil('depth32float', state);
export function createViewportHitProxy(
  device: GPUDevice,
  createShader: (code: string) => Promise<GPUShaderModule>,
) {
  let shader: Promise<GPUShaderModule> | undefined;
  const coverageModules = new WeakMap<GPUShaderModule, Map<string, Preparation<GPUShaderModule>>>();
  const pipelines = new WeakMap<GPURenderPipeline, Map<string, Preparation<GPURenderPipeline>>>();
  const prepare = () =>
    (shader ??= createShader(SHADER).catch((error) => {
      shader = undefined;
      throw error;
    }));
  const trackPending = <T>(
    map: Map<string, Preparation<T>>,
    key: string,
    promise: Promise<T>,
    failed: Preparation<T>,
  ): Preparation<T> => {
    const pending: Preparation<T> = {
      kind: 'pending',
      completion: promise.then(
        (value) => {
          map.set(key, { kind: 'ready', value });
        },
        () => {
          map.set(key, failed);
        },
      ),
    };
    map.set(key, pending);
    return pending;
  };
  function coverage(
    source: NonNullable<ReturnType<typeof materialRasterSource>>,
  ): Preparation<GPUShaderModule> {
    const fragment = source.descriptor.fragment,
      entry = fragment?.entryPoint;
    if (fragment === undefined || entry === undefined) return COVERAGE_FAILED;
    const entries = getOrInit(
      coverageModules,
      fragment.module,
      () => new Map<string, Preparation<GPUShaderModule>>(),
    );
    const existing = entries.get(entry);
    if (existing !== undefined) return existing;
    const fragmentSource = viewportHitFragmentSource(
      typeof source.fragmentSource === 'string'
        ? source.fragmentSource
        : source.fragmentSource.source,
      entry,
    );
    if (fragmentSource === undefined) {
      entries.set(entry, COVERAGE_FAILED);
      return COVERAGE_FAILED;
    }
    return trackPending(entries, entry, createShader(fragmentSource), COVERAGE_FAILED);
  }
  function pipeline(module: GPUShaderModule, draw: HitPipeline): Preparation<GPURenderPipeline> {
    const source = materialRasterSource(draw.pipeline);
    if (source === undefined || source.descriptor.layout === 'auto') return PIPELINE_FAILED;
    const depth = hitDepth(draw.state),
      key = JSON.stringify(depth);
    const variants = getOrInit(
      pipelines,
      draw.pipeline,
      () => new Map<string, Preparation<GPURenderPipeline>>(),
    );
    const cached = variants.get(key);
    if (cached !== undefined) return cached;
    const actualFragment = source.descriptor.fragment;
    const useCoverage = source.fragmentEffects?.mayDiscard === true;
    const specialized = useCoverage ? coverage(source) : undefined;
    if (specialized !== undefined && specialized.kind !== 'ready') return specialized;
    const descriptor: GPURenderPipelineDescriptor = {
      label: 'viewport-hit-proxy',
      layout: source.descriptor.layout,
      vertex: source.descriptor.vertex,
      ...(source.descriptor.primitive === undefined
        ? {}
        : { primitive: source.descriptor.primitive }),
      fragment: {
        module: specialized?.value ?? module,
        ...(useCoverage
          ? {
              ...(actualFragment?.entryPoint === undefined
                ? {}
                : { entryPoint: actualFragment.entryPoint }),
              ...(actualFragment?.constants === undefined
                ? {}
                : { constants: actualFragment.constants }),
            }
          : { entryPoint: 'fs' }),
        targets: [
          {
            format: 'rgba8unorm',
            blend: {
              color: { operation: 'add', srcFactor: 'constant', dstFactor: 'zero' },
              alpha: { operation: 'add', srcFactor: 'constant', dstFactor: 'zero' },
            },
          },
        ],
      },
      depthStencil: depth,
    };
    return trackPending(
      variants,
      key,
      Promise.resolve().then(async () =>
        device.createRenderPipelineAsync === undefined
          ? device.createRenderPipeline(descriptor)
          : await device.createRenderPipelineAsync(descriptor),
      ),
      PIPELINE_FAILED,
    );
  }
  function prepareDraws(module: GPUShaderModule, draws: readonly ViewportHitDraw[]) {
    const ready: GPURenderPipeline[] = [];
    let pending = false;
    for (const draw of draws) {
      const result = pipeline(module, draw);
      if (result.kind === 'failed') return result;
      if (result.kind === 'pending') pending = true;
      else ready.push(result.value);
    }
    return pending ? PENDING : { kind: 'ready' as const, value: ready };
  }
  async function warm(recipes: readonly HitPipeline[], signal: AbortSignal): Promise<void> {
    if (signal.aborted || device.createRenderPipelineAsync === undefined || recipes.length === 0)
      return;
    const module = await prepare();
    let next = 0;
    const compile = async () => {
      while (!signal.aborted && next < recipes.length) {
        const recipe = recipes[next++];
        if (recipe === undefined) break;
        let result = pipeline(module, recipe);
        while (!signal.aborted && result.kind === 'pending') {
          await result.completion;
          if (!signal.aborted) result = pipeline(module, recipe);
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(WARMUP_CONCURRENCY, recipes.length) }, compile),
    );
  }
  /** Encode and submit synchronously. The returned promise owns only completion and readback. */
  function submit(
    pixel: ViewportHitPixel,
    draws: readonly ViewportHitDraw[],
    drawPipelines: readonly GPURenderPipeline[],
    trackMeshes: (completion: Promise<unknown>) => void,
  ): Promise<number | null> {
    const { x, y, width, height } = pixel;
    if (
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width <= 0 ||
      height <= 0 ||
      !Number.isInteger(x) ||
      !Number.isInteger(y) ||
      x < 0 ||
      y < 0 ||
      x >= width ||
      y >= height ||
      width * height * 8 > MAX_ATTACHMENT_BYTES ||
      draws.length > MAX_DRAWS
    )
      throw new Error('Hit Proxy pixel or allocation exceeds its supported range');
    if (draws.length === 0) return Promise.resolve(null);
    const size = { width, height, depthOrArrayLayers: 1 };
    let color: GPUTexture | undefined, depth: GPUTexture | undefined;
    let readback: GPUBuffer | undefined;
    const destroy = () => {
      readback?.destroy();
      depth?.destroy();
      color?.destroy();
    };
    try {
      color = device.createTexture({
        label: 'viewport-hit-id',
        size,
        format: 'rgba8unorm',
        usage: GPU_TEXTURE_USAGE_RENDER_ATTACHMENT | GPU_TEXTURE_USAGE_COPY_SRC,
      });
      depth = device.createTexture({
        label: 'viewport-hit-depth',
        size,
        format: 'depth32float',
        usage: GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
      });
      const buffer = device.createBuffer({
        label: 'viewport-hit-readback',
        size: row.byteLength,
        usage: 0x01 | 0x08,
      });
      readback = buffer;
      const encoder = device.createCommandEncoder({ label: 'viewport-hit-encoder' });
      const pass = encoder.beginRenderPass({
        label: 'viewport-hit-pass',
        colorAttachments: [
          {
            view: color.createView(),
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
          },
        ],
        depthStencilAttachment: {
          view: depth.createView(),
          depthLoadOp: 'clear',
          depthStoreOp: 'discard',
          depthClearValue: 0,
        },
      });
      pass.setScissorRect(x, y, 1, 1);
      draws.forEach((draw, index) => {
        const pso = drawPipelines[index];
        if (pso === undefined) throw new Error('Missing Hit Proxy pipeline');
        pass.setPipeline(pso);
        const id = draw.entity === null ? 0 : index + 1;
        pass.setBlendConstant({
          r: (id & 255) / 255,
          g: ((id >>> 8) & 255) / 255,
          b: ((id >>> 16) & 255) / 255,
          a: (id >>> 24) / 255,
        });
        draw.bindings.forEach(({ group, offsets }, slot) => {
          if (offsets !== undefined && offsets.length > 0) {
            pass.setBindGroup(slot, group, offsets);
          } else {
            pass.setBindGroup(slot, group);
          }
        });
        if (
          draw.vertexStreams === undefined &&
          draw.vertexOffset !== undefined &&
          draw.vertexOffset !== 0
        )
          pass.setVertexBuffer(0, draw.vertex, draw.vertexOffset);
        else bindMeshVertexStreams(pass, draw.vertex, draw.vertexStreams);
        if (draw.indices === null)
          pass.draw(draw.count, draw.instanceCount, draw.first, draw.firstInstance);
        else {
          pass.setIndexBuffer(draw.indices.buffer, draw.indices.format, draw.indices.offset);
          pass.drawIndexed(
            draw.count,
            draw.instanceCount,
            draw.first,
            draw.baseVertex,
            draw.firstInstance,
          );
        }
      });
      pass.end();
      encoder.copyTextureToBuffer(
        { texture: color, origin: { x, y, z: 0 } },
        { buffer, bytesPerRow: row.bytesPerRow },
        { width: 1, height: 1, depthOrArrayLayers: 1 },
      );
      device.queue.submit([encoder.finish()]);
      const completion = device.queue.onSubmittedWorkDone();
      trackMeshes(completion);
      return buffer
        .mapAsync(1)
        .then(() => {
          try {
            const index = new DataView(buffer.getMappedRange(0, 4)).getUint32(0, true);
            if (index === 0) return null;
            const hit = draws[index - 1];
            if (hit === undefined) throw new Error('Hit Proxy read an unknown draw ID');
            return hit.entity;
          } finally {
            buffer.unmap();
          }
        })
        .finally(async () => {
          try {
            await completion;
          } finally {
            destroy();
          }
        });
    } catch (cause) {
      destroy();
      throw cause;
    }
  }
  return { prepare, prepareDraws, submit, warm };
}
export interface ViewportDisplayMapping {
  readonly width: number;
  readonly height: number;
  readonly camera?: object | undefined;
  readonly mapDisplayToScene?:
    | ((out: { x: number; y: number }, displayX: number, displayY: number) => boolean)
    | undefined;
}
export type ViewportHitFrameState = object;
type HitFrame = Readonly<Record<'width' | 'height', number>> &
  Readonly<Record<'gpuDriven' | 'unsupportedView', boolean>> & {
    readonly mapping: ViewportDisplayMapping | undefined;
    readonly capture: ViewportHitCapture | undefined;
    readonly state: ViewportHitFrameState;
  };
interface Request {
  readonly input: ViewportHitRequest;
  readonly finish: (result: ViewportHitResult) => void;
  readonly device: GPUDevice;
  readonly pass: ReturnType<typeof createViewportHitProxy>;
  shader?: GPUShaderModule;
  pipelinePending?: boolean;
}
function isSupportedHitDevice(device: GPUDevice | undefined): device is GPUDevice {
  if (device === undefined) return false;
  const legacyCaps = (device as { readonly caps?: { readonly backendKind?: string } }).caps;
  if (legacyCaps !== undefined && legacyCaps.backendKind !== 'webgpu') return false;
  return true;
}
export function createViewportHitRequests(options: {
  readonly warmup?: boolean;
  device(): GPUDevice | undefined;
  generation(): number;
  shader(device: GPUDevice, code: string): Promise<GPUShaderModule>;
  trackMeshes(completion: Promise<unknown>): void;
}) {
  let pending: Request | undefined, inFlight: Request | undefined, frame: HitFrame | undefined;
  let cached: { device: GPUDevice; pass: ReturnType<typeof createViewportHitProxy> } | undefined;
  let warmupPending = options.warmup === true,
    warmupRun: AbortController | undefined;
  function passFor(device: GPUDevice) {
    if (cached?.device !== device) {
      cached = {
        device,
        pass: createViewportHitProxy(device, (code) => options.shader(device, code)),
      };
    }
    return cached.pass;
  }
  const collectingDraws = () => pending?.shader !== undefined && inFlight === undefined;
  function startWarmup(receipt: FrameReceipt, sample: HitFrame) {
    const capture = sample.capture;
    if (!warmupPending || capture === undefined) return;
    warmupPending = false;
    if (
      sample.gpuDriven ||
      sample.unsupportedView ||
      !capture.warmup ||
      capture.failure !== undefined ||
      capture.recipes.length === 0
    )
      return;
    const device = options.device();
    if (!isSupportedHitDevice(device)) return;
    const pass = passFor(device),
      { recipes } = capture,
      run = new AbortController();
    warmupRun = run;
    void receipt.completed
      .then((completed) => (completed.ok ? pass.warm(recipes, run.signal) : undefined))
      .catch(() => {})
      .finally(() => {
        if (warmupRun === run) warmupRun = undefined;
      });
  }
  const stale = (
    reason: Extract<ViewportHitResult, { kind: 'stale' }>['reason'],
  ): ViewportHitResult => ({
    kind: 'stale',
    reason,
  });
  const unavailable = (
    reason: Extract<ViewportHitResult, { kind: 'unavailable' }>['reason'],
  ): ViewportHitResult => ({ kind: 'unavailable', reason });
  function request(input: ViewportHitRequest, signal?: AbortSignal): Promise<ViewportHitResult> {
    if (signal?.aborted) return Promise.resolve(stale('cancelled'));
    if (
      ![input.x, input.y, input.width, input.height].every(Number.isFinite) ||
      input.x < 0 ||
      input.y < 0 ||
      input.x >= input.width ||
      input.y >= input.height
    )
      return Promise.resolve(unavailable('invalid-pixel'));
    const device = options.device();
    if (!isSupportedHitDevice(device)) return Promise.resolve(unavailable('backend'));
    if (input.deviceGeneration !== options.generation())
      return Promise.resolve(stale('device-generation'));
    const pass = passFor(device);
    pending?.finish(stale('superseded-request'));
    inFlight?.finish(stale('superseded-request'));
    return new Promise((resolve) => {
      let settled = false;
      const finish = (result: ViewportHitResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        if (pending === item) pending = undefined;
        resolve(result);
      };
      const cancel = () => finish(stale('cancelled'));
      const item: Request = { input, device, pass, finish };
      const timer = setTimeout(() => {
        finish(
          unavailable(
            item.shader === undefined || item.pipelinePending
              ? 'shader-preparation-timeout'
              : inFlight === item
                ? 'readback-timeout'
                : 'no-ready-frame',
          ),
        );
      }, 3000);
      signal?.addEventListener('abort', cancel, { once: true });
      pending = item;
      void pass.prepare().then(
        (shader) => {
          item.shader = shader;
        },
        () => finish(unavailable('shader-preparation')),
      );
    });
  }
  function admitPickSample(
    item: Request,
    sample: HitFrame | undefined,
    primary: ViewportHitFrameState,
  ) {
    const reject = (result: ViewportHitResult) => {
      item.finish(result);
      return undefined;
    };
    const { input } = item;
    if (
      !sample ||
      sample.state !== primary ||
      sample.mapping?.camera === undefined ||
      !sample.capture
    )
      return reject(unavailable('view-mapping'));
    if (sample.capture.warmup) return undefined;
    if (sample.unsupportedView) return reject(unavailable('view-coverage'));
    if (input.width !== sample.mapping.width || input.height !== sample.mapping.height)
      return reject(stale('viewport-extent'));
    if (sample.width !== input.width || sample.height !== input.height)
      return reject(unavailable('view-resolution'));
    if (sample.gpuDriven) return reject(unavailable('gpu-driven-draws'));
    const pixel = { x: input.x, y: input.y };
    if (sample.mapping.mapDisplayToScene !== undefined) {
      if (!sample.mapping.mapDisplayToScene(pixel, input.x, input.y))
        return reject(unavailable('view-mapping'));
    }
    if (
      !Number.isFinite(pixel.x) ||
      !Number.isFinite(pixel.y) ||
      pixel.x < 0 ||
      pixel.y < 0 ||
      pixel.x >= sample.width ||
      pixel.y >= sample.height
    )
      return reject(unavailable('view-mapping'));
    return {
      capture: sample.capture,
      pixel: {
        x: Math.floor(pixel.x),
        y: Math.floor(pixel.y),
        width: sample.width,
        height: sample.height,
      },
    };
  }
  function submit(
    receipt: FrameReceipt,
    primary: ViewportHitFrameState,
    worldIdentity?: string,
    publicationRevision?: number,
    displayFrameId = receipt.frameId,
  ): void {
    const sample = frame;
    frame = undefined;
    if (sample && sample.state === primary && receipt.presentation === 'ready')
      startWarmup(receipt, sample);
    const item = pending;
    if (
      item?.shader === undefined ||
      inFlight !== undefined ||
      receipt.presentation !== 'ready' ||
      displayFrameId <= item.input.afterFrameId
    )
      return;
    const { input } = item;
    if (
      (worldIdentity !== undefined && input.worldIdentity !== worldIdentity) ||
      input.deviceGeneration !== receipt.deviceGeneration ||
      options.device() !== item.device
    ) {
      item.finish(stale('frame-identity'));
      return;
    }
    const accepted = admitPickSample(item, sample, primary);
    if (accepted === undefined) return;
    try {
      const { draws, failure } = accepted.capture;
      if (failure !== undefined) {
        const detail = accepted.capture.detail;
        item.finish({
          kind: 'unavailable',
          reason: failure,
          ...(detail === undefined ? {} : { detail }),
        });
        return;
      }
      const prepared = item.pass.prepareDraws(item.shader, draws);
      if (prepared.kind === 'failed') {
        item.finish(unavailable(prepared.reason));
        return;
      }
      item.pipelinePending = prepared.kind === 'pending';
      if (prepared.kind === 'pending') return;
      pending = undefined;
      inFlight = item;
      void item.pass
        .submit(accepted.pixel, draws, prepared.value, options.trackMeshes)
        .then(async (entity) => {
          const completed = await receipt.completed;
          if (
            !completed.ok ||
            item.device !== options.device() ||
            input.deviceGeneration !== options.generation()
          )
            item.finish(stale('device-generation'));
          else
            item.finish({
              ...(entity === null ? { kind: 'miss', entity } : { kind: 'hit', entity }),
              frameId: displayFrameId,
              ...(publicationRevision === undefined ? {} : { publicationRevision }),
            });
        })
        .catch(() => item.finish(unavailable('hit-pass')))
        .finally(() => {
          if (inFlight === item) inFlight = undefined;
        });
    } catch {
      inFlight = undefined;
      item.finish(unavailable('hit-pass'));
    }
  }
  return {
    request,
    get collecting() {
      if (collectingDraws()) return true;
      if (!warmupPending) return false;
      const device = options.device();
      return isSupportedHitDevice(device) && device.createRenderPipelineAsync !== undefined;
    },
    get collectingDraws() {
      return collectingDraws();
    },
    capture(input: HitFrame) {
      frame = input;
    },
    discardFrame() {
      frame = undefined;
    },
    submit,
    detachWorld(worldIdentity: string) {
      if (pending?.input.worldIdentity === worldIdentity) pending.finish(stale('world-or-request'));
      if (inFlight?.input.worldIdentity === worldIdentity)
        inFlight.finish(stale('world-or-request'));
    },
    invalidate(reason: 'renderer' | 'device-generation' = 'renderer') {
      pending?.finish(stale(reason));
      inFlight?.finish(stale(reason));
      if (reason === 'device-generation') inFlight = undefined;
      frame = undefined;
      cached = undefined;
      warmupRun?.abort();
      warmupRun = undefined;
      warmupPending = options.warmup === true;
    },
  };
}
