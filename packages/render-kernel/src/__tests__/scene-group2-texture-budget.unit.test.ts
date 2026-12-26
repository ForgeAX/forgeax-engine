import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  resolveSceneGroup2FragmentSampledTextureCount,
  SCENE_GROUP2_FRAGMENT_TEXTURE_BUDGET,
} from '../core-index.js';
import { extractWaveETextureSlots } from '../host-bridge/wave-e-material-extract.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const RUST_LAYOUT_PATH = resolve(HERE, '../../rust/crates/kernel-wgpu/src/scene_gpu_layouts.rs');

function parseRustConstU32(source: string, name: string): number {
  const match = new RegExp(`pub const ${name}:\\s*u32\\s*=\\s*(\\d+);`).exec(source);
  if (match?.[1] === undefined) {
    throw new Error(`Missing Rust constant ${name} in scene_gpu_layouts.rs`);
  }
  return Number.parseInt(match[1], 10);
}

describe('Scene Group 2 fragment sampled-texture budget SSOT', () => {
  it('stays numerically aligned with Rust scene_gpu_layouts.rs capability thresholds', () => {
    const rust = readFileSync(RUST_LAYOUT_PATH, 'utf8');
    expect(SCENE_GROUP2_FRAGMENT_TEXTURE_BUDGET.forwardExtrasMinSampledTextures).toBe(
      parseRustConstU32(rust, 'FORWARD_EXTRAS_MIN_SAMPLED_TEXTURES'),
    );
    expect(SCENE_GROUP2_FRAGMENT_TEXTURE_BUDGET.extendedLightingMinSampledTextures).toBe(
      parseRustConstU32(rust, 'EXTENDED_LIGHTING_MIN_SAMPLED_TEXTURES'),
    );
    expect(SCENE_GROUP2_FRAGMENT_TEXTURE_BUDGET.extendedLightingMinStorageBuffers).toBe(
      parseRustConstU32(rust, 'EXTENDED_LIGHTING_MIN_STORAGE_BUFFERS'),
    );
    expect(SCENE_GROUP2_FRAGMENT_TEXTURE_BUDGET.extendedLightingMinArrayLayers).toBe(
      parseRustConstU32(rust, 'EXTENDED_LIGHTING_MIN_ARRAY_LAYERS'),
    );
  });

  it('computes exact Group 2 fragment texture counts across limit tiers and capability gates', () => {
    // 16-texture mobile WebGPU GPUs: base 7 + point shadow 1 = 8.
    expect(
      resolveSceneGroup2FragmentSampledTextureCount({ maxSampledTexturesPerShaderStage: 16 }),
    ).toBe(8);
    expect(
      resolveSceneGroup2FragmentSampledTextureCount({
        maxSampledTexturesPerShaderStage: 16,
        supportsCubeArrayDepth: false,
      }),
    ).toBe(7);

    // 20-27 textures: +5 forward extras = 13.
    expect(
      resolveSceneGroup2FragmentSampledTextureCount({ maxSampledTexturesPerShaderStage: 20 }),
    ).toBe(13);
    expect(
      resolveSceneGroup2FragmentSampledTextureCount({ maxSampledTexturesPerShaderStage: 27 }),
    ).toBe(13);

    // >= 28 textures with sufficient SSBOs/layers: +4 extended lighting = 17.
    expect(
      resolveSceneGroup2FragmentSampledTextureCount({ maxSampledTexturesPerShaderStage: 28 }),
    ).toBe(17);

    // >= 28 textures but insufficient SSBOs or array layers disables extended lighting -> 13.
    expect(
      resolveSceneGroup2FragmentSampledTextureCount({
        maxSampledTexturesPerShaderStage: 32,
        maxStorageBuffersPerShaderStage: 6,
      }),
    ).toBe(13);
    expect(
      resolveSceneGroup2FragmentSampledTextureCount({
        maxSampledTexturesPerShaderStage: 32,
        maxTextureArrayLayers: 16,
      }),
    ).toBe(13);

    // Explicit kernel capability booleans override limit inference.
    expect(
      resolveSceneGroup2FragmentSampledTextureCount({
        maxSampledTexturesPerShaderStage: 32,
        supportsForwardExtras: false,
        supportsExtendedLighting: false,
      }),
    ).toBe(8);
  });

  it('enforces the real Group 2 texture count inside extractWaveETextureSlots on 16-texture GPUs', () => {
    const texSlots = [
      'baseColorTexture',
      'normalTexture',
      'metallicRoughnessTexture',
      'emissiveTexture',
      'clearcoatTexture',
      'clearcoatNormalTexture',
      'sheenColorTexture',
      'anisotropyTexture',
      'iridescenceTexture',
    ] as const;
    const resolveTex = (v: unknown) => (typeof v === 'string' ? v : undefined);

    // 8 active material textures + 8 Group 2 textures = 16 <= 16 -> allowed.
    const eightMapVals = Object.fromEntries(texSlots.slice(0, 8).map((k) => [k, `tex:${k}`]));
    expect(() =>
      extractWaveETextureSlots(eightMapVals, resolveTex, () => undefined, undefined, 16),
    ).not.toThrow();

    // 9 active material textures + 8 Group 2 textures = 17 > 16 -> rejected.
    const nineMapVals = Object.fromEntries(texSlots.map((k) => [k, `tex:${k}`]));
    expect(() =>
      extractWaveETextureSlots(nineMapVals, resolveTex, () => undefined, undefined, 16),
    ).toThrow(/material-resource-budget-exceeded/);
  });
});
