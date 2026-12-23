import { ok } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import {
  type ReflectionComponentTokens,
  withoutProbeAerialPerspective,
} from '../host-bridge/reflection-sync.js';
import type {
  KernelAssetApi,
  KernelOwnedAssetApi,
  KernelReflectionHostAdapter,
  KernelReflectionSyncContext,
  KernelStandardCameraInput,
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
      envSkySh: new Float32Array(28),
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
      expect(bound).toBe(envBinding);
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
});
