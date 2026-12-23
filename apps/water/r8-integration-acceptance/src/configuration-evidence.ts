import type { AssetRegistry } from '@forgeax/engine/assets-runtime';
import type { EntityHandle } from '@forgeax/engine/ecs';
import type { inspectPhysicsCapabilities } from '@forgeax/engine/physics';
import type { FrameReceipt, RenderInspection } from '@forgeax/engine/render';
import type { AssetHandle, MaterialAsset, MaterialValue } from '@forgeax/engine/types';
import {
  type WaterBodySnapshot,
  WaterQueryFlags,
  type WaterSystem,
  type WaterZoneMeshPublication,
  type WaterZoneSnapshot,
} from '@forgeax/engine/water';
import {
  inspectWaterRenderCapabilities,
  type WaterRenderCapabilities,
} from '@forgeax/engine/water/render';
import { requireDemoValue } from '../../runtime-input';

export interface WaterGraphResourceView {
  readonly label: string;
  readonly physicalAllocationKey?: string;
  readonly descriptor: {
    readonly kind: string;
    readonly size?: number;
    readonly format?: string;
  };
}

export interface WaterGraphInfoRowView {
  readonly bodyGuid: string;
  readonly bodyGeneration: number;
  readonly zoneGuid: string;
  readonly zoneGeneration: number;
  readonly targetName: string;
}

export interface WaterGraphInfoTargetView {
  readonly targetName: string;
  readonly graphResourceVersion: string;
}

export interface WaterGraphInfoPublicationView {
  readonly frameGeneration: number;
  readonly deviceGeneration: number;
  readonly viewIdentity: string;
  readonly unavailable: readonly string[];
  readonly rows: readonly WaterGraphInfoRowView[];
  readonly targets: readonly WaterGraphInfoTargetView[];
}

export interface WaterGraphInspectionView {
  readonly generation?: number;
  readonly resources?: readonly WaterGraphResourceView[];
  readonly waterInfo?: readonly WaterGraphInfoPublicationView[];
}

export interface DemoFluidInstanceInspection {
  readonly kind: 'active' | 'disabled';
  readonly enabled: boolean;
  readonly queuedImpulses: number;
}

export type ZoneMeshReadFn = (
  zoneGuid: string,
  viewIdentity: string,
) => WaterZoneMeshPublication | undefined;

export function readWaterGraph(
  inspection: RenderInspection | undefined,
): WaterGraphInspectionView | undefined {
  return (inspection as { readonly waterGraph?: WaterGraphInspectionView } | undefined)
    ?.waterGraph;
}

export type ConfigurationSourceCandidate = {
  zoneRevision: number;
  zoneGenerationBefore: number;
  expectedZone: WaterZoneSnapshot['asset'];
  bodyRevisions: readonly number[];
  waveSetGuid: string;
};

export function bodyEvidence(snapshot: WaterBodySnapshot | undefined) {
  return (
    snapshot && {
      guid: snapshot.guid,
      sourceAssetGuid: snapshot.sourceAssetGuid,
      instanceEntity: snapshot.instanceEntity,
      sourceVersion: snapshot.sourceVersion,
      sourcePublication: snapshot.sourcePublication,
      sceneGeneration: snapshot.sceneGeneration,
      worldMatrixM: snapshot.worldMatrixM,
      binding: snapshot.binding,
      asset: {
        type: snapshot.asset.type,
        waveSetGuid: snapshot.asset.waveSetGuid,
        baseHeightM: snapshot.asset.baseHeightM,
        surfaceMaterialGuid: snapshot.asset.surfaceMaterialGuid,
        flags: snapshot.asset.flags,
      },
      dirty: snapshot.dirty,
      dependencies: snapshot.dependencies.map((dependency) => ({
        guid: dependency.guid,
        kind: dependency.kind,
        field: dependency.field,
        status: dependency.status,
        failure: dependency.failure,
      })),
    }
  );
}

