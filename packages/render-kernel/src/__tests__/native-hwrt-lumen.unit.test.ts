import { describe, expect, it } from 'vitest';
import type { KernelMeshVertexStreamDesc } from '../contract.js';
import { reinterleaveStandardMeshStreams } from '../desktop/core.js';
import {
  createNativeStandardSceneRenderer,
  isNativeRenderKernelAvailable,
} from '../desktop/index.js';
import { TemporalHistoryPool } from '../graph/temporal-history.js';
import { createLumenHwrtKernelFeature } from '../pipeline/features/lumen-hwrt-feature.js';
import {
  LUMEN_RC_HWRT_SAMPLING_WGSL,
  LUMEN_RT_HELPERS_WGSL,
  LUMEN_SHARED_COMMON_WGSL,
} from '../pipeline/features/lumen-radiance-cache.js';
import {
  WGSL_LUMEN_GI_RESOLVE,
  WGSL_LUMEN_REFL_DENOISE,
  WGSL_LUMEN_REFL_SPATIAL,
  WGSL_LUMEN_REFL_TRACE_V2,
  WGSL_LUMEN_SP_FILTER_OCT,
  WGSL_LUMEN_SP_FILTER_SH,
} from '../pipeline/features/lumen-screen-probe-shaders.js';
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

function buildSoaSplitStreams(vertices: Float32Array): {
  readonly split: Float32Array;
  readonly vCount: number;
  readonly vertexStreams: readonly KernelMeshVertexStreamDesc[];
} {
  const vCount = vertices.length / 12;
  const split = new Float32Array(vCount * 12);
  const ntBase = vCount * 3;
  const uvBase = vCount * 10;
  for (let v = 0; v < vCount; v++) {
    const src = v * 12;
    split.set(vertices.subarray(src, src + 3), v * 3);
    const nt = ntBase + v * 7;
    split.set(vertices.subarray(src + 3, src + 6), nt);
    split.set(vertices.subarray(src + 8, src + 12), nt + 3);
    split.set(vertices.subarray(src + 6, src + 8), uvBase + v * 2);
  }
  const vertexStreams: readonly KernelMeshVertexStreamDesc[] = [
    {
      offset: 0,
      size: vCount * 12,
      arrayStride: 12,
      attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
    },
    {
      offset: vCount * 12,
      size: vCount * 28,
      arrayStride: 28,
      attributes: [
        { shaderLocation: 1, offset: 0, format: 'float32x3' },
        { shaderLocation: 3, offset: 12, format: 'float32x4' },
      ],
    },
    {
      offset: vCount * 40,
      size: vCount * 8,
      arrayStride: 8,
      attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x2' }],
    },
  ];
  return { split, vCount, vertexStreams };
}

