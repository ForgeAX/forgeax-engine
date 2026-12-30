// @forgeax/engine-rhi-debug/src/temporal-upscaler-visualize.ts
//
// Generates technical TemporalUpscaler diagnostic image layers and a self-contained static HTML
// inspection page from the exact same `TemporalUpscalerFrameDiagnosticGrid` and `TemporalUpscalerPixelTraceOutput`
// used by the headless CLI, ensuring 1:1 frame, coordinate, and numeric parity.

import {
  type TemporalUpscalerCapturedFrameEntry,
  type TemporalUpscalerFrameDiagnosticGrid,
  type TemporalUpscalerPixelTraceOutput,
  traceSinglePixelOnGrid,
} from './temporal-upscaler-diagnostics';

export type TemporalUpscalerDiagnosticLayerName =
  | 'overview'
  | 'accumulated-samples'
  | 'parallax-disocclusion'
  | 'rejection-mask'
  | 'clamp-mask'
  | 'resurrection-mask'
  | 'spatial-aa-mask'
  | 'flicker-heuristic'
  | 'reprojection-field'
  | 'thin-geometry-mask'
  | 'reference-diff';

export const TEMPORAL_UPSCALER_DIAGNOSTIC_LAYERS: readonly TemporalUpscalerDiagnosticLayerName[] = [
  'overview',
  'accumulated-samples',
  'parallax-disocclusion',
  'rejection-mask',
  'clamp-mask',
  'resurrection-mask',
  'spatial-aa-mask',
  'flicker-heuristic',
  'reprojection-field',
  'thin-geometry-mask',
  'reference-diff',
];

export interface TemporalUpscalerDiagnosticLayerImage {
  readonly layer: TemporalUpscalerDiagnosticLayerName;
  readonly width: number;
  readonly height: number;
  readonly rgba8: Uint8Array;
}

export interface TemporalUpscalerVisualizationBundle {
  readonly submittedFrame: number;
  readonly view: string;
  readonly focusXY: readonly [number, number];
  readonly viewLink: string;
  readonly layers: readonly TemporalUpscalerDiagnosticLayerImage[];
  /** Exact trace record at `focusXY` rendered into the HTML/JSON inspection sheet. */
  readonly inspectedPixel: TemporalUpscalerPixelTraceOutput['center'];
  readonly html: string;
}

function byte(v: number): number {
  return Math.min(255, Math.max(0, Math.round(v * 255)));
}

function tonemapGray(rgb: readonly [number, number, number]): number {
  const l =
    0.2126 * Math.max(0, rgb[0]) + 0.7152 * Math.max(0, rgb[1]) + 0.0722 * Math.max(0, rgb[2]);
  return l / (1 + l);
}

function tintOverlay(
  gray: number,
  color: readonly [number, number, number],
  amount: number,
): readonly [number, number, number] {
  const a = Math.min(1, Math.max(0, amount));
  const base = gray * 0.45;
  return [
    base * (1 - a) + color[0] * a,
    base * (1 - a) + color[1] * a,
    base * (1 - a) + color[2] * a,
  ];
}

function evaluateValidityMaskLayerColor(
  layer: TemporalUpscalerDiagnosticLayerName,
  rec: TemporalUpscalerPixelTraceOutput['center'],
  gray: number,
): readonly [number, number, number] | null {
  if (layer === 'accumulated-samples') {
    if (rec.accumulation.accumulatedSamples.provenance === 'missing') return [0.9, 0.1, 0.9];
    const norm = Math.min(1, (rec.accumulation.accumulatedSamples.value ?? 0) / 16);
    return tintOverlay(gray, [1 - norm, norm, 0.15], 0.85);
  }
  if (layer === 'parallax-disocclusion') {
    return rec.validityAndRejection.disoccluded
      ? tintOverlay(gray, [1.0, 0.15, 0.15], 0.9)
      : [gray, gray, gray];
  }
  if (layer === 'rejection-mask') {
    return tintOverlay(gray, [1.0, 0.2, 0.1], 1 - rec.validityAndRejection.lowFrequencyRejection);
  }
  if (layer === 'clamp-mask') {
    return tintOverlay(
      gray,
      [1.0, 0.75, 0.1],
      (1 - rec.validityAndRejection.disableHistoryClamp) * 0.85,
    );
  }
  if (layer === 'resurrection-mask') {
    return rec.validityAndRejection.resurrected
      ? tintOverlay(gray, [0.1, 1.0, 1.0], 0.9)
      : [gray, gray, gray];
  }
  return null;
}