export function materialDrawEvidence(
  inspection: RenderInspection,
  handles: readonly number[],
  revisions: readonly number[],
  requireDrawReceipt = false,
) {
  const expected = new Map<number, number>(
    handles.flatMap((handle, index) => {
      const revision = revisions[index];
      return revision === undefined ? [] : [[handle, revision] as const];
    }),
  );
  return inspection.meshMaterialBindings.flatMap((draw) =>
    draw.bindings.flatMap((binding) => {
      const expectedRevision = expected.get(binding.handle),
        receipt = binding.drawReceipt,
        actualRevision = binding.sourceRevision;
      return expectedRevision === undefined || (requireDrawReceipt && receipt === undefined)
        ? []
        : [
            {
              handle: binding.handle,
              expectedRevision,
              actualRevision,
              frameId: receipt?.frameId,
              deviceGeneration: receipt?.deviceGeneration,
              graphGeneration: receipt?.graphGeneration,
            },
          ];
    }),
  );
}

export function logicalBudget(inspection: RenderInspection) {
  const waterGraph = readWaterGraph(inspection);
  const resources = waterGraph?.resources ?? [];
  const declaredBufferBytes = resources.reduce(
    (sum, resource) =>
      resource.descriptor.kind === 'buffer' && typeof resource.descriptor.size === 'number'
        ? sum + resource.descriptor.size
        : sum,
    0,
  );
  return {
    graphGeneration: waterGraph?.generation ?? null,
    resourceCount: resources.length,
    textureCount: resources.filter((resource) => resource.descriptor.kind === 'texture').length,
    bufferCount: resources.filter((resource) => resource.descriptor.kind === 'buffer').length,
    declaredBufferBytes,
    resources: resources.map((resource) => ({
      label: resource.label,
      kind: resource.descriptor.kind,
      format: resource.descriptor.format ?? null,
      physicalAllocationKey: resource.physicalAllocationKey ?? null,
    })),
    generationAllocation: inspection.renderGraphGenerationAllocation ?? null,
  };
}

export function configurationWaterInfoPublication(
  acceptedZone: (WaterZoneSnapshot | undefined),
  snapshots: readonly (WaterBodySnapshot | undefined)[],
  receipt: FrameReceipt,
  inspection: RenderInspection,
): WaterGraphInfoPublicationView | undefined {
  const publication =
    acceptedZone &&
    readWaterGraph(inspection)?.waterInfo?.find(
      (row) =>
        row.frameGeneration === receipt.frameId &&
        row.deviceGeneration === receipt.deviceGeneration &&
        snapshots.every(
          (snapshot) =>
            snapshot !== undefined &&
            row.rows.some(
              (info) =>
                info.bodyGuid === snapshot.guid &&
                info.bodyGeneration === snapshot.sceneGeneration &&
                info.zoneGuid === acceptedZone.guid &&
                info.zoneGeneration === acceptedZone.generation &&
                row.targets.some(
                  (target) =>
                    target.targetName === info.targetName && target.graphResourceVersion.length > 0,
                ),
            ),
        ),
    );
  return publication;
}

export function checkConfigurationSource(
  candidate: ConfigurationSourceCandidate,
  acceptedZone: (WaterZoneSnapshot | undefined),
  snapshots: readonly (WaterBodySnapshot | undefined)[],
  blockers: string[],
) {
  if (!acceptedZone || acceptedZone.generation <= candidate.zoneGenerationBefore)
    blockers.push('zone-revision');
  const zoneSettings = (asset: WaterZoneSnapshot['asset']) => ({
    tessellationFactor: asset.tessellationFactor,
    tileSizeM: asset.tileSizeM,
    lodScale: asset.lodScale,
    extentM: asset.extentM,
    waterInfo: asset.waterInfo,
    farMaterialGuid: asset.farMaterialGuid,
  });
  if (
    !acceptedZone ||
    JSON.stringify(zoneSettings(acceptedZone.asset)) !==
      JSON.stringify(zoneSettings(candidate.expectedZone))
  )
    blockers.push('effective-zone-settings');
  if (
    snapshots.some(
      (snapshot, index) =>
        !snapshot ||
        snapshot.sourceVersion !== String(candidate.bodyRevisions[index]) ||
        snapshot.asset.waveSetGuid !== candidate.waveSetGuid ||
        snapshot.binding.kind !== 'bound' ||
        snapshot.binding.zoneGeneration !== acceptedZone?.generation,
    )
  )
    blockers.push('body-revisions');
}

export type ConfigurationMode =
  | 'Q0'
  | 'Q1'
  | 'Q2'
  | 'Q3'
  | 'Q4'
  | 'R1'
  | 'R5'
  | 'R6'
  | 'R7-bake'
  | 'R7-fft';
