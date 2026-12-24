// Runtime ECS + Renderer controller for Ancient Canyon Sanctum:
// - Spawns 139 sculpted Cluster LOD instances (default fast CI tier) or 636 instances (?tier=100m)
// - Configures Compact Deferred + Visibility Buffer + GPU-Driven Cluster LOD v2 (targetPixelsPerEdge = 1.5)
// - Exposes live 9-mode ViewportOutput switching, VB/HW Raster toggle, live LOD error slider,
//   4-camera presets, slow cinematic dolly, WASD+mouse free-fly, and real-time Cluster LOD v2 telemetry.

import type {} from '@forgeax/engine/app';
import type { AssetRegistry } from '@forgeax/engine/assets-runtime';
import { defineSystem, type EntityHandle, Update } from '@forgeax/engine/ecs';
import { quat } from '@forgeax/engine/math';
import { definePack } from '@forgeax/engine/pack/source';
import type { Plugin } from '@forgeax/engine/plugin';
import {
  Atmosphere,
  BLOOM_ENABLED,
  Camera,
  DEFAULT_STANDARD_PROFILE,
  DirectionalLight,
  Fog,
  MeshFilter,
  MeshRenderer,
  perspective,
  type Renderer,
  Skylight,
  TONEMAP_ACES_FILMIC,
} from '@forgeax/engine/render';
import { Name, Transform } from '@forgeax/engine/scene';
import { type AssetHandle, type MeshAsset, ok } from '@forgeax/engine/types';
import { readClodHierarchyStats } from './shared/clod-mesh-helper.ts';
import {
  BAKED_SOURCE_TRIANGLES_BY_ARCHETYPE,
  PACKAGE_IDS,
  SANCTUM_DEFAULT_TARGET_PIXELS_PER_EDGE,
  SANCTUM_GUIDS,
  SANCTUM_LIGHTING,
  SANCTUM_MAX_TARGET_PIXELS_PER_EDGE,
  SANCTUM_MIN_TARGET_PIXELS_PER_EDGE,
  type SanctumViewportModeId,
  sunDirectionFromAngles,
} from './shared/presets.ts';
import {
  getSanctum100mCamera,
  SANCTUM_100M_CAMERAS,
  SANCTUM_100M_INSTANCES,
  SANCTUM_100M_SOURCE_TRIANGLES_BY_ARCHETYPE,
} from './shared/sanctum-100m-tier.ts';
import {
  SANCTUM_ARCHETYPE_IDS,
  SANCTUM_MATERIAL_IDS,
  type SanctumArchetypeId,
  type SanctumMaterialId,
} from './shared/sanctum-archetypes.ts';
import {
  getSanctumCamera,
  SANCTUM_CAMERAS,
  SANCTUM_INSTANCES,
  type SanctumCameraId,
  type SanctumCameraPreset,
  type SanctumInstanceSpec,
} from './shared/sanctum-layout.ts';

export type SanctumTierId = 'standard' | '100m';

export type SanctumCommand =
  | { readonly type: 'mode'; readonly id: SanctumViewportModeId }
  | { readonly type: 'toggleVb'; readonly enabled?: boolean }
  | { readonly type: 'targetEdgePx'; readonly value: number }
  | { readonly type: 'camera'; readonly id: SanctumCameraId }
  | { readonly type: 'cycleCamera' }
  | { readonly type: 'toggleDolly'; readonly paused?: boolean }
  | { readonly type: 'lookDelta'; readonly dx: number; readonly dy: number }
  | { readonly type: 'moveKeys'; readonly codes: readonly string[] }
  | { readonly type: 'requestState' };

export interface SanctumTelemetryState {
  readonly tierId: SanctumTierId;
  readonly modeId: SanctumViewportModeId;
  readonly cameraId: SanctumCameraId;
  readonly visibilityBufferRequested: boolean;
  readonly visibilityBufferActive: boolean;
  readonly visibilityRasterMode: string;
  readonly visibilityFinalBins: number;
  readonly visibilityDrawRows: number;
  readonly clusterLodActive: boolean;
  readonly targetPixelsPerEdge: number;
  readonly dollyPaused: boolean;
  readonly instanceCount: number;
  readonly admittedInstances: number;
  readonly batchCount: number;
  readonly tierInstanceCounts: readonly [number, number, number, number];
  readonly activeDynamicBufferMiB: number;
  readonly peakDynamicBufferMiB: number;
  readonly totalVirtualTriangles: number;
  readonly submittedTriangles: number;
  readonly reductionPct: number;
  readonly candidateClusters: number;
  readonly selectedClusters: number;
  readonly fallbackCount: number;
  readonly maxLodLevel: number;
  readonly activeLevelHistogram: readonly number[];
  readonly frameMs: number;
  readonly cpuCutEvalMs: number;
  readonly cpuPrepareMs: number;
  readonly gpuSelectMs: number;
  readonly cameraPos: readonly [number, number, number];
  readonly cameraYawDeg: number;
  readonly cameraPitchDeg: number;
  readonly backendKind: string;
}

