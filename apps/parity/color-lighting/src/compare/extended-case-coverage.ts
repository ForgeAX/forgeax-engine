import {
  buildRectAreaWorldFrame,
  createLightResourceUnavailable,
  rectAreaFacesPoint,
} from '@forgeax/engine-render/internal';
import { LTC_TABLES } from '@forgeax/engine-shader';
import {
  EXTENDED_LIGHTING_CASE_ROSTER,
  type ExtendedLightingCaseId,
  type ExtendedLightingComparisonBoundary,
  type ExtendedLightingSceneCaseId,
} from './case-roster';
import {
  createExtendedLightingState,
  DeviceScope,
  deriveLtcResourcePlan,
  type ExtendedLightingResourceCandidate,
  projectExtendedLightingInspection,
  promoteExtendedLightingCandidate,
  recordExtendedLightingFailure,
} from './extended-lighting-contract';
import {
  buildLightingReferenceEvidence,
  buildRecoveryLightingReferenceEvidence,
  buildSpotCombinedLightingReferenceEvidence,
  type LightingReferenceKind,
} from './lighting-reference';

type Vec3 = readonly [number, number, number];
type CoverageObservation = Readonly<Record<string, boolean | number | string>>;

export type ExtendedLightingComparisonKind =
  | 'three-pixel-carrier'
  | 'three-reference-boundary-plus-negative-oracle';

export interface ExtendedLightingComparisonCoverageEntry {
  readonly caseId: ExtendedLightingCaseId;
  readonly required: true;
  readonly comparisonKind: ExtendedLightingComparisonKind;
  readonly referenceKinds: readonly LightingReferenceKind[];
  readonly boundary: ExtendedLightingComparisonBoundary;
  readonly evidence: readonly string[];
}

export interface ExtendedLightingSemanticCoverageResult {
  readonly caseId: Exclude<ExtendedLightingCaseId, 'rect-area' | 'spot-modifiers' | 'recovery'>;
  readonly required: true;
  readonly verdict: 'passed' | 'failed';
  readonly comparisonKind: Exclude<ExtendedLightingComparisonKind, 'three-pixel-carrier'>;
  readonly referenceKinds: readonly LightingReferenceKind[];
  readonly observations: CoverageObservation;
}

function cross(left: Vec3, right: Vec3): Vec3 {
  return [
    left[1] * right[2] - left[2] * right[1],
    left[2] * right[0] - left[0] * right[2],
    left[0] * right[1] - left[1] * right[0],
  ];
}

function dot(left: Vec3, right: Vec3): number {
  return left[0] * right[0] + left[1] * right[1] + left[2] * right[2];
}

function evaluateRectReversedFrontCoverage(): ExtendedLightingSemanticCoverageResult {
  const axisX: Vec3 = [1, 0, 0];
  const axisY: Vec3 = [0, 1, 0];
  const reversedAxisY: Vec3 = [0, -1, 0];
  const frontPoint: Vec3 = [0, 0, 1];
  const canonicalNormal = cross(axisX, axisY);
  const reversedNormal = cross(axisX, reversedAxisY);
  const canonical = buildRectAreaWorldFrame({
    center: [0, 0, 0],
    axisX,
    axisY,
    width: 4,
    height: 2,
  });
  const reversed = buildRectAreaWorldFrame({
    center: [0, 0, 0],
    axisX,
    axisY: reversedAxisY,
    width: 4,
    height: 2,
  });
  const independentCanonical = dot(canonicalNormal, frontPoint) > 0;
  const independentReversed = dot(reversedNormal, frontPoint) > 0;
  const productCanonical = rectAreaFacesPoint(canonical, frontPoint);
  const productReversed = rectAreaFacesPoint(reversed, frontPoint);
  return {
    caseId: 'rect-area-reversed-front',
    required: true,
    verdict:
      independentCanonical &&
      !independentReversed &&
      productCanonical === independentCanonical &&
      productReversed === independentReversed
        ? 'passed'
        : 'failed',
    comparisonKind: 'three-reference-boundary-plus-negative-oracle',
    referenceKinds: [buildLightingReferenceEvidence('rect', true).referenceKind],
    observations: {
      independentCanonicalFront: independentCanonical,
      independentReversedFront: independentReversed,
      productCanonicalFront: productCanonical,
      productReversedFront: productReversed,
    },
  };
}

function evaluateRectZeroLtcCoverage(): ExtendedLightingSemanticCoverageResult {
  const scope = DeviceScope.create(1, 'rect-area-zero-ltc');
  const admitted = deriveLtcResourcePlan({ scope, ltcAvailable: true });
  const zeroTables = deriveLtcResourcePlan({ scope, ltcAvailable: false });
  const tablesAreNonZero =
    Array.from(LTC_TABLES.lambert).some((value) => value !== 0) &&
    Array.from(LTC_TABLES.ggx).some((value) => value !== 0);
  return {
    caseId: 'rect-area-zero-ltc',
    required: true,
    verdict:
      tablesAreNonZero &&
      admitted.rectAdmission === 'admitted' &&
      admitted.tableCount === 2 &&
      admitted.uploadCount === 2 &&
      zeroTables.rectAdmission === 'omitted' &&
      zeroTables.tableCount === 0 &&
      zeroTables.uploadCount === 0
        ? 'passed'
        : 'failed',
    comparisonKind: 'three-reference-boundary-plus-negative-oracle',
    referenceKinds: [buildLightingReferenceEvidence('rect', true).referenceKind],
    observations: {
      tablesAreNonZero,
      admittedTableCount: admitted.tableCount,
      zeroTableCount: zeroTables.tableCount,
      zeroRectAdmission: zeroTables.rectAdmission,
      zeroUploadCount: zeroTables.uploadCount,
    },
  };
}

