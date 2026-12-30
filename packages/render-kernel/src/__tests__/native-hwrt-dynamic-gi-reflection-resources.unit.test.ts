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
    boundsMin: [-hx, -hy, -hz] as const,
    boundsMax: [hx, hy, hz] as const,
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
) {
  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  const viewProj = new Float32Array(16);
  kernelMat4LookAt(eye, target, [0, 1, 0], view);
  kernelMat4Perspective(Math.PI / 3, width / height, 0.1, 60.0, proj);
  kernelMat4Multiply(proj, view, viewProj);
  return {
    position: eye,
    view,
    proj,
    viewProj,
    unjitteredViewProj: viewProj,
    near: 0.1,
    far: 60.0,
  };
}

function sampleRegionRgb(
  rgba: Uint8Array,
  w: number,
  h: number,
  u0: number,
  v0: number,
  u1: number,
  v1: number,
): { readonly r: number; readonly g: number; readonly b: number } {
  const x0 = Math.max(0, Math.floor(u0 * w));
  const x1 = Math.min(w, Math.ceil(u1 * w));
  const y0 = Math.max(0, Math.floor(v0 * h));
  const y1 = Math.min(h, Math.ceil(v1 * h));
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
  const inv = n > 0 ? 1 / n : 0;
  return { r: r * inv, g: g * inv, b: b * inv };
}

function setupMirrorAndDiffuseRoom(
  renderer: NonNullable<ReturnType<typeof openNativeRayQuerySession>>['renderer'],
) {
  renderer.ensureMesh({ key: 'panel', ...createBoxMesh(6.0, 3.5, 0.1) }).unwrap();
  renderer.ensureMesh({ key: 'wall', ...createBoxMesh(2.0, 2.0, 0.1) }).unwrap();
  renderer.ensureMesh({ key: 'floor', ...createBoxMesh(6.0, 0.1, 6.0) }).unwrap();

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
      key: 'mat-diffuse',
      baseColor: [0.85, 0.85, 0.85, 1],
      roughness: 0.92,
      metallic: 0.0,
      emissive: [0, 0, 0],
    })
    .unwrap();
  renderer
    .ensureMaterial({
      key: 'mat-emissive-red',
      baseColor: [0.05, 0.0, 0.0, 1],
      roughness: 0.9,
      metallic: 0.0,
      emissive: [2.2, 0.0, 0.0],
    })
    .unwrap();
  renderer
    .ensureMaterial({
      key: 'mat-emissive-blue',
      baseColor: [0.0, 0.02, 0.08, 1],
      roughness: 0.9,
      metallic: 0.0,
      emissive: [0.0, 0.15, 2.4],
    })
    .unwrap();
}

function makeRoomFrame(width: number, height: number, emissiveMatKey: string, panelEntityId = 3) {
  // Camera at (0, 0.3, 3.2) looks toward -Z at two side-by-side panels at z = -1.6:
  //   Left  (x = -1.65): pure mirror reflecting the large emissive wall behind the camera (z = +5.0)
  //   Right (x = +1.65): matte diffuse white wall illuminated only by GI bounce from the emissive wall
  return {
    width,
    height,
    camera: makeCamera(width, height, [0, 0.3, 3.2], [0, 0.3, -1.6]),
    objects: [
      {
        entityId: 1,
        meshKey: 'wall',
        materialKey: 'mat-mirror',
        worldMatrix: translationMat4(-1.65, 0.3, -1.6),
      },
      {
        entityId: 2,
        meshKey: 'wall',
        materialKey: 'mat-diffuse',
        worldMatrix: translationMat4(1.65, 0.3, -1.6),
      },
      {
        entityId: panelEntityId,
        meshKey: 'panel',
        materialKey: emissiveMatKey,
        worldMatrix: translationMat4(0, 0.3, 5.2),
      },
      {
        entityId: 4,
        meshKey: 'floor',
        materialKey: 'mat-diffuse',
        worldMatrix: translationMat4(0, -1.8, 1.5),
      },
    ],
    lights: [
      {
        kind: 'directional' as const,
        direction: [0, -1, 0] as readonly [number, number, number],
        color: [0, 0, 0] as readonly [number, number, number],
        intensity: 0,
      },
    ],
    ambientColor: [0, 0, 0] as const,
    mrtGBuffer: true,
  };
}

