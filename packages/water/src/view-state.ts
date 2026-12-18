import {
  err,
  ok,
  type Result,
  WATER_UNDERWATER_POST_PROCESS_DEFAULTS,
} from '@forgeax/engine-types';
import {
  type Vec2,
  type Vec3,
  type WaterBodySnapshot,
  type WaterError,
  WaterQueryFlags,
  type WaterQueryInput,
  type WaterQueryResult,
} from './contracts.js';
import { finite, finiteVec, nonnegative, safeInt } from './validation-schema.js';

export type WaterIntersection = 'none' | 'underwater' | 'possibly-intersecting';

const OUTSIDE_WATER_DEPTH_M = -0.01;
const RING_EDGE_EPSILON_M = 1e-4;
export const WATER_VIEW_ENTER_OFFSET_M = -0.08;
export const WATER_VIEW_EXIT_OFFSET_M = 0.05;

export type WaterViewError = Readonly<{
  code: 'water-view-input-invalid';
  expected: string;
  hint: string;
  detail: Readonly<{ field: string }>;
}>;

export interface WaterViewInput {
  readonly viewId: string;
  readonly traceGeneration: number;
  readonly positionM: Vec3;
  readonly timeSeconds: number;
  readonly nearPlaneCornerDistanceM: number;
  readonly postProcessEnabled?: boolean;
}

export interface WaterViewState {
  readonly viewId: string;
  readonly traceGeneration: number;
  readonly sceneGeneration: number;
  readonly selectedBody?: string;
  readonly selectedBodyGeneration?: number;
  readonly intersection: WaterIntersection;
  readonly visualPpActive: boolean;
  readonly immersionDepthM: number;
  readonly audioUnderwater: boolean;
  readonly postProcess?: Readonly<{
    materialGuid: string;
    enabled: boolean;
    priority: number;
    blendRadiusM: number;
    blendWeight: number;
  }>;
}

export interface WaterViewSelectionInput {
  readonly view: WaterViewInput;
  readonly sceneGeneration: number;
  readonly bodies: readonly WaterBodySnapshot[];
  readonly previouslyUnderwater?: boolean;
  readonly isBodyRendered?: (body: WaterBodySnapshot) => boolean;
  readonly queryBody: (
    bodyGuid: string,
    query: WaterQueryInput,
  ) => Result<WaterQueryResult, WaterError>;
}

const VIEW_QUERY_FLAGS =
  WaterQueryFlags.ComputeImmersionDepth |
  WaterQueryFlags.ComputeLocation |
  WaterQueryFlags.IncludeWaves;
const isSafeInteger = safeInt();

const isValidViewInput = (view: WaterViewInput): boolean =>
  Boolean(view.viewId) &&
  isSafeInteger(view.traceGeneration) &&
  finiteVec(view.positionM, 3) &&
  finite(view.timeSeconds) &&
  nonnegative(view.nearPlaneCornerDistanceM);

function isPointOnSegmentXZ(
  ax: number,
  az: number,
  bx: number,
  bz: number,
  pointX: number,
  pointZ: number,
): boolean {
  const edgeX = bx - ax;
  const edgeZ = bz - az;
  const cross = Math.abs(edgeX * (pointZ - az) - edgeZ * (pointX - ax));
  const edgeLength = Math.max(Math.hypot(edgeX, edgeZ), RING_EDGE_EPSILON_M);
  return (
    cross <= RING_EDGE_EPSILON_M * edgeLength &&
    pointX >= Math.min(ax, bx) - RING_EDGE_EPSILON_M &&
    pointX <= Math.max(ax, bx) + RING_EDGE_EPSILON_M &&
    pointZ >= Math.min(az, bz) - RING_EDGE_EPSILON_M &&
    pointZ <= Math.max(az, bz) + RING_EDGE_EPSILON_M
  );
}

