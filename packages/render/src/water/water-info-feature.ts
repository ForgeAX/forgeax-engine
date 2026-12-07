import {
  runtimeAssetReference,
  runtimeAssetRegistry,
} from '@forgeax/engine-assets-runtime/internal';
import { type EntityHandle, Time } from '@forgeax/engine-ecs';
import {
  err,
  materialPassLightMode,
  ok,
  type Result,
  type TerrainAsset,
} from '@forgeax/engine-types';
import {
  buildWaterWaveUploadBody,
  WATER_SYSTEM_RESOURCE,
  type WaterBodySnapshot,
  type WaterOperationObserver,
  type WaterSystem,
  type WaterWaveUploadBody,
  type WaterZoneGroundQuerySnapshot,
  type WaterZoneGroundSnapshot,
  type WaterZoneSnapshot,
  waterBodyOwnerKey,
  waterInfoZoneTransformSupported,
} from '@forgeax/engine-water';
import {
  acceptWaterMeshViewForRenderer,
  requireWaterValue,
  type WaterDependencyMeshView,
  waterDependencyMeshView,
  waterMeshCandidateViewsForRenderer,
  waterZoneMeshViewForRenderer,
} from '@forgeax/engine-water/internal';
import type { RenderError } from '../errors/render';
import { captureFeatureSourceAssetVersion } from '../features/source';
import type {
  RenderFeature,
  RenderFeatureExtractContext,
  RenderFeatureSubmission,
} from '../features/types';
import { materialProgramSelectionsForMaterial } from '../material-program-selection';
import { buildWaterGpuMeshZone, type WaterGpuMeshZone } from './gpu-mesh-source';
import {
  appendWaterInfoGroundVertices,
  appendWaterInfoMeshVertices,
  type WaterInfoTerrainSource,
  type WaterInfoTriangleSource,
  waterInfoRasterProjection,
} from './water-info-publication-work';

const WATER_INFO_PROFILE_WORK = Object.freeze([
  'water/mesh/owner-roster',
  'water/render/wgpu-mesh-owner-matching',
  'water/render/wgpu-mesh-signature-matching',
  'water/zone/ground-snapshot-copy',
]);

const WATER_FALLBACK_DEPTH_M = 30;

interface WaterInfoZoneRasterInput {
  readonly worldId: number;
  readonly worldIdentity: string;
  readonly zoneGuid: string;
  readonly zone: WaterZoneSnapshot;
  readonly groundGeneration?: number;
  readonly context: WaterInfoPublicationContext;
  readonly captureZM: number;
  readonly waterVertices: Float32Array;
  readonly waterDraws?: readonly WaterInfoWaterDraw[];
  readonly groundVertices: Float32Array;
  readonly dilationVertices: Float32Array;
}

type WaterMeshCandidateView = ReturnType<typeof waterMeshCandidateViewsForRenderer>[number];

type WaterInfoSourceViewFrame = Readonly<{
  viewIdentity: string;
  captures: readonly Readonly<{ system: WaterSystem; capture: WaterInfoZoneRasterInput }>[];
  systems: readonly Readonly<{ worldId: number; worldIdentity: string; system: WaterSystem }>[];
  candidates: readonly Readonly<{
    worldId: number;
    worldIdentity: string;
    system: WaterSystem;
    candidate: WaterMeshCandidateView;
  }>[];
}>;

interface WaterInfoSourceFrame {
  readonly views: readonly WaterInfoSourceViewFrame[];
  readonly beginProfileWork?: NonNullable<
    import('../features/types').RenderFeatureExtractContext['beginProfileWork']
  >;
}

function publicationWaveBody(body: WaterWaveUploadBody): WaterInfoPublicationWaveBody {
  const detached = cloneWaterWaveUploadBody(body);
  const heightSource = Object.freeze({
    kind: detached.heightSource.kind,
    fixedHeightM: detached.heightSource.fixedHeightM,
    fixedDepthM: detached.heightSource.fixedDepthM,
    fixedVelocityXZ: detached.heightSource.fixedVelocityXZ,
  });
  return Object.freeze({ ...detached, heightSource });
}

function bodyWaveDependencyPending(body: WaterBodySnapshot): boolean {
  return (
    body.asset.type !== 'river' &&
    body.asset.waveSetGuid !== undefined &&
    body.dependencies.some(
      (dependency) =>
        dependency.field === 'waveSetGuid' &&
        dependency.guid === body.asset.waveSetGuid &&
        dependency.status === 'pending',
    )
  );
}

function isWaterInfoSourceDependency(field: string | undefined): field is string {
  return (
    field === 'waterInfoMeshGuid' ||
    field === 'dilatedWaterInfoMeshGuid' ||
    field === 'visibleMeshGuid' ||
    field === 'customMeshOverrideGuid' ||
    field === 'waterInfoMaterialGuid' ||
    field?.startsWith('riverSegmentMeshGuids[') === true
  );
}

/** The first terminal dependency wins over pending dependencies in the same zone generation. */
function waterInfoZoneBlockers(bodies: readonly WaterBodySnapshot[]) {
  const blockers = new Map<string, WaterInfoSourceAvailability>();
  for (const body of bodies) {
    const binding = body.binding;
    if (!body.asset.flags.affectsWaterInfo || binding.kind !== 'bound') continue;
    const key = `${binding.zoneGeneration}/${binding.zoneGuid}`;
    const previous = blockers.get(key);
    if (previous !== undefined && previous.kind !== 'pending') continue;
    for (const dependency of body.dependencies) {
      if (dependency.status === 'valid' || !isWaterInfoSourceDependency(dependency.field)) continue;
      if (dependency.status === 'pending' && blockers.has(key)) continue;
      const reference = {
        bodyGuid: body.guid,
        bodyGeneration: body.sceneGeneration,
        field: dependency.field,
        guid: dependency.guid,
      };
      switch (dependency.status) {
        case 'failed':
          blockers.set(
            key,
            Object.freeze({ ...reference, kind: 'failed', failure: dependency.failure }),
          );
          break;
        case 'unavailable':
          blockers.set(key, Object.freeze({ ...reference, kind: 'missing' }));
          break;
        case 'invalid-kind':
          blockers.set(
            key,
            Object.freeze({
              ...reference,
              kind: 'incompatible',
              ...(dependency.actualKind === undefined ? {} : { actualKind: dependency.actualKind }),
            }),
          );
          break;
        case 'pending':
          blockers.set(key, Object.freeze({ ...reference, kind: 'pending' }));
          continue;
      }
      break;
    }
  }
  return blockers;
}

function missingWaterInfoSource(body: WaterBodySnapshot): WaterInfoSourceAvailability {
  const bound = body.binding.kind === 'bound';
  const guid = bound ? body.asset.waterInfoMeshGuid : body.asset.zoneGuid;
  return Object.freeze({
    kind: 'missing',
    bodyGuid: body.guid,
    bodyGeneration: body.sceneGeneration,
    field: bound ? 'waterInfo' : 'zoneGuid',
    ...(guid === undefined ? {} : { guid }),
  });
}

function waterTimeSeconds(world: RenderFeatureExtractContext['world']): number {
  const elapsed = world.getResource(Time).elapsed;
  return Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0;
}