interface SanctumTierConfig {
  readonly tierId: SanctumTierId;
  readonly instances: readonly SanctumInstanceSpec[];
  readonly cameras: readonly SanctumCameraPreset[];
  readonly getCamera: (id: SanctumCameraId) => SanctumCameraPreset;
  readonly fallbackTrianglesByArchetype: Readonly<Record<SanctumArchetypeId, number>>;
}

function resolveActiveTierConfig(search: string): SanctumTierConfig {
  const tierParam = new URLSearchParams(search).get('tier');
  if (tierParam === '100m') {
    return {
      tierId: '100m',
      instances: SANCTUM_100M_INSTANCES,
      cameras: SANCTUM_100M_CAMERAS,
      getCamera: getSanctum100mCamera,
      fallbackTrianglesByArchetype: SANCTUM_100M_SOURCE_TRIANGLES_BY_ARCHETYPE,
    };
  }
  return {
    tierId: 'standard',
    instances: SANCTUM_INSTANCES,
    cameras: SANCTUM_CAMERAS,
    getCamera: getSanctumCamera,
    fallbackTrianglesByArchetype: BAKED_SOURCE_TRIANGLES_BY_ARCHETYPE,
  };
}

function measureLoadedVirtualTriangles(
  assets: AssetRegistry,
  meshes: Readonly<Record<SanctumArchetypeId, AssetHandle<'mesh'>>>,
  tier: SanctumTierConfig,
): { readonly totalVirtualTriangles: number; readonly maxAssetLevels: number } {
  const trisByArch = {} as Record<SanctumArchetypeId, number>;
  let maxAssetLevels = 9;
  for (const archId of SANCTUM_ARCHETYPE_IDS) {
    const readRes = assets.read<'mesh', MeshAsset>(meshes[archId]);
    const meshAsset = readRes.ok ? readRes.value : undefined;
    if (meshAsset?.clusterLod instanceof Uint8Array) {
      const stats = readClodHierarchyStats(archId, meshAsset.clusterLod);
      trisByArch[archId] = stats.finestTriangles;
      if (stats.levelCount > maxAssetLevels) maxAssetLevels = stats.levelCount;
    } else {
      trisByArch[archId] = tier.fallbackTrianglesByArchetype[archId];
    }
  }
  let totalVirtualTriangles = 0;
  for (const inst of tier.instances) {
    totalVirtualTriangles += trisByArch[inst.archetypeId] ?? 0;
  }
  return { totalVirtualTriangles, maxAssetLevels };
}

function cameraQuatFromYawPitch(
  yawDeg: number,
  pitchDeg: number,
): [number, number, number, number] {
  const yaw = (yawDeg * Math.PI) / 180;
  const pitch = (pitchDeg * Math.PI) / 180;
  const qYaw = quat.fromAxisAngle(quat.create(), [0, 1, 0], yaw);
  const qPitch = quat.fromAxisAngle(quat.create(), [1, 0, 0], pitch);
  const out = quat.multiply(quat.create(), qYaw, qPitch);
  return [out[0]!, out[1]!, out[2]!, out[3]!];
}

function clampEdgePixels(v: number): number {
  const clamped = Math.max(
    SANCTUM_MIN_TARGET_PIXELS_PER_EDGE,
    Math.min(SANCTUM_MAX_TARGET_PIXELS_PER_EDGE, v),
  );
  return Math.round(clamped * 100) / 100;
}