function isPointInWorldRingXZ(
  ring: readonly Vec2[],
  worldMatrix: readonly number[],
  pointX: number,
  pointZ: number,
  includeBoundary: boolean,
): boolean {
  const lastLocal = ring[ring.length - 1];
  if (ring.length < 3 || !lastLocal) return false;
  const m0 = Number(worldMatrix[0]);
  const m2 = Number(worldMatrix[2]);
  const m8 = Number(worldMatrix[8]);
  const m10 = Number(worldMatrix[10]);
  const m12 = Number(worldMatrix[12]);
  const m14 = Number(worldMatrix[14]);

  let inside = false;
  let prevX = m0 * lastLocal[0] + m8 * lastLocal[1] + m12;
  let prevZ = m2 * lastLocal[0] + m10 * lastLocal[1] + m14;

  for (const currentLocal of ring) {
    const currX = m0 * currentLocal[0] + m8 * currentLocal[1] + m12;
    const currZ = m2 * currentLocal[0] + m10 * currentLocal[1] + m14;
    if (isPointOnSegmentXZ(currX, currZ, prevX, prevZ, pointX, pointZ)) {
      return includeBoundary;
    }
    if (
      currZ > pointZ !== prevZ > pointZ &&
      pointX < ((prevX - currX) * (pointZ - currZ)) / (prevZ - currZ) + currX
    ) {
      inside = !inside;
    }
    prevX = currX;
    prevZ = currZ;
  }
  return inside;
}

function isPointInsideBodyFootprintXZ(
  body: WaterBodySnapshot,
  cameraX: number,
  cameraZ: number,
): boolean {
  const { worldMatrixM, asset } = body;
  if (worldMatrixM.length !== 16) return false;
  const footprint = asset.geometrySnapshot?.queryFootprint;
  const outerRing = footprint ? footprint.outer : asset.queryFootprint;
  if (!isPointInWorldRingXZ(outerRing, worldMatrixM, cameraX, cameraZ, true)) {
    return false;
  }
  return !(footprint?.holes ?? []).some((hole) =>
    isPointInWorldRingXZ(hole, worldMatrixM, cameraX, cameraZ, false),
  );
}

function queryCandidateBody(input: WaterViewSelectionInput, body: WaterBodySnapshot) {
  if (
    body.asset.renderOptions?.visible === false ||
    input.isBodyRendered?.(body) === false ||
    !body.asset.underwaterPostProcessMaterialGuid ||
    !isPointInsideBodyFootprintXZ(body, input.view.positionM[0], input.view.positionM[2])
  ) {
    return undefined;
  }
  const response = input.queryBody(body.guid, {
    positionM: input.view.positionM,
    timeSeconds: input.view.timeSeconds,
    expectedBodyGeneration: body.sceneGeneration,
    flags: VIEW_QUERY_FLAGS,
  });
  if (!response.ok || response.value.excluded || !response.value.valid.has('immersion')) {
    return undefined;
  }
  const surfacePoint = response.value.surfaceM ?? response.value.locationM;
  if (!surfacePoint || response.value.immersionM === undefined) {
    return undefined;
  }
  return { queryResult: response.value, surfaceHeightY: surfacePoint[1] };
}

function findHighestSurfaceCandidate(input: WaterViewSelectionInput) {
  let selectedBody: WaterBodySnapshot | undefined;
  let selectedSample: WaterQueryResult | undefined;
  let highestSurfaceY = -Infinity;
  let intersection: WaterIntersection = 'none';
  const nearRadiusM = input.view.nearPlaneCornerDistanceM;

  for (const body of input.bodies) {
    const hit = queryCandidateBody(input, body);
    if (!hit) continue;
    const waveHeightM = hit.queryResult.waveInfo?.heightM ?? 0;
    const maxWaveHeightM = hit.queryResult.waveInfo?.maxHeightM ?? 0;
    const planeImmersionM = hit.surfaceHeightY - waveHeightM - input.view.positionM[1];
    if (Math.abs(planeImmersionM) - nearRadiusM <= maxWaveHeightM) {
      intersection = 'possibly-intersecting';
    } else if (planeImmersionM - nearRadiusM > maxWaveHeightM && intersection === 'none') {
      intersection = 'underwater';
    }

    const currentPriority = selectedBody?.asset.overlapPriority ?? -Infinity;
    if (
      hit.surfaceHeightY > highestSurfaceY ||
      (hit.surfaceHeightY === highestSurfaceY && body.asset.overlapPriority > currentPriority)
    ) {
      highestSurfaceY = hit.surfaceHeightY;
      selectedBody = body;
      selectedSample = hit.queryResult;
    }
  }

  return { selectedBody, selectedSample, highestSurfaceY, intersection };
}