function independentBodyInputs(
  systems: WaterInfoSourceViewFrame['systems'],
  cameraPosition: readonly [number, number, number],
  previousTimes: ReadonlyMap<string, number>,
  worlds: readonly RenderFeatureExtractContext['world'][],
  viewIdentity: string,
): Result<readonly WaterInfoPublicationInputView['bodies'][number][], RenderError> {
  const inputs: WaterInfoPublicationInputView['bodies'][number][] = [];
  for (const { worldId, worldIdentity, system } of systems) {
    const world = worlds[worldId];
    if (world === undefined)
      return err(
        featureFailure('the accepted World for independent Body inputs', {
          worldId,
          worldIdentity,
        }),
      );
    const zones = system.zoneSnapshots();
    const snapshots = system.snapshots();
    let blockers: ReturnType<typeof waterInfoZoneBlockers> | undefined;
    for (const body of snapshots) {
      // Mounted Bodies can still await their first Catalog wave dependency.
      if (bodyWaveDependencyPending(body)) continue;
      const zoneGeneration = body.binding.kind === 'bound' ? body.binding.zoneGeneration : 0;
      const ownerKey = waterBodyOwnerKey(
        worldIdentity,
        body.guid,
        body.sceneGeneration,
        zoneGeneration,
      );
      const binding = body.binding;
      const zone =
        binding.kind === 'bound'
          ? zones.find(
              (zone) => zone.guid === binding.zoneGuid && zone.generation === zoneGeneration,
            )
          : undefined;
      if (body.binding.kind === 'bound' && zone === undefined)
        return err(
          featureFailure('the exact accepted bound Zone generation for Body dynamic bounds', {
            ownerKey,
            zoneGuid: body.binding.zoneGuid,
            zoneGeneration,
          }),
        );
      if (zone !== undefined && !waterInfoZoneTransformSupported(zone.worldMatrixM))
        return err(
          featureFailure(
            'axis-aligned WaterZone transform supported by the published center/extent Body ABI',
            {
              ownerKey,
              zoneGuid: zone.guid,
              worldMatrixM: zone.worldMatrixM,
            },
          ),
        );
      const bounds =
        zone === undefined ? undefined : zoneViewBounds(zone, cameraPosition, system, viewIdentity);
      const timeSeconds = waterTimeSeconds(world);
      const baked = system.bakedQueryGrid(body.guid, body.sceneGeneration);
      const wave = buildWaterWaveUploadBody(body, {
        worldId,
        worldIdentity,
        timeSeconds,
        previousTimeSeconds: previousTimes.get(ownerKey) ?? timeSeconds,
        meshEdgeOverlayEnabled: system.meshEdgeOverlayEnabled(),
        heightSource:
          baked === undefined ? { kind: 'fixed' } : { kind: 'baked', zoneIndex: 0, slice: 0 },
        ...(bounds === undefined
          ? {}
          : {
              dynamicBoundsCenterExtentXZ: [...bounds.centerXZ, ...bounds.extentXZ] as const,
            }),
        ...(baked === undefined ? {} : { bakedGrid: baked.grid }),
      });
      if (!wave.ok)
        return err(
          featureFailure(
            'valid independent Body/wave/Baked input from the accepted Body generation',
            { ownerKey, cause: wave.error },
          ),
        );
      let blocker: WaterInfoSourceAvailability | undefined;
      if (binding.kind === 'bound') {
        blockers ??= waterInfoZoneBlockers(snapshots);
        blocker = blockers.get(`${binding.zoneGeneration}/${binding.zoneGuid}`);
      }
      inputs.push(
        Object.freeze({
          kind: 'independent',
          ownerKey,
          worldId,
          worldIdentity,
          bodyGuid: body.guid,
          bodyGeneration: body.sceneGeneration,
          zoneGeneration,
          outputGeneration: body.outputGenerations.waterInfo,
          waterInfoAvailability: blocker ?? missingWaterInfoSource(body),
          waveBody: publicationWaveBody(wave.value),
        }),
      );
    }
  }
  return ok(Object.freeze(inputs));
}

function buildCapturedWaveBody(
  body: WaterBodySnapshot,
  capture: Pick<WaterInfoZoneRasterInput, 'worldId' | 'worldIdentity' | 'context'>,
  timeSeconds: number,
  previousTimeSeconds: number,
  system: WaterSystem,
  ownerKey: string,
  slice: number,
): Result<WaterWaveUploadBody, RenderError> {
  const baked = system.bakedQueryGrid(body.guid, body.sceneGeneration);
  const waveBody = buildWaterWaveUploadBody(body, {
    worldId: capture.worldId,
    worldIdentity: capture.worldIdentity,
    timeSeconds,
    previousTimeSeconds,
    meshEdgeOverlayEnabled: system.meshEdgeOverlayEnabled(),
    heightSource: !body.asset.flags.affectsWaterInfo
      ? { kind: 'fixed' }
      : { kind: 'water-info', zoneIndex: slice, slice },
    dynamicBoundsCenterExtentXZ: [...capture.context.centerXZ, ...capture.context.extentXZ],
    ...(baked === undefined ? {} : { bakedGrid: baked.grid }),
  });
  return waveBody.ok
    ? waveBody
    : err(
        featureFailure('valid same-generation water wave upload input', {
          ownerKey,
          cause: waveBody.error,
        }),
      );
}

function publicationCapture(capture: WaterInfoZoneRasterInput) {
  return Object.freeze({
    worldId: capture.worldId,
    worldIdentity: capture.worldIdentity,
    zoneGuid: capture.zoneGuid,
    zone: Object.freeze({
      guid: capture.zone.guid,
      generation: capture.zone.generation,
      worldMatrixM: Object.freeze([...capture.zone.worldMatrixM]),
      asset: capture.zone.asset,
    }),
    ...(capture.groundGeneration === undefined
      ? {}
      : { groundGeneration: capture.groundGeneration }),
    context: Object.freeze({
      ...capture.context,
      centerXZ: Object.freeze([...capture.context.centerXZ]) as typeof capture.context.centerXZ,
      extentXZ: Object.freeze([...capture.context.extentXZ]) as typeof capture.context.extentXZ,
    }),
    captureZM: capture.captureZM,
    waterVertices: new Float32Array(capture.waterVertices),
    ...(capture.waterDraws === undefined
      ? {}
      : { waterDraws: cloneWaterDraws(capture.waterDraws) }),
    groundVertices: new Float32Array(capture.groundVertices),
    dilationVertices: new Float32Array(capture.dilationVertices),
  });
}

function publicationMeshCandidate(
  worldId: number,
  worldIdentity: string,
  candidate: WaterMeshCandidateView,
): WaterInfoPublicationInputView['meshCandidates'][number] {
  return Object.freeze({
    worldId,
    worldIdentity,
    zoneGuid: candidate.zoneGuid,
    zoneGeneration: candidate.zoneGeneration,
    waterInfoFormat: candidate.waterInfoFormat,
    viewIdentity: candidate.viewId,
    publicationGeneration: candidate.publicationGeneration,
    sourceGenerations: Object.freeze({ ...candidate.sourceGenerations }),
    waterMeshOutputGenerations: Object.freeze({ ...candidate.waterMeshOutputGenerations }),
    owners: Object.freeze(
      candidate.receipt.buckets.flatMap((bucket) =>
        bucket.ownerDraws.map((owner) =>
          Object.freeze({ bodyGuid: owner.ownerGuid, bodyGeneration: owner.ownerGeneration }),
        ),
      ),
    ),
  });
}

function captureWaterGpuMeshes(
  context: RenderFeatureExtractContext,
  viewIdentity: string,
  position: readonly number[],
): Result<readonly WaterGpuMeshZone[], RenderError> {
  const sources: WaterGpuMeshZone[] = [];
  const world = context.world;
  if (!world.hasResource(WATER_SYSTEM_RESOURCE)) return ok(Object.freeze(sources));
  const water = world.getResource<WaterSystem>(WATER_SYSTEM_RESOURCE);
  const visibility = context.visibilitySnapshot;
  const observe: WaterOperationObserver | undefined =
    context.beginProfileWork === undefined ? undefined : { begin: context.beginProfileWork };
  const zones = water.zoneSnapshots();
  if (!zones.some((zone) => zone.asset.gpuMesh !== undefined)) return ok(Object.freeze(sources));
  const roster = water.waterMeshOwnerRoster(viewIdentity, observe);
  const ownerMatchScope = context.beginProfileWork?.('water/render/wgpu-mesh-owner-matching');
  let snapshots: WaterBodySnapshot[];
  try {
    snapshots = water.snapshots().filter((body) => {
      const entity = body.instanceEntity ?? Number(/^scene-entity:(\d+)$/.exec(body.guid)?.[1]);
      return (
        (!Number.isSafeInteger(entity) ||
          visibility?.effective(entity as EntityHandle) !== 'hidden') &&
        roster.some(
          (owner) =>
            owner.bodyGuid === body.guid &&
            owner.bodyGeneration === body.sceneGeneration &&
            body.binding.kind === 'bound' &&
            owner.zoneGuid === body.binding.zoneGuid &&
            owner.zoneGeneration === body.binding.zoneGeneration,
        )
      );
    });
  } finally {
    ownerMatchScope?.end();
  }
  for (const zone of zones) {
    if (zone.asset.gpuMesh === undefined) continue;
    const window = water.zoneViewWindow(zone.guid, viewIdentity, position);
    const signatureMatchScope = context.beginProfileWork?.(
      'water/render/wgpu-mesh-signature-matching',
    );
    let farTiles: NonNullable<Parameters<typeof buildWaterGpuMeshZone>[3]['farTiles']>;
    try {
      farTiles =
        (
          waterMeshCandidateViewsForRenderer(water, viewIdentity).find(
            (publication) =>
              publication.zoneGuid === zone.guid && publication.zoneGeneration === zone.generation,
          ) ?? waterZoneMeshViewForRenderer(water, zone.guid, viewIdentity)
        )?.receipt.instances ?? [];
    } finally {
      signatureMatchScope?.end();
    }
    const source = buildWaterGpuMeshZone(world.identity, zone, snapshots, {
      identity: viewIdentity,
      position,
      ...(window ? { window } : {}),
      farTiles,
    });
    if (!source.ok)
      return err(featureFailure('accepted static GPU WaterMesh sources', source.error));
    if (source.value !== undefined) sources.push(source.value);
  }
  return ok(Object.freeze(sources));
}

