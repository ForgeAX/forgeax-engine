import { describe, expect, it } from 'vitest';
import type { ReflectionComponentTokens } from '../host-bridge/reflection-sync.js';
import {
  buildForwardZPlanarReflectionView,
  EcsReflectionSync,
  type KernelAssetApi,
  type KernelOwnedAssetApi,
  type KernelReflectionHostAdapter,
  type KernelReflectionSyncContext,
  type KernelStandardCameraInput,
  kernelMat4Invert,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  ok,
  type PlanarReflectionKernelFeatureHandle,
} from '../index.js';

function makeTokens(): ReflectionComponentTokens {
  return {
    Camera: { name: 'Camera' },
    PlanarReflection: { name: 'PlanarReflection' },
    CubeCamera: { name: 'CubeCamera' },
    ReflectionProbe: { name: 'ReflectionProbe' },
    Transform: { name: 'Transform' },
    GlobalTransform: { name: 'GlobalTransform' },
    ClippingPlanes: { name: 'ClippingPlanes' },
  };
}

function makeFakeAssets() {
  let nextTex = 100;
  let nextBuf = 200;
  return {
    createTexture: () => ok(++nextTex as never),
    destroyTexture: () => ok(undefined),
    createBuffer: () => ok(++nextBuf as never),
    destroyBuffer: () => ok(undefined),
    writeBuffer: () => ok(undefined),
  } as unknown as KernelAssetApi & KernelOwnedAssetApi;
}

function makeHostSpy() {
  const captures: KernelStandardCameraInput[] = [];
  let enabled = false;
  let boundTex = 0;
  const featureHandle: PlanarReflectionKernelFeatureHandle = {
    feature: { name: 'kernel.planar-reflection' } as never,
    featureName: 'kernel.planar-reflection',
    setReflection: () => {},
    setInlineBinding: () => {},
    isInlineBindingActive: () => true,
    dispose: () => {},
  };
  const host: KernelReflectionHostAdapter = {
    hdrFormat: 'rgba16float',
    inlinePlanarReflection: true,
    setScenePlanarReflection: (texId) => {
      boundTex = Number(texId);
    },
    enablePlanarReflection: () => {
      enabled = true;
      return ok(featureHandle);
    },
    setFeatureEnabled: (_name, next) => {
      enabled = next;
      return true;
    },
    renderCaptureView: (input) => {
      captures.push(input.camera);
      return ok(undefined);
    },
  };
  return {
    host,
    captures,
    isEnabled: () => enabled,
    getBoundTex: () => boundTex,
  };
}

function makeCamera(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
  fov = Math.PI / 3,
  aspect = 16 / 9,
  extra?: Partial<KernelStandardCameraInput>,
): KernelStandardCameraInput {
  const view = kernelMat4LookAt(eye, target, [0, 1, 0], new Float32Array(16));
  const proj = kernelMat4Perspective(fov, aspect, 0.1, 200, new Float32Array(16));
  const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));
  return {
    view,
    proj,
    viewProj,
    position: eye,
    near: 0.1,
    far: 200,
    clearColor: [0, 0, 0, 1],
    exposure: 1,
    tonemap: 'aces',
    ...extra,
  };
}

function projectPointUv(
  vp: Float32Array,
  p: readonly [number, number, number],
): readonly [number, number] {
  const x = Number(vp[0]) * p[0] + Number(vp[4]) * p[1] + Number(vp[8]) * p[2] + Number(vp[12]);
  const y = Number(vp[1]) * p[0] + Number(vp[5]) * p[1] + Number(vp[9]) * p[2] + Number(vp[13]);
  const w = Number(vp[3]) * p[0] + Number(vp[7]) * p[1] + Number(vp[11]) * p[2] + Number(vp[15]);
  return [(x / w) * 0.5 + 0.5, 0.5 - (y / w) * 0.5];
}

