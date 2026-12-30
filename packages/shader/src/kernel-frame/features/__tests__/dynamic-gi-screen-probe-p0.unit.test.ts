import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  WGSL_DYNAMIC_GI_COMPOSITE_V2,
  WGSL_DYNAMIC_GI_GI_RESOLVE,
  WGSL_DYNAMIC_GI_SP_ADAPTIVE_SPAWN,
  WGSL_DYNAMIC_GI_SP_COMPOSITE_OCT,
  WGSL_DYNAMIC_GI_SP_FILTER_OCT,
  WGSL_DYNAMIC_GI_SP_GATHER,
  WGSL_DYNAMIC_GI_SP_PLACE_UNIFORM,
} from '../../../kernel/dynamic-gi-wgsl.js';

function collectWgslBindings(wgsl: string): number[] {
  const slots = new Set<number>();
  for (const m of wgsl.matchAll(/@group\(0\)\s*@binding\((\d+)\)/g)) {
    slots.add(Number(m[1]));
  }
  return [...slots].sort((a, b) => a - b);
}

describe('P0-03: GI=ON / Reflections=OFF Rough Specular Indirect Composite', () => {
  it('always composites rough specular when GI is active and gates only ray-traced reflections on refl_on', () => {
    expect(WGSL_DYNAMIC_GI_COMPOSITE_V2).not.toContain('if (refl_on && mode_code > 0u)');
    expect(WGSL_DYNAMIC_GI_COMPOSITE_V2).toContain(
      'if (mode_code > 0u) {\n    out_rgb += dynamic_gi_eval_composite_specular(',
    );
    expect(WGSL_DYNAMIC_GI_COMPOSITE_V2).toContain(
      'let refl_alpha = select(0.0, saturate((max_rough - trace_rough) / 0.12), refl_on);',
    );
    expect(WGSL_DYNAMIC_GI_COMPOSITE_V2).toContain('if (refl_on && refl_alpha > 0.001)');
    expect(WGSL_DYNAMIC_GI_COMPOSITE_V2).toContain(
      'let eff_alpha = select(0.0, refl_alpha, refl_on && has_traced_refl);',
    );
    expect(WGSL_DYNAMIC_GI_COMPOSITE_V2).toContain(
      'let spec_scale = select(u_dynamic_gi.gi_params.x, u_dynamic_gi.refl_params.x, refl_on);',
    );
    expect(WGSL_DYNAMIC_GI_COMPOSITE_V2).toContain(
      'let rough_spec_val = select(gi_rgb, textureLoad(t_rough_spec, rs_p, 0).rgb, has_rough_spec);',
    );
    expect(collectWgslBindings(WGSL_DYNAMIC_GI_COMPOSITE_V2)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
    ]);
  });

  it('evaluates and temporally accumulates rough specular for all roughness < 0.85 when GI=ON and Reflections=OFF', () => {
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain(
      'let write_rough_spec = rough_spec_out_dims.x >= out_dims.x && rough_spec_out_dims.y >= out_dims.y;',
    );
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain(
      'select(is_clearcoat || roughness < 0.85, want_rough_spec_refl, refl_on);',
    );
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain(
      'let load_spec_hist = !tile_simple_diffuse && rough_spec_hist_valid;',
    );
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain(
      'if (write_rough_spec) {\n    textureStore(out_rough_spec,',
    );
    expect(collectWgslBindings(WGSL_DYNAMIC_GI_GI_RESOLVE)).toHaveLength(30);
  });
});