function buildWaterInfoSourceFrame(
  context: import('../features/types').RenderFeatureExtractContext,
  bodyTimes: Map<string, Map<string, number>>,
): Result<
  Readonly<{ input: WaterInfoPublicationInput; frame: WaterInfoSourceFrame }>,
  RenderError
> {
  const sourceSession = context.receiverSession ?? JSON.stringify([context.world.identity]);
  const observe: WaterOperationObserver | undefined =
    context.beginProfileWork === undefined ? undefined : { begin: context.beginProfileWork };
  const inputViews: WaterInfoPublicationInputView[] = [];
  const sourceViews: WaterInfoSourceViewFrame[] = [];
  for (const view of context.views) {
    const viewFacts = view.frame?.view;
    const sourcePosition =
      viewFacts?.cameraPosition ?? view.selectedView?.position ?? view.selectedCamera?.position;
    if (!view.render || sourcePosition === undefined) continue;
    const cameraPosition: readonly [number, number, number] = [
      Number(sourcePosition[0] ?? 0),
      Number(sourcePosition[1] ?? 0),
      Number(sourcePosition[2] ?? 0),
    ];
    if (!cameraPosition.every(Number.isFinite))
      return err(
        featureFailure('finite parsed source camera position', { viewIdentity: view.identity }),
      );
    const systems: Array<{ worldId: number; worldIdentity: string; system: WaterSystem }> = [];
    const meshOwners: WaterInfoPublicationInputView['meshOwners'][number][] = [];
    const meshCandidates: WaterInfoPublicationInputView['meshCandidates'][number][] = [];
    const candidateRefs: WaterInfoSourceViewFrame['candidates'][number][] = [];
    const captures: Array<{ system: WaterSystem; capture: WaterInfoZoneRasterInput }> = [];
    const sourceBodies: WaterInfoPublicationInputView['bodies'][number][] = [];
    let captureFailure: RenderError | undefined;
    let deferredCapture = false;
    const collectSourceWorldCaptures = (): void => {
      const world = context.world;
      if (!world.hasResource(WATER_SYSTEM_RESOURCE)) return;
      const worldId = 0;
      const system = world.getResource<WaterSystem>(WATER_SYSTEM_RESOURCE);
      const worldIdentity = world.identity;
      const timeSeconds = waterTimeSeconds(world);
      systems.push({ worldId, worldIdentity, system });
      for (const owner of system.waterMeshOwnerRoster(view.identity, observe))
        meshOwners.push(
          Object.freeze({
            worldId,
            worldIdentity,
            timeSeconds,
            owner: Object.freeze({ ...owner }),
          }),
        );
      const meshSignatureScope = context.beginProfileWork?.(
        'water/render/wgpu-mesh-signature-matching',
      );
      let meshCandidateViews: ReturnType<typeof waterMeshCandidateViewsForRenderer>;
      try {
        meshCandidateViews = waterMeshCandidateViewsForRenderer(system, view.identity);
      } finally {
        meshSignatureScope?.end();
      }
      for (const candidate of meshCandidateViews) {
        meshCandidates.push(publicationMeshCandidate(worldId, worldIdentity, candidate));
        candidateRefs.push({ worldId, worldIdentity, system, candidate });
      }
      for (const zone of system.zoneSnapshots()) {
        const capture = collectZoneRasterInput(
          worldId,
          worldIdentity,
          view.identity,
          cameraPosition,
          zone,
          system,
          context,
          system.zoneGroundQuerySnapshot(zone.guid),
          system.snapshots(zone),
        );
        if (capture === WATER_INFO_CAPTURE_DEFERRED) {
          deferredCapture = true;
          break;
        }
        if (capture !== undefined && 'code' in capture) {
          captureFailure = capture;
          break;
        }
        if (capture === undefined) continue;
        captures.push({ system, capture });
        for (const body of system.snapshots(zone)) {
          const ownerKey = waterBodyOwnerKey(
            worldIdentity,
            body.guid,
            body.sceneGeneration,
            capture.zone.generation,
          );
          const waveBody = buildCapturedWaveBody(
            body,
            capture,
            timeSeconds,
            bodyTimes.get(view.identity)?.get(ownerKey) ?? timeSeconds,
            system,
            ownerKey,
            0,
          );
          if (!waveBody.ok) {
            captureFailure = waveBody.error;
            break;
          }
          sourceBodies.push(
            Object.freeze({
              kind: 'water-info',
              ownerKey,
              worldId,
              worldIdentity,
              bodyGuid: body.guid,
              bodyGeneration: body.sceneGeneration,
              outputGeneration: body.outputGenerations.waterInfo,
              zoneGuid: capture.zoneGuid,
              zoneGeneration: capture.zone.generation,
              targetFormat: targetFormatForContext(capture.context.format),
              waveBody: publicationWaveBody(waveBody.value),
            }),
          );
        }
        if (captureFailure !== undefined) break;
      }
    };
    collectSourceWorldCaptures();
    if (captureFailure !== undefined) context.reportError?.(captureFailure);
    const acceptedCaptures = captureFailure === undefined && !deferredCapture ? captures : [];
    const acceptedBodies = acceptedCaptures.length === captures.length ? sourceBodies : [];
    const independent = independentBodyInputs(
      systems,
      cameraPosition,
      bodyTimes.get(view.identity) ?? new Map(),
      [context.world],
      view.identity,
    );
    if (!independent.ok) return independent;
    const acceptedBodyKeys = new Set(acceptedBodies.map((body) => body.ownerKey));
    const gpuMeshes = captureWaterGpuMeshes(context, view.identity, cameraPosition);
    if (!gpuMeshes.ok) return gpuMeshes;
    const sourceFrameGeneration = context.frameNumber;
    inputViews.push(
      Object.freeze({
        viewIdentity: view.identity,
        sourceFrameGeneration,
        gpuMeshes: Object.freeze(
          gpuMeshes.value.map(({ mesh: _mesh, indexCount: _indexCount, ...source }) => source),
        ),
        captures: Object.freeze(acceptedCaptures.map(({ capture }) => publicationCapture(capture))),
        bodies: Object.freeze([
          ...acceptedBodies,
          ...independent.value.filter((body) => !acceptedBodyKeys.has(body.ownerKey)),
        ]),
        meshOwners: Object.freeze(meshOwners),
        meshCandidates: Object.freeze(meshCandidates),
      }),
    );
    sourceViews.push(
      Object.freeze({
        viewIdentity: view.identity,
        captures: Object.freeze(acceptedCaptures),
        systems: Object.freeze(systems),
        candidates: Object.freeze(candidateRefs),
      }),
    );
  }
  return ok(
    Object.freeze({
      input: Object.freeze({
        kind: 'forgeax-water-info-input',
        version: 6,
        sourceSession,
        sourceFrameGeneration: context.frameNumber,
        views: Object.freeze(inputViews),
      }),
      frame: Object.freeze({
        views: Object.freeze(sourceViews),
        ...(context.beginProfileWork === undefined
          ? {}
          : { beginProfileWork: context.beginProfileWork }),
      }),
    }),
  );
}