function evaluateSignalLayerColor(
  layer: TemporalUpscalerDiagnosticLayerName,
  rec: TemporalUpscalerPixelTraceOutput['center'],
  gray: number,
): readonly [number, number, number] | null {
  if (layer === 'spatial-aa-mask') {
    return rec.validityAndRejection.spatialAaActive
      ? tintOverlay(gray, [0.15, 1.0, 0.25], 0.85)
      : [gray, gray, gray];
  }
  if (layer === 'flicker-heuristic') {
    return tintOverlay(gray, [1.0, 0.1, 0.6], Math.min(1, rec.antiFlicker.moireError * 4));
  }
  if (layer === 'reprojection-field') {
    const j = rec.velocity.jacobian2x2;
    const jMag = j ? Math.min(1, Math.hypot(j[0], j[1], j[2], j[3])) : 0;
    const speedNorm = Math.min(1, rec.velocity.outputPixelSpeed / 8);
    return [speedNorm, jMag, rec.velocity.hasDilateOffset ? 0.9 : gray * 0.3];
  }
  if (layer === 'thin-geometry-mask') {
    if (rec.stage235?.fieldProvenance.thinGeometry === 'missing') {
      return [0.9, 0.1, 0.9];
    }
    const w = rec.stage235?.historyRelaxationWeight ?? rec.antiFlicker.thinGeometryRelaxation;
    return tintOverlay(gray, [1.0, 1.0, 0.15], Math.min(1, w));
  }
  if (layer === 'reference-diff') {
    return tintOverlay(
      gray,
      [1.0, 0.15, 0.1],
      Math.min(1, (rec.finalBlend.outputErrorL1 ?? 0) * 4),
    );
  }
  return null;
}

