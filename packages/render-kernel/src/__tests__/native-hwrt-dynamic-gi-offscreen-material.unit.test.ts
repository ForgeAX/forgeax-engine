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
import {
  buildKernel4BglCustomCardCaptureWgsl,
  buildKernel4BglCustomSurfaceWgsl,
} from '../pipeline/shaders.js';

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

function createStaticBoxMesh(hx: number, hy: number, hz: number) {
  const positions = new Float32Array([
    // +Z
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
    // -Z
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
    // +Y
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
    // -Y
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
    // +X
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
    // -X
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
  const uvs = new Float32Array(24 * 2);
  for (let f = 0; f < 6; f++) {
    const o = f * 8;
    uvs[o] = 0;
    uvs[o + 1] = 0;
    uvs[o + 2] = 1;
    uvs[o + 3] = 0;
    uvs[o + 4] = 1;
    uvs[o + 5] = 1;
    uvs[o + 6] = 0;
    uvs[o + 7] = 1;
  }
  const indices = new Uint16Array(36);
  for (let f = 0; f < 6; f++) {
    const v = f * 4;
    const i = f * 6;
    indices[i] = v;
    indices[i + 1] = v + 1;
    indices[i + 2] = v + 2;
    indices[i + 3] = v;
    indices[i + 4] = v + 2;
    indices[i + 5] = v + 3;
  }
  const packed = packKernelMeshChannels(positions, normals, uvs);
  return {
    vertices: packed.vertices,
    indices,
    boundsMin: [-hx, -hy, -hz] as readonly [number, number, number],
    boundsMax: [hx, hy, hz] as readonly [number, number, number],
  };
}

function translationMat4(x: number, y: number, z: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
}

function makeCamera(
  width: number,
  height: number,
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
  cullMask?: number,
) {
  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  const vp = new Float32Array(16);
  kernelMat4LookAt(eye, target, [0, 1, 0], view);
  kernelMat4Perspective(Math.PI / 3, width / height, 0.1, 200, proj);
  kernelMat4Multiply(proj, view, vp);
  return {
    position: eye,
    view,
    proj,
    viewProj: vp,
    near: 0.1,
    far: 200,
    exposure: 1,
    tonemap: 'none' as const,
    outputColorSpace: 'linear' as const,
    ...(cullMask === undefined ? {} : { cullMask }),
  };
}

function sampleRegionRgb(
  rgba: Uint8Array,
  width: number,
  height: number,
  u0: number,
  v0: number,
  u1: number,
  v1: number,
): { readonly r: number; readonly g: number; readonly b: number } {
  const x0 = Math.max(0, Math.floor(u0 * width));
  const x1 = Math.min(width, Math.ceil(u1 * width));
  const y0 = Math.max(0, Math.floor(v0 * height));
  const y1 = Math.min(height, Math.ceil(v1 * height));
  let sr = 0;
  let sg = 0;
  let sb = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = (y * width + x) * 4;
      sr += (rgba[idx] ?? 0) / 255;
      sg += (rgba[idx + 1] ?? 0) / 255;
      sb += (rgba[idx + 2] ?? 0) / 255;
      count += 1;
    }
  }
  const n = Math.max(1, count);
  return { r: sr / n, g: sg / n, b: sb / n };
}

type LightingMode = 'surface-cache' | 'hit-lighting-for-reflections' | 'hit-lighting';