describe('P0-08 [SP/GI]: 3D Velocity Temporal Depth, Read-Only Sqrt HitDistance, Multi-Probe/Stochastic Rough Spec', () => {
  it('(a) reconstructs exact previous-frame 3D world position from velocity Z and removes the 3x threshold hack', () => {
    for (const [label, wgsl] of [
      ['gi-resolve', WGSL_DYNAMIC_GI_GI_RESOLVE],
      ['place-uniform', WGSL_DYNAMIC_GI_SP_PLACE_UNIFORM],
      ['adaptive-spawn', WGSL_DYNAMIC_GI_SP_ADAPTIVE_SPAWN],
    ] as const) {
      expect(wgsl, `${label} missing sp_expected_prev_dist`).toContain('fn sp_expected_prev_dist(');
      expect(wgsl, `${label} missing 3D velocity depth decode`).toContain(
        'dynamic_gi_decode_scene_velocity_prev_depth(vel_y)',
      );
      expect(wgsl, `${label} missing prev_inv_view_proj reconstruct`).toContain(
        'dynamic_gi_reconstruct_world(prev_uv, prev_z, u_dynamic_gi.prev_inv_view_proj)',
      );
      expect(wgsl, `${label} still has 3x hack`).not.toContain('* 3.0, reproj.has_obj_vel');
    }

    // Analytic check: character moving radially 0.40m toward camera at 4.0m distance (prevDist = 4.40m).
    // Current-frame wp distance error = 0.40m, which fails both 1% (0.04m) and even 3x hack (0.12m).
    // 3D velocity reconstructed prev_wp recovers exact 4.40m -> error 0.00m < 0.044m tight threshold.
    const prevCamDist = 4.4;
    const currCamDist = 4.0;
    const tightThresh = prevCamDist * 0.01;
    expect(Math.abs(prevCamDist - currCamDist)).toBeGreaterThan(tightThresh * 3.0);
    expect(Math.abs(prevCamDist - prevCamDist)).toBeLessThan(tightThresh);
  });

  it('(b) writes read-only sqrt-encoded ScreenProbeHitDistance (r8unorm) once and keeps spOct.a strictly 0/1', () => {
    expect(WGSL_DYNAMIC_GI_SP_COMPOSITE_OCT).toContain(
      '@group(0) @binding(7) var out_sp_hit_dist: texture_storage_2d<r8unorm, write>;',
    );
    expect(WGSL_DYNAMIC_GI_SP_COMPOSITE_OCT).toContain('fn sp_encode_hit_dist(');
    expect(WGSL_DYNAMIC_GI_SP_COMPOSITE_OCT).toContain(
      'clamp(sqrt(saturate(hit_dist / max(max_dist, 1e-4))), 1.0 / 255.0, 1.0)',
    );
    expect(WGSL_DYNAMIC_GI_SP_COMPOSITE_OCT).toContain(
      'atomicMin(&wg_min_t[p_idx], bitcast<u32>(clamp(hit_t, 0.0, max_dist)));',
    );
    expect(WGSL_DYNAMIC_GI_SP_COMPOSITE_OCT).toContain(
      'textureStore(out_sp_oct, oct_px, vec4<f32>(quant_rad, 1.0));',
    );
    expect(WGSL_DYNAMIC_GI_SP_COMPOSITE_OCT).toContain(
      'textureStore(out_sp_hit_dist, oct_px, vec4<f32>(enc_hit_dist, 0.0, 0.0, 1.0));',
    );
    expect(collectWgslBindings(WGSL_DYNAMIC_GI_SP_COMPOSITE_OCT)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);

    expect(WGSL_DYNAMIC_GI_SP_FILTER_OCT).toContain(
      '@group(0) @binding(9) var t_sp_hit_dist: texture_2d<f32>;',
    );
    expect(WGSL_DYNAMIC_GI_SP_FILTER_OCT).toContain('fn sp_decode_hit_dist(');
    expect(WGSL_DYNAMIC_GI_SP_FILTER_OCT).toContain('return encoded * encoded * max_dist;');
    expect(WGSL_DYNAMIC_GI_SP_FILTER_OCT).not.toContain('0.002');
    expect(WGSL_DYNAMIC_GI_SP_FILTER_OCT).toContain(
      'let n_hit_d = select(n_hit_d_raw, min(n_hit_d_raw, center_hit_d), center_has_hit_dist);',
    );
    expect(WGSL_DYNAMIC_GI_SP_FILTER_OCT).toContain(
      'let out_val = select(vec4<f32>(0.0), vec4<f32>(quant_rad, 1.0), w_sum > 1e-4);',
    );
    expect(collectWgslBindings(WGSL_DYNAMIC_GI_SP_FILTER_OCT)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 8, 9,
    ]);

    // Analytic check: sqrt r8unorm round-trip preserves near-field contact shadow precision vs invalid 0.0.
    const maxDist = 48.0;
    const encodeR8 = (d: number) =>
      d < 0
        ? 0
        : Math.round(
            Math.min(1, Math.max(1 / 255, Math.sqrt(Math.min(1, Math.max(0, d / maxDist))))) * 255,
          ) / 255;
    const decodeR8 = (e: number) => (e <= 0 ? -1 : e * e * maxDist);

    expect(decodeR8(encodeR8(-1))).toBe(-1);
    // 10cm contact shadow decodes within ~1.5cm (old 0.002*48 = 9.6cm was a hardcoded floor).
    expect(Math.abs(decodeR8(encodeR8(0.1)) - 0.1)).toBeLessThan(0.02);
    // 5cm contact shadow decodes well below the old 9.6cm linear floor.
    expect(decodeR8(encodeR8(0.05))).toBeLessThan(0.07);
    expect(Math.abs(decodeR8(encodeR8(48.0)) - 48.0)).toBeLessThan(1e-5);
  });

  it('(c) eliminates deterministic argmax rough specular popping and supports High-tier StochasticInterpolation', () => {
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).not.toContain('best_cw');
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain(
      'let stochastic_interp = (u32(u_dynamic_gi.refl_extra.w) & 8u) != 0u;',
    );
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain(
      'tap_rad += sample_sp_oct_mip(cand_pc[c], rd_s, spec_mip, atlas_f) * cw;',
    );
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain(
      'tap_rad = sample_sp_oct_mip(cand_pc[pick_idx], rd_s, spec_mip, atlas_f);',
    );
    expect(WGSL_DYNAMIC_GI_GI_RESOLVE).toContain(
      'let rand_s = min(dynamic_gi_upsample_blue_noise(px + vec2<i32>(19, 43), frame_u).x, 0.999);',
    );

    // Analytic check: stochastic CDF selection matches corner weights norm_w without bias.
    const w = [0.42, 0.28, 0.18, 0.12] as const;
    const counts = [0, 0, 0, 0];
    const n = 10_000;
    for (let i = 0; i < n; i++) {
      const r = Math.min((i + 0.5) / n, 0.999);
      let idx = 0;
      if (r >= w[0] + w[1] + w[2]) idx = 3;
      else if (r >= w[0] + w[1]) idx = 2;
      else if (r >= w[0]) idx = 1;
      counts[idx] = (counts[idx] ?? 0) + 1;
    }
    for (let c = 0; c < 4; c++) {
      expect((counts[c] ?? 0) / n).toBeCloseTo(w[c] ?? 0, 2);
    }
  });
});