type ConfigurationProduct = { bodies: { ocean: { surface: string } }; far: string };
type CompletedReceipt = Pick<FrameReceipt, 'frameId' | 'deviceGeneration' | 'graphGeneration'>;
type ZoneMesh = WaterZoneMeshPublication | undefined;
export interface ConfigurationCompletionCandidate extends ConfigurationSourceCandidate {
  mode: ConfigurationMode;
  frameAfter: number;
  deviceGeneration: number;
  materialHandles: readonly number[];
  materialRevisions: readonly number[];
  legacyFluidEnabled: boolean;
  blockers: readonly string[];
}
export interface ConfigurationCompletionSources {
  zone: (WaterZoneSnapshot | undefined);
  bodies: readonly (WaterBodySnapshot | undefined)[];
  readMesh: ZoneMeshReadFn;
  legacy: DemoFluidInstanceInspection | undefined;
  appearanceProducts: Record<'Q3' | 'Q4', ConfigurationProduct>;
  appearanceSourceVersion: () => string;
}

export function completedCpuWaterMesh(
  inspection: RenderInspection,
  receipt: CompletedReceipt | undefined,
  acceptedZone: (WaterZoneSnapshot | undefined),
  snapshots: readonly (WaterBodySnapshot | undefined)[],
  readMesh: ZoneMeshReadFn,
) {
  const renderer = inspectWaterRenderCapabilities(inspection);
  if (
    !receipt ||
    receipt.frameId !== inspection.frame.frameId ||
    receipt.deviceGeneration !== inspection.frame.deviceGeneration ||
    !acceptedZone
  )
    return undefined;
  const publication = readWaterGraph(inspection)?.waterInfo?.find(
    (row) =>
      row.frameGeneration === receipt.frameId &&
      row.deviceGeneration === receipt.deviceGeneration &&
      snapshots.every(
        (snapshot) =>
          snapshot !== undefined &&
          row.rows.some(
            (info) =>
              info.bodyGuid === snapshot.guid &&
              info.bodyGeneration === snapshot.sceneGeneration &&
              info.zoneGuid === acceptedZone.guid &&
              info.zoneGeneration === acceptedZone.generation,
          ),
      ),
  );
  if (
    !publication ||
    publication.unavailable.length > 0 ||
    renderer.waterInfoExecutionMode === 'disabled'
  )
    return undefined;
  const mesh = readMesh(acceptedZone.guid, publication.viewIdentity),
    raster = snapshots.filter((snapshot) => snapshot?.asset.flags.affectsWaterMesh);
  void raster;
  return mesh && mesh.zoneGeneration === acceptedZone.generation ? mesh : undefined;
}

