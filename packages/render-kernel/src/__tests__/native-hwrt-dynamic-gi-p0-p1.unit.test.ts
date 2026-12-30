// Real-GPU Metal / VK_KHR_ray_query verification for DynamicGi HWRT P0 + P1 milestones:
//   1. P0-A: `indirectLightingIntensity` (0 vs 1 vs 2) and `castShadow: false` unshadowed RT contribution
//   2. P1-1: Multi-light Hit Lighting via GPU `WorldLightGrid` (8-clipmap 16^3 two-pass injection)
//   3. P1-3: Dedicated Far Field TLAS layer (`rayTracingFarField` + `farFieldEnabled`) beyond near-field radius

import {
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshChannels,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import {
  createNativeStandardSceneRenderer,
  isNativeRenderKernelAvailable,
} from '../desktop/index.js';
import { TemporalHistoryPool } from '../graph/temporal-history.js';
import { createDynamicGiKernelFeature } from '../pipeline/features/dynamic-gi-feature.js';

const REQUIRE_NATIVE_RAY_QUERY = process.env.FORGEAX_REQUIRE_NATIVE_RAY_QUERY === '1';

function openNativeRayQuerySession(
  opts: Parameters<typeof createNativeStandardSceneRenderer>[0],
): ReturnType<typeof createNativeStandardSceneRenderer> extends {
  readonly ok: true;
  readonly value: infer V;
}
  ? V | undefined
  : never {
  if (!isNativeRenderKernelAvailable()) {
    if (REQUIRE_NATIVE_RAY_QUERY) {
      throw new Error(
        'FORGEAX_REQUIRE_NATIVE_RAY_QUERY=1 requires @forgeax/engine-native-runtime native addon.',
      );
    }
    return undefined;
  }
  const sessionRes = createNativeStandardSceneRenderer(opts);
  if (!sessionRes.ok) {
    if (REQUIRE_NATIVE_RAY_QUERY) {
      throw new Error(
        `FORGEAX_REQUIRE_NATIVE_RAY_QUERY=1 failed to create native renderer: ${sessionRes.error.message}`,
      );
    }
    return undefined;
  }
  const capsRes = sessionRes.value.kernel.getThreadStats();
  if (!capsRes.ok || !capsRes.value.rayQuery) {
    sessionRes.value.dispose();
    if (REQUIRE_NATIVE_RAY_QUERY) {
      throw new Error(
        'FORGEAX_REQUIRE_NATIVE_RAY_QUERY=1 requires a hardware or Lavapipe VK_KHR_ray_query adapter.',
      );
    }
    return undefined;
  }
  return sessionRes.value;
}

function createBoxMesh(hx: number, hy: number, hz: number) {
  const positions = new Float32Array([
    -hx,
    -hy,
    hz,
    hx,
    -hy,
    hz,
    hx,
    hy,
    hz,
    -hx,
    hy,
    hz,
    hx,
    -hy,
    -hz,
    -hx,
    -hy,
    -hz,
    -hx,
    hy,
    -hz,
    hx,
    hy,
    -hz,
    -hx,
    hy,
    hz,
    hx,
    hy,
    hz,
    hx,
    hy,
    -hz,
    -hx,
    hy,
    -hz,
    -hx,
    -hy,
    -hz,
    hx,
    -hy,
    -hz,
    hx,
    -hy,
    hz,
    -hx,
    -hy,
    hz,
    hx,
    -hy,
    hz,
    hx,
    -hy,
    -hz,
    hx,
    hy,
    -hz,
    hx,
    hy,
    hz,
    -hx,
    -hy,
    -hz,
    -hx,
    -hy,
    hz,
    -hx,
    hy,
    hz,
    -hx,
    hy,
    -hz,
  ]);
  const normals = new Float32Array([
    0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 1, 0, 0, 1, 0, 0,
    1, 0, 0, 1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, -1,
    0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0,
  ]);
  const uvs = new Float32Array([
    0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1,
    0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1,
  ]);
  const indices = new Uint16Array([
    0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7, 8, 9, 10, 8, 10, 11, 12, 13, 14, 12, 14, 15, 16, 17, 18, 16,
    18, 19, 20, 21, 22, 20, 22, 23,
  ]);
  const packed = packKernelMeshChannels(positions, normals, uvs);
  return {
    vertices: packed.vertices,
    indices,
    boundsMin: [-hx, -hy, -hz] as const,
    boundsMax: [hx, hy, hz] as const,
  };
}

function translationMat4(x: number, y: number, z: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
}

function sampleRegionRgb(
  rgba: Uint8Array,
  w: number,
  h: number,
  x0f: number,
  y0f: number,
  x1f: number,
  y1f: number,
) {
  const x0 = Math.max(0, Math.floor(w * x0f));
  const x1 = Math.min(w, Math.ceil(w * x1f));
  const y0 = Math.max(0, Math.floor(h * y0f));
  const y1 = Math.min(h, Math.ceil(h * y1f));
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * w + x) * 4;
      r += (rgba[i] ?? 0) / 255;
      g += (rgba[i + 1] ?? 0) / 255;
      b += (rgba[i + 2] ?? 0) / 255;
      n++;
    }
  }
  const d = Math.max(1, n);
  return { r: r / d, g: g / d, b: b / d };
}

