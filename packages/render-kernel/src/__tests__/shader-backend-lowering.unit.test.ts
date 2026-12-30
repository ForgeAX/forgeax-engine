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
  composeWgslModules,
  RENDER_WGSL_ASSETS,
  STANDARD_OUTPUT_V2_WGSL,
  WGSL_KERNEL_4BGL_CARD_CAPTURE,
  WGSL_KERNEL_4BGL_PBR,
  WGSL_KERNEL_4BGL_PBR_OIT,
  WGSL_KERNEL_4BGL_PBR_SKINNED,
  WGSL_KERNEL_SHADOW_SKINNED,
} from '@forgeax/engine-shader';
import {
  buildClusterLodDebugRasterWgsl,
  buildClusterLodDecideWgsl,
  buildClusterLodEmitWgsl,
  buildClusterLodFinishWgsl,
  buildClusterLodInitWgsl,
  buildClusterVisibilityViewportWgsl,
} from '@forgeax/engine-shader/feature-cluster-lod';
import {
  SC_CARDS_3D_VIS_WGSL,
  WGSL_HWRT_DIR_SHADOW_FILTER,
  WGSL_HWRT_DIR_SHADOW_TRACE,
} from '@forgeax/engine-shader/feature-dynamic-gi';
import {
  SCENE_VELOCITY_INSTANCED_WGSL,
  SCENE_VELOCITY_MASKED_WGSL,
  SCENE_VELOCITY_SKINNED_UNIFORM_WGSL,
  SCENE_VELOCITY_SKINNED_WGSL,
  SCENE_VELOCITY_WRITER_WGSL,
} from '@forgeax/engine-shader/feature-scene-velocity';
import {
  TEMPORAL_UPSCALER_ANALYZE_WGSL,
  TEMPORAL_UPSCALER_CLEAR_PREV_WGSL,
  TEMPORAL_UPSCALER_DILATE_VELOCITY_WGSL,
  TEMPORAL_UPSCALER_RECONSTRUCT_WGSL,
  TEMPORAL_UPSCALER_REJECT_WGSL,
  TEMPORAL_UPSCALER_RESOLVE_WGSL,
  TEMPORAL_UPSCALER_SPATIAL_WGSL,
} from '@forgeax/engine-shader/feature-temporal-upscaler';
import {
  buildMaterialBinClearWgsl,
  buildMaterialBinCountWgsl,
  buildMaterialBinReserveWgsl,
  buildMaterialBinScatterWgsl,
  buildVisibilityRasterManualIndexWgsl,
} from '@forgeax/engine-shader/feature-vis-buffer';
import {
  buildVsmAllocatePagesWgsl,
  buildVsmClearDirtySlotsWgsl,
  buildVsmCullClustersEmitWgsl,
  buildVsmCullRegularCastersWgsl,
  buildVsmDebugViewportWgsl,
  buildVsmDirectionalProjectionWgsl,
  buildVsmFinishClustersWindowWgsl,
  buildVsmMarkPagesWgsl,
  buildVsmPrepareAndInvalidateWgsl,
  buildVsmRasterMaskedWgsl,
  buildVsmRasterOpaqueWgsl,
} from '@forgeax/engine-shader/feature-vsm';
import { describe, expect, it } from 'vitest';
import {
  WGSL_DYNAMIC_GI_COMPOSITE_V2,
  WGSL_DYNAMIC_GI_GI_RESOLVE,
  WGSL_DYNAMIC_GI_HZB_BUILD,
  WGSL_DYNAMIC_GI_RC_ALLOC_HIST,
  WGSL_DYNAMIC_GI_RC_CLEAR,
  WGSL_DYNAMIC_GI_RC_ENQUEUE_TRACES,
  WGSL_DYNAMIC_GI_RC_FILTER,
  WGSL_DYNAMIC_GI_RC_FINALIZE,
  WGSL_DYNAMIC_GI_RC_MARK_USED,
  WGSL_DYNAMIC_GI_RC_PROBE_OFFSET,
  WGSL_DYNAMIC_GI_RC_SELECT_BUCKET,
  WGSL_DYNAMIC_GI_RC_SETUP_INDIRECT,
  WGSL_DYNAMIC_GI_RC_TRACE,
  WGSL_DYNAMIC_GI_RC_UPDATE_USED,
  WGSL_DYNAMIC_GI_REFL_DENOISE,
  WGSL_DYNAMIC_GI_REFL_RESOLVE,
  WGSL_DYNAMIC_GI_REFL_SPATIAL,
  WGSL_DYNAMIC_GI_REFL_TRACE_HWRT,
  WGSL_DYNAMIC_GI_REFL_TRACE_V2,
  WGSL_DYNAMIC_GI_SC_BATCH_DIRECT,
  WGSL_DYNAMIC_GI_SC_BUILD_LIGHT_TILES,
  WGSL_DYNAMIC_GI_SC_BUILD_PRIORITY_HIST,
  WGSL_DYNAMIC_GI_SC_BUILD_UPDATE_LIST,
  WGSL_DYNAMIC_GI_SC_CLEAR_UPDATE_CTX,
  WGSL_DYNAMIC_GI_SC_COMBINE,
  WGSL_DYNAMIC_GI_SC_DIRECT_HWRT,
  WGSL_DYNAMIC_GI_SC_RAD_FILTER,
  WGSL_DYNAMIC_GI_SC_RAD_INTEGRATE,
  WGSL_DYNAMIC_GI_SC_RAD_TO_SH,
  WGSL_DYNAMIC_GI_SC_RAD_TRACE,
  WGSL_DYNAMIC_GI_SC_SELECT_BUCKET,
  WGSL_DYNAMIC_GI_SC_SHADOW_MASK_ATTEN,
  WGSL_DYNAMIC_GI_SC_SPLICE_TILES,
  WGSL_DYNAMIC_GI_SC_TILE_DEPTH_RANGES,
  WGSL_DYNAMIC_GI_SHORT_RANGE_AO,
  WGSL_DYNAMIC_GI_SHORT_RANGE_AO_TEMPORAL,
  WGSL_DYNAMIC_GI_SP_ADAPTIVE_SPAWN,
  WGSL_DYNAMIC_GI_SP_COMPOSITE_OCT,
  WGSL_DYNAMIC_GI_SP_FILTER_OCT,
  WGSL_DYNAMIC_GI_SP_GATHER,
  WGSL_DYNAMIC_GI_SP_OCT_MIP,
  WGSL_DYNAMIC_GI_SP_PLACE_UNIFORM,
  WGSL_DYNAMIC_GI_SP_PROJECT_SH,
  WGSL_DYNAMIC_GI_SP_SETUP_INDIRECT,
  WGSL_DYNAMIC_GI_SP_TRACE_HWRT,
  WGSL_DYNAMIC_GI_TRANSLUCENCY_VOLUME,
} from '../../../shader/src/kernel/features-wgsl/dynamic-gi.js';
import { PIPELINE_WGSL_ASSETS } from '../../../shader/src/kernel/pipeline-wgsl-assets.js';

