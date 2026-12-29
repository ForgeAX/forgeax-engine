import { ok } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import {
  type ReflectionComponentTokens,
  stripSelfAliasingEnvBinding,
  withoutProbeAerialPerspective,
} from '../host-bridge/reflection-sync.js';
import type {
  EcsEnvFrameBinding,
  KernelAssetApi,
  KernelOwnedAssetApi,
  KernelReflectionHostAdapter,
  KernelReflectionSyncContext,
  KernelStandardCameraInput,
  TextureId,
} from '../index.js';
import {
  EcsReflectionSync,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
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

function makeCamera(): KernelStandardCameraInput {
  const view = kernelMat4LookAt([0, 2, 6], [0, 2, 0], [0, 1, 0], new Float32Array(16));
  const proj = kernelMat4Perspective(Math.PI / 3, 16 / 9, 0.1, 200, new Float32Array(16));
  const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));
  return {
    view,
    proj,
    viewProj,
    position: [0, 2, 6],
    near: 0.1,
    far: 200,
    clearColor: [0, 0, 0, 1],
    exposure: 1,
    tonemap: 'aces',
  };
}

describe('ReflectionProbe UE 5.9 capture environment contract', () => {
  it('strips aerial perspective and solar disk (sunAngularRadius = 0) during probe capture', () => {
    const snap = {
      params: {
        aerialPerspectiveDistanceScale: 1.0,
        sunAngularRadius: 0.004675,
        rayleighScattering: [5.8e-6, 13.5e-6, 33.1e-6],
      },
      aerial: { enabled: true },
    };
    const stripped = withoutProbeAerialPerspective(snap) as {
      params: Record<string, unknown>;
      aerial: unknown;
    };
    expect(stripped.params.aerialPerspectiveDistanceScale).toBe(0);
    expect(stripped.params.sunAngularRadius).toBe(0);
    expect(stripped.params.rayleighScattering).toEqual(snap.params.rayleighScattering);
    expect(stripped.aerial).toBeUndefined();
  });

  it('forwards Skylight envBinding and suspends scene reflection probes during cube capture', () => {
    const comps = makeTokens();
    const setReflectionProbes = vi.fn();
    let nextTex = 100;
    let nextBuf = 200;
    const assets = {
      createTexture: () => ok(++nextTex as never),
      destroyTexture: () => ok(undefined),
      createBuffer: () => ok(++nextBuf as never),
      destroyBuffer: () => ok(undefined),
      writeBuffer: () => ok(undefined),
      setReflectionProbes,
    } as unknown as KernelAssetApi & KernelOwnedAssetApi;

    const capturedEnvBindings: unknown[] = [];
    const pushedAtmospheres: unknown[] = [];
    const host: KernelReflectionHostAdapter = {
      hdrFormat: 'rgba16float',
      enablePlanarReflection: () => ok({} as never),
      setFeatureEnabled: () => true,
      snapshotAtmosphere: () => ({
        params: { aerialPerspectiveDistanceScale: 1, sunAngularRadius: 0.004675 },
        aerial: { lut: 1 },
      }),
      pushAtmosphereOverride: (snap) => {
        pushedAtmospheres.push(snap);
      },
      popAtmosphereOverride: () => {},
      renderCaptureView: (input) => {
        capturedEnvBindings.push(input.envBinding);
        return ok(undefined);
      },
    };

    const probeRow = {
      entity: 42,
      get: (token: unknown) => {
        if (token === comps.ReflectionProbe) {
          return {
            resolution: 64,
            halfExtents: [8, 5, 8],
            priority: 0,
            intensity: 1,
            boxProjection: true,
            updateIntent: 0,
            invalidationVersion: 1,
          };
        }
        if (token === comps.Transform) {
          return { pos: [0, 2.8, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] };
        }
        return undefined;
      },
    };

    const fakeWorld = {
      query: (spec: { read?: readonly unknown[] }) => {
        if (spec.read?.includes(comps.ReflectionProbe)) {
          return ok({ forEach: (fn: (row: typeof probeRow) => void) => fn(probeRow) });
        }
        return ok({ forEach: () => {} });
      },
    };

    const envBinding = {
      envCubeTextureId: 777 as never,
      envSkySh: new Float32Array(28).fill(0.25),
      envIntensity: 0.64,
    };
    const ctx: KernelReflectionSyncContext = {
      width: 1280,
      height: 720,
      camera: makeCamera(),
      lights: [],
      envBinding,
      frameNumber: 1,
      comps,
    };

    const sync = new EcsReflectionSync();
    sync.sync(fakeWorld as never, assets, host, ctx);

    expect(capturedEnvBindings.length).toBe(6);
    for (const bound of capturedEnvBindings) {
      expect(bound).toMatchObject({
        ...envBinding,
        backgroundCubeTextureId: envBinding.envCubeTextureId,
      });
      expect((bound as EcsEnvFrameBinding).envSkySh).not.toBe(envBinding.envSkySh);
    }
    expect(pushedAtmospheres.length).toBe(6);
    for (const pushed of pushedAtmospheres) {
      const rec = pushed as {
        params: { aerialPerspectiveDistanceScale: number; sunAngularRadius: number };
      };
      expect(rec.params.aerialPerspectiveDistanceScale).toBe(0);
      expect(rec.params.sunAngularRadius).toBe(0);
    }
    expect(setReflectionProbes).toHaveBeenCalledWith(undefined);
  });

  it('sets skipTransparent on ReflectionProbe while propagating transmission backdrop fields to CubeCamera and PlanarReflection', () => {
    const comps = makeTokens();
    let nextTex = 300;
    let nextBuf = 400;
    const assets = {
      createTexture: () => ok(++nextTex as never),
      destroyTexture: () => ok(undefined),
      createBuffer: () => ok(++nextBuf as never),
      destroyBuffer: () => ok(undefined),
      writeBuffer: () => ok(undefined),
      setReflectionProbes: vi.fn(),
    } as unknown as KernelAssetApi & KernelOwnedAssetApi;

    const capturedCameras: KernelStandardCameraInput[] = [];
    const host: KernelReflectionHostAdapter = {
      hdrFormat: 'rgba16float',
      enablePlanarReflection: () =>
        ok({ featureName: 'planar', setReflection: () => {}, setInlineBinding: () => {} } as never),
      setFeatureEnabled: () => true,
      renderCaptureView: (input) => {
        capturedCameras.push(input.camera);
        return ok(undefined);
      },
    };

    const transmissiveCamera: KernelStandardCameraInput = {
      ...makeCamera(),
      hasTransmission: true,
      hasRoughTransmission: true,
      transparentQueueCount: 3,
      transmissionPreEnd: 1,
      transmissionBackEnd: 2,
    };

    const runWithRows = (kind: 'probe' | 'cube' | 'planar') => {
      capturedCameras.length = 0;
      const sync = new EcsReflectionSync();
      const row = {
        entity: 10,
        get: (token: unknown) => {
          if (token === comps.ReflectionProbe && kind === 'probe') {
            return {
              resolution: 64,
              halfExtents: [6, 4, 6],
              priority: 0,
              intensity: 1,
              boxProjection: true,
              updateIntent: 0,
              invalidationVersion: 1,
            };
          }
          if (token === comps.CubeCamera && kind === 'cube') {
            return {
              target: 0,
              near: 0.1,
              far: 100,
              faceBudget: 6,
              updateIntent: 1,
              requestVersion: 1,
            };
          }
          if (token === comps.PlanarReflection && kind === 'planar') {
            return {
              target: 0,
              normal: [0, 1, 0] as const,
              distance: 0,
              clipBias: 0.001,
              captureCullMask: 0xffff_ffff,
              captureExtraFovDegrees: 4,
              resolutionScale: 0.5,
              generateMipmaps: true,
              updateIntervalFrames: 1,
              requestVersion: 1,
              distortion: 0,
              distanceFadeStartM: 0.6,
              distanceFadeEndM: 1,
              angleFadeStartDegrees: 20,
              angleFadeEndDegrees: 30,
            };
          }
          if (token === comps.Camera && kind === 'planar') {
            return { aspect: 16 / 9, fov: Math.PI / 3, near: 0.1, far: 200 };
          }
          if (token === comps.Transform) {
            return { pos: [0, 2, 6], quat: [0, 0, 0, 1], scale: [1, 1, 1] };
          }
          return undefined;
        },
      };
      const fakeWorld = {
        query: (spec: { read?: readonly unknown[] }) => {
          const hit =
            (kind === 'probe' && spec.read?.includes(comps.ReflectionProbe)) ||
            (kind === 'cube' && spec.read?.includes(comps.CubeCamera)) ||
            (kind === 'planar' && spec.read?.includes(comps.PlanarReflection));
          return ok({
            forEach: (fn: (r: typeof row) => void) => {
              if (hit) fn(row);
            },
          });
        },
      };
      sync.sync(fakeWorld as never, assets, host, {
        width: 640,
        height: 360,
        camera: transmissiveCamera,
        lights: [],
        envBinding: {},
        frameNumber: 1,
        comps,
      });
      return [...capturedCameras];
    };

    const probeCams = runWithRows('probe');
    expect(probeCams.length).toBe(6);
    for (const cam of probeCams) {
      expect(cam.skipTransparent).toBe(true);
      expect(cam.hasTransmission).toBeUndefined();
    }

    const cubeCams = runWithRows('cube');
    expect(cubeCams.length).toBe(6);
    for (const cam of cubeCams) {
      expect(cam.skipTransparent).toBeUndefined();
      expect(cam.hasTransmission).toBe(true);
      expect(cam.hasRoughTransmission).toBe(true);
      expect(cam.transparentQueueCount).toBe(3);
      expect(cam.transmissionPreEnd).toBe(1);
      expect(cam.transmissionBackEnd).toBe(2);
    }

    const planarCams = runWithRows('planar');
    expect(planarCams.length).toBe(1);
    const planarCam = planarCams[0];
    expect(planarCam).toBeDefined();
    if (!planarCam) return;
    expect(planarCam.skipTransparent).toBeUndefined();
    expect(planarCam.hasTransmission).toBe(true);
    expect(planarCam.hasRoughTransmission).toBe(true);
    expect(planarCam.transparentQueueCount).toBe(3);
    expect(planarCam.transmissionPreEnd).toBe(1);
    expect(planarCam.transmissionBackEnd).toBe(2);
  });

  it('strips self-aliasing envCubeTextureId BEFORE backdrop promotion and strips aliased background/prefilter2d', () => {
    const rawCubeTex = 101 as TextureId;
    const prefilter2dTex = 102 as TextureId;
    const bgCubeTex = 77 as TextureId;
    const safeEnvCubeTex = 88 as TextureId;

    // Non-aliasing path returns original binding without cloning.
    const clean: EcsEnvFrameBinding = {
      envCubeTextureId: safeEnvCubeTex,
      envCubeIntensity: 1.25,
      backgroundCubeTextureId: bgCubeTex,
    };
    expect(stripSelfAliasingEnvBinding(clean, rawCubeTex)).toBe(clean);

    // Stripping backgroundCubeTextureId and envPrefilter2dTextureId retains non-aliasing envCubeTextureId.
    const partial = stripSelfAliasingEnvBinding(
      {
        envCubeTextureId: safeEnvCubeTex,
        envCubeIntensity: 1.25,
        envPrefilter2dTextureId: prefilter2dTex,
        backgroundCubeTextureId: rawCubeTex,
        backgroundCubeMipCount: 4,
      },
      rawCubeTex,
      prefilter2dTex,
    );
    expect(partial.envCubeTextureId).toBe(safeEnvCubeTex);
    expect(partial.envCubeIntensity).toBe(1.25);
    expect(partial.envPrefilter2dTextureId).toBeUndefined();
    expect(partial.backgroundCubeTextureId).toBeUndefined();
    expect(partial.backgroundCubeMipCount).toBeUndefined();

    // End-to-end: when a probe's own allocated raw cube texture aliases `envCubeTextureId`,
    // it must NOT be promoted into `backgroundCubeTextureId` during capture.
    const comps = makeTokens();
    const assets = {
      createTexture: () => ok(rawCubeTex),
      destroyTexture: () => ok(undefined),
      setReflectionProbes: vi.fn(),
    } as unknown as KernelAssetApi & KernelOwnedAssetApi;
    const captured: EcsEnvFrameBinding[] = [];
    const host: KernelReflectionHostAdapter = {
      hdrFormat: 'rgba16float',
      enablePlanarReflection: () => ok({} as never),
      setFeatureEnabled: () => true,
      renderCaptureView: (input) => {
        captured.push(input.envBinding);
        return ok(undefined);
      },
    };
    const fakeWorld = {
      query: (spec: { read?: readonly unknown[] }) => {
        if (spec.read?.includes(comps.ReflectionProbe)) {
          return ok({
            forEach: (fn: (r: { entity: number; get(t: unknown): unknown }) => void) =>
              fn({
                entity: 5,
                get: (t) =>
                  t === comps.ReflectionProbe
                    ? {
                        resolution: 64,
                        halfExtents: [2, 2, 2],
                        priority: 0,
                        intensity: 1,
                        boxProjection: true,
                        updateIntent: 0,
                        invalidationVersion: 1,
                      }
                    : t === comps.Transform
                      ? { pos: [0, 1, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] }
                      : undefined,
              }),
          });
        }
        return ok({ forEach: () => {} });
      },
    };
    const sync = new EcsReflectionSync();
    sync.sync(fakeWorld as never, assets, host, {
      width: 640,
      height: 360,
      camera: makeCamera(),
      lights: [],
      envBinding: { envCubeTextureId: rawCubeTex, envCubeIntensity: 1.5 },
      frameNumber: 1,
      comps,
    });
    expect(captured).toHaveLength(6);
    for (const bound of captured) {
      expect(bound.envCubeTextureId).toBeUndefined();
      expect(bound.backgroundCubeTextureId).toBeUndefined();
    }
  });

  it('pins envSkySh against in-place mutation across multi-frame face captures', () => {
    const comps = makeTokens();
    let nextTex = 500;
    const assets = {
      createTexture: () => ok(++nextTex as TextureId),
      destroyTexture: () => ok(undefined),
    } as unknown as KernelAssetApi & KernelOwnedAssetApi;
    const observedSh0: number[] = [];
    const host: KernelReflectionHostAdapter = {
      hdrFormat: 'rgba16float',
      enablePlanarReflection: () => ok({} as never),
      setFeatureEnabled: () => true,
      renderCaptureView: (input) => {
        observedSh0.push(input.envBinding.envSkySh?.[0] ?? -1);
        return ok(undefined);
      },
    };
    const fakeWorld = {
      query: (spec: { read?: readonly unknown[] }) => {
        if (spec.read?.includes(comps.CubeCamera)) {
          return ok({
            forEach: (fn: (r: { entity: number; get(t: unknown): unknown }) => void) =>
              fn({
                entity: 7,
                get: (t) =>
                  t === comps.CubeCamera
                    ? {
                        target: 0,
                        near: 0.1,
                        far: 100,
                        faceBudget: 1,
                        updateIntent: 1,
                        requestVersion: 1,
                      }
                    : t === comps.Transform
                      ? { pos: [0, 1, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] }
                      : undefined,
              }),
          });
        }
        return ok({ forEach: () => {} });
      },
    };
    const sh = new Float32Array(28).fill(0.75);
    const sync = new EcsReflectionSync();
    const baseCtx: KernelReflectionSyncContext = {
      width: 640,
      height: 360,
      camera: makeCamera(),
      lights: [],
      envBinding: { envSkySh: sh },
      frameNumber: 1,
      comps,
    };
    sync.sync(fakeWorld as never, assets, host, baseCtx);
    // Mutate caller's SH buffer in place before the second face captures.
    sh.fill(9.5);
    sync.sync(fakeWorld as never, assets, host, { ...baseCtx, frameNumber: 2 });
    expect(observedSh0).toEqual([0.75, 0.75]);
  });
});