describe('Native HWRT DynamicGi reflections-off resource lifecycle & history isolation', () => {
  it('clears reflection history across off -> scene swap -> re-enable without resetHistory() and preserves GI continuity', () => {
    const W = 256;
    const H = 144;
    const session = openNativeRayQuerySession({ width: W, height: H, directOutput: false });
    if (!session) return;
    const { renderer, kernel } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const dynamicGiRes = createDynamicGiKernelFeature(kernel.assets, {
      historyPool,
      reflectionsEnabled: true,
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
      setupMirrorAndDiffuseRoom(renderer);
      const redFrame = makeRoomFrame(W, H, 'mat-emissive-red', 3);
      const blueFrame = makeRoomFrame(W, H, 'mat-emissive-blue', 5);

      // Phase 1: Warm up reflections + GI with RED emissive panel behind camera.
      for (let i = 0; i < 14; i++) {
        expect(renderer.renderFrame(redFrame).ok).toBe(true);
        historyPool.advanceFrame();
      }
      const redPixels = new Uint8Array(renderer.renderWitnessFrame(redFrame).unwrap().image.pixels);
      historyPool.advanceFrame();
      const redMirror = sampleRegionRgb(redPixels, W, H, 0.16, 0.35, 0.38, 0.65);
      const redWall = sampleRegionRgb(redPixels, W, H, 0.62, 0.35, 0.84, 0.65);
      expect(redMirror.r).toBeGreaterThan(0.2);
      expect(redMirror.r).toBeGreaterThan(redMirror.b * 3.0);
      expect(redWall.r).toBeGreaterThan(0.2);
      expect(redWall.r).toBeGreaterThan(redWall.b * 3.0);

      // Phase 2: Turn reflections OFF (keep GI ON), swap panel to BLUE, NO resetHistory().
      dynamicGi.setParams({ reflectionsEnabled: false });
      for (let i = 0; i < 28; i++) {
        expect(renderer.renderFrame(blueFrame).ok).toBe(true);
        historyPool.advanceFrame();
      }
      const offPixels = new Uint8Array(
        renderer.renderWitnessFrame(blueFrame).unwrap().image.pixels,
      );
      historyPool.advanceFrame();
      const offMirror = sampleRegionRgb(offPixels, W, H, 0.16, 0.35, 0.38, 0.65);
      const offWall = sampleRegionRgb(offPixels, W, H, 0.62, 0.35, 0.84, 0.65);
      // P0-03: With reflections off and GI on, Screen Probe Rough Specular keeps the
      // metallic mirror lit with the live BLUE scene (zero stale RED history) while diffuse wall GI is blue.
      expect(offMirror.b).toBeGreaterThan(0.25);
      expect(offMirror.b).toBeGreaterThan(offMirror.r * 2.0);
      expect(offWall.b).toBeGreaterThan(0.25);
      expect(offWall.b).toBeGreaterThan(offWall.r * 2.0);

      // Phase 3: Re-enable reflections WITHOUT resetHistory().
      // On the VERY FIRST re-enabled frame, mirror must reflect BLUE (zero stale RED history),
      // and diffuse wall GI must remain continuous (no black reset flash).
      dynamicGi.setParams({ reflectionsEnabled: true });
      const firstReenablePixels = new Uint8Array(
        renderer.renderWitnessFrame(blueFrame).unwrap().image.pixels,
      );
      historyPool.advanceFrame();
      const reMirror = sampleRegionRgb(firstReenablePixels, W, H, 0.16, 0.35, 0.38, 0.65);
      const reWall = sampleRegionRgb(firstReenablePixels, W, H, 0.62, 0.35, 0.84, 0.65);

      expect(reMirror.b).toBeGreaterThan(0.3);
      expect(reMirror.b).toBeGreaterThan(reMirror.r * 2.2);
      expect(reWall.b).toBeGreaterThan(offWall.b * 0.75);
      expect(reWall.b).toBeGreaterThan(reWall.r * 2.0);
    } finally {
      dynamicGi.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 30_000);

  it('skips reflection passes and GPU allocations on cold start with reflectionsEnabled=false while preserving GI parity', () => {
    const W = 640;
    const H = 360;

    const runMode = (mode: 'all-on' | 'gi-only' | 'all-off') => {
      const session = openNativeRayQuerySession({ width: W, height: H, directOutput: false });
      if (!session) return undefined;
      const { renderer, kernel } = session;
      const historyPool = new TemporalHistoryPool(kernel.assets);
      const dynamicGiRes = createDynamicGiKernelFeature(kernel.assets, {
        historyPool,
        mode: mode === 'all-off' ? 'off' : 'screen-probe',
        reflectionsEnabled: mode === 'all-on',
        skyColor: [0, 0, 0],
        skyIntensity: 0,
        surfaceCacheAtlasSize: 512,
        surfaceCacheMaxCapturesPerFrame: 64,
      });
      expect(dynamicGiRes.ok).toBe(true);
      if (!dynamicGiRes.ok) {
        session.dispose();
        return undefined;
      }
      const dynamicGi = dynamicGiRes.value;
      renderer.registerFeature(dynamicGi.feature).unwrap();
      try {
        setupMirrorAndDiffuseRoom(renderer);
        const frame = makeRoomFrame(W, H, 'mat-emissive-blue');
        for (let i = 0; i < 12; i++) {
          expect(renderer.renderFrame(frame).ok).toBe(true);
          historyPool.advanceFrame();
        }
        const witness = renderer.renderWitnessFrame(frame).unwrap();
        historyPool.advanceFrame();
        const passes = [...renderer.getExecutedPassNames()];
        const stats = kernel.getThreadStats().unwrap();
        const wall = sampleRegionRgb(
          new Uint8Array(witness.image.pixels),
          W,
          H,
          0.62,
          0.35,
          0.84,
          0.65,
        );
        const hasReflHist = historyPool.peek('dynamic-gi.refl-history') !== undefined;
        const hasReflMeta = historyPool.peek('dynamic-gi.refl-meta-history') !== undefined;
        const hasRoughSpec = historyPool.peek('dynamic-gi.rough-spec-history') !== undefined;
        return {
          passes,
          gpuMemoryBytes: stats.gpuMemoryBytes,
          poolMemoryBytes: stats.poolMemoryBytes,
          slotCount: historyPool.slotCount,
          hasReflHist,
          hasReflMeta,
          hasRoughSpec,
          wall,
        };
      } finally {
        dynamicGi.dispose();
        historyPool.dispose();
        session.dispose();
      }
    };

    const allOn = runMode('all-on');
    if (!allOn) return;
    const giOnly = runMode('gi-only');
    const allOff = runMode('all-off');
    if (!giOnly || !allOff) return;

    // 1. No dedicated reflection passes executed in gi-only; sp-oct-mip remains active for Rough Specular GI.
    expect(giOnly.passes.some((p) => p.includes('.refl-'))).toBe(false);
    expect(giOnly.passes.some((p) => p.includes('.sp-oct-mip'))).toBe(true);
    expect(allOn.passes.some((p) => p.includes('.refl-trace'))).toBe(true);

    // 2. Dedicated reflection history slots stay unallocated in gi-only; rough-spec-history belongs to GI.
    expect(allOn.hasReflHist).toBe(true);
    expect(allOn.hasReflMeta).toBe(true);
    expect(allOn.hasRoughSpec).toBe(true);
    expect(giOnly.hasReflHist).toBe(false);
    expect(giOnly.hasReflMeta).toBe(false);
    expect(giOnly.hasRoughSpec).toBe(true);
    expect(giOnly.slotCount).toBe(allOn.slotCount - 2);

    // 3. Actual GPU memory drops substantially on cold start with reflections off (>= 12 MiB at 640x360).
    const savedBytes = allOn.gpuMemoryBytes - giOnly.gpuMemoryBytes;
    expect(savedBytes).toBeGreaterThanOrEqual(12 * 1024 * 1024);

    // 4. GI diffuse lighting parity between gi-only and all-on (both much brighter than all-off).
    expect(giOnly.wall.b).toBeGreaterThan(allOff.wall.b + 0.1);
    expect(Math.abs(giOnly.wall.b - allOn.wall.b)).toBeLessThan(0.03);
  }, 30_000);

  it('reclaims reflection resources after hot-off submission, survives onFrameDiscarded, resizes while off, and survives repeated toggles without leaking', () => {
    const W0 = 640;
    const H0 = 360;
    const W1 = 768;
    const H1 = 432;
    const session = openNativeRayQuerySession({ width: W0, height: H0, directOutput: false });
    if (!session) return;
    const { renderer, kernel } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const dynamicGiRes = createDynamicGiKernelFeature(kernel.assets, {
      historyPool,
      reflectionsEnabled: true,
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
      setupMirrorAndDiffuseRoom(renderer);
      const frame0 = makeRoomFrame(W0, H0, 'mat-emissive-blue');

      // 1. Steady all-on at 640x360.
      for (let i = 0; i < 10; i++) {
        expect(renderer.renderFrame(frame0).ok).toBe(true);
        historyPool.advanceFrame();
      }
      const memAllOn = kernel.getThreadStats().unwrap().gpuMemoryBytes;
      expect(historyPool.peek('dynamic-gi.refl-history')).toBeDefined();
      expect(historyPool.peek('dynamic-gi.refl-meta-history')).toBeDefined();
      expect(historyPool.peek('dynamic-gi.rough-spec-history')).toBeDefined();

      // 2. Hot-off + simulated discarded frame before submit: must NOT crash or prematurely release.
      dynamicGi.setParams({ reflectionsEnabled: false });
      dynamicGi.feature.onFrameDiscarded?.();
      historyPool.discardPendingFrame();
      expect(historyPool.peek('dynamic-gi.refl-history')).toBeDefined();

      // 3. Submit 12 hot-off frames (covers post-submit release + 8-frame transient pool TTL).
      for (let i = 0; i < 12; i++) {
        expect(renderer.renderFrame(frame0).ok).toBe(true);
        historyPool.advanceFrame();
      }
      expect(historyPool.peek('dynamic-gi.refl-history')).toBeUndefined();
      expect(historyPool.peek('dynamic-gi.refl-meta-history')).toBeUndefined();
      expect(historyPool.peek('dynamic-gi.rough-spec-history')).toBeDefined();
      const memHotOff = kernel.getThreadStats().unwrap().gpuMemoryBytes;
      expect(memAllOn - memHotOff).toBeGreaterThanOrEqual(12 * 1024 * 1024);

      // 4. Resize while reflections are OFF (640x360 -> 768x432): dedicated reflection slots stay unallocated.
      const frame1 = makeRoomFrame(W1, H1, 'mat-emissive-blue');
      for (let i = 0; i < 6; i++) {
        expect(renderer.renderFrame(frame1).ok).toBe(true);
        historyPool.advanceFrame();
      }
      expect(historyPool.peek('dynamic-gi.refl-history')).toBeUndefined();
      expect(historyPool.peek('dynamic-gi.refl-meta-history')).toBeUndefined();
      expect(historyPool.peek('dynamic-gi.rough-spec-history')).toBeDefined();

      // 5. Re-enable at new resolution 768x432 and verify clean reflection output + dimensions.
      dynamicGi.setParams({ reflectionsEnabled: true });
      for (let i = 0; i < 6; i++) {
        expect(renderer.renderFrame(frame1).ok).toBe(true);
        historyPool.advanceFrame();
      }
      const reflSlot = historyPool.peek('dynamic-gi.refl-history');
      expect(reflSlot).toBeDefined();
      expect(reflSlot?.width).toBe(W1);
      expect(reflSlot?.height).toBe(H1);
      const memOnResized1 = kernel.getThreadStats().unwrap().gpuMemoryBytes;

      // 6. Repeated toggles (off -> on -> off -> on): no leak, clean reflection on final enable.
      for (let cycle = 0; cycle < 2; cycle++) {
        dynamicGi.setParams({ reflectionsEnabled: false });
        for (let i = 0; i < 12; i++) {
          expect(renderer.renderFrame(frame1).ok).toBe(true);
          historyPool.advanceFrame();
        }
        expect(historyPool.peek('dynamic-gi.refl-history')).toBeUndefined();
        dynamicGi.setParams({ reflectionsEnabled: true });
        for (let i = 0; i < 6; i++) {
          expect(renderer.renderFrame(frame1).ok).toBe(true);
          historyPool.advanceFrame();
        }
      }
      const memOnResized2 = kernel.getThreadStats().unwrap().gpuMemoryBytes;
      expect(Math.abs(memOnResized2 - memOnResized1)).toBeLessThan(2 * 1024 * 1024);

      const finalPixels = new Uint8Array(renderer.renderWitnessFrame(frame1).unwrap().image.pixels);
      historyPool.advanceFrame();
      const finalMirror = sampleRegionRgb(finalPixels, W1, H1, 0.16, 0.35, 0.38, 0.65);
      expect(finalMirror.b).toBeGreaterThan(0.3);
      expect(finalMirror.b).toBeGreaterThan(finalMirror.r * 2.2);
    } finally {
      dynamicGi.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 30_000);
});
