import type { CaseRunReport, CoverageAudit, RadarDefect, Severity } from '../harness/types.ts';

const SEVERITY_ORDER: Record<Severity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  info: 3,
};

export function analyzeReportsToRadar(
  reports: readonly CaseRunReport[],
  audit: CoverageAudit,
): RadarDefect[] {
  const defects: RadarDefect[] = [];

  for (const anomaly of audit.anomalies) {
    defects.push({
      id: anomaly.id,
      caseId: 'PROFILE',
      caseTitle: 'UI_AUTHORING_PROFILE',
      category: 'profile',
      severity: anomaly.severity,
      summary: anomaly.title,
      detail: anomaly.detail,
    });
  }

  for (const report of reports) {
    collectCaseDefects(report, defects);
  }

  defects.sort((lhs, rhs) => SEVERITY_ORDER[lhs.severity] - SEVERITY_ORDER[rhs.severity]);
  return defects;
}

function collectCaseDefects(report: CaseRunReport, out: RadarDefect[]): void {
  collectExecutionDefects(report, out);
  collectLayoutDefects(report, out);
  collectRenderAndPerfDefects(report, out);
}

function collectExecutionDefects(report: CaseRunReport, out: RadarDefect[]): void {
  for (let i = 0; i < report.runtimeErrors.length; i += 1) {
    out.push({
      id: `${report.caseId}-runtime-${i}`,
      caseId: report.caseId,
      caseTitle: report.title,
      category: 'runtime',
      severity: 'critical',
      summary: 'Runtime error during Blitz execution',
      detail: report.runtimeErrors[i] ?? 'Unknown error',
    });
  }

  if (report.portableErrors.length > 0) {
    out.push({
      id: `${report.caseId}-portable`,
      caseId: report.caseId,
      caseTitle: report.title,
      category: 'portable',
      severity: 'medium',
      summary: `${report.portableErrors.length} portableCheck admission diagnostic(s)`,
      detail: report.portableErrors.slice(0, 4).join(' | '),
    });
  }

  for (const assertion of report.assertions) {
    if (!assertion.passed) {
      out.push({
        id: assertion.id,
        caseId: report.caseId,
        caseTitle: report.title,
        category: 'assertion',
        severity: assertion.severity,
        summary: assertion.label,
        detail: assertion.detail,
      });
    }
  }
}

function collectLayoutDefects(report: CaseRunReport, out: RadarDefect[]): void {
  if (report.geometryDiffs.length > 0) {
    const worst = report.geometryDiffs[0];
    const maxDelta = worst?.maxDelta ?? 0;
    out.push({
      id: `${report.caseId}-geom`,
      caseId: report.caseId,
      caseTitle: report.title,
      category: 'geometry',
      severity: maxDelta >= 12 ? 'high' : 'medium',
      summary: `${report.geometryDiffs.length} geometry mismatch(es) (max ${maxDelta}px)`,
      detail:
        worst !== undefined
          ? `Worst: ${worst.key} dx=${worst.dx} dy=${worst.dy} dw=${worst.dw} dh=${worst.dh}`
          : '',
    });
  }

  if (report.hitDiffs.length > 0) {
    const rate =
      report.hitTotalProbes > 0
        ? Math.round((report.hitDiffs.length / report.hitTotalProbes) * 1000) / 10
        : 0;
    const sample = report.hitDiffs[0];
    out.push({
      id: `${report.caseId}-hit`,
      caseId: report.caseId,
      caseTitle: report.title,
      category: 'hit-test',
      severity: rate >= 15 ? 'high' : 'medium',
      summary: `${report.hitDiffs.length}/${report.hitTotalProbes} hit-test mismatches (${rate}%)`,
      detail:
        sample !== undefined
          ? `Sample @(${sample.x},${sample.y}): browser=${sample.browserTarget} vs blitz=${sample.blitzTarget}`
          : '',
    });
  }
}

function collectRenderAndPerfDefects(report: CaseRunReport, out: RadarDefect[]): void {
  if (report.gpu.attempted && !report.gpu.succeeded) {
    out.push({
      id: `${report.caseId}-gpu`,
      caseId: report.caseId,
      caseTitle: report.title,
      category: 'gpu',
      severity: 'high',
      summary: 'paintGpu() failed',
      detail: report.gpu.error ?? 'Unknown GPU error',
    });
  }

  if (report.pixelSanity?.isBlankOrSolid) {
    out.push({
      id: `${report.caseId}-pixel-blank`,
      caseId: report.caseId,
      caseTitle: report.title,
      category: 'pixel',
      severity: 'critical',
      summary: 'Blitz rendered a blank or single-color frame',
      detail: `nonTransparent=${report.pixelSanity.nonTransparentPixels}, uniqueColors=${report.pixelSanity.uniqueColorSampleCount}`,
    });
  }

  if (report.pixelDiff !== null && report.pixelDiff.diffPercent > 5) {
    const top = report.pixelDiff.hotspots[0];
    out.push({
      id: `${report.caseId}-pixel-diff`,
      caseId: report.caseId,
      caseTitle: report.title,
      category: 'pixel',
      severity: report.pixelDiff.diffPercent > 20 ? 'high' : 'medium',
      summary: `Browser vs Blitz pixel diff ${report.pixelDiff.diffPercent}% (PSNR ${report.pixelDiff.psnrDb} dB)`,
      detail:
        top !== undefined
          ? `Worst tile @(${top.x},${top.y} ${top.width}x${top.height}): ${top.diffPercent}% diff, max Δ${top.maxDelta}`
          : `max Δ${report.pixelDiff.maxChannelDelta}`,
    });
  }

  if (report.blitzParityDiff !== null && report.blitzParityDiff.diffPercent > 0.5) {
    out.push({
      id: `${report.caseId}-pixel-parity`,
      caseId: report.caseId,
      caseTitle: report.title,
      category: 'pixel',
      severity: 'high',
      summary: `Blitz self-parity drift ${report.blitzParityDiff.diffPercent}% (PSNR ${report.blitzParityDiff.psnrDb} dB)`,
      detail: `Mutated/composited frame diverged from clean-slate render (max Δ${report.blitzParityDiff.maxChannelDelta})`,
    });
  }

  if (report.timing.p95Ms > 16.67) {
    out.push({
      id: `${report.caseId}-perf-p95`,
      caseId: report.caseId,
      caseTitle: report.title,
      category: 'perf',
      severity: report.timing.p95Ms > 50 ? 'high' : 'medium',
      summary: `Frame P95 ${report.timing.p95Ms}ms exceeds 16.67ms (60fps budget)`,
      detail: `p50=${report.timing.p50Ms}ms, p95=${report.timing.p95Ms}ms, max=${report.timing.maxMs}ms`,
    });
  }
}

export function serializeRadarReport(
  reports: readonly CaseRunReport[],
  audit: CoverageAudit,
  defects: readonly RadarDefect[],
): string {
  const slimReports = reports.map((r) => ({
    caseId: r.caseId,
    title: r.title,
    group: r.group,
    backend: r.blitzBackend,
    timing: r.timing,
    gpu: r.gpu,
    portableErrors: r.portableErrors,
    runtimeErrors: r.runtimeErrors,
    assertions: r.assertions,
    geometryDiffCount: r.geometryDiffs.length,
    hitDiffCount: r.hitDiffs.length,
    hitTotalProbes: r.hitTotalProbes,
  }));
  return JSON.stringify(
    { generatedAt: new Date().toISOString(), audit, defects, reports: slimReports },
    null,
    2,
  );
}