function cloneWaterDraws(draws: readonly WaterInfoWaterDraw[]): readonly WaterInfoWaterDraw[] {
  return Object.freeze(draws.map((draw) => Object.freeze(structuredClone(draw))));
}

function sameWaterInfoGenerationRows(
  source: WaterInfoPublicationInputView,
  receiver: WaterInfoSourceFeedback['views'][number],
): boolean {
  if (source.bodies.length !== receiver.bodies.length) return false;
  const key = (row: (typeof receiver.bodies)[number]) =>
    JSON.stringify([row.ownerKey, row.bodyGeneration, row.outputGeneration, row.zoneGeneration]);
  const pending = new Set<string>();
  for (const row of source.bodies) pending.add(key(row));
  return (
    pending.size === source.bodies.length &&
    receiver.bodies.every((row) => pending.delete(key(row)))
  );
}

function feedbackCandidateKey(
  candidate: WaterInfoSourceFeedback['views'][number]['meshCandidates'][number],
): string {
  return JSON.stringify([
    candidate.worldIdentity,
    candidate.zoneGuid,
    candidate.zoneGeneration,
    candidate.publicationGeneration,
  ]);
}

type WaterInfoSubmissionCapture = Readonly<{
  context: Pick<WaterInfoPublicationContext, 'format'>;
  waterVertices: Float32Array;
  waterDraws?: readonly WaterInfoWaterDraw[];
  groundVertices: Float32Array;
  dilationVertices: Float32Array;
}>;

type WaterInfoSubmissionTarget = Readonly<{
  targetName: string;
  targetFormat: 'rgba16float' | 'rgba32float';
  write: boolean;
}>;

type WaterInfoSubmissionPass = RenderFeatureSubmission['works'][number]['passes'][number];

function waterInfoSubmissionPass(value: unknown): WaterInfoSubmissionPass | undefined {
  if (!isWaterInfoWireRecord(value) || !isNonEmptyWireString(value.name)) return undefined;
  if (value.graphics !== undefined) {
    if (
      !isWaterInfoWireRecord(value.graphics) ||
      !Array.isArray(value.graphics.draws) ||
      !value.graphics.draws.every(
        (draw: unknown) => isWaterInfoWireRecord(draw) && typeof draw.kind === 'string',
      )
    )
      return undefined;
  }
  if (
    value.resolvedGpuComputeDispatchCount !== undefined &&
    (!Number.isSafeInteger(value.resolvedGpuComputeDispatchCount) ||
      (value.resolvedGpuComputeDispatchCount as number) < 0)
  )
    return undefined;
  if (
    value.resolvedGpuCompute !== undefined &&
    (!isWaterInfoWireRecord(value.resolvedGpuCompute) ||
      !Array.isArray(value.resolvedGpuCompute.dispatches))
  )
    return undefined;
  return value as unknown as WaterInfoSubmissionPass;
}

function waterInfoPassesForView(
  viewIdentity: string,
  submission: RenderFeatureSubmission | undefined,
): ReadonlyMap<string, WaterInfoSubmissionPass> | undefined {
  const value: unknown = submission;
  if (!isWaterInfoWireRecord(value) || !Array.isArray(value.works)) return undefined;
  const passes = new Map<string, WaterInfoSubmissionPass>();
  let foundScope = false;
  for (const work of value.works) {
    if (!isWaterInfoWireRecord(work)) return undefined;
    const scope = work.scope;
    if (scope === 'frame') continue;
    if (!isWaterInfoWireRecord(scope) || typeof scope.view !== 'string') return undefined;
    if (scope.view !== viewIdentity) continue;
    foundScope = true;
    if (!Array.isArray(work.passes)) return undefined;
    for (const rawPass of work.passes) {
      const pass = waterInfoSubmissionPass(rawPass);
      if (pass === undefined || passes.has(pass.name)) return undefined;
      passes.set(pass.name, pass);
    }
  }
  return foundScope ? passes : undefined;
}

function waterInfoHasOneDispatch(
  passes: ReadonlyMap<string, WaterInfoSubmissionPass>,
  name: string,
): boolean {
  const pass = passes.get(name);
  const local = pass?.resolvedGpuCompute?.dispatches.length;
  const count = pass?.resolvedGpuComputeDispatchCount ?? local;
  return count === 1 && (local === undefined || local === count);
}

function waterInfoRasterMatches(
  passes: ReadonlyMap<string, WaterInfoSubmissionPass>,
  name: string,
  vertices: Float32Array,
  drawCount = vertices.length > 0 ? 1 : 0,
): boolean {
  const draws = passes.get(name)?.graphics?.draws;
  return (
    draws !== undefined && draws.length === drawCount && draws.every((draw) => draw.kind === 'draw')
  );
}

function waterInfoCaptureWasSubmitted(
  capture: WaterInfoSubmissionCapture,
  index: number,
  passes: ReadonlyMap<string, WaterInfoSubmissionPass>,
): boolean {
  let draws: number | undefined;
  if (capture.waterDraws) {
    draws = 0;
    for (const draw of capture.waterDraws) if (draw.vertexCount > 0) draws++;
  }
  return (
    waterInfoRasterMatches(
      passes,
      `water-info-water-raster-${index}`,
      capture.waterVertices,
      draws,
    ) &&
    waterInfoRasterMatches(passes, `water-info-ground-raster-${index}`, capture.groundVertices) &&
    waterInfoRasterMatches(
      passes,
      `water-info-dilation-raster-${index}`,
      capture.dilationVertices,
    ) &&
    // The merge dispatch also averages the flow and writes the published texture.
    waterInfoHasOneDispatch(passes, `water-info-merge-${index}`)
  );
}

function isWaterInfoSubmissionCapture(value: unknown): value is WaterInfoSubmissionCapture {
  return (
    isWaterInfoWireRecord(value) &&
    isWaterInfoWireRecord(value.context) &&
    (value.context.format === 'rgba16f' || value.context.format === 'rgba32f') &&
    value.waterVertices instanceof Float32Array &&
    isWireWaterDraws(value.waterDraws, value.waterVertices.length / 6) &&
    value.groundVertices instanceof Float32Array &&
    value.dilationVertices instanceof Float32Array
  );
}

/** Prove each target was fully written or explicitly retained for this view. */
function waterInfoViewSubmissionIsComplete(
  viewIdentity: string,
  captures: readonly WaterInfoSubmissionCapture[],
  targets: readonly WaterInfoSubmissionTarget[],
  submission: RenderFeatureSubmission | undefined,
): boolean {
  if (!Array.isArray(captures) || !waterInfoTargetRosterIsValid(targets)) return false;
  const passes = waterInfoPassesForView(viewIdentity, submission);
  if (passes === undefined) return false;
  // The wire permits exactly the two floating-point target formats.
  let formats = 0;
  let writable = 0;
  for (const target of targets) {
    const bit = target.targetFormat === 'rgba16float' ? 1 : 2;
    formats |= bit;
    if (target.write) writable |= bit;
  }
  let submitted = 0;
  let index = 0;
  for (const capture of captures) {
    if (!isWaterInfoSubmissionCapture(capture)) return false;
    const bit = targetFormatForContext(capture.context.format) === 'rgba16float' ? 1 : 2;
    if (!(formats & bit)) return false;
    if (!(writable & bit)) continue;
    if (!waterInfoCaptureWasSubmitted(capture, index++, passes)) return false;
    submitted |= bit;
  }
  return submitted === writable;
}

