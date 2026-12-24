// @forgeax/engine-rhi-debug/src/tsr-diagnostics-stage-audit.ts
//
// Builds per-stage (23.1..23.5 + final-blend) provenance, first-deviation markers,
// physical resource bindings, work item indices, and downstream consumer lists directly
// from the replayed FrameModel and stage readbacks.

import type { FrameModel } from './frame-model';
import { summarizePasses } from './pass-summary';
import type {
  TsrFirstDeviationStep,
  TsrFrameDiagnosticGrid,
  TsrPixelAddressingTrace,
  TsrReplayedStageTexels,
  TsrValueProvenance,
} from './tsr-diagnostics';
import type { TsrPixelOcclusionReprojectionTrace } from './tsr-diagnostics-stage232';
import type { TsrPixelStage233Trace } from './tsr-diagnostics-stage233';
import type { TsrPixelStage234Trace } from './tsr-diagnostics-stage234';
import type { TsrPixelStage235Trace } from './tsr-diagnostics-stage235';

export type TsrStageStepId =
  | 'stage231'
  | 'stage232'
  | 'stage233'
  | 'stage234'
  | 'stage235'
  | 'final-blend';

export interface TsrStageResourceBinding {
  readonly role: string;
  readonly resourceId: string | null;
  readonly label: string | null;
  readonly workIndex: number | null;
  readonly passLabel: string | null;
  readonly entryPoint: string | null;
  readonly unseeded: boolean;
}

export interface TsrStageDownstreamConsumer {
  readonly workIndex: number;
  readonly passLabel: string | null;
  readonly entryPoint: string | null;
}

export interface TsrStageStepAudit {
  readonly stage: TsrStageStepId;
  readonly provenance: TsrValueProvenance;
  readonly missingReason: string | null;
  readonly isFirstDeviation: boolean;
  readonly deviationDetail: string | null;
  readonly workIndex: number | null;
  readonly passLabel: string | null;
  readonly entryPoint: string | null;
  readonly resources: readonly TsrStageResourceBinding[];
  readonly downstreamConsumers: readonly TsrStageDownstreamConsumer[];
}

function makeResourceBinding(
  role: string,
  tex: TsrReplayedStageTexels | null | undefined,
  unseededIds: ReadonlySet<string>,
): TsrStageResourceBinding {
  if (!tex) {
    return {
      role,
      resourceId: null,
      label: null,
      workIndex: null,
      passLabel: null,
      entryPoint: null,
      unseeded: false,
    };
  }
  return {
    role,
    resourceId: tex.resourceId,
    label: tex.textureLabel,
    workIndex: tex.workIndex,
    passLabel: tex.passLabel,
    entryPoint: tex.entryPoint,
    unseeded: tex.unseeded || unseededIds.has(tex.resourceId),
  };
}

function makeBufferResourceBinding(
  role: string,
  resourceId: string | null | undefined,
  model: FrameModel,
  unseededIds: ReadonlySet<string>,
): TsrStageResourceBinding {
  if (!resourceId) {
    return {
      role,
      resourceId: null,
      label: null,
      workIndex: null,
      passLabel: null,
      entryPoint: null,
      unseeded: false,
    };
  }
  const entry = model.resources.find((r) => r.resourceId === resourceId);
  let label: string | null = null;
  if (
    entry?.descriptor &&
    typeof entry.descriptor === 'object' &&
    !Array.isArray(entry.descriptor)
  ) {
    const raw = (entry.descriptor as Record<string, unknown>).label;
    if (typeof raw === 'string') label = raw;
  }
  const writer = entry?.consumers.find((c) => c.access === 'write' && c.workIndex !== null);
  const work =
    writer?.workIndex !== null && writer?.workIndex !== undefined
      ? model.works[writer.workIndex]
      : undefined;
  const passLabel =
    work !== undefined ? (summarizePasses(model)[work.passIndex]?.label ?? null) : null;
  const entryPoint =
    work?.pipeline.status === 'available' ? (work.pipeline.shaders[0]?.entryPoint ?? null) : null;
  return {
    role,
    resourceId,
    label,
    workIndex: writer?.workIndex ?? null,
    passLabel,
    entryPoint,
    unseeded: unseededIds.has(resourceId),
  };
}

