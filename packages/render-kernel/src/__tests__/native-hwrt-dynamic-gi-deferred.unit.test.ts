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
    boundsMin: [-hx, -hy, -hz] as const,
    boundsMax: [hx, hy, hz] as const,
  };
}

function translationMat4(tx: number, ty: number, tz: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, tx, ty, tz, 1]);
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

function luma(c: { readonly r: number; readonly g: number; readonly b: number }): number {
  return 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
}

function maxByteDiff(a: Uint8Array, b: Uint8Array): number {
  let m = 0;
  for (let i = 0; i < a.length; i += 4) {
    const d = Math.max(
      Math.abs((a[i] ?? 0) - (b[i] ?? 0)),
      Math.abs((a[i + 1] ?? 0) - (b[i + 1] ?? 0)),
      Math.abs((a[i + 2] ?? 0) - (b[i + 2] ?? 0)),
    );
    if (d > m) m = d;
  }
  return m;
}

describe('Native HWRT DynamicGi Deferred GBuffer admission & fallback parity', () => {
  it('executes real HWRT GI & reflections on Full and Compact Deferred, matches Forward bounce, and preserves baseline when GBuffer is absent', () => {
    const W = 256;
    const H = 144;
    const session = openNativeRayQuerySession({ width: W, height: H, directOutput: false });
    if (!session) return;
    const { renderer, kernel } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const dynamicGiRes = createDynamicGiKernelFeature(kernel.assets, {
      name: 'kernel.dynamic-gi',
      historyPool,
      mode: 'screen-probe',
      lightingMode: 'surface-cache',
      reflectionsEnabled: false,
      aoIntensity: 0,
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
          roughness: 0.9,
          metallic: 0.0,
          emissive: [0, 0, 0],
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mat-emissive-red',
          baseColor: [0.05, 0.05, 0.05, 1],
          roughness: 0.9,
          metallic: 0.0,
          emissive: [4.5, 0.12, 0.06],
        })
        .unwrap();

      const view = new Float32Array(16);
      const proj = new Float32Array(16);
      const viewProj = new Float32Array(16);
      kernelMat4LookAt(view, [0, 0.3, 3.2], [0, 0.3, -1.6], [0, 1, 0]);
      kernelMat4Perspective(proj, Math.PI / 3, W / H, 0.1, 60.0);
      kernelMat4Multiply(viewProj, proj, view);
      const camera = {
        position: [0, 0.3, 3.2] as const,
        view,
        proj,
        viewProj,
        near: 0.1,
        far: 60.0,
        exposure: 1.0,
        tonemap: 'aces' as const,
        clearColor: [0.02, 0.02, 0.03, 1.0] as const,
      };
      const objects = [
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
          entityId: 3,
          meshKey: 'panel',
          materialKey: 'mat-emissive-red',
          worldMatrix: translationMat4(0, 0.3, 5.2),
        },
        {
          entityId: 4,
          meshKey: 'floor',
          materialKey: 'mat-diffuse',
          worldMatrix: translationMat4(0, -1.8, 1.5),
        },
      ];
      const lights = [
        {
          kind: 'directional' as const,
          direction: [0, -1, 0] as readonly [number, number, number],
          color: [0, 0, 0] as readonly [number, number, number],
          intensity: 0,
        },
      ];

      const renderSeries = (opts: {
        readonly deferredPath: boolean;
        readonly compactGbuffer?: boolean;
        readonly mrtGBuffer?: boolean;
        readonly giOn: boolean;
        readonly giIntensity: number;
        readonly reflectionsEnabled?: boolean;
        readonly renderScale?: number;
        readonly frames?: number;
      }) => {
        renderer.setFeatureEnabled('kernel.dynamic-gi', opts.giOn);
        dynamicGi.setParams({
          mode: opts.giOn ? 'screen-probe' : 'off',
          giEnabled: opts.giOn,
          giIntensity: opts.giIntensity,
          reflectionsEnabled: opts.reflectionsEnabled ?? false,
        });
        dynamicGi.resetHistory();
        const frameInput = {
          width: W,
          height: H,
          camera,
          objects,
          lights,
          ambientColor: [0, 0, 0] as const,
          skyColor: [0.35, 0.55, 0.9] as const,
          skyIntensity: 0.25,
          deferredPath: opts.deferredPath,
          compactGbuffer: opts.compactGbuffer === true,
          mrtGBuffer: opts.mrtGBuffer ?? !opts.deferredPath,
          ...(opts.renderScale !== undefined ? { renderScale: opts.renderScale } : {}),
        };
        const count = opts.frames ?? 12;
        for (let i = 0; i < count; i++) {
          expect(renderer.renderFrame(frameInput).ok).toBe(true);
          historyPool.advanceFrame();
        }
        const witness = renderer.renderWitnessFrame(frameInput).unwrap();
        historyPool.advanceFrame();
        return {
          pixels: new Uint8Array(witness.image.pixels),
          passes: renderer.getExecutedPassNames().slice(),
        };
      };

      // 1. Forward reference (giIntensity=1 vs giIntensity=0)
      const fwdI1 = renderSeries({ deferredPath: false, giOn: true, giIntensity: 1.0 });
      const fwdI0 = renderSeries({ deferredPath: false, giOn: true, giIntensity: 0.0 });
      expect(fwdI1.passes).toContain('kernel.dynamic-gi.composite');
      expect(fwdI1.passes).not.toContain('kernel.dynamic-gi.deferred-gbuf-unpack');

      // 2. Full Deferred (rg32uint) with giIntensity=1 vs giIntensity=0
      const defI1 = renderSeries({ deferredPath: true, giOn: true, giIntensity: 1.0 });
      const defI0 = renderSeries({ deferredPath: true, giOn: true, giIntensity: 0.0 });
      expect(defI1.passes).toContain('standard-deferred-lighting');
      expect(defI1.passes).toContain('kernel.dynamic-gi.deferred-gbuf-unpack');
      expect(defI1.passes).toContain('kernel.dynamic-gi.sp-trace-hwrt');
      expect(defI1.passes).toContain('kernel.dynamic-gi.gi-resolve');
      expect(defI1.passes).toContain('kernel.dynamic-gi.composite');

      const fwdWall1 = sampleRegionRgb(fwdI1.pixels, W, H, 0.62, 0.35, 0.84, 0.65);
      const fwdWall0 = sampleRegionRgb(fwdI0.pixels, W, H, 0.62, 0.35, 0.84, 0.65);
      const defWall1 = sampleRegionRgb(defI1.pixels, W, H, 0.62, 0.35, 0.84, 0.65);
      const defWall0 = sampleRegionRgb(defI0.pixels, W, H, 0.62, 0.35, 0.84, 0.65);

      // Off-screen red emissive panel behind camera must bounce strongly onto diffuse wall.
      expect(fwdWall1.r).toBeGreaterThan(0.2);
      expect(defWall1.r).toBeGreaterThan(0.2);
      expect(defWall1.r).toBeGreaterThan(defWall1.b * 2.0);
      expect(luma(defWall1)).toBeGreaterThan(luma(defWall0) + 0.05);
      expect(Math.abs(luma(defWall1) - luma(fwdWall1))).toBeLessThan(0.06);
      expect(Math.abs(luma(defWall0) - luma(fwdWall0))).toBeLessThan(0.03);

      // 3. Compact Deferred (r32uint) + Reflections ON + TemporalUpscaler-style renderScale (2/3)
      const defCompactRefl = renderSeries({
        deferredPath: true,
        compactGbuffer: true,
        giOn: true,
        giIntensity: 1.0,
        reflectionsEnabled: true,
        renderScale: 2 / 3,
      });
      expect(defCompactRefl.passes).toContain('kernel.dynamic-gi.deferred-gbuf-unpack');
      expect(defCompactRefl.passes).toContain('kernel.dynamic-gi.refl-trace-hwrt');
      expect(defCompactRefl.passes).toContain('kernel.dynamic-gi.composite');
      const compactMirror = sampleRegionRgb(defCompactRefl.pixels, W, H, 0.16, 0.35, 0.38, 0.65);
      const compactWall = sampleRegionRgb(defCompactRefl.pixels, W, H, 0.62, 0.35, 0.84, 0.65);
      expect(compactMirror.r).toBeGreaterThan(0.4);
      expect(compactMirror.r).toBeGreaterThan(compactMirror.b * 1.5);
      expect(compactWall.r).toBeGreaterThan(0.2);

      // 4. Non-admitted Forward without MRT GBuffer must emit 0 GI passes and preserve baseline.
      const noGbufOff = renderSeries({
        deferredPath: false,
        mrtGBuffer: false,
        giOn: false,
        giIntensity: 0.0,
        frames: 4,
      });
      const noGbufOn = renderSeries({
        deferredPath: false,
        mrtGBuffer: false,
        giOn: true,
        giIntensity: 1.0,
        frames: 4,
      });
      expect(noGbufOn.passes.some((p) => p.startsWith('kernel.dynamic-gi.'))).toBe(false);
      expect(maxByteDiff(noGbufOff.pixels, noGbufOn.pixels)).toBe(0);
    } finally {
      renderer.unregisterFeature('kernel.dynamic-gi');
      dynamicGi.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 30_000);
});
