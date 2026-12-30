import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { packScDirectUniforms } from '../features/dynamic-gi-surface-cache-passes.js';
import type { KernelStandardPipelineFrame } from '../types.js';

const ASSETS_DIR = resolve(fileURLToPath(new URL('../../kernel/pipeline-assets', import.meta.url)));

function readAsset(rel: string): string {
  return readFileSync(resolve(ASSETS_DIR, rel), 'utf8');
}

describe('DynamicGi Surface Cache P0-A & P0-B shader & UBO contracts', () => {
  it('P0-A #1: radiosity-trace enables backface culling, AvoidSelfIntersections, and 0.10m min SC distance', () => {
    const src = readAsset('dynamic-gi/surface-cache/radiosity-trace.wgsl');
    expect(src).toContain('const RAD_RAY_FLAG_CULL_BACK_FACING: u32 = 0x10u;');
    expect(src).toContain('const RAD_SKIP_BACK_FACE_HIT_DIST: f32 = 0.05;');
    expect(src).toContain('const RAD_SKIP_TWO_SIDED_HIT_DIST: f32 = 0.01;');
    expect(src).toContain('const RAD_MIN_TRACE_DIST_SAMPLE_SC: f32 = 0.10;');
    expect(src).toContain('if (hit_t < RAD_MIN_TRACE_DIST_SAMPLE_SC)');
  });

  it('P0-A #2: plumbs cachedPreExposure into SC UBO, final-sampling inv_pre_exp, and radiosity MaxRayIntensity clamp', () => {
    const finalSrc = readAsset('dynamic-gi/surface-cache/final-sampling.wgsl');
    expect(finalSrc).toContain('fn sample_dynamic_gi_mesh_cards_final_ex(');
    expect(finalSrc).toContain('select(1.0, inv_pre_exp, inv_pre_exp > 0.0)');
    expect(finalSrc).not.toContain(
      'sample_dynamic_gi_card_final_ex(card, mc_pos, mostly_two_sided, 1.0)',
    );
    const rtHelpersSrc = readAsset('dynamic-gi/common/rt-helpers.wgsl');
    expect(rtHelpersSrc).toContain(
      'select(1.0, u_dynamic_gi.far_field1.w, u_dynamic_gi.far_field1.w > 0.0)',
    );
    expect(rtHelpersSrc).toContain(
      'sample_dynamic_gi_mesh_cards_final_ex(mc_idx, hit_pos, face_wn, inv_pre_exp)',
    );

    const radSrc = readAsset('dynamic-gi/surface-cache/radiosity-trace.wgsl');
    expect(radSrc).toContain('40.0 * one_over_pre_exp');

    const fakeFrame = {
      camera: {
        position: [1, 2, 3],
        viewProj: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      },
      lights: [],
      preExposure: 4.0,
    } as unknown as KernelStandardPipelineFrame;
    const uboBuf = new ArrayBuffer(240);
    const radBuf = new ArrayBuffer(240);
    const fakeSc = {
      budgets: {
        maxUpdateTiles: 256,
        maxCardTiles: 512,
        maxLightTiles: 1024,
        maxShadowTraces: 4096,
        maxRadUpdateTiles: 128,
        maxRadTiles: 256,
        atlasTilesPerAxis: 512,
        maxLightsPerTile: 8,
      },
      uboU32: new Uint32Array(uboBuf),
      uboF32: new Float32Array(uboBuf),
      radUboU32: new Uint32Array(radBuf),
      radUboF32: new Float32Array(radBuf),
    } as unknown as Parameters<typeof packScDirectUniforms>[1];
    packScDirectUniforms(
      fakeFrame,
      fakeSc,
      7,
      [1, 1, 1],
      -1,
      0,
      0,
      0,
      [0, 0, 0, 0],
      4.0,
      [1, 400, 0.25, 200],
    );
    for (const f32 of [fakeSc.uboF32, fakeSc.radUboF32]) {
      expect(f32[11]).toBeCloseTo(4.0, 5);
      expect(f32[12]).toBeCloseTo(0.25, 5);
      expect(f32[56]).toBeCloseTo(1.0, 5);
      expect(f32[57]).toBeCloseTo(400.0, 5);
      expect(f32[58]).toBeCloseTo(0.25, 5);
      expect(f32[59]).toBeCloseTo(200.0, 5);
    }
  });

  it('P0-A #7: feedback-compact resolves s_page_table indirection and FarField wires into direct-hwrt & radiosity-trace', () => {
    const fbSrc = readAsset('dynamic-gi/surface-cache/feedback-compact.wgsl');
    expect(fbSrc).toContain(
      '@group(0) @binding(7) var<storage, read> s_page_table: array<vec2<u32>>;',
    );
    expect(fbSrc).toContain('let card_page_idx = pt.y;');

    const dirCommon = readAsset('dynamic-gi/surface-cache/direct-common.wgsl');
    expect(dirCommon).toContain('far_field_params: vec4<f32>,');
    expect(dirCommon).not.toContain('out.ray_dist = 200.0;');

    const dirHwrt = readAsset('dynamic-gi/surface-cache/direct-hwrt.wgsl');
    expect(dirHwrt).toContain('@group(0) @binding(16) var far_field_tlas: acceleration_structure;');
    expect(dirHwrt).toContain(
      'let is_far_field_card = ((bitcast<u32>(card.mc_origin_axes.w) >> 25u) & 1u) != 0u;',
    );

    const radSrc = readAsset('dynamic-gi/surface-cache/radiosity-trace.wgsl');
    expect(radSrc).toContain('@group(0) @binding(21) var far_field_tlas: acceleration_structure;');
    expect(radSrc).toContain('@group(0) @binding(22) var<storage, read> far_field_rt_instances');
  });

  it('P0-A #8 & P0-B #9: card capture handles Unlit/Subsurface, and sampling applies 0.5-texel border + dual-mip page table', () => {
    const bumpSrc = readAsset('core/passes/bump-n.wgsl');
    expect(bumpSrc).toContain('let is_unlit = (mat_flags & 8u) != 0u || _model_code == 1u;');
    expect(bumpSrc).toContain('diffuse_color = vec3<f32>(0.0);');
    expect(bumpSrc).toContain('diffuse_color = saturate(diffuse_color + sss_color);');

    const finalSrc = readAsset('dynamic-gi/surface-cache/final-sampling.wgsl');
    expect(finalSrc).toContain('fn scf_resolve_page_table(');
    expect(finalSrc).toContain('let hires_pt_off = card.page_meta.w;');
    expect(finalSrc).toContain(
      'let min_uv_border = select(vec2<f32>(0.5), vec2<f32>(0.0), v_page == vec2<u32>(0u));',
    );

    const commonSrc = readAsset('dynamic-gi/surface-cache/common.wgsl');
    expect(commonSrc).toContain('fn sc_resolve_page_table(');
    expect(commonSrc).toContain('let hires_pt_off = card.page_meta.w;');
    expect(commonSrc).toContain(
      'let min_uv_border = select(vec2<f32>(0.5), vec2<f32>(0.0), v_page == vec2<u32>(0u));',
    );
  });

  it('holds scene-wide CachedLightingPreExposure invariant across auto-exposure transitions', () => {
    const uniformsSrc = readFileSync(
      resolve(fileURLToPath(new URL('../features/dynamic-gi-uniforms.ts', import.meta.url))),
      'utf8',
    );
    const fnStart = uniformsSrc.indexOf('function updateCachedPreExposure(');
    expect(fnStart).toBeGreaterThan(-1);
    const fnBody = uniformsSrc.slice(fnStart, fnStart + 900);
    expect(fnBody).toContain('if (!state.cachedPreExposureInitialized)');
    expect(fnBody).not.toContain('evDelta >= 2.0');
  });
});