function renderSoaTestVariant(
  baseBox: ReturnType<typeof createBoxMesh>,
  soa: ReturnType<typeof buildSoaSplitStreams>,
  useSoa: boolean,
): Uint8Array {
  const sessionRes = createNativeStandardSceneRenderer({
    headless: true,
    maxInFlight: 2,
    hdrFormat: 'rgba16float',
    defaultClearColor: [0, 0, 0, 1],
    defaultAmbientColor: [0, 0, 0],
  });
  expect(sessionRes.ok).toBe(true);
  if (!sessionRes.ok) return new Uint8Array(0);
  try {
    const { kernel, renderer } = sessionRes.value;
    expect(kernel.assets.supportsSplitVertexStreams).toBe(false);
    if (useSoa) {
      const directMesh = kernel.assets.createMesh(
        {
          vertexLayoutId: 1,
          vertexCount: soa.vCount,
          indexCount: baseBox.indices.length,
          isUint32Index: false,
          vertexStreams: soa.vertexStreams,
        },
        new Uint8Array(soa.split.buffer),
        new Uint8Array(baseBox.indices.buffer),
      );
      expect(directMesh.ok).toBe(true);
      if (directMesh.ok) kernel.assets.destroyMesh(directMesh.value);
    }
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const lumen = createLumenHwrtKernelFeature(kernel.assets, {
      historyPool,
      giEnabled: true,
      mode: 'screen-probe',
      hardwareRayQuery: true,
      reflectionsEnabled: false,
      raysPerProbe: 4,
      giIntensity: 1.5,
      skyColor: [0, 0, 0],
      skyIntensity: 0,
    }).unwrap();
    expect(renderer.registerFeature(lumen.feature).ok).toBe(true);
    renderer
      .ensureMesh({
        key: 'wall',
        ...baseBox,
        ...(useSoa ? { splitVertexData: soa.split, vertexStreams: soa.vertexStreams } : {}),
      })
      .unwrap();
    renderer.ensureMesh({ key: 'floor', ...createBoxMesh(2.5, 0.2, 2.5) }).unwrap();
    renderer
      .ensureMaterial({
        key: 'red-wall',
        baseColor: [0.92, 0.08, 0.06, 1],
        metallic: 0,
        roughness: 0.75,
      })
      .unwrap();
    renderer
      .ensureMaterial({
        key: 'white-matte',
        baseColor: [0.88, 0.88, 0.88, 1],
        metallic: 0,
        roughness: 0.85,
      })
      .unwrap();

    const width = 64;
    const height = 48;
    const view = new Float32Array(16);
    const proj = new Float32Array(16);
    const viewProj = new Float32Array(16);
    kernelMat4LookAt([0, 1.3, 3.2], [0, 0.9, -1.0], [0, 1, 0], view);
    kernelMat4Perspective(Math.PI / 3, width / height, 0.1, 50, proj);
    kernelMat4Multiply(proj, view, viewProj);
    const frame = {
      width,
      height,
      camera: {
        position: [0, 1.3, 3.2] as const,
        view,
        proj,
        viewProj,
        tonemap: 'aces' as const,
        exposure: 1.0,
      },
      objects: [
        {
          entityId: 1,
          meshKey: 'wall',
          materialKey: 'red-wall',
          worldMatrix: translationMatrix(0, 1.4, -1.2),
        },
        {
          entityId: 2,
          meshKey: 'floor',
          materialKey: 'white-matte',
          worldMatrix: translationMatrix(0, -0.2, 0),
        },
      ],
      lights: [
        {
          id: 1,
          kind: 'directional' as const,
          direction: [0, -0.22, -0.975] as const,
          color: [1.0, 0.96, 0.92] as const,
          intensity: 6.0,
          castShadow: false,
        },
      ],
      ambientColor: [0, 0, 0] as const,
      mrtGBuffer: true,
    };

    let out = new Uint8Array(0);
    for (let f = 0; f < 8; f++) {
      if (f === 7) out = new Uint8Array(renderer.renderWitnessFrame(frame).unwrap().image.pixels);
      else expect(renderer.renderFrame(frame).ok).toBe(true);
      historyPool.advanceFrame();
    }
    lumen.dispose();
    historyPool.dispose();
    return out;
  } finally {
    sessionRes.value.dispose();
  }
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
  it('enforces decorrelated 3D GGX sampling, Vogel spatial cone filter, and coplanar grazing probe filters', () => {
    expect(LUMEN_SHARED_COMMON_WGSL).toContain('fn lumen_refl_sample_3d(');
    expect(LUMEN_SHARED_COMMON_WGSL).toContain('let cheb = variance / (variance + diff * diff);');
    expect(WGSL_LUMEN_REFL_TRACE_V2).toContain('lumen_refl_sample_3d(px,');
    expect(WGSL_LUMEN_REFL_TRACE_V2).not.toContain('lumen_ign(vec2<f32>(px)');
    expect(WGSL_LUMEN_REFL_DENOISE).toContain('abs(dot(swp - wp, wn)) / cam_dist');
    expect(WGSL_LUMEN_REFL_SPATIAL).toContain('2.39996323 + rot_ang');
    expect(WGSL_LUMEN_REFL_SPATIAL).not.toContain('step_px');
    expect(WGSL_LUMEN_SP_FILTER_OCT).toContain('abs(dot(n0.xyz - cp, c1.xyz))');
    expect(WGSL_LUMEN_SP_FILTER_OCT).not.toContain('abs(n0.w - c_depth)');
    expect(WGSL_LUMEN_SP_FILTER_SH).not.toContain('abs(n0.w - cam_dist)');
    expect(WGSL_LUMEN_GI_RESOLVE).toContain('/ 16.0;');
    expect(WGSL_LUMEN_GI_RESOLVE).not.toContain('/ 18.0');
  });

  it('denoises semi-rough GGX floor reflections and shadowed screen-probe ceilings smoothly over static frames', () => {
    if (!isNativeRenderKernelAvailable()) return;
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
      if (!capsRes.ok || !capsRes.value.rayQuery) return;

      const historyPool = new TemporalHistoryPool(kernel.assets);
      const lumen = createLumenHwrtKernelFeature(kernel.assets, {
        historyPool,
        mode: 'screen-probe',
        giEnabled: true,
        reflectionsEnabled: true,
        giIntensity: 1.35,
        reflectionsIntensity: 1.0,
        raysPerProbe: 4,
        maxDistance: 32,
        skyColor: [0.62, 0.74, 0.95],
        skyIntensity: 0.42,
      }).unwrap();
      renderer.registerFeature(lumen.feature).unwrap();

      renderer.ensureMesh({ key: 'slab', ...createBoxMesh(4.5, 0.2, 4.5) }).unwrap();
      renderer.ensureMesh({ key: 'ceiling-canopy', ...createBoxMesh(4.5, 0.2, 1.8) }).unwrap();
      renderer.ensureMesh({ key: 'side-wall', ...createBoxMesh(0.2, 2.6, 4.5) }).unwrap();
      renderer.ensureMesh({ key: 'back-wall', ...createBoxMesh(4.5, 2.6, 0.2) }).unwrap();

      renderer
        .ensureMaterial({
          key: 'slate-floor',
          baseColor: [0.34, 0.36, 0.4, 1],
          roughness: 0.18,
          metallic: 0.55,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'ivory',
          baseColor: [0.84, 0.81, 0.76, 1],
          roughness: 0.82,
          metallic: 0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'crimson',
          baseColor: [0.78, 0.14, 0.11, 1],
          roughness: 0.78,
          metallic: 0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'emerald',
          baseColor: [0.13, 0.56, 0.28, 1],
          roughness: 0.78,
          metallic: 0,
        })
        .unwrap();

      const width = 192;
      const height = 112;
      const view = new Float32Array(16);
      const proj = new Float32Array(16);
      const viewProj = new Float32Array(16);
      kernelMat4LookAt([0, 2.35, 8.6], [0, 2.05, -0.4], [0, 1, 0], view);
      kernelMat4Perspective(Math.PI / 3.6, width / height, 0.1, 80, proj);
      kernelMat4Multiply(proj, view, viewProj);

      const frame = {
        width,
        height,
        camera: {
          position: [0, 2.35, 8.6] as const,
          view,
          proj,
          viewProj,
          tonemap: 'aces' as const,
          exposure: 1.0,
        },
        objects: [
          {
            entityId: 1,
            meshKey: 'slab',
            materialKey: 'slate-floor',
            worldMatrix: translationMatrix(0, -0.2, 0),
          },
          {
            entityId: 2,
            meshKey: 'ceiling-canopy',
            materialKey: 'ivory',
            worldMatrix: translationMatrix(0, 4.9, 2.6),
          },
          {
            entityId: 3,
            meshKey: 'ceiling-canopy',
            materialKey: 'ivory',
            worldMatrix: translationMatrix(0, 4.9, -2.6),
          },
          {
            entityId: 4,
            meshKey: 'side-wall',
            materialKey: 'crimson',
            worldMatrix: translationMatrix(-4.4, 2.4, 0),
          },
          {
            entityId: 5,
            meshKey: 'side-wall',
            materialKey: 'emerald',
            worldMatrix: translationMatrix(4.4, 2.4, 0),
          },
          {
            entityId: 6,
            meshKey: 'back-wall',
            materialKey: 'ivory',
            worldMatrix: translationMatrix(0, 2.4, -4.4),
          },
        ],
        lights: [
          {
            id: 1,
            kind: 'directional' as const,
            direction: [-0.47, -0.83, -0.3] as const,
            color: [1.0, 0.96, 0.9] as const,
            intensity: 4.2,
            castShadow: true,
            shadowDistance: 35,
          },
        ],
        ambientColor: [0.015, 0.018, 0.024] as const,
        mrtGBuffer: true,
      };

      let pixels = new Uint8Array(0);
      for (let f = 0; f < 24; f++) {
        if (f === 23) {
          pixels = renderer.renderWitnessFrame(frame).unwrap().image.pixels;
        } else {
          expect(renderer.renderFrame(frame).ok).toBe(true);
        }
        historyPool.advanceFrame();
      }

      const luma = (x: number, y: number) => {
        const i = (y * width + x) * 4;
        return (
          0.2126 * (pixels[i] ?? 0) + 0.7152 * (pixels[i + 1] ?? 0) + 0.0722 * (pixels[i + 2] ?? 0)
        );
      };

      // Shadowed front ceiling row y=6 across x in [48..144): indirect GI must illuminate cleanly without harsh 16px jumps
      let ceilMean = 0;
      let maxCeilStep = 0;
      for (let x = 48; x < 144; x++) {
        const c = luma(x, 6);
        ceilMean += c;
        if (x > 48) maxCeilStep = Math.max(maxCeilStep, Math.abs(c - luma(x - 1, 6)));
      }
      ceilMean /= 96;
      expect(ceilMean).toBeGreaterThan(20);
      expect(maxCeilStep).toBeLessThan(6.0);

      // Shadowed glossy floor row y=84 across x in [48..144): denoised GGX reflection must have low pixel Laplacian
      let floorLapSq = 0;
      for (let x = 48; x < 144; x++) {
        const lp = 2 * luma(x, 84) - luma(x - 1, 84) - luma(x + 1, 84);
        floorLapSq += lp * lp;
      }
      expect(Math.sqrt(floorLapSq / 96)).toBeLessThan(3.5);

      lumen.dispose();
      historyPool.dispose();
    } finally {
      sessionRes.value.dispose();
    }
  });

  it('enforces HWRT segment LOS anti-leak, monotonic white-furnace albedo, and giIntensity-decoupled rough specular', () => {
    expect(LUMEN_RC_HWRT_SAMPLING_WGSL).toContain('fn trace_hwrt_segment_los(');
    expect(LUMEN_RC_HWRT_SAMPLING_WGSL).toContain('RayDesc(0x05u,');
    expect(LUMEN_SHARED_COMMON_WGSL).not.toContain('let vis_floor = 0.015;');
    expect(LUMEN_RT_HELPERS_WGSL).toContain('clamp(raw_albedo, vec3<f32>(0.0), vec3<f32>(0.96))');
    expect(LUMEN_RT_HELPERS_WGSL).not.toContain('min_ch > 0.90');
    expect(WGSL_LUMEN_GI_RESOLVE).toContain(
      '@group(0) @binding(13) var scene_tlas: acceleration_structure;',
    );
    expect(WGSL_LUMEN_REFL_TRACE_V2).not.toContain('(sum / w_sum) * u.gi_params.x');
    expect(WGSL_LUMEN_REFL_TRACE_V2).not.toContain('(fb_sum / fb_w) * u.gi_params.x');
  });

  it('prevents multi-bounce GI light leaking across a 0.15m thin partition wall in both screen-probe and irradiance-field modes', () => {
    if (!isNativeRenderKernelAvailable()) return;
    const sessionRes = createNativeStandardSceneRenderer({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      shadowMapSize: 512,
      defaultClearColor: [0, 0, 0, 1],
      defaultAmbientColor: [0, 0, 0],
    });
    if (!sessionRes.ok) return;
    const { kernel, renderer } = sessionRes.value;
    try {
      const capsRes = kernel.getThreadStats();
      if (!capsRes.ok || !capsRes.value.rayQuery) return;

      const historyPool = new TemporalHistoryPool(kernel.assets);
      const lumen = createLumenHwrtKernelFeature(kernel.assets, {
        historyPool,
        mode: 'screen-probe',
        giEnabled: true,
        reflectionsEnabled: true,
        giIntensity: 1.35,
        raysPerProbe: 4,
        skyColor: [0, 0, 0],
        skyIntensity: 0,
        maxDistance: 32,
      }).unwrap();
      renderer.registerFeature(lumen.feature).unwrap();

      renderer.ensureMesh({ key: 'floor-roof', ...createBoxMesh(9.0, 1.5, 7.0) }).unwrap();
      renderer.ensureMesh({ key: 'fb-wall', ...createBoxMesh(9.0, 2.0, 1.5) }).unwrap();
      renderer.ensureMesh({ key: 'lr-wall', ...createBoxMesh(1.5, 2.0, 4.0) }).unwrap();
      renderer.ensureMesh({ key: 'thin-wall', ...createBoxMesh(0.075, 2.0, 4.0) }).unwrap();
      renderer.ensureMesh({ key: 'hdr-lamp', ...createBoxMesh(0.12, 1.7, 3.2) }).unwrap();

      renderer
        .ensureMaterial({
          key: 'white',
          baseColor: [0.85, 0.85, 0.85, 1],
          roughness: 0.85,
          metallic: 0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'lamp',
          baseColor: [1, 0.96, 0.9, 1],
          roughness: 0.4,
          metallic: 0,
          emissive: [24.0, 22.0, 19.0],
        })
        .unwrap();

      const wallX = -0.38;
      const leftFace = wallX - 0.075;
      const rightFace = wallX + 0.075;
      const objects = [
        {
          entityId: 1,
          meshKey: 'floor-roof',
          materialKey: 'white',
          worldMatrix: translationMatrix(0, -1.5, 0),
        },
        {
          entityId: 2,
          meshKey: 'floor-roof',
          materialKey: 'white',
          worldMatrix: translationMatrix(0, 5.5, 0),
        },
        {
          entityId: 3,
          meshKey: 'fb-wall',
          materialKey: 'white',
          worldMatrix: translationMatrix(0, 2.0, -5.5),
        },
        {
          entityId: 4,
          meshKey: 'fb-wall',
          materialKey: 'white',
          worldMatrix: translationMatrix(0, 2.0, 5.5),
        },
        {
          entityId: 5,
          meshKey: 'lr-wall',
          materialKey: 'white',
          worldMatrix: translationMatrix(-7.5, 2.0, 0),
        },
        {
          entityId: 6,
          meshKey: 'lr-wall',
          materialKey: 'white',
          worldMatrix: translationMatrix(7.5, 2.0, 0),
        },
        {
          entityId: 7,
          meshKey: 'thin-wall',
          materialKey: 'white',
          worldMatrix: translationMatrix(wallX, 2.0, 0),
        },
        {
          entityId: 8,
          meshKey: 'hdr-lamp',
          materialKey: 'lamp',
          worldMatrix: translationMatrix(leftFace - 0.95, 2.0, 0),
        },
      ];

      const width = 96;
      const height = 56;
      const view = new Float32Array(16);
      const proj = new Float32Array(16);
      const viewProj = new Float32Array(16);
      kernelMat4LookAt([rightFace + 3.2, 2.0, 2.8], [rightFace + 0.02, 1.9, -0.8], [0, 1, 0], view);
      kernelMat4Perspective(Math.PI / 3.1, width / height, 0.1, 80, proj);
      kernelMat4Multiply(proj, view, viewProj);

      const frame = {
        width,
        height,
        camera: {
          position: [rightFace + 3.2, 2.0, 2.8] as const,
          view,
          proj,
          viewProj,
          tonemap: 'aces' as const,
          exposure: 1.0,
        },
        objects,
        lights: [],
        ambientColor: [0, 0, 0] as const,
        mrtGBuffer: true,
      };

      for (const mode of ['screen-probe', 'irradiance-field'] as const) {
        lumen.setParams({ mode, giEnabled: true, reflectionsEnabled: true, raysPerProbe: 4 });
        lumen.resetHistory();
        let pixels = new Uint8Array(0);
        for (let f = 0; f < 16; f++) {
          if (f === 15) pixels = renderer.renderWitnessFrame(frame).unwrap().image.pixels;
          else expect(renderer.renderFrame(frame).ok).toBe(true);
          historyPool.advanceFrame();
        }
        let sumLuma = 0;
        for (let i = 0; i < width * height; i++) {
          const o = i * 4;
          sumLuma +=
            0.2126 * (pixels[o] ?? 0) +
            0.7152 * (pixels[o + 1] ?? 0) +
            0.0722 * (pixels[o + 2] ?? 0);
        }
        expect(sumLuma / (width * height)).toBeLessThan(0.5);
      }

      lumen.dispose();
      historyPool.dispose();
    } finally {
      sessionRes.value.dispose();
    }
  });

  it('renders split SOA vertexStreams meshes cleanly in NativeRenderKernel raster and HWRT BLAS without triangle explosion', () => {
    const baseBox = createBoxMesh(1.6, 1.6, 0.25);
    const soa = buildSoaSplitStreams(baseBox.vertices);
    const reinterleaved = reinterleaveStandardMeshStreams(
      {
        vertexLayoutId: 1,
        vertexCount: soa.vCount,
        indexCount: baseBox.indices.length,
        vertexStreams: soa.vertexStreams,
      },
      new Uint8Array(soa.split.buffer),
    );
    expect(reinterleaved.cleanDesc.vertexStreams).toBeUndefined();
    const restoredFloats = new Float32Array(
      reinterleaved.interleavedBytes.buffer,
      reinterleaved.interleavedBytes.byteOffset,
      reinterleaved.interleavedBytes.byteLength / 4,
    );
    expect(restoredFloats.length).toBe(baseBox.vertices.length);
    for (let i = 0; i < restoredFloats.length; i++) {
      expect(restoredFloats[i]).toBeCloseTo(baseBox.vertices[i] ?? 0, 6);
    }

    if (!isNativeRenderKernelAvailable()) return;
    const refPixels = renderSoaTestVariant(baseBox, soa, false);
    const soaPixels = renderSoaTestVariant(baseBox, soa, true);
    expect(soaPixels.length).toBe(refPixels.length);
    let sumCh = 0;
    let maxDiff = 0;
    for (let i = 0; i < soaPixels.length; i++) {
      if ((i & 3) === 3) continue;
      const sv = soaPixels[i] ?? 0;
      const rv = refPixels[i] ?? 0;
      sumCh += sv;
      maxDiff = Math.max(maxDiff, Math.abs(sv - rv));
    }
    expect(sumCh / ((soaPixels.length / 4) * 3)).toBeGreaterThan(25);
    expect(maxDiff).toBe(0);
  });
});