export function configurationEvidence(
  candidate: ConfigurationCompletionCandidate,
  receipt: FrameReceipt,
  inspection: RenderInspection,
  sources: ConfigurationCompletionSources,
): ReturnType<typeof projectConfigurationEvidence> | undefined {
  const blockers: string[] = [],
    acceptedZone = sources.zone,
    snapshots = sources.bodies,
    facts = inspectWaterRenderCapabilities(inspection);
  const checkReceiptIdentity = () => {
    if (
      receipt.frameId <= candidate.frameAfter ||
      receipt.deviceGeneration !== candidate.deviceGeneration ||
      inspection.frame.frameId !== receipt.frameId ||
      inspection.frame.deviceGeneration !== receipt.deviceGeneration
    )
      blockers.push('receipt-identity');
  };
  checkReceiptIdentity();
  checkConfigurationSource(candidate, acceptedZone, snapshots, blockers);
  const publication = configurationWaterInfoPublication(
    acceptedZone,
    snapshots,
    receipt,
    inspection,
  );
  if (
    !publication ||
    publication.unavailable.length > 0 ||
    facts.waterInfoExecutionMode === 'disabled'
  )
    blockers.push('submitted-water-info');
  const mesh =
    publication && acceptedZone
      ? sources.readMesh(acceptedZone.guid, publication.viewIdentity)
      : undefined;
  const raster = snapshots.filter((snapshot) => snapshot?.asset.flags.affectsWaterMesh);
  void raster;
  if (!mesh || mesh.zoneGeneration !== acceptedZone?.generation)
    blockers.push('submitted-water-mesh');
  const checkConfigurationGraph = () => {
    if (candidate.mode === 'Q3' || candidate.mode === 'Q4') {
      const product = sources.appearanceProducts[candidate.mode];
      if (
        snapshots.some((snapshot) => {
          if (!snapshot) return true;
          const expected = product.bodies.ocean;
          return snapshot.asset.surfaceMaterialGuid !== expected.surface;
        }) ||
        candidate.expectedZone.farMaterialGuid !== product.far
      )
        blockers.push('saved-appearance-product');
    }
    if (
      !facts.ready ||
      !facts.singleLayerOptics ||
      facts.waterInfoExecutionMode === 'disabled' ||
      (candidate.mode !== 'Q2' && candidate.mode !== 'Q4' && !facts.waterSurfaceSsr)
    )
      blockers.push('mode-graph-closure');
  };
  checkConfigurationGraph();
  const requiresMaterialDrawReceipt = candidate.mode === 'Q3' || candidate.mode === 'Q4',
    materialDraws = materialDrawEvidence(
      inspection,
      candidate.materialHandles,
      candidate.materialRevisions,
      requiresMaterialDrawReceipt,
    );
  if (
    materialDraws.length === 0 ||
    materialDraws.some(
      (draw) =>
        draw.actualRevision !== draw.expectedRevision ||
        (requiresMaterialDrawReceipt &&
          (draw.frameId !== receipt.frameId ||
            draw.deviceGeneration !== receipt.deviceGeneration ||
            draw.graphGeneration !== readWaterGraph(inspection)?.generation)),
    )
  )
    blockers.push('submitted-material-revisions');
  const legacy = sources.legacy;
  if (
    candidate.legacyFluidEnabled
      ? legacy?.kind !== 'active' || facts.fluidExecutionMode === 'disabled'
      : legacy?.kind !== 'disabled'
  )
    blockers.push('legacy-fluid-composition');
  candidate.blockers = blockers;
  return blockers.length
    ? undefined
    : projectConfigurationEvidence(
        candidate,
        receipt,
        sources,
        publication,
        mesh,
        facts,
        materialDraws,
        legacy,
      );
}

type CompletedConfigurationEvidence = {
  zone: (WaterZoneSnapshot | undefined);
  bodies: ReturnType<typeof bodyEvidence>[];
  waterInfo: ReturnType<typeof configurationWaterInfoPublication>;
  mesh: NonNullable<ZoneMesh> | undefined;
  capabilities: WaterRenderCapabilities;
  materialDraws: ReturnType<typeof materialDrawEvidence>;
  cpuWaterMesh?: Pick<NonNullable<ZoneMesh>, 'meshGeneration' | 'zoneGeneration'> | undefined;
  appearanceAdapter?: {
    kind: string;
    sourceVersion: string;
    frameId: number;
    materialDraws: ReturnType<typeof materialDrawEvidence>;
  };
  legacyFluid: ConfigurationCompletionSources['legacy'];
};

function projectConfigurationEvidence(
  candidate: ConfigurationCompletionCandidate,
  receipt: FrameReceipt,
  sources: ConfigurationCompletionSources,
  publication: ReturnType<typeof configurationWaterInfoPublication>,
  mesh: ZoneMesh,
  facts: WaterRenderCapabilities,
  materialDraws: ReturnType<typeof materialDrawEvidence>,
  legacy: ConfigurationCompletionSources['legacy'],
): CompletedConfigurationEvidence {
  const acceptedZone = sources.zone,
    snapshots = sources.bodies;
  const meshEvidence = mesh;
  return {
    zone: acceptedZone,
    bodies: snapshots.map(bodyEvidence),
    waterInfo: publication,
    mesh: meshEvidence,
    capabilities: facts,
    materialDraws,
    ...(candidate.mode === 'Q3'
      ? {
          cpuWaterMesh: mesh && {
            meshGeneration: mesh.meshGeneration,
            zoneGeneration: mesh.zoneGeneration,
          },
        }
      : {}),
    ...(candidate.mode === 'Q4'
      ? {
          appearanceAdapter: {
            kind: 'flat-transparent',
            sourceVersion: sources.appearanceSourceVersion(),
            frameId: receipt.frameId,
            materialDraws,
          },
        }
      : {}),
    legacyFluid: legacy,
  };
}

