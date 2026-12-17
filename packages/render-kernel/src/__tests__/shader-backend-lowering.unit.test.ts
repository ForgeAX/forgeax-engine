// Offline multi-backend (Vulkan SPIR-V 1.4, Metal MSL 2.4, DirectX HLSL SM 6.5) Naga WGSL check.
// Runs in ~1s on CPU-only Ubuntu CI when `FORGEAX_SHADER_BACKEND_CHECK_BIN` points to the built
// `forgeax-shader-backend-check` binary (or fails explicitly when `FORGEAX_REQUIRE_SHADER_BACKEND_CHECK=1`).

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  ATMOSPHERE_BACKGROUND_MSAA_WGSL,
  ATMOSPHERE_BACKGROUND_WGSL,
  ATMOSPHERE_COMPOSE_MSAA_WGSL,
  ATMOSPHERE_COMPOSE_WGSL,
  ATMOSPHERE_CUBEMAP_WGSL,
  ATMOSPHERE_LUTS_COMPUTE_WGSL,
  ATMOSPHERE_LUTS_FRAGMENT_WGSL,
  AUTO_EXPOSURE_FRAGMENT_WGSL,
  AUTO_EXPOSURE_METER_WGSL,
  SCENE_VELOCITY_INSTANCED_WGSL,
  SCENE_VELOCITY_MASKED_WGSL,
  SCENE_VELOCITY_SKINNED_UNIFORM_WGSL,
  SCENE_VELOCITY_SKINNED_WGSL,
  SCENE_VELOCITY_WRITER_WGSL,
  STANDARD_OUTPUT_V2_WGSL,
  TSR_ANALYZE_WGSL,
  TSR_DILATE_VELOCITY_WGSL,
  TSR_RECONSTRUCT_WGSL,
  TSR_REJECT_WGSL,
  TSR_RESOLVE_WGSL,
  TSR_SPATIAL_WGSL,
} from '@forgeax/engine-shader';
import { describe, expect, it } from 'vitest';
import {
  WGSL_LUMEN_RC_ALLOC_HIST,
  WGSL_LUMEN_RC_CLEAR,
  WGSL_LUMEN_RC_ENQUEUE_TRACES,
  WGSL_LUMEN_RC_FILTER,
  WGSL_LUMEN_RC_FINALIZE,
  WGSL_LUMEN_RC_MARK_USED,
  WGSL_LUMEN_RC_PROBE_OFFSET,
  WGSL_LUMEN_RC_SELECT_BUCKET,
  WGSL_LUMEN_RC_SETUP_INDIRECT,
  WGSL_LUMEN_RC_TRACE,
  WGSL_LUMEN_RC_UPDATE_USED,
} from '../pipeline/features/lumen-radiance-cache.js';
import {
  WGSL_LUMEN_COMPOSITE_V2,
  WGSL_LUMEN_GI_RESOLVE,
  WGSL_LUMEN_HZB_BUILD,
  WGSL_LUMEN_REFL_DENOISE,
  WGSL_LUMEN_REFL_RESOLVE,
  WGSL_LUMEN_REFL_SPATIAL,
  WGSL_LUMEN_REFL_TRACE_HWRT,
  WGSL_LUMEN_REFL_TRACE_V2,
  WGSL_LUMEN_SHORT_RANGE_AO,
  WGSL_LUMEN_SHORT_RANGE_AO_TEMPORAL,
  WGSL_LUMEN_SP_ADAPTIVE_SPAWN,
  WGSL_LUMEN_SP_COMPOSITE_OCT,
  WGSL_LUMEN_SP_FILTER_OCT,
  WGSL_LUMEN_SP_GATHER,
  WGSL_LUMEN_SP_OCT_MIP,
  WGSL_LUMEN_SP_PLACE_UNIFORM,
  WGSL_LUMEN_SP_PROJECT_SH,
  WGSL_LUMEN_SP_SETUP_INDIRECT,
  WGSL_LUMEN_SP_TRACE_HWRT,
} from '../pipeline/features/lumen-screen-probe-shaders.js';
import { WGSL_KERNEL_4BGL_PBR_SKINNED } from '../pipeline/shaders.js';
import { WGSL_KERNEL_SHADOW_SKINNED } from '../pipeline/shared-shaders.js';

