import { describe, expect, it } from 'vitest';
import {
  WGSL_LUMEN_COMPOSITE_V2,
  WGSL_LUMEN_GI_RESOLVE,
  WGSL_LUMEN_REFL_TRACE_HWRT,
  WGSL_LUMEN_SC_BUILD_UPDATE_LIST,
  WGSL_LUMEN_SC_RAD_INTEGRATE,
  WGSL_LUMEN_SHORT_RANGE_AO,
  WGSL_LUMEN_SP_ADAPTIVE_SPAWN,
  WGSL_LUMEN_SP_COMPOSITE_OCT,
  WGSL_LUMEN_SP_GATHER,
  WGSL_LUMEN_SP_PLACE_UNIFORM,
  WGSL_LUMEN_SP_TRACE_HWRT,
} from '../kernel/index.js';
import { createLumenHwrtKernelFeature } from '../kernel-srp/features/lumen-hwrt-feature.js';
import type {
  KernelAssetApi,
  KernelGraphBufferHandle,
  KernelGraphTextureHandle,
  KernelPipelineTargets,
  KernelRenderGraphBuilderLike,
} from '../kernel-srp/kernel-interfaces.js';
import {
  type BindingSetId,
  type BufferId,
  ok,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
} from '../kernel-srp/kernel-primitives.js';
import type { TemporalHistoryPool, TemporalHistorySlot } from '../kernel-srp/temporal-history.js';
import type { KernelStandardPipelineFrame } from '../kernel-srp/types.js';

function makeStubAssets(): KernelAssetApi {
  let nextTex = 10;
  let nextBuf = 100;
  let nextProg = 1000;
  let nextSamp = 2000;
  return {
    createTexture: () => ok(nextTex++ as TextureId),
    destroyTexture: () => {},
    createBuffer: () => ok(nextBuf++ as BufferId),
    destroyBuffer: () => {},
    writeBuffer: () => {},
    registerShaderProgram: () => ok(nextProg++ as ShaderProgramId),
    destroyShaderProgram: () => {},
    createSampler: () => ok(nextSamp++ as SamplerId),
    destroySampler: () => {},
  } as unknown as KernelAssetApi;
}

function makeStubHistoryPool(): {
  readonly pool: TemporalHistoryPool;
  readonly acquired: Map<string, { readonly width: number; readonly height: number }>;
} {
  let nextTex = 5000;
  const acquired = new Map<string, { readonly width: number; readonly height: number }>();
  const slots = new Map<string, TemporalHistorySlot>();
  const pool = {
    acquire(key: string, desc: { readonly width: number; readonly height: number }) {
      acquired.set(key, { width: desc.width, height: desc.height });
      let slot = slots.get(key);
      if (slot === undefined) {
        slot = {
          read: nextTex++ as TextureId,
          write: nextTex++ as TextureId,
          historyValid: true,
        } as unknown as TemporalHistorySlot;
        slots.set(key, slot);
      }
      return ok(slot);
    },
    peek: (key: string) => slots.get(key),
    invalidate: () => {},
    release: (key: string) => {
      slots.delete(key);
    },
  } as unknown as TemporalHistoryPool;
  return { pool, acquired };
}

function countWgslBindings(wgsl: string): number {
  const matches = new Set<number>();
  for (const m of wgsl.matchAll(/@group\(0\)\s*@binding\((\d+)\)/g)) {
    matches.add(Number(m[1]));
  }
  return matches.size;
}