export function configurationRendererFacts(
  mode: ConfigurationMode,
  inspection: RenderInspection,
  cpuMesh: boolean,
  q4Draws: ReturnType<typeof materialDrawEvidence>,
  appearanceSourceAccepted: () => boolean,
  appearanceSourceVersion: () => string,
  facts: WaterRenderCapabilities,
) {
  return {
    ...facts,
    ...(mode === 'Q3' ? { cpuMesh } : {}),
    ...(mode === 'Q4'
      ? {
          appearanceAdapter: {
            kind: 'flat-transparent' as const,
            composed:
              facts.ready &&
              appearanceSourceAccepted() &&
              q4Draws.some(
                (draw) =>
                  draw.actualRevision === draw.expectedRevision &&
                  draw.frameId === inspection.frame.frameId &&
                  draw.deviceGeneration === inspection.frame.deviceGeneration,
              ),
            sourceVersion: appearanceSourceVersion(),
          },
        }
      : {}),
  };
}

export function waterTelemetry(
  bodies: readonly { type: string; handle: AssetHandle<'water-body'>; entity: EntityHandle }[],
  bodySnapshot: (body: {
    type: string;
    handle: AssetHandle<'water-body'>;
    entity: EntityHandle;
  }) => WaterBodySnapshot | undefined,
  water: WaterSystem,
  latest: RenderInspection | undefined,
  completedReceipt: CompletedReceipt | undefined,
  readTimeSeconds: () => number,
  readBodySource: (handle: AssetHandle<'water-body'>) => unknown,
  regions: Record<string, readonly [number, number, number]>,
  materials: readonly AssetHandle<'material'>[],
  readMaterialRevision: (handle: AssetHandle<'material'>) => number,
  readMaterialSwitches: (handle: AssetHandle<'material'>) => MaterialAsset['staticSwitches'],
  requiresFoamValidation: () => boolean,
  contactDecayPerSecond: number,
) {
  const materialHandles = new Set<number>(materials);
  return {
    bodies: bodies.map((body) => {
      const snapshot = bodySnapshot(body);
      return {
        type: body.type,
        source: readBodySource(body.handle),
        runtimeAssetOutputStatus: {
          owner: 'Runtime.waterSceneSnapshot',
          sampledAfterCompletedReceipt: completedReceipt ?? null,
          snapshot: bodyEvidence(snapshot) ?? null,
        },
        waterSystemOutputStatus: {
          owner: 'WaterSystem.snapshot',
          sampledAfterCompletedReceipt: completedReceipt ?? null,
          snapshot: bodyEvidence(snapshot && water.snapshot(snapshot.guid)) ?? null,
        },
        query: snapshot
          ? water.queryBody(snapshot.guid, {
              positionM: regions[body.type] ?? [0, 0, 0],
              flags:
                WaterQueryFlags.ComputeLocation |
                WaterQueryFlags.ComputeDepth |
                WaterQueryFlags.IncludeWaves,
              timeSeconds: readTimeSeconds(),
            })
          : null,
      };
    }),
    zones: water.zoneSnapshots(),
    views: readWaterGraph(latest)?.waterInfo?.map((publication) =>
      water.viewState(publication.viewIdentity),
    ),
    foamInputs: {
      contactHistory: { decayPerSecond: contactDecayPerSecond },
      enabled: requiresFoamValidation(),
      authoredMaterials: materials.map((handle) => ({
        handle,
        revision: readMaterialRevision(handle),
        staticSwitches: readMaterialSwitches(handle),
      })),
      submittedFrame: latest
        ? { frameId: latest.frame.frameId, deviceGeneration: latest.frame.deviceGeneration }
        : null,
      draws: latest?.meshMaterialBindings.filter((row) =>
        row.bindings.some((binding) => materialHandles.has(binding.handle)),
      ),
    },
    rendererAcceptedMeshPublications: readWaterGraph(latest)?.waterInfo?.flatMap((publication) =>
      [...new Set(publication.rows.map((row) => row.zoneGuid))].map((zoneGuid) => {
        const viewPos = [0, 0, 0] as const;
        const mesh = water.buildZoneMeshView(zoneGuid, publication.viewIdentity, viewPos);
        return {
          owner: 'WaterSystem.buildZoneMeshView',
          acceptedBy: 'Render completion feedback',
          sampledAfterCompletedReceipt: completedReceipt ?? null,
          waterInfoSubmittedFrame: {
            frameId: publication.frameGeneration,
            deviceGeneration: publication.deviceGeneration,
          },
          viewIdentity: publication.viewIdentity,
          zoneGuid,
          publication: mesh
            ? {
                generation: mesh.meshGeneration,
                zoneGeneration: mesh.zoneGeneration,
                current: true,
                mesh: {
                  treeDepth: mesh.quadTree.getTreeDepth(),
                  selectedTileCount: mesh.traversal.instanceCount,
                  farInstanceCount: mesh.quadTree.getFarMeshInstances().length,
                  draws: mesh.traversal.buckets.map((bucket) => ({
                    materialIndex: bucket.materialIndex,
                    densityIndex: bucket.densityIndex,
                    instanceCount: bucket.instanceCount,
                  })),
                },
              }
            : null,
        };
      }),
    ),
  };
}

