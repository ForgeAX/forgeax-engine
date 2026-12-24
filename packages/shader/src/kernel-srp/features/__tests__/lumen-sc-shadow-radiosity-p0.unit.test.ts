import { describe, expect, it } from 'vitest';
import { parse, validate } from '../../../../../shader-compiler/src/naga/index';
import {
  WGSL_LUMEN_SC_BATCH_DIRECT,
  WGSL_LUMEN_SC_COMBINE,
  WGSL_LUMEN_SC_DIRECT_HWRT,
  WGSL_LUMEN_SC_RAD_FILTER,
  WGSL_LUMEN_SC_RAD_INTEGRATE,
  WGSL_LUMEN_SC_RAD_TO_SH,
  WGSL_LUMEN_SC_RAD_TRACE,
  WGSL_LUMEN_SC_SHADOW_MASK_ATTEN,
} from '../../../kernel/index.js';
import type { KernelAssetApi, KernelBufferDesc } from '../../kernel-interfaces.js';
import { type BufferId, ok, type ShaderProgramId } from '../../kernel-primitives.js';
import type { KernelStandardPipelineFrame } from '../../types.js';
import {
  computeScCardShadowBias,
  computeScDirectBudgets,
  createScDirectResources,
  destroyScDirectResources,
  ensureScDirectBuffers,
  packScDirectUniforms,
  packScRadProbeMeta,
  packScShadowTrace,
  SC_SHADOW_END_BIAS_M,
  SC_SHADOW_RAY_BIAS_M,
  unpackScRadProbeMeta,
  unpackScShadowTrace,
} from '../lumen-surface-cache-passes.js';

function createFakeAssetApi() {
  let nextShader = 1;
  let nextBuf = 100;
  const createdBufs = new Map<number, KernelBufferDesc>();
  const destroyedBufs = new Set<number>();
  const destroyedShaders = new Set<number>();
  const api = {
    registerShaderProgram: () => ok(nextShader++ as ShaderProgramId),
    destroyShaderProgram: (id: ShaderProgramId) => {
      destroyedShaders.add(id as number);
      return ok(undefined);
    },
    createBuffer: (desc: KernelBufferDesc) => {
      const id = nextBuf++;
      createdBufs.set(id, desc);
      return ok(id as BufferId);
    },
    destroyBuffer: (id: BufferId) => {
      destroyedBufs.add(id as number);
      return ok(undefined);
    },
  } as unknown as KernelAssetApi;
  return { api, createdBufs, destroyedBufs, destroyedShaders };
}

function makeFakeFrame(): KernelStandardPipelineFrame {
  return {
    camera: {
      position: [1, 2, 3],
      viewProj: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    },
    lights: [],
    preExposure: 1.0,
  } as unknown as KernelStandardPipelineFrame;
}

describe('P0-5: Surface Cache Direct Shadow 4B Packed Traces, CULL_FRONT_FACING & UE Bias', () => {
  it('packs and unpacks 4-byte ShadowTrace matching UE 5.9.0 bit layout', () => {
    const cases: readonly [number, number, number, number][] = [
      [0, 0, 0, 0],
      [1, 7, 0, 1],
      [65535, 3, 5, 1],
      [0xffffff, 7, 7, 3],
      [123456, 4, 2, 0],
    ];
    for (const [lt, x, y, ds] of cases) {
      const packed = packScShadowTrace(lt, x, y, ds);
      expect(packed).toBe(((lt & 0xffffff) | (x << 24) | (y << 27) | (ds << 30)) >>> 0);
      const unpacked = unpackScShadowTrace(packed);
      expect(unpacked).toEqual({
        lightTileIndex: lt,
        coordX: x,
        coordY: y,
        downsampleLevel: ds,
      });
    }
  });

  it('lifts maxShadowTraces to uncapped 64 * maxLightTiles at 4B/trace (<= 16 MiB at 4096)', () => {
    for (const atlasSize of [128, 1024, 2048, 3584, 4096]) {
      const b = computeScDirectBudgets(atlasSize, 8);
      expect(b.maxShadowTraces).toBe(Math.max(b.maxLightTiles * 64, 1024));
      expect(b.maxShadowTraces * 4).toBeLessThanOrEqual(16 * 1024 * 1024);
    }
    const b4096 = computeScDirectBudgets(4096, 8);
    expect(b4096.maxLightTiles).toBe(65536);
    expect(b4096.maxShadowTraces).toBe(4_194_304);
    expect(b4096.maxShadowTraces * 4).toBe(16 * 1024 * 1024);
  });

  it('uses UE 5.9.0 light-direction shadow bias (1cm base + 2x slope) and CULL_FRONT_FACING (0x20u)', () => {
    expect(SC_SHADOW_RAY_BIAS_M).toBe(0.01);
    expect(SC_SHADOW_END_BIAS_M).toBe(0.01);
    expect(computeScCardShadowBias(1.0)).toBeCloseTo(0.01, 6);
    expect(computeScCardShadowBias(0.5)).toBeCloseTo(0.02, 6);
    expect(computeScCardShadowBias(0.0)).toBeCloseTo(0.03, 6);

    expect(WGSL_LUMEN_SC_SHADOW_MASK_ATTEN).toContain('s_shadow_traces: array<u32>;');
    expect(WGSL_LUMEN_SC_SHADOW_MASK_ATTEN).toContain(
      'sc_pack_shadow_trace(lt_idx, trace_lx, trace_ly, ds_level)',
    );
    expect(WGSL_LUMEN_SC_DIRECT_HWRT).toContain('s_shadow_traces: array<u32>;');
    expect(WGSL_LUMEN_SC_DIRECT_HWRT).toContain(
      '@group(0) @binding(17) var<storage, read> s_light_tiles: array<ScLightTile>;',
    );
    expect(WGSL_LUMEN_SC_DIRECT_HWRT).toContain(
      'const SC_RAY_FLAG_TERMINATE_ON_FIRST_HIT: u32 = 0x04u;',
    );
    expect(WGSL_LUMEN_SC_DIRECT_HWRT).toContain(
      'const SC_RAY_FLAG_CULL_FRONT_FACING: u32 = 0x20u;',
    );
    expect(WGSL_LUMEN_SC_DIRECT_HWRT).toContain(
      'SC_RAY_FLAG_TERMINATE_ON_FIRST_HIT | SC_RAY_FLAG_CULL_FRONT_FACING',
    );
    expect(WGSL_LUMEN_SC_DIRECT_HWRT).toContain(
      'sc_card_world_pos_for_shadowing(wp, ev.ray_dir, wn, shadow_ray_bias)',
    );
    expect(WGSL_LUMEN_SC_DIRECT_HWRT).not.toContain('texel_m * 0.35');
  });
});