function collectMatchingHandleIds(
  model: FrameModel,
  targetIds: ReadonlySet<string>,
): ReadonlySet<string> {
  const all = new Set<string>(targetIds);
  for (const r of model.resources) {
    if (r.descriptor && typeof r.descriptor === 'object' && !Array.isArray(r.descriptor)) {
      const desc = r.descriptor as Record<string, unknown>;
      const parentId =
        typeof desc.sourceHandleId === 'string'
          ? desc.sourceHandleId
          : typeof desc.textureHandleId === 'string'
            ? desc.textureHandleId
            : null;
      if (parentId !== null && targetIds.has(parentId)) {
        all.add(r.resourceId);
      }
    }
  }
  return all;
}

function collectDownstreamConsumers(
  model: FrameModel,
  resources: readonly TsrStageResourceBinding[],
  producerWorkIndex: number | null,
): readonly TsrStageDownstreamConsumer[] {
  const targetIds = new Set<string>();
  for (const b of resources) {
    if (b.resourceId) targetIds.add(b.resourceId);
  }
  if (targetIds.size === 0) return [];
  const handleIds = collectMatchingHandleIds(model, targetIds);
  const out: TsrStageDownstreamConsumer[] = [];

  for (const work of model.works) {
    if (producerWorkIndex !== null && work.workIndex <= producerWorkIndex) continue;
    const readsTarget = work.bindings.some(
      (b) =>
        b.resourceId !== null &&
        handleIds.has(b.resourceId) &&
        (b.access === 'read' || b.access === 'read-write'),
    );
    if (!readsTarget) continue;
    const passLabel = summarizePasses(model)[work.passIndex]?.label ?? null;
    const entryPoint =
      work.pipeline.status === 'available' ? (work.pipeline.shaders[0]?.entryPoint ?? null) : null;
    out.push({ workIndex: work.workIndex, passLabel, entryPoint });
  }
  return out;
}

function mapDeviationStepToStage(step: TsrFirstDeviationStep): TsrStageStepId | null {
  if (step === 'none' || step === 'reference-unavailable') return null;
  if (step === 'input-velocity-or-dilate' || step === 'reprojection-or-disocclusion') {
    return 'stage232';
  }
  if (step === 'moire-anti-flicker' || step === 'shading-rejection-or-clamp') {
    return 'stage233';
  }
  if (step === 'history-missing-unseeded') {
    return 'stage234';
  }
  return 'final-blend';
}

export interface BuildTsrStageAuditInput {
  readonly grid: TsrFrameDiagnosticGrid;
  readonly stage231: TsrPixelAddressingTrace;
  readonly stage232: TsrPixelOcclusionReprojectionTrace | undefined;
  readonly stage233: TsrPixelStage233Trace;
  readonly stage234: TsrPixelStage234Trace;
  readonly stage235: TsrPixelStage235Trace;
  readonly historyUnseeded: boolean;
  readonly blendProvenance: TsrValueProvenance;
  readonly firstDeviation: {
    readonly step: TsrFirstDeviationStep;
    readonly detail: string;
  };
}

function findPrevAtomicBufferId(model: FrameModel): string | null {
  for (const r of model.resources) {
    if (
      r.kind !== 'buffer' ||
      !r.descriptor ||
      typeof r.descriptor !== 'object' ||
      Array.isArray(r.descriptor)
    ) {
      continue;
    }
    const lbl = String((r.descriptor as Record<string, unknown>).label ?? '');
    if (lbl.includes('prev-atomic')) return r.resourceId;
  }
  return null;
}