function createDryViewState(
  view: WaterViewInput,
  sceneGeneration: number,
  intersection: WaterIntersection,
): WaterViewState {
  return {
    viewId: view.viewId,
    traceGeneration: view.traceGeneration,
    sceneGeneration,
    intersection,
    visualPpActive: false,
    immersionDepthM: OUTSIDE_WATER_DEPTH_M,
    audioUnderwater: false,
  };
}

/** Zero-FFI, zero-allocation camera underwater & split-lens selection aligned with UE 5.8 WaterSubsystem. */
export function selectWaterView(
  input: WaterViewSelectionInput,
): Result<WaterViewState, WaterViewError> {
  const { view } = input;
  if (!isValidViewInput(view)) {
    return err({
      code: 'water-view-input-invalid',
      expected:
        'generation-qualified view with finite meter position, time and near-plane corner distance',
      hint: 'supply the selected camera projection and current frame generation',
      detail: { field: 'view' },
    });
  }
  if (view.postProcessEnabled === false || input.bodies.length === 0) {
    return ok(createDryViewState(view, input.sceneGeneration, 'none'));
  }

  const { selectedBody, selectedSample, highestSurfaceY, intersection } =
    findHighestSurfaceCandidate(input);
  const offsetY = view.positionM[1] - highestSurfaceY;
  // UE 5.8 WaterSubsystem.cpp:832-835, 982-985: activate visual underwater post-process & meniscus
  // as soon as the camera near-plane corner radius intersects the water surface (Split-Lens),
  // while keeping audioUnderwater strictly gated on camera center submersion (offsetY < 0).
  const enterOffsetM = Math.max(WATER_VIEW_ENTER_OFFSET_M, view.nearPlaneCornerDistanceM);
  const exitOffsetM = Math.max(
    WATER_VIEW_EXIT_OFFSET_M,
    view.nearPlaneCornerDistanceM + WATER_VIEW_EXIT_OFFSET_M,
  );
  const withinThreshold = input.previouslyUnderwater
    ? offsetY < exitOffsetM
    : offsetY <= enterOffsetM;
  const materialGuid = selectedBody?.asset.underwaterPostProcessMaterialGuid;
  if (!withinThreshold || !selectedBody || !selectedSample || !materialGuid) {
    return ok(createDryViewState(view, input.sceneGeneration, intersection));
  }

  const defaults = WATER_UNDERWATER_POST_PROCESS_DEFAULTS;
  const settings = selectedBody.asset.underwaterSettings;
  const postProcess = {
    materialGuid,
    enabled: settings?.enabled ?? defaults.enabled,
    blendWeight: settings?.blendWeight ?? defaults.blendWeight,
    priority: settings?.priority ?? defaults.priority,
    blendRadiusM: settings?.blendRadiusM ?? defaults.blendRadiusM,
  };
  return ok({
    viewId: view.viewId,
    traceGeneration: view.traceGeneration,
    sceneGeneration: input.sceneGeneration,
    selectedBody: selectedBody.guid,
    selectedBodyGeneration: selectedBody.sceneGeneration,
    intersection: intersection === 'none' ? 'underwater' : intersection,
    visualPpActive: postProcess.enabled && postProcess.blendWeight > 0,
    immersionDepthM: Math.max(selectedSample.immersionM ?? -offsetY, 0),
    audioUnderwater: offsetY < 0,
    postProcess,
  });
}