describe('Native HWRT DynamicGi offscreen material & object identity', () => {
  it('propagates in-place material parameter updates (ensureMaterial and direct updateMaterialParams) on an offscreen panel across all three lighting modes', () => {
    const W = 96;
    const H = 64;
    const session = openNativeRayQuerySession({ width: W, height: H, directOutput: false });
    if (!session) return;
    const { renderer, kernel } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const dynamicGiRes = createDynamicGiKernelFeature(kernel.assets, {
      historyPool,
      lightingMode: 'surface-cache',
      giEnabled: true,
      reflectionsEnabled: true,
      giIntensity: 1.4,
      reflectionsIntensity: 1.0,
      raysPerProbe: 4,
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
    renderer.registerFeature(dynamicGiRes.value.feature).unwrap();

    try {
      renderer.ensureMesh({ key: 'wall-half', ...createStaticBoxMesh(0.95, 1.8, 0.15) }).unwrap();
      renderer.ensureMesh({ key: 'panel', ...createStaticBoxMesh(3.5, 2.4, 0.15) }).unwrap();
      renderer
        .ensureMaterial({
          key: 'mirror',
          baseColor: [0.95, 0.95, 0.95, 1],
          roughness: 0.05,
          metallic: 1.0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'diffuse',
          baseColor: [0.92, 0.92, 0.92, 1],
          roughness: 0.92,
          metallic: 0.0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'blue-template',
          baseColor: [0.05, 0.05, 0.05, 1],
          emissive: [0, 0.1, 3.0],
          roughness: 0.9,
          metallic: 0.0,
        })
        .unwrap();
      const blueRec = renderer.getMaterialRecord('blue-template');
      expect(blueRec).toBeDefined();
      if (!blueRec) return;
      const blueParamBytes = new Uint8Array(
        blueRec.params.buffer.slice(
          blueRec.params.byteOffset,
          blueRec.params.byteOffset + blueRec.params.byteLength,
        ),
      );

      const camAtPanel = makeCamera(W, H, [0, 1.2, 0.0], [0, 1.2, 3.0]);
      const camAway = makeCamera(W, H, [0, 1.2, 2.0], [0, 1.2, -2.4]);
      const baseObjects = [
        {
          entityId: 1,
          meshKey: 'wall-half',
          materialKey: 'mirror',
          worldMatrix: translationMat4(-1.05, 1.2, -2.4),
        },
        {
          entityId: 2,
          meshKey: 'wall-half',
          materialKey: 'diffuse',
          worldMatrix: translationMat4(1.05, 1.2, -2.4),
        },
        {
          entityId: 3,
          meshKey: 'panel',
          materialKey: 'emissive-panel',
          worldMatrix: translationMat4(0, 1.2, 3.0),
        },
      ];

      const renderN = (cam: ReturnType<typeof makeCamera>, n: number) => {
        let px = new Uint8Array(0);
        for (let f = 0; f < n; f++) {
          px = new Uint8Array(
            renderer
              .renderWitnessFrame({
                width: W,
                height: H,
                camera: cam,
                objects: baseObjects,
                lights: [],
                ambientColor: [0, 0, 0] as const,
                mrtGBuffer: true,
              })
              .unwrap().image.pixels,
          );
          historyPool.advanceFrame();
        }
        return px;
      };

      const modes: readonly LightingMode[] = [
        'surface-cache',
        'hit-lighting-for-reflections',
        'hit-lighting',
      ];
      for (const mode of modes) {
        renderer
          .ensureMaterial({
            key: 'emissive-panel',
            baseColor: [0.05, 0.05, 0.05, 1],
            emissive: [3.0, 0, 0],
            roughness: 0.9,
            metallic: 0.0,
          })
          .unwrap();
        dynamicGiRes.value.setParams({ lightingMode: mode });
        dynamicGiRes.value.resetHistory();

        // Prime while looking at panel, then turn camera away so panel is offscreen behind camera.
        renderN(camAtPanel, 3);
        const redPx = renderN(camAway, 8);
        const redMirror = sampleRegionRgb(redPx, W, H, 0.16, 0.3, 0.4, 0.7);
        const redWall = sampleRegionRgb(redPx, W, H, 0.6, 0.3, 0.84, 0.7);
        expect(redMirror.r, `${mode} initial red mirror`).toBeGreaterThan(0.35);
        expect(redMirror.r, `${mode} initial red mirror dominance`).toBeGreaterThan(
          redMirror.b + 0.25,
        );
        expect(redWall.r, `${mode} initial red diffuse wall`).toBeGreaterThan(0.35);
        expect(redWall.r, `${mode} initial red diffuse wall dominance`).toBeGreaterThan(
          redWall.b + 0.25,
        );

        // Path A: Direct assets.updateMaterialParams (non-delta path, same materialId & entityId).
        const panelMatRec = renderer.getMaterialRecord('emissive-panel');
        expect(panelMatRec).toBeDefined();
        if (!panelMatRec) return;
        kernel.assets.updateMaterialParams?.(panelMatRec.materialId, blueParamBytes);
        dynamicGiRes.value.resetHistory();
        const directBluePx = renderN(camAway, 6);
        const directMirror = sampleRegionRgb(directBluePx, W, H, 0.16, 0.3, 0.4, 0.7);
        const directWall = sampleRegionRgb(directBluePx, W, H, 0.6, 0.3, 0.84, 0.7);
        expect(directMirror.b, `${mode} direct updateMaterialParams mirror blue`).toBeGreaterThan(
          0.35,
        );
        expect(
          directMirror.b,
          `${mode} direct updateMaterialParams mirror dominance`,
        ).toBeGreaterThan(directMirror.r + 0.25);
        expect(directWall.b, `${mode} direct updateMaterialParams wall blue`).toBeGreaterThan(0.35);
        expect(directWall.b, `${mode} direct updateMaterialParams wall dominance`).toBeGreaterThan(
          directWall.r + 0.25,
        );

        // Path B: In-place ensureMaterial update back to GREEN without resetHistory().
        renderer
          .ensureMaterial({
            key: 'emissive-panel',
            baseColor: [0.05, 0.05, 0.05, 1],
            emissive: [0, 3.0, 0],
            roughness: 0.9,
            metallic: 0.0,
          })
          .unwrap();
        const greenPx = renderN(camAway, 24);
        const greenMirror = sampleRegionRgb(greenPx, W, H, 0.16, 0.3, 0.4, 0.7);
        const greenWall = sampleRegionRgb(greenPx, W, H, 0.6, 0.3, 0.84, 0.7);
        expect(greenMirror.g, `${mode} ensureMaterial green mirror`).toBeGreaterThan(0.35);
        expect(greenMirror.g, `${mode} ensureMaterial green mirror dominance`).toBeGreaterThan(
          greenMirror.b + 0.2,
        );
        expect(greenWall.g, `${mode} ensureMaterial green wall`).toBeGreaterThan(0.35);
        expect(greenWall.g, `${mode} ensureMaterial green wall dominance`).toBeGreaterThan(
          greenWall.b + 0.2,
        );
      }
    } finally {
      dynamicGiRes.value.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 60_000);

  it('prevents stale cross-talk on offscreen move, delete, recreate, and physical atlas slot reuse under tight deferred capture budget', () => {
    const W = 96;
    const H = 64;
    const session = openNativeRayQuerySession({ width: W, height: H, directOutput: false });
    if (!session) return;
    const { renderer, kernel } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const dynamicGiRes = createDynamicGiKernelFeature(kernel.assets, {
      historyPool,
      lightingMode: 'surface-cache',
      giEnabled: true,
      reflectionsEnabled: true,
      giIntensity: 1.4,
      reflectionsIntensity: 1.0,
      raysPerProbe: 4,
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
    renderer.registerFeature(dynamicGiRes.value.feature).unwrap();

    try {
      renderer.ensureMesh({ key: 'wall-half', ...createStaticBoxMesh(0.95, 1.8, 0.15) }).unwrap();
      renderer.ensureMesh({ key: 'panel', ...createStaticBoxMesh(3.5, 2.4, 0.15) }).unwrap();
      renderer
        .ensureMaterial({
          key: 'mirror',
          baseColor: [0.95, 0.95, 0.95, 1],
          roughness: 0.05,
          metallic: 1.0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'diffuse',
          baseColor: [0.92, 0.92, 0.92, 1],
          roughness: 0.92,
          metallic: 0.0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'red-panel',
          baseColor: [0.05, 0.05, 0.05, 1],
          emissive: [3.0, 0, 0],
          roughness: 0.9,
          metallic: 0.0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'blue-panel',
          baseColor: [0.05, 0.05, 0.05, 1],
          emissive: [0, 0.1, 3.0],
          roughness: 0.9,
          metallic: 0.0,
        })
        .unwrap();

      const camAway = makeCamera(W, H, [0, 1.2, 2.0], [0, 1.2, -2.4]);
      const staticWalls = [
        {
          entityId: 1,
          meshKey: 'wall-half',
          materialKey: 'mirror',
          worldMatrix: translationMat4(-1.05, 1.2, -2.4),
        },
        {
          entityId: 2,
          meshKey: 'wall-half',
          materialKey: 'diffuse',
          worldMatrix: translationMat4(1.05, 1.2, -2.4),
        },
      ];
      const renderObjects = (
        objs: ReadonlyArray<{
          readonly entityId: number;
          readonly meshKey: string;
          readonly materialKey: string;
          readonly worldMatrix: Float32Array;
        }>,
        n: number,
      ) => {
        let px = new Uint8Array(0);
        for (let f = 0; f < n; f++) {
          px = new Uint8Array(
            renderer
              .renderWitnessFrame({
                width: W,
                height: H,
                camera: camAway,
                objects: objs,
                lights: [],
                ambientColor: [0, 0, 0] as const,
                mrtGBuffer: true,
              })
              .unwrap().image.pixels,
          );
          historyPool.advanceFrame();
        }
        return px;
      };

      // 1. Capture RED offscreen panel (entityId 3) cleanly into persistent atlas pages.
      const redObjs = [
        ...staticWalls,
        {
          entityId: 3,
          meshKey: 'panel',
          materialKey: 'red-panel',
          worldMatrix: translationMat4(0, 1.2, 3.0),
        },
      ];
      const redPx = renderObjects(redObjs, 8);
      const redMirror = sampleRegionRgb(redPx, W, H, 0.16, 0.3, 0.4, 0.7);
      expect(redMirror.r).toBeGreaterThan(0.35);

      // 2. Move panel far out of sight -> mirror & wall extinguish cleanly (clear background r ~ 0.072).
      dynamicGiRes.value.resetHistory();
      const movedPx = renderObjects(
        [
          ...staticWalls,
          {
            entityId: 3,
            meshKey: 'panel',
            materialKey: 'red-panel',
            worldMatrix: translationMat4(60, 1.2, 3.0),
          },
        ],
        4,
      );
      const movedMirror = sampleRegionRgb(movedPx, W, H, 0.16, 0.3, 0.4, 0.7);
      const movedWall = sampleRegionRgb(movedPx, W, H, 0.6, 0.3, 0.84, 0.7);
      expect(movedMirror.r).toBeLessThan(0.12);
      expect(movedWall.r).toBeLessThan(0.12);

      // 3. Re-establish RED panel in its physical atlas slot, then delete it and recreate a NEW
      //    BLUE panel (entityId 4) reusing the freed physical atlas slot while capture budget is
      //    throttled to 1 page/frame so the facing (-Z) card is DEFERRED on frames 1..3!
      renderObjects(redObjs, 8);
      dynamicGiRes.value.setParams({ surfaceCacheMaxCapturesPerFrame: 1 });
      renderObjects(staticWalls, 2);
      dynamicGiRes.value.resetHistory();

      const blueObjs = [
        ...staticWalls,
        {
          entityId: 4,
          meshKey: 'panel',
          materialKey: 'blue-panel',
          worldMatrix: translationMat4(0, 1.2, 3.0),
        },
      ];
      // Frame 1 & Frame 2: facing (-Z) card is still uncaptured -> MUST NOT sample stale RED!
      const deferredPx = renderObjects(blueObjs, 2);
      const deferredMirror = sampleRegionRgb(deferredPx, W, H, 0.16, 0.3, 0.4, 0.7);
      const deferredWall = sampleRegionRgb(deferredPx, W, H, 0.6, 0.3, 0.84, 0.7);
      expect(deferredMirror.b, 'deferred mirror must not flash stale red').toBeGreaterThan(
        deferredMirror.r + 0.25,
      );
      expect(deferredWall.b, 'deferred wall must not flash stale red').toBeGreaterThan(
        deferredWall.r + 0.2,
      );

      // Finish remaining deferred captures (all 6 cards captured into reused slots) -> pure BLUE!
      const settledPx = renderObjects(blueObjs, 10);
      const settledMirror = sampleRegionRgb(settledPx, W, H, 0.16, 0.3, 0.4, 0.7);
      const settledWall = sampleRegionRgb(settledPx, W, H, 0.6, 0.3, 0.84, 0.7);
      expect(settledMirror.b).toBeGreaterThan(0.35);
      expect(settledMirror.b).toBeGreaterThan(settledMirror.r + 0.25);
      expect(settledWall.b).toBeGreaterThan(0.35);
      expect(settledWall.b).toBeGreaterThan(settledWall.r + 0.25);
    } finally {
      dynamicGiRes.value.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 60_000);

  it('respects visible=false and camera.cullMask on offscreen panels across all three lighting modes', () => {
    const W = 96;
    const H = 64;
    const session = openNativeRayQuerySession({ width: W, height: H, directOutput: false });
    if (!session) return;
    const { renderer, kernel } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const dynamicGiRes = createDynamicGiKernelFeature(kernel.assets, {
      historyPool,
      lightingMode: 'surface-cache',
      giEnabled: true,
      reflectionsEnabled: true,
      giIntensity: 1.4,
      reflectionsIntensity: 1.0,
      raysPerProbe: 4,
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
    renderer.registerFeature(dynamicGiRes.value.feature).unwrap();

    try {
      renderer.ensureMesh({ key: 'wall-half', ...createStaticBoxMesh(0.95, 1.8, 0.15) }).unwrap();
      renderer.ensureMesh({ key: 'panel', ...createStaticBoxMesh(3.5, 2.4, 0.15) }).unwrap();
      renderer
        .ensureMaterial({
          key: 'mirror',
          baseColor: [0.95, 0.95, 0.95, 1],
          roughness: 0.05,
          metallic: 1.0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'diffuse',
          baseColor: [0.92, 0.92, 0.92, 1],
          roughness: 0.92,
          metallic: 0.0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'red-panel',
          baseColor: [0.05, 0.05, 0.05, 1],
          emissive: [3.0, 0, 0],
          roughness: 0.9,
          metallic: 0.0,
        })
        .unwrap();

      const renderCase = (cullMask: number, panelVisible: boolean, n: number) => {
        const cam = makeCamera(W, H, [0, 1.2, 2.0], [0, 1.2, -2.4], cullMask);
        let px = new Uint8Array(0);
        for (let f = 0; f < n; f++) {
          px = new Uint8Array(
            renderer
              .renderWitnessFrame({
                width: W,
                height: H,
                camera: cam,
                objects: [
                  {
                    entityId: 1,
                    meshKey: 'wall-half',
                    materialKey: 'mirror',
                    worldMatrix: translationMat4(-1.05, 1.2, -2.4),
                    layerMask: 1 << 0,
                  },
                  {
                    entityId: 2,
                    meshKey: 'wall-half',
                    materialKey: 'diffuse',
                    worldMatrix: translationMat4(1.05, 1.2, -2.4),
                    layerMask: 1 << 0,
                  },
                  {
                    entityId: 3,
                    meshKey: 'panel',
                    materialKey: 'red-panel',
                    worldMatrix: translationMat4(0, 1.2, 3.0),
                    visible: panelVisible,
                    layerMask: 1 << 1,
                  },
                ],
                lights: [],
                ambientColor: [0, 0, 0] as const,
                mrtGBuffer: true,
              })
              .unwrap().image.pixels,
          );
          historyPool.advanceFrame();
        }
        return px;
      };

      const modes: readonly LightingMode[] = [
        'surface-cache',
        'hit-lighting-for-reflections',
        'hit-lighting',
      ];
      for (const mode of modes) {
        dynamicGiRes.value.setParams({ lightingMode: mode });
        dynamicGiRes.value.resetHistory();

        const visPx = renderCase(0xffff_ffff, true, 8);
        expect(
          sampleRegionRgb(visPx, W, H, 0.16, 0.3, 0.4, 0.7).r,
          `${mode} visible mirror`,
        ).toBeGreaterThan(0.35);

        dynamicGiRes.value.resetHistory();
        const hiddenPx = renderCase(0xffff_ffff, false, 4);
        expect(
          sampleRegionRgb(hiddenPx, W, H, 0.16, 0.3, 0.4, 0.7).r,
          `${mode} visible=false mirror`,
        ).toBeLessThan(0.12);
        expect(
          sampleRegionRgb(hiddenPx, W, H, 0.6, 0.3, 0.84, 0.7).r,
          `${mode} visible=false wall`,
        ).toBeLessThan(0.12);

        dynamicGiRes.value.resetHistory();
        const maskedPx = renderCase(1 << 0, true, 4);
        expect(
          sampleRegionRgb(maskedPx, W, H, 0.16, 0.3, 0.4, 0.7).r,
          `${mode} cullMask excluded mirror`,
        ).toBeLessThan(0.12);
        expect(
          sampleRegionRgb(maskedPx, W, H, 0.6, 0.3, 0.84, 0.7).r,
          `${mode} cullMask excluded wall`,
        ).toBeLessThan(0.12);

        dynamicGiRes.value.resetHistory();
        const restoredPx = renderCase(0xffff_ffff, true, 8);
        expect(
          sampleRegionRgb(restoredPx, W, H, 0.16, 0.3, 0.4, 0.7).r,
          `${mode} restored mirror`,
        ).toBeGreaterThan(0.35);
      }
    } finally {
      dynamicGiRes.value.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 60_000);

  it('updates dynamic custom evaluate_surface extraParams offscreen across surface-cache and hit-lighting-for-reflections while preserving pure hit-lighting boundary', () => {
    const W = 96;
    const H = 64;
    const session = openNativeRayQuerySession({ width: W, height: H, directOutput: false });
    if (!session) return;
    const { renderer, kernel } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const dynamicGiRes = createDynamicGiKernelFeature(kernel.assets, {
      historyPool,
      lightingMode: 'surface-cache',
      giEnabled: true,
      reflectionsEnabled: true,
      giIntensity: 1.4,
      reflectionsIntensity: 1.0,
      raysPerProbe: 4,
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
    renderer.registerFeature(dynamicGiRes.value.feature).unwrap();

    try {
      renderer.ensureMesh({ key: 'wall-half', ...createStaticBoxMesh(0.95, 1.8, 0.15) }).unwrap();
      renderer.ensureMesh({ key: 'panel', ...createStaticBoxMesh(3.5, 2.4, 0.15) }).unwrap();
      renderer
        .ensureMaterial({
          key: 'mirror',
          baseColor: [0.95, 0.95, 0.95, 1],
          roughness: 0.05,
          metallic: 1.0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'diffuse',
          baseColor: [0.92, 0.92, 0.92, 1],
          roughness: 0.92,
          metallic: 0.0,
        })
        .unwrap();

      const customFsHook = `
        base = vec3<f32>(0.05, 0.05, 0.05);
        emissive = u_mat.extra[0].rgb;
      `;
      expect(
        renderer.registerCustomShader(
          'custom-dyn-main',
          buildKernel4BglCustomSurfaceWgsl({
            skinned: false,
            extraVec4Count: 1,
            fsSurfaceWgsl: customFsHook,
          }),
        ).ok,
      ).toBe(true);
      expect(
        renderer.registerCustomShader(
          'custom-dyn-card',
          buildKernel4BglCustomCardCaptureWgsl({
            skinned: false,
            extraVec4Count: 1,
            fsSurfaceWgsl: customFsHook,
          }),
          {
            colorFormats: ['rgba8unorm', 'rgba8unorm', 'rgba16float'],
            colorTargets: [
              { format: 'rgba8unorm', blendMode: 'none' },
              { format: 'rgba8unorm', blendMode: 'none' },
              { format: 'rgba16float', blendMode: 'none' },
            ],
            depthStencil: {
              format: 'depth32float',
              depthWriteEnabled: true,
              depthCompare: 'greater',
            },
            sampleCount: 1,
          },
        ).ok,
      ).toBe(true);

      renderer
        .ensureMaterial({
          key: 'custom-panel',
          baseColor: [0.05, 0.05, 0.05, 1],
          emissive: [0, 0, 0],
          roughness: 0.9,
          metallic: 0.0,
          customShaderKey: 'custom-dyn-main',
          customCardCaptureShaderKey: 'custom-dyn-card',
          extraParams: new Float32Array([0, 4, 0, 1]),
        })
        .unwrap();

      const camAway = makeCamera(W, H, [0, 1.2, 2.0], [0, 1.2, -2.4]);
      const renderN = (n: number) => {
        let px = new Uint8Array(0);
        for (let f = 0; f < n; f++) {
          px = new Uint8Array(
            renderer
              .renderWitnessFrame({
                width: W,
                height: H,
                camera: camAway,
                objects: [
                  {
                    entityId: 1,
                    meshKey: 'wall-half',
                    materialKey: 'mirror',
                    worldMatrix: translationMat4(-1.05, 1.2, -2.4),
                  },
                  {
                    entityId: 2,
                    meshKey: 'wall-half',
                    materialKey: 'diffuse',
                    worldMatrix: translationMat4(1.05, 1.2, -2.4),
                  },
                  {
                    entityId: 3,
                    meshKey: 'panel',
                    materialKey: 'custom-panel',
                    worldMatrix: translationMat4(0, 1.2, 3.0),
                  },
                ],
                lights: [],
                ambientColor: [0, 0, 0] as const,
                mrtGBuffer: true,
              })
              .unwrap().image.pixels,
          );
          historyPool.advanceFrame();
        }
        return px;
      };

      // 1. surface-cache: GREEN in BOTH mirror & diffuse wall.
      dynamicGiRes.value.setParams({ lightingMode: 'surface-cache' });
      dynamicGiRes.value.resetHistory();
      const scGreenPx = renderN(8);
      const scGreenMirror = sampleRegionRgb(scGreenPx, W, H, 0.16, 0.3, 0.4, 0.7);
      const scGreenWall = sampleRegionRgb(scGreenPx, W, H, 0.6, 0.3, 0.84, 0.7);
      expect(scGreenMirror.g).toBeGreaterThan(0.45);
      expect(scGreenWall.g).toBeGreaterThan(0.45);

      // 2. hit-lighting-for-reflections: custom evaluate_surface uses captured Surface Cache
      //    in glossy mirror reflection as well as diffuse GI (matches surface-cache intensity!).
      dynamicGiRes.value.setParams({ lightingMode: 'hit-lighting-for-reflections' });
      dynamicGiRes.value.resetHistory();
      const hlrGreenPx = renderN(8);
      const hlrGreenMirror = sampleRegionRgb(hlrGreenPx, W, H, 0.16, 0.3, 0.4, 0.7);
      const hlrGreenWall = sampleRegionRgb(hlrGreenPx, W, H, 0.6, 0.3, 0.84, 0.7);
      expect(hlrGreenMirror.g, 'hit-lighting-for-reflections custom mirror green').toBeGreaterThan(
        0.45,
      );
      expect(hlrGreenWall.g, 'hit-lighting-for-reflections custom wall green').toBeGreaterThan(
        0.45,
      );

      // 3. Dynamic in-place updateMaterialExtraParams GREEN -> RED while offscreen!
      expect(
        renderer.updateMaterialExtraParams('custom-panel', new Float32Array([4, 0, 0, 1])),
      ).toBe(true);
      dynamicGiRes.value.resetHistory();
      const hlrRedPx = renderN(8);
      const hlrRedMirror = sampleRegionRgb(hlrRedPx, W, H, 0.16, 0.3, 0.4, 0.7);
      const hlrRedWall = sampleRegionRgb(hlrRedPx, W, H, 0.6, 0.3, 0.84, 0.7);
      expect(hlrRedMirror.r, 'hit-lighting-for-reflections custom mirror red').toBeGreaterThan(
        0.45,
      );
      expect(hlrRedMirror.r).toBeGreaterThan(hlrRedMirror.g + 0.3);
      expect(hlrRedWall.r, 'hit-lighting-for-reflections custom wall red').toBeGreaterThan(0.45);
      expect(hlrRedWall.r).toBeGreaterThan(hlrRedWall.g + 0.3);

      // 4. Pure hit-lighting: custom evaluate_surface is intentionally unsupported (no SBT hit shaders).
      dynamicGiRes.value.setParams({ lightingMode: 'hit-lighting' });
      dynamicGiRes.value.resetHistory();
      const hlPx = renderN(6);
      const hlMirror = sampleRegionRgb(hlPx, W, H, 0.16, 0.3, 0.4, 0.7);
      const hlWall = sampleRegionRgb(hlPx, W, H, 0.6, 0.3, 0.84, 0.7);
      expect(hlMirror.r).toBeLessThan(0.15);
      expect(hlWall.r).toBeLessThan(hlrRedWall.r * 0.35);
    } finally {
      dynamicGiRes.value.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 60_000);
});
