// pbr-skin-compose.unit.test.ts — feat-20260523-skin-skeleton-animation M3 / T-32.
//
// Tests that compileShader composes default-standard-pbr-skin.wgsl successfully
// through naga_oil (naga parse/validate passes). Verifies the composed output
// contains the skin-specific bindings and vertex inputs.
//
// Anchors:
//   - plan acceptanceCheck: compileShader not error
//   - plan acceptanceCheck: compose output contains palette: array<mat4x4<f32>>
//   - plan acceptanceCheck: compose output contains skinIndex/skinWeight @location
//   - AC-23 / AC-24 vertex input + palette binding verification
//   - plan-strategy D-3: independent WGSL template compose

import { join } from 'node:path';
import { compileShader, generateParameterModule } from '@forgeax/engine-shader-compiler';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_STANDARD_PBR_PARAM_SCHEMA } from '../../shader/src/material-schemas.js';
import { entryImports, readSrc } from './standard-test-composition.js';

const GENERATED_STANDARD_INTERFACE = generateParameterModule(DEFAULT_STANDARD_PBR_PARAM_SCHEMA, {
  includeResources: false,
});

describe('T-32 — default-standard-pbr-skin.wgsl compose test', () => {
  let composedWgsl: string;

  beforeAll(async () => {
    const srcPath = join(import.meta.dirname, '..', '..', 'shader', 'src', 'default-standard-pbr-skin.wgsl');
    const { stockShaderVariants } = await import('../src/stock-shader-families.js');
    const skinSource = stockShaderVariants('default-standard-pbr.wgsl', readSrc('default-standard-pbr.wgsl'))?.find(
      (variant) => variant.fileName === 'default-standard-pbr-skin.wgsl',
    )?.source;
    if (skinSource === undefined) throw new Error('Missing stock default-standard-pbr-skin.wgsl variant');
    const source = skinSource.replace(/^\s*#pragma\s+(?!material_slot\b).*$/gm, '');
    const r = await compileShader(source, {
      id: srcPath,
      imports: entryImports(source),
      defines: {
        STORAGE_BUFFER_AVAILABLE: true,
        PER_INSTANCE_REGION: false,
        CLUSTER_FORWARD_AVAILABLE: false,
        TRANSMISSION_AVAILABLE: false,
        GPU_DRIVEN_SCENE_INDEX_AVAILABLE: false,
      },
      generatedParameters: GENERATED_STANDARD_INTERFACE,
    });
    if (!r.ok) {
      throw new Error(`compileShader failed: ${r.error.message}\nhint: ${r.error.hint}`);
    }
    composedWgsl = r.value.manifestEntry.wgsl;
  });

  it('compileShader succeeds (naga parse/validate passes)', () => {
    // If beforeAll completed without throwing, compose succeeded.
    expect(composedWgsl.length).toBeGreaterThan(0);
  });

  it('composed output contains the Skin task binding declaration', () => {
    // The storage variant reads transient Skin task output at @group(2)
    // @binding(1) and its per-draw task address at @binding(2). naga_oil may
    // prefix member names; check the declarations and binding annotations.
    expect(composedWgsl).toMatch(/skinTaskOutput/);
    expect(composedWgsl).toMatch(/binding\(1\)/);
    expect(composedWgsl).toMatch(/array<vec4<u32>>/);
    expect(composedWgsl).toMatch(/skinTaskAddress/);
  });

  it('composed output contains skinIndex vertex input @location(4)', () => {
    // skinIndex at @location(4) — may be renamed by naga_oil writeback
    expect(composedWgsl).toMatch(/skinIndex/);
    expect(composedWgsl).toMatch(/location\(4\)/);
  });

  it('composed output contains skinWeight vertex input @location(5)', () => {
    // skinWeight at @location(5) -- float32x4 per vertex-attribute-layout.ts
    expect(composedWgsl).toMatch(/@location\(5\)\s*\w*\s*skinWeight\s*:\s*vec4<f32>/);
  });

  it('composed output contains meshes binding (existing @group(2)@binding(0))', () => {
    // The meshes binding should be preserved from common.wgsl at @group(2)@binding(0)
    expect(composedWgsl).toMatch(/@group\(2\)\s*@binding\(0\)/);
  });

  it('composed output contains a vertex entry point vs_main', () => {
    expect(composedWgsl).toMatch(/fn\s+vs_main\s*\(/);
  });

  it('composed output contains a fragment entry point fs_main', () => {
    expect(composedWgsl).toMatch(/fn\s+fs_main\s*\(/);
  });
});
