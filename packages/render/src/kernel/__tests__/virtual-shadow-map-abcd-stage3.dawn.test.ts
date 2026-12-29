// Stage 3 Matched-Quality A/B/C/D Verification on Real Dawn WebGPU:
// - Locked Courtyard Tree Scene: trunk + discrete-LOD / Cluster-LOD boughs + swaying branches
//   + alpha-cutout leaf canopy + static stone wall + stone pavement; locked sun, seed, camera
//   trajectory, resolution, shadow distance, and PCF filter.
// - Four Modes:
//   * A: Regular discrete LOD + CSM
//   * B: GPU-Driven Cluster LOD + CSM
//   * C: Regular discrete LOD + two-level VSM
//   * D: GPU-Driven Cluster LOD + two-level VSM
// - Five Scenarios:
//   1. Walk far -> under tree -> past trunk (off-screen/behind-camera tree shadow) -> return (cache hit)
//   2. Stationary camera + swaying branches (tight branch bounds vs whole-tree bounds) -> wind stop (0 ghosting)
//   3. Rotating directional light + camera cut -> cold-page spike & clean generation reset
//   4. Tiny physical page pool & command/work-list capacity overflow -> VSM coverage & full recovery
//   5. Disable VSM (0 leaked buffers/passes), device-loss recover(), and sun-shadow-off negative control

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { attachGpuDeviceRecorder, type RecorderAttachment } from '@forgeax/engine-rhi-debug';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import type { AssetHandle, MeshAsset, TextureAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { encodePng } from '../../../../image/src/png-encoder';
import {
  buildClusterLod,
  createCurvedIrregularBridgeMesh,
} from '../../../../import/src/cluster-lod/index';
import { Camera, perspective } from '../../components/camera';
import {
  DirectionalLight,
  DirectionalShadowFilterValue,
  MeshFilter,
  MeshRenderer,
  ShadowParticipation,
} from '../../components/index';
import { Visibility, VisibilityStateValue } from '../../components/visibility';
import { Materials } from '../../index';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernelWithDevice } from './owned-kernel.fixture';

const SKIP_DAWN = process.env.FORGEAX_SKIP_DAWN === '1';
const VERIFY_DIR = process.env.FORGEAX_VSM_VERIFY_DIR;
const VIEW_W = 160;
const VIEW_H = 120;

type ShadowVerifyMode = 'A' | 'B' | 'C' | 'D';

function mulberry32(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function lookAtQuat(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
): Float32Array {
  let fx = eye[0] - target[0];
  let fy = eye[1] - target[1];
  let fz = eye[2] - target[2];
  const fl = Math.hypot(fx, fy, fz) || 1;
  fx /= fl;
  fy /= fl;
  fz /= fl;
  let rx = fz;
  let ry = 0;
  let rz = -fx;
  const rl = Math.hypot(rx, ry, rz) || 1;
  rx /= rl;
  ry /= rl;
  rz /= rl;
  const ux = fy * rz - fz * ry;
  const uy = fz * rx - fx * rz;
  const uz = fx * ry - fy * rx;
  const trace = rx + uy + fz;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    return Float32Array.of((uz - fy) * s, (fx - rz) * s, (ry - ux) * s, 0.25 / s);
  }
  if (rx > uy && rx > fz) {
    const s = 2 * Math.sqrt(1 + rx - uy - fz);
    return Float32Array.of(0.25 * s, (ux + ry) / s, (fx + rz) / s, (uz - fy) / s);
  }
  if (uy > fz) {
    const s = 2 * Math.sqrt(1 + uy - rx - fz);
    return Float32Array.of((ux + ry) / s, 0.25 * s, (fy + uz) / s, (fx - rz) / s);
  }
  const s = 2 * Math.sqrt(1 + fz - rx - uy);
  return Float32Array.of((fx + rz) / s, (fy + uz) / s, 0.25 * s, (ry - ux) / s);
}

function normalizeDir(raw: readonly [number, number, number]): readonly [number, number, number] {
  const len = Math.hypot(raw[0], raw[1], raw[2]) || 1;
  return [raw[0] / len, raw[1] / len, raw[2] / len];
}

function measureRoiLuma(
  pixels: Uint8Array,
  width: number,
  xMin: number,
  xMax: number,
  yMin: number,
  yMax: number,
): number {
  let sum = 0;
  let count = 0;
  for (let y = yMin; y < yMax; y++) {
    for (let x = xMin; x < xMax; x++) {
      const idx = (y * width + x) * 4;
      sum +=
        (0.2126 * (pixels[idx] ?? 0) +
          0.7152 * (pixels[idx + 1] ?? 0) +
          0.0722 * (pixels[idx + 2] ?? 0)) /
        255;
      count++;
    }
  }
  return count > 0 ? sum / count : 0;
}