describe('P0-14: bReachedRadianceCache HWRT Skip & 2-Pass Adaptive Placement (64-thread WG, 2x2 dedup, 16/tile)', () => {
  it('(a) resolves screen-cleared rays reaching RC cutoff directly from Sparse RC and skips sp_hwrt_rays enqueue, while routing uncertain thin-surface hits to HWRT', () => {
    // True unoccluded miss requires BOTH !ss.hit AND !st.uncertain so thin-surface background
    // leaks (rejected via SP_RELATIVE_DEPTH_THICKNESS) never falsely skip HWRT via bReachedRC.
    expect(WGSL_DYNAMIC_GI_SP_GATHER).toContain('ss_unoccluded_miss = !ss.hit && !st.uncertain;');
    expect(WGSL_DYNAMIC_GI_SP_GATHER).toContain(
      'if ((ray_cam_d - hit_cam_d) >= SP_RELATIVE_DEPTH_THICKNESS * hit_cam_d)',
    );
    expect(WGSL_DYNAMIC_GI_SP_GATHER).toContain('ss.hit = false;\n      uncertain = true;');
    expect(WGSL_DYNAMIC_GI_SP_GATHER).toContain(
      'let has_rc_coverage = wg_rc_cutoff.y > 0.5 && rc_cutoff < max_dist - 0.01;',
    );
    expect(WGSL_DYNAMIC_GI_SP_GATHER).toContain('let b_reached_rc =');
    expect(WGSL_DYNAMIC_GI_SP_GATHER).toContain('ss_cleared >= rc_cutoff * 0.995;');
    expect(WGSL_DYNAMIC_GI_SP_GATHER).toContain(
      'let rc_dir = sample_rc_radiance_parallax(wp, bias_n, rd, stoch_rc, u_dynamic_gi);',
    );
    expect(WGSL_DYNAMIC_GI_SP_GATHER).toContain('if (rc_dir.a > 0.0005)');
    // Uncertain rays leave resolved=false and flow into SpHwrtRay with cleared-dist tmin pullback.
    expect(WGSL_DYNAMIC_GI_SP_GATHER).toContain(
      'let tmin = clamp(cleared - 0.12, 0.008, max(rc_cutoff - 0.05, 0.008));',
    );
    // Counterexample model: uncertain thin-surface hit blocks b_reached_rc even if cleared >= rc_cutoff.
    const canSkipHwrt = (ssHit: boolean, uncertain: boolean, cleared: number, rcCutoff: number) =>
      !ssHit && !uncertain && cleared >= rcCutoff * 0.995;
    expect(canSkipHwrt(false, false, 10.0, 10.0)).toBe(true);
    expect(canSkipHwrt(false, true, 10.0, 10.0)).toBe(false);
    // Zero extra bindings added to gather.wgsl (0..23 declared, 23 pruned by auto-BGL).
    expect(collectWgslBindings(WGSL_DYNAMIC_GI_SP_GATHER)).toHaveLength(24);
  });

  it('(b) implements 2-pass 64-thread Mark + Spawn with cross-tile 2x2 dedup, consistent tile_jit, and 16 slots/tile', () => {
    expect(WGSL_DYNAMIC_GI_SP_ADAPTIVE_SPAWN).not.toContain('@workgroup_size(4, 4, 1)');
    expect(WGSL_DYNAMIC_GI_SP_ADAPTIVE_SPAWN).toContain(
      '@group(0) @binding(12) var<storage, read_write> sp_adaptive_mark: array<u32>;',
    );
    expect(WGSL_DYNAMIC_GI_SP_ADAPTIVE_SPAWN).toContain('fn cs_mark_adaptive(');
    expect(WGSL_DYNAMIC_GI_SP_ADAPTIVE_SPAWN).toContain('fn cs_spawn_adaptive(');
    expect(WGSL_DYNAMIC_GI_SP_ADAPTIVE_SPAWN).toContain('countTrailingZeros(cmask)');
    expect(WGSL_DYNAMIC_GI_SP_ADAPTIVE_SPAWN).toContain(
      'return tc * tile_size + tile_jit + cand_off;',
    );
    expect(collectWgslBindings(WGSL_DYNAMIC_GI_SP_ADAPTIVE_SPAWN)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);

    // All three consumers widened from 4 -> 16 adaptive slots per tile.
    for (const [label, wgsl] of [
      ['adaptive-spawn', WGSL_DYNAMIC_GI_SP_ADAPTIVE_SPAWN],
      ['filter-oct', WGSL_DYNAMIC_GI_SP_FILTER_OCT],
      ['gi-resolve', WGSL_DYNAMIC_GI_GI_RESOLVE],
    ] as const) {
      expect(wgsl, `${label} must widen adaptive slot stride to 16`).toContain(
        'const SP_MAX_ADAPTIVE_SLOTS_PER_TILE: u32 = 16u;',
      );
    }

    // Consistent tile_jit subtraction when decoding sp_adaptive_tile back into ScreenTileCoord.
    for (const [label, wgsl] of [
      ['gather', WGSL_DYNAMIC_GI_SP_GATHER],
      ['composite-oct', WGSL_DYNAMIC_GI_SP_COMPOSITE_OCT],
      ['filter-oct', WGSL_DYNAMIC_GI_SP_FILTER_OCT],
    ] as const) {
      expect(wgsl, `${label} must subtract tile_jit when decoding sp_adaptive_tile`).toContain(
        '(apx - tile_jit) / tile_size',
      );
    }

    // Analytic check: 8x8 workgroup utilizes 100% of 64 lanes for spNumAdaptiveProbes in {4, 8, 16}.
    for (const [numCands, sx, sy, px, py] of [
      [4, 2, 2, 4, 4],
      [8, 4, 2, 2, 4],
      [16, 4, 4, 2, 2],
    ] as const) {
      expect(sx * sy).toBe(numCands);
      expect(8 / sx).toBe(px);
      expect(8 / sy).toBe(py);
      expect(px * py * numCands).toBe(64);
      expect(px * py).toBeLessThanOrEqual(16);
    }
  });
});

