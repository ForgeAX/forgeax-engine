// @forgeax/engine-runtime — SSAO per-runtime persistent GPU buffers.
//
// feat-20260612-hdrp-ssao M1 / w4.
//
// Owner of 3 SSAO GPU resources, lazily allocated per RenderSystemRuntime,
// following the getOrCreateHdrpBuffers WeakMap pattern (research F12):
//   (1) kernel UBO  — 64 padded vec4 samples (1024 B), label hdrp-ssao-kernel
//   (2) noise texture — 4x4 rgba32float, label hdrp-ssao-noise, NEAREST/REPEAT
//   (3) uniform UBO   — 3 mat4 + vec4 intensityPad (256 B aligned),
//                       label hdrp-ssao-uniform
//
// plan-strategy D-1: uniform carries view + projection + inverseProjection.
// plan-strategy D-C: intensity, radius, and bias are carried at offset 192
//   (the existing vec4 slot); the calc pass applies the intensity exponent
//   once, without a new UBO.
// The kernel uses a uniform buffer on every backend. 1024 B is below the
// WebGL2 minimum fragment UBO size, so SSAO does not need a storage-buffer
// capability gate.

import type { Buffer, Result, RhiError, Sampler, Texture, TextureView } from '@forgeax/engine-rhi';
import { samplerDescriptor, textureView2dDescriptor } from './gpu-resource';
import { GPU_TEXTURE_USAGE_COPY_DST, GPU_TEXTURE_USAGE_TEXTURE_BINDING } from './gpu-texture-usage';
import { GPU_BUFFER_USAGE_COPY_DST, GPU_BUFFER_USAGE_UNIFORM } from './gpu-usage';
import { texelFallbackDescriptor, writeTexelFallback } from './ibl/skylight-bind-group';
import type { RenderSystemRuntime } from './record/render-context';
import { SSAO_UNIFORM_BYTES, SsaoUniformPage } from './ssao-uniform';

// Deterministic host-side SSAO data is owned by the buffer allocator because
// these values have no consumer outside the resources they initialize.
export const SSAO_KERNEL_SAMPLE_COUNT = 64;
const NOISE_SIZE = 16;