function acceptedWaterInfoTargets(
  inputView: WaterInfoPublicationInputView,
  feedbackView: WaterInfoSourceFeedback['views'][number],
  submission: RenderFeatureSubmission | undefined,
): ReadonlyMap<string, (typeof feedbackView.targets)[number]> | undefined {
  if (
    feedbackView === undefined ||
    inputView.sourceFrameGeneration < 0 ||
    !Number.isSafeInteger(feedbackView.receiverFrameGeneration) ||
    feedbackView.receiverFrameGeneration < 0 ||
    !Number.isSafeInteger(feedbackView.deviceGeneration) ||
    feedbackView.deviceGeneration < 0 ||
    !sameWaterInfoGenerationRows(inputView, feedbackView)
  )
    return undefined;
  if (
    !waterInfoViewSubmissionIsComplete(
      inputView.viewIdentity,
      inputView.captures,
      feedbackView.targets,
      submission,
    )
  )
    return undefined;
  const expected = new Map<string, string>();
  for (const capture of inputView.captures) {
    const format = targetFormatForContext(capture.context.format);
    if (!expected.has(format))
      expected.set(format, waterInfoTargetDigest(inputView.captures, format));
  }
  const accepted = new Map<string, (typeof feedbackView.targets)[number]>();
  for (const target of feedbackView.targets) {
    if (target.sourceDigest === expected.get(target.targetFormat)) {
      if (!accepted.has(target.targetFormat)) accepted.set(target.targetFormat, target);
    } else if (target.write) return undefined;
  }
  if (accepted.size !== expected.size) return undefined;
  const candidateKeys = new Set(inputView.meshCandidates.map(feedbackCandidateKey));
  return feedbackView.meshCandidates.every((candidate) =>
    candidateKeys.has(feedbackCandidateKey(candidate)),
  )
    ? accepted
    : undefined;
}

/** Source-side WaterInfo feature. Its only cross-worker value is a detached input DTO. */
export function createWaterInfoSourceFeature(): RenderFeature<WaterInfoPublicationInput> {
  const inactiveSourceData: WaterInfoPublicationInput = Object.freeze({
    kind: 'forgeax-water-info-input',
    version: 6,
    sourceSession: 'inactive',
    sourceFrameGeneration: 0,
    views: Object.freeze([]),
  });
  const sourceFrames = new WeakMap<
    WaterInfoPublicationInput,
    {
      readonly frame: WaterInfoSourceFrame;
      submitted: boolean;
    }
  >();
  const bodyTimes = new Map<string, Map<string, number>>();
  return {
    identity: WATER_INFO_FEATURE_IDENTITY,
    inactiveSourceData,
    profileWorkNames: WATER_INFO_PROFILE_WORK,
    placement: 'scene',
    assetDependencies: waterInfoMaterialDependencies,
    extract(context) {
      const built = buildWaterInfoSourceFrame(context, bodyTimes);
      if (!built.ok) return built;
      const liveViews = new Set(built.value.frame.views.map((view) => view.viewIdentity));
      for (const viewIdentity of bodyTimes.keys())
        if (!liveViews.has(viewIdentity)) bodyTimes.delete(viewIdentity);
      if (!context.world.hasResource(WATER_SYSTEM_RESOURCE)) return ok(inactiveSourceData);
      sourceFrames.set(built.value.input, { frame: built.value.frame, submitted: false });
      return ok(built.value.input);
    },
    plan() {
      return ok({ work: [] });
    },
    onSourceFrameSubmitted(input, feedback, submission) {
      if (!isWaterInfoPublicationInput(input) || !isWaterInfoSourceFeedback(feedback)) return;
      const receipt = feedback;
      const matchesSourceReceipt = (): boolean =>
        receipt.sourceSession === input.sourceSession &&
        receipt.sourceFrameGeneration === input.sourceFrameGeneration;
      if (!matchesSourceReceipt()) return;
      const source = sourceFrames.get(input);
      if (source === undefined) return;
      const sourceFrame = source.frame;
      for (const sourceView of sourceFrame.views) {
        const inputView = input.views.find(
          (candidate) => candidate.viewIdentity === sourceView.viewIdentity,
        );
        const feedbackView = receipt.views.find(
          (candidate) => candidate.viewIdentity === sourceView.viewIdentity,
        );
        if (
          inputView === undefined ||
          feedbackView === undefined ||
          inputView.sourceFrameGeneration !== input.sourceFrameGeneration
        )
          continue;
        const targets = acceptedWaterInfoTargets(inputView, feedbackView, submission);
        if (!targets) continue;
        for (const { system, capture } of sourceView.captures) {
          const targetFormat = targetFormatForContext(capture.context.format);
          const target = targets.get(targetFormat);
          if (target?.write !== true || !waterInfoCaptureIsCurrent(system, capture)) continue;
          acceptSubmittedWaterInfoGround(system, capture.zoneGuid, capture.groundGeneration, true);
          const acceptSubmittedSourceBodies = (): void => {
            for (const bodyInput of inputView.bodies) {
              if (
                bodyInput.worldIdentity !== capture.worldIdentity ||
                bodyInput.worldId !== capture.worldId ||
                bodyInput.zoneGuid !== capture.zoneGuid ||
                bodyInput.zoneGeneration !== capture.zone.generation ||
                bodyInput.targetFormat !== targetFormat
              )
                continue;
              acceptCapturedWaterBody(
                system,
                bodyInput,
                capture.zone,
                feedbackView.receiverFrameGeneration,
                capture.context.sourceDigest,
              );
            }
          };
          acceptSubmittedSourceBodies();
        }
        const submittedSourceBodyTimes = () => {
          const viewTimes = new Map<string, number>();
          for (const row of inputView.bodies) {
            const ownerKey = waterBodyOwnerKey(
              row.worldIdentity,
              row.bodyGuid,
              row.bodyGeneration,
              row.zoneGeneration,
            );
            viewTimes.set(ownerKey, row.waveBody.timeSeconds);
          }
          for (const { worldIdentity, owner, timeSeconds } of inputView.meshOwners) {
            const ownerKey = waterBodyOwnerKey(
              worldIdentity,
              owner.bodyGuid,
              owner.bodyGeneration,
              owner.zoneGeneration,
            );
            viewTimes.set(ownerKey, timeSeconds);
          }
          return viewTimes;
        };
        const viewTimes = submittedSourceBodyTimes();
        bodyTimes.set(sourceView.viewIdentity, viewTimes);
      }
      source.submitted = true;
    },
    onSourceFrameCompleted(input, completion, feedback, submission) {
      const source = sourceFrames.get(input);
      sourceFrames.delete(input);
      if (
        source?.submitted !== true ||
        !isWaterInfoPublicationInput(input) ||
        !isWaterInfoSourceFeedback(feedback) ||
        feedback.sourceSession !== input.sourceSession ||
        feedback.sourceFrameGeneration !== input.sourceFrameGeneration
      )
        return;
      for (const sourceView of source.frame.views) {
        const inputView = input.views.find((view) => view.viewIdentity === sourceView.viewIdentity);
        const feedbackView = feedback.views.find(
          (view) => view.viewIdentity === sourceView.viewIdentity,
        );
        if (
          inputView === undefined ||
          feedbackView === undefined ||
          feedbackView.deviceGeneration !== completion.deviceGeneration ||
          feedbackView.receiverFrameGeneration !== completion.frameId ||
          !acceptedWaterInfoTargets(inputView, feedbackView, submission)
        )
          continue;
        for (const { system, worldIdentity, candidate } of sourceView.candidates) {
          const candidateKey = feedbackCandidateKey({
            worldIdentity,
            zoneGuid: candidate.zoneGuid,
            zoneGeneration: candidate.zoneGeneration,
            publicationGeneration: candidate.publicationGeneration,
          });
          if (
            !feedbackView.meshCandidates.some((row) => feedbackCandidateKey(row) === candidateKey)
          )
            continue;
          const capture = sourceView.captures.find(
            (row) =>
              row.system === system &&
              row.capture.zoneGuid === candidate.zoneGuid &&
              row.capture.zone.generation === candidate.zoneGeneration &&
              targetFormatForContext(row.capture.context.format) === candidate.waterInfoFormat,
          );
          if (capture === undefined) continue;
          const exactClosure = meshCandidateExactClosure(
            candidate,
            capture.capture.worldIdentity,
            (ownerKey, owner) => {
              const bodyInput = inputView.bodies.find((row) => row.ownerKey === ownerKey);
              return (
                bodyInput !== undefined &&
                bodyInput.bodyGeneration === owner.ownerGeneration &&
                bodyInput.zoneGuid === candidate.zoneGuid &&
                bodyInput.zoneGeneration === candidate.zoneGeneration &&
                bodyInput.targetFormat === candidate.waterInfoFormat
              );
            },
          );
          if (exactClosure) acceptWaterMeshViewForRenderer(system, candidate);
        }
      }
    },
    onSourceFrameDiscarded(input) {
      sourceFrames.delete(input);
    },
  };
}