const REQUIRE_CHECK = process.env.FORGEAX_REQUIRE_SHADER_BACKEND_CHECK === '1';

const CRITICAL_SHADERS: readonly (readonly [string, string])[] = [
  ['lumen/rc-clear', WGSL_LUMEN_RC_CLEAR],
  ['lumen/rc-mark-used', WGSL_LUMEN_RC_MARK_USED],
  ['lumen/rc-update-used', WGSL_LUMEN_RC_UPDATE_USED],
  ['lumen/rc-alloc-hist', WGSL_LUMEN_RC_ALLOC_HIST],
  ['lumen/rc-select-bucket', WGSL_LUMEN_RC_SELECT_BUCKET],
  ['lumen/rc-enqueue-traces', WGSL_LUMEN_RC_ENQUEUE_TRACES],
  ['lumen/rc-setup-indirect', WGSL_LUMEN_RC_SETUP_INDIRECT],
  ['lumen/rc-probe-offset', WGSL_LUMEN_RC_PROBE_OFFSET],
  ['lumen/rc-trace', WGSL_LUMEN_RC_TRACE],
  ['lumen/rc-filter', WGSL_LUMEN_RC_FILTER],
  ['lumen/rc-finalize', WGSL_LUMEN_RC_FINALIZE],
  ['lumen/hzb-build', WGSL_LUMEN_HZB_BUILD],
  ['lumen/short-range-ao', WGSL_LUMEN_SHORT_RANGE_AO],
  ['lumen/short-range-ao-temporal', WGSL_LUMEN_SHORT_RANGE_AO_TEMPORAL],
  ['lumen/sp-place-uniform', WGSL_LUMEN_SP_PLACE_UNIFORM],
  ['lumen/sp-adaptive-spawn', WGSL_LUMEN_SP_ADAPTIVE_SPAWN],
  ['lumen/sp-gather', WGSL_LUMEN_SP_GATHER],
  ['lumen/sp-setup-indirect', WGSL_LUMEN_SP_SETUP_INDIRECT],
  ['lumen/sp-trace-hwrt', WGSL_LUMEN_SP_TRACE_HWRT],
  ['lumen/sp-composite-oct', WGSL_LUMEN_SP_COMPOSITE_OCT],
  ['lumen/sp-filter-oct', WGSL_LUMEN_SP_FILTER_OCT],
  ['lumen/sp-project-sh', WGSL_LUMEN_SP_PROJECT_SH],
  ['lumen/sp-oct-mip', WGSL_LUMEN_SP_OCT_MIP],
  ['lumen/gi-resolve', WGSL_LUMEN_GI_RESOLVE],
  ['lumen/refl-trace-v2', WGSL_LUMEN_REFL_TRACE_V2],
  ['lumen/refl-trace-hwrt', WGSL_LUMEN_REFL_TRACE_HWRT],
  ['lumen/refl-resolve', WGSL_LUMEN_REFL_RESOLVE],
  ['lumen/refl-denoise', WGSL_LUMEN_REFL_DENOISE],
  ['lumen/refl-spatial', WGSL_LUMEN_REFL_SPATIAL],
  ['lumen/composite-v2', WGSL_LUMEN_COMPOSITE_V2],
  ['auto-exposure/meter', AUTO_EXPOSURE_METER_WGSL],
  ['auto-exposure/fragment', AUTO_EXPOSURE_FRAGMENT_WGSL],
  ['scene-velocity/writer', SCENE_VELOCITY_WRITER_WGSL],
  ['scene-velocity/masked', SCENE_VELOCITY_MASKED_WGSL],
  ['scene-velocity/instanced', SCENE_VELOCITY_INSTANCED_WGSL],
  ['scene-velocity/skinned', SCENE_VELOCITY_SKINNED_WGSL],
  ['scene-velocity/skinned-uniform', SCENE_VELOCITY_SKINNED_UNIFORM_WGSL],
  ['skin/shadow-skinned', WGSL_KERNEL_SHADOW_SKINNED],
  ['skin/pbr-4bgl-skinned', WGSL_KERNEL_4BGL_PBR_SKINNED],
  ['atmosphere/luts-compute', ATMOSPHERE_LUTS_COMPUTE_WGSL],
  ['atmosphere/luts-fragment', ATMOSPHERE_LUTS_FRAGMENT_WGSL],
  ['atmosphere/background', ATMOSPHERE_BACKGROUND_WGSL],
  ['atmosphere/background-msaa', ATMOSPHERE_BACKGROUND_MSAA_WGSL],
  ['atmosphere/compose', ATMOSPHERE_COMPOSE_WGSL],
  ['atmosphere/compose-msaa', ATMOSPHERE_COMPOSE_MSAA_WGSL],
  ['atmosphere/cubemap', ATMOSPHERE_CUBEMAP_WGSL],
  ['tsr/analyze', TSR_ANALYZE_WGSL],
  ['tsr/dilate-velocity', TSR_DILATE_VELOCITY_WGSL],
  ['tsr/reconstruct', TSR_RECONSTRUCT_WGSL],
  ['tsr/reject', TSR_REJECT_WGSL],
  ['tsr/spatial', TSR_SPATIAL_WGSL],
  ['tsr/resolve', TSR_RESOLVE_WGSL],
  ['output/standard-v2', STANDARD_OUTPUT_V2_WGSL],
];