describe('Lumen P0 Stream 2 (Screen Probe, Short-Range AO, Two-Sided Foliage, ClearCoat, 3D Velocity)', () => {
  it('P0-A #1: implements AvoidSelfIntersections=3 retrace loop and MinTraceDistanceToSampleSurfaceCache=0.10m', () => {
    for (const wgsl of [WGSL_LUMEN_SP_TRACE_HWRT, WGSL_LUMEN_REFL_TRACE_HWRT]) {
      expect(wgsl).toContain('const RT_SKIP_BACKFACE_HIT_DIST: f32 = 0.05;');
      expect(wgsl).toContain('const RT_SKIP_TWO_SIDED_HIT_DIST: f32 = 0.01;');
      expect(wgsl).toContain('const RT_MIN_TRACE_DIST_SURFACE_CACHE: f32 = 0.10;');
      expect(wgsl).toContain('fn rt_hit_sidedness(');
      expect(wgsl).toContain('fn rt_trace_primary_masked_once(');
      expect(wgsl).toContain('fn rt_trace_primary_masked(');
      expect(wgsl).toContain('fn lumen_eval_surface_cache_fast_dist(');
    }
    expect(WGSL_LUMEN_SP_TRACE_HWRT).toContain(
      'lumen_eval_surface_cache_fast_dist(inst, prim_idx, rd, hit_pos, hit_t, tri_len)',
    );
    expect(WGSL_LUMEN_SP_TRACE_HWRT).toContain(
      'hit_t < RT_MIN_TRACE_DIST_SURFACE_CACHE && surf.mc_idx != SC_INVALID_MESH_CARDS',
    );
  });

  it('P0-A #3: removes pre-weight 10.0 clamps in gather/trace-hwrt and clamps post-weight in composite-oct', () => {
    expect(WGSL_LUMEN_SP_GATHER).not.toContain('lumen_clamp_ray_intensity(rad, 10.0)');
    expect(WGSL_LUMEN_SP_TRACE_HWRT).not.toContain('lumen_clamp_ray_intensity(rad, 10.0)');
    expect(WGSL_LUMEN_SP_TRACE_HWRT).not.toContain('lumen_clamp_ray_intensity(hit_rad, 10.0)');
    expect(WGSL_LUMEN_SP_COMPOSITE_OCT).toContain('const SP_MAX_RAY_INTENSITY: f32 = 10.0;');
    expect(WGSL_LUMEN_SP_COMPOSITE_OCT).toContain(
      'let weighted_rad = max(tr.rgb, vec3<f32>(0.0)) * sample_weight;',
    );
    expect(WGSL_LUMEN_SP_COMPOSITE_OCT).toContain(
      'let w_rad = lumen_clamp_ray_intensity(weighted_rad, SP_MAX_RAY_INTENSITY);',
    );
    expect(WGSL_LUMEN_SP_COMPOSITE_OCT).not.toContain('vec3<f32>(10.0)) * sample_weight');
  });

  it('P0-A #4: implements GTAO Correction, Jimenez Alg 2 bent normal, 32px probe radius, 0.3 FG reject, 0.5 AO multibounce cap', () => {
    expect(WGSL_LUMEN_SHORT_RANGE_AO).toContain('const SHORT_AO_PROBE_SPACING_PX: f32 = 32.0;');
    expect(WGSL_LUMEN_SHORT_RANGE_AO).toContain('const SHORT_AO_FG_REJECT_FRACTION: f32 = 0.3;');
    expect(WGSL_LUMEN_SHORT_RANGE_AO).toContain('const SHORT_AO_MIN_VISIBILITY: f32 = 0.03;');
    expect(WGSL_LUMEN_SHORT_RANGE_AO).toContain(
      'let correction = proj_n_len * max(n_ang * sin_n + cos_n, 0.0);',
    );
    expect(WGSL_LUMEN_SHORT_RANGE_AO).toContain(
      'clamp(vis_sum / max(corr_sum, 1e-4), SHORT_AO_MIN_VISIBILITY, 1.0)',
    );
    expect(WGSL_LUMEN_SHORT_RANGE_AO).toContain('6.0 * sin(h0 - n_ang) - sin(3.0 * h0 - n_ang)');
    expect(WGSL_LUMEN_SHORT_RANGE_AO).toContain('-cos(3.0 * h0 - n_ang) - cos(3.0 * h1 - n_ang)');
    expect(WGSL_LUMEN_SHORT_RANGE_AO).not.toContain('(h1 + h2) * 0.5');

    // AO multibounce albedo capped at UE MaxMultibounceAlbedo = 0.5
    expect(WGSL_LUMEN_COMPOSITE_V2).toContain('const LUMEN_MAX_AO_MULTIBOUNCE_ALBEDO: f32 = 0.5;');
    expect(WGSL_LUMEN_COMPOSITE_V2).toContain(
      'clamp(base_color, vec3<f32>(0.0), vec3<f32>(LUMEN_MAX_AO_MULTIBOUNCE_ALBEDO))',
    );

    // Single full-res Short-Range AO temporal accumulation in gi-resolve.wgsl
    expect(WGSL_LUMEN_GI_RESOLVE).toContain('var t_short_ao_hist: texture_2d<f32>;');
    expect(WGSL_LUMEN_GI_RESOLVE).toContain(
      'var out_short_ao: texture_storage_2d<rgba16float, write>;',
    );
    expect(WGSL_LUMEN_GI_RESOLVE).toContain('fn clamp_short_ao_history(');
  });

  it('P0-A #5 & #6: applies directional cone-cone SpecularOcclusion only to rough spec and fixes ClearCoat bottom lobe', () => {
    // P0-A #5: cone-cone specular occlusion applied only to rough_spec_rad, never traced_refl_rgb
    expect(WGSL_LUMEN_COMPOSITE_V2).toContain('fn lumen_calc_specular_occlusion(');
    expect(WGSL_LUMEN_COMPOSITE_V2).toContain('let rough_spec_occ = rough_spec_rad * spec_ao;');
    expect(WGSL_LUMEN_COMPOSITE_V2).toContain(
      'let spec_rad = mix(rough_spec_occ, traced_refl_rgb, eff_alpha);',
    );
    expect(WGSL_LUMEN_COMPOSITE_V2).not.toContain('spec_rad * brdf_spec * spec_ao');
    expect(WGSL_LUMEN_COMPOSITE_V2).not.toContain('cc_f_env * cc_spec_ao');

    // P0-A #6: ClearCoat forces rough spec in gi-resolve and applies metallic absorption remap in composite-v2
    expect(WGSL_LUMEN_GI_RESOLVE).toContain(
      'let is_clearcoat = shading_model == LUMEN_SM_CLEAR_COAT;',
    );
    expect(WGSL_LUMEN_GI_RESOLVE).toContain(
      '(is_clearcoat || (roughness < 0.85 && roughness > max(max_rough - 0.12, 0.04)))',
    );
    expect(WGSL_LUMEN_COMPOSITE_V2).toContain('fn lumen_remap_clearcoat(');
    expect(WGSL_LUMEN_COMPOSITE_V2).toContain('let metal_spec = 0.9;');
  });

  it('P0-A #8: reconstructs 3D previous world position with prev_inv_view_proj + 3D velocity Z', () => {
    expect(WGSL_LUMEN_SP_PLACE_UNIFORM).toContain('prev_inv_view_proj: mat4x4<f32>,');
    expect(WGSL_LUMEN_SP_PLACE_UNIFORM).toContain('fn lumen_reconstruct_prev_world_3d(');
    expect(WGSL_LUMEN_SP_PLACE_UNIFORM).toContain('lumen_reconstruct_prev_world_3d(');
    expect(WGSL_LUMEN_SP_PLACE_UNIFORM).not.toContain(
      'lumen_reconstruct_world(p_reproj.prev_uv, depth, u_lumen.inv_view_proj)',
    );
    expect(WGSL_LUMEN_SP_GATHER).toContain('lumen_reconstruct_prev_world_3d(');
    expect(WGSL_LUMEN_SP_GATHER).not.toContain(
      'lumen_reconstruct_world(ss.uv - mot_uv, textureLoad(t_depth',
    );
  });

  it('P0-B #12: supports Two-Sided Foliage spherical visibility, flipped bias, BackfaceDiffuseIndirect, and relaxed thresholds', () => {
    expect(WGSL_LUMEN_SP_GATHER).toContain('lumen_has_spherical_visibility(');
    expect(WGSL_LUMEN_SP_GATHER).toContain(
      'let is_foliage_backface = any_sph && dot(rd, wn) < 0.0;',
    );
    expect(WGSL_LUMEN_SP_GATHER).toContain('let bias_n = select(wn, -wn, is_foliage_backface);');
    expect(WGSL_LUMEN_SP_GATHER).toContain('if (!is_foliage_backface) {');

    expect(WGSL_LUMEN_SP_ADAPTIVE_SPAWN).toContain('select(-10000.0, -2500.0, is_foliage)');
    expect(WGSL_LUMEN_GI_RESOLVE).toContain(
      'let interp_depth_w = select(-10000.0, -2500.0, is_foliage);',
    );
    expect(WGSL_LUMEN_GI_RESOLVE).toContain('let dist_frac = select(0.01, 0.03, is_foliage);');
    expect(WGSL_LUMEN_GI_RESOLVE).toContain('sample_sp_irradiance_6x6(cand_pc[c], -wn, irr_dims)');
    expect(WGSL_LUMEN_GI_RESOLVE).toContain('var t_backface_gi_hist: texture_2d<f32>;');
    expect(WGSL_LUMEN_GI_RESOLVE).toContain(
      'var out_backface_gi: texture_storage_2d<rgba16float, write>;',
    );

    expect(WGSL_LUMEN_COMPOSITE_V2).toContain('var t_backface_gi: texture_2d<f32>;');
    expect(WGSL_LUMEN_COMPOSITE_V2).toContain('bf_irr * (sss_color * sss_opacity)');
  });

  it('wires lumen-hwrt-feature without short-ao-temporal, with full-res shortAo + backfaceGi, exact bindings, and 672B UBO', () => {
    const assets = makeStubAssets();
    const { pool, acquired } = makeStubHistoryPool();
    const handle = createLumenHwrtKernelFeature(assets, { historyPool: pool }).unwrap();
    try {
      const computePasses = new Map<
        string,
        {
          readonly prepare?: (frame: KernelStandardPipelineFrame, res: unknown) => void;
          readonly texW?: readonly unknown[];
        }
      >();
      const rasterPasses = new Map<
        string,
        { readonly prepare?: (frame: KernelStandardPipelineFrame, res: unknown) => void }
      >();
      const extras = new Map<string, unknown>();
      let nextH = 1;
      const mkTex = (tag: string) =>
        ({ id: nextH++, tag, format: 'rgba16float' }) as unknown as KernelGraphTextureHandle;
      const mkBuf = (tag: string) => ({ id: nextH++, tag }) as unknown as KernelGraphBufferHandle;

      const builder = {
        createTexture: (tag: string) => ok(mkTex(tag)),
        importTexture: (tag: string) => ok(mkTex(tag)),
        importBuffer: (tag: string) => ok(mkBuf(tag)),
        view: (h: KernelGraphTextureHandle) => h,
        addComputePass: (
          name: string,
          desc: {
            readonly prepare?: (frame: KernelStandardPipelineFrame, res: unknown) => void;
            readonly textureWrites?: readonly unknown[];
          },
        ) => {
          computePasses.set(name, { prepare: desc.prepare, texW: desc.textureWrites });
          return ok(undefined);
        },
        addRasterPass: (
          name: string,
          desc: { readonly prepare?: (frame: KernelStandardPipelineFrame, res: unknown) => void },
        ) => {
          rasterPasses.set(name, { prepare: desc.prepare });
          return ok(undefined);
        },
      } as unknown as KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;

      const targets = {
        sceneColor: mkTex('sceneColor'),
        currentColor: mkTex('currentColor'),
        sceneDepth: mkTex('sceneDepth'),
        extras: {
          gbufNormal: mkTex('gbufNormal'),
          gbufDiffuse: mkTex('gbufDiffuse'),
          gbufMetalRough: mkTex('gbufMetalRough'),
        },
        setExtra: (k: string, v: unknown) => extras.set(k, v),
        setExtraMeta: () => {},
        setExtraBuffer: () => {},
        setCurrentColor: () => {},
      } as unknown as KernelPipelineTargets;

      handle.feature.install(builder, targets).unwrap();

      // Redundant half-res short-ao-temporal pass must be removed
      expect(computePasses.has('lumen-hwrt.short-ao-temporal')).toBe(false);
      expect(computePasses.has('lumen-hwrt.short-ao')).toBe(true);
      expect(computePasses.has('lumen-hwrt.gi-resolve')).toBe(true);
      expect(rasterPasses.has('lumen-hwrt.composite')).toBe(true);
      expect(extras.has('lumenHzb')).toBe(true);
      expect(extras.has('lumenBackfaceGi')).toBe(true);

      // Prepare HZB, gi-resolve, and composite passes to verify UBO byte size and exact binding slot counts
      let capturedUboBytes = 0;
      let capturedUbo: Float32Array | undefined;
      const makeRes = () => {
        const boundSlots = new Set<number>();
        const res = {
          writeUniform: (bytes: Uint8Array) => {
            capturedUboBytes = bytes.byteLength;
            capturedUbo = new Float32Array(
              bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
            );
            return { offset: 0, length: bytes.byteLength };
          },
          beginBindingSet: () => ({
            bindUniformSlice: (slot: number) => boundSlots.add(slot),
            bindBuffer: (slot: number) => boundSlots.add(slot),
            bindSampler: (slot: number) => boundSlots.add(slot),
            bindTextureView: (slot: number) => boundSlots.add(slot),
            bindTexture: (slot: number) => boundSlots.add(slot),
            finish: () => 1 as BindingSetId,
          }),
          bindTexture: (_b: unknown, slot: number) => boundSlots.add(slot),
          boundSlots,
        };
        return res;
      };

      const viewProj = new Float32Array([2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0.5, 0, 0, 0, 0.25, 1]);
      const frame = {
        width: 1280,
        height: 720,
        renderScale: 1,
        camera: {
          position: [1, 2, 3],
          viewProj,
          unjitteredViewProj: viewProj,
        },
        fallbackLightDir: [0, 1, 0],
        fallbackLightColorIntensity: [1, 1, 1, 1],
        fallbackAmbient: [0.1, 0.1, 0.1, 1],
        defaultEnvCubeTexture: 1 as TextureId,
        defaultWhiteTexture: 2 as TextureId,
      } as unknown as KernelStandardPipelineFrame;

      const hzbRes = makeRes();
      computePasses.get('lumen-hwrt.hzb')?.prepare?.(frame, hzbRes);
      expect(capturedUboBytes).toBe(220 * 4);
      // Verify prev_inv_view_proj (offset 152..167) is inverse of prev_view_proj (offset 32..47)
      expect(capturedUbo?.[152]).toBeCloseTo(0.5, 5);
      expect(capturedUbo?.[157]).toBeCloseTo(0.5, 5);
      expect(capturedUbo?.[162]).toBeCloseTo(2.0, 5);
      expect(capturedUbo?.[166]).toBeCloseTo(-0.5, 5);

      // Verify full-res history allocation for both shortAo and backfaceGi
      expect(acquired.get('lumen-hwrt.short-ao-history')).toEqual({ width: 1280, height: 720 });
      expect(acquired.get('lumen-hwrt.backface-gi-history')).toEqual({ width: 1280, height: 720 });

      const giRes = makeRes();
      computePasses.get('lumen-hwrt.gi-resolve')?.prepare?.(frame, giRes);
      expect(giRes.boundSlots.size).toBe(countWgslBindings(WGSL_LUMEN_GI_RESOLVE));
      expect(giRes.boundSlots.size).toBe(30);

      const compRes = makeRes();
      rasterPasses.get('lumen-hwrt.composite')?.prepare?.(frame, compRes);
      expect(compRes.boundSlots.size).toBe(countWgslBindings(WGSL_LUMEN_COMPOSITE_V2));
      expect(compRes.boundSlots.size).toBe(12);
    } finally {
      handle.dispose();
    }
  });

  it('verifies GTAO Correction and Jimenez Algorithm 2 exact bent-normal math', () => {
    // Grazing unoccluded surface: NormalAngle = pi/3, H0 = -pi/6, H1 = 5*pi/6
    const nAng = Math.PI / 3;
    const cosN = Math.cos(nAng);
    const sinN = Math.sin(nAng);
    const h0 = nAng - Math.PI * 0.5;
    const h1 = nAng + Math.PI * 0.5;
    const arc0 = (cosN + 2 * h0 * sinN - Math.cos(2 * h0 - nAng)) * 0.25;
    const arc1 = (cosN + 2 * h1 * sinN - Math.cos(2 * h1 - nAng)) * 0.25;
    const correction = nAng * sinN + cosN;
    expect((arc0 + arc1) / correction).toBeCloseTo(1.0, 5);

    // Jimenez Algorithm 2: single slice yields t0 = (4/3)*sin(N), t1 = (2/3)*cos(N) due to |sin(theta)|
    // Jacobian, so summing 2 orthogonal slices cancels the 2x view-axis sum and recovers N exactly!
    const t0 =
      (6 * Math.sin(h0 - nAng) -
        Math.sin(3 * h0 - nAng) +
        6 * Math.sin(h1 - nAng) -
        Math.sin(3 * h1 - nAng) +
        16 * sinN -
        3 * (Math.sin(h0 + nAng) + Math.sin(h1 + nAng))) /
      12;
    const t1 =
      (-Math.cos(3 * h0 - nAng) -
        Math.cos(3 * h1 - nAng) +
        8 * cosN -
        3 * (Math.cos(h0 + nAng) + Math.cos(h1 + nAng))) /
      12;
    expect(t0).toBeCloseTo((4 / 3) * sinN, 5);
    expect(t1).toBeCloseTo((2 / 3) * cosN, 5);

    // 2 orthogonal slices on an unoccluded arbitrary tilted 3D normal recover exact N after normalization:
    const n3: readonly [number, number, number] = [0.6, -0.48, 0.64]; // unit normal (0.36 + 0.2304 + 0.4096 = 1.0)
    const sliceSum = [0, 0, 0];
    for (const [tx, ty] of [
      [1, 0],
      [0, 1],
    ] as const) {
      const projT = n3[0] * tx + n3[1] * ty;
      const projZ = n3[2];
      const projLen = Math.hypot(projT, projZ);
      const cN = projZ / projLen;
      const sN = projT / projLen;
      const aN = Math.sign(projT || 1) * Math.acos(cN);
      const sh0 = aN - Math.PI * 0.5;
      const sh1 = aN + Math.PI * 0.5;
      const st0 =
        (6 * Math.sin(sh0 - aN) -
          Math.sin(3 * sh0 - aN) +
          6 * Math.sin(sh1 - aN) -
          Math.sin(3 * sh1 - aN) +
          16 * sN -
          3 * (Math.sin(sh0 + aN) + Math.sin(sh1 + aN))) /
        12;
      const st1 =
        (-Math.cos(3 * sh0 - aN) -
          Math.cos(3 * sh1 - aN) +
          8 * cN -
          3 * (Math.cos(sh0 + aN) + Math.cos(sh1 + aN))) /
        12;
      sliceSum[0] += tx * st0 * projLen;
      sliceSum[1] += ty * st0 * projLen;
      sliceSum[2] += st1 * projLen;
    }
    const len = Math.hypot(sliceSum[0], sliceSum[1], sliceSum[2]);
    expect(sliceSum[0] / len).toBeCloseTo(n3[0], 5);
    expect(sliceSum[1] / len).toBeCloseTo(n3[1], 5);
    expect(sliceSum[2] / len).toBeCloseTo(n3[2], 5);

    // Asymmetric wall on +slice side (nAng = 0, h0 = -pi/2, h1 = 0): bent normal tilts away (-slice)
    const asymT0 =
      (6 * Math.sin(-Math.PI / 2) - Math.sin((-3 * Math.PI) / 2) - 3 * Math.sin(-Math.PI / 2)) / 12;
    expect(asymT0).toBeCloseTo(-1 / 3, 5);
  });

  it('UE 5.9.0 Surface Cache ResampleLightingHistory preserves radiosity temporal history and EMA alpha', () => {
    expect(WGSL_LUMEN_SC_BUILD_UPDATE_LIST).toContain('const SC_PAGE_FLAG_RESAMPLED: u32 = 8u;');
    expect(WGSL_LUMEN_SC_BUILD_UPDATE_LIST).toContain(
      'let is_resampled = (page.temporal.z & SC_PAGE_FLAG_RESAMPLED) != 0u;',
    );
    expect(WGSL_LUMEN_SC_BUILD_UPDATE_LIST).toContain('(just_captured && !is_resampled)');
    expect(WGSL_LUMEN_SC_BUILD_UPDATE_LIST).toContain(
      'let seeded_hist = select(min(prev_hist + 1u, 1024u), 5u, is_resampled && prev_hist == 0u);',
    );
    expect(WGSL_LUMEN_SC_RAD_INTEGRATE).toContain(
      'let alpha = select(1.0 / (1.0 + min(f32(hist_count), 4.0)), 1.0, hist_count <= 1u);',
    );
  });

  it('UE 5.9.0 TranslucencyVolume defaults GridPixelSize to High@2 (64) with Epic@3 (32) selectable', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(
      resolve(import.meta.dirname, '../kernel-srp/features/lumen-hwrt-feature.ts'),
      'utf8',
    );
    expect(src).toContain('tvGridPixelSize: options.tvGridPixelSize ?? 64,');
  });
});