describe('EcsReflectionSync planar reflection active/observer camera contract', () => {
  it('reflects from the observed active camera view rather than the viewEntity frozen Transform', () => {
    const comps = makeTokens();
    const assets = makeFakeAssets();
    const spy = makeHostSpy();
    const sync = new EcsReflectionSync();

    const gameCamEntity = 1;
    const observerCamEntity = 2;
    const gameCamPos = [-0.32, 1.38, 7.6] as const;
    const obsCamPos = [-1.72, 1.48, 0.35] as const;
    const obsTarget = [2.35, 1.72, -4.95] as const;

    const fakeWorld = {
      query: (spec: { read?: readonly unknown[] }) => {
        if (spec.read?.includes(comps.PlanarReflection)) {
          return {
            ok: true,
            value: {
              forEach(fn: (row: { readonly entity: number; get(c: unknown): unknown }) => void) {
                fn({
                  entity: gameCamEntity,
                  get: (c) => {
                    if (c === comps.Camera) {
                      return { aspect: 16 / 9, fov: 0.8, near: 0.1, far: 250 };
                    }
                    if (c === comps.PlanarReflection) {
                      return {
                        target: 0,
                        normal: [0, 1, 0],
                        distance: 0,
                        clipBias: 0.002,
                        captureCullMask: 0xffff_ffff,
                        captureExtraFovDegrees: 0,
                        resolutionScale: 0.85,
                        generateMipmaps: true,
                        updateIntervalFrames: 4,
                        requestVersion: 0,
                        distortion: 0,
                        distanceFadeStartM: 0.35,
                        distanceFadeEndM: 0.85,
                        angleFadeStartDegrees: 22,
                        angleFadeEndDegrees: 38,
                      };
                    }
                    if (c === comps.Transform) {
                      return { pos: gameCamPos, quat: [0, 0, 0, 1], scale: [1, 1, 1] };
                    }
                    return undefined;
                  },
                });
              },
            },
          };
        }
        return { ok: true, value: { forEach: () => {} } };
      },
    };

    const obsCam = makeCamera(obsCamPos, obsTarget, 0.76794, 16 / 9, {
      viewHistoryKey: `camera:${observerCamEntity}`,
      historyVersion: 1,
    });
    const ctx: KernelReflectionSyncContext = {
      comps,
      width: 1280,
      height: 720,
      camera: obsCam,
      activeCameraEntity: observerCamEntity,
      activeViewEntity: gameCamEntity,
      lights: [],
      envBinding: {},
      frameNumber: 1,
    };

    sync.sync(fakeWorld, assets, spy.host, ctx);
    expect(spy.captures).toHaveLength(1);
    const captured = spy.captures[0];
    if (captured === undefined) throw new Error('expected capture');
    // Mirrored observer eye across y=0 must be [-1.72, -1.48, 0.35], NOT gameCam [-0.32, -1.38, 7.6].
    expect(captured.position[0]).toBeCloseTo(obsCamPos[0], 4);
    expect(captured.position[1]).toBeCloseTo(-obsCamPos[1], 4);
    expect(captured.position[2]).toBeCloseTo(obsCamPos[2], 4);

    // An off-axis target Q above the floor must project to the exact same UV as its floor bounce point P.
    const binding = sync.getActivePlanarReflectionBinding();
    if (binding === undefined) throw new Error('expected active planar binding');
    const q: readonly [number, number, number] = [2.35, 3.2, -4.95];
    const t = obsCamPos[1] / (obsCamPos[1] + q[1]);
    const floorBounce: readonly [number, number, number] = [
      obsCamPos[0] + t * (q[0] - obsCamPos[0]),
      0,
      obsCamPos[2] + t * (q[2] - obsCamPos[2]),
    ];
    const uvQ = projectPointUv(binding.viewProjection, q);
    const uvP = projectPointUv(binding.viewProjection, floorBounce);
    expect(uvP[0]).toBeCloseTo(uvQ[0], 4);
    expect(uvP[1]).toBeCloseTo(uvQ[1], 4);

    // Camera cut (historyVersion bump) must recapture immediately even with updateIntervalFrames = 4.
    const nextObsPos = [0.75, 0.34, 0.15] as const;
    const nextObsCam = makeCamera(nextObsPos, [2.15, 0.24, -3.25], 0.68068, 16 / 9, {
      viewHistoryKey: `camera:${observerCamEntity}`,
      historyVersion: 2,
    });
    sync.sync(fakeWorld, assets, spy.host, {
      ...ctx,
      camera: nextObsCam,
      frameNumber: 2,
    });
    expect(spy.captures).toHaveLength(2);
    expect(spy.captures[1]?.position[0]).toBeCloseTo(nextObsPos[0], 4);
    expect(spy.captures[1]?.position[1]).toBeCloseTo(-nextObsPos[1], 4);
    expect(spy.captures[1]?.position[2]).toBeCloseTo(nextObsPos[2], 4);

    // Switching ActiveCamera to an unrelated camera without viewEntity must disable planar reflection.
    sync.sync(fakeWorld, assets, spy.host, {
      ...ctx,
      camera: nextObsCam,
      activeCameraEntity: 99,
      activeViewEntity: undefined,
      frameNumber: 3,
    });
    expect(sync.getActivePlanarReflectionBinding()).toBeUndefined();
    expect(spy.getBoundTex()).toBe(0);
    expect(spy.isEnabled()).toBe(false);
  });

  it('does not double-apply preViewTranslation when inverting ctx.camera.view', () => {
    const comps = makeTokens();
    const assets = makeFakeAssets();
    const spy = makeHostSpy();
    const sync = new EcsReflectionSync();

    // Large world coordinates: camera at [20000, 2, 0] with preViewTranslation = [-20000, -2, 0].
    // After applyKernelPreViewTranslation, camera is at [0, 0, 0] and plane y=0 shifts to y=-2 (d=+2).
    const pvt: readonly [number, number, number] = [-20000, -2, 0];
    const camInPvt = makeCamera([0, 0, 0], [0, -0.2, -5], Math.PI / 3, 1, {
      preViewTranslation: pvt,
      viewHistoryKey: 'camera:1',
      historyVersion: 0,
    });

    const fakeWorld = {
      query: (spec: { read?: readonly unknown[] }) => {
        if (spec.read?.includes(comps.PlanarReflection)) {
          return {
            ok: true,
            value: {
              forEach(fn: (row: { readonly entity: number; get(c: unknown): unknown }) => void) {
                fn({
                  entity: 1,
                  get: (c) => {
                    if (c === comps.Camera) {
                      return { aspect: 1, fov: Math.PI / 3, near: 0.1, far: 200 };
                    }
                    if (c === comps.PlanarReflection) {
                      return {
                        target: 0,
                        normal: [0, 1, 0],
                        distance: 0,
                        clipBias: 0.001,
                        captureCullMask: 0xffff_ffff,
                        captureExtraFovDegrees: 0,
                        resolutionScale: 1,
                        generateMipmaps: false,
                        updateIntervalFrames: 1,
                        requestVersion: 0,
                        distortion: 0,
                        distanceFadeStartM: 0.5,
                        distanceFadeEndM: 1,
                        angleFadeStartDegrees: 20,
                        angleFadeEndDegrees: 30,
                      };
                    }
                    if (c === comps.Transform) {
                      return { pos: [20000, 2, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] };
                    }
                    return undefined;
                  },
                });
              },
            },
          };
        }
        return { ok: true, value: { forEach: () => {} } };
      },
    };

    sync.sync(fakeWorld, assets, spy.host, {
      comps,
      width: 256,
      height: 256,
      camera: camInPvt,
      activeCameraEntity: 1,
      lights: [],
      envBinding: {},
      frameNumber: 1,
    });
    expect(spy.captures).toHaveLength(1);
    // Plane y = -2 in PVT space reflects eye [0, 0, 0] to [0, -4, 0].
    expect(spy.captures[0]?.position[0]).toBeCloseTo(0, 4);
    expect(spy.captures[0]?.position[1]).toBeCloseTo(-4, 4);
    expect(spy.captures[0]?.position[2]).toBeCloseTo(0, 4);
  });

  it('preserves left-right horizontal alignment and flips vertical alignment across mirror plane', () => {
    const eye: readonly [number, number, number] = [0, 1.5, 6];
    const camView = kernelMat4LookAt(eye, [0, 1, -4], [0, 1, 0], new Float32Array(16));
    const camWorld = kernelMat4Invert(camView, new Float32Array(16));
    const proj = kernelMat4Perspective(Math.PI / 3, 16 / 9, 0.1, 100, new Float32Array(16));
    const refl = buildForwardZPlanarReflectionView({
      world: camWorld,
      projection: proj,
      plane: [0, 1, 0, 0],
      clipBias: 0.001,
    });
    if (refl === undefined) throw new Error('expected reflected view');

    // Right-side target (+2, 3, -4) and left-side target (-2, 3, -4) must project to their exact floor bounce points.
    for (const q of [[2, 3, -4] as const, [-2, 3, -4] as const, [2, 1, -4] as const]) {
      const t = eye[1] / (eye[1] + q[1]);
      const p: readonly [number, number, number] = [
        eye[0] + t * (q[0] - eye[0]),
        0,
        eye[2] + t * (q[2] - eye[2]),
      ];
      const uvQ = projectPointUv(refl.viewProj, q);
      const uvP = projectPointUv(refl.viewProj, p);
      expect(uvP[0]).toBeCloseTo(uvQ[0], 4);
      expect(uvP[1]).toBeCloseTo(uvQ[1], 4);
    }

    // UE 5.9 PlanarReflectionRendering.cpp: standard un-oblique projection keeps z_ndc = 0 on the
    // real far plane (no w-sign flip or 15m finite collapse) so atmosphere & cloud rays stay valid.
    const invVp = kernelMat4Invert(refl.viewProj, new Float32Array(16));
    for (const ny of [-0.5, 0, 0.5]) {
      const nearW =
        (invVp[3] ?? 0) * 0 + (invVp[7] ?? 0) * ny + (invVp[11] ?? 0) * 1 + (invVp[15] ?? 0);
      const farW =
        (invVp[3] ?? 0) * 0 + (invVp[7] ?? 0) * ny + (invVp[11] ?? 0) * 0 + (invVp[15] ?? 0);
      expect(nearW).toBeGreaterThan(0);
      expect(farW).toBeGreaterThanOrEqual(0);
    }
  });
});