describe('P0-7: Persistent Full-Atlas Radiosity Buffers & Cross-Page Probe Resolution', () => {
  it('allocates persistent physical-atlas Radiosity buffers <= 64 MiB and recreates/disposes cleanly', () => {
    const { api, createdBufs, destroyedBufs } = createFakeAssetApi();
    const res = createScDirectResources(api, 'lumen', 4096, 8);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const sc = res.value;
    expect(sc.budgets.probeAtlasSize).toBe(1024);
    expect(sc.budgets.directUpdateFactor).toBe(32);
    expect(sc.budgets.radiosityUpdateFactor).toBe(64);

    const byLabel = new Map<string, number>();
    for (const [, desc] of createdBufs) {
      byLabel.set(desc.label ?? '', desc.size);
      expect(desc.size).toBeLessThanOrEqual(64 * 1024 * 1024);
    }
    expect(byLabel.get('lumen.sc.shadowTraces')).toBe(16 * 1024 * 1024);
    expect(byLabel.get('lumen.sc.radProbeMeta')).toBe(4 * 1024 * 1024);
    expect(byLabel.get('lumen.sc.radTraceRad')).toBe(64 * 1024 * 1024);
    expect(byLabel.get('lumen.sc.radProbeSh')).toBe(24 * 1024 * 1024);
    expect(byLabel.get('lumen.sc.radTraceFilt')).toBe(1 * 1024 * 1024);

    const oldMetaId = sc.bufs.radProbeMeta as number;
    const oldTraceId = sc.bufs.radTraceRad as number;
    const oldShId = sc.bufs.radProbeSh as number;

    // Resize to 2048 with custom scalability update factors: old persistent buffers destroyed, new sized cleanly.
    ensureScDirectBuffers(api, 'lumen', sc, 2048, 8, {
      directUpdateFactor: 16,
      radiosityUpdateFactor: 32,
    });
    expect(destroyedBufs.has(oldMetaId)).toBe(true);
    expect(destroyedBufs.has(oldTraceId)).toBe(true);
    expect(destroyedBufs.has(oldShId)).toBe(true);
    expect(sc.budgets.probeAtlasSize).toBe(512);
    expect(sc.budgets.directUpdateFactor).toBe(16);
    expect(sc.budgets.radiosityUpdateFactor).toBe(32);
    expect(createdBufs.get(sc.bufs.radTraceRad as number)?.size).toBe(16 * 1024 * 1024);
    expect(createdBufs.get(sc.bufs.radProbeSh as number)?.size).toBe(6 * 1024 * 1024);

    // Pack UBOs and verify UE defaults & custom update factors + 1cm shadow bias.
    packScDirectUniforms(
      makeFakeFrame(),
      sc,
      12,
      [1, 1, 1],
      -1,
      0,
      0,
      0,
      [0, 0, 0, 0],
      1.0,
      [0, 10000, 5, 200],
      32,
      16,
    );
    expect(sc.uboU32[7]).toBe(16);
    expect(sc.radUboU32[7]).toBe(32);
    expect(sc.uboF32[13]).toBeCloseTo(0.01, 6);

    const finalShId = sc.bufs.radProbeSh as number;
    destroyScDirectResources(api, sc);
    expect(destroyedBufs.has(finalShId)).toBe(true);
    expect(sc.bufs.radProbeSh).toBe(0);
    expect(sc.bufs.radTraceRad).toBe(0);
    expect(sc.bufs.radProbeMeta).toBe(0);
  });

  it('packs probe metadata and resolves cross-page probe coordinates across 128x128 boundaries', () => {
    expect(packScRadProbeMeta(false, 2, 3, 42)).toBe(0);
    const meta = packScRadProbeMeta(true, 3, 2, 12345);
    expect(unpackScRadProbeMeta(meta)).toEqual({
      valid: true,
      chosenDx: 3,
      chosenDy: 2,
      frameTag: 12345,
    });

    // Simulate a 2x2 multi-page card with UE 0.5-texel border expansion (128x128 = 32x32 probes/page).
    const pagesX = 2;
    const borderU = (0.5 * 1.0) / (128 * pagesX);
    const page0Uv = [0, 0.5 + borderU] as const;
    const page1Uv = [0.5 - borderU, 1.0] as const;
    const centerPage0 = Math.floor((page0Uv[0] + page0Uv[1]) * 0.5 * pagesX);
    const centerPage1 = Math.floor((page1Uv[0] + page1Uv[1]) * 0.5 * pagesX);
    expect(centerPage0).toBe(0);
    expect(centerPage1).toBe(1);

    // Probe 31 on page 0 + offset (+1, 0) crosses cleanly to probe 0 on page 1!
    const nbProbeInCardX = centerPage0 * 32 + 31 + 1;
    const nbPageX = Math.floor(nbProbeInCardX / 32);
    const nbProbeInPageX = nbProbeInCardX - nbPageX * 32;
    expect(nbPageX).toBe(1);
    expect(nbProbeInPageX).toBe(0);

    // Confirm shaders use s_page_table + s_page_state + persistent s_rad_probe_meta/sh/trace_rad.
    expect(WGSL_LUMEN_SC_RAD_TRACE).toContain('s_rad_probe_meta: array<u32>;');
    expect(WGSL_LUMEN_SC_RAD_TRACE).toContain('s_rad_trace_rad: array<u32>;');
    expect(WGSL_LUMEN_SC_RAD_FILTER).toContain('s_page_table: array<vec2<u32>>;');
    expect(WGSL_LUMEN_SC_RAD_FILTER).toContain(
      'sc_rad_probe_meta_valid(nb_meta, nb_last_rad_frame)',
    );
    expect(WGSL_LUMEN_SC_RAD_TO_SH).toContain('s_rad_probe_sh: array<u32>;');
    expect(WGSL_LUMEN_SC_RAD_INTEGRATE).toContain('s_page_table: array<vec2<u32>>;');
    expect(WGSL_LUMEN_SC_RAD_INTEGRATE).toContain('sc_rad_page_coord_in_card(page, res_pages)');
    expect(WGSL_LUMEN_SC_RAD_INTEGRATE).toContain('coord_in_card = cur_page_coord * page_size_tex');
  });

  it('validates all modified Surface Cache Direct & Radiosity WGSL shaders through Naga', async () => {
    const allShaders: readonly (readonly [string, string])[] = [
      ['shadow-mask-atten', WGSL_LUMEN_SC_SHADOW_MASK_ATTEN],
      ['direct-hwrt', WGSL_LUMEN_SC_DIRECT_HWRT],
      ['batch-direct', WGSL_LUMEN_SC_BATCH_DIRECT],
      ['combine', WGSL_LUMEN_SC_COMBINE],
      ['radiosity-trace', WGSL_LUMEN_SC_RAD_TRACE],
      ['radiosity-filter', WGSL_LUMEN_SC_RAD_FILTER],
      ['radiosity-to-sh', WGSL_LUMEN_SC_RAD_TO_SH],
      ['radiosity-integrate', WGSL_LUMEN_SC_RAD_INTEGRATE],
    ];
    for (const [label, src] of allShaders) {
      expect(src, `${label} unresolved template`).not.toContain('__FX_TPL_');
      const parsed = await parse(src);
      expect(parsed.ok, `${label} parse failed: ${parsed.ok ? '' : parsed.error.message}`).toBe(
        true,
      );
      const mod = parsed.unwrap();
      const validated = await validate(mod);
      expect(
        validated.ok,
        `${label} validate failed: ${validated.ok ? '' : validated.error.message}`,
      ).toBe(true);
      if (validated.ok) validated.unwrap().free();
    }
  });
});