function computeRoiDiff(
  a: Uint8Array,
  b: Uint8Array,
  width: number,
  xMin: number,
  xMax: number,
  yMin: number,
  yMax: number,
): { readonly meanAbsDiff: number; readonly maxAbsDiff: number; readonly p95AbsDiff: number } {
  const diffs: number[] = [];
  let sum = 0;
  let maxD = 0;
  for (let y = yMin; y < yMax; y++) {
    for (let x = xMin; x < xMax; x++) {
      const idx = (y * width + x) * 4;
      const d =
        (Math.abs((a[idx] ?? 0) - (b[idx] ?? 0)) +
          Math.abs((a[idx + 1] ?? 0) - (b[idx + 1] ?? 0)) +
          Math.abs((a[idx + 2] ?? 0) - (b[idx + 2] ?? 0))) /
        (3 * 255);
      diffs.push(d);
      sum += d;
      if (d > maxD) maxD = d;
    }
  }
  diffs.sort((u, v) => u - v);
  const p95Idx = Math.min(diffs.length - 1, Math.floor(diffs.length * 0.95));
  return {
    meanAbsDiff: diffs.length > 0 ? sum / diffs.length : 0,
    maxAbsDiff: maxD,
    p95AbsDiff: diffs[p95Idx] ?? 0,
  };
}