export function waterComposition(
  activeMode: ConfigurationMode,
  materials: readonly MaterialAsset[],
  legacyEnabled: boolean,
  legacyState: DemoFluidInstanceInspection | null,
  contactEnabled: boolean,
) {
  return {
    mode: activeMode,
    identity: `${activeMode}-optics`,
    strictUncomposedUeR0: false,
    crest: {
      owner: 'Water surface material',
      domain:
        activeMode === 'R6' ? 'legacy-r6-wave-foam-history' : 'gerstner-horizontal-compression',
      amounts: materials.map((material) => material.values?.enableOceanFoam ?? 0),
      legacyR6Enabled: legacyEnabled,
      legacyState: legacyState ?? null,
    },
    contact: {
      owner: 'WaterContactProbeSet',
      enabled: contactEnabled,
      amounts: materials.map((material) => material.values?.contactFoamAmount ?? 1),
    },
    shore: {
      owner: 'SLW no-water scene depth',
      widthsCameraAxisM: materials.map((material) => material.values?.sceneDepthFoamWidthM ?? 0),
      amounts: materials.map((material) => material.values?.foamOpacity ?? 0),
    },
  };
}

// Runtime admission already resolves inheritance and the selected parameter
// defaults. Observe that authority rather than rebuilding a material lineage.
export const waterMaterialObservation = (source: MaterialAsset) => ({
  values: requireDemoValue(source.values, 'admitted material values'),
  switches: source.staticSwitches ?? {},
});

// Read fresh accepted assets only for a demanded observation or an explicit edit.
export function updateVisibleWater(
  assets: AssetRegistry,
  handles: readonly AssetHandle<'material'>[],
  pending: boolean,
  project: (
    values: Readonly<Record<string, MaterialValue | null>>,
    accepted: ReturnType<typeof waterMaterialObservation>,
  ) => Readonly<Record<string, MaterialValue | null>>,
) {
  if (pending) throw new Error('Wait for configuration completion');
  const rows = handles.map((handle) => ({
    handle,
    source: assets.read(handle).unwrap(),
  }));
  try {
    for (const { handle, source } of rows) {
      const accepted = requireDemoValue(source.values, 'admitted material values');
      const values = project(accepted, waterMaterialObservation(source));
      if (values !== accepted) assets.update(handle, { values }).unwrap();
    }
  } catch (error) {
    for (const { handle, source } of rows) assets.replace(handle, source).unwrap();
    throw error;
  }
}

type DeviceObservationStatus = 'supported' | 'unsupported' | 'unvalidated';

export function inspectDeviceFacts(
  caps: RenderInspection['capabilities'],
  limits: Readonly<Record<string, number>>,
) {
  const status = (value: boolean | undefined): DeviceObservationStatus =>
    value === undefined ? 'unvalidated' : value ? 'supported' : 'unsupported';
  return {
    version: 1 as const,
    compute: status(caps.compute),
    storageBuffer: status(caps.storageBuffer),
    indirectDraw: status(caps.indirectDrawing),
    timestampQuery: status(caps.timestampQuery),
    formats: {
      rgba16float: {
        renderSample: status(caps.rgba16floatRenderable),
        arrayRenderSample: status(caps.rgba16floatArrayRenderable),
        storageSample: status(caps.rgba16floatStorage),
      },
      rgba32float: {
        renderSample: status(caps.rgba32floatRenderable),
        arrayRenderSample: status(caps.rgba32floatArrayRenderable),
        storageSample: status(caps.rgba32floatStorage),
      },
      depth32float: { renderSample: status(caps.depth32floatSampled) },
      rg16float: { renderSample: status(caps.rg16floatRenderable) },
    },
    limits: { ...limits },
  };
}