function computeFreeFlyDelta(
  held: ReadonlySet<string>,
  yawDeg: number,
  pitchDeg: number,
  dt: number,
): [number, number, number] | null {
  const fwd = (held.has('KeyW') ? 1 : 0) - (held.has('KeyS') ? 1 : 0);
  const strafe = (held.has('KeyD') ? 1 : 0) - (held.has('KeyA') ? 1 : 0);
  const up = (held.has('KeyE') ? 1 : 0) - (held.has('KeyQ') ? 1 : 0);
  if (fwd === 0 && strafe === 0 && up === 0) return null;
  const boost = held.has('ShiftLeft') || held.has('ShiftRight');
  const speed = (boost ? 72 : 22) * dt;
  const yaw = (yawDeg * Math.PI) / 180;
  const pitch = (pitchDeg * Math.PI) / 180;
  const fx = -Math.sin(yaw) * Math.cos(pitch);
  const fy = Math.sin(pitch);
  const fz = -Math.cos(yaw) * Math.cos(pitch);
  const rx = Math.cos(yaw);
  const rz = -Math.sin(yaw);
  return [
    (fx * fwd + rx * strafe) * speed,
    (fy * fwd + up) * speed,
    (fz * fwd + rz * strafe) * speed,
  ];
}

async function loadSanctumAssets(assets: AssetRegistry) {
  const meshes = {} as Record<SanctumArchetypeId, AssetHandle<'mesh'>>;
  for (const id of SANCTUM_ARCHETYPE_IDS) {
    const res = await assets.load(assets.parseGuid(SANCTUM_GUIDS.meshes[id]), 'mesh');
    if (!res.ok) throw res.error;
    meshes[id] = res.value;
  }
  const materials = {} as Record<SanctumMaterialId, AssetHandle<'material'>>;
  for (const id of SANCTUM_MATERIAL_IDS) {
    const res = await assets.load(assets.parseGuid(SANCTUM_GUIDS.materials[id]), 'material');
    if (!res.ok) throw res.error;
    materials[id] = res.value;
  }
  return { meshes, materials };
}

function applyRendererProfileAndMode(
  renderer: Renderer | undefined,
  modeId: SanctumViewportModeId,
  vbRequested: boolean,
  targetPixelsPerEdge: number,
): void {
  if (!renderer) return;
  const currentProfile =
    renderer.inspect?.({ fields: ['profile'] })?.profile ?? DEFAULT_STANDARD_PROFILE;
  renderer.setProfile?.({
    ...currentProfile,
    renderPath: 'deferred',
    gbufferFormat: 'default',
    ambientOcclusion: { enabled: false, method: 'gtao' },
    visibilityBuffer: vbRequested,
    clusterLod: {
      enabled: true,
      targetPixelsPerEdge,
    },
  });
  renderer.setViewportOutput?.(modeId);
}

interface MutableRuntimeState {
  tierId: SanctumTierId;
  instanceCount: number;
  totalVirtualTriangles: number;
  modeId: SanctumViewportModeId;
  cameraId: SanctumCameraId;
  vbRequested: boolean;
  vbActive: boolean;
  vbRasterMode: string;
  vbFinalBins: number;
  vbDrawRows: number;
  clusterLodActive: boolean;
  targetPixelsPerEdge: number;
  dollyPaused: boolean;
  dollyPhaseSec: number;
  manualCameraOffset: boolean;
  anchorPos: [number, number, number];
  camPos: [number, number, number];
  camYawDeg: number;
  camPitchDeg: number;
  camFovDeg: number;
  camNear: number;
  camFar: number;
  admittedInstances: number;
  batchCount: number;
  tierInstanceCounts: readonly [number, number, number, number];
  activeDynamicBufferBytes: number;
  peakDynamicBufferBytes: number;
  submittedTriangles: number;
  candidateClusters: number;
  selectedClusters: number;
  fallbackCount: number;
  maxLodLevel: number;
  activeLevelHistogram: readonly number[];
  frameMs: number;
  cpuCutEvalMs: number;
  cpuPrepareMs: number;
  gpuSelectMs: number;
  backendKind: string;
}