function meshCandidateExactClosure(
  candidate: ReturnType<typeof waterMeshCandidateViewsForRenderer>[number],
  worldIdentity: string,
  matches: (
    ownerKey: string,
    owner: { readonly ownerGuid: string; readonly ownerGeneration: number },
  ) => boolean,
): boolean {
  const owners = candidate.receipt.buckets.flatMap((bucket) => bucket.ownerDraws);
  return owners.every(
    (owner) =>
      candidate.sourceGenerations[owner.ownerGuid] === owner.ownerGeneration &&
      matches(
        waterBodyOwnerKey(
          worldIdentity,
          owner.ownerGuid,
          owner.ownerGeneration,
          candidate.zoneGeneration,
        ),
        owner,
      ),
  );
}

export function isWaterInfoBodyGeometryAccepted(
  body: Pick<WaterBodySnapshot, 'dirty' | 'outputs' | 'outputGenerations' | 'outputReceipts'>,
): boolean {
  const receipt = body.outputReceipts.geometry;
  return (
    !body.dirty.has('geometry') &&
    body.outputs.geometry === 'ready' &&
    receipt !== undefined &&
    receipt.outputGeneration === body.outputGenerations.geometry
  );
}

export function isWaterInfoGroundCurrent(
  ground: WaterZoneGroundSnapshot | undefined,
  zoneGeneration: number,
): boolean {
  return ground === undefined || ground.zoneGeneration === zoneGeneration;
}

export function acceptSubmittedWaterInfoGround(
  system: Pick<WaterSystem, 'acceptZoneGround'>,
  zoneGuid: string,
  groundGeneration: number | undefined,
  targetWritten: boolean,
): void {
  if (groundGeneration === undefined || !targetWritten) return;
  system.acceptZoneGround(zoneGuid, groundGeneration);
}

function waterInfoCaptureIsCurrent(
  system: WaterSystem,
  capture: Pick<WaterInfoZoneRasterInput, 'zone' | 'zoneGuid' | 'groundGeneration'>,
): boolean {
  const zone = system.zoneSnapshots().find((zone) => zone.guid === capture.zoneGuid);
  const ground = system.zoneGroundQuerySnapshot(capture.zoneGuid);
  return (
    zone?.generation === capture.zone.generation &&
    (capture.groundGeneration === undefined
      ? ground === undefined
      : ground?.pending === false &&
        ground.generation === capture.groundGeneration &&
        ground.zoneGeneration === capture.zone.generation)
  );
}

function acceptCapturedWaterBody(
  system: WaterSystem,
  row: Pick<WaterInfoDescriptorRow, 'bodyGuid' | 'bodyGeneration' | 'outputGeneration'>,
  zone: WaterZoneSnapshot,
  generation: number,
  digest: string,
): void {
  const body = system.snapshot(row.bodyGuid);
  if (
    body?.sceneGeneration === row.bodyGeneration &&
    body.outputGenerations.waterInfo === row.outputGeneration &&
    body.asset.flags.affectsWaterInfo === true &&
    body.binding.kind === 'bound' &&
    body.binding.zoneGuid === zone.guid &&
    body.binding.zoneGeneration === zone.generation
  )
    system.acceptOutput(row.bodyGuid, 'waterInfo', row.outputGeneration, { generation, digest });
}

const WATER_INFO_CAPTURE_DEFERRED = Symbol('water-info-capture-deferred');

function bodyMesh(
  snapshot: WaterBodySnapshot,
  field: 'waterInfoMeshGuid' | 'dilatedWaterInfoMeshGuid',
): { readonly mesh: WaterDependencyMeshView; readonly version: string } | undefined {
  const guid = snapshot.asset[field];
  if (guid === undefined) return undefined;
  const dependency = snapshot.dependencies.find(
    (row) =>
      row.kind === 'mesh' && row.field === field && row.guid.toLowerCase() === guid.toLowerCase(),
  );
  const mesh =
    dependency?.status === 'valid'
      ? waterDependencyMeshView(dependency.payload, dependency.payloadArrayKinds)
      : undefined;
  if (mesh === undefined) return undefined;
  return { mesh, version: snapshot.outputReceipts.geometry?.digest ?? snapshot.sourceVersion };
}

function riverFlowXZByVertex(
  snapshot: WaterBodySnapshot,
  mesh: WaterDependencyMeshView,
): Float32Array | undefined {
  if (snapshot.asset.type !== 'river') return undefined;
  const positions = mesh.position;
  const colors = mesh.color;
  if (colors === undefined || colors.count !== positions.count) return undefined;
  const result = new Float32Array(positions.count * 2);
  const matrix = snapshot.worldMatrixM;
  // River WaterInfo MeshAsset color is the accepted per-vertex flow encoding:
  // R stores speed / 10.24 and G stores the local tangent angle / 2pi.
  for (let vertex = 0; vertex < positions.count; vertex += 1) {
    const colorOffset = colors.offset + vertex * colors.stride;
    if (
      !Number.isFinite(colors.data[colorOffset]) ||
      !Number.isFinite(colors.data[colorOffset + 1])
    )
      return undefined;
    const speed =
      Math.max(0, Math.min(1, requireWaterValue(colors.data[colorOffset]))) *
      MAX_VELOCITY_M_PER_SEC;
    const angle = requireWaterValue(colors.data[colorOffset + 1]) * Math.PI * 2;
    const dx =
      requireWaterValue(matrix[0]) * Math.cos(angle) +
      requireWaterValue(matrix[8]) * Math.sin(angle);
    const dz =
      requireWaterValue(matrix[2]) * Math.cos(angle) +
      requireWaterValue(matrix[10]) * Math.sin(angle);
    const length = Math.hypot(dx, dz);
    if (length > 1e-6) {
      result[vertex * 2] = (dx / length) * speed;
      result[vertex * 2 + 1] = (dz / length) * speed;
    }
  }
  return result;
}

function meshWorldYBounds(
  snapshot: WaterBodySnapshot,
  mesh: WaterDependencyMeshView,
): readonly [number, number] | undefined {
  const positions = mesh.position;
  const matrix = snapshot.worldMatrixM;
  const verticalWaveScale = Math.hypot(
    requireWaterValue(matrix[1]),
    requireWaterValue(matrix[5]),
    requireWaterValue(matrix[9]),
  );
  let minimum = Number.POSITIVE_INFINITY;
  let maximum = Number.NEGATIVE_INFINITY;
  for (let vertex = 0; vertex < positions.count; vertex++) {
    const offset = positions.offset + vertex * positions.stride;
    const y =
      requireWaterValue(matrix[1]) * requireWaterValue(positions.data[offset]) +
      requireWaterValue(matrix[5]) * requireWaterValue(positions.data[offset + 1]) +
      requireWaterValue(matrix[9]) * requireWaterValue(positions.data[offset + 2]) +
      requireWaterValue(matrix[13]);
    minimum = Math.min(minimum, y);
    maximum = Math.max(maximum, y);
  }
  const waveExtent = snapshot.asset.maxWaveHeightM * verticalWaveScale;
  return [minimum - waveExtent, maximum + waveExtent];
}

function zoneViewBounds(
  zone: WaterZoneSnapshot,
  cameraPosition: readonly [number, number, number],
  system: WaterSystem,
  viewIdentity: string,
): { centerXZ: readonly [number, number]; extentXZ: readonly [number, number] } {
  const window = system.zoneViewWindow(zone.guid, viewIdentity, cameraPosition);
  if (!window) throw new Error('Accepted Water Zone window is unavailable');
  return window;
}

