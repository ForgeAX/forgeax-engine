import { linkForwardPass } from '@forgeax/engine-shader/kernel-srp';
import { describe, expect, it } from 'vitest';
import {
  buildTerrainBakedIds4BglShader,
  buildTerrainBakedWeights4BglShader,
  TERRAIN_BAKED_CUSTOM_LAYOUT,
} from '../terrain-sync.js';

function countFragmentSampledTextures(
  layout: readonly { readonly visibility: string; readonly kind: string }[],
): number {
  let count = 0;
  for (const entry of layout) {
    if (entry.visibility !== 'vertex' && entry.kind.startsWith('texture')) {
      count += 1;
    }
  }
  return count;
}

describe('Terrain 4-BGL sampled texture stage budget (16-texture WebGPU GPUs)', () => {
  it('omits unused standard PBR slots so Terrain stays within the 16-texture fragment budget', () => {
    const fragTex = countFragmentSampledTextures(TERRAIN_BAKED_CUSTOM_LAYOUT);
    // Group 2 uses up to 8 fragment sampled textures on 16-texture WebGPU devices.
    expect(fragTex).toBe(6);
    expect(8 + fragTex).toBeLessThanOrEqual(16);

    const bindings = new Set(TERRAIN_BAKED_CUSTOM_LAYOUT.map((entry) => entry.binding));
    expect(bindings).toEqual(new Set([1, 2, 3, 7, 8, 9, 10, 11]));
    expect(bindings.has(4)).toBe(false);
    expect(bindings.has(5)).toBe(false);
    expect(bindings.has(6)).toBe(false);
  });

  it('generates baked weights and IDs shaders without unused standard PBR texture declarations', () => {
    for (const shader of [
      buildTerrainBakedWeights4BglShader(false),
      buildTerrainBakedIds4BglShader(false),
    ]) {
      const code = linkForwardPass(shader, false).code;
      expect(code).toContain('@group(1) @binding(1) var t_albedo: texture_2d<f32>;');
      expect(code).toContain('@group(1) @binding(3) var t_normal: texture_2d<f32>;');
      expect(code).toContain(
        '@group(1) @binding(7) var terrainColorLayers: texture_2d_array<f32>;',
      );
      expect(code).toContain(
        '@group(1) @binding(10) var terrainEmissionLayers: texture_2d_array<f32>;',
      );
      expect(code).not.toContain('t_metallic_roughness');
      expect(code).not.toContain('t_emissive');
      expect(code).not.toContain('t_occlusion');
    }
  });
});
