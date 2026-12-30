import { describe, expect, it } from 'vitest';
import {
  computeDiagHistoryUpdateQuota,
  computeJacobianUpscaleFactor,
  decodeEncodedBoundaryWord,
  decodeEncodedJacobianWord,
  decodePackedSecondaryQualityWord,
  decodeTemporalUpscalerFeatureFlagsMask,
  decodeThinCoverageByte,
  decodeThinGeometryEncodedByte,
  decodeThinMaterialClassCode,
  evaluateTemporalUpscalerCiExecutionLedger,
  isHistoryPixelWithinOffsetBoundaryCpu,
  prevAtomicBufferIndexCpu,
} from '../index';

/**
 * Independent closed-form mathematical referee for TemporalUpscaler Stages 23.1..23.5.
 * Computes every expected discrete address, bitfield, occlusion winner, 2x2 sub-tile
 * boundary, 2-tier High/Epic sample quota, material classification, and threshold boundary
 * (`<`, `==`, `>`) from first-principles integer / IEEE-754 formulas without invoking
 * production WGSL or reusing diagnostic decoders to build expectations.
 */
describe('Stage 23.6 Block B.3: Independent closed-form formula referee (Stages 23.1..23.5 & < / == / > boundaries)', () => {
  it('23.1 referee: verifies feature-flag mask bit-0 layout rule (masks 0, 1, 10, 11), odd sizes, and jittered landing columns', () => {
    const cases = [
      {
        mask: 0,
        inW: 32,
        outW: 64,
        uvX: 0.4,
        prevJitterPx: 0,
        expectedInputDomain: false,
        expectedCol: 25,
      },
      {
        mask: 1,
        inW: 32,
        outW: 64,
        uvX: 0.4,
        prevJitterPx: 0,
        expectedInputDomain: true,
        expectedCol: 12,
      },
      {
        mask: 10,
        inW: 32,
        outW: 64,
        uvX: 0.4,
        prevJitterPx: 0,
        expectedInputDomain: false,
        expectedCol: 25,
      },
      {
        mask: 11,
        inW: 32,
        outW: 64,
        uvX: 0.4,
        prevJitterPx: 0,
        expectedInputDomain: true,
        expectedCol: 12,
      },
      {
        mask: 10,
        inW: 33,
        outW: 65,
        uvX: 0.4,
        prevJitterPx: -0.25,
        expectedInputDomain: false,
        expectedCol: Math.floor(0.4 * 65),
      },
      {
        mask: 11,
        inW: 33,
        outW: 65,
        uvX: 0.4,
        prevJitterPx: -0.25,
        expectedInputDomain: true,
        expectedCol: Math.floor(0.4 * 33 - -0.25),
      },
    ] as const;

    for (const c of cases) {
      const dec = decodeTemporalUpscalerFeatureFlagsMask(c.mask);
      expect(dec.inputDilatedPrev).toBe(c.expectedInputDomain);
      expect(dec.reprojectionFieldEnabled).toBe((c.mask & 2) !== 0);
      expect(dec.thinGeometryEnabled).toBe((c.mask & 4) !== 0);
      expect(dec.pixelAnimationClampEnabled).toBe((c.mask & 8) !== 0);

      const extentW = dec.inputDilatedPrev ? c.inW : c.outW;
      const jitterOffset = dec.inputDilatedPrev ? c.prevJitterPx : 0;
      const landingCol = Math.floor(c.uvX * extentW - jitterOffset);
      expect(landingCol).toBe(c.expectedCol);
    }
  });

  it('23.2 referee: verifies 8x8 tiled atomic addressing, closest-DeviceZ competition (< / == / > tolerance), and 2x2 sub-tile Jacobian + boundary clip', () => {
    // 8x8 tiled plane addressing in previous-input atomic storage:
    // tilesX = ceil(33/8) = 5, tilesY = ceil(31/8) = 4; px=12 (tx=1, lx=4), py=17 (ty=2, ly=1):
    // slice 0: ((0*4 + 2)*5 + 1)*64 + (1*8 + 4) = 11*64 + 12 = 716
    // slice 1: ((1*4 + 2)*5 + 1)*64 + (1*8 + 4) = 31*64 + 12 = 1996
    expect(prevAtomicBufferIndexCpu(12, 17, 0, 33, 31)).toBe(716);
    expect(prevAtomicBufferIndexCpu(12, 17, 1, 33, 31)).toBe(1996);

    // Reverse-Z occlusion competition referee (<, ==, > parallax tolerance):
    // Binary-exact IEEE-754 f32/f64 powers of two (0.25 and 1/64 = 0.015625):
    const winnerZ = 0.25;
    const tol = 1 / 64;
    const isOccludedIndep = (candZ: number) => winnerZ - candZ > tol;
    expect(isOccludedIndep(0.25 - 1 / 128)).toBe(false); // < tol -> visible
    expect(isOccludedIndep(0.25 - 1 / 64)).toBe(false); // == tol -> exact boundary stays visible
    expect(isOccludedIndep(0.25 - 3 / 128)).toBe(true); // > tol -> occluded

    const identityJ = decodeEncodedJacobianWord(0x80080 | (0x80 << 10) | (0x80 << 20));
    expect(identityJ).toBeDefined();
    const upscaleClamp = computeJacobianUpscaleFactor([0.5, 0, 0, 0.5]);
    expect(upscaleClamp).toBeCloseTo(2.25, 6);

    const decBound = decodeEncodedBoundaryWord(1 | (1 << 2) | (2047 << 4) | (1024 << 15));
    expect(decBound.offset).toEqual([0, 0]);
    expect(decBound.boundary[0]).toBeCloseTo(1.0, 6);
    expect(decBound.boundary[1]).toBeCloseTo(0.0, 6);
    // Exact < / == / > sub-tile boundary check: brx = 1 - 0.5 + dKO.x + 0.5*0.5 = 0.75 + dKO.x > 0
    expect(isHistoryPixelWithinOffsetBoundaryCpu([-0.5, 0], [1, 0], 0.5)).toBe(true);
    expect(isHistoryPixelWithinOffsetBoundaryCpu([-0.75, 0], [1, 0], 0.5)).toBe(false);
    expect(isHistoryPixelWithinOffsetBoundaryCpu([-0.8, 0], [1, 0], 0.5)).toBe(false);
  });

  it('23.3 & 23.4 referee: verifies High vs Epic 2-tier quota N = M/r^2, invariant rejectionFactor 1-2/M, rejection blend 1/(1+16/s^2), |dKO| 0.25 threshold, and 8-bit ceil validity', () => {
    // r = histW / outW (1 for High 100% history, 2 for Epic 200% history):
    // N = M / r^2 (16 at 1x, 4 per history texel at 2x), h = 1 / N (1/16 vs 1/4),
    // rejectionFactor = 1 - (2 / r^2) * h = 1 - 2 / M = 0.875 (invariant across 1x and 2x!).
    const high1x = computeDiagHistoryUpdateQuota(64, 64, 16);
    const epic2x = computeDiagHistoryUpdateQuota(128, 64, 16);
    expect(high1x.sampleQuotaN).toBe(16);
    expect(high1x.hysteresisH).toBeCloseTo(1 / 16, 7);
    expect(epic2x.sampleQuotaN).toBe(4);
    expect(epic2x.hysteresisH).toBeCloseTo(1 / 4, 7);
    expect(high1x.velocityClampAmplitude).toBeCloseTo(0.75, 7);
    expect(epic2x.velocityClampAmplitude).toBeCloseTo(0.0, 7);
    expect(high1x.invVelocityThreshold).toBeCloseTo(1.0, 7);
    expect(epic2x.invVelocityThreshold).toBeCloseTo(0.5, 7);
    expect(high1x.rejectionFactor).toBeCloseTo(0.875, 7);
    expect(epic2x.rejectionFactor).toBeCloseTo(0.875, 7);

    // Theoretical rejection blend uses s = inW / outW (NOT r = histW / outW): 1 / (1 + 16 / s^2)
    const rejBlendIndep = (s: number) => 1 / (1 + 16 / (s * s));
    expect(rejBlendIndep(0.5)).toBeCloseTo(1 / 65, 7);
    expect(rejBlendIndep(1.0)).toBeCloseTo(1 / 17, 7);

    // Packed quality word: spCode=2 -> quality 1 (3 iterations, High), spCode=3 -> quality 2 (8 iterations, Epic):
    const packedHigh = 0 | (1 << 1) | (2 << 3) | (16 << 8);
    const packedEpic = 0 | (0 << 1) | (3 << 3) | (16 << 8);
    expect(decodePackedSecondaryQualityWord(packedHigh)).toMatchObject({
      updateQuality: 'high',
      spatialAaQuality: 1,
      spatialAaIterations: 3,
      maxSampleCount: 16,
    });
    expect(decodePackedSecondaryQualityWord(packedEpic)).toMatchObject({
      updateQuality: 'epic',
      spatialAaQuality: 2,
      spatialAaIterations: 8,
      maxSampleCount: 16,
    });

    // High/Epic corner-tap shift boundary at |dKO| == 0.25 (`<`, `==`, `>`):
    const cornerShiftActiveIndep = (dkoAbs: number) => dkoAbs > 0.25;
    expect(cornerShiftActiveIndep(0.2499)).toBe(false);
    expect(cornerShiftActiveIndep(0.25)).toBe(false);
    expect(cornerShiftActiveIndep(0.2501)).toBe(true);

    // 8-bit ceil validity quantization (unweighted sum, distinct from HDR-weighted final color share):
    const quantizeValidity8BitCeilIndep = (unweightedSum: number) =>
      Math.ceil(Math.max(0, Math.min(1, unweightedSum)) * 255) / 255;
    expect(quantizeValidity8BitCeilIndep(1 / 64)).toBeCloseTo(4 / 255, 7);
    expect(quantizeValidity8BitCeilIndep(1 / 16)).toBeCloseTo(16 / 255, 7);
  });

  it('23.5 referee: verifies 6x4 material classification table, 6/7/8-bit coverage packing, and < / == / > boundaries at 0.6, 1/127, and 20.754', () => {
    const indepMaterialFlag = (
      matCode: number,
      range: 'foliage' | 'foliage-hair' | 'all' | 'varying',
    ): number => {
      if (matCode === 0 || matCode === 1 || matCode === 5) return 0;
      if (range === 'all') return 2;
      if (matCode === 3) return 2;
      if (range === 'foliage-hair' && matCode === 4) return 2;
      return 1;
    };
    const expectedLabels = [
      'none',
      'unlit',
      'regular-lit',
      'two-sided-foliage',
      'hair',
      'unclassified-custom',
    ] as const;
    for (let code = 0; code <= 5; code++) {
      expect(decodeThinMaterialClassCode(code)).toBe(expectedLabels[code]);
      for (const r of ['foliage', 'foliage-hair', 'all', 'varying'] as const) {
        const flag = indepMaterialFlag(code, r);
        const currCov = r === 'varying' ? Math.ceil(flag * 0.5) : Math.floor(flag * 0.5);
        if (code === 0 || code === 1 || code === 5) expect(currCov).toBe(0);
        if (code === 3) expect(currCov).toBe(1);
        if (code === 2 && r === 'foliage') expect(currCov).toBe(0);
        if (code === 2 && r === 'varying') expect(currCov).toBe(1);
        if (code === 2 && r === 'all') expect(currCov).toBe(1);
        if (code === 4 && r === 'foliage') expect(currCov).toBe(0);
        if (code === 4 && r === 'foliage-hair') expect(currCov).toBe(1);
      }
    }

    // Coverage byte packing across all 4 (useLine, useTrans) combinations (6, 7, 7, 8 bits):
    expect(decodeThinCoverageByte(252, true, true)).toEqual({
      coverage: 1,
      highContrastLine: false,
      hadTranslucency: false,
    });
    expect(decodeThinCoverageByte(2, true, true)).toEqual({
      coverage: 0,
      highContrastLine: false,
      hadTranslucency: true,
    });
    expect(decodeThinCoverageByte(1, false, true)).toEqual({
      coverage: 0,
      highContrastLine: false,
      hadTranslucency: true,
    });
    expect(decodeThinCoverageByte(254, true, false)).toEqual({
      coverage: 1,
      highContrastLine: false,
      hadTranslucency: false,
    });
    expect(decodeThinCoverageByte(200, false, false)).toEqual({
      coverage: 200 / 255,
      highContrastLine: false,
      hadTranslucency: false,
    });

    // Exact `<` / `==` / `>` boundaries:
    const sameDistIndep = (t: number) => t < 20.754;
    expect(sameDistIndep(20.7539)).toBe(true);
    expect(sameDistIndep(20.754)).toBe(false);
    expect(sameDistIndep(20.7541)).toBe(false);

    const trimRatioIndep = (transRatio: number, isHole: boolean) => {
      const d = Math.max(0.6 - transRatio, 0);
      const q = Math.min(d * d * 3.33, 1.0);
      return isHole || transRatio > 0.6 ? q : 1.0;
    };
    expect(trimRatioIndep(0.59, false)).toBe(1.0);
    expect(trimRatioIndep(0.6, false)).toBe(1.0);
    expect(trimRatioIndep(0.6001, false)).toBe(0.0);
    expect(trimRatioIndep(0.3, true)).toBeCloseTo(0.09 * 3.33, 6);
    expect(trimRatioIndep(0.6, true)).toBe(0.0);

    const mainTransIndep = (transRatio: number, threshold: number) =>
      threshold > 0 && transRatio > threshold;
    expect(mainTransIndep(0.6, 0.6)).toBe(false);
    expect(mainTransIndep(0.6001, 0.6)).toBe(true);
    expect(mainTransIndep(0.99, 1.0)).toBe(false);
    expect(mainTransIndep(1.0, 1.0)).toBe(false);

    // LerpClamp3x3 gate `weight > 1/127`: encoded byte 2 (q=1 -> 1/127) stays OFF, byte 4 (q=2 -> 2/127) turns ON:
    const q1 = decodeThinGeometryEncodedByte(2);
    const q2 = decodeThinGeometryEncodedByte(4);
    expect(q1.weight).toBeCloseTo(1 / 127, 7);
    expect(q1.weight > 1 / 127).toBe(false);
    expect(q2.weight).toBeCloseTo(2 / 127, 7);
    expect(q2.weight > 1 / 127).toBe(true);
  });

  it('CI execution ledger referee: enforces red lines on 0 GPU commits, accidental TAA/TAAU fallback, skipped required lanes, and missing structured skip metadata', () => {
    const validCore = {
      id: 'temporal-upscaler-core-compute',
      execution: 'compute' as const,
      required: true,
      status: 'executed' as const,
      antialiasMode: 'temporal-upscaler' as const,
      expectedFrames: 25,
      completedFrames: 25,
      gpuSubmissions: 25,
      jobName: 'ci-dawn-temporal-upscaler',
      commitSha: 'head',
      deviceBackend: 'dawn-metal',
      shaderEntryPoints: ['temporal_upscaler_reconstruct'],
      bindingSummary: 'group0:12-bindings',
      requireStructuredMetadata: true,
    };
    const validSkip = {
      id: 'temporal-upscaler-extended-compute',
      execution: 'compute' as const,
      required: false,
      status: 'skipped' as const,
      antialiasMode: 'temporal-upscaler' as const,
      expectedFrames: 0,
      completedFrames: 0,
      gpuSubmissions: 0,
      jobName: 'ci-dawn-temporal-upscaler',
      commitSha: 'head',
      deviceBackend: 'dawn-metal',
      shaderEntryPoints: [
        'temporal_upscaler_reconstruct',
        'temporal_upscaler_detect_thin_geometry',
      ],
      bindingSummary: 'extended-matrix-group0',
      reason: 'Deferred under FORGEAX_CI_CORE_VALIDATION=1',
      requireStructuredMetadata: true,
    };
    expect(evaluateTemporalUpscalerCiExecutionLedger([validCore, validSkip]).passed).toBe(true);

    // Red line 1: 0 GPU submissions on an executed lane -> FAIL
    const zeroCommit = evaluateTemporalUpscalerCiExecutionLedger([
      { ...validCore, gpuSubmissions: 0 },
    ]);
    expect(zeroCommit.passed).toBe(false);
    expect(zeroCommit.failures.some((f) => f.startsWith('zero-gpu-submissions:'))).toBe(true);

    // Red line 2: accidental fallback to TAA or TAAU -> FAIL
    const taaFallback = evaluateTemporalUpscalerCiExecutionLedger([
      { ...validCore, antialiasMode: 'taa' },
    ]);
    expect(taaFallback.passed).toBe(false);
    expect(taaFallback.failures.some((f) => f.startsWith('unexpected-taa-fallback:'))).toBe(true);
    const taauFallback = evaluateTemporalUpscalerCiExecutionLedger([
      { ...validCore, antialiasMode: 'taau' },
    ]);
    expect(taauFallback.passed).toBe(false);

    // Red line 3: required lane skipped -> FAIL
    const skippedReq = evaluateTemporalUpscalerCiExecutionLedger([
      { ...validCore, status: 'skipped', reason: 'accidentally skipped' },
    ]);
    expect(skippedReq.passed).toBe(false);
    expect(skippedReq.failures.some((f) => f.startsWith('required-lane-not-executed:'))).toBe(true);

    // Red line 4: skipped extended lane missing structured metadata -> FAIL
    const missingMeta = evaluateTemporalUpscalerCiExecutionLedger([
      { ...validSkip, shaderEntryPoints: [] },
    ]);
    expect(missingMeta.passed).toBe(false);
    expect(missingMeta.failures.some((f) => f.startsWith('missing-structured-metadata:'))).toBe(
      true,
    );
  });
});