function summarizeIntervals(samples: readonly number[]) {
  if (samples.length === 0) return { count: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const pick = (q: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0;
  return {
    count: sorted.length,
    meanMs: Number((sum / sorted.length).toFixed(3)),
    p50Ms: Number(pick(0.5).toFixed(3)),
    p95Ms: Number(pick(0.95).toFixed(3)),
    p99Ms: Number(pick(0.99).toFixed(3)),
  };
}

function saveArtifact(name: string, bytes: Uint8Array | string): void {
  if (!VERIFY_DIR) return;
  mkdirSync(VERIFY_DIR, { recursive: true });
  writeFileSync(join(VERIFY_DIR, name), bytes);
}

function createSeededLeafCutoutTexture(assets: AssetRegistry, seed: number): AssetHandle {
  const rng = mulberry32(seed);
  const dim = 32;
  const bytes = new Uint8Array(dim * dim * 4);
  for (let y = 0; y < dim; y++) {
    for (let x = 0; x < dim; x++) {
      const off = (y * dim + x) * 4;
      const cellX = ((x % 8) + 0.5) / 8 - 0.5;
      const cellY = ((y % 8) + 0.5) / 8 - 0.5;
      const jitter = (rng() - 0.5) * 0.14;
      const alpha = Math.max(0, Math.min(1, 1 - Math.hypot(cellX * 1.35, cellY) * 2.15 + jitter));
      bytes[off] = 58;
      bytes[off + 1] = 124;
      bytes[off + 2] = 44;
      bytes[off + 3] = Math.round(alpha * 255);
    }
  }
  return assets
    .create({
      kind: 'texture',
      shape: { viewDimension: '2d', extent: { width: dim, height: dim } },
      format: 'rgba8unorm',
      colorSpace: 'linear',
      mips: { kind: 'none' },
      data: bytes,
    } satisfies TextureAsset)
    .unwrap();
}

interface CourtyardSceneHandles {
  readonly world: World;
  readonly cam: EntityHandle;
  readonly sun: EntityHandle;
  readonly trunk: EntityHandle;
  readonly boughLeft: EntityHandle;
  readonly boughRight: EntityHandle;
  readonly swayBranch: EntityHandle;
  readonly canopy: EntityHandle;
  readonly baseSunDir: readonly [number, number, number];
  readonly baseBranchPos: readonly [number, number, number];
  readonly baseTrunkPos: readonly [number, number, number];
  readonly baseLeftPos: readonly [number, number, number];
  readonly baseRightPos: readonly [number, number, number];
  readonly baseCanopyPos: readonly [number, number, number];
}

function buildLockedCourtyardTreeScene(): CourtyardSceneHandles {
  const assets = new AssetRegistry();
  const world = new World({ assets });

  const boughFine = createCurvedIrregularBridgeMesh({ spanSegments: 80, crossSegments: 14 });
  const boughMid = assets
    .create(createCurvedIrregularBridgeMesh({ spanSegments: 36, crossSegments: 8 }))
    .unwrap();
  const boughCoarse = assets
    .create(createCurvedIrregularBridgeMesh({ spanSegments: 18, crossSegments: 6 }))
    .unwrap();
  const boughCluster = buildClusterLod(boughFine, {
    targetClusterTriangles: 32,
    maxClusterTriangles: 64,
  }).unwrap();
  const boughHandle = assets
    .create({
      ...boughFine,
      clusterLod: boughCluster.bytes,
      lods: [
        { screenSize: 0.35, mesh: boughMid },
        { screenSize: 0.12, mesh: boughCoarse },
      ],
    } satisfies MeshAsset)
    .unwrap();

  const pavementMesh = assets.create(createBoxGeometry(11, 0.4, 13).unwrap()).unwrap();
  const wallMesh = assets.create(createBoxGeometry(9.5, 3.2, 0.6).unwrap()).unwrap();
  const trunkMesh = assets.create(createBoxGeometry(0.65, 3.2, 0.65).unwrap()).unwrap();
  const canopyMesh = assets.create(createBoxGeometry(3.2, 0.12, 3.2).unwrap()).unwrap();

  const stoneMat = assets
    .create(Materials.standard({ baseColor: [0.77, 0.76, 0.73, 1], roughness: 0.88, metallic: 0 }))
    .unwrap();
  const barkMat = assets
    .create(
      Materials.standard({
        baseColor: [0.42, 0.3, 0.19, 1],
        roughness: 0.84,
        metallic: 0,
        doubleSided: true,
      }),
    )
    .unwrap();
  const leafTex = createSeededLeafCutoutTexture(assets, 20261216);
  const leafMat = assets
    .create(
      Materials.standard({
        baseColor: [0.3, 0.55, 0.23, 1],
        baseColorTexture: { texture: leafTex },
        alphaCutoff: 0.42,
        doubleSided: true,
        roughness: 0.74,
        metallic: 0,
      }),
    )
    .unwrap();

  const startEye: readonly [number, number, number] = [0, 3.4, 4.6];
  const startTarget: readonly [number, number, number] = [0, 0.0, -2.4];
  const cam = world
    .spawn(
      {
        component: Transform,
        data: { pos: Float32Array.from(startEye), quat: lookAtQuat(startEye, startTarget) },
      },
      {
        component: Camera,
        data: perspective({
          fov: (58 * Math.PI) / 180,
          near: 0.15,
          far: 90,
          aspect: VIEW_W / VIEW_H,
        }),
      },
    )
    .unwrap();

  const baseSunDir = normalizeDir([-0.16, -0.78, -0.6]);
  const sun = world
    .spawn({
      component: DirectionalLight,
      data: {
        direction: Float32Array.from(baseSunDir),
        color: Float32Array.of(1.0, 0.98, 0.94),
        intensity: 4.0,
        castShadow: true,
        cascadeCount: 2,
        mapSize: 2048,
        shadowDistance: 24,
        shadowFilter: DirectionalShadowFilterValue.pcf3,
      },
    })
    .unwrap();

  // Stone pavement & static back courtyard wall
  world
    .spawn(
      { component: Transform, data: { pos: Float32Array.of(0, -0.2, -2.0) } },
      { component: MeshFilter, data: { assetHandle: pavementMesh } },
      { component: MeshRenderer, data: { materials: [stoneMat] } },
      { component: ShadowParticipation, data: { cast: false, receive: true } },
      { component: Visibility, data: { state: VisibilityStateValue.visible } },
    )
    .unwrap();
  world
    .spawn(
      { component: Transform, data: { pos: Float32Array.of(0, 1.4, -7.8) } },
      { component: MeshFilter, data: { assetHandle: wallMesh } },
      { component: MeshRenderer, data: { materials: [stoneMat] } },
      { component: ShadowParticipation, data: { cast: true, receive: true } },
      { component: Visibility, data: { state: VisibilityStateValue.visible } },
    )
    .unwrap();

  // Courtyard tree at z = +0.6 so walking to z = -0.3 puts the tree behind/above the camera
  // while its shadow projects forward onto the stone pavement around z = -1.6..-3.4!
  const baseTrunkPos: readonly [number, number, number] = [0.0, 1.4, 0.6];
  const baseLeftPos: readonly [number, number, number] = [-2.2, 2.3, -0.4];
  const baseRightPos: readonly [number, number, number] = [2.2, 2.3, -0.4];
  const baseBranchPos: readonly [number, number, number] = [-1.15, 2.55, 0.35];
  const baseCanopyPos: readonly [number, number, number] = [0.85, 2.75, 0.35];

  const trunk = world
    .spawn(
      { component: Transform, data: { pos: Float32Array.from(baseTrunkPos) } },
      { component: MeshFilter, data: { assetHandle: trunkMesh } },
      { component: MeshRenderer, data: { materials: [barkMat] } },
      { component: ShadowParticipation, data: { cast: true, receive: true } },
      { component: Visibility, data: { state: VisibilityStateValue.visible } },
    )
    .unwrap();

  const boughLeft = world
    .spawn(
      {
        component: Transform,
        data: { pos: Float32Array.from(baseLeftPos), scale: Float32Array.of(0.032, 0.032, 0.032) },
      },
      { component: MeshFilter, data: { assetHandle: boughHandle } },
      { component: MeshRenderer, data: { materials: [barkMat] } },
      { component: ShadowParticipation, data: { cast: true, receive: true } },
      { component: Visibility, data: { state: VisibilityStateValue.visible } },
    )
    .unwrap();

  const boughRight = world
    .spawn(
      {
        component: Transform,
        data: { pos: Float32Array.from(baseRightPos), scale: Float32Array.of(0.032, 0.032, 0.032) },
      },
      { component: MeshFilter, data: { assetHandle: boughHandle } },
      { component: MeshRenderer, data: { materials: [barkMat] } },
      { component: ShadowParticipation, data: { cast: true, receive: true } },
      { component: Visibility, data: { state: VisibilityStateValue.visible } },
    )
    .unwrap();

  const swayBranch = world
    .spawn(
      {
        component: Transform,
        data: {
          pos: Float32Array.from(baseBranchPos),
          scale: Float32Array.of(0.026, 0.026, 0.026),
        },
      },
      { component: MeshFilter, data: { assetHandle: boughHandle } },
      { component: MeshRenderer, data: { materials: [barkMat] } },
      { component: ShadowParticipation, data: { cast: true, receive: true } },
      { component: Visibility, data: { state: VisibilityStateValue.visible } },
    )
    .unwrap();

  const canopy = world
    .spawn(
      { component: Transform, data: { pos: Float32Array.from(baseCanopyPos) } },
      { component: MeshFilter, data: { assetHandle: canopyMesh } },
      { component: MeshRenderer, data: { materials: [leafMat] } },
      { component: ShadowParticipation, data: { cast: true, receive: true } },
      { component: Visibility, data: { state: VisibilityStateValue.visible } },
    )
    .unwrap();

  return {
    world,
    cam,
    sun,
    trunk,
    boughLeft,
    boughRight,
    swayBranch,
    canopy,
    baseSunDir,
    baseBranchPos,
    baseTrunkPos,
    baseLeftPos,
    baseRightPos,
    baseCanopyPos,
  };
}

function modeConfig(
  mode: ShadowVerifyMode,
  vsmOverrides?: Record<string, unknown>,
): {
  readonly clusterLod:
    | false
    | {
        readonly enabled: true;
        readonly targetPixelsPerEdge: number;
        readonly shadowTargetPixelsPerEdge: number;
      };
  readonly virtualShadowMap:
    | false
    | {
        readonly enabled: true;
        readonly firstLevelExtent: number;
        readonly maxPhysicalPages: number;
        readonly maxRasterWindows: number;
        readonly [k: string]: unknown;
      };
} {
  const useCluster = mode === 'B' || mode === 'D';
  const useVsm = mode === 'C' || mode === 'D';
  return {
    clusterLod: useCluster
      ? { enabled: true, targetPixelsPerEdge: 1.5, shadowTargetPixelsPerEdge: 1.5 }
      : false,
    virtualShadowMap: useVsm
      ? {
          enabled: true,
          firstLevelExtent: 48,
          maxPhysicalPages: 1024,
          maxRasterWindows: 32,
          ...vsmOverrides,
        }
      : false,
  };
}

describe.skipIf(SKIP_DAWN)('Stage 3 Matched-Quality A/B/C/D Shadow Verification [Dawn]', () => {
  it('verifies A/B/C/D parity across camera walk (off-screen tree + return hit), wind sway (tight vs whole-tree bounds + 0 ghosting), sun rotation/cut, tiny-pool & worklist overflow, and disable/recovery/sun-off', async () => {
    let recorder: RecorderAttachment | undefined;
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
      async deviceCreated(device) {
        if (VERIFY_DIR) {
          recorder = (await attachGpuDeviceRecorder(device)).unwrap();
        }
      },
    });
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba8unorm',
      shadowMapSize: 2048,
    }).unwrap();

    try {
      const scene = buildLockedCourtyardTreeScene();
      let ticketSeq = 5000;
      let elapsed = 0;

      const stepFrame = async (
        mode: ShadowVerifyMode,
        vsmOverrides?: Record<string, unknown>,
        tapeName?: string,
      ) => {
        elapsed += 1 / 60;
        propagateTransforms(scene.world);
        const cfg = modeConfig(mode, vsmOverrides);
        if (tapeName && recorder) {
          await native.queue.onSubmittedWorkDone();
        }
        const pendingTape = tapeName && recorder ? recorder.captureFrame() : undefined;
        if (pendingTape && recorder) (await recorder.frameBoundary()).unwrap();

        const t0 = performance.now();
        const ticket = ++ticketSeq;
        host
          .renderWorld(scene.world, {
            width: VIEW_W,
            height: VIEW_H,
            renderPath: 'deferred',
            clusterLod: cfg.clusterLod,
            virtualShadowMap: cfg.virtualShadowMap as Parameters<
              KernelRenderHost['renderWorld']
            >[1]['virtualShadowMap'],
            readbackTicketId: ticket,
            elapsedSeconds: elapsed,
            deltaSeconds: 1 / 60,
          })
          .unwrap();
        const cpuSubmitMs = performance.now() - t0;
        const rb = (await host.readbackTicket(ticket)).unwrap();
        const completedFrameMs = performance.now() - t0;

        if (pendingTape && recorder && tapeName) {
          await native.queue.onSubmittedWorkDone();
          (await recorder.frameBoundary()).unwrap();
          saveArtifact(tapeName, (await pendingTape).unwrap().bytes);
        }

        const vsmTel =
          cfg.virtualShadowMap !== false ? await host.readVirtualShadowMapTelemetry() : undefined;
        return {
          pixels: new Uint8Array(rb.pixels),
          cpuSubmitMs,
          completedFrameMs,
          vsmDiag: host.getVirtualShadowMapDiagnostics(),
          vsmTel,
          clDiag: host.getClusterLodDiagnostics(),
          passes: [...host.renderer.getExecutedPassNames()],
        };
      };

      const setCameraPose = (
        eye: readonly [number, number, number],
        target: readonly [number, number, number],
      ) => {
        scene.world
          .set(scene.cam, Transform, {
            pos: Float32Array.from(eye),
            quat: lookAtQuat(eye, target),
          })
          .unwrap();
      };

      // =========================================================================
      // Scenario 1: Walk far -> close -> past trunk (off-screen tree) -> turn & return
      // =========================================================================
      const farWp = { name: 'far', eye: [0, 3.6, 5.2] as const, target: [0, 0.0, -2.5] as const };
      const pastTrunkWp = {
        name: 'past-trunk',
        eye: [0, 2.3, -0.4] as const,
        target: [0, 0.0, -3.4] as const,
      };
      const walkWaypoints: readonly {
        readonly name: string;
        readonly eye: readonly [number, number, number];
        readonly target: readonly [number, number, number];
      }[] = [
        { name: 'far', eye: [0, 3.6, 5.2], target: [0, 0.0, -2.5] },
        { name: 'approach', eye: [0, 2.8, 2.4], target: [0, 0.0, -2.5] },
        { name: 'past-trunk', eye: [0, 2.3, -0.4], target: [0, 0.0, -3.4] },
        { name: 'turn-around', eye: [0, 2.6, 2.4], target: [0, 0.0, -2.5] },
        { name: 'return-far', eye: [0, 3.6, 5.2], target: [0, 0.0, -2.5] },
      ];

      const modes: readonly ShadowVerifyMode[] = ['A', 'B', 'C', 'D'];
      const pastTrunkImages: Record<ShadowVerifyMode, Uint8Array> = {
        A: new Uint8Array(0),
        B: new Uint8Array(0),
        C: new Uint8Array(0),
        D: new Uint8Array(0),
      };
      const coldImages: Record<ShadowVerifyMode, Uint8Array> = {
        A: new Uint8Array(0),
        B: new Uint8Array(0),
        C: new Uint8Array(0),
        D: new Uint8Array(0),
      };
      const walkIntervalsByMode: Record<ShadowVerifyMode, number[]> = {
        A: [],
        B: [],
        C: [],
        D: [],
      };
      const walkSummaryByMode: Record<string, unknown> = {};

      for (const m of modes) {
        // Cleanly retire any previous VSM state so each mode cold-starts identically
        setCameraPose(farWp.eye, farWp.target);
        await stepFrame('A');

        const stepRecords: unknown[] = [];
        for (const [i, wp] of walkWaypoints.entries()) {
          setCameraPose(wp.eye, wp.target);
          const tapeName = i === 0 ? `stage3-mode-${m}.rhitape` : undefined;
          const res = await stepFrame(m, undefined, tapeName);
          walkIntervalsByMode[m].push(res.completedFrameMs);
          if (i === 0) {
            coldImages[m] = res.pixels;
            saveArtifact(`stage3-mode-${m}-far.png`, encodePng(VIEW_W, VIEW_H, res.pixels));
          }
          if (wp.name === 'past-trunk') {
            pastTrunkImages[m] = res.pixels;
            saveArtifact(`stage3-mode-${m}-past-trunk.png`, encodePng(VIEW_W, VIEW_H, res.pixels));
          }
          if (m === 'C' || m === 'D') {
            expect(res.vsmDiag?.active).toBe(true);
            expect(res.passes.some((p) => p.includes('shadow-csm'))).toBe(false);
            expect(res.vsmDiag?.csmFallbackBytes).toBe(0);
            expect(res.vsmTel?.bidirectionalConsistencyErrors).toBe(0);
            expect(res.vsmTel?.unmappedPixels).toBe(0);
            if (wp.name === 'return-far') {
              // Returning to previously visited courtyard view hits cached physical pages!
              expect(res.vsmTel?.hitPages).toBeGreaterThan(0);
            }
          } else {
            expect(res.vsmDiag).toBeUndefined();
          }
          stepRecords.push({
            waypoint: wp.name,
            cpuSubmitMs: Number(res.cpuSubmitMs.toFixed(3)),
            completedFrameMs: Number(res.completedFrameMs.toFixed(3)),
            vsmDiag: res.vsmDiag
              ? {
                  activeBufferBytes: res.vsmDiag.activeBufferBytes,
                  csmFallbackBytes: res.vsmDiag.csmFallbackBytes,
                  totalShadowBytes: res.vsmDiag.activeBufferBytes,
                  cpuPrepMs: Number(res.vsmDiag.cpuPrepMs.toFixed(3)),
                  invalidationReasons: res.vsmDiag.invalidationReasons,
                }
              : null,
            vsmTelemetry: res.vsmTel ?? null,
          });
        }
        walkSummaryByMode[m] = {
          intervals: summarizeIntervals(walkIntervalsByMode[m]),
          waypoints: stepRecords,
        };
      }

      // Negative control at 'past-trunk' (tree at z = +0.6 is behind camera at z = -0.4):
      // Turning off directional shadow proves the off-screen tree was casting shadow onto pavement!
      setCameraPose(pastTrunkWp.eye, pastTrunkWp.target);
      scene.world.set(scene.sun, DirectionalLight, { castShadow: false }).unwrap();
      const unshadowedPastTrunk = await stepFrame('A');
      saveArtifact(
        'stage3-negative-control-sun-off.png',
        encodePng(VIEW_W, VIEW_H, unshadowedPastTrunk.pixels),
      );
      scene.world.set(scene.sun, DirectionalLight, { castShadow: true }).unwrap();

      const unshadowedPavementLuma = measureRoiLuma(
        unshadowedPastTrunk.pixels,
        VIEW_W,
        36,
        124,
        48,
        112,
      );
      for (const m of modes) {
        const shadowedLuma = measureRoiLuma(pastTrunkImages[m], VIEW_W, 36, 124, 48, 112);
        expect(unshadowedPavementLuma - shadowedLuma).toBeGreaterThan(0.035);
      }

      // Pairwise matched visual parity across A vs B, C vs A, D vs B, D vs C
      const diffAB = computeRoiDiff(coldImages.A, coldImages.B, VIEW_W, 12, 148, 28, 114);
      const diffCA = computeRoiDiff(coldImages.C, coldImages.A, VIEW_W, 12, 148, 28, 114);
      const diffDB = computeRoiDiff(coldImages.D, coldImages.B, VIEW_W, 12, 148, 28, 114);
      const diffDC = computeRoiDiff(coldImages.D, coldImages.C, VIEW_W, 12, 148, 28, 114);
      expect(diffAB.meanAbsDiff).toBeLessThan(0.03);
      expect(diffCA.meanAbsDiff).toBeLessThan(0.035);
      expect(diffDB.meanAbsDiff).toBeLessThan(0.035);
      expect(diffDC.meanAbsDiff).toBeLessThan(0.03);

      // =========================================================================
      // Scenario 2: Stationary camera + swaying branches (tight vs whole-tree bounds) -> wind stop
      // =========================================================================
      setCameraPose(farWp.eye, farWp.target);
      await stepFrame('A'); // reset VSM
      const restD = await stepFrame('D');
      const steadyBeforeWind = await stepFrame('D');
      expect(steadyBeforeWind.vsmTel?.invalidatedRedrawPages).toBe(0);
      expect(steadyBeforeWind.vsmTel?.activeWindowCount).toBe(0);

      // 2a. Tight branch bounds sway (only swayBranch moves)
      const tightWindRedrawPages: number[] = [];
      const tightWindIntervals: number[] = [];
      const tightClusterOutputs: number[] = [];
      for (let f = 1; f <= 4; f++) {
        const dx = Math.sin(f * 1.1) * 0.45;
        scene.world
          .set(scene.swayBranch, Transform, {
            pos: Float32Array.of(
              scene.baseBranchPos[0] + dx,
              scene.baseBranchPos[1],
              scene.baseBranchPos[2],
            ),
            scale: Float32Array.of(0.026, 0.026, 0.026),
          })
          .unwrap();
        const wf = await stepFrame('D');
        tightWindRedrawPages.push(wf.vsmTel?.invalidatedRedrawPages ?? 0);
        tightWindIntervals.push(wf.completedFrameMs);
        tightClusterOutputs.push(wf.vsmTel?.clusterOutputCount ?? 0);
        expect(wf.vsmTel?.hitPages).toBeGreaterThan(0);
      }

      // 2b. Whole-tree bounds sway counterexample (trunk + left/right boughs + canopy + branch all dirty)
      const wholeTreeRedrawPages: number[] = [];
      for (let f = 1; f <= 2; f++) {
        const eps = f * 0.08;
        scene.world
          .set(scene.trunk, Transform, {
            pos: Float32Array.of(
              scene.baseTrunkPos[0] + eps,
              scene.baseTrunkPos[1],
              scene.baseTrunkPos[2],
            ),
          })
          .unwrap();
        scene.world
          .set(scene.boughLeft, Transform, {
            pos: Float32Array.of(
              scene.baseLeftPos[0] + eps,
              scene.baseLeftPos[1],
              scene.baseLeftPos[2],
            ),
            scale: Float32Array.of(0.032, 0.032, 0.032),
          })
          .unwrap();
        scene.world
          .set(scene.boughRight, Transform, {
            pos: Float32Array.of(
              scene.baseRightPos[0] + eps,
              scene.baseRightPos[1],
              scene.baseRightPos[2],
            ),
            scale: Float32Array.of(0.032, 0.032, 0.032),
          })
          .unwrap();
        scene.world
          .set(scene.canopy, Transform, {
            pos: Float32Array.of(
              scene.baseCanopyPos[0] + eps,
              scene.baseCanopyPos[1],
              scene.baseCanopyPos[2],
            ),
          })
          .unwrap();
        const wtf = await stepFrame('D');
        wholeTreeRedrawPages.push(wtf.vsmTel?.invalidatedRedrawPages ?? 0);
      }
      const meanTightRedraw =
        tightWindRedrawPages.reduce((a, b) => a + b, 0) / tightWindRedrawPages.length;
      const meanWholeTreeRedraw =
        wholeTreeRedrawPages.reduce((a, b) => a + b, 0) / wholeTreeRedrawPages.length;
      expect(meanWholeTreeRedraw).toBeGreaterThan(meanTightRedraw);

      // 2c. Restore exact rest pose -> wind stops -> 0 ghosting & next stationary frame has 0 redraws
      scene.world
        .set(scene.trunk, Transform, { pos: Float32Array.from(scene.baseTrunkPos) })
        .unwrap();
      scene.world
        .set(scene.boughLeft, Transform, {
          pos: Float32Array.from(scene.baseLeftPos),
          scale: Float32Array.of(0.032, 0.032, 0.032),
        })
        .unwrap();
      scene.world
        .set(scene.boughRight, Transform, {
          pos: Float32Array.from(scene.baseRightPos),
          scale: Float32Array.of(0.032, 0.032, 0.032),
        })
        .unwrap();
      scene.world
        .set(scene.swayBranch, Transform, {
          pos: Float32Array.from(scene.baseBranchPos),
          scale: Float32Array.of(0.026, 0.026, 0.026),
        })
        .unwrap();
      scene.world
        .set(scene.canopy, Transform, { pos: Float32Array.from(scene.baseCanopyPos) })
        .unwrap();
      await stepFrame('D'); // redraws rest pose
      const windStoppedSteady = await stepFrame('D');
      saveArtifact(
        'stage3-mode-D-wind-stopped.png',
        encodePng(VIEW_W, VIEW_H, windStoppedSteady.pixels),
      );
      expect(windStoppedSteady.vsmTel?.invalidatedRedrawPages).toBe(0);
      expect(windStoppedSteady.vsmTel?.dirtySlotsCleared).toBe(0);
      const ghostDiff = computeRoiDiff(
        restD.pixels,
        windStoppedSteady.pixels,
        VIEW_W,
        12,
        148,
        28,
        114,
      );
      expect(ghostDiff.meanAbsDiff).toBeLessThan(0.004);

      // =========================================================================
      // Scenario 3: Rotating directional light + camera cut -> cold-page spike
      // =========================================================================
      const genBeforeRotate = windStoppedSteady.vsmDiag?.projectionGeneration;
      const rotatedSun = normalizeDir([0.28, -0.76, -0.58]);
      scene.world
        .set(scene.sun, DirectionalLight, { direction: Float32Array.from(rotatedSun) })
        .unwrap();
      const sunRotatedFrame = await stepFrame('D');
      expect(sunRotatedFrame.vsmDiag?.invalidationReasons).toContain('light-direction-changed');
      expect(sunRotatedFrame.vsmDiag?.projectionGeneration).toBeGreaterThan(genBeforeRotate);
      expect(sunRotatedFrame.vsmTel?.hitPages).toBe(0);
      expect(sunRotatedFrame.vsmTel?.allocatedPages).toBe(sunRotatedFrame.vsmTel?.requestedPages);

      // Sharp camera cut to side courtyard view + restore base sun
      setCameraPose([-4.2, 3.2, 1.2], [0.5, 0.0, -2.5]);
      const cameraCutFrame = await stepFrame('D');
      expect(cameraCutFrame.vsmTel?.allocatedPages).toBeGreaterThan(0);
      expect(cameraCutFrame.vsmTel?.bidirectionalConsistencyErrors).toBe(0);

      scene.world
        .set(scene.sun, DirectionalLight, { direction: Float32Array.from(scene.baseSunDir) })
        .unwrap();
      setCameraPose(farWp.eye, farWp.target);
      await stepFrame('D');

      // =========================================================================
      // Scenario 4: Tiny page pool & command/worklist overflow -> VSM coverage & recovery
      // =========================================================================
      const tinyPoolFrame = await stepFrame('D', { maxPhysicalPages: 4, maxRasterWindows: 2 });
      saveArtifact(
        'stage3-mode-D-tiny-pool-coverage.png',
        encodePng(VIEW_W, VIEW_H, tinyPoolFrame.pixels),
      );
      expect(tinyPoolFrame.vsmTel?.missingPages).toBeGreaterThan(0);
      expect(tinyPoolFrame.vsmTel?.coarseSampledPixels).toBeGreaterThan(0);
      expect(tinyPoolFrame.vsmTel?.unmappedPixels).toBe(0);
      expect(tinyPoolFrame.vsmTel?.outsideClipmapPixels).toBe(0);
      expect(tinyPoolFrame.vsmTel?.vsmSampledPixels).toBe(tinyPoolFrame.vsmTel?.receiverPixels);
      expect(tinyPoolFrame.vsmTel?.bidirectionalConsistencyErrors).toBe(0);
      expect(tinyPoolFrame.vsmDiag?.replacementPeakBytes).toBeGreaterThan(
        tinyPoolFrame.vsmDiag?.poolBytes,
      );
      const tinyCoverageParity = computeRoiDiff(
        coldImages.D,
        tinyPoolFrame.pixels,
        VIEW_W,
        12,
        148,
        28,
        114,
      );
      // Outer fallback evaluates the active directional PCF kernel (softer penumbra than sharp near),
      // so 4-page tiny-pool fallback stays within 0.05 meanAbsDiff of full-pool near parity.
      expect(tinyCoverageParity.meanAbsDiff).toBeLessThan(0.05);

      const tinyWorklistFrame = await stepFrame('D', {
        maxPhysicalPages: 1024,
        maxRasterWindows: 32,
        maxWindowClusterIndices: 192,
      });
      expect(tinyWorklistFrame.vsmTel?.clusterWindowOverflowCount).toBeGreaterThan(0);
      expect(tinyWorklistFrame.vsmTel?.bidirectionalConsistencyErrors).toBe(0);

      const recoveredFromOverflow = await stepFrame('D');
      expect(recoveredFromOverflow.vsmTel?.missingPages).toBe(0);
      expect(recoveredFromOverflow.vsmTel?.clusterWindowOverflowCount).toBe(0);
      expect(recoveredFromOverflow.vsmTel?.unmappedPixels).toBe(0);
      const postOverflowDiff = computeRoiDiff(
        coldImages.D,
        recoveredFromOverflow.pixels,
        VIEW_W,
        12,
        148,
        28,
        114,
      );
      expect(postOverflowDiff.meanAbsDiff).toBeLessThan(0.008);

      // Export all 4 Stage 3 VSM debug overlays on the Courtyard Tree scene
      for (const dm of ['vsm-pages', 'vsm-slots', 'vsm-invalidation', 'vsm-fallback'] as const) {
        const dbg = await stepFrame('D', { debugMode: dm });
        expect(measureRoiLuma(dbg.pixels, VIEW_W, 12, 148, 24, 110)).toBeGreaterThan(0.04);
        saveArtifact(`stage3-debug-${dm}.png`, encodePng(VIEW_W, VIEW_H, dbg.pixels));
      }

      // =========================================================================
      // Scenario 5: Disable VSM (0 leaked passes/state) & device-loss recover()
      // =========================================================================
      const disabledFrame = await stepFrame('B');
      expect(disabledFrame.vsmDiag).toBeUndefined();
      expect(disabledFrame.passes.some((p) => p.startsWith('vsm-'))).toBe(false);

      await stepFrame('D');
      const origRecover = kernel.recoverDevice;
      (kernel as { recoverDevice?: () => { ok: true; value: number } }).recoverDevice = () =>
        origRecover !== undefined
          ? (origRecover.call(kernel) as { ok: true; value: number })
          : { ok: true, value: 2 };
      expect(host.renderer.recover().ok).toBe(true);
      const postRecoverD = await stepFrame('D');
      expect(postRecoverD.vsmDiag?.lifecycle.deviceRecoveryResets).toBe(1);
      expect(postRecoverD.vsmTel?.bidirectionalConsistencyErrors).toBe(0);

      saveArtifact(
        'stage3-dawn-abcd-metrics.json',
        JSON.stringify(
          {
            resolution: { width: VIEW_W, height: VIEW_H },
            pairwiseVisualDiff: { diffAB, diffCA, diffDB, diffDC },
            offscreenPastTrunkLuma: {
              sunShadowOff: Number(unshadowedPavementLuma.toFixed(4)),
              modeA: Number(measureRoiLuma(pastTrunkImages.A, VIEW_W, 36, 124, 48, 112).toFixed(4)),
              modeB: Number(measureRoiLuma(pastTrunkImages.B, VIEW_W, 36, 124, 48, 112).toFixed(4)),
              modeC: Number(measureRoiLuma(pastTrunkImages.C, VIEW_W, 36, 124, 48, 112).toFixed(4)),
              modeD: Number(measureRoiLuma(pastTrunkImages.D, VIEW_W, 36, 124, 48, 112).toFixed(4)),
            },
            walkByMode: walkSummaryByMode,
            windSway: {
              tightBranchRedrawPages: tightWindRedrawPages,
              tightBranchMeanRedrawPages: Number(meanTightRedraw.toFixed(2)),
              tightBranchClusterOutputs: tightClusterOutputs,
              tightBranchIntervals: summarizeIntervals(tightWindIntervals),
              wholeTreeCounterexampleRedrawPages: wholeTreeRedrawPages,
              wholeTreeMeanRedrawPages: Number(meanWholeTreeRedraw.toFixed(2)),
              windStopGhostMeanAbsDiff: Number(ghostDiff.meanAbsDiff.toFixed(6)),
            },
            sunRotationCounterexample: {
              invalidationReasons: sunRotatedFrame.vsmDiag?.invalidationReasons,
              requestedPages: sunRotatedFrame.vsmTel?.requestedPages,
              allocatedPages: sunRotatedFrame.vsmTel?.allocatedPages,
              hitPages: sunRotatedFrame.vsmTel?.hitPages,
              completedFrameMs: Number(sunRotatedFrame.completedFrameMs.toFixed(3)),
            },
            overflowCounterexample: {
              tinyPoolPages: 4,
              tinyPoolMissingPages: tinyPoolFrame.vsmTel?.missingPages,
              tinyPoolCoarseSampledPixels: tinyPoolFrame.vsmTel?.coarseSampledPixels,
              tinyPoolUnmappedPixelRatio: Number(
                tinyPoolFrame.vsmTel?.fallbackPixelRatioMissingPage.toFixed(4),
              ),
              tinyPoolParityMeanAbsDiff: Number(tinyCoverageParity.meanAbsDiff.toFixed(5)),
              tinyWorklistCapIndices: 192,
              tinyWorklistOverflowWindows: tinyWorklistFrame.vsmTel?.clusterWindowOverflowCount,
              replacementPeakBytes: tinyPoolFrame.vsmDiag?.replacementPeakBytes,
              csmFallbackBytes: tinyPoolFrame.vsmDiag?.csmFallbackBytes,
              recoveredMissingPages: recoveredFromOverflow.vsmTel?.missingPages,
              recoveredParityMeanAbsDiff: Number(postOverflowDiff.meanAbsDiff.toFixed(6)),
            },
          },
          null,
          2,
        ),
      );
    } finally {
      recorder?.dispose();
      host.dispose();
      kernel.dispose();
      native.destroy();
    }
  });
});