function isWaterInfoBodySourceReady(
  body: WaterBodySnapshot,
  geometryReceipt: WaterBodySnapshot['outputReceipts']['geometry'],
): boolean {
  return !(
    !isWaterInfoBodyGeometryAccepted(body) ||
    !geometryReceipt ||
    body.dependencies.some(
      (dependency) =>
        isWaterInfoSourceDependency(dependency.field) && dependency.status === 'pending',
    ) ||
    bodyWaveDependencyPending(body)
  );
}

function acceptedBodySources(
  bodies: readonly WaterBodySnapshot[],
  zone: WaterZoneSnapshot,
):
  | {
      sources: (WaterInfoTriangleSource & { readonly body: WaterBodySnapshot })[];
      bodyVersions: string[];
      waterMin: number;
      waterMax: number;
      hasWaterInfoParticipants: boolean;
    }
  | RenderError
  | typeof WATER_INFO_CAPTURE_DEFERRED
  | undefined {
  const sources: (WaterInfoTriangleSource & { readonly body: WaterBodySnapshot })[] = [];
  const bodyVersions: string[] = [];
  if (bodies.length === 0) return undefined;
  let waterMin = Number.POSITIVE_INFINITY;
  let waterMax = Number.NEGATIVE_INFINITY;
  for (const body of bodies) {
    if (!body.asset.flags.affectsWaterInfo) continue;
    const geometryReceipt = body.outputReceipts.geometry;
    if (!isWaterInfoBodySourceReady(body, geometryReceipt)) return WATER_INFO_CAPTURE_DEFERRED;
    if (geometryReceipt === undefined) return WATER_INFO_CAPTURE_DEFERRED;
    const undilated = bodyMesh(body, 'waterInfoMeshGuid');
    if (undilated === undefined)
      return featureFailure('accepted versioned waterInfoMeshGuid MeshAsset dependency', {
        zoneGuid: zone.guid,
        bodyGuid: body.guid,
        meshGuid: body.asset.waterInfoMeshGuid,
      });
    const flowXZByVertex = riverFlowXZByVertex(body, undilated.mesh);
    if (body.asset.type === 'river' && flowXZByVertex === undefined)
      return featureFailure('per-vertex flow data for the accepted River WaterInfo mesh', {
        zoneGuid: zone.guid,
        bodyGuid: body.guid,
        meshGuid: body.asset.waterInfoMeshGuid,
      });
    sources.push({
      body,
      mesh: undilated.mesh,
      worldMatrixM: body.worldMatrixM,
      kind: 'water',
      ...(flowXZByVertex === undefined ? {} : { flowXZByVertex }),
    });
    bodyVersions.push(
      JSON.stringify([body.guid, body.sceneGeneration, geometryReceipt.digest, undilated.version]),
    );
    if (body.asset.dilatedWaterInfoMeshGuid !== undefined) {
      const dilated = bodyMesh(body, 'dilatedWaterInfoMeshGuid');
      if (dilated === undefined)
        return featureFailure('accepted versioned dilatedWaterInfoMeshGuid MeshAsset dependency', {
          zoneGuid: zone.guid,
          bodyGuid: body.guid,
          meshGuid: body.asset.dilatedWaterInfoMeshGuid,
        });
      sources.push({
        body,
        mesh: dilated.mesh,
        worldMatrixM: body.worldMatrixM,
        kind: 'dilation',
      });
      bodyVersions.push(JSON.stringify([body.guid, 'd', dilated.version]));
    }
    const meshBounds = meshWorldYBounds(body, undilated.mesh);
    if (meshBounds === undefined)
      return featureFailure(
        'finite accepted WaterInfo mesh positions for vertical capture bounds',
        { zoneGuid: zone.guid, bodyGuid: body.guid, meshGuid: body.asset.waterInfoMeshGuid },
      );
    waterMin = Math.min(waterMin, meshBounds[0]);
    waterMax = Math.max(waterMax, meshBounds[1]);
  }
  const hasWaterInfoParticipants = sources.length > 0;
  if (!Number.isFinite(waterMin) || !Number.isFinite(waterMax)) {
    // Fixed-height bodies still need a current descriptor row, but cannot define B-channel normalization.
    waterMin = 0;
    waterMax = 0;
  }
  if (hasWaterInfoParticipants && waterMin === waterMax) {
    waterMin -= 5e-5;
    waterMax += 5e-5;
  }
  return { sources, bodyVersions, waterMin, waterMax, hasWaterInfoParticipants };
}

const STANDARD_WATER_INFO_PROGRAM = 'forgeax_material::water_info_raster_water';

function resolveWaterInfoMaterial(
  context: RenderFeatureExtractContext,
  worldId: number,
  guid: string,
): Result<WaterInfoWaterDraw['material'], RenderError> {
  const assets = context.world?.assets;
  if (assets === undefined)
    return err(
      featureFailure('ordinary loaded WaterInfo material', {
        worldId,
        guid,
        reason: 'asset-owner-unavailable',
      }),
    );
  const registry = runtimeAssetRegistry(assets);
  const handle = runtimeAssetReference(registry, guid);
  const captured =
    handle === undefined ? undefined : captureFeatureSourceAssetVersion(context, handle);
  if (handle === undefined || captured?.ok !== true || captured.value.value.kind !== 'material')
    return err(
      featureFailure('ordinary loaded WaterInfo material', {
        worldId,
        guid,
        reason: 'material-unavailable',
      }),
    );
  const { revision, value: material } = captured.value;
  const pass = material.passes?.find(
    (candidate) => materialPassLightMode(candidate) === 'WaterInfo',
  );
  if (pass === undefined)
    return err(
      featureFailure('explicit WaterInfo material pass', { worldId, guid, reason: 'pass-missing' }),
    );
  // A receiver without cooked material programs draws the standard WaterInfo program itself.
  if (context.materialContext === undefined) {
    const program = (pass as { readonly program?: { readonly module?: unknown } }).program;
    if (program?.module === STANDARD_WATER_INFO_PROGRAM) return ok(undefined);
    return err(
      featureFailure('standard WaterInfo program on a receiver without cooked material programs', {
        worldId,
        guid,
        reason: 'program-unsupported',
      }),
    );
  }
  try {
    const program = materialProgramSelectionsForMaterial(
      material,
      registry,
      context.materialContext,
    )?.find((candidate) => candidate.pass === pass.name);
    const abi = program?.abi;
    if (
      program === undefined ||
      abi === undefined ||
      (abi.bindings !== 'group-0' && abi.bindings !== 'render-material') ||
      abi.sceneDepth !== undefined ||
      abi.vertexInputs.length !== 2 ||
      !abi.vertexInputs.some((input) => input.location === 0 && input.format === 'float32x4') ||
      !abi.vertexInputs.some((input) => input.location === 1 && input.format === 'float32x2')
    )
      return err(
        featureFailure('cooked WaterInfo position/flow material ABI', {
          worldId,
          guid,
          reason: 'abi-unavailable',
        }),
      );
    return ok({
      handle,
      revision,
      shader: program.specializationKey,
      bindings: abi.bindings,
      renderState: {
        cullMode: 'none',
        depthCompare: 'greater',
        depthWriteEnabled: true,
        ...pass.renderState,
      },
    });
  } catch (cause) {
    return err(
      featureFailure('WaterInfo material specialization cooked for this renderer', {
        worldId,
        guid,
        cause,
      }),
    );
  }
}

function waterInfoMaterialDependencies(data: WaterInfoPublicationInput): number[] {
  return data.views.flatMap((view) =>
    view.captures.flatMap((capture) =>
      (capture.waterDraws ?? []).flatMap((draw) =>
        draw.material === undefined ? [] : [draw.material.handle],
      ),
    ),
  );
}