function updateStateFromRendererInspect(
  renderer: Renderer | undefined,
  state: MutableRuntimeState,
): void {
  if (!renderer?.inspect) return;
  const snap = renderer.inspect({
    fields: ['capabilities', 'visibilityBuffer', 'clusterLod'],
  });
  if (typeof snap.capabilities?.backendKind === 'string') {
    state.backendKind = snap.capabilities.backendKind;
  }
  const vb = snap.visibilityBuffer;
  if (vb !== undefined) {
    state.vbActive = vb.active;
    state.vbRasterMode = vb.rasterMode;
    state.vbFinalBins = vb.finalBinCount;
    state.vbDrawRows = vb.drawRowCount;
  }
  const clod = snap.clusterLod;
  if (clod !== undefined) {
    const primaryView = clod.views.find((v) => !v.isShadow) ?? clod.views[0];
    state.clusterLodActive = clod.active;
    state.admittedInstances = primaryView?.admittedInstances ?? clod.admittedInstances;
    state.batchCount = primaryView?.batchCount ?? clod.batchCount;
    state.tierInstanceCounts = primaryView?.tierInstanceCounts ?? clod.tierInstanceCounts;
    state.activeDynamicBufferBytes = clod.activeDynamicBufferBytes;
    state.peakDynamicBufferBytes = clod.peakDynamicBufferBytes;
    state.candidateClusters = primaryView?.candidateClusters ?? clod.candidateClusters;
    state.selectedClusters = primaryView?.selectedClusters ?? clod.selectedClusters;
    state.submittedTriangles = primaryView?.submittedTriangles ?? clod.submittedTriangles;
    state.fallbackCount = clod.fallbackCount;
    state.maxLodLevel = Math.max(state.maxLodLevel, clod.maxLodLevel);
    state.activeLevelHistogram = primaryView?.activeLevelHistogram ?? clod.activeLevelHistogram;
    state.cpuCutEvalMs = clod.cpuCutEvalMs;
    state.cpuPrepareMs = clod.cpuPrepareMs;
    state.gpuSelectMs = clod.gpuSelectMs;
  }
}

function buildTelemetrySnapshot(state: MutableRuntimeState): SanctumTelemetryState {
  const totalVirtual = state.totalVirtualTriangles;
  const submitted = state.submittedTriangles;
  const reductionPct =
    totalVirtual > 0 && submitted > 0
      ? Number(Math.max(0, (1 - submitted / totalVirtual) * 100).toFixed(2))
      : 0;
  const mib = 1024 * 1024;
  return {
    tierId: state.tierId,
    modeId: state.modeId,
    cameraId: state.cameraId,
    visibilityBufferRequested: state.vbRequested,
    visibilityBufferActive: state.vbActive,
    visibilityRasterMode: state.vbRasterMode,
    visibilityFinalBins: state.vbFinalBins,
    visibilityDrawRows: state.vbDrawRows,
    clusterLodActive: state.clusterLodActive,
    targetPixelsPerEdge: state.targetPixelsPerEdge,
    dollyPaused: state.dollyPaused,
    instanceCount: state.instanceCount,
    admittedInstances: state.admittedInstances,
    batchCount: state.batchCount,
    tierInstanceCounts: [...state.tierInstanceCounts] as [number, number, number, number],
    activeDynamicBufferMiB: Number((state.activeDynamicBufferBytes / mib).toFixed(2)),
    peakDynamicBufferMiB: Number((state.peakDynamicBufferBytes / mib).toFixed(2)),
    totalVirtualTriangles: totalVirtual,
    submittedTriangles: submitted,
    reductionPct,
    candidateClusters: state.candidateClusters,
    selectedClusters: state.selectedClusters,
    fallbackCount: state.fallbackCount,
    maxLodLevel: state.maxLodLevel,
    activeLevelHistogram: [...state.activeLevelHistogram],
    frameMs: Number(state.frameMs.toFixed(2)),
    cpuCutEvalMs: Number(state.cpuCutEvalMs.toFixed(3)),
    cpuPrepareMs: Number(state.cpuPrepareMs.toFixed(3)),
    gpuSelectMs: Number(state.gpuSelectMs.toFixed(3)),
    cameraPos: [
      Number(state.camPos[0].toFixed(2)),
      Number(state.camPos[1].toFixed(2)),
      Number(state.camPos[2].toFixed(2)),
    ],
    cameraYawDeg: Number(state.camYawDeg.toFixed(1)),
    cameraPitchDeg: Number(state.camPitchDeg.toFixed(1)),
    backendKind: state.backendKind,
  };
}

function resolveLiveRenderer(
  ctxRenderer: Renderer | undefined,
  host: { readonly renderer?: Renderer; readonly app?: unknown } | undefined,
): Renderer | undefined {
  if (ctxRenderer) return ctxRenderer;
  if (host?.renderer) return host.renderer;
  const app = host?.app;
  if (app && typeof app === 'object' && 'renderer' in app) {
    return (app as { readonly renderer?: Renderer }).renderer;
  }
  return undefined;
}