describe('Native HWRT DynamicGi P0+P1 end-to-end verification', () => {
  it('scales bounce via indirectLightingIntensity and honors castShadow=false in Hit Lighting', () => {
    const W = 192;
    const H = 128;
    const session = openNativeRayQuerySession({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      defaultClearColor: [0, 0, 0, 1],
      defaultAmbientColor: [0, 0, 0],
    });
    if (!session) return;
    const { renderer, kernel } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const dynamicGiRes = createDynamicGiKernelFeature(kernel.assets, {
      name: 'kernel.dynamic-gi',
      historyPool,
      mode: 'screen-probe',
      lightingMode: 'hit-lighting',
      reflectionsEnabled: true,
      aoIntensity: 0,
      skyColor: [0, 0, 0],
      skyIntensity: 0,
      surfaceCacheAtlasSize: 512,
      surfaceCacheMaxCapturesPerFrame: 64,
    });
    expect(dynamicGiRes.ok).toBe(true);
    if (!dynamicGiRes.ok) {
      session.dispose();
      return;
    }
    const dynamicGi = dynamicGiRes.value;
    renderer.registerFeature(dynamicGi.feature).unwrap();

    try {
      renderer.ensureMesh({ key: 'wall', ...createBoxMesh(2.5, 2.5, 0.1) }).unwrap();
      renderer.ensureMesh({ key: 'panel', ...createBoxMesh(6.0, 1.8, 0.1) }).unwrap();
      renderer.ensureMesh({ key: 'blocker', ...createBoxMesh(6.0, 0.1, 2.5) }).unwrap();

      renderer
        .ensureMaterial({
          key: 'mat-mirror',
          baseColor: [0.95, 0.95, 0.95, 1],
          roughness: 0.04,
          metallic: 1.0,
          emissive: [0, 0, 0],
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mat-red-diffuse',
          baseColor: [0.9, 0.08, 0.06, 1],
          roughness: 0.9,
          metallic: 0.0,
          emissive: [0, 0, 0],
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mat-blocker',
          baseColor: [0.02, 0.02, 0.02, 1],
          roughness: 0.95,
          metallic: 0.0,
          emissive: [0, 0, 0],
        })
        .unwrap();

      const view = new Float32Array(16);
      const proj = new Float32Array(16);
      const viewProj = new Float32Array(16);
      kernelMat4LookAt([0, 0, 3.0], [0, 0, -1.6], [0, 1, 0], view);
      kernelMat4Perspective(Math.PI / 3, W / H, 0.1, 60.0, proj);
      kernelMat4Multiply(proj, view, viewProj);
      const camera = {
        position: [0, 0, 3.0] as const,
        view,
        proj,
        viewProj,
        exposure: 1.0,
        tonemap: 'aces' as const,
      };

      // Mirror at z=-1.6 reflects the red wall behind camera at z=+5.0.
      // A dark blocker sits at z=+6.5 between the red wall (z=+5.0) and a point light at z=+7.5
      // (wait: red wall faces -Z, so light in front of red wall at z=+3.8 illuminates it,
      // and a blocker at z=+4.4 blocks a shadow-casting light at z=+3.2).
      const baseObjects = [
        {
          entityId: 1,
          meshKey: 'wall',
          materialKey: 'mat-mirror',
          worldMatrix: translationMat4(0, 0, -1.6),
        },
        {
          entityId: 2,
          meshKey: 'panel',
          materialKey: 'mat-red-diffuse',
          worldMatrix: translationMat4(0, 0, 5.0),
        },
      ];

      const runCase = (
        objects: typeof baseObjects,
        lights: readonly {
          readonly id: number;
          readonly kind: 'point';
          readonly position: readonly [number, number, number];
          readonly color: readonly [number, number, number];
          readonly intensity: number;
          readonly range: number;
          readonly castShadow: boolean;
          readonly indirectLightingIntensity: number;
        }[],
      ) => {
        dynamicGi.resetHistory();
        let pixels = new Uint8Array(W * H * 4);
        for (let f = 0; f < 10; f++) {
          const frame = {
            width: W,
            height: H,
            camera,
            objects,
            lights,
            ambientColor: [0, 0, 0] as const,
            mrtGBuffer: true,
          };
          if (f === 9) {
            pixels = new Uint8Array(renderer.renderWitnessFrame(frame).unwrap().image.pixels);
          } else {
            expect(renderer.renderFrame(frame).ok).toBe(true);
          }
          historyPool.advanceFrame();
        }
        return sampleRegionRgb(pixels, W, H, 0.35, 0.35, 0.65, 0.65);
      };

      // 1) indirectLightingIntensity = 0 vs 1 vs 2.5 with 6 WorldLightGrid point lights.
      // Lights at z=4.2 with range=3.5m illuminate the red wall at z=5.0 (0.8m away) while
      // leaving the mirror at z=-1.6 (5.8m away) completely unlit by direct rasterization.
      const sixLights = (scale: number) =>
        Array.from({ length: 6 }, (_, i) => ({
          id: 100 + i,
          kind: 'point' as const,
          position: [(i - 2.5) * 0.6, 0.2, 4.2] as const,
          color: [1.0, 0.95, 0.9] as const,
          intensity: 1.5,
          range: 3.5,
          castShadow: true,
          indirectLightingIntensity: scale,
        }));

      const zeroBounce = runCase(baseObjects, sixLights(0.0));
      const normalBounce = runCase(baseObjects, sixLights(1.0));
      const boostedBounce = runCase(baseObjects, sixLights(2.5));

      expect(zeroBounce.r).toBeLessThan(0.05);
      expect(normalBounce.r).toBeGreaterThan(0.25);
      expect(normalBounce.r).toBeGreaterThan(normalBounce.b * 2.0);
      expect(boostedBounce.r).toBeGreaterThan(normalBounce.r * 1.15);

      // 2) castShadow = true (occluded by overhead horizontal slab) vs castShadow = false
      // Mirror ray travels horizontally at y=0 to red wall at z=5.0 without touching the y=2.6 slab;
      // light at (0, 4.2, 4.2) with range=5.5 reaches red wall (4.2m away) but NOT mirror (7.2m away).
      const occludedObjects = [
        ...baseObjects,
        {
          entityId: 3,
          meshKey: 'blocker',
          materialKey: 'mat-blocker',
          worldMatrix: translationMat4(0, 2.6, 4.0),
        },
      ];
      const lightBehindBlocker = (castShadow: boolean) => [
        {
          id: 200,
          kind: 'point' as const,
          position: [0, 4.2, 4.2] as const,
          color: [1.0, 1.0, 1.0] as const,
          intensity: 80.0,
          range: 5.5,
          castShadow,
          indirectLightingIntensity: 1.0,
        },
      ];
      const shadowed = runCase(occludedObjects, lightBehindBlocker(true));
      const unshadowed = runCase(occludedObjects, lightBehindBlocker(false));

      expect(shadowed.r).toBeLessThan(0.05);
      expect(unshadowed.r).toBeGreaterThan(0.18);
      expect(unshadowed.r).toBeGreaterThan(shadowed.r * 10 + 0.15);
    } finally {
      dynamicGi.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 120_000);

  it('traces dedicated Far Field TLAS geometry beyond nearFieldSceneRadius when farFieldEnabled is true', () => {
    const W = 192;
    const H = 128;
    const session = openNativeRayQuerySession({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      defaultClearColor: [0, 0, 0, 1],
      defaultAmbientColor: [0, 0, 0],
    });
    if (!session) return;
    const { renderer, kernel } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const dynamicGiRes = createDynamicGiKernelFeature(kernel.assets, {
      name: 'kernel.dynamic-gi',
      historyPool,
      mode: 'screen-probe',
      lightingMode: 'surface-cache',
      reflectionsEnabled: true,
      aoIntensity: 0,
      maxDistance: 48.0,
      nearFieldSceneRadius: 300.0,
      farFieldEnabled: false,
      farFieldMaxTraceDistance: 2000.0,
      farFieldBias: 2.0,
      farFieldDitherScale: 0.0,
      skyColor: [0.02, 0.02, 0.08],
      skyIntensity: 0.3,
      surfaceCacheAtlasSize: 512,
      surfaceCacheMaxCapturesPerFrame: 64,
    });
    expect(dynamicGiRes.ok).toBe(true);
    if (!dynamicGiRes.ok) {
      session.dispose();
      return;
    }
    const dynamicGi = dynamicGiRes.value;
    renderer.registerFeature(dynamicGi.feature).unwrap();

    try {
      renderer.ensureMesh({ key: 'mirror', ...createBoxMesh(2.5, 2.5, 0.1) }).unwrap();
      renderer.ensureMesh({ key: 'farWall', ...createBoxMesh(200.0, 200.0, 2.0) }).unwrap();
      renderer
        .ensureMaterial({
          key: 'mat-mirror',
          baseColor: [0.95, 0.95, 0.95, 1],
          roughness: 0.02,
          metallic: 1.0,
          emissive: [0, 0, 0],
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mat-far-emissive-green',
          baseColor: [0.02, 0.9, 0.02, 1],
          roughness: 0.9,
          metallic: 0.0,
          emissive: [0.0, 0.5, 0.0],
        })
        .unwrap();

      const view = new Float32Array(16);
      const proj = new Float32Array(16);
      const viewProj = new Float32Array(16);
      kernelMat4LookAt([0, 0, 3.0], [0, 0, -1.6], [0, 1, 0], view);
      kernelMat4Perspective(Math.PI / 3, W / H, 0.1, 60.0, proj);
      kernelMat4Multiply(proj, view, viewProj);
      const camera = {
        position: [0, 0, 3.0] as const,
        view,
        proj,
        viewProj,
        exposure: 1.0,
        tonemap: 'aces' as const,
      };

      // Huge emissive green wall at z = +350m (> 300m near-field TLAS cull radius and within
      // SC_FAR_FIELD_CARD_MAX_DIST_M = 400m so Far Field Surface Cache cards are also captured),
      // opted into the Far-Field ray-tracing layer (`rayTracingFarField: true`).
      const objects = [
        {
          entityId: 1,
          meshKey: 'mirror',
          materialKey: 'mat-mirror',
          worldMatrix: translationMat4(0, 0, -1.6),
        },
        {
          entityId: 2,
          meshKey: 'farWall',
          materialKey: 'mat-far-emissive-green',
          worldMatrix: translationMat4(0, 0, 350.0),
          frustumCulled: false,
          rayTracingFarField: true,
        },
      ];

      const runFarField = (enabled: boolean) => {
        dynamicGi.setParams({ farFieldEnabled: enabled });
        dynamicGi.resetHistory();
        let pixels = new Uint8Array(W * H * 4);
        for (let f = 0; f < 10; f++) {
          const frame = {
            width: W,
            height: H,
            camera,
            objects,
            lights: [],
            ambientColor: [0, 0, 0] as const,
            mrtGBuffer: true,
          };
          if (f === 9) {
            pixels = new Uint8Array(renderer.renderWitnessFrame(frame).unwrap().image.pixels);
          } else {
            expect(renderer.renderFrame(frame).ok).toBe(true);
          }
          historyPool.advanceFrame();
        }
        return sampleRegionRgb(pixels, W, H, 0.35, 0.35, 0.65, 0.65);
      };

      const withoutFarField = runFarField(false);
      const withFarField = runFarField(true);

      // Without Far Field: ray stops at near maxDistance=48m and misses to dark blue sky.
      expect(withoutFarField.g).toBeLessThan(0.12);
      // With Far Field: continuation hits the 450m green emissive Far Field wall!
      expect(withFarField.g).toBeGreaterThan(0.35);
      expect(withFarField.g).toBeGreaterThan(withFarField.b * 2.0);
    } finally {
      dynamicGi.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 120_000);
});
