import { describe, expect, it } from 'vitest';
import {
  evaluateTsrTrajectory,
  renderTsrDiagnosticViews,
  type TsrDecodedParams,
  type TsrFrameDiagnosticGrid,
  type TsrPixelTraceOutput,
  type TsrReplayedStageTexels,
  type TsrTrajectoryFrameInput,
  traceSinglePixelOnGrid,
  validateTsrTrajectoryCompleteness,
} from '../index';

function makeStage(
  width: number,
  height: number,
  fill: (x: number, y: number) => readonly [number, number, number, number],
  unseeded = false,
): TsrReplayedStageTexels {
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
    format: 'rgba16float',
    resourceId: 'tex-test',
    textureLabel: 'test-stage',
    workIndex: 0,
    passLabel: 'tsr-test',
    entryPoint: 'tsr_reconstruct',
    binding: { group: 0, binding: 0 },
    unseeded,
    rgba,
  };
}

function makeBaseParams(overrides: Partial<TsrDecodedParams> = {}): TsrDecodedParams {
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

function makeBaseGrid(overrides: Partial<TsrFrameDiagnosticGrid> = {}): TsrFrameDiagnosticGrid {
  return {
    params: makeBaseParams(),
    model: {
      resources: [],
      unseededResources: [],
      passes: [],
      works: [],
    } as unknown as TsrFrameDiagnosticGrid['model'],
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
    colorOutput: makeStage(16, 16, () => [0.22, 0.45, 0.68, 1]),
    metadataOutput: makeStage(16, 16, () => [0.8, 0, 0, 0]),
    resolvedOutput: null,
    ...overrides,
  };
}

describe('TSR diagnostics review regressions', () => {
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
    const frames: TsrTrajectoryFrameInput[] = [100, 101, 102].map((sf, idx) => ({
      submittedFrame: sf,
      deltaSeconds: 1 / 60,
      phase: 'constant-velocity',
      antialiasMode: 'tsr',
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
    const val = validateTsrTrajectoryCompleteness(frames, 3, true);
    expect(val.valid).toBe(true);
    const rep = evaluateTsrTrajectory(frames);
    expect(rep.ghosting.recovered).toBe(true);
    expect(rep.worstRegions[0]?.recoveryFrame).toBe(101);

    const grid = makeBaseGrid();
    const center = traceSinglePixelOnGrid(grid, undefined, 100, `v<1>&"x'`, 2, 2);
    const fakeTrace: TsrPixelTraceOutput = {
      kind: 'tsr-pixel-trace',
      backend: 'dawn-webgpu',
      runId: 'run<script>alert(1)</script>',
      view: `v<1>&"x'`,
      submittedFrame: 100,
      outputXY: [2, 2],
      failureCode: 'none',
      replayCommand: 'forgeax rhi tsr --run "a&b<c>"',
      viewLink: 'forgeax://tsr?x=1&y=<2>',
      center,
      patch: [center],
      surfaceTrack: [],
    };
    const vis = renderTsrDiagnosticViews(grid, undefined, fakeTrace, ['reference-diff']);
    expect(vis.html).not.toContain('<script>');
    expect(vis.html).toContain('run&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(vis.html).toContain('a&amp;b&lt;c&gt;');
    expect(vis.html).toContain('v&lt;1&gt;&amp;&quot;x&#39;');
  });
});