export function configurationCapabilityReport(
  mode: ConfigurationMode,
  parameterIdentity: string,
  settings: WaterZoneSnapshot['asset'],
  device: ReturnType<typeof inspectDeviceFacts>,
  renderer: ReturnType<typeof configurationRendererFacts>,
  physics: ReturnType<typeof inspectPhysicsCapabilities>,
) {
  const requirements: readonly {
    readonly owner: 'device' | 'renderer';
    readonly name: string;
    readonly status: DeviceObservationStatus;
  }[] = [
    { owner: 'device', name: 'compute', status: device.compute },
    { owner: 'device', name: 'storageBuffer', status: device.storageBuffer },
    { owner: 'device', name: 'indirectDraw', status: device.indirectDraw },
    {
      owner: 'renderer',
      name: 'singleLayerOptics',
      status: renderer.singleLayerOptics ? 'supported' : 'unsupported',
    },
    {
      owner: 'renderer',
      name: 'waterInfo',
      status: renderer.waterInfoExecutionMode !== 'disabled' ? 'supported' : 'unsupported',
    },
    {
      owner: 'renderer',
      name: 'fluid',
      status: renderer.fluidExecutionMode !== 'disabled' ? 'supported' : 'unsupported',
    },
    {
      owner: 'renderer',
      name: 'waterSurfaceSsr',
      status: renderer.waterSurfaceSsr ? 'supported' : 'unsupported',
    },
    {
      owner: 'renderer',
      name: 'oceanFft',
      status: renderer.oceanFft ? 'supported' : 'unsupported',
    },
    {
      owner: 'renderer',
      name: 'underwaterPostProcess',
      status: renderer.underwaterPostProcess ? 'supported' : 'unsupported',
    },
  ];
  return {
    mode,
    parameterIdentity,
    tier: renderer.tier,
    ready: renderer.ready,
    implementation: `${mode} · tier:${renderer.tier} · waterInfo:${renderer.waterInfoExecutionMode} · fluid:${renderer.fluidExecutionMode}`,
    waterInfo: {
      format: settings.waterInfo.format === 'rgba32f' ? 'rgba32float' : 'rgba16float',
      width: settings.waterInfo.resolution.widthPx,
      height: settings.waterInfo.resolution.heightPx,
    },
    solverExecution: 'fixed-update-sync' as const,
    requirements,
    device,
    renderer,
    physics,
  };
}

export function sceneEvidence(
  sourceKey: string,
  sceneGuid: string,
  seed: number,
  resolution: readonly number[],
  eye: readonly number[],
  target: readonly number[],
  weather: string,
  cloudsEnabled: boolean,
  skyGuid: string,
  exposure: number,
  meshProfile: string,
  meshSettings: Readonly<Record<string, unknown>>,
  effectiveTessellationFactor: number,
) {
  return {
    sourceKey,
    guid: sceneGuid,
    seed: seed,
    fixedDeltaSeconds: 1 / 60,
    resolution: resolution,
    camera: { eye, target },
    weather: weather,
    cloudsEnabled,
    skyVariant: cloudsEnabled ? 'cloudy' : 'cloudless',
    skySourceGuid: skyGuid,
    exposure: exposure,
    meshProfile: {
      name: meshProfile,
      ...meshSettings,
      effectiveTessellationFactor: effectiveTessellationFactor,
    },
  };
}

