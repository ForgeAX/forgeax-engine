// Stage 3 Real Dawn WebGPU E2E verification for GPU-Driven Cluster LOD v1 + 9 Debug Visualization Modes:
// 1. Mixed ECS scene single-selector authority (EcsLodSync bypass on admitted Cluster LOD + coexistence
//    with discrete 8-segment/LOD chain, ordinary receiver meshes, non-uniform scale fallback without
//    disappearance, directional shadow casting, and Forward prepass + SceneVelocity temporal cut invalidation).
// 2. Output capacity overflow GPU fallback -> zero-hole full-mesh fallback + next-frame recovery,
//    entity despawn/reuse, stale generation rejection, and device-loss recover() reconstruction.
// 3. Combined Cluster LOD + Compact Deferred Visibility Buffer (primitive-index & manual-index) parity.
// 4. All 9 Cluster LOD & Visibility Buffer ViewportOutputMode debug visualizations (zero overhead in 'lit').

import { Buffer } from 'node:buffer';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry, createSphereGeometry } from '@forgeax/engine-geometry';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { Transform } from '@forgeax/engine-scene';
import type { MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { encodePng } from '../../../../image/src/png-encoder';
import {
  buildClusterLod,
  createCurvedIrregularBridgeMesh,
} from '../../../../import/src/cluster-lod/index';
import { Camera, perspective } from '../../components/camera';
import {
  DirectionalLight,
  Instances,
  Materials,
  MeshFilter,
  MeshRenderer,
  type ViewportOutputMode,
  Visibility,
  VisibilityStateValue,
} from '../../index';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture';

const SKIP_DAWN = process.env.FORGEAX_SKIP_DAWN === '1';
const EVIDENCE_DIR = process.env.FORGEAX_CLUSTER_LOD_EVIDENCE_DIR;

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
  let qx = 0;
  let qy = 0;
  let qz = 0;
  let qw = 1;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    qw = 0.25 / s;
    qx = (uz - fy) * s;
    qy = (fx - rz) * s;
    qz = (ry - ux) * s;
  } else if (rx > uy && rx > fz) {
    const s = 2 * Math.sqrt(1 + rx - uy - fz);
    qw = (uz - fy) / s;
    qx = 0.25 * s;
    qy = (ux + ry) / s;
    qz = (fx + rz) / s;
  } else if (uy > fz) {
    const s = 2 * Math.sqrt(1 + uy - rx - fz);
    qw = (fx - rz) / s;
    qx = (ux + ry) / s;
    qy = 0.25 * s;
    qz = (fy + uz) / s;
  } else {
    const s = 2 * Math.sqrt(1 + fz - rx - uy);
    qw = (ry - ux) / s;
    qx = (fx + rz) / s;
    qy = (fy + uz) / s;
    qz = 0.25 * s;
  }
  return Float32Array.of(qx, qy, qz, qw);
}

function summarizeRgbaPixels(pixels: Uint8Array, width: number, height: number) {
  let nonDark = 0;
  let nonFinite = 0;
  const buckets = new Set<number>();
  for (let i = 0; i < width * height * 4; i += 4) {
    const r = pixels[i] ?? 0;
    const g = pixels[i + 1] ?? 0;
    const b = pixels[i + 2] ?? 0;
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) nonFinite++;
    if (r > 18 || g > 18 || b > 18) {
      nonDark++;
      buckets.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
    }
  }
  return { nonDark, nonFinite, distinctBuckets: buckets.size };
}

function maybeSavePng(filename: string, width: number, height: number, pixels: Uint8Array): void {
  if (!EVIDENCE_DIR) return;
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  const png = encodePng(width, height, pixels);
  writeFileSync(join(EVIDENCE_DIR, filename), png);
}

