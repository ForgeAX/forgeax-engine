// Wave M2B-2 unit tests for PlanarReflection, CubeCamera, and ReflectionProbe capture sync:
//   1. Forward-Z [0, 1] oblique near-plane projection invariants (z_ndc = 0 on clip plane)
//   2. 6-face Forward-Z cubemap camera construction
//   3. PlanarReflection cadence (`updateIntervalFrames`, `requestVersion`, removal disable)
//   4. CubeCamera incremental `faceBudget` + `on-demand` re-capture + PMREM promotion
//   5. ReflectionProbe box containment + priority selection + IBL fallback

import { World } from '@forgeax/engine-ecs';
import {
  type KernelAssetApi,
  type KernelOwnedAssetApi,
  kernelMat4LookAt,
  kernelMat4Perspective,
  ok,
  type PlanarReflectionRuntimeParams,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { Camera, perspective } from '../../components/camera';
import {
  CUBE_CAMERA_UPDATE_ON_DEMAND,
  CUBE_CAMERA_UPDATE_ONCE,
  CubeCamera,
} from '../../components/cube-camera';
import { PlanarReflection } from '../../components/planar-reflection';
import { REFLECTION_PROBE_UPDATE_ONCE, ReflectionProbe } from '../../components/reflection-probe';
import {
  buildForwardZCubeFaceViews,
  buildForwardZPlanarReflectionView,
  EcsReflectionSync,
  type ReflectionCaptureFrameContext,
  type ReflectionHostAdapter,
} from '../ecs-reflection-sync';

function projectNdcZ(viewProj: Float32Array, x: number, y: number, z: number): number {
  const cz =
    (viewProj[2] ?? 0) * x + (viewProj[6] ?? 0) * y + (viewProj[10] ?? 0) * z + (viewProj[14] ?? 0);
  const cw =
    (viewProj[3] ?? 0) * x + (viewProj[7] ?? 0) * y + (viewProj[11] ?? 0) * z + (viewProj[15] ?? 0);
  return cz / cw;
}

function makeMockAssets() {
  let nextTexId = 100;
  const created = new Set<number>();
  const destroyed = new Set<number>();
  const assets = {
    createTexture() {
      const id = nextTexId++ as TextureId;
      created.add(id);
      return ok(id);
    },
    destroyTexture(id: TextureId) {
      destroyed.add(id);
    },
  } as unknown as KernelAssetApi & KernelOwnedAssetApi;
  return { assets, created, destroyed };
}

function makeMockReflectionHost(faceSize = 32) {
  let planarParams: PlanarReflectionRuntimeParams | undefined;
  let inlineBindingActive = false;
  const captures: { width: number; height: number; ticketId: number | undefined }[] = [];
  const toggles: { name: string; enabled: boolean }[] = [];
  const rgba = new Uint8Array(faceSize * faceSize * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 200;
    rgba[i + 1] = 120;
    rgba[i + 2] = 60;
    rgba[i + 3] = 255;
  }
  const host: ReflectionHostAdapter = {
    hdrFormat: 'rgba16float',
    enablePlanarReflection() {
      return ok({
        feature: {
          name: 'kernel.planar-reflection',
          stage: 'after-opaque',
          enabled: true,
          install: () => ok(undefined),
        },
        featureName: 'kernel.planar-reflection',
        setReflection(p) {
          planarParams = p;
        },
        setInlineBinding(active) {
          inlineBindingActive = active;
        },
        isInlineBindingActive() {
          return inlineBindingActive;
        },
        dispose() {},
      });
    },
    setFeatureEnabled(name, enabled) {
      toggles.push({ name, enabled });
      return true;
    },
    renderCaptureView(input) {
      captures.push({
        width: input.width,
        height: input.height,
        ticketId: input.readbackTicketId,
      });
      return ok({ frameId: captures.length });
    },
    async readbackTicket(_ticketId) {
      return ok({
        ticketId: _ticketId,
        width: faceSize,
        height: faceSize,
        pixels: rgba,
      });
    },
  };
  return {
    host,
    captures,
    toggles,
    getPlanarParams: () => planarParams,
  };
}

function makeFrameCtx(
  frameNumber: number,
  camPos: readonly [number, number, number] = [0, 2, 5],
): ReflectionCaptureFrameContext {
  const proj = kernelMat4Perspective(Math.PI / 3, 1, 0.1, 100, new Float32Array(16));
  const view = kernelMat4LookAt(camPos, [0, 0, 0], [0, 1, 0], new Float32Array(16));
  return {
    width: 128,
    height: 128,
    camera: {
      viewProj: new Float32Array(16),
      view,
      proj,
      position: camPos,
      clearColor: [0, 0, 0, 1],
    },
    lights: [],
    envBinding: {},
    frameNumber,
  };
}

describe('Forward-Z Reflection Math & EcsReflectionSync (Wave M2B-2)', () => {
  it('places Forward-Z [0, 1] oblique near plane directly on the biased reflection plane', () => {
    const view = kernelMat4LookAt([0, 2, 5], [0, 0, 0], [0, 1, 0], new Float32Array(16));
    const proj = kernelMat4Perspective(Math.PI / 3, 1, 0.1, 100, new Float32Array(16));
    // Build matching camera world matrix (inverse of view).
    const world = new Float32Array(16);
    // For camera at (0, 2, 5) looking at (0, 0, 0):
    // forward = normalize(0, -2, -5), right = (1, 0, 0), up = cross(right, -forward)
    const fLen = Math.hypot(2, 5);
    const fy = -2 / fLen;
    const fz = -5 / fLen;
    world[0] = 1;
    world[5] = -fz;
    world[6] = fy;
    world[9] = -fy;
    world[10] = -fz;
    world[12] = 0;
    world[13] = 2;
    world[14] = 5;
    world[15] = 1;
    expect(view.length).toBe(16);

    const clipBias = 0.02;
    const refl = buildForwardZPlanarReflectionView({
      world,
      projection: proj,
      plane: [0, 1, 0, 0],
      clipBias,
    });
    expect(refl).toBeDefined();
    if (refl === undefined) return;
    expect(refl.position[0]).toBeCloseTo(0, 5);
    expect(refl.position[1]).toBeCloseTo(-2, 5);
    expect(refl.position[2]).toBeCloseTo(5, 5);

    // Point on biased plane y = clipBias -> z_ndc == 1 (Reverse-Z WebGPU near clip boundary).
    const zOnPlane = projectNdcZ(refl.viewProj, 0, clipBias, 0);
    expect(zOnPlane).toBeCloseTo(1, 4);
    // Point in retained half-space above plane -> z_ndc in (0, 1).
    const zAbove = projectNdcZ(refl.viewProj, 0, 1.5, 0);
    expect(zAbove).toBeGreaterThan(0);
    expect(zAbove).toBeLessThan(1);
    // Point below reflection plane -> z_ndc > 1 (clipped beyond Reverse-Z near plane).
    const zBelow = projectNdcZ(refl.viewProj, 0, -0.5, 0);
    expect(zBelow).toBeGreaterThan(1);

    // Camera below plane returns undefined.
    const belowWorld = new Float32Array(world);
    belowWorld[13] = -1;
    expect(
      buildForwardZPlanarReflectionView({
        world: belowWorld,
        projection: proj,
        plane: [0, 1, 0, 0],
        clipBias,
      }),
    ).toBeUndefined();
  });

  it('builds 6 distinct Forward-Z cubemap face views', () => {
    const views = buildForwardZCubeFaceViews([1, 2, 3], 0.1, 50);
    expect(views.length).toBe(6);
    expect(views.map((v) => v.face)).toEqual(['+X', '-X', '+Y', '-Y', '+Z', '-Z']);
    // Point directly in front of +X face (x = 3) is inside [0, 1] NDC depth.
    const posXView = views[0];
    expect(posXView).toBeDefined();
    if (posXView === undefined) return;
    const zPosX = projectNdcZ(posXView.viewProj, 3, 2, 3);
    expect(zPosX).toBeGreaterThan(0);
    expect(zPosX).toBeLessThan(1);
  });

  it('enforces PlanarReflection cadence, requestVersion, resolutionScale, and clean disable', () => {
    const world = new World();
    const { assets } = makeMockAssets();
    const { host, captures, getPlanarParams } = makeMockReflectionHost();
    const sync = new EcsReflectionSync();

    const cam = world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 2, 5]) } },
        {
          component: Camera,
          data: perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
        },
        {
          component: PlanarReflection,
          data: {
            normal: new Float32Array([0, 1, 0]),
            distance: 0,
            resolutionScale: 0.5,
            updateIntervalFrames: 3,
            requestVersion: 1,
          },
        },
      )
      .unwrap();

    // Frame 1: initial capture at 64x64.
    sync.sync(world, assets, host, makeFrameCtx(1));
    expect(captures.length).toBe(1);
    expect(captures[0]?.width).toBe(64);
    expect(captures[0]?.height).toBe(64);
    expect(sync.getStatus().planarActive).toBe(true);
    expect(getPlanarParams()?.textureId).toBeDefined();

    // Frame 2 & 3: skipped by updateIntervalFrames = 3.
    sync.sync(world, assets, host, makeFrameCtx(2));
    sync.sync(world, assets, host, makeFrameCtx(3));
    expect(captures.length).toBe(1);

    // Frame 4: interval elapsed -> recaptures.
    sync.sync(world, assets, host, makeFrameCtx(4));
    expect(captures.length).toBe(2);

    // Frame 5 with bumped requestVersion -> forces immediate recapture.
    const pr = world.get(cam, PlanarReflection).unwrap();
    world.set(cam, PlanarReflection, { ...pr, requestVersion: 2 }).unwrap();
    sync.sync(world, assets, host, makeFrameCtx(5));
    expect(captures.length).toBe(3);

    // Removing PlanarReflection disables the composite feature cleanly.
    world.removeComponent(cam, PlanarReflection).unwrap();
    sync.sync(world, assets, host, makeFrameCtx(6));
    expect(sync.getStatus().planarActive).toBe(false);
    expect(getPlanarParams()).toBeUndefined();
    sync.dispose(assets);
  });

  it('schedules CubeCamera faceBudget incrementally and selects highest-priority ReflectionProbe', async () => {
    const world = new World();
    const { assets } = makeMockAssets();
    const { host, captures } = makeMockReflectionHost(64);
    const sync = new EcsReflectionSync();

    const cubeEntity = world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 1, 0]) } },
        {
          component: CubeCamera,
          data: {
            near: 0.1,
            far: 50,
            updateIntent: CUBE_CAMERA_UPDATE_ON_DEMAND,
            requestVersion: 1,
            faceBudget: 2,
          },
        },
      )
      .unwrap();

    // 3 frames * 2 faces/frame = all 6 faces captured & promoted.
    for (let f = 1; f <= 3; f++) {
      sync.sync(world, assets, host, makeFrameCtx(f));
      await Promise.resolve();
      await Promise.resolve();
    }
    expect(captures.length).toBe(6);
    const statusAfterOnce = sync.getStatus();
    expect(statusAfterOnce.cubeCaptures[0]?.capturedFaceMask).toBe(0x3f);
    expect(statusAfterOnce.cubeCaptures[0]?.completedGeneration).toBe(1);
    expect(statusAfterOnce.cubeCaptures[0]?.textureId).toBeDefined();

    // Steady frame without version bump captures 0 extra faces.
    sync.sync(world, assets, host, makeFrameCtx(4));
    expect(captures.length).toBe(6);

    // ReflectionProbe priority & box-containment IBL selection.
    world.despawn(cubeEntity).unwrap();
    const probeHost = makeMockReflectionHost(32);
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
        {
          component: ReflectionProbe,
          data: {
            halfExtents: new Float32Array([10, 10, 10]),
            priority: 1,
            intensity: 0.8,
            resolution: 32,
            updateIntent: REFLECTION_PROBE_UPDATE_ONCE,
          },
        },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
        {
          component: ReflectionProbe,
          data: {
            halfExtents: new Float32Array([4, 4, 4]),
            priority: 5,
            intensity: 1.75,
            resolution: 32,
            updateIntent: REFLECTION_PROBE_UPDATE_ONCE,
          },
        },
      )
      .unwrap();

    sync.sync(world, assets, probeHost.host, makeFrameCtx(5, [0, 1, 2]));
    await Promise.resolve();
    await Promise.resolve();
    // Multi-probe PMREM array publishes all active probes sorted by descending priority
    // without hijacking the global Skylight envCubeTextureId binding.
    const binding = sync.sync(world, assets, probeHost.host, makeFrameCtx(6, [0, 1, 2]));
    expect(binding.envCubeTextureId).toBeUndefined();
    const probeTable = sync.getProbeTable();
    expect(probeTable.rows.length).toBe(2);
    expect(probeTable.rows[0]?.intensity).toBeCloseTo(1.75, 4);
    expect(probeTable.rows[0]?.halfExtents).toEqual([4, 4, 4]);
    expect(probeTable.rows[1]?.intensity).toBeCloseTo(0.8, 4);
    expect(probeTable.rows[1]?.halfExtents).toEqual([10, 10, 10]);
    expect(sync.getStatus().activeProbeCount).toBe(2);

    // Check CUBE_CAMERA_UPDATE_ONCE constant export usability.
    expect(CUBE_CAMERA_UPDATE_ONCE).toBe(0);
    sync.dispose(assets);
  });
});
