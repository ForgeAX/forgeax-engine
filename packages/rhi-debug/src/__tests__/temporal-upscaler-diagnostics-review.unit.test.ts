import { describe, expect, it } from 'vitest';
import {
  decodeTemporalUpscalerFeatureFlagsMask,
  decodeTemporalUpscalerParamsBuffer,
  evaluateTemporalUpscalerTrajectory,
  renderTemporalUpscalerDiagnosticViews,
  TEMPORAL_UPSCALER_DIAG_ENCODED_NO_BOUNDARY,
  TEMPORAL_UPSCALER_DIAG_IDENTITY_JACOBIAN,
  TEMPORAL_UPSCALER_DIAG_RF_FLAG_DISOCCLUDED,
  type TemporalUpscalerDecodedParams,
  type TemporalUpscalerFrameDiagnosticGrid,
  type TemporalUpscalerPixelTraceOutput,
  type TemporalUpscalerReplayedStageTexels,
  type TemporalUpscalerTrajectoryFrameInput,
  traceSinglePixelOnGrid,
  validateTemporalUpscalerTrajectoryCompleteness,
} from '../index';
import {
  buildPixelStage235Trace,
  decodeThinCoverageByte,
  decodeThinGeometryEncodedByte,
  decodeThinMaterialClassCode,
  decodeThinParamsBuffer,
  type TemporalUpscalerDecodedThinParams,
} from '../temporal-upscaler-diagnostics-stage235';

function makeStage(
  width: number,
  height: number,
  fill: (x: number, y: number) => readonly [number, number, number, number],
  unseeded = false,
  format = 'rgba16float',
  resourceId = 'tex-test',
): TemporalUpscalerReplayedStageTexels {
  const rgba = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const v = fill(x, y);
      const i = (y * width + x) * 4;
      rgba[i] = v[0];
      rgba[i + 1] = v[1];
      rgba[i + 2] = v[2];
      rgba[i + 3] = v[3];
    }
  }
  return {
    width,
    height,
    format,
    resourceId,
    textureLabel: 'test-stage',
    workIndex: 0,
    passLabel: 'temporal-upscaler-test',
    entryPoint: 'temporal_upscaler_reconstruct',
    binding: { group: 0, binding: 0 },
    unseeded,
    rgba,
  };
}

function makeBaseParams(
  overrides: Partial<TemporalUpscalerDecodedParams> = {},
): TemporalUpscalerDecodedParams {
  return {
    jitterUv: [0, 0],
    previousJitterUv: [0, 0],
    inputSize: [8, 8],
    previousInputSize: [8, 8],
    historyValid: true,
    analysisValid: true,
    frameIndex: 4,
    hasSecondary: false,
    hasCoverage: false,
    deltaSeconds: 1 / 60,
    outputSize: [16, 16],
    historyScale: 1,
    exposure: 1,
    previousExposure: 1,
    resurrectionAvailable: false,
    dilatedPrev: true,
    reprojectionFieldEnabled: true,
    thinGeometryEnabled: true,
    depthModel: [0, 0.01, 20, 1],
    ...overrides,
  };
}

function makeBaseGrid(
  overrides: Partial<TemporalUpscalerFrameDiagnosticGrid> = {},
): TemporalUpscalerFrameDiagnosticGrid {
  return {
    params: makeBaseParams(),
    model: {
      resources: [],
      unseededResources: [],
      passes: [],
      works: [],
    } as unknown as TemporalUpscalerFrameDiagnosticGrid['model'],
    unseededIds: new Set(),
    scene: makeStage(8, 8, () => [0.25, 0.5, 0.75, 1]),
    dilated: makeStage(8, 8, (x, y) => [0.02 * x, -0.125 * y, 2.0, 0]),
    dilateEdge: makeStage(8, 8, () => [0, 0, 1, 0]),
    reprojectionField: null,
    inputGcs: makeStage(8, 8, () => [0.2, 0.4, 0.6, 1]),
    historyGcs: makeStage(8, 8, () => [0.2, 0.4, 0.6, 1]),
    decimate: makeStage(8, 8, () => [1, 1, 1, 1]),
    decision: makeStage(8, 8, () => [1, 0, 0, 0]),
    moireHistory: makeStage(8, 8, () => [0.3, 0.5, 0.01, 0.5]),
    moireError: makeStage(8, 8, () => [0.02, 0.72, 0, 0]),
    thinGeometry: null,
    spatial: makeStage(8, 8, () => [0.5, 0.5, 0, 1]),
    previousColor: makeStage(16, 16, () => [0.2, 0.4, 0.6, 1]),
    previousMetadata: makeStage(16, 16, () => [0.75, 0, 0, 0]),
    resurrectedColor: null,
    resurrectedMetadata: null,
    colorOutput: makeStage(
      16,
      16,
      () => [0.22, 0.45, 0.68, 1],
      false,
      'rgba16float',
      'tex-color-out',
    ),
    metadataOutput: makeStage(16, 16, () => [0.8, 0, 0, 0], false, 'rgba8unorm', 'tex-meta-out'),
    resolvedOutput: null,
    ...overrides,
  };
}