export async function loadQualityMaterialSources(
  assets: AssetRegistry,
  products: Record<'Q3' | 'Q4', ConfigurationProduct>,
) {
  const q3Materials = {
    oceanSurface: (await assets.load(products.Q3.bodies.ocean.surface, 'material')).unwrap(),
    far: (await assets.load(products.Q3.far, 'material')).unwrap(),
  };
  const q4Materials = {
    ocean: (await assets.load(products.Q4.bodies.ocean.surface, 'material')).unwrap(),
    far: (await assets.load(products.Q4.far, 'material')).unwrap(),
  };
  const qualityMaterialHandles = {
    Q3: [q3Materials.oceanSurface, q3Materials.far],
    Q4: [q4Materials.ocean, q4Materials.far],
  } as const;
  const qualityMaterialRows = (mode: 'Q3' | 'Q4') =>
    mode === 'Q3'
      ? [
          {
            slot: 'ocean-surface',
            guid: products.Q3.bodies.ocean.surface,
            handle: q3Materials.oceanSurface,
          },
          { slot: 'far', guid: products.Q3.far, handle: q3Materials.far },
        ]
      : [
          {
            slot: 'ocean',
            guid: products.Q4.bodies.ocean.surface,
            handle: q4Materials.ocean,
          },
          { slot: 'far', guid: products.Q4.far, handle: q4Materials.far },
        ];
  const qualitySourceClosureAccepted = (mode: 'Q3' | 'Q4') =>
    qualityMaterialRows(mode).every(({ handle, guid: assetGuid }) => {
      const content = assets.read(handle).unwrap(),
        accepted = assets.source(handle).unwrap()?.publication,
        published = assets.catalogEntry(assetGuid)?.publication;
      return (
        content.kind === 'material' &&
        accepted !== undefined &&
        published !== undefined &&
        accepted.generation === published.generation &&
        accepted.digest === published.digest &&
        accepted.outputSetDigest === published.outputSetDigest
      );
    });
  const qualitySourceVersion = (mode: 'Q3' | 'Q4') =>
    qualityMaterialRows(mode)
      .map(({ slot, handle }) => {
        const publication = assets.source(handle).unwrap()?.publication;
        return `${slot}:p${publication?.generation ?? 'missing'}:r${assets.revision(handle).unwrap()}`;
      })
      .join(',');
  return {
    handles: qualityMaterialHandles,
    accepted: qualitySourceClosureAccepted,
    version: qualitySourceVersion,
  };
}

export const finiteNumber = (value: unknown, minimum: number, maximum = Infinity) => {
  const number = Number(value);
  if (!Number.isFinite(number) || number < minimum || number > maximum)
    throw new Error(`Expected a finite value in [${minimum}, ${maximum}]`);
  return number;
};
export const rgbValue = (value: MaterialValue | null | undefined) => {
  if (!Array.isArray(value) && !ArrayBuffer.isView(value))
    throw new Error('The active material has no admitted RGB parameter');
  const rgb = Array.from(value as ArrayLike<number>).slice(0, 3);
  if (rgb.length !== 3 || !rgb.every(Number.isFinite))
    throw new Error('The active material requires three finite RGB channels');
  return rgb;
};
export const extinction = (values: Readonly<Record<string, MaterialValue | null>>) => {
  const absorptionDist = rgbValue(values.absorptionDistanceM);
  const absorptionScale = Number(values.absorptionScale ?? 1);
  const scatteringColor = rgbValue(values.scatteringColor);
  const scatteringScale = Number(values.scatteringScalePerM ?? 0.02);
  return (
    absorptionDist.reduce(
      (sum, dist, index) =>
        sum +
        absorptionScale / Math.max(0.01, dist) +
        (scatteringColor[index] ?? 0) * scatteringScale,
      0,
    ) / 3
  );
};
export const materialControlNames = ['waterRoughness', 'waterSpecular', 'anisotropy'];

export function configurationZoneSettings(
  zone: WaterZoneSnapshot['asset'],
  mode: ConfigurationMode,
  tessellationFactor: number,
  farMaterialGuid: string | undefined,
  preset: { tessellationFactor: number; waterInfoResolution: number } | undefined,
): WaterZoneSnapshot['asset'] {
  return {
    ...zone,
    ...(farMaterialGuid === undefined ? {} : { farMaterialGuid: farMaterialGuid }),
    tessellationFactor: tessellationFactor,
    ...(mode === 'Q1'
      ? {
          tessellationFactor: 3,
          waterInfo: {
            ...zone.waterInfo,
            resolution: {
              widthPx: Math.max(1, Math.floor(zone.waterInfo.resolution.widthPx / 2)),
              heightPx: Math.max(1, Math.floor(zone.waterInfo.resolution.heightPx / 2)),
            },
          },
        }
      : {}),
    ...(preset
      ? {
          tessellationFactor: preset.tessellationFactor,
          waterInfo: {
            ...zone.waterInfo,
            resolution: {
              widthPx: preset.waterInfoResolution,
              heightPx: preset.waterInfoResolution,
            },
          },
        }
      : {}),
  };
}
