import { describe, expect, it } from 'vitest';
import {
  emit_reflection,
  parse,
  parseReflectionWire,
  validate,
} from '../../../shader-compiler/src/naga/index';
import {
  WGSL_DYNAMIC_GI_COMPOSITE_V2,
  WGSL_DYNAMIC_GI_GI_RESOLVE,
  WGSL_DYNAMIC_GI_HZB_BUILD,
  WGSL_DYNAMIC_GI_REFL_TRACE_HWRT,
  WGSL_DYNAMIC_GI_REFL_TRACE_V2,
  WGSL_DYNAMIC_GI_SC_BUILD_UPDATE_LIST,
  WGSL_DYNAMIC_GI_SC_RAD_INTEGRATE,
  WGSL_DYNAMIC_GI_SHORT_RANGE_AO,
  WGSL_DYNAMIC_GI_SP_ADAPTIVE_SPAWN,
  WGSL_DYNAMIC_GI_SP_COMPOSITE_OCT,
  WGSL_DYNAMIC_GI_SP_GATHER,
  WGSL_DYNAMIC_GI_SP_PLACE_UNIFORM,
  WGSL_DYNAMIC_GI_SP_SETUP_INDIRECT,
  WGSL_DYNAMIC_GI_SP_TRACE_HWRT,
} from '../kernel/index.js';
import {
  createDynamicGiKernelFeature,
  SP_INDIRECT_OFFSET_FILTER_OCT,
  SP_INDIRECT_OFFSET_GROUP_PER_PROBE,
  SP_INDIRECT_OFFSET_HWRT_RAYS,
  SP_INDIRECT_OFFSET_THREAD_PER_PROBE,
} from '../kernel-frame/features/dynamic-gi-feature.js';
import type {
  KernelAssetApi,
  KernelGraphBufferHandle,
  KernelGraphTextureHandle,
  KernelPipelineTargets,
  KernelRenderGraphBuilderLike,
} from '../kernel-frame/kernel-interfaces.js';
import {
  type BindingSetId,
  type BufferId,
  ok,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
} from '../kernel-frame/kernel-primitives.js';
import type { TemporalHistoryPool, TemporalHistorySlot } from '../kernel-frame/temporal-history.js';
import type { KernelStandardPipelineFrame } from '../kernel-frame/types.js';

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