function recoveryCandidate(
  scope: DeviceScope,
  generation: number,
): ExtendedLightingResourceCandidate {
  return {
    topology: 'extendedLighting',
    generation,
    scope,
    iesSliceCount: 1,
    cookieSliceCount: 1,
    cookieMatrices: 1,
    sampler: undefined as never,
    iesTexture: undefined,
    cookieTexture: undefined,
    cookieMatrixBuffer: undefined,
    descriptorBytes: 128,
    uploadCount: 1,
  };
}

function evaluateRecoveryStaleGenerationCoverage(): ExtendedLightingSemanticCoverageResult {
  const oldScope = DeviceScope.create(1, 'recovery-stale-generation');
  const recoveredScope = DeviceScope.create(2, 'recovery-stale-generation');
  const staleRef = oldScope.ref('texture', { identity: 'old-generation' });
  const state = promoteExtendedLightingCandidate(
    createExtendedLightingState(oldScope.generation),
    recoveryCandidate(oldScope, oldScope.generation),
  );
  const failure = createLightResourceUnavailable({
    entity: 3,
    feature: 'cookie',
    generation: recoveredScope.generation,
    sourceKey: 'parity/extended-lighting/recovery',
    reason: 'format',
    expected: 'rgba8unorm',
    actual: 'rgba16float',
    hint: 'retry the same source after renderer recovery',
  });
  const degraded = recordExtendedLightingFailure(state, failure);
  const inspection = projectExtendedLightingInspection(degraded);
  const staleRejected = staleRef.isStale(recoveredScope) && !recoveredScope.accepts(staleRef);
  const lkgRetained =
    inspection.accepted === 'extendedLighting:generation-1' &&
    inspection.lastKnownGood === 'extendedLighting:generation-1';
  return {
    caseId: 'recovery-stale-generation',
    required: true,
    verdict:
      staleRejected && lkgRetained && inspection.failure === 'light-resource-unavailable'
        ? 'passed'
        : 'failed',
    comparisonKind: 'three-reference-boundary-plus-negative-oracle',
    referenceKinds: [buildRecoveryLightingReferenceEvidence(true).referenceKind],
    observations: {
      staleRejected,
      staleGeneration: staleRef.generation,
      currentGeneration: recoveredScope.generation,
      accepted: inspection.accepted ?? 'none',
      lastKnownGood: inspection.lastKnownGood ?? 'none',
      lkgRetained,
      failure: inspection.failure ?? 'none',
    },
  };
}

export function evaluateExtendedLightingSemanticCoverage(): readonly ExtendedLightingSemanticCoverageResult[] {
  return [
    evaluateRectReversedFrontCoverage(),
    evaluateRectZeroLtcCoverage(),
    evaluateRecoveryStaleGenerationCoverage(),
  ];
}

function sceneReferenceKind(caseId: ExtendedLightingSceneCaseId): LightingReferenceKind {
  switch (caseId) {
    case 'rect-area':
      return buildLightingReferenceEvidence('rect', true).referenceKind;
    case 'spot-modifiers':
      return buildSpotCombinedLightingReferenceEvidence(true).referenceKind;
    case 'recovery':
      return buildRecoveryLightingReferenceEvidence(true).referenceKind;
  }
}

function rosterEntry(caseId: ExtendedLightingCaseId) {
  const entry = EXTENDED_LIGHTING_CASE_ROSTER.find((candidate) => candidate.caseId === caseId);
  if (entry === undefined) throw new Error(`missing extended-lighting roster entry ${caseId}`);
  return entry;
}

export function buildExtendedLightingComparisonCoverage(): readonly ExtendedLightingComparisonCoverageEntry[] {
  return EXTENDED_LIGHTING_CASE_ROSTER.map((entry) => {
    if (entry.kind === 'scene') {
      return {
        caseId: entry.caseId,
        required: true,
        comparisonKind: 'three-pixel-carrier',
        referenceKinds: [sceneReferenceKind(entry.caseId)],
        boundary: entry.comparison,
        evidence: [entry.carrierSources.browser],
      };
    }
    const source = rosterEntry(entry.sourceCaseId);
    return {
      caseId: entry.caseId,
      required: true,
      comparisonKind: 'three-reference-boundary-plus-negative-oracle',
      referenceKinds: [sceneReferenceKind(entry.sourceCaseId)],
      boundary: source.comparison,
      evidence: [
        'apps/parity/color-lighting/src/compare/__tests__/extended-case-coverage.test.ts',
      ],
    };
  });
}