function evaluateLayerColor(
  layer: TemporalUpscalerDiagnosticLayerName,
  rec: TemporalUpscalerPixelTraceOutput['center'],
): readonly [number, number, number] {
  const outRgb = rec.finalBlend.finalOutputColor.value ??
    rec.finalBlend.liveObservedOutputColor ?? [0, 0, 0];
  const gray = tonemapGray(outRgb);
  const maskCol = evaluateValidityMaskLayerColor(layer, rec, gray);
  if (maskCol !== null) return maskCol;
  const sigCol = evaluateSignalLayerColor(layer, rec, gray);
  if (sigCol !== null) return sigCol;

  const halfW = rec.dimensions.outputWidth * 0.5;
  const halfH = rec.dimensions.outputHeight * 0.5;
  const [px, py] = rec.outputXY;
  if (px < halfW && py < halfH) return evaluateLayerColor('accumulated-samples', rec);
  if (px >= halfW && py < halfH) return evaluateLayerColor('rejection-mask', rec);
  if (px < halfW && py >= halfH) return evaluateLayerColor('parallax-disocclusion', rec);
  return evaluateLayerColor('reference-diff', rec);
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function renderTemporalUpscalerDiagnosticViews(
  grid: TemporalUpscalerFrameDiagnosticGrid,
  frameEntry: TemporalUpscalerCapturedFrameEntry | undefined,
  trace: TemporalUpscalerPixelTraceOutput,
  selectedLayers: readonly TemporalUpscalerDiagnosticLayerName[] = TEMPORAL_UPSCALER_DIAGNOSTIC_LAYERS,
): TemporalUpscalerVisualizationBundle {
  const outW = Math.round(grid.params.outputSize[0]);
  const outH = Math.round(grid.params.outputSize[1]);
  const records: TemporalUpscalerPixelTraceOutput['center'][] = new Array(outW * outH);
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      records[y * outW + x] = traceSinglePixelOnGrid(
        grid,
        frameEntry,
        trace.submittedFrame,
        trace.view,
        x,
        y,
      );
    }
  }

  const [fx, fy] = trace.outputXY;
  const inspectedPixel = records[fy * outW + fx] ?? trace.center;

  const layers: TemporalUpscalerDiagnosticLayerImage[] = selectedLayers.map((layer) => {
    const rgba8 = new Uint8Array(outW * outH * 4);
    for (let y = 0; y < outH; y++) {
      for (let x = 0; x < outW; x++) {
        const rec = records[y * outW + x] ?? inspectedPixel;
        const rgb = evaluateLayerColor(layer, rec);
        const dst = (y * outW + x) * 4;
        const isCrosshair =
          (x === fx && Math.abs(y - fy) <= 2) || (y === fy && Math.abs(x - fx) <= 2);
        if (isCrosshair && !(x === fx && y === fy)) {
          rgba8[dst] = 255;
          rgba8[dst + 1] = 255;
          rgba8[dst + 2] = 255;
          rgba8[dst + 3] = 255;
        } else {
          rgba8[dst] = byte(rgb[0]);
          rgba8[dst + 1] = byte(rgb[1]);
          rgba8[dst + 2] = byte(rgb[2]);
          rgba8[dst + 3] = 255;
        }
      }
    }
    return { layer, width: outW, height: outH, rgba8 };
  });

  const payloadJson = JSON.stringify(
    {
      runId: trace.runId,
      view: trace.view,
      submittedFrame: trace.submittedFrame,
      outputXY: trace.outputXY,
      failureCode: trace.failureCode,
      replayCommand: trace.replayCommand,
      viewLink: trace.viewLink,
      inspectedPixel,
      surfaceTrack: trace.surfaceTrack.map((s) => ({
        submittedFrame: s.submittedFrame,
        trackedOutputXY: s.trackedOutputXY,
        stopReason: s.stopReason,
      })),
    },
    null,
    2,
  );

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>TemporalUpscaler Frame Provenance · ${escapeHtml(trace.runId)} · Frame ${trace.submittedFrame}</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 24px; background: #0f1117; color: #e6edf3; }
    h1 { font-size: 1.25rem; margin-bottom: 8px; }
    .meta { color: #8b949e; font-size: 0.9rem; margin-bottom: 16px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 12px; margin-bottom: 20px; }
    .card { background: #161b22; border: 1px solid #30363d; border-radius: 6px; padding: 10px; }
    .card img { width: 100%; image-rendering: pixelated; border-radius: 4px; }
    pre { background: #161b22; border: 1px solid #30363d; border-radius: 6px; padding: 14px; overflow-x: auto; font-size: 12px; }
  </style>
</head>
<body>
  <h1>TemporalUpscaler Diagnostic Inspection · Run ${escapeHtml(trace.runId)}</h1>
  <div class="meta">View: <code>${escapeHtml(trace.view)}</code> · Submitted Frame: <code>${trace.submittedFrame}</code> · Output XY: <code>(${fx}, ${fy})</code> · Failure Code: <code>${escapeHtml(trace.failureCode)}</code> · Link: <code>${escapeHtml(trace.viewLink)}</code></div>
  <div class="meta">Replay CLI: <code>${escapeHtml(trace.replayCommand)}</code></div>
  <div class="grid">
    ${selectedLayers.map((l) => `<div class="card"><div><strong>${l}</strong></div><img src="${l}.png" alt="${l}" /></div>`).join('\n    ')}
  </div>
  <pre id="trace">${escapeHtml(payloadJson)}</pre>
</body>
</html>
`;

  return {
    submittedFrame: trace.submittedFrame,
    view: trace.view,
    focusXY: [fx, fy],
    viewLink: trace.viewLink,
    layers,
    inspectedPixel,
    html,
  };
}