describe('TemporalUpscaler diagnostics review regressions', () => {
  it('P0-3 marks missing history textures as provenance missing/null when historyValid is true', () => {
    const grid = makeBaseGrid({
      previousColor: null,
      previousMetadata: null,
    });
    const rec = traceSinglePixelOnGrid(grid, undefined, 5, 'primary', 6, 6);
    expect(rec.attributionLimited).toBe(true);
    expect(rec.historySource.kind).toBe('missing-history');
    expect(rec.firstDeviation.step).toBe('history-missing-unseeded');
    expect(rec.finalBlend.rawHistoryColor).toMatchObject({ provenance: 'missing', value: null });
    expect(rec.finalBlend.clampedHistoryColor).toMatchObject({
      provenance: 'missing',
      value: null,
    });
    expect(rec.finalBlend.blendedHistoryColor).toMatchObject({
      provenance: 'missing',
      value: null,
    });
    expect(rec.finalBlend.normalizedHistoryWeight).toMatchObject({
      provenance: 'missing',
      value: null,
    });
    expect(rec.finalBlend.normalizedCurrentWeight).toMatchObject({
      provenance: 'missing',
      value: null,
    });
    expect(rec.accumulation.accumulatedSamples).toMatchObject({
      provenance: 'missing',
      value: null,
    });
  });

  it('P1-1 derives bilateral 2x2 Jacobian (including purely vertical [0,0,0,-1]) and reads thinGeometryRelaxation from moireError.g', () => {
    // Purely vertical velocity gradient: vx = 0, vy = -1 px per input texel (-1/8 UV per step -> jS.y = -1.0)
    const grid = makeBaseGrid({
      dilated: makeStage(8, 8, (_x, y) => [0, (-1 / 8) * y, 2.0, 0]),
    });
    const rec = traceSinglePixelOnGrid(grid, undefined, 4, 'primary', 8, 8);
    expect(rec.velocity.jacobianProvenance).toBe('derived');
    expect(rec.velocity.jacobian2x2).not.toBeNull();
    expect(rec.velocity.jacobian2x2?.[0]).toBeCloseTo(0, 5);
    expect(rec.velocity.jacobian2x2?.[1]).toBeCloseTo(0, 5);
    expect(rec.velocity.jacobian2x2?.[2]).toBeCloseTo(0, 5);
    expect(rec.velocity.jacobian2x2?.[3]).toBeCloseTo(-1, 5);
    expect(rec.antiFlicker.thinGeometryRelaxation).toBeCloseTo(0.72, 5);
  });

  it('P1-5 samples colorOutput at history-space (histX, histY) when historyScale === 2 and resolvedOutput is null', () => {
    const colorOutput = makeStage(32, 32, (hx, hy) =>
      hx === 20 && hy === 12 ? [0.91, 0.33, 0.17, 1] : [0.01, 0.02, 0.03, 1],
    );
    const grid = makeBaseGrid({
      params: makeBaseParams({ historyScale: 2 }),
      previousColor: makeStage(32, 32, () => [0.5, 0.5, 0.5, 1]),
      previousMetadata: makeStage(32, 32, () => [0.5, 0, 0, 0]),
      colorOutput,
      resolvedOutput: null,
    });
    // Output pixel (10, 6) maps to history pixel floor(((10+0.5)*32)/16) = 21, floor(((6+0.5)*32)/16) = 13 -> check (10, 6) vs (20, 12)
    const colorOutput2 = makeStage(32, 32, (hx, hy) =>
      hx === 21 && hy === 13 ? [0.91, 0.33, 0.17, 1] : [0.01, 0.02, 0.03, 1],
    );
    const rec = traceSinglePixelOnGrid(
      { ...grid, colorOutput: colorOutput2 },
      undefined,
      4,
      'primary',
      10,
      6,
    );
    expect(rec.finalBlend.finalOutputColor.value?.[0]).toBeCloseTo(0.91, 4);
    expect(rec.finalBlend.finalOutputColor.value?.[1]).toBeCloseTo(0.33, 4);
    expect(rec.finalBlend.finalOutputColor.value?.[2]).toBeCloseTo(0.17, 4);
  });

  it('P2-2 & P2-3 validates non-zero-based contiguous submittedFrame windows and escapes HTML entities in visualization', () => {
    const frames: TemporalUpscalerTrajectoryFrameInput[] = [100, 101, 102].map((sf, idx) => ({
      submittedFrame: sf,
      deltaSeconds: 1 / 60,
      phase: 'constant-velocity',
      antialiasMode: 'temporal-upscaler',
      renderScale: 0.5,
      inputWidth: 2,
      inputHeight: 2,
      outputWidth: 4,
      outputHeight: 4,
      jitterPixels: [0, 0],
      seed: 1,
      channels: 4,
      outputLinear: new Float32Array(4 * 4 * 4).fill(idx === 0 ? 0.9 : 0.2),
      referenceLinear: new Float32Array(4 * 4 * 4).fill(0.2),
      disoccludedMask: new Uint8Array(16).fill(idx === 0 ? 1 : 0),
      oldForegroundRgb: new Float32Array(16 * 3).fill(1.0),
    }));
    const val = validateTemporalUpscalerTrajectoryCompleteness(frames, 3, true);
    expect(val.valid).toBe(true);
    const rep = evaluateTemporalUpscalerTrajectory(frames);
    expect(rep.ghosting.recovered).toBe(true);
    expect(rep.worstRegions[0]?.recoveryFrame).toBe(101);

    const grid = makeBaseGrid();
    const center = traceSinglePixelOnGrid(grid, undefined, 100, `v<1>&"x'`, 2, 2);
    const fakeTrace: TemporalUpscalerPixelTraceOutput = {
      kind: 'temporal-upscaler-pixel-trace',
      backend: 'dawn-webgpu',
      runId: 'run<script>alert(1)</script>',
      view: `v<1>&"x'`,
      submittedFrame: 100,
      outputXY: [2, 2],
      failureCode: 'none',
      replayCommand: 'forgeax rhi temporalUpscaler --run "a&b<c>"',
      viewLink: 'forgeax://temporalUpscaler?x=1&y=<2>',
      center,
      patch: [center],
      surfaceTrack: [],
    };
    const vis = renderTemporalUpscalerDiagnosticViews(grid, undefined, fakeTrace, [
      'reference-diff',
    ]);
    expect(vis.html).not.toContain('<script>');
    expect(vis.html).toContain('run&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(vis.html).toContain('a&amp;b&lt;c&gt;');
    expect(vis.html).toContain('v&lt;1&gt;&amp;&quot;x&#39;');
  });

  it('23.1 decodes packed feature-flags mask (0/1/10/11) and exposes unified analyze/reconstruct addressing & valid rects', () => {
    expect(decodeTemporalUpscalerFeatureFlagsMask(10)).toEqual({
      rawMask: 10,
      inputDilatedPrev: false,
      reprojectionFieldEnabled: true,
      thinGeometryEnabled: false,
      pixelAnimationClampEnabled: true,
    });
    expect(decodeTemporalUpscalerFeatureFlagsMask(11)).toEqual({
      rawMask: 11,
      inputDilatedPrev: true,
      reprojectionFieldEnabled: true,
      thinGeometryEnabled: false,
      pixelAnimationClampEnabled: true,
    });

    const rawBytes = new Uint8Array(336);
    const f32 = new Float32Array(rawBytes.buffer);
    const u32 = new Uint32Array(rawBytes.buffer);
    f32.set([0, 0, 0.125, -0.0625, 32, 8, 32, 8]);
    u32[8] = 1;
    u32[9] = 1;
    u32[10] = 4;
    u32[11] = 1; // hasSecondary
    f32[14] = 64;
    f32[15] = 16;
    f32[19] = 1;
    f32[22] = 1;
    f32[23] = 1;
    u32[78] = 10;
    f32[80] = 1;
    const params10 = decodeTemporalUpscalerParamsBuffer(rawBytes);
    expect(params10.featureFlagsMask).toBe(10);
    expect(params10.dilatedPrev).toBe(false);
    expect(params10.reprojectionFieldEnabled).toBe(true);
    expect(params10.thinGeometryEnabled).toBe(false);
    expect(params10.pixelAnimationClampEnabled).toBe(true);

    const grid10 = makeBaseGrid({
      params: params10,
      scene: makeStage(32, 8, () => [0.2, 0.2, 0.2, 1]),
      dilated: makeStage(32, 8, () => [-3 / 512, 0, 2.0, 0]),
      dilateEdge: makeStage(32, 8, () => [1, 0, 0, 0]),
      historyGcs: makeStage(32, 8, () => [0.5, 0.5, 0.5, 1]),
      decision: makeStage(32, 8, () => [1, 1, 0, 0]),
      moireHistory: makeStage(32, 8, () => [0.3, 0.5, 0.01, 0.5]),
      moireError: makeStage(32, 8, () => [0.01, 0, 0, 0]),
      spatial: makeStage(32, 8, () => [0, 0, 0, 0]),
      previousTemporal: makeStage(64, 16, () => [-3 / 512, 0, 2.0, 0]),
      previousGuide: makeStage(64, 16, () => [0.5, 0.5, 0.5, 0.5]),
      previousMoire: makeStage(64, 16, () => [0.5, 0.5, 0, 0]),
      previousColor: makeStage(64, 16, () => [0.5, 0.5, 0.5, 1]),
      previousMetadata: makeStage(64, 16, () => [0.8, 0, 0, 1]),
      colorOutput: makeStage(
        64,
        16,
        () => [0.5, 0.5, 0.5, 1],
        false,
        'rgba16float',
        'tex-color-out',
      ),
      metadataOutput: makeStage(64, 16, () => [0.85, 0, 0, 1], false, 'rgba8unorm', 'tex-meta-out'),
    });
    const rec10 = traceSinglePixelOnGrid(grid10, undefined, 4, 'primary', 25, 8);
    expect(rec10.addressing.rawFeatureFlagsMask).toBe(10);
    expect(rec10.addressing.appliedPreviousJitterUv).toEqual([0, 0]);
    expect(rec10.addressing.validRects.previousTemporal).toEqual([0, 0, 64, 16]);
    expect(rec10.addressing.analyzeStage.nearestXY[0]).toBe(25);
    expect(rec10.addressing.reconstructStage.nearestXY[0]).toBe(25);
    expect(rec10.addressing.analyzeStage.historyAccepted).toBe(true);
    expect(rec10.addressing.analyzeStage.historyAcceptedProvenance).toBe('measured');
    expect(rec10.addressing.reconstructStage.parallaxAccepted).toBe(true);
    expect(rec10.addressing.reconstructStage.parallaxAcceptedProvenance).toBe('derived');
    // Without previousCommittedProducer evidence, layout contract must return null rather than false-green.
    expect(rec10.addressing.bitMatch).toEqual({
      layoutBitMatchesSecondaryCoverageContract: null,
      previousTemporalPhysicalCoversValidRect: true,
      analyzeAndReconstructShareLayoutDomain: null,
    });

    const rec10Verified = traceSinglePixelOnGrid(
      {
        ...grid10,
        previousCommittedProducer: { leanTemporal: false, hasSecondaryOrCoverage: true },
      },
      undefined,
      4,
      'primary',
      25,
      8,
    );
    expect(rec10Verified.addressing.bitMatch.layoutBitMatchesSecondaryCoverageContract).toBe(true);
  });

  it('uses spatial AA at an unfilled disocclusion while keeping the independent history test', () => {
    const words = new Uint32Array(8 * 8 * 4);
    const grid = makeBaseGrid({
      dilated: makeStage(8, 8, () => [0, 0, 1, 0]),
      previousTemporal: makeStage(8, 8, () => [0, 0, 1, 0]),
      spatial: makeStage(8, 8, () => [0, 15 / 255, 0, 0]),
      decision: makeStage(8, 8, () => [1, 0, 1, 1 / 255]),
      stage232: {
        atomicPathActive: true,
        atomicInputExtent: [8, 8],
        prevAtomicsByteLength: null,
        prevAtomicsWords: null,
        dilateReprojectionFieldWords: null,
        consumedReprojectionFieldWords: words,
        analyzeParams: null,
        analyzePrevTemporalResourceId: null,
        reconstructPrevTemporalResourceId: null,
        reprojectionFieldStage: null,
      },
    });
    const trace = (flags: number) => {
      // Orthographic view depth 1 at far plane 20.
      words.set(
        [
          0,
          TEMPORAL_UPSCALER_DIAG_IDENTITY_JACOBIAN,
          TEMPORAL_UPSCALER_DIAG_ENCODED_NO_BOUNDARY | flags,
          Math.round(0.95 * 65535),
        ],
        (2 * 8 + 2) * 4,
      );
      return traceSinglePixelOnGrid(grid, undefined, 4, 'primary', 4, 4);
    };
    const visible = trace(0);
    const uncovered = trace(TEMPORAL_UPSCALER_DIAG_RF_FLAG_DISOCCLUDED);
    expect(visible.addressing.reconstructStage.parallaxAccepted).toBe(true);
    expect(uncovered.addressing.reconstructStage.parallaxAccepted).toBe(true);
    expect(visible.landing.dInputKO).toEqual([-0.25, -0.25]);
    expect(uncovered.landing.dInputKO).toEqual([-0.25, 0.25]);
  });

  it('23.3 Part 0.2 separates measured vs derived vs missing across 4 diagnostic traces and exposes Stage 23.3 fields', () => {
    // 1. Only-analyze hit without GPU reconstruct output -> reconstruct parallax is missing/null (never fake measured or backfilled from historyGcs.a)
    const noReconGrid = makeBaseGrid({
      historyGcs: makeStage(8, 8, () => [0.2, 0.4, 0.6, 1]),
      previousTemporal: makeStage(8, 8, () => [0, 0, Math.log2(3), 0]),
      colorOutput: null,
      metadataOutput: null,
      resolvedOutput: null,
    });
    const noReconRec = traceSinglePixelOnGrid(noReconGrid, undefined, 4, 'primary', 4, 4);
    expect(noReconRec.addressing.analyzeStage).toMatchObject({
      historyAccepted: true,
      historyAcceptedProvenance: 'measured',
    });
    expect(noReconRec.addressing.reconstructStage).toMatchObject({
      parallaxAccepted: null,
      parallaxAcceptedProvenance: 'missing',
    });
    expect(noReconRec.attributionLimited).toBe(true);
    expect(noReconRec.attributionLimitedStep).toBe('reconstruct-parallax-evidence-missing');

    // Only-analyze hit with reconstruct output present -> analyze measured true, reconstruct CPU-derived false
    const onlyAnalyzeGrid = makeBaseGrid({
      dilated: makeStage(8, 8, () => [0, 0, Math.log2(2), 0]),
      historyGcs: makeStage(8, 8, () => [0.2, 0.4, 0.6, 1]),
      previousTemporal: makeStage(8, 8, () => [0.5, 0, Math.log2(10), 0]),
    });
    const onlyAnalyzeRec = traceSinglePixelOnGrid(onlyAnalyzeGrid, undefined, 4, 'primary', 4, 4);
    expect(onlyAnalyzeRec.addressing.analyzeStage).toMatchObject({
      historyAccepted: true,
      historyAcceptedProvenance: 'measured',
    });
    expect(onlyAnalyzeRec.addressing.reconstructStage).toMatchObject({
      parallaxAccepted: false,
      parallaxAcceptedProvenance: 'derived',
    });

    // 2. Only-reconstruct hit (analyze rejected alpha=0, reconstruct accepted: derived vs GPU-atlas measured)
    const onlyReconGrid = makeBaseGrid({
      dilated: makeStage(8, 8, () => [0, 0, Math.log2(2), 0]),
      historyGcs: makeStage(8, 8, () => [0.2, 0.4, 0.6, 0]),
      previousTemporal: makeStage(8, 8, () => [0, 0, Math.log2(2), 0]),
    });
    const onlyReconDerived = traceSinglePixelOnGrid(onlyReconGrid, undefined, 4, 'primary', 4, 4);
    expect(onlyReconDerived.addressing.analyzeStage.historyAccepted).toBe(false);
    expect(onlyReconDerived.addressing.reconstructStage).toMatchObject({
      parallaxAccepted: true,
      parallaxAcceptedProvenance: 'derived',
    });
    const onlyReconMeasured = traceSinglePixelOnGrid(
      onlyReconGrid,
      {
        submittedFrame: 4,
        deltaSeconds: 1 / 60,
        phase: 'constant-velocity',
        antialiasMode: 'temporal-upscaler',
        renderScale: 0.5,
        inputWidth: 8,
        inputHeight: 8,
        outputWidth: 16,
        outputHeight: 16,
        jitterPixels: [0, 0],
        seed: 1,
        channels: 4,
        outputLinear: new Float32Array(16 * 16 * 4),
        referenceLinear: new Float32Array(16 * 16 * 4),
        measuredBlend: {
          width: 16,
          height: 16,
          pixels: {
            '4,4': {
              currentFilteredRgb: [0.25, 0.5, 0.75],
              rawHistoryRgb: [0.2, 0.4, 0.6],
              clampedHistoryRgb: [0.2, 0.4, 0.6],
              blendedHistoryRgb: [0.2, 0.4, 0.6],
              normalizedHistoryWeight: 0.9,
              normalizedCurrentWeight: 0.1,
              finalOutputRgb: [0.21, 0.41, 0.61],
              disoccluded: false,
              resurrected: false,
            },
          },
        },
      },
      4,
      'primary',
      4,
      4,
    );
    expect(onlyReconMeasured.addressing.reconstructStage).toMatchObject({
      parallaxAccepted: true,
      parallaxAcceptedProvenance: 'measured',
    });

    // 3. Strip-history trace
    const strippedRec = traceSinglePixelOnGrid(
      onlyReconGrid,
      {
        submittedFrame: 4,
        deltaSeconds: 1 / 60,
        phase: 'constant-velocity',
        antialiasMode: 'temporal-upscaler',
        renderScale: 0.5,
        inputWidth: 8,
        inputHeight: 8,
        outputWidth: 16,
        outputHeight: 16,
        jitterPixels: [0, 0],
        seed: 1,
        channels: 4,
        outputLinear: new Float32Array(16 * 16 * 4),
        referenceLinear: new Float32Array(16 * 16 * 4),
        historyStripped: true,
      },
      4,
      'primary',
      4,
      4,
    );
    expect(strippedRec.firstDeviation.step).toBe('history-missing-unseeded');
    expect(strippedRec.stage233?.pixelWinner).toBe('missing');

    // 4. Tamper-reconstruct-only trace (lfr=1, disableClamp=0, zero motion, clean history, tampered colorOutput)
    const refBuf = new Float32Array(16 * 16 * 4);
    const outBuf = new Float32Array(16 * 16 * 4);
    for (let i = 0; i < 16 * 16; i++) {
      refBuf[i * 4] = 0.25;
      refBuf[i * 4 + 1] = 0.5;
      refBuf[i * 4 + 2] = 0.75;
      refBuf[i * 4 + 3] = 1;
      outBuf[i * 4] = 0.95;
      outBuf[i * 4 + 1] = 0.05;
      outBuf[i * 4 + 2] = 0.05;
      outBuf[i * 4 + 3] = 1;
    }
    const tamperedGrid = makeBaseGrid({
      dilated: makeStage(8, 8, () => [0, 0, Math.log2(2), 0]),
      decision: makeStage(8, 8, () => [1, 0, 0, 2 / 255]),
      decimate: makeStage(8, 8, () => [1, 1, 4 / 255, 1]),
      moireError: makeStage(8, 8, () => [0, 0, 0, 0]),
      previousTemporal: makeStage(8, 8, () => [0, 0, Math.log2(2), 0]),
      resurrectedColor: makeStage(16, 16, () => [0.25, 0.5, 0.75, 1]),
      resurrectedMetadata: makeStage(16, 16, () => [0.9, 0, 0, 1]),
      colorOutput: makeStage(16, 16, () => [0.95, 0.05, 0.05, 1]),
      params: makeBaseParams({
        resurrectionAvailable: true,
        pixelAnimationClampEnabled: true,
        prevPreExposureRatio: 2.0,
        resurrectionPreExposureRatio: 4.0,
        translucencyFlags: 1,
        translucencyValidRect: [0, 0, 8, 8],
      }),
      stage233: {
        snapshot: { activeSourceSlot: 1, snapshotAgeFrames: 31, snapshotStoredAtFrame: 0 },
      },
    });
    const tamperedRec = traceSinglePixelOnGrid(
      tamperedGrid,
      {
        submittedFrame: 31,
        deltaSeconds: 1 / 60,
        phase: 'constant-velocity',
        antialiasMode: 'temporal-upscaler',
        renderScale: 0.5,
        inputWidth: 8,
        inputHeight: 8,
        outputWidth: 16,
        outputHeight: 16,
        jitterPixels: [0, 0],
        seed: 1,
        channels: 4,
        outputLinear: outBuf,
        referenceLinear: refBuf,
      },
      31,
      'primary',
      4,
      4,
    );
    expect(tamperedRec.firstDeviation.step).toBe('final-history-blend');
    expect(tamperedRec.stage233).toMatchObject({
      candidateTileTriggered: true,
      pixelWinner: 'resurrection',
      resurrectionDecisionBit: true,
      projectionUsed: 'resurrection-clip',
      sampledColorSource: 'resurrected-color',
      snapshotSlotIndex: 1,
      snapshotAgeFrames: 31,
      prevPreExposureRatio: 2.0,
      resurrectionPreExposureRatio: 4.0,
      pixelAnimationActive: true,
      pixelAnimationSource: 'decimate-mask-bit',
      translucencyInputState: 'separate-translucency-composed',
    });
  });

  it('Stage 23.4 + Review 23.3 0.1 exposes trace.stage234 (r=2 quota, HDR share != h, 8-bit upward validity) and preserves valid motion when +4 animation bit is set', () => {
    // 1. Valid motion with +4 animation bit (w = 4.25) vs invalid motion with +4 animation bit (w = 6.25)
    const gridValidAnim = makeBaseGrid({
      dilated: makeStage(8, 8, () => [0.05, 0.0, Math.log2(2), 4.25]),
      previousTemporal: makeStage(8, 8, () => [0.05, 0.0, Math.log2(2), 4.25]),
      decision: makeStage(8, 8, () => [1, 1, 0, 0]),
      colorOutput: null,
      previousColor: makeStage(32, 32, () => [0.2, 0.2, 0.2, 1]),
      previousMetadata: makeStage(32, 32, () => [0.25, 0, 0, 0]),
      metadataOutput: makeStage(
        32,
        32,
        () => [112 / 255, 0, 0, 0],
        false,
        'rgba8unorm',
        'tex-meta-out',
      ),
      scene: makeStage(8, 8, () => [40.0, 40.0, 40.0, 1]),
      params: makeBaseParams({
        inputSize: [8, 8],
        outputSize: [16, 16],
        historyScale: 2,
        updateQuality: 'epic',
        spatialAaQuality: 1,
        maxSampleCount: 16,
      }),
    });
    const recValid = traceSinglePixelOnGrid(gridValidAnim, undefined, 4, 'primary', 4, 4);
    expect(recValid.validityAndRejection.reactive).toBeCloseTo(0.25, 5);
    expect(recValid.validityAndRejection.disoccluded).toBe(false);
    expect(recValid.stage234).toBeDefined();
    expect(recValid.stage234).toMatchObject({
      actualHistoryRatio: 2,
      inputResolutionFraction: 0.5,
      sampleQuotaN: 4,
      hysteresisH: 0.25,
      velocityClampAmplitude: 0,
      invVelocityThreshold: 0.5,
      rejectionFactor: 0.875,
      updateQuality: 'epic',
      samplePattern: 'plus-move-far',
      spatialAaQuality: 1,
      spatialAaIterations: 3,
      quantized8BitValidityByte: 112,
    });
    expect(recValid.validityAndRejection.disableHistoryClamp).toBe(0);
    expect(recValid.stage234?.theoricRejectionBlend).toBeCloseTo(1 / 65, 8);
    expect(recValid.stage234?.hdrNormalizedCurrentShare).not.toBeNull();

    // Without +4 animation bit (w = 0.25) and decision.g = 1, disableHistoryClamp stays 1 so HDR weight
    // depresses linear-40 scene against 0.2 history well below h = 0.25 (~0.0127):
    const gridHdrNoAnim = makeBaseGrid({
      ...gridValidAnim,
      dilated: makeStage(8, 8, () => [0.05, 0.0, Math.log2(2), 0.25]),
      previousTemporal: makeStage(8, 8, () => [0.05, 0.0, Math.log2(2), 0.25]),
    });
    const recHdrNoAnim = traceSinglePixelOnGrid(gridHdrNoAnim, undefined, 4, 'primary', 4, 4);
    expect(recHdrNoAnim.validityAndRejection.disableHistoryClamp).toBe(1);
    expect(recHdrNoAnim.stage234?.hdrNormalizedCurrentShare as number).toBeLessThan(0.05);

    const gridInvalidAnim = makeBaseGrid({
      dilated: makeStage(8, 8, () => [0.05, 0.0, Math.log2(2), 6.25]),
      previousTemporal: makeStage(8, 8, () => [0.05, 0.0, Math.log2(2), 0.25]),
    });
    const recInvalid = traceSinglePixelOnGrid(gridInvalidAnim, undefined, 4, 'primary', 4, 4);
    expect(recInvalid.validityAndRejection.reactive).toBeCloseTo(0.25, 5);
    expect(recInvalid.validityAndRejection.disoccluded).toBe(true);
  });

  it('Stage 23.5: decodes material class codes, velocity-reprojected previous coverage landing points, actual thinParams bit layouts, R vs G separation, and strict per-field missing provenance', () => {
    expect(decodeThinMaterialClassCode(0)).toBe('none');
    expect(decodeThinMaterialClassCode(1)).toBe('unlit');
    expect(decodeThinMaterialClassCode(2)).toBe('regular-lit');
    expect(decodeThinMaterialClassCode(3)).toBe('two-sided-foliage');
    expect(decodeThinMaterialClassCode(4)).toBe('hair');
    expect(decodeThinMaterialClassCode(5)).toBe('unclassified-custom');
    expect(decodeThinMaterialClassCode(99)).toBe('missing');

    const decThin = decodeThinGeometryEncodedByte((76 << 1) | 1);
    expect(decThin.weight).toBeCloseTo(76 / 127, 6);
    expect(decThin.isClusterHoleRegion).toBe(true);

    // Both intensity line & translucency bit active (6-bit coverage >> 2, bit0 = line, bit1 = translucency):
    const decBoth = decodeThinCoverageByte((32 << 2) | 2 | 1, true, true);
    expect(decBoth.coverage).toBeCloseTo(32 / 63, 6);
    expect(decBoth.highContrastLine).toBe(true);
    expect(decBoth.hadTranslucency).toBe(true);

    const makeThinParams = (
      overrides: Partial<TemporalUpscalerDecodedThinParams> = {},
    ): TemporalUpscalerDecodedThinParams => {
      const buf = new Uint8Array(96);
      const u32 = new Uint32Array(buf.buffer);
      const f32 = new Float32Array(buf.buffer);
      u32[0] = 32;
      u32[1] = 32;
      u32[2] = 32;
      u32[3] = 32;
      u32[4] = 0;
      u32[6] = 1 | 2 | 4 | 8 | 16 | 32 | 64;
      f32[12] = 0.037;
      f32[13] = 0.3;
      f32[14] = 0.6;
      f32[15] = 200;
      f32[18] = 0.6;
      f32[19] = 1.0;
      const base = decodeThinParamsBuffer(buf, true);
      if (!base) throw new Error('expected decoded thinParams');
      return { ...base, ...overrides };
    };

    // Disabled thinGeometry reports feature-disabled state and provenance 'missing' when no clamp stages are captured:
    const baseGrid = makeBaseGrid({});
    const disabledTrace = buildPixelStage235Trace({
      params: { ...baseGrid.params, thinGeometryEnabled: false },
      inPxX: 4,
      inPxY: 4,
    });
    expect(disabledTrace.thinGeometryActive).toBe(false);
    expect(disabledTrace.thinGeometryState).toBe('feature-disabled');
    expect(disabledTrace.provenance).toBe('missing');
    expect(disabledTrace.historyRelaxationWeight).toBe(0);

    // Moving pixel reprojection: (19, 16) with dx = (255 / 2048) maps to (15, 16) where previousCoverage = 252, while (19, 16) is 0:
    const dx = 255 / 2048;
    const prevStage = makeStage(32, 32, (x, y) =>
      x === 15 && y === 16 ? [252 / 255, 0, 0, 1] : [0, 0, 0, 1],
    );
    const activeTrace = buildPixelStage235Trace({
      params: { ...baseGrid.params, thinGeometryEnabled: true, translucencyFlags: 1 },
      thinParams: makeThinParams(),
      inPxX: 19,
      inPxY: 16,
      dilatedStage: makeStage(32, 32, () => [dx, 0, 0.5, 1]),
      decimateStage: makeStage(32, 32, () => [0, 0, 0, 0]),
      currentCoverageStage: makeStage(32, 32, () => [1.0, 3 / 255, 0, 1]),
      previousCoverageStage: prevStage,
      // R packs 6-bit coverage 20 (20/63 = 0.3174603) + transBit (2), while G auxiliary holds 0.91:
      historyCoverageOutputStage: makeStage(32, 32, () => [((20 << 2) | 2) / 255, 0.91, 1, 0]),
      thinGeometryStage: makeStage(32, 32, () => [((64 << 1) | 1) / 255, 1, 3 / 255, 0]),
      clampEnergyStage: makeStage(32, 32, () => [0.12, 0.12, 0.12, 0.75]),
      clampDeltaStage: makeStage(32, 32, () => [0.48, 0.48, 0.48, 1.0]),
    });
    expect(activeTrace.provenance).toBe('measured');
    expect(activeTrace.thinGeometryState).toBe('active-measured');
    expect(activeTrace.previousCoverageSamplePx).toEqual([15, 16]);
    expect(activeTrace.previousCoverageOffScreen).toBe(false);
    expect(activeTrace.fieldProvenance.previousCoverageLanding).toBe('derived');
    expect(activeTrace.fieldProvenance.previousCoverage).toBe('measured');
    expect(activeTrace.previousCoverageRawByte).toBe(252);
    expect(activeTrace.previousCoverageDecoded).toBeCloseTo(1.0, 6);
    // R vs G separation: updatedHistoryCoverage is decoded from packed R (20/63), NOT G (0.91):
    expect(activeTrace.updatedHistoryCoverageRawByte).toBe((20 << 2) | 2);
    expect(activeTrace.updatedHistoryCoverage).toBeCloseTo(20 / 63, 6);
    expect(activeTrace.auxiliaryUnpackedCoverageG).toBeCloseTo(0.91, 5);
    expect(activeTrace.hadTranslucencyBit).toBe(true);
    expect(activeTrace.highContrastLineBit).toBe(false);
    expect(activeTrace.historyRelaxationWeight).toBeCloseTo(64 / 127, 5);
    expect(activeTrace.relaxationAboveGate).toBe(true);
    expect(activeTrace.isClusterHoleRegion).toBe(true);

    // DRS reprojection: current 32x32 -> previous 48x48 maps uv=(16.5/32)=0.515625 with dx=0 to floor(0.515625*48)=24:
    const drsPrev = makeStage(64, 64, (x, y) =>
      x === 24 && y === 24 ? [254 / 255, 0, 0, 1] : [0, 0, 0, 1],
    );
    const drsTrace = buildPixelStage235Trace({
      params: { ...baseGrid.params, thinGeometryEnabled: true },
      thinParams: makeThinParams({
        prevInputWidth: 48,
        prevInputHeight: 48,
        prevUseIntensityLine: true,
        prevUseTranslucencyBit: false,
      }),
      inPxX: 16,
      inPxY: 16,
      dilatedStage: makeStage(32, 32, () => [0, 0, 0.5, 1]),
      decimateStage: makeStage(32, 32, () => [0, 0, 0, 0]),
      currentCoverageStage: makeStage(32, 32, () => [1, 3 / 255, 0, 1]),
      previousCoverageStage: drsPrev,
      historyCoverageOutputStage: makeStage(32, 32, () => [252 / 255, 1, 1, 0]),
      thinGeometryStage: makeStage(32, 32, () => [(76 << 1) / 255, 1, 3 / 255, 0]),
      clampEnergyStage: makeStage(32, 32, () => [0.1, 0.1, 0.1, 0.5]),
      clampDeltaStage: makeStage(32, 32, () => [0.2, 0.2, 0.2, 1.0]),
    });
    expect(drsTrace.previousCoverageSamplePx).toEqual([24, 24]);
    expect(drsTrace.previousCoverageRawByte).toBe(254);
    expect(drsTrace.previousCoverageDecoded).toBeCloseTo(127 / 127, 6);

    // strongNoLine (minKeepLineContrast = 0, useIntensityLine = false, useTranslucencyBit = true): raw byte 1 = translucency only:
    const noLineTrace = buildPixelStage235Trace({
      params: { ...baseGrid.params, thinGeometryEnabled: true },
      thinParams: makeThinParams({
        useIntensityLine: false,
        useTranslucencyBit: true,
        coverageBitWidth: 7,
      }),
      inPxX: 16,
      inPxY: 16,
      dilatedStage: makeStage(32, 32, () => [0, 0, 0.5, 1]),
      decimateStage: makeStage(32, 32, () => [0, 0, 0, 0]),
      currentCoverageStage: makeStage(32, 32, () => [1, 3 / 255, 0, 1]),
      previousCoverageStage: makeStage(32, 32, () => [254 / 255, 0, 0, 1]),
      historyCoverageOutputStage: makeStage(32, 32, () => [1 / 255, 0, 1, 0]),
      thinGeometryStage: makeStage(32, 32, () => [0, 1, 3 / 255, 0]),
      clampEnergyStage: makeStage(32, 32, () => [0.1, 0.1, 0.1, 0.5]),
      clampDeltaStage: makeStage(32, 32, () => [0.2, 0.2, 0.2, 1.0]),
    });
    expect(noLineTrace.updatedHistoryCoverageRawByte).toBe(1);
    expect(noLineTrace.updatedHistoryCoverage).toBe(0);
    expect(noLineTrace.hadTranslucencyBit).toBe(true);
    expect(noLineTrace.highContrastLineBit).toBe(false);

    // Missing thinGeometryStage (or unseeded / out-of-bounds) NEVER substitutes moireError or 0/false:
    const strippedThin = buildPixelStage235Trace({
      params: { ...baseGrid.params, thinGeometryEnabled: true },
      thinParams: makeThinParams(),
      inPxX: 16,
      inPxY: 16,
      dilatedStage: makeStage(32, 32, () => [0, 0, 0.5, 1]),
      decimateStage: makeStage(32, 32, () => [0, 0, 0, 0]),
      currentCoverageStage: makeStage(32, 32, () => [1, 3 / 255, 0, 1]),
      previousCoverageStage: makeStage(32, 32, () => [252 / 255, 0, 0, 1]),
      historyCoverageOutputStage: makeStage(32, 32, () => [252 / 255, 1, 1, 0]),
      thinGeometryStage: null,
      clampEnergyStage: makeStage(32, 32, () => [0.1, 0.1, 0.1, 0.5]),
      clampDeltaStage: makeStage(32, 32, () => [0.2, 0.2, 0.2, 1.0]),
    });
    expect(strippedThin.thinGeometryState).toBe('active-evidence-missing');
    expect(strippedThin.historyRelaxationWeight).toBeNull();
    expect(strippedThin.relaxationAboveGate).toBeNull();
    expect(strippedThin.isClusterHoleRegion).toBeNull();
    expect(strippedThin.fieldProvenance.thinGeometry).toBe('missing');
    expect(strippedThin.provenance).toBe('missing');

    // Out-of-bounds coordinate & unseeded previousCoverage return null + missing without clamping:
    const oobTrace = buildPixelStage235Trace({
      params: { ...baseGrid.params, thinGeometryEnabled: true },
      thinParams: makeThinParams(),
      inPxX: 40,
      inPxY: 16,
      dilatedStage: makeStage(32, 32, () => [0, 0, 0.5, 1]),
      decimateStage: makeStage(32, 32, () => [0, 0, 0, 0]),
      currentCoverageStage: makeStage(32, 32, () => [1, 3 / 255, 0, 1]),
      previousCoverageStage: makeStage(32, 32, () => [252 / 255, 0, 0, 1], true),
      historyCoverageOutputStage: makeStage(32, 32, () => [252 / 255, 1, 1, 0]),
      thinGeometryStage: makeStage(32, 32, () => [200 / 255, 1, 3 / 255, 0]),
    });
    expect(oobTrace.materialClassCode).toBeNull();
    expect(oobTrace.previousCoverageSamplePx).toBeNull();
    expect(oobTrace.previousCoverageRawByte).toBeNull();
    expect(oobTrace.historyRelaxationWeight).toBeNull();
    expect(oobTrace.provenance).toBe('missing');
  });
});

describe('Review 23.4 Part 0.2: strict metadataOutput verification & missing-on-contradiction contract', () => {
  it('rejects float half-color impostors, mismatched extents, aliased resourceIds, out-of-bounds pixels, and missing bindings as missing rather than measured or derived', () => {
    const baseValid = makeBaseGrid({
      colorOutput: makeStage(
        32,
        32,
        () => [0.4, 0.4, 0.4, 1],
        false,
        'rgba16float',
        'tex-hist-color',
      ),
      previousColor: makeStage(32, 32, () => [0.2, 0.2, 0.2, 1]),
      previousMetadata: makeStage(
        32,
        32,
        () => [0.5, 0, 0, 0],
        false,
        'rgba8unorm',
        'tex-prev-meta',
      ),
      metadataOutput: makeStage(
        32,
        32,
        (x, y) => [(x === 9 && y === 9 ? 143 : 17) / 255, 0, 0, 0],
        false,
        'rgba8unorm',
        'tex-meta-out',
      ),
      params: makeBaseParams({
        inputSize: [8, 8],
        outputSize: [16, 16],
        historyScale: 2,
      }),
    });

    // Verified rgba8unorm 32x32 metadata at output (4, 4) -> history pixel floor(4.5 * 2) = (9, 9) -> byte 143:
    const okRec = traceSinglePixelOnGrid(baseValid, undefined, 4, 'primary', 4, 4);
    expect(okRec.stage234?.validityProvenance).toBe('measured');
    expect(okRec.stage234?.quantized8BitValidityByte).toBe(143);
    expect(okRec.accumulation.outputValidity.provenance).toBe('measured');
    expect(okRec.accumulation.outputValidity.value).toBeCloseTo(143 / 255, 6);

    // 1. Float half-color impostor (rgba16float 8x8 bound as metadataOutput, as in Lean+Half @16 bug) -> missing!
    const halfColorImpostor = traceSinglePixelOnGrid(
      {
        ...baseValid,
        metadataOutput: makeStage(
          8,
          8,
          () => [229 / 255, 0, 0, 1],
          false,
          'rgba16float',
          'tex-half-color',
        ),
      },
      undefined,
      4,
      'primary',
      4,
      4,
    );
    expect(halfColorImpostor.stage234?.validityProvenance).toBe('missing');
    expect(halfColorImpostor.stage234?.quantized8BitValidityByte).toBeNull();
    expect(halfColorImpostor.stage234?.quantized8BitValidity).toBeNull();
    expect(halfColorImpostor.accumulation.outputValidity.provenance).toBe('missing');
    expect(halfColorImpostor.accumulation.outputValidity.value).toBeNull();

    // 2. Wrong format even at matching 32x32 size -> missing!
    const wrongFormat = traceSinglePixelOnGrid(
      {
        ...baseValid,
        metadataOutput: makeStage(
          32,
          32,
          () => [0.9, 0, 0, 1],
          false,
          'rgba16float',
          'tex-float-32',
        ),
      },
      undefined,
      4,
      'primary',
      4,
      4,
    );
    expect(wrongFormat.stage234?.validityProvenance).toBe('missing');
    expect(wrongFormat.stage234?.quantized8BitValidityByte).toBeNull();

    // 3. Wrong size even with rgba8unorm format (16x16 vs 32x32 history) -> missing (never clamps (33,33) into 16x16)!
    const wrongSize = traceSinglePixelOnGrid(
      {
        ...baseValid,
        metadataOutput: makeStage(
          16,
          16,
          () => [99 / 255, 0, 0, 0],
          false,
          'rgba8unorm',
          'tex-meta-16',
        ),
      },
      undefined,
      4,
      'primary',
      15,
      15,
    );
    expect(wrongSize.stage234?.validityProvenance).toBe('missing');
    expect(wrongSize.stage234?.quantized8BitValidityByte).toBeNull();

    // 4. Out-of-bounds output coordinate (x = 20 on 16x16 output -> histX = 41 >= 32) -> missing (no out-of-bounds clamping)!
    const outOfBounds = traceSinglePixelOnGrid(baseValid, undefined, 4, 'primary', 20, 20);
    expect(outOfBounds.stage234?.validityProvenance).toBe('missing');
    expect(outOfBounds.stage234?.quantized8BitValidityByte).toBeNull();

    // 5. Missing metadataOutput (null) -> missing (never promotes CPU unweightedValiditySum to quantized8BitValidityByte)!
    const missingMeta = traceSinglePixelOnGrid(
      {
        ...baseValid,
        metadataOutput: null,
      },
      undefined,
      4,
      'primary',
      4,
      4,
    );
    expect(missingMeta.stage234?.unweightedValiditySum).not.toBeNull();
    expect(missingMeta.stage234?.validityProvenance).toBe('missing');
    expect(missingMeta.stage234?.quantized8BitValidityByte).toBeNull();
    expect(missingMeta.accumulation.outputValidity.provenance).toBe('missing');
  });

  it('23.6 reference comparison distinguishes valid black, identical, real mismatch, missing, and truncated references without false matches or zero-padding', () => {
    const outW = 16;
    const outH = 16;
    const pxCount = outW * outH;
    const grid = makeBaseGrid({
      colorOutput: makeStage(outW, outH, () => [0.08, 0.09, 0.11, 1]),
    });
    const baseEntry = {
      submittedFrame: 21,
      deltaSeconds: 1 / 60,
      phase: 'constant-velocity' as const,
      antialiasMode: 'temporal-upscaler' as const,
      renderScale: 0.5,
      inputWidth: 8,
      inputHeight: 8,
      outputWidth: outW,
      outputHeight: outH,
      jitterPixels: [0, 0] as readonly [number, number],
      seed: 1,
      channels: 4 as const,
      outputLinear: Float32Array.from(
        { length: pxCount * 4 },
        (_, i) => [0.08, 0.09, 0.11, 1][i % 4] ?? 0,
      ),
    };

    // 1. Valid black reference pixel (full-sized buffer with explicit [0, 0, 0]) -> real comparison against black
    const validBlackRef = new Float32Array(pxCount * 4);
    const blackRec = traceSinglePixelOnGrid(
      grid,
      { ...baseEntry, referenceLinear: validBlackRef },
      21,
      'primary',
      7,
      8,
    );
    expect(blackRec.finalBlend.referenceColor).toEqual([0, 0, 0]);
    expect(blackRec.finalBlend.outputErrorL1).toBeCloseTo((0.08 + 0.09 + 0.11) / 3, 5);
    expect(blackRec.firstDeviation.step).not.toBe('none');
    expect(blackRec.firstDeviation.step).not.toBe('reference-unavailable');
    expect(blackRec.firstDeviation.detail).toContain('Candidate replay stage');

    // 2. Identical pixel reference -> 0 error, step='none'
    const identicalRec = traceSinglePixelOnGrid(
      grid,
      { ...baseEntry, referenceLinear: Float32Array.from(baseEntry.outputLinear) },
      21,
      'primary',
      7,
      8,
    );
    expect(identicalRec.finalBlend.referenceColor?.[0]).toBeCloseTo(0.08, 5);
    expect(identicalRec.finalBlend.referenceColor?.[1]).toBeCloseTo(0.09, 5);
    expect(identicalRec.finalBlend.referenceColor?.[2]).toBeCloseTo(0.11, 5);
    expect(identicalRec.finalBlend.outputErrorL1).toBeCloseTo(0, 6);
    expect(identicalRec.firstDeviation.step).toBe('none');

    // 3. Real mismatch reference -> real non-zero L1 error + candidate replay stage (not proven algorithmic root cause)
    const brightRef = Float32Array.from(
      { length: pxCount * 4 },
      (_, i) => [0.92, 0.86, 0.72, 1][i % 4] ?? 0,
    );
    const mismatchRec = traceSinglePixelOnGrid(
      grid,
      { ...baseEntry, referenceLinear: brightRef },
      21,
      'primary',
      7,
      8,
    );
    expect(mismatchRec.finalBlend.referenceColor?.[0]).toBeCloseTo(0.92, 5);
    expect(mismatchRec.finalBlend.referenceColor?.[1]).toBeCloseTo(0.86, 5);
    expect(mismatchRec.finalBlend.referenceColor?.[2]).toBeCloseTo(0.72, 5);
    expect(mismatchRec.finalBlend.outputErrorL1).toBeCloseTo(
      (Math.abs(0.08 - 0.92) + Math.abs(0.09 - 0.86) + Math.abs(0.11 - 0.72)) / 3,
      5,
    );
    expect(mismatchRec.firstDeviation.step).not.toBe('none');
    expect(mismatchRec.firstDeviation.step).not.toBe('reference-unavailable');
    expect(mismatchRec.firstDeviation.detail).toContain('Candidate replay stage');

    // 4. Missing / empty reference -> uncompared ('reference-unavailable'), NEVER claims 'Output matches'
    const missingRec = traceSinglePixelOnGrid(grid, undefined, 21, 'primary', 7, 8);
    expect(missingRec.finalBlend.referenceColor).toBeNull();
    expect(missingRec.finalBlend.outputErrorL1).toBeNull();
    expect(missingRec.firstDeviation.step).toBe('reference-unavailable');
    expect(missingRec.firstDeviation.detail).not.toContain('matches');
    expect(missingRec.stageAudit?.every((s) => !s.isFirstDeviation)).toBe(true);

    const emptyRefRec = traceSinglePixelOnGrid(
      grid,
      { ...baseEntry, referenceLinear: new Float32Array(0) },
      21,
      'primary',
      7,
      8,
    );
    expect(emptyRefRec.finalBlend.referenceColor).toBeNull();
    expect(emptyRefRec.finalBlend.outputErrorL1).toBeNull();
    expect(emptyRefRec.firstDeviation.step).toBe('reference-unavailable');
    expect(emptyRefRec.firstDeviation.detail).not.toContain('matches');

    // 5. Truncated reference (1 pixel = 4 floats for 16x16 frame) -> rejected as uncompared (NEVER zero-padded to black!)
    const truncatedRec = traceSinglePixelOnGrid(
      grid,
      { ...baseEntry, referenceLinear: new Float32Array([0.92, 0.86, 0.72, 1]) },
      21,
      'primary',
      7,
      8,
    );
    expect(truncatedRec.finalBlend.referenceColor).toBeNull();
    expect(truncatedRec.finalBlend.outputErrorL1).toBeNull();
    expect(truncatedRec.firstDeviation.step).toBe('reference-unavailable');
    expect(truncatedRec.firstDeviation.detail).toContain('truncated');
    expect(truncatedRec.stageAudit?.every((s) => !s.isFirstDeviation)).toBe(true);
  });
});