function makeTsrStageAuditStep(args: {
  readonly model: FrameModel;
  readonly stage: TsrStageStepId;
  readonly devStage: TsrStageStepId | null;
  readonly layoutMismatch: boolean;
  readonly firstDeviationDetail: string;
  readonly provenance: TsrValueProvenance;
  readonly missingReason: string | null;
  readonly primaryStage: TsrReplayedStageTexels | null | undefined;
  readonly resources: readonly TsrStageResourceBinding[];
}): TsrStageStepAudit {
  const workIndex =
    args.primaryStage?.workIndex ??
    args.resources.find((r) => r.workIndex !== null)?.workIndex ??
    null;
  const passLabel =
    args.primaryStage?.passLabel ??
    args.resources.find((r) => r.passLabel !== null)?.passLabel ??
    null;
  const entryPoint =
    args.primaryStage?.entryPoint ??
    args.resources.find((r) => r.entryPoint !== null)?.entryPoint ??
    null;
  const isFirstDeviation = args.devStage === args.stage;
  const deviationDetail = !isFirstDeviation
    ? null
    : args.layoutMismatch && args.stage === 'stage231'
      ? 'Analyze and Reconstruct history layout domain mismatch'
      : args.firstDeviationDetail;
  return {
    stage: args.stage,
    provenance: args.provenance,
    missingReason: args.missingReason,
    isFirstDeviation,
    deviationDetail,
    workIndex,
    passLabel,
    entryPoint,
    resources: args.resources,
    downstreamConsumers: collectDownstreamConsumers(args.model, args.resources, workIndex),
  };
}

function resolveStage232Provenance(grid: TsrFrameDiagnosticGrid): TsrValueProvenance {
  if (grid.dilated && grid.decimate) return 'measured';
  return grid.dilated ? 'derived' : 'missing';
}

function resolveStage234AuditState(input: BuildTsrStageAuditInput): {
  readonly provenance: TsrValueProvenance;
  readonly missingReason: string | null;
} {
  if (input.historyUnseeded) {
    return { provenance: 'missing', missingReason: 'unseeded-or-stripped-history-bootstrap' };
  }
  const provenance = input.stage234.validityProvenance;
  return {
    provenance,
    missingReason: provenance === 'missing' ? 'history-metadata-or-color-output-missing' : null,
  };
}

function resolveStage235MissingReason(stage235: TsrPixelStage235Trace): string | null {
  if (stage235.provenance !== 'missing') return null;
  return stage235.thinGeometryActive
    ? 'thin-geometry-intermediate-or-coverage-resource-missing'
    : 'thin-geometry-disabled';
}