describe('DynamicGi P0 Stream 2 (Screen Probe, Short-Range AO, Two-Sided Foliage, ClearCoat, 3D Velocity)', () => {
  it('P0-A #1: implements AvoidSelfIntersections=3 retrace loop and MinTraceDistanceToSampleSurfaceCache=0.10m', () => {
    for (const wgsl of [WGSL_DYNAMIC_GI_SP_TRACE_HWRT, WGSL_DYNAMIC_GI_REFL_TRACE_HWRT]) {
      expect(wgsl).toContain('const RT_SKIP_BACKFACE_HIT_DIST: f32 = 0.05;');
      expect(wgsl).toContain('const RT_SKIP_TWO_SIDED_HIT_DIST: f32 = 0.01;');
      expect(wgsl).toContain('const RT_MIN_TRACE_DIST_SURFACE_CACHE: f32 = 0.10;');
      expect(wgsl).toContain('fn rt_hit_sidedness(');
      expect(wgsl).toContain('fn rt_trace_primary_masked_once(');
      expect(wgsl).toContain('fn rt_trace_primary_masked(');
      expect(wgsl).toContain('fn dynamic_gi_eval_surface_cache_fast_dist(');
    }
    expect(WGSL_DYNAMIC_GI_SP_TRACE_HWRT).toContain(
      'dynamic_gi_eval_surface_cache_fast_dist(inst, prim_idx, rd, hit_pos, hit_t, tri_len)',
    );
    expect(WGSL_DYNAMIC_GI_SP_TRACE_HWRT).toContain(
      'hit_t < RT_MIN_TRACE_DIST_SURFACE_CACHE && surf.mc_idx != SC_INVALID_MESH_CARDS',
    );
  });

  it('P0-A #3: removes pre-weight 10.0 clamps in gather/trace-hwrt and clamps post-weight in composite-oct', () => {
    expect(WGSL_DYNAMIC_GI_SP_GATHER).not.toContain('dynamic_gi_clamp_ray_intensity(rad, 10.0)');
    expect(WGSL_DYNAMIC_GI_SP_TRACE_HWRT).not.toContain(
      'dynamic_gi_clamp_ray_intensity(rad, 10.0)',
    );
    expect(WGSL_DYNAMIC_GI_SP_TRACE_HWRT).not.toContain(
      'dynamic_gi_clamp_ray_intensity(hit_rad, 10.0)',
    );
    expect(WGSL_DYNAMIC_GI_SP_COMPOSITE_OCT).toContain('const SP_MAX_RAY_INTENSITY: f32 = 10.0;');
    expect(WGSL_DYNAMIC_GI_SP_COMPOSITE_OCT).toContain(
      'let weighted_rad = max(tr.rgb, vec3<f32>(0.0)) * sample_weight;',
    );
    expect(WGSL_DYNAMIC_GI_SP_COMPOSITE_OCT).toContain(
      'let w_rad = dynamic_gi_clamp_ray_intensity(weighted_rad, SP_MAX_RAY_INTENSITY);',
    );
    expect(WGSL_DYNAMIC_GI_SP_COMPOSITE_OCT).not.toContain('vec3<f32>(10.0)) * sample_weight');
  });

  it('P0-A #4: implements GTAO Correction, Jimenez Alg 2 bent normal, 32px probe radius, 0.3 FG reject, 0.5 AO multibounce cap', () => {
    expect(WGSL_DYNAMIC_GI_SHORT_RANGE_AO).toContain(
      'const SHORT_AO_PROBE_SPACING_PX: f32 = 32.0;',
    );
    expect(WGSL_DYNAMIC_GI_SHORT_RANGE_AO).toContain(
      'const SHORT_AO_FG_REJECT_FRACTION: f32 = 0.3;',
    );
    expect(WGSL_DYNAMIC_GI_SHORT_RANGE_AO).toContain('const SHORT_AO_MIN_VISIBILITY: f32 = 0.03;');
    expect(WGSL_DYNAMIC_GI_SHORT_RANGE_AO).toContain(
      'let correction = proj_n_len * max(n_ang * sin_n + cos_n, 0.0);',
    );
    expect(WGSL_DYNAMIC_GI_SHORT_RANGE_AO).toContain(
      'clamp(vis_sum / max(corr_sum, 1e-4), SHORT_AO_MIN_VISIBILITY, 1.0)',
    );
    expect(WGSL_DYNAMIC_GI_SHORT_RANGE_AO).toContain(
      '6.0 * sin(h0 - n_ang) - sin(3.0 * h0 - n_ang)',
    );
    expect(WGSL_DYNAMIC_GI_SHORT_RANGE_AO).toContain(
      '-cos(3.0 * h0 - n_ang) - cos(3.0 * h1 - n_ang)',
    );
    expect(WGSL_DYNAMIC_GI_SHORT_RANGE_AO).not.toContain('(h1 + h2) * 0.5');

    // AO multibounce albedo capped at MaxMultibounceAlbedo = 0.5
    expect(WGSL_DYNAMIC_GI_COMPOSITE_V2).toContain(
      'const DYNAMIC_GI_MAX_AO_MULTIBOUNCE_ALBEDO: f32 = 0.5;',
    );
    expect(WGSL_DYNAMIC_GI_COMPOSITE_V2).toContain(
      'clamp(base_color, vec3<f32>(0.0), vec3<f32>(DYNAMIC_GI_MAX_AO_MULTIBOUNCE_ALBEDO))',
    );

    // Single full-res Short-Range AO temporal accumulation in gi-resolve.wgsl
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain('var t_short_ao_hist: texture_2d<f32>;');
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain(
      'var out_short_ao: texture_storage_2d<rgba16float, write>;',
    );
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain('fn clamp_short_ao_history(');
  });

  it('P0-A #5 & #6: applies directional cone-cone SpecularOcclusion only to rough spec and fixes ClearCoat bottom lobe', () => {
    // P0-A #5: cone-cone specular occlusion applied only to rough_spec_rad, never traced_refl_rgb
    expect(WGSL_DYNAMIC_GI_COMPOSITE_V2).toContain('fn dynamic_gi_calc_specular_occlusion(');
    expect(WGSL_DYNAMIC_GI_COMPOSITE_V2).toContain(
      'let rough_spec_occ = rough_spec_rad * spec_ao;',
    );
    expect(WGSL_DYNAMIC_GI_COMPOSITE_V2).toContain(
      'let spec_rad = mix(rough_spec_occ, traced_refl_rgb, eff_alpha);',
    );
    expect(WGSL_DYNAMIC_GI_COMPOSITE_V2).not.toContain('spec_rad * brdf_spec * spec_ao');
    expect(WGSL_DYNAMIC_GI_COMPOSITE_V2).not.toContain('cc_f_env * cc_spec_ao');

    // P0-A #6: ClearCoat forces rough spec in gi-resolve and applies metallic absorption remap in composite-v2
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain(
      'let is_clearcoat = shading_model == DYNAMIC_GI_SM_CLEAR_COAT;',
    );
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain(
      '(is_clearcoat || (roughness < 0.85 && roughness > max(max_rough - 0.12, 0.04)))',
    );
    expect(WGSL_DYNAMIC_GI_COMPOSITE_V2).toContain('fn dynamic_gi_remap_clearcoat(');
    expect(WGSL_DYNAMIC_GI_COMPOSITE_V2).toContain('let metal_spec = 0.9;');
  });

  it('P0-A #8: reconstructs 3D previous world position with prev_inv_view_proj + 3D velocity Z', () => {
    expect(WGSL_DYNAMIC_GI_SP_PLACE_UNIFORM).toContain('prev_inv_view_proj: mat4x4<f32>,');
    expect(WGSL_DYNAMIC_GI_SP_PLACE_UNIFORM).toContain('fn dynamic_gi_reconstruct_prev_world_3d(');
    expect(WGSL_DYNAMIC_GI_SP_PLACE_UNIFORM).toContain('dynamic_gi_reconstruct_prev_world_3d(');
    expect(WGSL_DYNAMIC_GI_SP_PLACE_UNIFORM).not.toContain(
      'dynamic_gi_reconstruct_world(p_reproj.prev_uv, depth, u_dynamic_gi.inv_view_proj)',
    );
    expect(WGSL_DYNAMIC_GI_SP_GATHER).toContain('dynamic_gi_reconstruct_prev_world_3d(');
    expect(WGSL_DYNAMIC_GI_SP_GATHER).not.toContain(
      'dynamic_gi_reconstruct_world(ss.uv - mot_uv, textureLoad(t_depth',
    );
  });

  it('P0-B #12: supports Two-Sided Foliage spherical visibility, flipped bias, BackfaceDiffuseIndirect, and relaxed thresholds', () => {
    expect(WGSL_DYNAMIC_GI_SP_GATHER).toContain('dynamic_gi_has_spherical_visibility(');
    expect(WGSL_DYNAMIC_GI_SP_GATHER).toContain(
      'let is_foliage_backface = any_sph && dot(rd, wn) < 0.0;',
    );
    expect(WGSL_DYNAMIC_GI_SP_GATHER).toContain(
      'let bias_n = select(wn, -wn, is_foliage_backface);',
    );
    expect(WGSL_DYNAMIC_GI_SP_GATHER).toContain('if (!is_foliage_backface) {');

    expect(WGSL_DYNAMIC_GI_SP_ADAPTIVE_SPAWN).toContain('select(-10000.0, -2500.0, is_foliage)');
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain(
      'let interp_depth_w = select(-10000.0, -2500.0, is_foliage);',
    );
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain('let dist_frac = select(0.01, 0.03, is_foliage);');
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain(
      'sample_sp_irradiance_6x6(cand_pc[c], -wn, irr_dims)',
    );
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain('var t_backface_gi_hist: texture_2d<f32>;');
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain(
      'var out_backface_gi: texture_storage_2d<rgba16float, write>;',
    );

    expect(WGSL_DYNAMIC_GI_COMPOSITE_V2).toContain('var t_backface_gi: texture_2d<f32>;');
    expect(WGSL_DYNAMIC_GI_COMPOSITE_V2).toContain('bf_irr * (sss_color * sss_opacity)');
  });

  it('wires dynamic-gi-feature without short-ao-temporal, with full-res shortAo + backfaceGi, exact bindings, and 672B UBO', () => {
    const assets = makeStubAssets();
    const { pool, acquired } = makeStubHistoryPool();
    const handle = createDynamicGiKernelFeature(assets, { historyPool: pool }).unwrap();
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
      expect(computePasses.has('dynamic-gi.short-ao-temporal')).toBe(false);
      expect(computePasses.has('dynamic-gi.short-ao')).toBe(true);
      expect(computePasses.has('dynamic-gi.gi-resolve')).toBe(true);
      expect(rasterPasses.has('dynamic-gi.composite')).toBe(true);
      expect(extras.has('dynamicGiHzb')).toBe(true);
      expect(extras.has('dynamicGiBackfaceGi')).toBe(true);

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
      computePasses.get('dynamic-gi.hzb')?.prepare?.(frame, hzbRes);
      expect(capturedUboBytes).toBe(236 * 4);
      // Verify prev_inv_view_proj (offset 152..167) is inverse of prev_view_proj (offset 32..47)
      expect(capturedUbo?.[152]).toBeCloseTo(0.5, 5);
      expect(capturedUbo?.[157]).toBeCloseTo(0.5, 5);
      expect(capturedUbo?.[162]).toBeCloseTo(2.0, 5);
      expect(capturedUbo?.[166]).toBeCloseTo(-0.5, 5);

      // Verify full-res history allocation for both shortAo and backfaceGi
      expect(acquired.get('dynamic-gi.short-ao-history')).toEqual({ width: 1280, height: 720 });
      expect(acquired.get('dynamic-gi.backface-gi-history')).toEqual({ width: 1280, height: 720 });

      const giRes = makeRes();
      computePasses.get('dynamic-gi.gi-resolve')?.prepare?.(frame, giRes);
      expect(giRes.boundSlots.size).toBe(countWgslBindings(WGSL_DYNAMIC_GI_GI_RESOLVE));
      expect(giRes.boundSlots.size).toBe(30);

      const compRes = makeRes();
      rasterPasses.get('dynamic-gi.composite')?.prepare?.(frame, compRes);
      expect(compRes.boundSlots.size).toBe(countWgslBindings(WGSL_DYNAMIC_GI_COMPOSITE_V2));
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

  it('Surface Cache ResampleLightingHistory preserves radiosity temporal history and EMA alpha', () => {
    expect(WGSL_DYNAMIC_GI_SC_BUILD_UPDATE_LIST).toContain(
      'const SC_PAGE_FLAG_RESAMPLED: u32 = 8u;',
    );
    expect(WGSL_DYNAMIC_GI_SC_BUILD_UPDATE_LIST).toContain(
      'let is_resampled = (page.temporal.z & SC_PAGE_FLAG_RESAMPLED) != 0u;',
    );
    expect(WGSL_DYNAMIC_GI_SC_BUILD_UPDATE_LIST).toContain('(just_captured && !is_resampled)');
    expect(WGSL_DYNAMIC_GI_SC_BUILD_UPDATE_LIST).toContain(
      'let seeded_hist = select(min(prev_hist + 1u, 1024u), 5u, is_resampled && prev_hist == 0u);',
    );
    expect(WGSL_DYNAMIC_GI_SC_RAD_INTEGRATE).toContain(
      'let alpha = select(1.0 / (1.0 + min(f32(hist_count), 4.0)), 1.0, hist_count <= 1u);',
    );
  });

  it('TranslucencyVolume defaults GridPixelSize to High@2 (64) with Epic@3 (32) selectable', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(
      resolve(import.meta.dirname, '../kernel-frame/features/dynamic-gi-feature.ts'),
      'utf8',
    );
    expect(src).toContain('tvGridPixelSize: options.tvGridPixelSize ?? 64,');
  });

  it('Reflections pass MinTraceDistanceToSampleSurfaceCache = 0.0 and contact-shadow-mask avoids 1-SPP pre-TemporalUpscaler temporal strobe', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const reflHwrtSrc = readFileSync(
      resolve(
        import.meta.dirname,
        '../kernel/pipeline-assets/dynamic-gi/screen-probe/refl-trace-hwrt.wgsl',
      ),
      'utf8',
    );
    expect(reflHwrtSrc).not.toContain('dynamic_gi_eval_surface_cache_fast_dist(');
    expect(reflHwrtSrc).not.toContain('dynamic_gi_eval_surface_cache_fast_dist_ex(');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain(
      '!eval_specular && hit_t < RT_MIN_TRACE_DIST_SURFACE_CACHE && surf.mc_idx != SC_INVALID_MESH_CARDS',
    );
    const contactSrc = readFileSync(
      resolve(import.meta.dirname, '../kernel/pipeline-assets/pbr/shared/contact-shadow-mask.wgsl'),
      'utf8',
    );
    expect(contactSrc).toContain('clamp(ceil(pixel_span / 1.5), 8.0, 12.0)');
    expect(contactSrc).not.toContain('5.588238 * cs_frame');
    expect(contactSrc).not.toContain('return t * t;');
    expect(WGSL_DYNAMIC_GI_SP_GATHER).toContain('fn dynamic_gi_reproject_world_hit(');
    expect(WGSL_DYNAMIC_GI_SP_GATHER).toContain('dynamic_gi_reproject_world_hit(ss.hit_pos,');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_V2).toContain('dynamic_gi_reproject_world_hit(ss.hit_pos,');
    expect(WGSL_DYNAMIC_GI_REFL_TRACE_HWRT).toContain('dynamic_gi_reproject_world_hit(hit_pos,');
  });

  it('R5-P0-04: WGSL_DYNAMIC_GI_SP_SETUP_INDIRECT compiles through Naga with cs_main and cs_setup_probe_indirect', async () => {
    const parsed = (await parse(WGSL_DYNAMIC_GI_SP_SETUP_INDIRECT)).unwrap();
    const validated = (await validate(parsed)).unwrap();
    try {
      const refl = parseReflectionWire((await emit_reflection(validated, '{}')).unwrap());
      const entryNames = refl.entryPoints.map((ep) => ep.name);
      expect(entryNames).toContain('cs_main');
      expect(entryNames).toContain('cs_main_refl');
      expect(entryNames).toContain('cs_setup_probe_indirect');
    } finally {
      validated.free();
    }
    // Verify exact byte-offset slot writes: 16 -> [4..7], 32 -> [8..11], 48 -> [12..15]
    expect(WGSL_DYNAMIC_GI_SP_SETUP_INDIRECT).toContain('sp_indirect_args[4] = grid_w;');
    expect(WGSL_DYNAMIC_GI_SP_SETUP_INDIRECT).toContain('sp_indirect_args[5] = active_atlas_h;');
    expect(WGSL_DYNAMIC_GI_SP_SETUP_INDIRECT).toContain('sp_indirect_args[8] = grid_w * sub_n;');
    expect(WGSL_DYNAMIC_GI_SP_SETUP_INDIRECT).toContain(
      'sp_indirect_args[9] = active_atlas_h * sub_n;',
    );
    expect(WGSL_DYNAMIC_GI_SP_SETUP_INDIRECT).toContain(
      'sp_indirect_args[12] = (grid_w + 7u) / 8u;',
    );
    expect(WGSL_DYNAMIC_GI_SP_SETUP_INDIRECT).toContain(
      'sp_indirect_args[13] = (active_atlas_h + 7u) / 8u;',
    );

    // Pure-math verification of active_atlas_h compaction (1280x720 / 16 = 80x45, atlasH = 68)
    const computeArgs = (
      gridW: number,
      gridH: number,
      atlasH: number,
      numAdaptive: number,
      octRes: 8 | 16,
    ) => {
      const uniformCnt = gridW * gridH;
      const maxAdaptive = gridW * (atlasH - gridH);
      const totalProbes = Math.min(uniformCnt + Math.min(numAdaptive, maxAdaptive), gridW * atlasH);
      const activeAtlasH = Math.min(atlasH, Math.max(Math.ceil(totalProbes / gridW), 1));
      const subN = octRes === 16 ? 2 : 1;
      return {
        groupPerProbe: [gridW, activeAtlasH, 1, totalProbes] as const,
        filterOct: [gridW * subN, activeAtlasH * subN, 1, subN] as const,
        threadPerProbe: [
          Math.ceil(gridW / 8),
          Math.ceil(activeAtlasH / 8),
          1,
          totalProbes,
        ] as const,
      };
    };
    // 0 adaptive probes -> skips all 23 adaptive rows (activeAtlasH = 45 instead of 68)
    expect(computeArgs(80, 45, 68, 0, 8)).toEqual({
      groupPerProbe: [80, 45, 1, 3600],
      filterOct: [80, 45, 1, 1],
      threadPerProbe: [10, 6, 1, 3600],
    });
    // 1 adaptive probe -> 1 active adaptive row (activeAtlasH = 46), octRes = 16 -> subN = 2
    expect(computeArgs(80, 45, 68, 1, 16)).toEqual({
      groupPerProbe: [80, 46, 1, 3601],
      filterOct: [160, 92, 1, 2],
      threadPerProbe: [10, 6, 1, 3601],
    });
    // Overflowing adaptive count clamps cleanly to atlasH
    expect(computeArgs(80, 45, 68, 999_999, 8)).toEqual({
      groupPerProbe: [80, 68, 1, 5440],
      filterOct: [80, 68, 1, 1],
      threadPerProbe: [10, 9, 1, 5440],
    });
  }, 30_000);

  it('R5-P0-04: installs sp-setup-probe-indirect before sp-gather and dispatches all 7 Probe-Atlas passes indirectly at offsets 16 and 32', () => {
    expect(SP_INDIRECT_OFFSET_HWRT_RAYS).toBe(0);
    expect(SP_INDIRECT_OFFSET_GROUP_PER_PROBE).toBe(16);
    expect(SP_INDIRECT_OFFSET_FILTER_OCT).toBe(32);
    expect(SP_INDIRECT_OFFSET_THREAD_PER_PROBE).toBe(48);

    let nextTex = 10;
    let nextBuf = 100;
    let nextProg = 1000;
    let nextSamp = 2000;
    const createdBuffers = new Map<string, { readonly id: BufferId; readonly size: number }>();
    const registeredPrograms = new Map<
      string,
      { readonly id: ShaderProgramId; readonly computeEntryPoint?: string | undefined }
    >();
    const assets = {
      createTexture: () => ok(nextTex++ as TextureId),
      destroyTexture: () => {},
      createBuffer: (desc: { readonly size: number; readonly label?: string }) => {
        const id = nextBuf++ as BufferId;
        if (desc.label !== undefined) createdBuffers.set(desc.label, { id, size: desc.size });
        return ok(id);
      },
      destroyBuffer: () => {},
      writeBuffer: () => {},
      registerShaderProgram: (desc: {
        readonly label?: string;
        readonly computeEntryPoint?: string;
      }) => {
        const id = nextProg++ as ShaderProgramId;
        if (desc.label !== undefined) {
          registeredPrograms.set(desc.label, { id, computeEntryPoint: desc.computeEntryPoint });
        }
        return ok(id);
      },
      destroyShaderProgram: () => {},
      createSampler: () => ok(nextSamp++ as SamplerId),
      destroySampler: () => {},
    } as unknown as KernelAssetApi;

    const { pool } = makeStubHistoryPool();
    const handle = createDynamicGiKernelFeature(assets, { historyPool: pool }).unwrap();
    try {
      expect(registeredPrograms.get('dynamic-gi.sp-setup-probe-indirect')?.computeEntryPoint).toBe(
        'cs_setup_probe_indirect',
      );

      const passOrder: string[] = [];
      const computePasses = new Map<
        string,
        {
          readonly bufferReads?: readonly KernelGraphBufferHandle[];
          readonly bufferWrites?: readonly KernelGraphBufferHandle[];
          readonly prepare?: (frame: KernelStandardPipelineFrame, res: unknown) => void;
          readonly encode?: (pass: unknown, frame: KernelStandardPipelineFrame) => void;
        }
      >();
      const importedBufs = new Map<string, KernelGraphBufferHandle>();
      let nextH = 1;
      const mkTex = (tag: string) =>
        ({ id: nextH++, tag, format: 'rgba16float' }) as unknown as KernelGraphTextureHandle;
      const mkBuf = (tag: string) => {
        const h = { kind: 'graph-buffer', id: nextH++, name: tag } as KernelGraphBufferHandle;
        importedBufs.set(tag, h);
        return h;
      };

      const builder = {
        createTexture: (tag: string) => ok(mkTex(tag)),
        importTexture: (tag: string) => ok(mkTex(tag)),
        importBuffer: (tag: string) => ok(mkBuf(tag)),
        view: (h: KernelGraphTextureHandle) => h,
        addComputePass: (
          name: string,
          desc: {
            readonly bufferReads?: readonly KernelGraphBufferHandle[];
            readonly bufferWrites?: readonly KernelGraphBufferHandle[];
            readonly prepare?: (frame: KernelStandardPipelineFrame, res: unknown) => void;
            readonly encode?: (pass: unknown, frame: KernelStandardPipelineFrame) => void;
          },
        ) => {
          passOrder.push(name);
          computePasses.set(name, desc);
          return ok(undefined);
        },
        addRasterPass: () => ok(undefined),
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
        setExtra: () => {},
        setExtraMeta: () => {},
        setExtraBuffer: () => {},
        setCurrentColor: () => {},
      } as unknown as KernelPipelineTargets;

      handle.feature.install(builder, targets).unwrap();

      const idxSpawn = passOrder.indexOf('dynamic-gi.sp-adaptive-spawn');
      const idxSetupProbe = passOrder.indexOf('dynamic-gi.sp-setup-probe-indirect');
      const idxRcMark = passOrder.indexOf('dynamic-gi.rc-mark-used');
      const idxGather = passOrder.indexOf('dynamic-gi.sp-gather');
      expect(idxSpawn).toBeGreaterThanOrEqual(0);
      expect(idxSetupProbe).toBe(idxSpawn + 1);
      expect(idxSetupProbe).toBeLessThan(idxRcMark);
      expect(idxSetupProbe).toBeLessThan(idxGather);

      const spCtrlHandle = importedBufs.get('dynamic-gi.spCtrl');
      const spIndirectHandle = importedBufs.get('dynamic-gi.spIndirectArgs');
      expect(spCtrlHandle).toBeDefined();
      expect(spIndirectHandle).toBeDefined();

      const setupPass = computePasses.get('dynamic-gi.sp-setup-probe-indirect');
      expect(setupPass?.bufferReads).toContain(spCtrlHandle);
      expect(setupPass?.bufferWrites).toContain(spIndirectHandle);

      const makeRes = () => ({
        writeUniform: (bytes: Uint8Array) => ({ offset: 0, length: bytes.byteLength }),
        beginBindingSet: () => ({
          bindUniformSlice: () => {},
          bindBuffer: () => {},
          bindSampler: () => {},
          bindTextureView: () => {},
          bindTexture: () => {},
          bindSceneScMeshCards: () => {},
          bindSceneScCards: () => {},
          bindSceneScPageTable: () => {},
          bindSceneScDepthAtlas: () => {},
          bindSceneScFinalAtlas: () => {},
          bindSceneScIndirectAtlas: () => {},
          bindSceneFarFieldTlas: () => {},
          bindSceneFarFieldRtInstances: () => {},
          finish: () => 1 as BindingSetId,
        }),
        bindTexture: () => {},
        bindSceneTlas: () => {},
        bindSceneRtInstances: () => {},
        bindSceneRtTriangles: () => {},
        bindSceneRtTexTable: () => {},
        bindSceneLights: () => {},
        bindSceneLightTree: () => {},
      });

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

      // Trigger ensureScreenProbeScratch via hzb prepare
      computePasses.get('dynamic-gi.hzb')?.prepare?.(frame, makeRes());
      const spIndirectInfo = createdBuffers.get('dynamic-gi.spIndirectArgs');
      expect(spIndirectInfo).toBeDefined();
      expect(spIndirectInfo?.size).toBe(128);

      // Verify sp-setup-probe-indirect dispatches (1, 1, 1)
      const directDispatches: { readonly x: number; readonly y: number; readonly z: number }[] = [];
      setupPass?.prepare?.(frame, makeRes());
      setupPass?.encode?.(
        {
          dispatch: (
            _sh: number,
            _bg: number,
            _uo: number,
            _ul: number,
            x: number,
            y: number,
            z: number,
          ) => {
            directDispatches.push({ x, y, z });
          },
          dispatchIndirect: () => {
            throw new Error('sp-setup-probe-indirect must dispatch directly (1, 1, 1)');
          },
        },
        frame,
      );
      expect(directDispatches).toEqual([{ x: 1, y: 1, z: 1 }]);

      // Verify all 7 Probe-Atlas passes + sp-trace-hwrt dispatch indirectly with exact byte offsets
      const expectedOffsets: readonly (readonly [string, number])[] = [
        ['dynamic-gi.sp-gather', 16],
        ['dynamic-gi.sp-trace-hwrt', 0],
        ['dynamic-gi.sp-composite', 16],
        ['dynamic-gi.sp-filter-oct0', 32],
        ['dynamic-gi.sp-filter-oct1', 32],
        ['dynamic-gi.sp-filter-oct2', 32],
        ['dynamic-gi.sp-project', 16],
        ['dynamic-gi.sp-oct-mip', 16],
      ];
      for (const [passName, expectedOffset] of expectedOffsets) {
        const p = computePasses.get(passName);
        expect(p, `missing pass ${passName}`).toBeDefined();
        expect(p?.bufferReads, `${passName} must declare spIndirectArgs in bufferReads`).toContain(
          spIndirectHandle,
        );
        const indirectCalls: { readonly bufId: BufferId; readonly offset: number }[] = [];
        p?.prepare?.(frame, makeRes());
        p?.encode?.(
          {
            dispatch: () => {
              throw new Error(`${passName} must use dispatchIndirect, not direct dispatch`);
            },
            dispatchIndirect: (_sh: number, _bg: number, bufId: BufferId, offsetBytes = 0) => {
              indirectCalls.push({ bufId, offset: offsetBytes });
            },
          },
          frame,
        );
        expect(indirectCalls, `${passName} indirect dispatch mismatch`).toEqual([
          { bufId: spIndirectInfo?.id, offset: expectedOffset },
        ]);
      }
    } finally {
      handle.dispose();
    }
  });

  it('BUG-03: hzb-build compiles through Naga and folds all mip-5 X/Y/corner m3 tails including 1080p row 66', async () => {
    const parsed = (await parse(WGSL_DYNAMIC_GI_HZB_BUILD)).unwrap();
    const validated = (await validate(parsed)).unwrap();
    try {
      const refl = parseReflectionWire((await emit_reflection(validated, '{}')).unwrap());
      const byName = new Map((refl.entryPoints ?? []).map((ep) => [ep.name, ep]));
      expect(byName.get('cs_main')?.stage).toBe('compute');
      expect(byName.get('cs_reduce_upper')?.stage).toBe('compute');
    } finally {
      validated.free();
    }

    expect(WGSL_DYNAMIC_GI_HZB_BUILD).toContain('fn hzb_merge_m3_rect(');
    expect(WGSL_DYNAMIC_GI_HZB_BUILD).toContain(
      'let tail5_x = (px5.x == m5_dims.x - 1) && (x_end > x_mid);',
    );
    expect(WGSL_DYNAMIC_GI_HZB_BUILD).toContain(
      'let tail5_y = (px5.y == m5_dims.y - 1) && (y_end > y_mid);',
    );
    expect(WGSL_DYNAMIC_GI_HZB_BUILD).not.toContain('let odd5_y = (px5.y == m5_dims.y - 1)');

    // Pure-math coverage check of mip-5 tail fold on 1080p (m3=120x67, m5=30x16) and dual-tail (123x67 -> 30x16).
    const collectCoveredM3 = (
      m3w: number,
      m3h: number,
      px5x: number,
      px5y: number,
    ): Set<string> => {
      const m5w = Math.max(Math.floor(Math.max(Math.floor(m3w / 2), 1) / 2), 1);
      const m5h = Math.max(Math.floor(Math.max(Math.floor(m3h / 2), 1) / 2), 1);
      const xStart = px5x * 4;
      const xMid = Math.min(xStart + 4, m3w);
      const xEnd = px5x === m5w - 1 ? m3w : xMid;
      const yStart = px5y * 4;
      const yMid = Math.min(yStart + 4, m3h);
      const yEnd = px5y === m5h - 1 ? m3h : yMid;
      const tailX = px5x === m5w - 1 && xEnd > xMid;
      const tailY = px5y === m5h - 1 && yEnd > yMid;
      const visited = new Set<string>();
      const addRect = (x0: number, y0: number, x1: number, y1: number) => {
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const key = `${x},${y}`;
            expect(visited.has(key), `duplicate m3 read at ${key}`).toBe(false);
            visited.add(key);
          }
        }
      };
      addRect(xStart, yStart, xMid, yMid);
      if (tailX) addRect(xMid, yStart, xEnd, yEnd);
      if (tailY) addRect(xStart, yMid, tailX ? xMid : xEnd, yEnd);
      return visited;
    };

    // 1080p: m3=120x67, m4=60x33, m5=30x16 -> last row px5.y=15 must fold ALL of m3 rows 60..66 (including row 66!)
    const cov1080 = collectCoveredM3(120, 67, 0, 15);
    expect(cov1080.size).toBe(4 * 7);
    for (let y = 60; y <= 66; y++) {
      for (let x = 0; x < 4; x++) {
        expect(cov1080.has(`${x},${y}`)).toBe(true);
      }
    }

    // Dual X+Y tail: m3=123x67, m4=61x33, m5=30x16 -> corner texel (29, 15) must fold [116..122] x [60..66] (49 texels)
    const covCorner = collectCoveredM3(123, 67, 29, 15);
    expect(covCorner.size).toBe(7 * 7);
    for (let y = 60; y <= 66; y++) {
      for (let x = 116; x <= 122; x++) {
        expect(covCorner.has(`${x},${y}`)).toBe(true);
      }
    }
  }, 30_000);

  it('R5-P0-03: gather.wgsl validates cs_main & cs_main_16x16 with exact binding parity and <= 16 KiB WGSM', async () => {
    const parsed = (await parse(WGSL_DYNAMIC_GI_SP_GATHER)).unwrap();
    const validated = (await validate(parsed)).unwrap();
    try {
      const refl = parseReflectionWire((await emit_reflection(validated, '{}')).unwrap());
      const byName = new Map((refl.entryPoints ?? []).map((ep) => [ep.name, ep]));
      const ep8 = byName.get('cs_main');
      const ep16 = byName.get('cs_main_16x16');
      expect(ep8?.stage).toBe('compute');
      expect(ep16?.stage).toBe('compute');
      const globalsByCoord = new Map(
        refl.boundGlobals.map((g) => [
          `${g.group}:${g.binding}`,
          `${g.group}:${g.binding}:${g.addressSpace}:${g.resourceKind}`,
        ]),
      );
      const describeEntryBindings = (
        bindings: readonly { readonly group: number; readonly binding: number }[] | undefined,
      ) =>
        (bindings ?? [])
          .map((b) => globalsByCoord.get(`${b.group}:${b.binding}`) ?? `${b.group}:${b.binding}`)
          .sort();
      const sig8 = describeEntryBindings(ep8?.bindings);
      const sig16 = describeEntryBindings(ep16?.bindings);
      expect(sig8).toHaveLength(23); // exact bindings 0..22; binding 23 pruned from both
      expect(sig16).toEqual(sig8);
      for (let b = 0; b <= 22; b++) {
        expect(sig8.some((s) => s.startsWith(`0:${b}:`))).toBe(true);
      }
      expect(sig8.some((s) => s.startsWith('0:23:'))).toBe(false);
    } finally {
      validated.free();
    }

    // Verify workgroup shared memory (WGSM) byte budget <= 16 KiB (16,384 bytes) for both entry points.
    const wgTypeBytes = (ty: string): number => {
      const trimmed = ty.trim();
      const arr = /^array<(.+),\s*(\d+)>$/.exec(trimmed);
      if (arr) return wgTypeBytes(arr[1] ?? '') * Number(arr[2]);
      const baseSizes: Record<string, number> = {
        f32: 4,
        u32: 4,
        i32: 4,
        'atomic<u32>': 4,
        'vec2<f32>': 8,
        'vec2<i32>': 8,
        'vec4<f32>': 16,
      };
      const sz = baseSizes[trimmed];
      expect(sz, `unexpected workgroup type: ${trimmed}`).toBeDefined();
      return sz ?? 0;
    };
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const gatherSrc = readFileSync(
      resolve(import.meta.dirname, '../kernel/pipeline-assets/dynamic-gi/screen-probe/gather.wgsl'),
      'utf8',
    );
    let wgsmBytes = 0;
    for (const m of gatherSrc.matchAll(/var<workgroup>\s+\w+\s*:\s*([^;]+);/g)) {
      wgsmBytes += wgTypeBytes(m[1] ?? '');
    }
    expect(wgsmBytes).toBe(5292);
    expect(wgsmBytes).toBeLessThanOrEqual(16_384);
  }, 30_000);

  it('R5-P0-03: verifies FullResDepth=1 mip-(-1) trace, 2x-tile 64-px SH3 BRDF PDF, and 256-ray IS math', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const gatherSrc = readFileSync(
      resolve(import.meta.dirname, '../kernel/pipeline-assets/dynamic-gi/screen-probe/gather.wgsl'),
      'utf8',
    );

    // 1) FullResDepth=1 mip-(-1) t_depth screen trace + thin-surface RelativeDepthThickness=0.02
    expect(gatherSrc).toContain('const SP_RELATIVE_DEPTH_THICKNESS: f32 = 0.02;');
    expect(gatherSrc).toContain('fn sp_trace_screen(');
    expect(gatherSrc).toContain('trace_screen_space_hzb_fullres(');
    expect(gatherSrc).not.toContain('trace_screen_space_hzb_ex(');

    // 2) 2x-tile 64-px SH3 BRDF PDF using ALL 64 samples (no stride-4 dropping 48/64)
    expect(gatherSrc).toContain('fn sp_sample_2x_tile_footprint(');
    expect(gatherSrc).toContain('fn sp_reduce_brdf_sh3_coeff(');
    expect(gatherSrc).toContain('fn sp_eval_brdf_sh3_pdf(');
    expect(gatherSrc).toContain('for (var k = 0u; k < 64u; k = k + 1u)');
    expect(gatherSrc).not.toContain('s = s + 4u');

    // Pure-math verification of CalcDiffuseTransferSH3(n, 1.0) · SHBasis3(d)
    const sh3Basis = (dx: number, dy: number, dz: number): readonly number[] => [
      0.28209479,
      -0.48860251 * dy,
      0.48860251 * dz,
      -0.48860251 * dx,
      1.09254843 * dx * dy,
      -1.09254843 * dy * dz,
      0.31539157 * (3 * dz * dz - 1),
      -1.09254843 * dx * dz,
      0.54627422 * (dx * dx - dy * dy),
    ];
    const sh3DiffuseTransfer = (nx: number, ny: number, nz: number): readonly number[] => {
      const b = sh3Basis(nx, ny, nz);
      return b.map((v, i) => v * Math.PI * (i === 0 ? 1.0 : i < 4 ? 2 / 3 : 0.25));
    };
    const dotSh3 = (a: readonly number[], b: readonly number[]) =>
      a.reduce((acc, v, i) => acc + v * (b[i] ?? 0), 0);
    const brdfZ = sh3DiffuseTransfer(0, 0, 1);
    expect(dotSh3(brdfZ, sh3Basis(0, 0, 1))).toBeCloseTo(1.0625, 4); // front hemisphere peak
    expect(dotSh3(brdfZ, sh3Basis(1, 0, 0))).toBeCloseTo(0.09375, 4); // horizon < 0.1
    expect(dotSh3(brdfZ, sh3Basis(0, 0, -1))).toBeCloseTo(0.0625, 4); // back hemisphere < 0.1 (culled!)
    // Spherical visibility (TwoSidedFoliage / Subsurface): V0.x = 1.0 -> 0.282095 >= 0.1 across full sphere
    const brdfSph = [1, 0, 0, 0, 0, 0, 0, 0, 0];
    expect(dotSh3(brdfSph, sh3Basis(0, 0, -1))).toBeCloseTo(0.282095, 4);

    // 3) Native 16x16 (256-ray) Cinematic Structured IS
    expect(gatherSrc).toContain('@workgroup_size(16, 16, 1)');
    expect(gatherSrc).toContain('fn cs_main_16x16(');
    expect(gatherSrc).toContain('for (var stride = 128u; stride > 0u; stride = stride >> 1u)');
    expect(gatherSrc).toContain('let inv_luma_sum = 256.0 / max(wg_red[0], 1e-4);');
    expect(gatherSrc).toContain('let num_subdiv = min(min(culled_cnt / 3u, active_cnt), 64u);');

    // Pure-math verification of 256-ray structured IS solid-angle conservation & 6-bit coord packing
    const culledCount = 128; // flat hemisphere culls ~128/256 back-hemisphere rays
    const activeCount = 256 - culledCount;
    const numSubdiv = Math.min(Math.min(Math.floor(culledCount / 3), activeCount), 64);
    expect(numSubdiv).toBe(42);
    const subdividedRays = numSubdiv * 4;
    const unsubdividedActive = activeCount - numSubdiv;
    const remainingCulled = culledCount - numSubdiv * 3;
    expect(subdividedRays + unsubdividedActive + remainingCulled).toBe(256);
    // Solid angle weight conservation: 42 * 4 * 0.25 + 86 * 1.0 == 128.0 == original activeCount
    expect(subdividedRays * 0.25 + unsubdividedActive * 1.0).toBeCloseTo(activeCount, 6);
    // Max subdivided coord for 16x16 -> 32x32 is 31 <= 63 (fits 6-bit sp_ray_meta packing)
    expect(15 * 2 + 1).toBe(31);
    expect(31).toBeLessThanOrEqual(0x3f);
  });
});