function mulberry32(seed: number): () => number {
  let state = seed | 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 64 vec3 hemisphere samples, padded to the WGSL uniform array stride. */
export function generateSsaoKernel(seed = 0): Float32Array<ArrayBuffer> {
  const rand = mulberry32(seed);
  const kernel = new Float32Array(SSAO_KERNEL_SAMPLE_COUNT * 4);
  for (let i = 0; i < SSAO_KERNEL_SAMPLE_COUNT; i++) {
    const x = rand() * 2 - 1;
    const y = rand() * 2 - 1;
    const z = rand();
    const len = Math.sqrt(x * x + y * y + z * z);
    const radius = rand();
    const scale = 0.1 + 0.9 * (i / SSAO_KERNEL_SAMPLE_COUNT) ** 2;
    kernel[i * 4] = (x / len) * radius * scale;
    kernel[i * 4 + 1] = (y / len) * radius * scale;
    kernel[i * 4 + 2] = (z / len) * radius * scale;
  }
  return kernel;
}

/** 4x4 tangent-plane rotations in their uploaded rgba32float format. */
export function generateSsaoNoise(seed = 0): Float32Array<ArrayBuffer> {
  const rand = mulberry32(seed);
  const noise = new Float32Array(NOISE_SIZE * 4);
  for (let i = 0; i < noise.length; i += 4) {
    noise[i] = rand() * 2 - 1;
    noise[i + 1] = rand() * 2 - 1;
    noise[i + 3] = 1;
  }
  return noise;
}

// ── 1x1 white fallback texture (plan-strategy §D-B) ───────────────────────
//
// Single-PSO invariant: the HDRP unified BGL always declares a binding 7
// texture_2d<f32>. When SSAO is disabled (or its resources are not yet
// allocated), the bind group binds this 1x1 r8unorm texture filled with
// 0xFF. r8unorm normalizes 255 -> 1.0, so the lighting shader reads
// `ssaoFactor = 1.0`, so ambient keeps only baked material AO. No shader
// recompile across enable/disable.

interface SsaoFallbackResources {
  readonly device: RenderSystemRuntime['device'];
  readonly texture: Texture;
  readonly view: TextureView;
  readonly sampler: Sampler;
}

const fallbackCache = new WeakMap<RenderSystemRuntime, SsaoFallbackResources>();

function destroyBuffer(
  runtime: RenderSystemRuntime,
  device: RenderSystemRuntime['device'],
  buffer: Buffer,
): void {
  const destroyed = device.destroyBuffer(buffer);
  if (!destroyed.ok) runtime.errorRegistry.fire(destroyed.error);
}

function destroyTexture(
  runtime: RenderSystemRuntime,
  device: RenderSystemRuntime['device'],
  texture: Texture,
): void {
  const destroyed = device.destroyTexture(texture);
  if (!destroyed.ok) runtime.errorRegistry.fire(destroyed.error);
}

function retireSsaoResources(device: RenderSystemRuntime['device'], release: () => void): void {
  const queue = device.queue as {
    readonly onSubmittedWorkDone?: () => Promise<undefined>;
  };
  if (typeof queue.onSubmittedWorkDone === 'function') {
    try {
      void queue.onSubmittedWorkDone().then(release, release);
      return;
    } catch {
      // A lost or minimal test device may reject the fence synchronously.
    }
  }
  // There is no submitted work to fence on minimal RHI fixtures.  Releasing
  // synchronously keeps cache reset deterministic for those callers.
  release();
}

function destroySsaoFallbackResources(
  runtime: RenderSystemRuntime,
  resources: SsaoFallbackResources,
): void {
  destroyTexture(runtime, resources.device, resources.texture);
}

/**
 * Lazily allocate the 1x1 r8unorm white fallback texture + a sampler for
 * SSAO disabled / resource-missing path. Cached per RenderSystemRuntime so
 * subsequent calls reuse the same resources (charter P5 one-owner).
 *
 * Returns `null` if `device.createTexture` / `createTextureView` /
 * `createSampler` / `queue.writeTexture` fails; the caller (createBindGroup)
 * propagates the structured RhiError that landed on `runtime.errorRegistry`.
 */
function tryBuildSsao<T>(
  runtime: RenderSystemRuntime,
  device: RenderSystemRuntime['device'],
  build: (
    check: <V>(result: Result<V, RhiError>) => V,
    trackBuffer: (buffer: Buffer) => Buffer,
    trackTexture: (texture: Texture) => Texture,
  ) => T,
): T | null {
  const buffers: Buffer[] = [];
  const textures: Texture[] = [];
  let failedError: RhiError | undefined;
  try {
    return build(
      (result) => {
        if (!result.ok) {
          failedError = result.error;
          throw result.error;
        }
        return result.value;
      },
      (buffer) => {
        buffers.push(buffer);
        return buffer;
      },
      (texture) => {
        textures.push(texture);
        return texture;
      },
    );
  } catch (error) {
    if (failedError === undefined) throw error;
    runtime.errorRegistry.fire(failedError);
    for (const buffer of buffers) destroyBuffer(runtime, device, buffer);
    for (const texture of textures) destroyTexture(runtime, device, texture);
    return null;
  }
}

function retireCached<T extends { readonly device: RenderSystemRuntime['device'] }>(
  store: WeakMap<RenderSystemRuntime, T>,
  runtime: RenderSystemRuntime,
  destroy: (runtime: RenderSystemRuntime, entry: T) => void,
): T | undefined {
  const cached = store.get(runtime);
  if (cached === undefined) return undefined;
  if (cached.device === runtime.device) return cached;
  store.delete(runtime);
  retireSsaoResources(cached.device, () => destroy(runtime, cached));
  return undefined;
}

function resetCached<T extends { readonly device: RenderSystemRuntime['device'] }>(
  store: WeakMap<RenderSystemRuntime, T>,
  runtime: RenderSystemRuntime,
  destroy: (runtime: RenderSystemRuntime, entry: T) => void,
): void {
  const cached = store.get(runtime);
  if (cached === undefined) return;
  store.delete(runtime);
  retireSsaoResources(cached.device, () => destroy(runtime, cached));
}

export function getOrCreateSsaoFallbackTexture(
  runtime: RenderSystemRuntime,
): SsaoFallbackResources | null {
  const cached = retireCached(fallbackCache, runtime, destroySsaoFallbackResources);
  if (cached !== undefined) return cached;

  const device = runtime.device;
  const resources = tryBuildSsao(runtime, device, (check, _trackBuf, trackTex) => {
    const descriptor = texelFallbackDescriptor('hdrp-ssao-fallback-white', 'r8unorm');
    const texture = trackTex(check(device.createTexture(descriptor)));
    check(writeTexelFallback(device.queue, texture, descriptor, new Uint8Array([255])));
    const view = check(
      device.createTextureView(
        texture,
        textureView2dDescriptor('hdrp-ssao-fallback-white-view', 'r8unorm'),
      ),
    );
    const sampler = check(device.createSampler(samplerDescriptor('hdrp-ssao-fallback-sampler')));
    return { device, texture, view, sampler };
  });
  if (resources !== null) fallbackCache.set(runtime, resources);
  return resources;
}

/**
 * SSAO GPU resources owned by this module (plan-strategy D-1, D-4).
 *
 * Fields are readonly per charter P5: one resource, one owner.
 */
export interface SsaoBuffers {
  /** Device identity that owns every handle in this bundle. */
  readonly device: RenderSystemRuntime['device'];
  /** 64 padded vec4 uniform buffer for hemisphere samples. */
  readonly kernelBuffer: Buffer;
  readonly kernelBytes: number;
  /** 4x4 rgba32float noise texture for per-pixel TBN rotation. */
  readonly noiseTexture: Texture;
  readonly noiseView: TextureView;
  /** SSAO uniform UBO: view (mat4) + projection (mat4) + inverseProjection (mat4). */
  readonly uniformBuffer: Buffer;
  readonly uniformBytes: number;
  readonly uniformPage: SsaoUniformPage;
}

const cache = new WeakMap<RenderSystemRuntime, SsaoBuffers>();

function destroySsaoBufferResources(runtime: RenderSystemRuntime, buffers: SsaoBuffers): void {
  for (const buffer of [buffers.kernelBuffer, buffers.uniformBuffer]) {
    destroyBuffer(runtime, buffers.device, buffer);
  }
  destroyTexture(runtime, buffers.device, buffers.noiseTexture);
}

/**
 * Release every persistent SSAO resource owned by one renderer runtime.
 *
 * The fallback texture and the enabled-path buffers are module caches keyed by
 * the runtime object, so Renderer.dispose()/recover() must explicitly retire
 * them.  Cache eviction alone loses the only owner and leaves the backing RHI
 * handles live until the device itself is collected.
 */
export function resetSsaoResources(runtime: RenderSystemRuntime): void {
  resetCached(cache, runtime, destroySsaoBufferResources);
  resetCached(fallbackCache, runtime, destroySsaoFallbackResources);
}

/**
 * Lazily allocate the 3 SSAO GPU resources for `runtime`. Returns the
 * same `SsaoBuffers` object on subsequent calls (per-RenderSystem
 * stable identity, WeakMap).
 *
 * On `device.createBuffer` / `device.createTexture` failure, fires a
 * structured error on the runtime's error registry and returns `null`.
 *
 * @returns SsaoBuffers on success, null if an allocation fails.
 */
export function getOrCreateSsaoBuffers(runtime: RenderSystemRuntime): SsaoBuffers | null {
  const cached = retireCached(cache, runtime, destroySsaoBufferResources);
  if (cached !== undefined) return cached;

  const device = runtime.device;
  const buffers = tryBuildSsao(runtime, device, (check, trackBuf, trackTex) => {
    const ubo = (label: string, size: number) => ({
      label,
      size,
      usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
    });
    const kernelData = generateSsaoKernel();
    const kernelBuffer = trackBuf(
      check(device.createBuffer(ubo('hdrp-ssao-kernel', kernelData.byteLength))),
    );
    check(device.queue.writeBuffer(kernelBuffer, 0, kernelData));
    const noiseTexture = trackTex(
      check(
        device.createTexture({
          label: 'hdrp-ssao-noise',
          size: { width: 4, height: 4, depthOrArrayLayers: 1 },
          mipLevelCount: 1,
          sampleCount: 1,
          dimension: '2d',
          format: 'rgba32float',
          usage: GPU_TEXTURE_USAGE_COPY_DST | GPU_TEXTURE_USAGE_TEXTURE_BINDING,
          textureBindingViewDimension: undefined,
        }),
      ),
    );
    check(
      device.queue.writeTexture(
        { texture: noiseTexture, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
        generateSsaoNoise(),
        { offset: 0, bytesPerRow: 4 * 4 * 4, rowsPerImage: 4 },
        { width: 4, height: 4, depthOrArrayLayers: 1 },
      ),
    );
    const noiseView = check(
      device.createTextureView(
        noiseTexture,
        textureView2dDescriptor('hdrp-ssao-noise-view', 'rgba32float'),
      ),
    );
    const uniformBuffer = trackBuf(
      check(device.createBuffer(ubo('hdrp-ssao-uniform', SSAO_UNIFORM_BYTES))),
    );
    return {
      device,
      kernelBuffer,
      kernelBytes: kernelData.byteLength,
      noiseTexture,
      noiseView,
      uniformBuffer,
      uniformBytes: SSAO_UNIFORM_BYTES,
      uniformPage: new SsaoUniformPage(),
    };
  });
  if (buffers !== null) cache.set(runtime, buffers);
  return buffers;
}
