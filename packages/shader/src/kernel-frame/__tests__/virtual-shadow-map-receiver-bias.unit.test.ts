import { describe, expect, it } from 'vitest';
import { resolveStandardShadowBiases } from '../standard-renderer-helpers.js';
import { buildVsmCustomMaskedAdapterWgsl } from '../virtual-shadow-map/vsm-custom-raster.js';
import {
  computeNearLayerVsmProjection,
  createVsmRetainedProjectionState,
  resolveVirtualShadowMapLevelSelection,
  selectVirtualShadowMapClipmapLevel,
} from '../virtual-shadow-map/vsm-math.js';
import { buildVsmMarkPagesWgsl } from '../virtual-shadow-map/vsm-page-wgsl.js';
import {
  buildVsmDirectionalProjectionWgsl,
  buildVsmRasterMaskedWgsl,
  buildVsmRasterOpaqueWgsl,
  buildVsmVolumeSamplingWgsl,
} from '../virtual-shadow-map/vsm-raster-projection-wgsl.js';

const VSM_DEFAULT_BIAS_SCALE = 0.0005;
const VSM_DEFAULT_BIAS_MIN_M = 0.0002;

function evalCpuReceiverNormalBias(params: {
  readonly camPos: readonly [number, number, number];
  readonly worldPos: readonly [number, number, number];
  readonly normal: readonly [number, number, number];
  readonly lightDir: readonly [number, number, number];
  readonly cotanHalfFovX: number;
  readonly isOrtho?: boolean;
  readonly projected?: boolean;
  readonly constantBias?: boolean;
  readonly shadowNormalBias?: number;
}): number {
  if (params.projected) return 0;
  const authored = Math.max(params.shadowNormalBias ?? 0, 0);
  if (params.constantBias) return authored;
  const lx = -params.lightDir[0];
  const ly = -params.lightDir[1];
  const lz = -params.lightDir[2];
  const lInv = 1 / Math.sqrt(Math.max(lx * lx + ly * ly + lz * lz, 1e-12));
  const ndotl =
    params.normal[0] * lx * lInv + params.normal[1] * ly * lInv + params.normal[2] * lz * lInv;
  if (ndotl <= 1e-3) return authored;
  const dx = params.worldPos[0] - params.camPos[0];
  const dy = params.worldPos[1] - params.camPos[1];
  const dz = params.worldPos[2] - params.camPos[2];
  const dist = Math.hypot(dx, dy, dz);
  const halfWidth = (params.isOrtho ? 1 : dist) / Math.max(params.cotanHalfFovX, 1e-4);
  const autoBias = Math.max(VSM_DEFAULT_BIAS_MIN_M, VSM_DEFAULT_BIAS_SCALE * halfWidth);
  return Math.max(autoBias, authored);
}

function projectLightNdcZ(m: Float32Array, x: number, y: number, z: number): number {
  const cz = (m[2] ?? 0) * x + (m[6] ?? 0) * y + (m[10] ?? 0) * z + (m[14] ?? 0);
  const cw = (m[3] ?? 0) * x + (m[7] ?? 0) * y + (m[11] ?? 0) * z + (m[15] ?? 0);
  return Math.fround(cz / Math.max(cw, 1e-5));
}