function encodeFxsbManifest(entries: readonly (readonly [string, string])[]): Buffer {
  const chunks: Buffer[] = [];
  const header = Buffer.alloc(12);
  header.write('FXSB', 0, 'ascii');
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(entries.length, 8);
  chunks.push(header);
  for (const [name, wgsl] of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const wgslBuf = Buffer.from(wgsl, 'utf8');
    const nameLen = Buffer.alloc(4);
    nameLen.writeUInt32LE(nameBuf.length, 0);
    const wgslLen = Buffer.alloc(4);
    wgslLen.writeUInt32LE(wgslBuf.length, 0);
    chunks.push(nameLen, nameBuf, wgslLen, wgslBuf);
  }
  return Buffer.concat(chunks);
}

describe('Offline multi-backend Naga WGSL lowering (SPIR-V 1.4, MSL 2.4, HLSL SM 6.5)', () => {
  it('lowers all Lumen, Atmosphere, AutoExposure, SceneVelocity, skinning and TSR shaders without backend errors', () => {
    for (const [name, wgsl] of CRITICAL_SHADERS) {
      expect(wgsl.length, `shader ${name} must be non-empty`).toBeGreaterThan(32);
    }
    const binPath = process.env.FORGEAX_SHADER_BACKEND_CHECK_BIN;
    if (!binPath || !existsSync(binPath)) {
      if (REQUIRE_CHECK) {
        throw new Error(
          `FORGEAX_REQUIRE_SHADER_BACKEND_CHECK=1 requires FORGEAX_SHADER_BACKEND_CHECK_BIN to exist (got ${String(binPath)}).`,
        );
      }
      return;
    }

    const manifest = encodeFxsbManifest(CRITICAL_SHADERS);
    const res = spawnSync(binPath, [], {
      input: manifest,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    });
    expect(res.status, res.stderr || res.stdout).toBe(0);
    const summary = JSON.parse(res.stdout.trim()) as {
      readonly ok: boolean;
      readonly checkedShaders: number;
      readonly spvBytes: number;
      readonly mslBytes: number;
      readonly hlslBytes: number;
    };
    expect(summary.ok).toBe(true);
    expect(summary.checkedShaders).toBe(CRITICAL_SHADERS.length);
    expect(summary.spvBytes).toBeGreaterThan(0);
    expect(summary.mslBytes).toBeGreaterThan(0);
    expect(summary.hlslBytes).toBeGreaterThan(0);
  }, 30_000);
});