function collectZoneRasterInput(
  worldId: number,
  worldIdentity: string,
  viewId: string,
  cameraPosition: readonly [number, number, number],
  zone: WaterZoneSnapshot,
  system: WaterSystem,
  extractContext: RenderFeatureExtractContext,
  expectedGround: WaterZoneGroundQuerySnapshot | undefined,
  bodies: readonly WaterBodySnapshot[],
): WaterInfoZoneRasterInput | RenderError | typeof WATER_INFO_CAPTURE_DEFERRED | undefined {
  if (expectedGround?.pending === true) return WATER_INFO_CAPTURE_DEFERRED;
  if (!waterInfoZoneTransformSupported(zone.worldMatrixM))
    return featureFailure(
      'axis-aligned WaterZone transform supported by the published center/extent descriptor ABI',
      { zoneGuid: zone.guid, worldMatrixM: zone.worldMatrixM },
    );
  const local = zone.asset.waterInfo.localTessellation;
  const qualifiedZoneGuid = JSON.stringify([worldIdentity, zone.guid]);
  const selected = acceptedBodySources(bodies, zone);
  if (selected === undefined || selected === WATER_INFO_CAPTURE_DEFERRED) return selected;
  if ('code' in selected) return selected;
  const ground = system.zoneGroundSnapshot(
    zone.guid,
    extractContext.beginProfileWork === undefined
      ? undefined
      : { begin: extractContext.beginProfileWork },
  );
  const currentGround = system.zoneGroundQuerySnapshot(zone.guid);
  const matchesGroundGeneration = (): boolean =>
    !(
      currentGround?.pending === true ||
      expectedGround?.generation !== currentGround?.generation ||
      expectedGround?.zoneGeneration !== currentGround?.zoneGeneration ||
      ground?.generation !== currentGround?.generation ||
      ground?.zoneGeneration !== currentGround?.zoneGeneration ||
      !isWaterInfoGroundCurrent(ground, zone.generation)
    );
  if (!matchesGroundGeneration()) return WATER_INFO_CAPTURE_DEFERRED;
  const terrains: WaterInfoTerrainSource[] = [];
  let groundMin = Number.POSITIVE_INFINITY;
  let groundMax = Number.NEGATIVE_INFINITY;
  const appendAcceptedGround = () => {
    for (const provider of ground?.providers ?? []) {
      const terrain = (provider as typeof provider & { readonly terrainAsset?: TerrainAsset })
        .terrainAsset;
      if (terrain === undefined || terrain.kind !== 'terrain')
        return featureFailure(
          'version-matched accepted TerrainAsset on every intersecting Zone provider',
          {
            zoneGuid: zone.guid,
            terrainGuid: provider.terrainGuid,
            terrainVersion: provider.terrainVersion,
          },
        );
      if (
        !(
          terrain.columns >= 2 &&
          terrain.rows >= 2 &&
          terrain.spacing > 0 &&
          terrain.heights.length === terrain.columns * terrain.rows &&
          provider.worldMatrixM.length === 16
        )
      )
        return featureFailure('non-empty top-view triangles from accepted TerrainAsset', {
          zoneGuid: zone.guid,
          terrainGuid: provider.terrainGuid,
        });
      terrains.push({ terrain, worldMatrixM: provider.worldMatrixM });
      for (let z = 0; z < terrain.rows; z += 1)
        for (let x = 0; x < terrain.columns; x += 1) {
          const height =
            requireWaterValue(provider.worldMatrixM[1]) * x * terrain.spacing +
            requireWaterValue(provider.worldMatrixM[5]) *
              requireWaterValue(terrain.heights[z * terrain.columns + x]) +
            requireWaterValue(provider.worldMatrixM[9]) * z * terrain.spacing +
            requireWaterValue(provider.worldMatrixM[13]);
          groundMin = Math.min(groundMin, height);
          groundMax = Math.max(groundMax, height);
        }
    }
    return undefined;
  };
  const groundFailure = appendAcceptedGround();
  if (groundFailure !== undefined) return groundFailure;
  if (!Number.isFinite(groundMin)) {
    groundMin = selected.waterMin - WATER_FALLBACK_DEPTH_M;
    groundMax = selected.waterMax;
  }
  // Empty-water targets have no B samples; extend only their synthetic upper bound for ground A encoding.
  const waterYMaxM = selected.hasWaterInfoParticipants
    ? selected.waterMax
    : Math.max(selected.waterMax, groundMax);
  const bounds = zoneViewBounds(zone, cameraPosition, system, viewId);
  const centerXZ = bounds.centerXZ;
  const sourceDigest = JSON.stringify([
    zone.generation,
    selected.bodyVersions,
    ground?.generation ?? 0,
    ground?.providers.map((row) => [row.terrainGuid, row.terrainVersion]) ?? [],
    centerXZ,
    bounds.extentXZ,
  ]);
  const captureZM = Math.max(waterYMaxM, groundMax) + UNDERGROUND_DILATION_OFFSET_M;
  const context: WaterInfoPublicationContext = Object.freeze({
    zoneGuid: qualifiedZoneGuid,
    viewId: local ? viewId : 'shared',
    centerXZ,
    extentXZ: bounds.extentXZ,
    waterYMinM: selected.waterMin,
    waterYMaxM,
    groundYMinM: groundMin,
    maxVelocityMPerSec: MAX_VELOCITY_M_PER_SEC,
    format: zone.asset.waterInfo.format,
    widthPx: zone.asset.waterInfo.resolution.widthPx,
    heightPx: zone.asset.waterInfo.resolution.heightPx,
    blurRadius: Math.min(16, Math.max(0, Math.round(zone.asset.waterInfo.blurRadius))),
    zoneGeneration: zone.generation,
    sourceDigest,
  });
  const project = waterInfoRasterProjection(context, captureZM);
  const waterVertices: number[] = [],
    dilationVertices: number[] = [],
    groundVertices: number[] = [];
  for (const terrain of terrains) appendWaterInfoGroundVertices(groundVertices, terrain, project);
  const projectWaterMaterialDraws = () => {
    const waterDraws: WaterInfoWaterDraw[] = [];
    for (const source of selected.sources) {
      if (source.kind === 'dilation') {
        appendWaterInfoMeshVertices(dilationVertices, source, project);
        continue;
      }
      const firstVertex = waterVertices.length / 6;
      appendWaterInfoMeshVertices(waterVertices, source, project);
      const vertexCount = waterVertices.length / 6 - firstVertex;
      const body = source.body;
      let material: WaterInfoWaterDraw['material'];
      if (body.asset.waterInfoMaterialGuid !== undefined) {
        const resolved = resolveWaterInfoMaterial(
          extractContext,
          worldId,
          body.asset.waterInfoMaterialGuid,
        );
        if (!resolved.ok) return err(resolved.error);
        material = resolved.value;
      }
      waterDraws.push({
        bodyGuid: body.guid,
        bodyGeneration: body.sceneGeneration,
        firstVertex,
        vertexCount,
        ...(material === undefined ? {} : { material }),
      });
    }
    return ok(waterDraws);
  };
  const drawResult = projectWaterMaterialDraws();
  if (!drawResult.ok) return drawResult.error;
  const waterDraws = drawResult.value;
  return {
    worldId,
    worldIdentity,
    zoneGuid: zone.guid,
    zone,
    ...(ground === undefined ? {} : { groundGeneration: ground.generation }),
    context: {
      ...context,
      sourceDigest: JSON.stringify([
        sourceDigest,
        waterDraws.map((draw) => [
          draw.bodyGuid,
          draw.material?.handle,
          draw.material?.revision,
          draw.material?.shader,
        ]),
      ]),
    },
    waterVertices: new Float32Array(waterVertices),
    waterDraws,
    groundVertices: new Float32Array(groundVertices),
    dilationVertices: new Float32Array(dilationVertices),
    captureZM,
  };
}

import {
  cloneWaterWaveUploadBody,
  featureFailure,
  isNonEmptyWireString,
  isWaterInfoPublicationInput,
  isWaterInfoSourceFeedback,
  isWaterInfoWireRecord,
  isWireWaterDraws,
  MAX_VELOCITY_M_PER_SEC,
  targetFormatForContext,
  UNDERGROUND_DILATION_OFFSET_M,
  WATER_INFO_FEATURE_IDENTITY,
  type WaterInfoDescriptorRow,
  type WaterInfoPublicationContext,
  type WaterInfoPublicationInput,
  type WaterInfoPublicationInputView,
  type WaterInfoPublicationWaveBody,
  type WaterInfoSourceAvailability,
  type WaterInfoSourceFeedback,
  type WaterInfoWaterDraw,
  waterInfoTargetDigest,
  waterInfoTargetRosterIsValid,
} from './water-info-publication-work';
