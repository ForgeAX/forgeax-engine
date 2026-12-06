import { describe, expect, it } from 'vitest';
import {
  createNativeStandardSceneRenderer,
  isNativeRenderKernelAvailable,
} from '../desktop/index.js';
import { TemporalHistoryPool } from '../graph/temporal-history.js';
import { createLumenHwrtKernelFeature } from '../pipeline/features/lumen-hwrt-feature.js';
import {
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshChannels,
} from '../pipeline/math.js';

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

function translationMatrix(tx: number, ty: number, tz: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, tx, ty, tz, 1]);
}

describe('Native RenderKernel Lumen HWRT GI & Reflections end-to-end', () => {
  it('executes all 5 LumenHwrtKernelFeature passes on real GPU and adds indirect bounce luminance', () => {
    if (!isNativeRenderKernelAvailable()) {
      return;
    }
    const sessionRes = createNativeStandardSceneRenderer({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      shadowMapSize: 512,
    });
    if (!sessionRes.ok) return;
    const { kernel, renderer } = sessionRes.value;
    try {
      const capsRes = kernel.getThreadStats();
      expect(capsRes.ok).toBe(true);
      if (!capsRes.ok || !capsRes.value.rayQuery) {
        return;
      }

      const historyPool = new TemporalHistoryPool(kernel.assets);
      const lumenRes = createLumenHwrtKernelFeature(kernel.assets, {
        historyPool,
        giEnabled: true,
        reflectionsEnabled: true,
        giIntensity: 1.5,
        reflectionsIntensity: 1.0,
        raysPerProbe: 2,
        maxDistance: 32,
      });
      expect(lumenRes.ok).toBe(true);
      if (!lumenRes.ok) return;
      expect(renderer.registerFeature(lumenRes.value.feature).ok).toBe(true);

      const wallBox = createBoxMesh(0.25, 2.5, 3.0);
      const floorBox = createBoxMesh(3.0, 0.25, 3.0);
      const backBox = createBoxMesh(3.0, 2.5, 0.25);

      renderer.ensureMesh({ key: 'wall', ...wallBox }).unwrap();
      renderer.ensureMesh({ key: 'floor', ...floorBox }).unwrap();
      renderer.ensureMesh({ key: 'back', ...backBox }).unwrap();

      renderer
        .ensureMaterial({
          key: 'red-wall',
          baseColor: [0.95, 0.08, 0.06, 1],
          roughness: 0.85,
          metallic: 0.0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'white-diffuse',
          baseColor: [0.92, 0.92, 0.92, 1],
          roughness: 0.9,
          metallic: 0.0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'glossy-floor',
          baseColor: [0.85, 0.85, 0.88, 1],
          roughness: 0.15,
          metallic: 0.85,
        })
        .unwrap();

      const width = 128;
      const height = 96;
      const view = new Float32Array(16);
      const proj = new Float32Array(16);
      const viewProj = new Float32Array(16);
      kernelMat4LookAt([0, 1.5, 4.5], [0, 1.2, -1.5], [0, 1, 0], view);
      kernelMat4Perspective((55 * Math.PI) / 180, width / height, 0.1, 40, proj);
      kernelMat4Multiply(proj, view, viewProj);

      const objects = [
        {
          entityId: 1,
          meshKey: 'floor',
          materialKey: 'glossy-floor',
          worldMatrix: translationMatrix(0, -0.25, 0),
        },
        {
          entityId: 2,
          meshKey: 'wall',
          materialKey: 'red-wall',
          worldMatrix: translationMatrix(-2.5, 2.25, 0),
        },
        {
          entityId: 3,
          meshKey: 'back',
          materialKey: 'white-diffuse',
          worldMatrix: translationMatrix(0, 2.25, -2.75),
        },
      ];

      // Sun shines from +X toward -X directly onto the red left wall; back wall is grazing/shadowed.
      const lights = [
        {
          id: 1,
          kind: 'directional' as const,
          direction: [-0.95, -0.25, 0.15] as const,
          color: [1.0, 0.96, 0.9] as const,
          intensity: 6.0,
          castShadow: false,
        },
      ];

      const renderAndMeasureCenter = (frameCount: number) => {
        const frame = {
          width,
          height,
          camera: {
            position: [0, 1.5, 4.5] as const,
            view,
            proj,
            viewProj,
          },
          objects,
          lights,
          ambientColor: [0.02, 0.02, 0.02] as const,
          mrtGBuffer: true,
        };
        let pixels = new Uint8Array(0);
        for (let f = 0; f < frameCount; f++) {
          if (f === frameCount - 1) {
            const w = renderer.renderWitnessFrame(frame);
            expect(w.ok).toBe(true);
            if (w.ok) {
              pixels = w.value.image.pixels;
            }
          } else {
            const r = renderer.renderFrame(frame);
            expect(r.ok).toBe(true);
          }
          historyPool.advanceFrame();
        }
        let sr = 0;
        let sg = 0;
        let sb = 0;
        let n = 0;
        // Sample center crop of back white wall (y in [24..56], x in [32..96])
        for (let y = 24; y < 56; y++) {
          for (let x = 32; x < 96; x++) {
            const off = (y * width + x) * 4;
            sr += pixels[off] ?? 0;
            sg += pixels[off + 1] ?? 0;
            sb += pixels[off + 2] ?? 0;
            n++;
          }
        }
        return { r: sr / n, g: sg / n, b: sb / n };
      };

      // 1. Measure with HWRT GI + Reflections OFF
      lumenRes.value.setParams({ giEnabled: false, reflectionsEnabled: false });
      lumenRes.value.resetHistory();
      const offMean = renderAndMeasureCenter(4);

      // 2. Measure with HWRT GI + Reflections ON (8 frames so temporal accumulation + BLAS compaction converge)
      lumenRes.value.setParams({ giEnabled: true, reflectionsEnabled: true });
      lumenRes.value.resetHistory();
      const onMean = renderAndMeasureCenter(8);

      const finalStatsRes = kernel.getThreadStats();
      expect(finalStatsRes.ok).toBe(true);
      if (finalStatsRes.ok) {
        const finalStats = finalStatsRes.value;
        expect(finalStats.rtBlasCount).toBeGreaterThanOrEqual(3);
        expect(finalStats.rtCompactedBlasCount).toBeGreaterThanOrEqual(1);
        expect(finalStats.rtTlasInstanceCount).toBe(3);
        expect(finalStats.rtTriangleCount).toBe(36);
      }

      // Indirect GI + reflections must measurably brighten the shadowed white back wall & add warm red bounce!
      expect(onMean.r).toBeGreaterThan(offMean.r + 3.0);
      expect(onMean.r).toBeGreaterThan(onMean.b);

      lumenRes.value.dispose();
      historyPool.dispose();
    } finally {
      sessionRes.value.dispose();
    }
  });
});