export const sanctumShowcaseEngine: Plugin.Object<Record<string, never>> = {
  name: 'cluster-lod-sanctum/engine',
  inject: ['world', 'assets', 'gameHost', 'renderer'],
  async apply(ctx) {
    const { world, assets, gameHost: host } = ctx;
    const liveRenderer = resolveLiveRenderer(
      (ctx as { readonly renderer?: Renderer }).renderer,
      host,
    );
    if (!assets) throw new Error('cluster-lod-sanctum/engine requires assets');
    if (!host) throw new Error('cluster-lod-sanctum/engine requires gameHost');

    host.setPointerLockAllowed?.(false);
    const search = globalThis.location?.search ?? '';
    const tier = resolveActiveTierConfig(search);
    const { meshes, materials } = await loadSanctumAssets(assets);
    const { totalVirtualTriangles, maxAssetLevels } = measureLoadedVirtualTriangles(
      assets,
      meshes,
      tier,
    );
    const initialCam = tier.getCamera('grand-vista');
    const pausedQuery = new URLSearchParams(search).get('paused') === '1';

    const state: MutableRuntimeState = {
      tierId: tier.tierId,
      instanceCount: tier.instances.length,
      totalVirtualTriangles,
      modeId: 'lit',
      cameraId: initialCam.id,
      vbRequested: true,
      vbActive: true,
      vbRasterMode: 'primitive-index',
      vbFinalBins: 4,
      vbDrawRows: tier.instances.length,
      clusterLodActive: true,
      targetPixelsPerEdge: SANCTUM_DEFAULT_TARGET_PIXELS_PER_EDGE,
      dollyPaused: pausedQuery,
      dollyPhaseSec: 0,
      manualCameraOffset: false,
      anchorPos: [...initialCam.position],
      camPos: [...initialCam.position],
      camYawDeg: initialCam.yawDeg,
      camPitchDeg: initialCam.pitchDeg,
      camFovDeg: initialCam.fovDeg,
      camNear: initialCam.near,
      camFar: initialCam.far,
      admittedInstances: tier.instances.length,
      batchCount: 0,
      tierInstanceCounts: [0, 0, 0, 0],
      activeDynamicBufferBytes: 0,
      peakDynamicBufferBytes: 0,
      submittedTriangles: 0,
      candidateClusters: 0,
      selectedClusters: 0,
      fallbackCount: 0,
      maxLodLevel: Math.max(8, maxAssetLevels - 1),
      activeLevelHistogram: new Array(maxAssetLevels).fill(0),
      frameMs: 16.7,
      cpuCutEvalMs: 0,
      cpuPrepareMs: 0,
      gpuSelectMs: 0,
      backendKind: 'webgpu',
    };

    ctx.effect(function* () {
      yield () => {
        for (const h of Object.values(meshes)) assets.release(h);
        for (const h of Object.values(materials)) assets.release(h);
      };

      const spawned: EntityHandle[] = [];
      const track = (e: EntityHandle) => {
        spawned.push(e);
        return e;
      };
      yield () => {
        for (const e of spawned) world.despawn(e);
      };

      track(
        world
          .spawn(
            { component: Name, data: { value: 'Canyon Atmosphere' } },
            { component: Transform, data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
            { component: Atmosphere, data: { backgroundOnly: false } },
          )
          .unwrap(),
      );

      track(
        world
          .spawn(
            { component: Name, data: { value: 'Canyon Skylight' } },
            { component: Transform, data: { pos: [0, 120, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
            { component: Skylight, data: { intensity: SANCTUM_LIGHTING.skylightIntensity } },
          )
          .unwrap(),
      );

      track(
        world
          .spawn(
            { component: Name, data: { value: 'Golden Canyon Haze' } },
            {
              component: Fog,
              data: {
                mode: 0,
                color: [...SANCTUM_LIGHTING.fogColor],
                density: SANCTUM_LIGHTING.fogDensity,
                heightFalloff: SANCTUM_LIGHTING.fogHeightFalloff,
                maxOpacity: SANCTUM_LIGHTING.fogMaxOpacity,
              },
            },
          )
          .unwrap(),
      );

      track(
        world
          .spawn(
            { component: Name, data: { value: 'Canyon Raking Sun' } },
            {
              component: DirectionalLight,
              data: {
                direction: sunDirectionFromAngles(
                  SANCTUM_LIGHTING.sunElevationDeg,
                  SANCTUM_LIGHTING.sunAzimuthDeg,
                ),
                color: [...SANCTUM_LIGHTING.sunColor],
                intensity: SANCTUM_LIGHTING.sunIntensity,
                castShadow: true,
                shadowDistance: SANCTUM_LIGHTING.shadowDistance,
              },
            },
          )
          .unwrap(),
      );

      for (const inst of tier.instances) {
        const s = inst.uniformScale;
        track(
          world
            .spawn(
              { component: Name, data: { value: inst.id } },
              {
                component: Transform,
                data: {
                  pos: [...inst.position],
                  quat: [...inst.rotationQuat],
                  scale: [s, s, s],
                },
              },
              { component: MeshFilter, data: { assetHandle: meshes[inst.archetypeId] } },
              { component: MeshRenderer, data: { materials: [materials[inst.materialId]] } },
            )
            .unwrap(),
        );
      }

      const cameraEntity = track(
        world
          .spawn(
            { component: Name, data: { value: 'Sanctum Camera' } },
            {
              component: Transform,
              data: {
                pos: [...state.camPos],
                quat: cameraQuatFromYawPitch(state.camYawDeg, state.camPitchDeg),
                scale: [1, 1, 1],
              },
            },
            {
              component: Camera,
              data: {
                ...perspective({
                  fov: (state.camFovDeg * Math.PI) / 180,
                  aspect: 16 / 9,
                  near: state.camNear,
                  far: state.camFar,
                }),
                tonemap: TONEMAP_ACES_FILMIC,
                exposure: SANCTUM_LIGHTING.exposure,
                bloom: BLOOM_ENABLED,
                bloomThreshold: SANCTUM_LIGHTING.bloomThreshold,
                bloomIntensity: SANCTUM_LIGHTING.bloomIntensity,
              },
            },
          )
          .unwrap(),
      );

      applyRendererProfileAndMode(
        liveRenderer,
        state.modeId,
        state.vbRequested,
        state.targetPixelsPerEdge,
      );

      const port = host.port ?? host.presentationPort;
      const heldMoveCodes = new Set<string>();

      const syncCameraEntity = () => {
        world
          .set(cameraEntity, Transform, {
            pos: [...state.camPos],
            quat: cameraQuatFromYawPitch(state.camYawDeg, state.camPitchDeg),
            scale: [1, 1, 1],
          })
          .unwrap();
        world
          .set(cameraEntity, Camera, {
            fov: (state.camFovDeg * Math.PI) / 180,
            near: state.camNear,
            far: state.camFar,
          })
          .unwrap();
      };

      const pushState = () => {
        updateStateFromRendererInspect(liveRenderer, state);
        port?.postMessage({ channel: 'sanctum-state', state: buildTelemetrySnapshot(state) });
      };

      const applyCameraPreset = (id: SanctumCameraId) => {
        const cam = tier.getCamera(id);
        state.cameraId = cam.id;
        state.anchorPos = [...cam.position];
        state.camPos = [...cam.position];
        state.camYawDeg = cam.yawDeg;
        state.camPitchDeg = cam.pitchDeg;
        state.camFovDeg = cam.fovDeg;
        state.camNear = cam.near;
        state.camFar = cam.far;
        state.dollyPhaseSec = 0;
        state.manualCameraOffset = false;
        syncCameraEntity();
        pushState();
      };

      const handleCommand = (cmd: SanctumCommand) => {
        switch (cmd.type) {
          case 'mode':
            state.modeId = cmd.id;
            liveRenderer?.setViewportOutput?.(state.modeId);
            pushState();
            return;
          case 'toggleVb':
            state.vbRequested = cmd.enabled ?? !state.vbRequested;
            applyRendererProfileAndMode(
              liveRenderer,
              state.modeId,
              state.vbRequested,
              state.targetPixelsPerEdge,
            );
            pushState();
            return;
          case 'targetEdgePx':
            state.targetPixelsPerEdge = clampEdgePixels(cmd.value);
            applyRendererProfileAndMode(
              liveRenderer,
              state.modeId,
              state.vbRequested,
              state.targetPixelsPerEdge,
            );
            pushState();
            return;
          case 'camera':
            applyCameraPreset(cmd.id);
            return;
          case 'cycleCamera': {
            const idx = tier.cameras.findIndex((c) => c.id === state.cameraId);
            const next = tier.cameras[(idx + 1) % tier.cameras.length]!;
            applyCameraPreset(next.id);
            return;
          }
          case 'toggleDolly':
            state.dollyPaused = cmd.paused ?? !state.dollyPaused;
            if (!state.dollyPaused && state.manualCameraOffset) {
              state.anchorPos = [...state.camPos];
              state.dollyPhaseSec = 0;
              state.manualCameraOffset = false;
            }
            pushState();
            return;
          case 'lookDelta':
            state.camYawDeg -= cmd.dx * 0.18;
            state.camPitchDeg = Math.max(-85, Math.min(85, state.camPitchDeg - cmd.dy * 0.18));
            syncCameraEntity();
            return;
          case 'moveKeys':
            heldMoveCodes.clear();
            for (const code of cmd.codes) heldMoveCodes.add(code);
            return;
          case 'requestState':
            pushState();
            return;
        }
      };

      const unregisterRead = host.gameProjection?.registerRead({
        id: 'cluster-lod-sanctum.state',
        title: 'Ancient Canyon Sanctum State',
        description:
          'Active ViewportOutputMode, Visibility Buffer state, Cluster LOD v2 cut telemetry, and camera preset.',
        read: () => {
          const snap = buildTelemetrySnapshot(state);
          return {
            ...snap,
            tierInstanceCounts: [...snap.tierInstanceCounts],
            cameraPos: [...snap.cameraPos],
            activeLevelHistogram: [...snap.activeLevelHistogram],
          };
        },
      });
      if (unregisterRead !== undefined) yield unregisterRead;

      if (port) {
        const onMsg = (event: MessageEvent) => {
          const data = event.data as { channel?: string; command?: SanctumCommand } | null;
          if (data?.channel === 'sanctum-control' && data.command) {
            handleCommand(data.command);
          }
        };
        port.addEventListener?.('message', onMsg);
        port.start?.();
        yield () => port.removeEventListener?.('message', onMsg);
      }

      let lastTickMs = performance.now();
      let hudPushAccumSec = 0;

      const sanctumRuntimeSystem = defineSystem({
        name: 'cluster-lod-sanctum/update',
        queries: [],
        fn: () => {
          const nowMs = performance.now();
          const rawDtMs = Math.max(0.5, nowMs - lastTickMs);
          lastTickMs = nowMs;
          state.frameMs = state.frameMs * 0.85 + Math.min(rawDtMs, 100) * 0.15;
          const dt = Math.min(rawDtMs / 1000, 0.1);

          const flyDelta = computeFreeFlyDelta(
            heldMoveCodes,
            state.camYawDeg,
            state.camPitchDeg,
            dt,
          );
          if (flyDelta !== null) {
            state.manualCameraOffset = true;
            state.camPos[0] += flyDelta[0];
            state.camPos[1] = Math.max(1.2, Math.min(260, state.camPos[1] + flyDelta[1]));
            state.camPos[2] += flyDelta[2];
            syncCameraEntity();
          } else if (!state.dollyPaused && !state.manualCameraOffset) {
            state.dollyPhaseSec += dt;
            const omega = (Math.PI * 2) / 26;
            const swayX = Math.sin(state.dollyPhaseSec * omega) * 1.15;
            const swayY = Math.sin(state.dollyPhaseSec * omega * 0.5) * 0.35;
            const pushZ = (1 - Math.cos(state.dollyPhaseSec * omega)) * -1.45;
            state.camPos[0] = state.anchorPos[0] + swayX;
            state.camPos[1] = state.anchorPos[1] + swayY;
            state.camPos[2] = state.anchorPos[2] + pushZ;
            syncCameraEntity();
          }

          updateStateFromRendererInspect(liveRenderer, state);
          hudPushAccumSec += dt;
          if (hudPushAccumSec >= 0.2) {
            hudPushAccumSec = 0;
            port?.postMessage({ channel: 'sanctum-state', state: buildTelemetrySnapshot(state) });
          }
        },
      });

      world.addSystem(Update, sanctumRuntimeSystem).unwrap();
      yield () => {
        world.removeSystem(Update, sanctumRuntimeSystem);
      };

      pushState();
    });
  },
};

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: PACKAGE_IDS.engine,
  build: () =>
    ok({
      'plugin/engine': {
        kind: 'plugin',
        module: { specifier: './engine.pack.ts', export: 'sanctumShowcaseEngine' },
        config: {},
      },
    }),
});