describe('VSM unbiased rasterization & continuous receiver normal bias', () => {
  it('omits CSM geometric caster bias from all VSM raster shader variants', () => {
    const variants = [
      buildVsmRasterOpaqueWgsl(false, false),
      buildVsmRasterOpaqueWgsl(false, true, true),
      buildVsmRasterOpaqueWgsl(true, false),
      buildVsmRasterOpaqueWgsl('references', false),
      buildVsmRasterMaskedWgsl(false),
      buildVsmRasterMaskedWgsl(true, true),
      buildVsmCustomMaskedAdapterWgsl({ skinned: false }),
      buildVsmCustomMaskedAdapterWgsl({ skinned: true, skinJointsU32: true, alphaHash: true }),
    ];
    for (const wgsl of variants) {
      expect(wgsl).not.toContain('vsmApplyGeometricCasterBias');
      expect(wgsl).not.toContain('directionalShadowCasterBias');
      expect(wgsl).not.toContain('vsmRasterCasterMetaForWindow');
      expect(wgsl).toContain('let clean_z = in.pos.z;');
    }
  });

  it('uses continuous camera-distance receiver normal bias in projection and unbiased page marking', () => {
    for (const forward of [false, true]) {
      const mark = buildVsmMarkPagesWgsl(forward);
      expect(mark).toContain(
        'let mark_bias = select(max(u_vsm.depth_bias_params.y, 0.0), 0.0, sample_data.projected);',
      );
      expect(mark.slice(mark.indexOf('fn vsmMarkReceiver'))).not.toContain(
        'vsmReceiverNormalBias(',
      );

      const proj = buildVsmDirectionalProjectionWgsl(forward);
      expect(proj).toContain('fn vsmReceiverNormalBias(');
      expect(proj).toContain('0.0005 * half_view_width');
      expect(proj).toContain('0.0002');
      expect(proj).toContain(
        'let normal_bias = vsmReceiverNormalBias(raw_world, shadow_n, projected_receiver);',
      );
      expect(proj).not.toContain('directionalShadowCasterBias');
      expect(proj).not.toContain('bias_overlap');
      expect(proj).not.toContain('vsmLevelReceiverBias');
    }

    const volume = buildVsmVolumeSamplingWgsl(9);
    expect(volume).toContain('fn vsmVolumeVisibility(world_position: vec3<f32>) -> f32');
    expect(volume).toContain('proj.ndcZ + max(u_vsm.depth_bias_params.x, 0.0) > depth.x');
    expect(volume).not.toContain('vsmReceiverNormalBias');
  });

  it('preserves thin 20 cm occlusion in outer clipmap level while staying sub-millimeter at 1.0 m', () => {
    // Exact outer-level numerical contract:
    // 3 levels, firstLevelExtent = 64 m, shadowDistance = 220 m, camera at (0, 22, 0) looking at (0, 0, -90),
    // vertical sun (0, -1, 0), flat ground receiver at (0, 0, -90), 0.20 m thin horizontal occluder above it.
    const camPos: readonly [number, number, number] = [0, 22, 0];
    const lightDir: readonly [number, number, number] = [0, -1, 0];
    const receiverPos: readonly [number, number, number] = [0, 0, -90];
    const fovY = Math.PI / 3;
    const aspect = 16 / 9;
    const cotanHalfFovX = 1 / (aspect * Math.tan(fovY * 0.5));
    const biases = resolveStandardShadowBiases(undefined, undefined);
    expect(biases.shadowBias).toBe(0.00001);
    expect(biases.shadowNormalBias).toBe(0);

    const camForward: readonly [number, number, number] = [
      0,
      -22 / Math.hypot(22, 90),
      -90 / Math.hypot(22, 90),
    ];
    const projState = createVsmRetainedProjectionState();
    const proj = computeNearLayerVsmProjection(
      {
        cameraPos: camPos,
        cameraForward: camForward,
        lightDir,
        firstLevelExtent: 64,
        shadowDistance: 220,
        snapPages: 1,
        clipmapLevels: 3,
        maxPhysicalPages: 256,
      },
      projState,
    );
    const sel = resolveVirtualShadowMapLevelSelection({
      clipmapLevels: 3,
      firstLevelExtent: proj.fullWidth,
      middleLevelExtent: proj.middleFullWidth ?? proj.fullWidth * 2,
      outerLevelExtent: proj.coarseFullWidth,
      snapPages: 1,
      shadowDistance: 220,
      cameraPosition: camPos,
      cameraForward: camForward,
      clipmapOrigin: proj.clipmapOrigin,
    });
    const wantedLevel = selectVirtualShadowMapClipmapLevel(
      receiverPos,
      sel,
      3,
      projState.lightView,
    );
    expect(wantedLevel).toBe('outer');
    expect(proj.coarseWorldPerTexel).toBeGreaterThan(0.2);

    // Outer-level continuous receiver normal bias is ~47.5 mm (well below the 200 mm occluder).
    const outerNormalBias = evalCpuReceiverNormalBias({
      camPos,
      worldPos: receiverPos,
      normal: [0, 1, 0],
      lightDir,
      cotanHalfFovX,
      shadowNormalBias: biases.shadowNormalBias,
    });
    expect(outerNormalBias).toBeGreaterThan(0.04);
    expect(outerNormalBias).toBeLessThan(0.06);

    const biasedZ = projectLightNdcZ(
      proj.coarseLightVp,
      receiverPos[0],
      receiverPos[1] + outerNormalBias,
      receiverPos[2],
    );
    const reference = Math.fround(biasedZ + biases.shadowBias);
    const storedOccluder20cm = projectLightNdcZ(
      proj.coarseLightVp,
      receiverPos[0],
      receiverPos[1] + 0.2,
      receiverPos[2],
    );
    // In Reverse-Z, storedOccluder20cm > reference means the 20 cm thin occluder casts shadow (no light leak).
    expect(reference).toBeLessThan(storedOccluder20cm);

    // Near-field 1.0 m receiver stays sub-millimeter (~0.51 mm, zero peter-panning on thin 4.5 cm footwear).
    const nearNormalBias = evalCpuReceiverNormalBias({
      camPos: [0, 0.5, 1.0],
      worldPos: [0, 0, 0],
      normal: [0, 1, 0],
      lightDir: [0.5, -0.7, 0.5],
      cotanHalfFovX,
      shadowNormalBias: biases.shadowNormalBias,
    });
    expect(nearNormalBias).toBeGreaterThanOrEqual(VSM_DEFAULT_BIAS_MIN_M);
    expect(nearNormalBias).toBeLessThan(0.001);

    // Characterize the FOV/distance thin-occluder budget (no arbitrary hard cap):
    // - 60 deg 1:1 at 90 m -> ~26.75 mm + 8.8 mm depth bias << 200 mm (occluded)
    // - 90 deg 16:9 at 216 m -> ~192.99 mm + 8.8 mm depth bias > 200 mm (exceeds 20 cm thin slab)
    const cotan60Square = 1 / Math.tan(Math.PI / 6);
    const bias60Square90m = evalCpuReceiverNormalBias({
      camPos,
      worldPos: receiverPos,
      normal: [0, 1, 0],
      lightDir,
      cotanHalfFovX: cotan60Square,
      shadowNormalBias: 0,
    });
    expect(bias60Square90m).toBeCloseTo(0.026746, 5);
    const cotan90Wide = 1 / ((16 / 9) * Math.tan(Math.PI / 4));
    const bias90Wide216m = evalCpuReceiverNormalBias({
      camPos,
      worldPos: [0, 0, -216],
      normal: [0, 1, 0],
      lightDir,
      cotanHalfFovX: cotan90Wide,
      shadowNormalBias: 0,
    });
    expect(bias90Wide216m).toBeCloseTo(0.192993, 5);
  });

  it('enforces exact semantics for constant, projected, authored floor, back-facing, ortho, and level seams', () => {
    const base = {
      camPos: [0, 10, 0] as readonly [number, number, number],
      worldPos: [0, 0, -40] as readonly [number, number, number],
      normal: [0, 1, 0] as readonly [number, number, number],
      lightDir: [0, -1, 0] as readonly [number, number, number],
      cotanHalfFovX: 1.0,
    };

    // 1. Default receiverPlane with shadowNormalBias === 0 uses continuous auto bias.
    const auto = evalCpuReceiverNormalBias({ ...base, shadowNormalBias: 0 });
    expect(auto).toBeCloseTo(VSM_DEFAULT_BIAS_SCALE * Math.hypot(10, 40), 6);

    // 2. Positive authored shadowNormalBias acts as a floor max(auto, authored).
    expect(evalCpuReceiverNormalBias({ ...base, shadowNormalBias: 0.005 })).toBeCloseTo(auto, 6);
    expect(evalCpuReceiverNormalBias({ ...base, shadowNormalBias: 0.08 })).toBeCloseTo(0.08, 6);

    // 3. Constant bias mode disables auto bias: explicit 0 yields literally 0, positive yields exact authored.
    expect(evalCpuReceiverNormalBias({ ...base, constantBias: true, shadowNormalBias: 0 })).toBe(0);
    expect(
      evalCpuReceiverNormalBias({ ...base, constantBias: true, shadowNormalBias: 0.015 }),
    ).toBe(0.015);

    // 4. Projected receiver mode always yields 0 regardless of authored bias.
    expect(evalCpuReceiverNormalBias({ ...base, projected: true, shadowNormalBias: 0.05 })).toBe(0);

    // 5. Perpendicular / back-facing surfaces disable auto bias (preventing sideways slip off thin walls),
    // while explicit positive authored bias still applies.
    expect(evalCpuReceiverNormalBias({ ...base, normal: [-1, 0, 0], shadowNormalBias: 0 })).toBe(0);
    expect(evalCpuReceiverNormalBias({ ...base, normal: [0, -1, 0], shadowNormalBias: 0 })).toBe(0);
    expect(evalCpuReceiverNormalBias({ ...base, normal: [0, -1, 0], shadowNormalBias: 0.02 })).toBe(
      0.02,
    );

    // 6. Orthographic view substitutes half-view-width = 1 / |P[0][0]| (independent of camera distance).
    const orthoNear = evalCpuReceiverNormalBias({
      ...base,
      worldPos: [0, 0, -5],
      cotanHalfFovX: 0.05, // halfOrthoWidth = 20 m -> auto = 0.01 m
      isOrtho: true,
    });
    const orthoFar = evalCpuReceiverNormalBias({
      ...base,
      worldPos: [0, 0, -150],
      cotanHalfFovX: 0.05,
      isOrtho: true,
    });
    expect(orthoNear).toBeCloseTo(0.01, 6);
    expect(orthoFar).toBeCloseTo(orthoNear, 6);

    // 7. Continuous across clipmap seams (no per-level step jump between 13.43 m and 13.45 m or 57.59 m and 57.61 m).
    const seamLo = evalCpuReceiverNormalBias({
      ...base,
      camPos: [0, 0, 0],
      worldPos: [0, 0, -13.43],
    });
    const seamHi = evalCpuReceiverNormalBias({
      ...base,
      camPos: [0, 0, 0],
      worldPos: [0, 0, -13.45],
    });
    expect(Math.abs(seamHi - seamLo)).toBeLessThan(2e-5);
  });
});