export function buildTsrStageAudit(input: BuildTsrStageAuditInput): readonly TsrStageStepAudit[] {
  const { grid, firstDeviation } = input;
  const { model, unseededIds } = grid;
  const layoutMismatch =
    input.stage231.bitMatch.analyzeAndReconstructShareLayoutDomain === false ||
    input.stage231.bitMatch.layoutBitMatchesSecondaryCoverageContract === false;
  const devStage: TsrStageStepId | null = layoutMismatch
    ? 'stage231'
    : mapDeviationStepToStage(firstDeviation.step);
  const base = {
    model,
    devStage,
    layoutMismatch,
    firstDeviationDetail: firstDeviation.detail,
  };

  const s231Missing = grid.params.historyValid && !grid.previousTemporal && !grid.previousGuide;
  const s232Prov = resolveStage232Provenance(grid);
  const s233Prov: TsrValueProvenance = grid.decision ? 'measured' : 'missing';
  const s234State = resolveStage234AuditState(input);
  const finalOut = grid.resolvedOutput ?? grid.colorOutput;

  return [
    makeTsrStageAuditStep({
      ...base,
      stage: 'stage231',
      provenance: s231Missing ? 'missing' : 'measured',
      missingReason: s231Missing ? 'previous-temporal-and-guide-missing' : null,
      primaryStage: grid.decimate ?? grid.previousTemporal,
      resources: [
        makeResourceBinding('previous-temporal', grid.previousTemporal, unseededIds),
        makeResourceBinding('previous-guide', grid.previousGuide, unseededIds),
        makeResourceBinding('previous-moire', grid.previousMoire, unseededIds),
      ],
    }),
    makeTsrStageAuditStep({
      ...base,
      stage: 'stage232',
      provenance: s232Prov,
      missingReason: s232Prov === 'missing' ? 'dilated-velocity-and-decimate-missing' : null,
      primaryStage: grid.reprojectionField ?? grid.dilated,
      resources: [
        makeResourceBinding('dilated-velocity', grid.dilated, unseededIds),
        makeResourceBinding('dilate-edge', grid.dilateEdge, unseededIds),
        makeResourceBinding('decimate-mask', grid.decimate, unseededIds),
        makeResourceBinding('reprojection-field', grid.reprojectionField, unseededIds),
        makeBufferResourceBinding(
          'prev-atomic-depth-error',
          findPrevAtomicBufferId(model),
          model,
          unseededIds,
        ),
      ],
    }),
    makeTsrStageAuditStep({
      ...base,
      stage: 'stage233',
      provenance: s233Prov,
      missingReason: s233Prov === 'missing' ? 'rejection-decision-missing' : null,
      primaryStage: grid.decision,
      resources: [
        makeResourceBinding('input-gcs', grid.inputGcs, unseededIds),
        makeResourceBinding('history-gcs', grid.historyGcs, unseededIds),
        makeResourceBinding('moire-history', grid.moireHistory, unseededIds),
        makeResourceBinding('moire-error', grid.moireError, unseededIds),
        makeResourceBinding('rejection-decision', grid.decision, unseededIds),
        makeResourceBinding('resurrected-color', grid.resurrectedColor, unseededIds),
      ],
    }),
    makeTsrStageAuditStep({
      ...base,
      stage: 'stage234',
      provenance: s234State.provenance,
      missingReason: s234State.missingReason,
      primaryStage: grid.metadataOutput ?? grid.colorOutput,
      resources: [
        makeResourceBinding('spatial-aa', grid.spatial, unseededIds),
        makeResourceBinding('previous-color', grid.previousColor, unseededIds),
        makeResourceBinding('previous-metadata', grid.previousMetadata, unseededIds),
        makeResourceBinding('history-color-output', grid.colorOutput, unseededIds),
        makeResourceBinding('history-metadata-output', grid.metadataOutput, unseededIds),
      ],
    }),
    makeTsrStageAuditStep({
      ...base,
      stage: 'stage235',
      provenance: input.stage235.provenance,
      missingReason: resolveStage235MissingReason(input.stage235),
      primaryStage: grid.thinGeometry ?? grid.currentCoverage,
      resources: [
        makeResourceBinding('current-coverage', grid.currentCoverage, unseededIds),
        makeResourceBinding('previous-coverage', grid.previousCoverage, unseededIds),
        makeResourceBinding('thin-geometry-relaxed', grid.thinGeometry, unseededIds),
        makeResourceBinding('history-coverage-output', grid.historyCoverageOutput, unseededIds),
        makeResourceBinding('clamp-energy', grid.clampEnergy, unseededIds),
      ],
    }),
    makeTsrStageAuditStep({
      ...base,
      stage: 'final-blend',
      provenance: input.blendProvenance,
      missingReason:
        input.blendProvenance === 'missing'
          ? input.historyUnseeded
            ? 'unseeded-or-stripped-history-bootstrap'
            : 'final-output-or-blend-inputs-missing'
          : null,
      primaryStage: finalOut,
      resources: [
        makeResourceBinding('scene-input', grid.scene, unseededIds),
        makeResourceBinding('history-color-output', grid.colorOutput, unseededIds),
        makeResourceBinding('resolved-output', grid.resolvedOutput, unseededIds),
      ],
    }),
  ];
}
