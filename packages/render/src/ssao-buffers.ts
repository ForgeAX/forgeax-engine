// @forgeax/engine-render — Deterministic HDRP SSAO hemisphere kernel & tangent noise data.

import {
  type Buffer,
  ok,
  type Result,
  type RhiDevice,
  type RhiError,
  type Sampler,
  type Texture,
  type TextureView,
} from '@forgeax/engine-rhi';
import { samplerDescriptor } from './gpu-resource.js';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from './gpu-texture-usage.js';
import { GPU_BUFFER_USAGE_COPY_DST, GPU_BUFFER_USAGE_UNIFORM } from './gpu-usage.js';
import { SSAO_UNIFORM_BYTES } from './ssao-uniform.js';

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

export interface SsaoGpuBuffers {
  readonly kernelBuffer: Buffer;
  readonly noiseTexture: Texture;
  readonly noiseView: TextureView;
  readonly noiseSampler: Sampler;
  readonly uniformBuffer: Buffer;
  dispose(): void;
}

/** Allocates persistent HDRP SSAO kernel UBO, 4x4 rotation noise texture, and uniform UBO. */
export function createSsaoGpuBuffers(device: RhiDevice): Result<SsaoGpuBuffers, RhiError> {
  const kernelData = generateSsaoKernel();
  const kernelBuffer = device.createBuffer({
    label: 'hdrp-ssao-kernel',
    size: kernelData.byteLength,
    usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
  });
  if (!kernelBuffer.ok) return kernelBuffer;
  const kWrite = device.queue.writeBuffer(kernelBuffer.value, 0, kernelData);
  if (!kWrite.ok) {
    device.destroyBuffer(kernelBuffer.value);
    return kWrite;
  }

  const noiseData = generateSsaoNoise();
  const noiseTexture = device.createTexture({
    label: 'hdrp-ssao-noise',
    format: 'rgba32float',
    size: { width: 4, height: 4, depthOrArrayLayers: 1 },
    usage: GPU_TEXTURE_USAGE_TEXTURE_BINDING | GPU_TEXTURE_USAGE_COPY_DST,
  });
  if (!noiseTexture.ok) {
    device.destroyBuffer(kernelBuffer.value);
    return noiseTexture;
  }
  const nWrite = device.queue.writeTexture(
    { texture: noiseTexture.value, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
    noiseData,
    { bytesPerRow: 4 * 16, rowsPerImage: 4 },
    { width: 4, height: 4, depthOrArrayLayers: 1 },
  );
  if (!nWrite.ok) {
    device.destroyTexture(noiseTexture.value);
    device.destroyBuffer(kernelBuffer.value);
    return nWrite;
  }
  const noiseView = device.createTextureView(noiseTexture.value, {
    label: 'hdrp-ssao-noise.view',
    dimension: '2d',
  });
  if (!noiseView.ok) {
    device.destroyTexture(noiseTexture.value);
    device.destroyBuffer(kernelBuffer.value);
    return noiseView;
  }
  const noiseSampler = device.createSampler(
    samplerDescriptor('hdrp-ssao-noise.sampler', 'nearest', 'repeat'),
  );
  if (!noiseSampler.ok) {
    device.destroyTexture(noiseTexture.value);
    device.destroyBuffer(kernelBuffer.value);
    return noiseSampler;
  }

  const uniformBuffer = device.createBuffer({
    label: 'hdrp-ssao-uniform',
    size: SSAO_UNIFORM_BYTES,
    usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
  });
  if (!uniformBuffer.ok) {
    device.destroyTexture(noiseTexture.value);
    device.destroyBuffer(kernelBuffer.value);
    return uniformBuffer;
  }

  return ok({
    kernelBuffer: kernelBuffer.value,
    noiseTexture: noiseTexture.value,
    noiseView: noiseView.value,
    noiseSampler: noiseSampler.value,
    uniformBuffer: uniformBuffer.value,
    dispose() {
      device.destroyBuffer(kernelBuffer.value);
      device.destroyBuffer(uniformBuffer.value);
      device.destroyTexture(noiseTexture.value);
    },
  });
}