const REQUIRE_CHECK = process.env.FORGEAX_REQUIRE_SHADER_BACKEND_CHECK === '1';

const CRITICAL_SHADERS: readonly (readonly [string, string])[] = [
  ['dynamic-gi/rc-clear', WGSL_DYNAMIC_GI_RC_CLEAR],
  ['dynamic-gi/rc-mark-used', WGSL_DYNAMIC_GI_RC_MARK_USED],
  ['dynamic-gi/rc-update-used', WGSL_DYNAMIC_GI_RC_UPDATE_USED],
  ['dynamic-gi/rc-alloc-hist', WGSL_DYNAMIC_GI_RC_ALLOC_HIST],
  ['dynamic-gi/rc-select-bucket', WGSL_DYNAMIC_GI_RC_SELECT_BUCKET],
  ['dynamic-gi/rc-enqueue-traces', WGSL_DYNAMIC_GI_RC_ENQUEUE_TRACES],
  ['dynamic-gi/rc-setup-indirect', WGSL_DYNAMIC_GI_RC_SETUP_INDIRECT],
  ['dynamic-gi/rc-probe-offset', WGSL_DYNAMIC_GI_RC_PROBE_OFFSET],
  ['dynamic-gi/rc-trace', WGSL_DYNAMIC_GI_RC_TRACE],
  ['dynamic-gi/rc-filter', WGSL_DYNAMIC_GI_RC_FILTER],
  ['dynamic-gi/rc-finalize', WGSL_DYNAMIC_GI_RC_FINALIZE],
  ['dynamic-gi/hzb-build', WGSL_DYNAMIC_GI_HZB_BUILD],
  ['dynamic-gi/short-range-ao', WGSL_DYNAMIC_GI_SHORT_RANGE_AO],
  ['dynamic-gi/short-range-ao-temporal', WGSL_DYNAMIC_GI_SHORT_RANGE_AO_TEMPORAL],
  ['dynamic-gi/sp-place-uniform', WGSL_DYNAMIC_GI_SP_PLACE_UNIFORM],
  ['dynamic-gi/sp-adaptive-spawn', WGSL_DYNAMIC_GI_SP_ADAPTIVE_SPAWN],
  ['dynamic-gi/sp-gather', WGSL_DYNAMIC_GI_SP_GATHER],
  ['dynamic-gi/sp-setup-indirect', WGSL_DYNAMIC_GI_SP_SETUP_INDIRECT],
  ['dynamic-gi/sp-trace-hwrt', WGSL_DYNAMIC_GI_SP_TRACE_HWRT],
  ['dynamic-gi/sp-composite-oct', WGSL_DYNAMIC_GI_SP_COMPOSITE_OCT],
  ['dynamic-gi/sp-filter-oct', WGSL_DYNAMIC_GI_SP_FILTER_OCT],
  ['dynamic-gi/sp-project-sh', WGSL_DYNAMIC_GI_SP_PROJECT_SH],
  ['dynamic-gi/sp-oct-mip', WGSL_DYNAMIC_GI_SP_OCT_MIP],
  ['dynamic-gi/gi-resolve', WGSL_DYNAMIC_GI_GI_RESOLVE],
  ['dynamic-gi/refl-trace-v2', WGSL_DYNAMIC_GI_REFL_TRACE_V2],
  ['dynamic-gi/refl-trace-hwrt', WGSL_DYNAMIC_GI_REFL_TRACE_HWRT],
  ['dynamic-gi/refl-resolve', WGSL_DYNAMIC_GI_REFL_RESOLVE],
  ['dynamic-gi/refl-denoise', WGSL_DYNAMIC_GI_REFL_DENOISE],
  ['dynamic-gi/refl-spatial', WGSL_DYNAMIC_GI_REFL_SPATIAL],
  ['dynamic-gi/translucency-volume', WGSL_DYNAMIC_GI_TRANSLUCENCY_VOLUME],
  ['dynamic-gi/composite-v2', WGSL_DYNAMIC_GI_COMPOSITE_V2],
  ['dynamic-gi/card-capture', WGSL_KERNEL_4BGL_CARD_CAPTURE],
  ['dynamic-gi/sc-clear-update-ctx', WGSL_DYNAMIC_GI_SC_CLEAR_UPDATE_CTX],
  ['dynamic-gi/sc-build-priority-hist', WGSL_DYNAMIC_GI_SC_BUILD_PRIORITY_HIST],
  ['dynamic-gi/sc-select-bucket', WGSL_DYNAMIC_GI_SC_SELECT_BUCKET],
  ['dynamic-gi/sc-build-update-list', WGSL_DYNAMIC_GI_SC_BUILD_UPDATE_LIST],
  ['dynamic-gi/sc-splice-tiles', WGSL_DYNAMIC_GI_SC_SPLICE_TILES],
  ['dynamic-gi/sc-tile-depth-ranges', WGSL_DYNAMIC_GI_SC_TILE_DEPTH_RANGES],
  ['dynamic-gi/sc-build-light-tiles', WGSL_DYNAMIC_GI_SC_BUILD_LIGHT_TILES],
  ['dynamic-gi/sc-shadow-mask-atten', WGSL_DYNAMIC_GI_SC_SHADOW_MASK_ATTEN],
  ['dynamic-gi/sc-direct-hwrt', WGSL_DYNAMIC_GI_SC_DIRECT_HWRT],
  ['dynamic-gi/sc-batch-direct', WGSL_DYNAMIC_GI_SC_BATCH_DIRECT],
  ['dynamic-gi/sc-combine', WGSL_DYNAMIC_GI_SC_COMBINE],
  ['dynamic-gi/sc-rad-trace', WGSL_DYNAMIC_GI_SC_RAD_TRACE],
  ['dynamic-gi/sc-rad-filter', WGSL_DYNAMIC_GI_SC_RAD_FILTER],
  ['dynamic-gi/sc-rad-to-sh', WGSL_DYNAMIC_GI_SC_RAD_TO_SH],
  ['dynamic-gi/sc-rad-integrate', WGSL_DYNAMIC_GI_SC_RAD_INTEGRATE],
  ['shadows/hwrt-dir-shadow-trace', WGSL_HWRT_DIR_SHADOW_TRACE],
  ['shadows/hwrt-dir-shadow-filter', WGSL_HWRT_DIR_SHADOW_FILTER],
  ['dynamic-gi/sc-atlas-vis', RENDER_WGSL_ASSETS['viewport-output/sc-atlas-vis']],
  [
    'dynamic-gi/sc-3d-vis',
    composeWgslModules([
      SC_CARDS_3D_VIS_WGSL,
      PIPELINE_WGSL_ASSETS['dynamic-gi/surface-cache/common'],
    ]),
  ],
  [
    'dynamic-gi/sc-card-obb',
    composeWgslModules(
      [
        PIPELINE_WGSL_ASSETS['dynamic-gi/surface-cache/direct-common'],
        RENDER_WGSL_ASSETS['viewport-output/sc-card-bounds-obb'],
      ],
      {},
    ),
  ],
  [
    'dynamic-gi/sc-cards-3d-build',
    composeWgslModules([
      PIPELINE_WGSL_ASSETS['dynamic-gi/surface-cache/direct-common'],
      RENDER_WGSL_ASSETS['viewport-output/sc-card-quads-build'],
    ]),
  ],
  [
    'dynamic-gi/sc-cards-3d-draw',
    composeWgslModules([
      PIPELINE_WGSL_ASSETS['dynamic-gi/surface-cache/direct-common'],
      RENDER_WGSL_ASSETS['viewport-output/sc-card-quads-draw'],
    ]),
  ],
  ['auto-exposure/meter', AUTO_EXPOSURE_METER_WGSL],
  ['auto-exposure/fragment', AUTO_EXPOSURE_FRAGMENT_WGSL],
  ['scene-velocity/writer', SCENE_VELOCITY_WRITER_WGSL],
  ['scene-velocity/masked', SCENE_VELOCITY_MASKED_WGSL],
  ['scene-velocity/instanced', SCENE_VELOCITY_INSTANCED_WGSL],
  ['scene-velocity/skinned', SCENE_VELOCITY_SKINNED_WGSL],
  ['scene-velocity/skinned-uniform', SCENE_VELOCITY_SKINNED_UNIFORM_WGSL],
  ['skin/shadow-skinned', WGSL_KERNEL_SHADOW_SKINNED],
  ['skin/pbr-4bgl-skinned', WGSL_KERNEL_4BGL_PBR_SKINNED],
  ['pbr/4bgl-pbr', WGSL_KERNEL_4BGL_PBR],
  ['pbr/4bgl-pbr-oit', WGSL_KERNEL_4BGL_PBR_OIT],
  ['atmosphere/luts-compute', ATMOSPHERE_LUTS_COMPUTE_WGSL],
  ['atmosphere/luts-fragment', ATMOSPHERE_LUTS_FRAGMENT_WGSL],
  ['atmosphere/background', ATMOSPHERE_BACKGROUND_WGSL],
  ['atmosphere/background-msaa', ATMOSPHERE_BACKGROUND_MSAA_WGSL],
  ['atmosphere/compose', ATMOSPHERE_COMPOSE_WGSL],
  ['atmosphere/compose-msaa', ATMOSPHERE_COMPOSE_MSAA_WGSL],
  ['atmosphere/cubemap', ATMOSPHERE_CUBEMAP_WGSL],
  ['temporalUpscaler/clear-prev', TEMPORAL_UPSCALER_CLEAR_PREV_WGSL],
  ['temporalUpscaler/analyze', TEMPORAL_UPSCALER_ANALYZE_WGSL],
  ['temporalUpscaler/dilate-velocity', TEMPORAL_UPSCALER_DILATE_VELOCITY_WGSL],
  ['temporalUpscaler/reconstruct', TEMPORAL_UPSCALER_RECONSTRUCT_WGSL],
  ['temporalUpscaler/reject', TEMPORAL_UPSCALER_REJECT_WGSL],
  ['temporalUpscaler/spatial', TEMPORAL_UPSCALER_SPATIAL_WGSL],
  ['temporalUpscaler/resolve', TEMPORAL_UPSCALER_RESOLVE_WGSL],
  ['output/standard-v2', STANDARD_OUTPUT_V2_WGSL],
  ['cluster-lod/init', buildClusterLodInitWgsl()],
  ['cluster-lod/decide', buildClusterLodDecideWgsl()],
  ['cluster-lod/emit', buildClusterLodEmitWgsl()],
  ['cluster-lod/finish', buildClusterLodFinishWgsl()],
  ['cluster-lod/debug-raster', buildClusterLodDebugRasterWgsl()],
  ['cluster-lod/viewport-visualizer', buildClusterVisibilityViewportWgsl()],
  ['cluster-lod/viewport-triangles', buildClusterVisibilityViewportWgsl(true)],
  ['vsm/prepare-invalidate', buildVsmPrepareAndInvalidateWgsl()],
  ['vsm/mark-pages', buildVsmMarkPagesWgsl()],
  ['vsm/forward-mark-pages', buildVsmMarkPagesWgsl(true)],
  ['vsm/allocate-pages', buildVsmAllocatePagesWgsl()],
  ['vsm/clear-dirty-slots', buildVsmClearDirtySlotsWgsl()],
  ['vsm/cull-regular-casters', buildVsmCullRegularCastersWgsl()],
  ['vsm/cull-clusters-emit', buildVsmCullClustersEmitWgsl()],
  ['vsm/finish-clusters-window', buildVsmFinishClustersWindowWgsl()],
  ['vsm/raster-opaque', buildVsmRasterOpaqueWgsl()],
  ['vsm/raster-masked', buildVsmRasterMaskedWgsl()],
  ['vsm/directional-projection', buildVsmDirectionalProjectionWgsl()],
  ['vsm/forward-directional-projection', buildVsmDirectionalProjectionWgsl(true)],
  ['vsm/debug-viewport', buildVsmDebugViewportWgsl()],
  ['visibility-buffer/raster-manual-index', buildVisibilityRasterManualIndexWgsl()],
  ['visibility-buffer/clear', buildMaterialBinClearWgsl()],
  ['visibility-buffer/count', buildMaterialBinCountWgsl()],
  ['visibility-buffer/reserve', buildMaterialBinReserveWgsl()],
  ['visibility-buffer/scatter', buildMaterialBinScatterWgsl()],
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
  it('lowers all DynamicGi, Atmosphere, AutoExposure, SceneVelocity, skinning and TemporalUpscaler shaders without backend errors', () => {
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