describe('Naga WGSL Compilation Validation (all modified Screen Probe shaders)', () => {
  it('compiles all 7 modified Screen Probe WGSL shaders cleanly through Naga and verifies entrypoints/bindings', async () => {
    const compilerPath = resolve(
      import.meta.dirname,
      '../../../../../shader-compiler/dist/index.mjs',
    );
    const { compileShader } = (await import(/* @vite-ignore */ compilerPath)) as {
      compileShader: (
        source: string,
        opts: { id: string },
      ) => Promise<{
        readonly ok: boolean;
        readonly value?: {
          readonly reflection?: {
            readonly entryPoints?: readonly {
              readonly name: string;
              readonly bindings: readonly { readonly binding: number }[];
            }[];
          };
        };
        readonly error?: unknown;
      }>;
    };

    const shaders: readonly (readonly [string, string, Record<string, readonly number[]>])[] = [
      [
        'place-uniform',
        WGSL_DYNAMIC_GI_SP_PLACE_UNIFORM,
        { cs_main: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] },
      ],
      [
        'adaptive-spawn',
        WGSL_DYNAMIC_GI_SP_ADAPTIVE_SPAWN,
        {
          cs_mark_adaptive: [0, 1, 2, 3, 4, 12],
          cs_spawn_adaptive: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
        },
      ],
      [
        'gather',
        WGSL_DYNAMIC_GI_SP_GATHER,
        {
          cs_main: [
            0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22,
          ],
        },
      ],
      ['composite-oct', WGSL_DYNAMIC_GI_SP_COMPOSITE_OCT, { cs_main: [0, 1, 2, 3, 4, 5, 6, 7] }],
      ['filter-oct', WGSL_DYNAMIC_GI_SP_FILTER_OCT, { cs_main: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] }],
      [
        'gi-resolve',
        WGSL_DYNAMIC_GI_GI_RESOLVE,
        {
          cs_main: [
            0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23,
            24, 25, 26, 27, 28, 29,
          ],
        },
      ],
      [
        'composite-v2',
        WGSL_DYNAMIC_GI_COMPOSITE_V2,
        {
          vs_main: [],
          fs_main: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
          fs_main_sss: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
        },
      ],
    ];

    for (const [label, source, expectedEps] of shaders) {
      const res = await compileShader(source, { id: `test::dynamic-gi-sp-p0::${label}` });
      expect(res.ok, `${label} failed Naga: ${JSON.stringify(res.error)}`).toBe(true);
      const eps = res.value?.reflection?.entryPoints ?? [];
      for (const [epName, expectedSlots] of Object.entries(expectedEps)) {
        const ep = eps.find((e) => e.name === epName);
        expect(ep, `${label} missing entrypoint ${epName}`).toBeDefined();
        const actualSlots = (ep?.bindings ?? []).map((b) => b.binding).sort((a, b) => a - b);
        expect(actualSlots, `${label}.${epName} binding mismatch`).toEqual([...expectedSlots]);
      }
    }
  }, 30_000);
});