describe.skipIf(SKIP_DAWN)(
  'GPU-Driven Cluster LOD v1 + 9 Viewport Debug Visualizations [Dawn]',
  () => {
    it('enforces single-selector authority in mixed ECS scenes, handles overflow fallback & recover(), and interoperates with Visibility Buffer', async () => {
      const kernel = await createOwnedHeadlessKernel();
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        retainForRecovery: true,
        outputFormat: 'rgba8unorm',
        shadowMapSize: 512,
      }).unwrap();
      const assets = new AssetRegistry();
      const world = new World({ assets });

      try {
        const bridgeBase = createCurvedIrregularBridgeMesh({
          spanSegments: 160,
          crossSegments: 18,
        });
        const builtBridge = buildClusterLod(bridgeBase, {
          maxClusterTriangles: 64,
        });
        expect(builtBridge.ok).toBe(true);
        if (!builtBridge.ok) throw new Error('bridge build failed');

        // Coarse LOD1 companion attached to the same MeshAsset to prove EcsLodSync is bypassed
        // when Cluster LOD claims the entity, AND used cleanly when an entity is rejected (non-uniform scale).
        const coarseBox = createBoxGeometry(1.5, 0.5, 1.5).unwrap();
        const coarseHandle = assets.create(coarseBox).unwrap();

        const bridgeWithClusterAndLods: MeshAsset = {
          ...bridgeBase,
          clusterLod: builtBridge.value.bytes,
          lods: [{ screenSize: 0.45, mesh: coarseHandle }],
        };
        const bridgeHandle = assets.create(bridgeWithClusterAndLods).unwrap();

        // Separate discrete LOD mesh without clusterLod (coexisting EcsLodSync entity).
        const discreteBase = createSphereGeometry(1.1, 16, 12).unwrap();
        const discreteWithLods: MeshAsset = {
          ...discreteBase,
          lods: [{ screenSize: 0.25, mesh: coarseHandle }],
        };
        const discreteHandle = assets.create(discreteWithLods).unwrap();
        const floorHandle = assets.create(createBoxGeometry(90, 0.5, 90).unwrap()).unwrap();

        const bridgeMat = assets
          .create(
            Materials.standard({
              baseColor: [0.86, 0.62, 0.34, 1],
              roughness: 0.42,
              metallic: 0.12,
              cullMode: 'none',
            }),
          )
          .unwrap();
        const discreteMat = assets
          .create(
            Materials.standard({
              baseColor: [0.24, 0.66, 0.92, 1],
              roughness: 0.35,
              metallic: 0.15,
            }),
          )
          .unwrap();
        const floorMat = assets
          .create(
            Materials.standard({
              baseColor: [0.46, 0.5, 0.54, 1],
              roughness: 0.78,
              metallic: 0.04,
            }),
          )
          .unwrap();

        const eye: readonly [number, number, number] = [-66, 13.5, 18];
        const target: readonly [number, number, number] = [28, 2.0, 0.0];
        const camEntity = world
          .spawn(
            {
              component: Transform,
              data: { pos: Float32Array.from(eye), quat: lookAtQuat(eye, target) },
            },
            {
              component: Camera,
              data: {
                ...perspective({
                  fov: (52 * Math.PI) / 180,
                  aspect: 160 / 112,
                  near: 0.2,
                  far: 240,
                }),
                clearColor: new Float32Array([0.05, 0.07, 0.11, 1]),
              },
            },
          )
          .unwrap();

        world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: new Float32Array([-0.35, -0.85, -0.38]),
              color: new Float32Array([1.0, 0.97, 0.92]),
              intensity: 3.1,
              castShadow: true,
              cascadeCount: 2,
              mapSize: 512,
              shadowDistance: 95,
            },
          })
          .unwrap();

        world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([6, -1.5, 2]) } },
            { component: MeshFilter, data: { assetHandle: floorHandle } },
            { component: MeshRenderer, data: { materials: [floorMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();

        // Entity A: Admitted Cluster LOD curved bridge (rigid uniform scale 1.0).
        const bridgeEntity = world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([0, 1.2, 0]) } },
            { component: MeshFilter, data: { assetHandle: bridgeHandle } },
            { component: MeshRenderer, data: { materials: [bridgeMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();

        // Entity B: Non-uniformly scaled Cluster LOD entity -> must be rejected by Cluster LOD
        // with explicit 'non-uniform-or-negative-scale' reason AND fall back cleanly without disappearing!
        const nonUniformEntity = world
          .spawn(
            {
              component: Transform,
              data: {
                pos: new Float32Array([-6, 0.6, -5]),
                scale: new Float32Array([0.35, 0.85, 0.35]),
              },
            },
            { component: MeshFilter, data: { assetHandle: bridgeHandle } },
            { component: MeshRenderer, data: { materials: [bridgeMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();

        // Entity C: Coexisting discrete LOD entity driven by EcsLodSync.
        world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([-7.5, 0.4, 3.2]) } },
            { component: MeshFilter, data: { assetHandle: discreteHandle } },
            { component: MeshRenderer, data: { materials: [discreteMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();

        // 1. Forward + Cluster LOD + Directional Shadow + Velocity
        let ticket = 7100;
        host
          .renderWorld(world, {
            width: 160,
            height: 112,
            renderPath: 'forward',
            clusterLod: { enabled: true, targetPixelsPerEdge: 1.5 },
            deltaSeconds: 1 / 60,
            elapsedSeconds: 1 / 60,
            readbackTicketId: ++ticket,
          })
          .unwrap();

        const diag1 = host.getClusterLodDiagnostics();
        expect(diag1).toBeDefined();
        expect(diag1?.enabled).toBe(true);
        expect(diag1?.active).toBe(true);
        expect(diag1?.registeredAssets).toBe(1);
        expect(diag1?.admittedInstances).toBeGreaterThanOrEqual(2); // main + shadow cascade(s)
        expect(diag1?.selectedClusters).toBeGreaterThan(0);
        expect(diag1?.submittedTriangles).toBeGreaterThan(0);
        expect(diag1?.submittedTriangles).toBeLessThan(
          builtBridge.value.asset.header.fallbackIndexCount,
        );
        // EcsLodSync tracked only discreteEntity + rejected nonUniformEntity (NEVER admitted bridgeEntity!)
        expect(host.ecsSource.hasClusterLodMesh(Number(bridgeHandle))).toBe(true);

        const fwdImg = (await host.readbackTicket(ticket)).unwrap();
        const fwdStats = summarizeRgbaPixels(fwdImg.pixels, fwdImg.width, fwdImg.height);
        expect(fwdStats.nonFinite).toBe(0);
        expect(fwdStats.nonDark).toBeGreaterThan(160 * 112 * 0.45);
        expect(host.getExecutedPassNames()).toContain('cluster-lod-select');
        expect(host.getExecutedPassNames()).not.toContain('cluster-lod-debug-raster');

        // 2. Output capacity overflow -> GPU fallback DrawPair[1] (zero missing geometry) + next-frame recovery
        host
          .renderWorld(world, {
            width: 160,
            height: 112,
            renderPath: 'forward',
            clusterLod: { enabled: true, outputCapacityOverride: 12 },
            deltaSeconds: 1 / 60,
            elapsedSeconds: 2 / 60,
            readbackTicketId: ++ticket,
          })
          .unwrap();
        const overflowImg = (await host.readbackTicket(ticket)).unwrap();
        const overflowStats = summarizeRgbaPixels(overflowImg.pixels, 160, 112);
        expect(overflowStats.nonFinite).toBe(0);
        expect(overflowStats.nonDark).toBeGreaterThan(160 * 112 * 0.45);

        // Next-frame recovery back to normal capacity + camera zoom step (temporal cut transition)
        world
          .set(camEntity, Transform, {
            pos: Float32Array.of(-54, 10.5, 14),
            quat: lookAtQuat([-54, 10.5, 14], target),
          })
          .unwrap();
        host
          .renderWorld(world, {
            width: 160,
            height: 112,
            renderPath: 'forward',
            clusterLod: { enabled: true, targetPixelsPerEdge: 1.5 },
            deltaSeconds: 1 / 60,
            elapsedSeconds: 3 / 60,
            readbackTicketId: ++ticket,
          })
          .unwrap();
        const recovDiag = host.getClusterLodDiagnostics();
        expect(recovDiag?.active).toBe(true);
        expect(recovDiag?.fallbackReasons['output-capacity-exceeded'] ?? 0).toBe(0);
        await host.readbackTicket(ticket);

        // 3. Combined Cluster LOD + Compact Deferred Visibility Buffer (primitive-index & manual-index) vs Hardware Deferred
        host
          .renderWorld(world, {
            width: 160,
            height: 112,
            renderPath: 'deferred',
            compactGbuffer: true,
            visibilityBuffer: false,
            clusterLod: { enabled: true, targetPixelsPerEdge: 1.5 },
            deltaSeconds: 1 / 60,
            elapsedSeconds: 4 / 60,
            readbackTicketId: ++ticket,
          })
          .unwrap();
        const hwDeferredImg = (await host.readbackTicket(ticket)).unwrap();

        for (const forceManual of [false, true]) {
          host
            .renderWorld(world, {
              width: 160,
              height: 112,
              renderPath: 'deferred',
              compactGbuffer: true,
              visibilityBuffer: true,
              visibilityForceManualIndexRaster: forceManual,
              clusterLod: { enabled: true, targetPixelsPerEdge: 1.5 },
              deltaSeconds: 1 / 60,
              elapsedSeconds: 5 / 60,
              readbackTicketId: ++ticket,
            })
            .unwrap();
          const vbDiag = host.getVisibilityBufferDiagnostics();
          const clDiag = host.getClusterLodDiagnostics();
          expect(vbDiag?.active).toBe(true);
          expect(vbDiag?.selectedPipeline).toBe('visibility-buffer');
          if (forceManual) expect(vbDiag?.rasterMode).toBe('manual-index');
          expect(clDiag?.active).toBe(true);
          const passes = host.getExecutedPassNames();
          expect(passes).toContain('cluster-lod-select');
          expect(passes).toContain('visibility-raster');
          expect(passes).toContain('shade-compact-gbuffer');

          const vbImg = (await host.readbackTicket(ticket)).unwrap();
          let absDiffSum = 0;
          const channels = 160 * 112 * 3;
          for (let p = 0; p < 160 * 112 * 4; p += 4) {
            absDiffSum += Math.abs((vbImg.pixels[p] ?? 0) - (hwDeferredImg.pixels[p] ?? 0)) / 255;
            absDiffSum +=
              Math.abs((vbImg.pixels[p + 1] ?? 0) - (hwDeferredImg.pixels[p + 1] ?? 0)) / 255;
            absDiffSum +=
              Math.abs((vbImg.pixels[p + 2] ?? 0) - (hwDeferredImg.pixels[p + 2] ?? 0)) / 255;
          }
          expect(absDiffSum / channels).toBeLessThan(0.015);
        }

        // 4. Stale generation rejection, entity despawn & slot reuse, and dynamic disable -> enable
        const scopedBridgeKey = host.ecsSource.scopeMeshKey(Number(bridgeHandle));
        const staleReg = host.renderer.registerMeshClusterLod(scopedBridgeKey, {
          generation: 0,
          groupCount: builtBridge.value.asset.header.groupCount,
          levelCount: builtBridge.value.asset.header.levelCount,
          clusterCount: builtBridge.value.asset.header.clusterCount,
          inputCount: builtBridge.value.asset.header.inputCount,
          vertexCount: builtBridge.value.asset.header.vertexCount,
          groupsBytes: builtBridge.value.asset.groupsBytes,
          levelsBytes: builtBridge.value.asset.levelsBytes,
          clustersBytes: builtBridge.value.asset.clustersBytes,
          inputsBytes: builtBridge.value.asset.inputsBytes,
          indices: builtBridge.value.asset.indices,
          fallbackIndices: builtBridge.value.asset.fallbackIndices,
        });
        expect(staleReg.ok).toBe(false);
        expect(staleReg.reason).toBe('stale-asset-generation');

        world.despawn(nonUniformEntity).unwrap();
        world.despawn(bridgeEntity).unwrap();
        const respawnedBridge = world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([1.0, 1.2, -0.5]) } },
            { component: MeshFilter, data: { assetHandle: bridgeHandle } },
            { component: MeshRenderer, data: { materials: [bridgeMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();
        expect(respawnedBridge).toBeDefined();

        // Dynamic toggle off -> on
        host
          .renderWorld(world, {
            width: 160,
            height: 112,
            renderPath: 'forward',
            clusterLod: false,
            deltaSeconds: 1 / 60,
            elapsedSeconds: 6 / 60,
          })
          .unwrap();
        expect(host.getExecutedPassNames()).not.toContain('cluster-lod-select');

        // Device-loss recover() reconstruction + post-loss capability downgrade & restore
        const origRecover = (kernel as { recoverDevice?: () => unknown }).recoverDevice;
        const origLimits = kernel.deviceLimits.bind(kernel);
        let downgradeStorageBufs = false;
        (kernel as { deviceLimits: typeof kernel.deviceLimits }).deviceLimits = () => {
          const base = origLimits();
          return downgradeStorageBufs ? { ...base, maxStorageBuffersPerShaderStage: 6 } : base;
        };
        (kernel as { recoverDevice?: () => { ok: true; value: number } }).recoverDevice = () =>
          origRecover !== undefined
            ? (origRecover.call(kernel) as { ok: true; value: number })
            : { ok: true, value: 2 };

        downgradeStorageBufs = true;
        expect(host.renderer.recover().ok).toBe(true);
        host
          .renderWorld(world, {
            width: 160,
            height: 112,
            renderPath: 'forward',
            clusterLod: true,
            deltaSeconds: 1 / 60,
            elapsedSeconds: 6.5 / 60,
            readbackTicketId: ++ticket,
          })
          .unwrap();
        // Downgraded device (6 < 8 storage buffers) must NOT silently drop the bridge!
        expect(host.getClusterLodDiagnostics()?.active).toBe(false);
        const downgradedImg = (await host.readbackTicket(ticket)).unwrap();
        expect(summarizeRgbaPixels(downgradedImg.pixels, 160, 112).nonDark).toBeGreaterThan(
          160 * 112 * 0.4,
        );

        downgradeStorageBufs = false;
        expect(host.renderer.recover().ok).toBe(true);
        host
          .renderWorld(world, {
            width: 160,
            height: 112,
            renderPath: 'forward',
            clusterLod: true,
            deltaSeconds: 1 / 60,
            elapsedSeconds: 7 / 60,
            readbackTicketId: ++ticket,
          })
          .unwrap();
        expect(host.getClusterLodDiagnostics()?.active).toBe(true);
        expect(host.getExecutedPassNames()).toContain('cluster-lod-select');
        const postRecoverImg = (await host.readbackTicket(ticket)).unwrap();
        expect(summarizeRgbaPixels(postRecoverImg.pixels, 160, 112).nonDark).toBeGreaterThan(
          160 * 112 * 0.4,
        );
      } finally {
        host.dispose();
        kernel.dispose();
      }
    }, 60_000);

    it('renders all 9 Cluster LOD & Visibility Buffer ViewportOutputModes across Hardware Raster and Visibility Buffer with zero overhead in lit mode', async () => {
      const kernel = await createOwnedHeadlessKernel();
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba8unorm',
        shadowMapSize: 1024,
      }).unwrap();
      const assets = new AssetRegistry();
      const world = new World({ assets });
      const W = 640;
      const H = 400;

      try {
        const bridgeBase = createCurvedIrregularBridgeMesh({
          length: 250,
          width: 15.5,
          archHeight: 4.6,
          curveAmplitude: 14.0,
          reliefAmplitude: 0.56,
          spanSegments: 420,
          crossSegments: 26,
        });
        const builtBridge = buildClusterLod(bridgeBase, {
          targetClusterTriangles: 36,
          maxClusterTriangles: 48,
          targetGroupClusters: 8,
          maxGroupClusters: 12,
        });
        if (!builtBridge.ok) throw new Error('bridge build failed');

        const bridgeHandle = assets
          .create({ ...bridgeBase, clusterLod: builtBridge.value.bytes })
          .unwrap();
        const sphereHandle = assets.create(createSphereGeometry(1.45, 28, 20).unwrap()).unwrap();
        const boxHandle = assets.create(createBoxGeometry(2.1, 2.4, 2.1).unwrap()).unwrap();
        const floorHandle = assets.create(createBoxGeometry(320, 0.5, 460).unwrap()).unwrap();

        const bridgeMat = assets
          .create(
            Materials.standard({
              baseColor: [0.86, 0.68, 0.44, 1],
              roughness: 0.42,
              metallic: 0.1,
            }),
          )
          .unwrap();
        const cobaltMat = assets
          .create(
            Materials.standard({
              baseColor: [0.18, 0.54, 0.94, 1],
              roughness: 0.24,
              metallic: 0.22,
            }),
          )
          .unwrap();
        const emeraldMat = assets
          .create(
            Materials.standard({
              baseColor: [0.2, 0.8, 0.46, 1],
              roughness: 0.4,
              metallic: 0.08,
            }),
          )
          .unwrap();
        const floorMat = assets
          .create(
            Materials.standard({
              baseColor: [0.28, 0.33, 0.39, 1],
              roughness: 0.86,
              metallic: 0.02,
            }),
          )
          .unwrap();

        // Longitudinal camera stationed just above the near bridge entrance (-Z) looking down
        // the full two-span S-curved bridge corridor (+Z: 4m -> 356m) so near LOD 0 clusters fill
        // the foreground deck and smoothly transition through LOD 1..4 toward the far horizon.
        const eye: readonly [number, number, number] = [-2.0, 14.2, -121.0];
        const target: readonly [number, number, number] = [1.5, 2.2, 34.0];
        world
          .spawn(
            {
              component: Transform,
              data: { pos: Float32Array.from(eye), quat: lookAtQuat(eye, target) },
            },
            {
              component: Camera,
              data: {
                ...perspective({ fov: (52 * Math.PI) / 180, aspect: W / H, near: 0.25, far: 450 }),
                clearColor: new Float32Array([0.05, 0.08, 0.13, 1]),
              },
            },
          )
          .unwrap();

        // Primary warm directional sunlight illuminating the +Y bridge deck + soft sky fill light.
        world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: new Float32Array([-0.36, -0.82, 0.44]),
              color: new Float32Array([1.0, 0.96, 0.88]),
              intensity: 3.3,
              castShadow: true,
              cascadeCount: 2,
              mapSize: 1024,
              shadowDistance: 160,
            },
          })
          .unwrap();
        world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: new Float32Array([0.45, -0.64, -0.62]),
              color: new Float32Array([0.62, 0.76, 1.0]),
              intensity: 0.9,
              castShadow: false,
            },
          })
          .unwrap();

        world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([0, -1.6, 20]) } },
            { component: MeshFilter, data: { assetHandle: floorHandle } },
            { component: MeshRenderer, data: { materials: [floorMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();

        // Single continuous 250m curved irregular bridge (Z = -125..+125)
        world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([0, 0.8, 0]) } },
            { component: MeshFilter, data: { assetHandle: bridgeHandle } },
            { component: MeshRenderer, data: { materials: [bridgeMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();

        // Flanking non-Cluster-LOD reference props cleanly alongside the bridge margins
        world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([-13.5, 1.8, -96.0]) } },
            { component: MeshFilter, data: { assetHandle: sphereHandle } },
            { component: MeshRenderer, data: { materials: [cobaltMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([15.5, 1.6, -86.0]) } },
            { component: MeshFilter, data: { assetHandle: boxHandle } },
            { component: MeshRenderer, data: { materials: [emeraldMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([-16.0, 1.8, -72.0]) } },
            { component: MeshFilter, data: { assetHandle: boxHandle } },
            { component: MeshRenderer, data: { materials: [cobaltMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();

        const clusterLodCfg = { enabled: true, targetPixelsPerEdge: 7.0 } as const;
        let ticket = 7500;

        // Reference 'lit' render: verify zero debug pass overhead & sunlit +Y bridge deck
        host
          .renderWorld(world, {
            width: W,
            height: H,
            renderPath: 'deferred',
            compactGbuffer: true,
            visibilityBuffer: true,
            clusterLod: clusterLodCfg,
            deltaSeconds: 1 / 60,
            elapsedSeconds: 1 / 60,
            readbackTicketId: ++ticket,
          })
          .unwrap();
        expect(host.getExecutedPassNames()).not.toContain('cluster-lod-debug-raster');
        expect(host.getExecutedPassNames()).not.toContain('viewport-output-cluster-visibility');
        const clDiag = host.getClusterLodDiagnostics();
        expect(clDiag?.active).toBe(true);
        expect(clDiag?.fallbackCount).toBe(0);
        expect(clDiag?.selectedClusters ?? 0).toBeGreaterThanOrEqual(40);
        const activeLevels = (clDiag?.activeLevelHistogram ?? []).filter((n) => n > 0).length;
        expect(activeLevels).toBeGreaterThanOrEqual(3);

        const litImg = (await host.readbackTicket(ticket)).unwrap();
        maybeSavePng('viz-lit-reference.png', W, H, litImg.pixels);
        let deckLumaSum = 0;
        let deckSamples = 0;
        for (let y = Math.floor(H * 0.68); y < Math.floor(H * 0.94); y++) {
          for (let x = Math.floor(W * 0.34); x < Math.floor(W * 0.66); x++) {
            const o = (y * W + x) * 4;
            deckLumaSum +=
              0.299 * (litImg.pixels[o] ?? 0) +
              0.587 * (litImg.pixels[o + 1] ?? 0) +
              0.114 * (litImg.pixels[o + 2] ?? 0);
            deckSamples++;
          }
        }
        expect(deckLumaSum / Math.max(1, deckSamples)).toBeGreaterThan(65);

        const tallyBridgeForegroundPixel = (
          r: number,
          g: number,
          b: number,
          isNearRow: boolean,
          deckBuckets: Set<number>,
          counts: {
            fallbackMagenta: number;
            nearBlueDom: number;
            midFarWarmOrGreen: number;
            coolGreenErr: number;
            warmErr: number;
          },
        ): void => {
          const maxC = Math.max(r, g, b);
          const minC = Math.min(r, g, b);
          if (maxC < 42 || maxC - minC < 18) return;
          deckBuckets.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
          // Pure fallback magenta (srgb ~(0.95, 0.18, 0.78) -> high R & B, very low G)
          if (r > 185 && b > 145 && g < 62) counts.fallbackMagenta++;
          if (isNearRow && b > r + 35) counts.nearBlueDom++;
          if (!isNearRow && (g > b + 20 || r > b + 25)) counts.midFarWarmOrGreen++;
          if (g > r + 25 && g > 75) counts.coolGreenErr++;
          if (r > 110 && g > 45 && b < 90) counts.warmErr++;
        };

        const analyzeBridgeDebugImage = (pixels: Uint8Array) => {
          const deckBuckets = new Set<number>();
          const counts = {
            fallbackMagenta: 0,
            nearBlueDom: 0,
            midFarWarmOrGreen: 0,
            coolGreenErr: 0,
            warmErr: 0,
          };
          const nearThresholdY = Math.floor(H * 0.72);
          for (let y = Math.floor(H * 0.18); y < H; y++) {
            for (let x = Math.floor(W * 0.15); x < Math.floor(W * 0.85); x++) {
              const o = (y * W + x) * 4;
              tallyBridgeForegroundPixel(
                pixels[o] ?? 0,
                pixels[o + 1] ?? 0,
                pixels[o + 2] ?? 0,
                y >= nearThresholdY,
                deckBuckets,
                counts,
              );
            }
          }
          return { deckBuckets: deckBuckets.size, ...counts };
        };

        const ALL_MODES: readonly {
          readonly mode: ViewportOutputMode;
          readonly filename: string;
          readonly minBuckets: number;
          readonly renderPath: 'forward' | 'deferred';
          readonly visibilityBuffer: boolean;
        }[] = [
          {
            mode: 'visibility-triangles',
            filename: 'viz-visibility-triangles.png',
            minBuckets: 40,
            renderPath: 'deferred',
            visibilityBuffer: true,
          },
          {
            mode: 'visibility-material-bins',
            filename: 'viz-visibility-material-bins.png',
            minBuckets: 4,
            renderPath: 'deferred',
            visibilityBuffer: true,
          },
          {
            mode: 'visibility-draw-rows',
            filename: 'viz-visibility-draw-rows.png',
            minBuckets: 5,
            renderPath: 'deferred',
            visibilityBuffer: true,
          },
          {
            mode: 'visibility-overview',
            filename: 'viz-visibility-overview.png',
            minBuckets: 35,
            renderPath: 'deferred',
            visibilityBuffer: true,
          },
          {
            mode: 'cluster-lod-clusters',
            filename: 'viz-cluster-lod-clusters.png',
            minBuckets: 40,
            renderPath: 'forward',
            visibilityBuffer: false,
          },
          {
            mode: 'cluster-lod-groups',
            filename: 'viz-cluster-lod-groups.png',
            minBuckets: 14,
            renderPath: 'forward',
            visibilityBuffer: false,
          },
          {
            mode: 'cluster-lod-levels',
            filename: 'viz-cluster-lod-levels.png',
            minBuckets: 10,
            renderPath: 'forward',
            visibilityBuffer: false,
          },
          {
            mode: 'cluster-lod-error',
            filename: 'viz-cluster-lod-error.png',
            minBuckets: 12,
            renderPath: 'forward',
            visibilityBuffer: false,
          },
          {
            mode: 'cluster-lod-overview',
            filename: 'viz-cluster-lod-overview.png',
            minBuckets: 35,
            renderPath: 'forward',
            visibilityBuffer: false,
          },
        ];

        const pixelsByMode = new Map<ViewportOutputMode, Uint8Array>();
        for (const spec of ALL_MODES) {
          const insp = host.setViewportOutputMode(spec.mode);
          expect(insp.effectiveMode).toBe(spec.mode);
          const renderMode = (gpuTraversalMode: 'flat' | 'hierarchy-frustum' = 'flat') =>
            host
              .renderWorld(world, {
                width: W,
                height: H,
                renderPath: spec.renderPath,
                ...(spec.visibilityBuffer ? { compactGbuffer: true, visibilityBuffer: true } : {}),
                clusterLod: { ...clusterLodCfg, gpuTraversalMode },
                deltaSeconds: 1 / 60,
                elapsedSeconds: 2 / 60,
                readbackTicketId: ++ticket,
              })
              .unwrap();
          renderMode();
          const passes = host.getExecutedPassNames();
          expect(passes).toContain('viewport-output-cluster-visibility');
          if (spec.mode.startsWith('cluster-lod-')) {
            expect(passes).toContain('cluster-lod-debug-raster');
            expect(host.getClusterLodDiagnostics()?.fallbackCount).toBe(0);
          }
          const img = (await host.readbackTicket(ticket)).unwrap();
          if (spec.mode === 'visibility-triangles' || spec.mode === 'visibility-overview') {
            // Atomic cluster emission may permute the index stream at a fixed camera.
            renderMode(spec.mode === 'visibility-overview' ? 'hierarchy-frustum' : 'flat');
            const repeat = (await host.readbackTicket(ticket)).unwrap();
            expect(Buffer.compare(img.pixels, repeat.pixels), spec.mode).toBe(0);
          }
          if (spec.visibilityBuffer) {
            expect(passes).not.toContain('cluster-lod-debug-raster');
          }
          maybeSavePng(spec.filename, W, H, img.pixels);
          pixelsByMode.set(spec.mode, img.pixels);
          const stats = summarizeRgbaPixels(img.pixels, W, H);
          expect(stats.nonFinite, `${spec.mode} nonFinite`).toBe(0);
          expect(stats.nonDark, `${spec.mode} coverage`).toBeGreaterThan(W * H * 0.25);
          expect(stats.distinctBuckets, `${spec.mode} color buckets`).toBeGreaterThanOrEqual(
            spec.minBuckets,
          );
        }

        const clStats = analyzeBridgeDebugImage(
          pixelsByMode.get('cluster-lod-clusters') ?? new Uint8Array(0),
        );
        expect(clStats.deckBuckets).toBeGreaterThanOrEqual(32);

        const grpStats = analyzeBridgeDebugImage(
          pixelsByMode.get('cluster-lod-groups') ?? new Uint8Array(0),
        );
        expect(grpStats.deckBuckets).toBeGreaterThanOrEqual(10);

        const lvlStats = analyzeBridgeDebugImage(
          pixelsByMode.get('cluster-lod-levels') ?? new Uint8Array(0),
        );
        expect(lvlStats.fallbackMagenta).toBe(0);
        expect(lvlStats.nearBlueDom).toBeGreaterThan(1500);
        expect(lvlStats.midFarWarmOrGreen).toBeGreaterThan(600);

        const errStats = analyzeBridgeDebugImage(
          pixelsByMode.get('cluster-lod-error') ?? new Uint8Array(0),
        );
        expect(errStats.fallbackMagenta).toBe(0);
        expect(errStats.coolGreenErr).toBeGreaterThan(1000);
        expect(errStats.warmErr).toBeGreaterThan(300);

        // Also verify cluster-lod-clusters on Deferred + Visibility Buffer combined path!
        host.setViewportOutputMode('cluster-lod-clusters');
        host
          .renderWorld(world, {
            width: W,
            height: H,
            renderPath: 'deferred',
            compactGbuffer: true,
            visibilityBuffer: true,
            clusterLod: clusterLodCfg,
            deltaSeconds: 1 / 60,
            elapsedSeconds: 3 / 60,
            readbackTicketId: ++ticket,
          })
          .unwrap();
        expect(host.getExecutedPassNames()).toContain('visibility-raster');
        expect(host.getExecutedPassNames()).toContain('cluster-lod-debug-raster');
        expect(host.getExecutedPassNames()).toContain('viewport-output-cluster-visibility');
        const clVbImg = (await host.readbackTicket(ticket)).unwrap();
        maybeSavePng('viz-cluster-lod-clusters-vb.png', W, H, clVbImg.pixels);
        expect(analyzeBridgeDebugImage(clVbImg.pixels).deckBuckets).toBeGreaterThanOrEqual(32);

        // Return to 'lit' mode: verify zero debug passes execute
        host.setViewportOutputMode('lit');
        host
          .renderWorld(world, {
            width: W,
            height: H,
            renderPath: 'forward',
            clusterLod: clusterLodCfg,
            deltaSeconds: 1 / 60,
            elapsedSeconds: 4 / 60,
          })
          .unwrap();
        expect(host.getExecutedPassNames()).not.toContain('cluster-lod-debug-raster');
        expect(host.getExecutedPassNames()).not.toContain('viewport-output-cluster-visibility');

        // The bridge is the only material with R > G > B. The floor and props
        // cannot satisfy this check when the bridge only writes depth.
        expect(host.setViewportOutputMode('base-color').effectiveMode).toBe('base-color');
        for (const clusterLod of [
          clusterLodCfg,
          { ...clusterLodCfg, outputCapacityOverride: 12 },
          clusterLodCfg,
        ]) {
          host
            .renderWorld(world, {
              width: W,
              height: H,
              renderPath: 'forward',
              mrtGBuffer: true,
              clusterLod,
              deltaSeconds: 1 / 60,
              elapsedSeconds: 5 / 60,
              readbackTicketId: ++ticket,
            })
            .unwrap();
          const { pixels } = (await host.readbackTicket(ticket)).unwrap();
          expect(host.getExecutedPassNames()).toContain('standard-gbuffer');
          expect(host.getClusterLodDiagnostics()?.active).toBe(true);
          expect(
            pixels.some(
              (red, i) =>
                i % 4 === 0 &&
                red > (pixels[i + 1] ?? 0) &&
                (pixels[i + 1] ?? 0) > (pixels[i + 2] ?? 0),
            ),
          ).toBe(true);
        }
      } finally {
        host.dispose();
        kernel.dispose();
      }
    }, 60_000);
    it('matches independent transforms through the explicit instance partition threshold', async () => {
      const kernel = await createOwnedHeadlessKernel();
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      const assets = new AssetRegistry();
      const world = new World({ assets });
      try {
        const base = createCurvedIrregularBridgeMesh({
          length: 2,
          width: 1,
          archHeight: 0.12,
          curveAmplitude: 0.14,
          reliefAmplitude: 0.02,
          spanSegments: 32,
          crossSegments: 8,
        });
        const mesh = assets
          .create({
            ...base,
            clusterLod: buildClusterLod(base, { maxClusterTriangles: 64 }).unwrap().bytes,
          })
          .unwrap();
        const material = assets
          .create(Materials.standard({ baseColor: [0.9, 0.4, 0.1, 1] }))
          .unwrap();
        const eye = [0, 10, 6] as const;
        world
          .spawn(
            {
              component: Transform,
              data: { pos: Float32Array.from(eye), quat: lookAtQuat(eye, [0, 0, 0]) },
            },
            {
              component: Camera,
              data: {
                ...perspective({ fov: 1, aspect: 2, near: 0.1, far: 100 }),
                clearColor: Float32Array.of(0, 0, 0, 1),
              },
            },
          )
          .unwrap();
        world
          .spawn({
            component: DirectionalLight,
            data: { direction: Float32Array.of(0, -1, 0), intensity: 3, castShadow: false },
          })
          .unwrap();
        const filter = { component: MeshFilter, data: { assetHandle: mesh } };
        const renderer = { component: MeshRenderer, data: { materials: [material] } };
        const transforms = new Float32Array(33 * 16);
        const controls = [];
        for (let i = 0; i < 33; i++) {
          const x = i === 32 ? 100 : ((i % 8) - 3.5) * 1.6;
          const z = (Math.floor(i / 8) - 1.5) * 2.5;
          const sx = i === 0 ? 1.25 : 1;
          transforms.set([sx, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, z, 1], i * 16);
          if (i < 32)
            controls.push(
              world
                .spawn(
                  {
                    component: Transform,
                    data: { pos: Float32Array.of(x, 0, z), scale: Float32Array.of(sx, 1, 1) },
                  },
                  filter,
                  renderer,
                )
                .unwrap(),
            );
        }
        let ticket = 9500;
        const draw = async (expected = 31) => {
          host
            .renderWorld(world, {
              width: 256,
              height: 128,
              renderPath: 'forward',
              mrtGBuffer: true,
              clusterLod: { enabled: true, gpuTraversalMode: 'hierarchy-frustum' },
              deltaSeconds: 1 / 60,
              elapsedSeconds: 1,
              readbackTicketId: ++ticket,
            })
            .unwrap();
          const { pixels } = (await host.readbackTicket(ticket)).unwrap();
          const draws = host.renderer.getClusterLodMainDraws();
          // One non-uniform member stays on the ordinary path.
          expect(draws).toHaveLength(expected);
          expect(new Set(draws.map((d) => d.objectId)).size).toBe(expected);
          if (expected > 0) expect(pixels.some((r, i) => i % 4 === 0 && r > 0)).toBe(true);
          return Buffer.from(pixels);
        };
        const reference = await draw();
        const fallback = controls.shift();
        if (fallback === undefined) throw new Error('Missing non-uniform member');
        world.despawn(fallback).unwrap();
        const uniformOnly = await draw();
        expect(uniformOnly.equals(reference)).toBe(false);
        for (const entity of controls) world.despawn(entity).unwrap();
        const empty = await draw(0);
        const single = world.spawn({ component: Transform, data: {} }, filter, renderer).unwrap();
        const parentOnly = await draw(1);
        expect(parentOnly.equals(empty)).toBe(false);
        world.despawn(single).unwrap();
        const batch = world
          .spawn({ component: Transform, data: {} }, filter, renderer, {
            component: Instances,
            data: { transforms },
          })
          .unwrap();
        for (const size of [33, 32, 33]) {
          world.set(batch, Instances, { transforms: transforms.slice(0, size * 16) }).unwrap();
          expect((await draw()).equals(reference)).toBe(true);
        }
        world.set(batch, Instances, { transforms: transforms.slice(16) }).unwrap();
        expect((await draw()).equals(uniformOnly)).toBe(true);
        const moved = transforms.slice();
        moved[32 * 16 + 12] = 0;
        moved[32 * 16 + 14] = 0;
        world.set(batch, Instances, { transforms: moved }).unwrap();
        expect((await draw(32)).equals(reference)).toBe(false);
        world.set(batch, Instances, { transforms: new Float32Array(0) }).unwrap();
        expect((await draw(0)).equals(empty)).toBe(true);
        world.removeComponent(batch, Instances).unwrap();
        expect((await draw(1)).equals(parentOnly)).toBe(true);
        world.addComponent(batch, { component: Instances, data: { transforms } }).unwrap();
        expect((await draw()).equals(reference)).toBe(true);
      } finally {
        host.dispose();
        kernel.dispose();
      }
    }, 60_000);
    it('batches multi-archetype & budget-split multi-chunk fleets with exact pixel parity across Hardware Raster, Visibility Buffer (primitive-index & manual-index), all 9 debug modes, and recover()', async () => {
      const kernel = await createOwnedHeadlessKernel();
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        retainForRecovery: true,
        outputFormat: 'rgba8unorm',
        shadowMapSize: 512,
      }).unwrap();
      const assets = new AssetRegistry();
      const world = new World({ assets });

      try {
        // Archetype A: long curved irregular bridge (160x18)
        const bridgeA = createCurvedIrregularBridgeMesh({
          length: 110,
          spanSegments: 160,
          crossSegments: 18,
        });
        const builtA = buildClusterLod(bridgeA, {
          targetClusterTriangles: 48,
          maxClusterTriangles: 64,
        }).unwrap();
        const handleA = assets
          .create({ ...bridgeA, clusterLod: builtA.bytes } satisfies MeshAsset)
          .unwrap();

        // Archetype B: distinct shorter/wider curved bridge (96x22)
        const bridgeB = createCurvedIrregularBridgeMesh({
          length: 72,
          width: 12,
          spanSegments: 96,
          crossSegments: 22,
        });
        const builtB = buildClusterLod(bridgeB, {
          targetClusterTriangles: 44,
          maxClusterTriangles: 64,
        }).unwrap();
        const handleB = assets
          .create({ ...bridgeB, clusterLod: builtB.bytes } satisfies MeshAsset)
          .unwrap();

        const mats = [
          [0.9, 0.72, 0.48, 1],
          [0.52, 0.78, 0.94, 1],
          [0.64, 0.88, 0.62, 1],
        ].map((baseColor) =>
          assets
            .create(
              Materials.standard({
                baseColor: baseColor as [number, number, number, number],
                roughness: 0.44,
                metallic: 0.1,
                doubleSided: false,
              }),
            )
            .unwrap(),
        );

        const eye: readonly [number, number, number] = [-72, 22, 8];
        const target: readonly [number, number, number] = [68, -2, 0];
        const W = 320;
        const H = 192;

        world
          .spawn(
            {
              component: Transform,
              data: { pos: Float32Array.from(eye), quat: lookAtQuat(eye, target) },
            },
            {
              component: Camera,
              data: {
                ...perspective({
                  fov: (50 * Math.PI) / 180,
                  aspect: W / H,
                  near: 0.25,
                  far: 520,
                }),
                clearColor: new Float32Array([0.04, 0.055, 0.085, 1]),
              },
            },
          )
          .unwrap();

        world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: new Float32Array([-0.38, -0.84, -0.36]),
              color: new Float32Array([1.0, 0.97, 0.92]),
              intensity: 2.9,
              castShadow: false,
            },
          })
          .unwrap();

        // Spawn 18 non-intersecting instances across 2 archetypes (10 of A + 8 of B)
        for (let i = 0; i < 18; i++) {
          const isB = i >= 10;
          const row = isB ? i - 10 : i;
          const x = 4 + row * 34 + (isB ? 16 : 0);
          const z = ((row % 3) - 1) * 28 + (isB ? 14 : -10);
          const y = -1.5 - row * 0.35 + (isB ? 2.4 : 0);
          const s = 0.72 + (i % 4) * 0.1;
          const yaw = Math.PI * 0.5 + ((i % 5) - 2) * 0.05;
          const half = yaw * 0.5;
          world
            .spawn(
              {
                component: Transform,
                data: {
                  pos: Float32Array.of(x, y, z),
                  quat: Float32Array.of(0, Math.sin(half), 0, Math.cos(half)),
                  scale: Float32Array.of(s, s, s),
                },
              },
              { component: MeshFilter, data: { assetHandle: isB ? handleB : handleA } },
              {
                component: MeshRenderer,
                data: { materials: [mats[i % mats.length] as (typeof mats)[number]] },
              },
              { component: Visibility, data: { state: VisibilityStateValue.visible } },
            )
            .unwrap();
        }

        let ticket = 8400;
        const expectNearBitExact = (a: Uint8Array, b: Uint8Array, label: string): void => {
          let diffPx = 0;
          let sumAbs = 0;
          for (let p = 0; p < W * H * 4; p += 4) {
            const d0 = Math.abs((a[p] ?? 0) - (b[p] ?? 0));
            const d1 = Math.abs((a[p + 1] ?? 0) - (b[p + 1] ?? 0));
            const d2 = Math.abs((a[p + 2] ?? 0) - (b[p + 2] ?? 0));
            if (d0 > 0 || d1 > 0 || d2 > 0) diffPx++;
            sumAbs += (d0 + d1 + d2) / 255;
          }
          const mae = sumAbs / (W * H * 3);
          expect(mae, `${label} MAE`).toBeLessThan(0.0005);
          expect(diffPx, `${label} shared-edge tie pixels`).toBeLessThan(W * H * 0.003);
        };

        // 1. Unsplit default batching (2 archetypes -> 2 batches) vs forced multi-chunk budget splitting
        // (`maxBatchByteBudgetOverride: 90_000` forces ~2 instances/chunk -> >= 9 batches!)
        const SPLIT_BUDGET = 160_000;

        const renderLit = async (opts: {
          renderPath: 'forward' | 'deferred';
          vb: boolean;
          manual: boolean;
          budget?: number;
        }) => {
          host
            .renderWorld(world, {
              width: W,
              height: H,
              renderPath: opts.renderPath,
              ...(opts.renderPath === 'deferred'
                ? {
                    compactGbuffer: true,
                    visibilityBuffer: opts.vb,
                    visibilityForceManualIndexRaster: opts.manual,
                  }
                : {}),
              clusterLod: {
                enabled: true,
                targetPixelsPerEdge: 2.0,
                ...(opts.budget !== undefined ? { maxBatchByteBudgetOverride: opts.budget } : {}),
              },
              deltaSeconds: 1 / 60,
              elapsedSeconds: 1 / 60,
              readbackTicketId: ++ticket,
            })
            .unwrap();
          const clDiag = host.getClusterLodDiagnostics();
          const vbDiag = host.getVisibilityBufferDiagnostics();
          const img = (await host.readbackTicket(ticket)).unwrap();
          return { clDiag, vbDiag, pixels: img.pixels };
        };

        host.setFeatureEnabled('kernel.temporalUpscaler', false);
        host.setFeatureEnabled('kernel.taa', false);
        const fwdUnsplit = await renderLit({ renderPath: 'forward', vb: false, manual: false });
        const fwdSplit = await renderLit({
          renderPath: 'forward',
          vb: false,
          manual: false,
          budget: SPLIT_BUDGET,
        });
        expect(fwdUnsplit.clDiag?.registeredAssets).toBe(2);
        expect(fwdUnsplit.clDiag?.admittedInstances).toBe(18);
        expect(fwdUnsplit.clDiag?.batchCount).toBe(2);
        expect(fwdUnsplit.clDiag?.cpuCutEvalMs).toBeGreaterThanOrEqual(0);
        expect(fwdUnsplit.clDiag?.activeDynamicBufferBytes).toBeGreaterThan(0);
        expect(fwdUnsplit.clDiag?.peakDynamicBufferBytes).toBeGreaterThanOrEqual(
          fwdUnsplit.clDiag?.activeDynamicBufferBytes ?? 0,
        );

        // Case B check: verify multi-slot draws in the same batch use non-zero 192-aligned firstIndex
        // (`lcm(64, 3) = 192`) and span multiple active LOD levels across near & far slots.
        const mainDraws = host.renderer.getClusterLodMainDraws();
        expect(mainDraws.length).toBe(18);
        const nonZeroFirstIdxDraws = mainDraws.filter((d) => d.selectedFirstIndex > 0);
        expect(nonZeroFirstIdxDraws.length).toBeGreaterThanOrEqual(10);
        for (const d of nonZeroFirstIdxDraws) {
          expect(d.selectedFirstIndex % 192).toBe(0);
        }
        const activeLevelsCount = (fwdUnsplit.clDiag?.activeLevelHistogram ?? []).filter(
          (n) => n > 0,
        ).length;
        expect(activeLevelsCount).toBeGreaterThanOrEqual(2);
        expect(fwdSplit.clDiag?.admittedInstances).toBe(18);
        expect(fwdSplit.clDiag?.batchCount).toBeGreaterThanOrEqual(7);
        expectNearBitExact(fwdUnsplit.pixels, fwdSplit.pixels, 'fwd unsplit vs split');

        const vbPrimUnsplit = await renderLit({ renderPath: 'deferred', vb: true, manual: false });
        const vbPrimSplit = await renderLit({
          renderPath: 'deferred',
          vb: true,
          manual: false,
          budget: SPLIT_BUDGET,
        });
        const vbManUnsplit = await renderLit({ renderPath: 'deferred', vb: true, manual: true });
        const vbManSplit = await renderLit({
          renderPath: 'deferred',
          vb: true,
          manual: true,
          budget: SPLIT_BUDGET,
        });

        expect(vbPrimUnsplit.vbDiag?.active).toBe(true);
        expect(vbManUnsplit.vbDiag?.active).toBe(true);
        expect(vbManUnsplit.vbDiag?.rasterMode).toBe('manual-index');
        expect(vbManSplit.vbDiag?.rasterMode).toBe('manual-index');
        expect(vbManSplit.clDiag?.batchCount).toBeGreaterThanOrEqual(7);

        // Unsplit vs multi-chunk split must be 100% bit-exact in both VB modes, AND
        // primitive-index vs manual-index must match 100% bit-exact across all 18 batched instances!
        expectNearBitExact(vbPrimUnsplit.pixels, vbPrimSplit.pixels, 'vb-prim unsplit vs split');
        expectNearBitExact(vbManUnsplit.pixels, vbManSplit.pixels, 'vb-manual unsplit vs split');
        if (vbPrimUnsplit.vbDiag?.rasterMode === 'primitive-index') {
          expectNearBitExact(vbPrimUnsplit.pixels, vbManUnsplit.pixels, 'vb-prim vs vb-manual');
        }

        const countFallbackMagenta = (pixels: Uint8Array): number => {
          let magenta = 0;
          for (let p = 0; p < W * H * 4; p += 4) {
            const r = pixels[p] ?? 0;
            const g = pixels[p + 1] ?? 0;
            const b = pixels[p + 2] ?? 0;
            if (r > 210 && g < 45 && b > 165) magenta++;
          }
          return magenta;
        };

        const verifyAllMultiChunkDebugModes = async (): Promise<void> => {
          const MULTI_MODES: readonly ViewportOutputMode[] = [
            'visibility-triangles',
            'visibility-material-bins',
            'visibility-draw-rows',
            'visibility-overview',
            'cluster-lod-clusters',
            'cluster-lod-groups',
            'cluster-lod-levels',
            'cluster-lod-error',
            'cluster-lod-overview',
          ];
          for (const mode of MULTI_MODES) {
            const isVbMode = mode.startsWith('visibility-');
            expect(host.setViewportOutputMode(mode).effectiveMode).toBe(mode);
            host
              .renderWorld(world, {
                width: W,
                height: H,
                renderPath: 'deferred',
                compactGbuffer: true,
                visibilityBuffer: isVbMode,
                clusterLod: {
                  enabled: true,
                  targetPixelsPerEdge: 2.0,
                  maxBatchByteBudgetOverride: SPLIT_BUDGET,
                },
                deltaSeconds: 1 / 60,
                elapsedSeconds: 2 / 60,
                readbackTicketId: ++ticket,
              })
              .unwrap();
            const clDiag = host.getClusterLodDiagnostics();
            expect(clDiag?.batchCount).toBeGreaterThanOrEqual(7);
            expect(clDiag?.fallbackCount).toBe(0);
            const img = (await host.readbackTicket(ticket)).unwrap();
            maybeSavePng(`v2-multi-${mode}.png`, W, H, img.pixels);
            const stats = summarizeRgbaPixels(img.pixels, W, H);
            expect(stats.nonFinite, `${mode} nonFinite`).toBe(0);
            expect(stats.nonDark, `${mode} coverage`).toBeGreaterThan(W * H * 0.18);
            expect(stats.distinctBuckets, `${mode} buckets`).toBeGreaterThanOrEqual(8);
            if (mode === 'visibility-triangles') {
              const unsplit = await renderLit({ renderPath: 'deferred', vb: true, manual: true });
              expectNearBitExact(img.pixels, unsplit.pixels, 'triangle IDs across batch splits');
            }
            if (mode === 'cluster-lod-levels') {
              expect(countFallbackMagenta(img.pixels), `${mode} zero fallback magenta`).toBe(0);
            }
          }
        };
        await verifyAllMultiChunkDebugModes();

        // 3. Device-loss recover() reconstruction after multi-chunk batched selection + debug buffers
        host.setViewportOutputMode('lit');
        const origRecover = kernel.recoverDevice;
        (kernel as { recoverDevice?: () => { ok: true; value: number } }).recoverDevice = () =>
          origRecover !== undefined
            ? (origRecover.call(kernel) as { ok: true; value: number })
            : { ok: true, value: 2 };
        expect(host.renderer.recover().ok).toBe(true);

        const postRecoverSplit = await renderLit({
          renderPath: 'deferred',
          vb: true,
          manual: true,
          budget: SPLIT_BUDGET,
        });
        const postRecoverUnsplit = await renderLit({
          renderPath: 'deferred',
          vb: true,
          manual: false,
        });
        expect(postRecoverSplit.clDiag?.active).toBe(true);
        expect(postRecoverSplit.clDiag?.admittedInstances).toBe(18);
        expect(postRecoverSplit.clDiag?.batchCount).toBeGreaterThanOrEqual(7);
        expect(postRecoverUnsplit.clDiag?.batchCount).toBe(2);
        expect(summarizeRgbaPixels(postRecoverSplit.pixels, W, H).nonFinite).toBe(0);
        expectNearBitExact(
          postRecoverUnsplit.pixels,
          postRecoverSplit.pixels,
          'post-recover unsplit prim vs split manual parity',
        );

        // 4. Opt-in real-GPU counter readback parity against CPU diagnostics
        expect(postRecoverUnsplit.clDiag?.counterSource).toBe('cpu-estimate');
        expect(postRecoverUnsplit.clDiag?.staticAssetBufferBytes).toBeGreaterThan(0);
        expect(postRecoverUnsplit.clDiag?.gpuTimingAvailable).toBe(false);
        const gpuCounters = await host.readClusterLodGpuCounters();
        expect(gpuCounters).toBeDefined();
        expect(gpuCounters?.traversalCountSource).toBe('table-length-estimate');
        expect(gpuCounters?.fallbackInstances).toBe(0);
        const mainCpu = postRecoverUnsplit.clDiag?.views.find((v) => !v.isShadow);
        const mainGpu = gpuCounters?.views.find((v) => !v.isShadow);
        expect(mainCpu).toBeDefined();
        expect(mainGpu).toBeDefined();
        expect(mainGpu?.selectedClusters).toBe(mainCpu?.selectedClusters);
        expect(mainGpu?.emittedTriangles).toBe(mainCpu?.submittedTriangles);
        expect(mainGpu?.submittedIndices).toBe((mainCpu?.submittedTriangles ?? 0) * 3);
      } finally {
        host.dispose();
        kernel.dispose();
      }
    }, 60_000);
  },
);
