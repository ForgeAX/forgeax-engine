import {
  LUMEN_RC_SAMPLING_WGSL,
  LUMEN_RT_HELPERS_WGSL,
  LUMEN_SHARED_COMMON_WGSL,
  WGSL_LUMEN_COMPOSITE_V2,
  WGSL_LUMEN_GI_RESOLVE,
  WGSL_LUMEN_RC_FILTER,
  WGSL_LUMEN_RC_SH,
  WGSL_LUMEN_RC_UPDATE,
  WGSL_LUMEN_REFL_DENOISE,
  WGSL_LUMEN_REFL_RESOLVE,
  WGSL_LUMEN_REFL_SPATIAL,
  WGSL_LUMEN_REFL_TRACE_HWRT,
  WGSL_LUMEN_REFL_TRACE_V2,
  WGSL_LUMEN_SHORT_RANGE_AO,
  WGSL_LUMEN_SHORT_RANGE_AO_TEMPORAL,
  WGSL_LUMEN_SP_ADAPTIVE_SPAWN,
  WGSL_LUMEN_SP_COMPOSITE_OCT,
  WGSL_LUMEN_SP_FILTER_OCT,
  WGSL_LUMEN_SP_GATHER,
  WGSL_LUMEN_SP_OCT_MIP,
  WGSL_LUMEN_SP_PLACE_UNIFORM,
  WGSL_LUMEN_SP_PROJECT_SH,
  WGSL_LUMEN_SP_SETUP_INDIRECT,
  WGSL_LUMEN_SP_TRACE_HWRT,
} from '@forgeax/engine-shader';
import {
  createAutoExposureKernelFeature,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshChannels,
} from '@forgeax/engine-shader/kernel-srp';
import { describe, expect, it } from 'vitest';
import type { KernelMeshVertexStreamDesc } from '../contract.js';
import { reinterleaveStandardMeshStreams } from '../desktop/core.js';
import {
  createNativeStandardSceneRenderer,
  isNativeRenderKernelAvailable,
} from '../desktop/index.js';
import { TemporalHistoryPool } from '../graph/temporal-history.js';
import { createLumenHwrtKernelFeature } from '../pipeline/features/lumen-hwrt-feature.js';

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
    expect(kernel.assets.supportsSplitVertexStreams).toBe(true);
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
    const capsRes = kernel.getThreadStats();
    const useHwrt = capsRes.ok && capsRes.value.rayQuery === true;
    const historyPool = useHwrt ? new TemporalHistoryPool(kernel.assets) : undefined;
    const lumen =
      useHwrt && historyPool !== undefined
        ? createLumenHwrtKernelFeature(kernel.assets, {
            historyPool,
            giEnabled: true,
            mode: 'screen-probe',
            hardwareRayQuery: true,
            reflectionsEnabled: false,
            raysPerProbe: 4,
            giIntensity: 1.5,
            skyColor: [0, 0, 0],
            skyIntensity: 0,
          }).unwrap()
        : undefined;
    if (lumen !== undefined) {
      expect(renderer.registerFeature(lumen.feature).ok).toBe(true);
    }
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
    const frameCount = useHwrt ? 8 : 1;
    for (let f = 0; f < frameCount; f++) {
      if (f === frameCount - 1) {
        out = new Uint8Array(renderer.renderWitnessFrame(frame).unwrap().image.pixels);
      } else {
        expect(renderer.renderFrame(frame).ok).toBe(true);
      }
      historyPool?.advanceFrame();
    }
    lumen?.dispose();
    historyPool?.dispose();
    return out;
  } finally {
    sessionRes.value.dispose();
  }
}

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
        'FORGEAX_REQUIRE_NATIVE_RAY_QUERY=1 requires @forgeax/engine-native-runtime native addon to be built and loadable.',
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
        'FORGEAX_REQUIRE_NATIVE_RAY_QUERY=1 requires a hardware or Lavapipe VK_KHR_ray_query capable adapter.',
      );
    }
    return undefined;
  }
  return sessionRes.value;
}

function measureRoiLuma(
  pixels: Uint8Array,
  width: number,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
): number {
  let sum = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const o = (y * width + x) * 4;
      sum +=
        0.2126 * (pixels[o] ?? 0) + 0.7152 * (pixels[o + 1] ?? 0) + 0.0722 * (pixels[o + 2] ?? 0);
      count++;
    }
  }
  return count > 0 ? sum / count : 0;
}

function measureFramePairDelta(
  prev: Uint8Array,
  curr: Uint8Array,
  width: number,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
): { readonly mad: number; readonly maxBlockDelta: number } {
  let absSum = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const o = (y * width + x) * 4;
      const pL =
        0.2126 * (prev[o] ?? 0) + 0.7152 * (prev[o + 1] ?? 0) + 0.0722 * (prev[o + 2] ?? 0);
      const cL =
        0.2126 * (curr[o] ?? 0) + 0.7152 * (curr[o + 1] ?? 0) + 0.0722 * (curr[o + 2] ?? 0);
      absSum += Math.abs(cL - pL);
      count++;
    }
  }
  let maxBlockDelta = 0;
  for (let by = y0; by + 8 <= y1; by += 8) {
    for (let bx = x0; bx + 8 <= x1; bx += 8) {
      const pMean = measureRoiLuma(prev, width, bx, bx + 8, by, by + 8);
      const cMean = measureRoiLuma(curr, width, bx, bx + 8, by, by + 8);
      maxBlockDelta = Math.max(maxBlockDelta, Math.abs(cMean - pMean));
    }
  }
  return { mad: count > 0 ? absSum / count : 0, maxBlockDelta };
}

function makeCameraMatrices(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
  aspect: number,
  fovRad = Math.PI / 3.2,
  far = 80,
) {
  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  const viewProj = new Float32Array(16);
  kernelMat4LookAt(eye, target, [0, 1, 0], view);
  kernelMat4Perspective(fovRad, aspect, 0.1, far, proj);
  kernelMat4Multiply(proj, view, viewProj);
  return { position: eye, view, proj, viewProj };
}

function translationMatrix(tx: number, ty: number, tz: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, tx, ty, tz, 1]);
}

describe('Native RenderKernel Lumen HWRT GI & Reflections end-to-end', () => {
  it('executes all 5 LumenHwrtKernelFeature passes on real GPU and adds indirect bounce luminance', () => {
    const session = openNativeRayQuerySession({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      shadowMapSize: 512,
    });
    if (session === undefined) return;
    const { kernel, renderer } = session;
    try {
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
      session.dispose();
    }
  }, 60_000);
  it('enforces UE 5.8.1 Screen-Probe, RC Parallax, FastUpdateMode, and Reflection Denoiser invariants', () => {
    // Shared common & zero secondary LOS rays anywhere
    expect(LUMEN_SHARED_COMMON_WGSL).toContain('fn lumen_refl_sample_3d(');
    expect(LUMEN_SHARED_COMMON_WGSL).toContain('fn rc_equi_area_encode(');
    expect(LUMEN_SHARED_COMMON_WGSL).toContain('fn lumen_reproject_pixel(');
    expect(LUMEN_SHARED_COMMON_WGSL).not.toContain('let vis_floor = 0.015;');
    expect(LUMEN_RC_SAMPLING_WGSL).toContain('let cheb = variance / (variance + diff * diff);');
    expect(LUMEN_RC_SAMPLING_WGSL).toContain('fn SampleRadianceCacheProbeWithParallaxCorrection(');
    expect(LUMEN_RC_SAMPLING_WGSL).not.toContain('fn compute_rc_min_trace_distance(');
    expect(LUMEN_RC_SAMPLING_WGSL).not.toContain('trace_hwrt_segment_los');

    // Clean UE 5.8.1 Sparse RC trace, 6-neighbor bidirectional filter, and Clarberg finalize validity
    expect(WGSL_LUMEN_RC_UPDATE).toContain('RayDesc(0x00u,');
    expect(WGSL_LUMEN_RC_UPDATE).not.toContain('rq_back');
    expect(WGSL_LUMEN_RC_UPDATE).not.toContain('rc_rel_diff');
    expect(WGSL_LUMEN_RC_UPDATE).not.toContain('* 0.85');
    expect(WGSL_LUMEN_RC_FILTER).toContain('c2n_d < c2n_dist * 0.95');
    expect(WGSL_LUMEN_RC_FILTER).toContain('n2c_d < c2n_dist * 0.95');
    expect(WGSL_LUMEN_RC_SH).toContain('let probe_valid = (num_back < 26u)');

    // Screen Probe gather: UE 5.8.1 Multi-Mip Closest-HZB, Bent-Normal GTAO + 3x3 temporal clamp,
    // Adaptive Screen Probes, 64-thread parallel IS (MinPDFToTrace=0.1), Sparse RC 2*sqrt(3)*CellSize cutoff,
    // Wave-Compacted Indirect HWRT, zero probe-level 0.5 recursive EMA, SH3 -> 6x6+2 Clarberg irr, mipmap
    expect(LUMEN_SHARED_COMMON_WGSL).toContain('fn lumen_probe_texel_center(');
    expect(LUMEN_SHARED_COMMON_WGSL).toContain('fn lumen_ao_multi_bounce(');
    expect(LUMEN_SHARED_COMMON_WGSL).toContain('fn lumen_sh3_diffuse_transfer_div_pi(');
    expect(LUMEN_RC_SAMPLING_WGSL).toContain('fn rc_compute_probe_cutoff(');
    expect(WGSL_LUMEN_SHORT_RANGE_AO).toContain('fn gtao_integrate_arc(');
    expect(WGSL_LUMEN_SHORT_RANGE_AO_TEMPORAL).toContain(
      'var<workgroup> wg_ao: array<vec4<f32>, 100>;',
    );
    expect(WGSL_LUMEN_SP_PLACE_UNIFORM).toContain('sp_adaptive_header');
    expect(WGSL_LUMEN_SP_ADAPTIVE_SPAWN).toContain('sp_adaptive_indices');
    expect(WGSL_LUMEN_SP_GATHER).toContain('const SP_MIN_PDF_TO_TRACE: f32 = 0.1;');
    expect(WGSL_LUMEN_SP_GATHER).toContain('rc_compute_probe_cutoff(');
    expect(WGSL_LUMEN_SP_GATHER).not.toContain('SP_PROBE_TEMPORAL_HISTORY_WEIGHT');
    expect(WGSL_LUMEN_SP_GATHER).toContain('t_sp_oct_prev');
    expect(WGSL_LUMEN_SP_GATHER).toContain('sample_rc_radiance_parallax(');
    expect(WGSL_LUMEN_SP_GATHER).toContain('var t_scene_velocity: texture_2d<u32>;');
    expect(WGSL_LUMEN_SP_GATHER).not.toContain('mix(vec2<f32>(0.15)');
    expect(WGSL_LUMEN_SP_SETUP_INDIRECT).toContain('sp_indirect_args[0]');
    expect(WGSL_LUMEN_SP_TRACE_HWRT).toContain(
      'rt_trace_primary_masked(origin, rd, tmin, tmax, 0xffu)',
    );
    expect(WGSL_LUMEN_SP_TRACE_HWRT).toContain('sample_rc_radiance_parallax(');
    expect(WGSL_LUMEN_SP_TRACE_HWRT).toContain('rel_speed_diff > 0.005');
    expect(WGSL_LUMEN_SP_COMPOSITE_OCT).not.toContain('SP_PROBE_TEMPORAL_HISTORY_WEIGHT');
    expect(WGSL_LUMEN_SP_FILTER_OCT).toContain('abs(n0.w - c0.w) / c_depth');
    expect(WGSL_LUMEN_SP_FILTER_OCT).toContain('10.0 * PI / 180.0');
    expect(WGSL_LUMEN_SP_FILTER_OCT).toContain('let tap_count = select(4, 12, expand_12);');
    expect(WGSL_LUMEN_SP_FILTER_OCT).not.toContain('dist_w');
    expect(WGSL_LUMEN_SP_PROJECT_SH).toContain('lumen_sh3_diffuse_transfer_div_pi(');
    expect(WGSL_LUMEN_SP_PROJECT_SH).toContain('oct_wrap_n(vec2<i32>(lid.xy) - vec2<i32>(1), 6)');
    expect(WGSL_LUMEN_SP_PROJECT_SH).not.toContain('inv_nd');
    expect(WGSL_LUMEN_SP_OCT_MIP).toContain('out_mip2');

    // GI resolve: MaxFramesAccumulated=10, FastUpdateMode deadzone + WeightedAverage, Bent-Normal SG,
    // Stochastic 1-probe + Adaptive probes, 4-tap Tonemapped GGX rough spec, 0 LOS rays
    expect(WGSL_LUMEN_GI_RESOLVE).toContain('const GI_MAX_FRAMES_ACCUMULATED: f32 = 10.0;');
    expect(WGSL_LUMEN_GI_RESOLVE).toContain('const FAST_UPDATE_INV_FRACTION: f32 = 10.0;');
    expect(WGSL_LUMEN_GI_RESOLVE).toContain('const MAX_FAST_UPDATE_MODE: f32 = 0.9;');
    expect(WGSL_LUMEN_GI_RESOLVE).toContain('const FULL_RES_JITTER_WIDTH: f32 = 1.0;');
    expect(WGSL_LUMEN_GI_RESOLVE).toContain('(raw_fast - 0.2) / 0.8');
    expect(WGSL_LUMEN_GI_RESOLVE).toContain('h_fast_sum / h_w_sum');
    expect(WGSL_LUMEN_GI_RESOLVE).toContain('bent_normal_sg_visibility(');
    expect(WGSL_LUMEN_GI_RESOLVE).toContain('lumen_tonemap_lighting(');
    expect(WGSL_LUMEN_GI_RESOLVE).toContain('sp_adaptive_header');
    expect(WGSL_LUMEN_GI_RESOLVE).toContain('var t_scene_velocity: texture_2d<u32>;');
    expect(WGSL_LUMEN_GI_RESOLVE).toContain('var t_sp_oct_mip: texture_2d<f32>;');
    expect(WGSL_LUMEN_GI_RESOLVE).toContain('/ 16.0;');
    expect(WGSL_LUMEN_GI_RESOLVE).not.toContain('scene_tlas');
    expect(WGSL_LUMEN_GI_RESOLVE).not.toContain('macro_luma');
    expect(WGSL_LUMEN_GI_RESOLVE).not.toContain('steady_cap');
    expect(WGSL_LUMEN_GI_RESOLVE).not.toContain('fast_alpha');
    expect(WGSL_LUMEN_COMPOSITE_V2).toContain('lumen_ao_multi_bounce(');

    // Reflections: UE 5.8.1 4-rooks half-res trace + compacted HWRT + full-res 5-tap resolve + packed temporal + mirror-skip spatial
    expect(WGSL_LUMEN_REFL_TRACE_V2).toContain('lumen_refl_sample_3d(tp,');
    expect(WGSL_LUMEN_REFL_TRACE_V2).toContain('refl_tile_jitter(tp, frame_u)');
    expect(WGSL_LUMEN_REFL_TRACE_V2).toContain('roughness >= max_rough');
    expect(WGSL_LUMEN_REFL_TRACE_V2).not.toContain('lumen_ign(vec2<f32>(px)');
    expect(WGSL_LUMEN_REFL_TRACE_V2).not.toContain('contact_band');
    expect(WGSL_LUMEN_REFL_TRACE_V2).not.toContain('near_floor_alpha');
    expect(WGSL_LUMEN_REFL_TRACE_V2).not.toContain('sample_sp_oct_lobe');
    expect(WGSL_LUMEN_REFL_TRACE_HWRT).toContain('rt_trace_primary_masked(');
    expect(WGSL_LUMEN_REFL_RESOLVE).toContain('refl_d_ggx(');
    expect(WGSL_LUMEN_REFL_RESOLVE).toContain('refl_tile_jitter(');
    expect(WGSL_LUMEN_REFL_DENOISE).toContain(
      'var<workgroup> wg_ycc_packed: array<vec2<u32>, 144>;',
    );
    expect(WGSL_LUMEN_REFL_DENOISE).toContain('pack2x16float(');
    expect(WGSL_LUMEN_REFL_DENOISE).toContain('const REFL_NEIGHBORHOOD_CLAMP_SCALE: f32 = 1.0;');
    expect(WGSL_LUMEN_REFL_DENOISE).toContain('get_specular_dominant_dir_factor(roughness) > 0.5');
    expect(WGSL_LUMEN_REFL_DENOISE).toContain('mix(2.0, 12.0, clamp(roughness / 0.05, 0.0, 1.0))');
    expect(WGSL_LUMEN_REFL_DENOISE).toContain('var t_scene_velocity: texture_2d<u32>;');
    expect(WGSL_LUMEN_REFL_DENOISE).not.toContain('static_rough_bonus');
    expect(WGSL_LUMEN_REFL_SPATIAL).toContain('std_dev / max(c_luma, 0.1) > 0.5');
    expect(WGSL_LUMEN_REFL_SPATIAL).toContain('kernel_radius > 1.0');
    expect(WGSL_LUMEN_REFL_SPATIAL).toContain('let tap_count = select(4u, 8u, disocc > 0.01);');
    expect(WGSL_LUMEN_REFL_SPATIAL).toContain('let karis_k = disocc;');
    expect(WGSL_LUMEN_REFL_SPATIAL).toContain('exp2(-abs(s_luma - c_luma) * inv_std)');
    expect(WGSL_LUMEN_COMPOSITE_V2).toContain('var t_rough_spec: texture_2d<f32>;');
    expect(WGSL_LUMEN_COMPOSITE_V2).not.toContain('var fb_best_d');
  });

  it('denoises semi-rough GGX floor reflections and shadowed screen-probe ceilings smoothly over static frames', () => {
    const session = openNativeRayQuerySession({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      shadowMapSize: 512,
    });
    if (session === undefined) return;
    const { kernel, renderer } = session;
    try {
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
      session.dispose();
    }
  }, 90_000);

  it('enforces zero secondary LOS rays, monotonic white-furnace albedo, and giIntensity-decoupled rough specular', () => {
    expect(LUMEN_RC_SAMPLING_WGSL).not.toContain('trace_hwrt_segment_los');
    expect(LUMEN_SHARED_COMMON_WGSL).not.toContain('let vis_floor = 0.015;');
    expect(LUMEN_RT_HELPERS_WGSL).toContain('clamp(raw_albedo, vec3<f32>(0.0), vec3<f32>(0.96))');
    expect(LUMEN_RT_HELPERS_WGSL).not.toContain('min_ch > 0.90');
    expect(WGSL_LUMEN_GI_RESOLVE).not.toContain('scene_tlas');
    expect(WGSL_LUMEN_REFL_TRACE_V2).not.toContain('(sum / w_sum) * u.gi_params.x');
    expect(WGSL_LUMEN_REFL_TRACE_V2).not.toContain('(fb_sum / fb_w) * u.gi_params.x');
  });

  it('prevents multi-bounce GI light leaking across a 0.15m thin partition wall in both screen-probe and irradiance-field modes', () => {
    const session = openNativeRayQuerySession({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      shadowMapSize: 512,
      defaultClearColor: [0, 0, 0, 1],
      defaultAmbientColor: [0, 0, 0],
    });
    if (session === undefined) return;
    const { kernel, renderer } = session;
    try {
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
      session.dispose();
    }
  }, 60_000);

  it('preserves indirect GI continuity across an 18m deep corridor without a 10m blackout cliff', () => {
    const session = openNativeRayQuerySession({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      shadowMapSize: 512,
      defaultClearColor: [0, 0, 0, 1],
      defaultAmbientColor: [0, 0, 0],
    });
    if (session === undefined) return;
    const { kernel, renderer } = session;
    try {
      const historyPool = new TemporalHistoryPool(kernel.assets);
      const lumen = createLumenHwrtKernelFeature(kernel.assets, {
        historyPool,
        mode: 'screen-probe',
        giEnabled: true,
        reflectionsEnabled: false,
        giIntensity: 1.5,
        raysPerProbe: 4,
        maxDistance: 36,
        skyColor: [0, 0, 0],
        skyIntensity: 0,
      }).unwrap();
      renderer.registerFeature(lumen.feature).unwrap();

      renderer.ensureMesh({ key: 'floor-ceil', ...createBoxMesh(2.6, 0.2, 13.0) }).unwrap();
      renderer.ensureMesh({ key: 'side-wall', ...createBoxMesh(0.2, 2.2, 13.0) }).unwrap();
      renderer.ensureMesh({ key: 'end-wall', ...createBoxMesh(2.6, 2.2, 0.2) }).unwrap();
      renderer
        .ensureMaterial({
          key: 'plaster',
          baseColor: [0.86, 0.84, 0.8, 1],
          roughness: 0.88,
          metallic: 0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'sunlit-warm',
          baseColor: [0.92, 0.72, 0.52, 1],
          roughness: 0.82,
          metallic: 0,
        })
        .unwrap();

      const objects = [
        {
          entityId: 1,
          meshKey: 'floor-ceil',
          materialKey: 'plaster',
          worldMatrix: translationMatrix(0, -0.2, -9.0),
        },
        {
          entityId: 2,
          meshKey: 'floor-ceil',
          materialKey: 'plaster',
          worldMatrix: translationMatrix(0, 4.4, -9.0),
        },
        {
          entityId: 3,
          meshKey: 'side-wall',
          materialKey: 'sunlit-warm',
          worldMatrix: translationMatrix(-2.6, 2.1, -9.0),
        },
        {
          entityId: 4,
          meshKey: 'side-wall',
          materialKey: 'plaster',
          worldMatrix: translationMatrix(2.6, 2.1, -9.0),
        },
        {
          entityId: 5,
          meshKey: 'end-wall',
          materialKey: 'plaster',
          worldMatrix: translationMatrix(0, 2.1, -18.0),
        },
      ];
      const lights = [
        {
          id: 1,
          kind: 'directional' as const,
          direction: [-0.95, -0.25, 0.12] as const,
          color: [1.0, 0.96, 0.9] as const,
          intensity: 7.5,
          castShadow: false,
        },
      ];

      const width = 96;
      const height = 64;
      const renderDistance = (camZ: number): number => {
        lumen.resetHistory();
        const cam = makeCameraMatrices([0, 1.8, camZ], [0, 1.8, -18.0], width / height);
        const frame = {
          width,
          height,
          camera: { ...cam, tonemap: 'aces' as const, exposure: 1.0 },
          objects,
          lights,
          ambientColor: [0, 0, 0] as const,
          mrtGBuffer: true,
        };
        let pixels = new Uint8Array(0);
        for (let f = 0; f < 10; f++) {
          if (f === 9) pixels = renderer.renderWitnessFrame(frame).unwrap().image.pixels;
          else expect(renderer.renderFrame(frame).ok).toBe(true);
          historyPool.advanceFrame();
        }
        return measureRoiLuma(pixels, width, 40, 56, 24, 40);
      };

      const farMean = renderDistance(0.0);
      const nearMean = renderDistance(-11.0);
      expect(farMean).toBeGreaterThan(10);
      expect(nearMean).toBeGreaterThan(10);
      const continuityRatio =
        Math.max(farMean, nearMean) / Math.max(1, Math.min(farMean, nearMean));
      expect(continuityRatio).toBeLessThan(2.4);

      lumen.dispose();
      historyPool.dispose();
    } finally {
      session.dispose();
    }
  }, 60_000);

  it('maintains static and slow-motion temporal GI stability without macro flicker or NaN collapse', () => {
    const session = openNativeRayQuerySession({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      shadowMapSize: 512,
      defaultClearColor: [0, 0, 0, 1],
      defaultAmbientColor: [0, 0, 0],
    });
    if (session === undefined) return;
    const { kernel, renderer } = session;
    try {
      const historyPool = new TemporalHistoryPool(kernel.assets);
      const lumen = createLumenHwrtKernelFeature(kernel.assets, {
        historyPool,
        mode: 'screen-probe',
        giEnabled: true,
        reflectionsEnabled: false,
        giIntensity: 1.5,
        raysPerProbe: 4,
        maxDistance: 32,
        skyColor: [0, 0, 0],
        skyIntensity: 0,
      }).unwrap();
      renderer.registerFeature(lumen.feature).unwrap();

      renderer.ensureMesh({ key: 'floor-ceil', ...createBoxMesh(3.5, 0.2, 3.5) }).unwrap();
      renderer.ensureMesh({ key: 'side-wall', ...createBoxMesh(0.2, 2.2, 3.5) }).unwrap();
      renderer.ensureMesh({ key: 'window-sill', ...createBoxMesh(0.2, 0.45, 3.5) }).unwrap();
      renderer.ensureMesh({ key: 'back-wall', ...createBoxMesh(3.5, 2.2, 0.2) }).unwrap();
      renderer
        .ensureMaterial({
          key: 'matte-stone',
          baseColor: [0.85, 0.83, 0.8, 1],
          roughness: 0.88,
          metallic: 0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'warm-wall',
          baseColor: [0.92, 0.45, 0.22, 1],
          roughness: 0.82,
          metallic: 0,
        })
        .unwrap();

      const objects = [
        {
          entityId: 1,
          meshKey: 'floor-ceil',
          materialKey: 'matte-stone',
          worldMatrix: translationMatrix(0, -0.2, 0),
        },
        {
          entityId: 2,
          meshKey: 'floor-ceil',
          materialKey: 'matte-stone',
          worldMatrix: translationMatrix(0, 4.4, 0),
        },
        {
          entityId: 3,
          meshKey: 'side-wall',
          materialKey: 'warm-wall',
          worldMatrix: translationMatrix(-3.2, 2.1, 0),
        },
        {
          entityId: 4,
          meshKey: 'window-sill',
          materialKey: 'matte-stone',
          worldMatrix: translationMatrix(3.2, 0.45, 0),
        },
        {
          entityId: 5,
          meshKey: 'back-wall',
          materialKey: 'matte-stone',
          worldMatrix: translationMatrix(0, 2.1, -3.2),
        },
      ];
      const lights = [
        {
          id: 1,
          kind: 'directional' as const,
          direction: [-0.95, -0.25, 0.15] as const,
          color: [1.0, 0.96, 0.9] as const,
          intensity: 6.5,
          castShadow: false,
        },
      ];

      const width = 64;
      const height = 64;
      const renderPose = (eyeX: number): Uint8Array => {
        const cam = makeCameraMatrices([eyeX, 1.8, 3.0], [eyeX * 0.25, 1.8, -3.2], width / height);
        const pixels = new Uint8Array(
          renderer
            .renderWitnessFrame({
              width,
              height,
              camera: { ...cam, tonemap: 'aces' as const, exposure: 1.0 },
              objects,
              lights,
              ambientColor: [0, 0, 0] as const,
              mrtGBuffer: true,
            })
            .unwrap().image.pixels,
        );
        historyPool.advanceFrame();
        return pixels;
      };

      for (let f = 0; f < 8; f++) {
        renderPose(0);
      }
      let prev = renderPose(0);
      let staticMadSum = 0;
      let maxStaticBlockDelta = 0;
      for (let f = 0; f < 5; f++) {
        const curr = renderPose(0);
        const delta = measureFramePairDelta(prev, curr, width, 16, 48, 16, 48);
        staticMadSum += delta.mad;
        maxStaticBlockDelta = Math.max(maxStaticBlockDelta, delta.maxBlockDelta);
        prev = curr;
      }
      expect(measureRoiLuma(prev, width, 16, 48, 16, 48)).toBeGreaterThan(12);
      expect(staticMadSum / 5).toBeLessThan(4.5);
      expect(maxStaticBlockDelta).toBeLessThan(12.0);

      let prevMotionMean = measureRoiLuma(prev, width, 16, 48, 16, 48);
      let maxMotionMeanJump = 0;
      for (let f = 1; f <= 5; f++) {
        const curr = renderPose(f * 0.06);
        const currMean = measureRoiLuma(curr, width, 16, 48, 16, 48);
        expect(currMean).toBeGreaterThan(10);
        maxMotionMeanJump = Math.max(maxMotionMeanJump, Math.abs(currMean - prevMotionMean));
        prevMotionMean = currMean;
      }
      expect(maxMotionMeanJump).toBeLessThan(10.0);

      // Verify aperiodic blue-noise upsample jitter keeps 2x2 Nyquist checkerboard energy low
      // across depth discontinuities (catches periodic Bayer stipple regressions on Lavapipe CI).
      let maxNyquist = 0;
      for (let by = 16; by + 8 <= 48; by += 8) {
        for (let bx = 16; bx + 8 <= 48; bx += 8) {
          let signed = 0;
          for (let dy = 0; dy < 8; dy++) {
            for (let dx = 0; dx < 8; dx++) {
              const o = ((by + dy) * width + (bx + dx)) * 4;
              const l =
                0.2126 * (prev[o] ?? 0) + 0.7152 * (prev[o + 1] ?? 0) + 0.0722 * (prev[o + 2] ?? 0);
              signed += ((dx + dy) & 1) === 0 ? l : -l;
            }
          }
          maxNyquist = Math.max(maxNyquist, Math.abs(signed) / 64);
        }
      }
      expect(maxNyquist).toBeLessThan(4.0);

      // Verify Frame-0 Irradiance Field readiness: after resetHistory(), frame 0 reads current-frame
      // Sparse RC 6x6+2 Clarberg cosine irradiance immediately instead of returning black.
      lumen.setParams({ mode: 'irradiance-field', giEnabled: true, reflectionsEnabled: true });
      lumen.resetHistory();
      const ifFrame0 = renderPose(0);
      expect(measureRoiLuma(ifFrame0, width, 16, 48, 16, 48)).toBeGreaterThan(8);

      lumen.dispose();
      historyPool.dispose();
    } finally {
      session.dispose();
    }
  }, 60_000);

  it('maintains sparse indirection 4-clipmap RC pool conservation, rotation zero-churn, scroll recovery, and tiny-pool overflow fallback', () => {
    const readRcStats = (
      kernel: NonNullable<ReturnType<typeof openNativeRayQuerySession>>['kernel'],
      statsBuf: ReturnType<
        ReturnType<typeof createLumenHwrtKernelFeature>['unwrap']
      >['getRcStatsBufferId'],
    ) => {
      const bytes = kernel.readbackBuffer(statsBuf(), 0, 64).unwrap();
      const u = new Uint32Array(bytes.buffer, bytes.byteOffset, 16);
      return {
        frameIndex: u[0] ?? 0,
        maxProbes: u[1] ?? 0,
        activeProbes: u[2] ?? 0,
        freeProbes: u[3] ?? 0,
        allocatedThisFrame: u[4] ?? 0,
        freedThisFrame: u[5] ?? 0,
        tracedThisFrame: u[6] ?? 0,
        overflowCount: u[7] ?? 0,
      };
    };

    const session = openNativeRayQuerySession({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      shadowMapSize: 512,
      defaultClearColor: [0, 0, 0, 1],
      defaultAmbientColor: [0, 0, 0],
    });
    if (session === undefined) return;
    const { kernel, renderer } = session;
    try {
      const historyPool = new TemporalHistoryPool(kernel.assets);
      const lumen = createLumenHwrtKernelFeature(kernel.assets, {
        historyPool,
        mode: 'irradiance-field',
        giEnabled: true,
        reflectionsEnabled: false,
        giIntensity: 1.5,
        raysPerProbe: 2,
        maxDistance: 32,
        skyColor: [0.35, 0.45, 0.65],
        skyIntensity: 1.0,
      }).unwrap();
      renderer.registerFeature(lumen.feature).unwrap();

      renderer.ensureMesh({ key: 'room-slab', ...createBoxMesh(6.0, 0.25, 6.0) }).unwrap();
      renderer.ensureMesh({ key: 'room-wall', ...createBoxMesh(0.25, 2.5, 6.0) }).unwrap();
      renderer
        .ensureMaterial({
          key: 'stone',
          baseColor: [0.82, 0.8, 0.76, 1],
          roughness: 0.85,
          metallic: 0,
        })
        .unwrap();
      const objects = [
        {
          entityId: 1,
          meshKey: 'room-slab',
          materialKey: 'stone',
          worldMatrix: translationMatrix(0, -0.25, 0),
        },
        {
          entityId: 2,
          meshKey: 'room-wall',
          materialKey: 'stone',
          worldMatrix: translationMatrix(-5.5, 2.2, 0),
        },
        {
          entityId: 3,
          meshKey: 'room-wall',
          materialKey: 'stone',
          worldMatrix: translationMatrix(5.5, 2.2, 0),
        },
      ];
      const lights = [
        {
          id: 1,
          kind: 'directional' as const,
          direction: [-0.5, -0.8, -0.3] as const,
          color: [1.0, 0.97, 0.92] as const,
          intensity: 4.0,
          castShadow: false,
        },
      ];

      const width = 64;
      const height = 64;
      const renderAndStats = (
        eye: readonly [number, number, number],
        target: readonly [number, number, number],
      ) => {
        const cam = makeCameraMatrices(eye, target, width / height);
        const pixels = new Uint8Array(
          renderer
            .renderWitnessFrame({
              width,
              height,
              camera: { ...cam, tonemap: 'aces' as const, exposure: 1.0 },
              objects,
              lights,
              ambientColor: [0, 0, 0] as const,
              mrtGBuffer: true,
            })
            .unwrap().image.pixels,
        );
        historyPool.advanceFrame();
        const stats = readRcStats(kernel, () => lumen.getRcStatsBufferId());
        expect(stats.maxProbes).toBe(8192);
        expect(stats.activeProbes + stats.freeProbes).toBe(stats.maxProbes);
        expect(stats.tracedThisFrame).toBeLessThanOrEqual(1024);
        return { pixels, stats };
      };

      // 1) Cold-start frame 0 + steady frames: sparse allocation, zero overflow, non-black GI.
      const f0 = renderAndStats([0, 1.6, 3.0], [0, 1.4, -4.0]);
      expect(f0.stats.frameIndex).toBe(1);
      expect(f0.stats.activeProbes).toBeGreaterThan(20);
      expect(f0.stats.activeProbes).toBeLessThan(f0.stats.maxProbes);
      expect(f0.stats.tracedThisFrame).toBeGreaterThan(0);
      expect(f0.stats.overflowCount).toBe(0);
      expect(measureRoiLuma(f0.pixels, width, 16, 48, 24, 56)).toBeGreaterThan(10);

      for (let f = 0; f < 4; f++) {
        const step = renderAndStats([0, 1.6, 3.0], [0, 1.4, -4.0]);
        expect(step.stats.overflowCount).toBe(0);
      }

      // 2) Pure 360-degree camera rotation around stationary origin -> ZERO clipmap eviction!
      for (let i = 0; i < 6; i++) {
        const ang = (i * Math.PI) / 3;
        const step = renderAndStats(
          [0, 1.6, 3.0],
          [Math.sin(ang) * 4.0, 1.4, 3.0 - Math.cos(ang) * 4.0],
        );
        expect(step.stats.freedThisFrame).toBe(0);
        expect(step.stats.overflowCount).toBe(0);
      }

      // 3) Multi-cell translation (> 5x L0 spacing) + resetHistory() -> conservation holds & frame-0 recovers.
      for (let i = 1; i <= 4; i++) {
        const step = renderAndStats([i * 1.5, 1.6, 3.0 + i * 1.5], [0, 1.4, -4.0]);
        expect(step.stats.overflowCount).toBe(0);
      }
      lumen.resetHistory();
      const postReset = renderAndStats([0, 1.6, 3.0], [0, 1.4, -4.0]);
      expect(postReset.stats.frameIndex).toBe(1);
      expect(postReset.stats.activeProbes).toBeGreaterThan(20);
      expect(postReset.stats.tracedThisFrame).toBeGreaterThan(0);
      expect(measureRoiLuma(postReset.pixels, width, 16, 48, 24, 56)).toBeGreaterThan(10);

      lumen.dispose();
      historyPool.dispose();
    } finally {
      session.dispose();
    }

    // 4) Tiny physical pool (rcMaxProbes=32): graceful overflow fallback with exact conservation.
    const tinySession = openNativeRayQuerySession({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      shadowMapSize: 512,
      defaultClearColor: [0, 0, 0, 1],
      defaultAmbientColor: [0, 0, 0],
    });
    if (tinySession === undefined) return;
    try {
      const { kernel: tk, renderer: tr } = tinySession;
      const thp = new TemporalHistoryPool(tk.assets);
      const tinyLumen = createLumenHwrtKernelFeature(tk.assets, {
        historyPool: thp,
        mode: 'irradiance-field',
        giEnabled: true,
        reflectionsEnabled: false,
        rcMaxProbes: 32,
        rcTraceBudget: 16,
        skyColor: [0.4, 0.5, 0.7],
        skyIntensity: 1.0,
      }).unwrap();
      tr.registerFeature(tinyLumen.feature).unwrap();
      tr.ensureMesh({ key: 'floor', ...createBoxMesh(6.0, 0.25, 6.0) }).unwrap();
      tr.ensureMaterial({
        key: 'm',
        baseColor: [0.8, 0.8, 0.8, 1],
        roughness: 0.8,
        metallic: 0,
      }).unwrap();
      const cam = makeCameraMatrices([0, 1.8, 3.5], [0, 0.5, -2.0], 1);
      for (let f = 0; f < 3; f++) {
        const res = tr
          .renderWitnessFrame({
            width: 64,
            height: 64,
            camera: { ...cam, tonemap: 'aces' as const, exposure: 1.0 },
            objects: [
              {
                entityId: 1,
                meshKey: 'floor',
                materialKey: 'm',
                worldMatrix: translationMatrix(0, -0.25, 0),
              },
            ],
            lights: [
              {
                id: 1,
                kind: 'directional' as const,
                direction: [-0.4, -0.8, -0.3] as const,
                color: [1, 1, 1] as const,
                intensity: 3.0,
                castShadow: false,
              },
            ],
            ambientColor: [0, 0, 0] as const,
            mrtGBuffer: true,
          })
          .unwrap();
        thp.advanceFrame();
        const st = readRcStats(tk, () => tinyLumen.getRcStatsBufferId());
        expect(st.maxProbes).toBe(32);
        expect(st.activeProbes).toBeLessThanOrEqual(32);
        expect(st.activeProbes + st.freeProbes).toBe(32);
        if (f === 0) expect(st.overflowCount).toBeGreaterThan(0);
        expect(res.image.pixels.byteLength).toBe(64 * 64 * 4);
      }
      tinyLumen.dispose();
      thp.dispose();
    } finally {
      tinySession.dispose();
    }
  }, 60_000);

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
    expect(maxDiff).toBeLessThanOrEqual(2);
  }, 60_000);

  it('preserves SH3 white-furnace energy conservation between screen-probe (RC cutoff) and irradiance-field modes', () => {
    const runMode = (mode: 'screen-probe' | 'irradiance-field'): number | undefined => {
      const session = openNativeRayQuerySession({
        headless: true,
        maxInFlight: 2,
        hdrFormat: 'rgba16float',
        shadowMapSize: 256,
        defaultClearColor: [0, 0, 0, 1],
        defaultAmbientColor: [0, 0, 0],
      });
      if (session === undefined) return undefined;
      const { kernel, renderer } = session;
      const hp = new TemporalHistoryPool(kernel.assets);
      const lumen = createLumenHwrtKernelFeature(kernel.assets, {
        historyPool: hp,
        mode,
        hardwareRayQuery: true,
        reflectionsEnabled: false,
        giIntensity: 1.0,
        aoIntensity: 0.0,
        skyColor: [1.0, 1.0, 1.0],
        skyIntensity: 1.0,
        maxDistance: 24,
      }).unwrap();
      try {
        renderer.registerFeature(lumen.feature).unwrap();
        renderer.ensureMesh({ key: 'plane', ...createBoxMesh(12.0, 0.2, 12.0) }).unwrap();
        renderer.ensureMesh({ key: 'pillar', ...createBoxMesh(0.25, 2.4, 0.25) }).unwrap();
        renderer
          .ensureMaterial({
            key: 'white',
            baseColor: [0.8, 0.8, 0.8, 1],
            roughness: 0.9,
            metallic: 0,
          })
          .unwrap();
        const cam = makeCameraMatrices([0, 2.4, 4.2], [0, 0.4, -1.0], 1);
        let lastPixels: Uint8Array = new Uint8Array(0);
        for (let f = 0; f < 5; f++) {
          const out = renderer
            .renderWitnessFrame({
              width: 96,
              height: 96,
              camera: { ...cam, tonemap: 'none' as const, exposure: 1.0 },
              objects: [
                {
                  entityId: 1,
                  meshKey: 'plane',
                  materialKey: 'white',
                  worldMatrix: translationMatrix(0, -0.1, 0),
                },
                {
                  entityId: 2,
                  meshKey: 'pillar',
                  materialKey: 'white',
                  worldMatrix: translationMatrix(-1.2, 1.1, -0.4),
                },
              ],
              lights: [
                {
                  id: 1,
                  kind: 'directional' as const,
                  direction: [0, -1, 0] as const,
                  color: [1, 1, 1] as const,
                  intensity: 0.0,
                  castShadow: false,
                },
              ],
              ambientColor: [0, 0, 0] as const,
              mrtGBuffer: true,
            })
            .unwrap();
          lastPixels = new Uint8Array(out.image.pixels);
        }
        // Sample open flat floor patch away from the pillar (bottom-right quadrant).
        let sum = 0;
        let count = 0;
        for (let y = 58; y < 86; y++) {
          for (let x = 52; x < 84; x++) {
            const idx = (y * 96 + x) * 4;
            sum +=
              0.2126 * (lastPixels[idx] ?? 0) +
              0.7152 * (lastPixels[idx + 1] ?? 0) +
              0.0722 * (lastPixels[idx + 2] ?? 0);
            count++;
          }
        }
        return sum / Math.max(count, 1);
      } finally {
        lumen.dispose();
        hp.dispose();
        renderer.dispose();
        kernel.dispose();
      }
    };
    const spLuma = runMode('screen-probe');
    if (spLuma === undefined) return;
    const ifLuma = runMode('irradiance-field');
    expect(ifLuma).toBeDefined();
    // Both modes must preserve white-furnace energy cleanly (no 2x boost, no blackout cliff).
    expect(spLuma).toBeGreaterThan(150);
    expect(ifLuma ?? 0).toBeGreaterThan(150);
    expect(Math.abs(spLuma - (ifLuma ?? 0))).toBeLessThan(35);
  }, 60_000);

  it('preserves sharp mirror reflections and smooth glossy reflections via full-res 5-tap resolve and packed temporal denoiser', () => {
    const runFloorRoughness = (roughness: number) => {
      const session = openNativeRayQuerySession({
        headless: true,
        maxInFlight: 2,
        hdrFormat: 'rgba16float',
        shadowMapSize: 256,
        defaultClearColor: [0, 0, 0, 1],
        defaultAmbientColor: [0, 0, 0],
      });
      if (session === undefined) return undefined;
      const { kernel, renderer } = session;
      const hp = new TemporalHistoryPool(kernel.assets);
      const lumen = createLumenHwrtKernelFeature(kernel.assets, {
        historyPool: hp,
        mode: 'screen-probe',
        hardwareRayQuery: true,
        reflectionsEnabled: true,
        giIntensity: 0.0,
        reflectionsIntensity: 1.0,
        maxReflectionRoughness: 0.45,
        skyColor: [0.05, 0.05, 0.05],
        skyIntensity: 0.2,
        maxDistance: 24,
      }).unwrap();
      try {
        renderer.registerFeature(lumen.feature).unwrap();
        renderer.ensureMesh({ key: 'floor', ...createBoxMesh(8.0, 0.1, 8.0) }).unwrap();
        renderer.ensureMesh({ key: 'panel', ...createBoxMesh(2.0, 2.0, 0.15) }).unwrap();
        renderer
          .ensureMaterial({
            key: 'floor-mat',
            baseColor: [0.95, 0.95, 0.95, 1],
            roughness,
            metallic: 1.0,
          })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'red-emissive',
            baseColor: [1.0, 0.05, 0.05, 1],
            emissive: [4.0, 0.0, 0.0],
            roughness: 0.9,
            metallic: 0.0,
          })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'blue-emissive',
            baseColor: [0.05, 0.05, 1.0, 1],
            emissive: [0.0, 0.0, 4.0],
            roughness: 0.9,
            metallic: 0.0,
          })
          .unwrap();
        const cam = makeCameraMatrices([0, 1.6, 4.0], [0, 0.2, -1.5], 1);
        let lastPixels: Uint8Array = new Uint8Array(0);
        for (let f = 0; f < 8; f++) {
          const out = renderer
            .renderWitnessFrame({
              width: 96,
              height: 96,
              camera: { ...cam, tonemap: 'aces' as const, exposure: 1.0 },
              objects: [
                {
                  entityId: 1,
                  meshKey: 'floor',
                  materialKey: 'floor-mat',
                  worldMatrix: translationMatrix(0, -0.1, 0),
                },
                {
                  entityId: 2,
                  meshKey: 'panel',
                  materialKey: 'red-emissive',
                  worldMatrix: translationMatrix(-2.2, 2.0, -3.5),
                },
                {
                  entityId: 3,
                  meshKey: 'panel',
                  materialKey: 'blue-emissive',
                  worldMatrix: translationMatrix(2.2, 2.0, -3.5),
                },
              ],
              lights: [
                {
                  id: 1,
                  kind: 'directional' as const,
                  direction: [0, -1, 0] as const,
                  color: [1, 1, 1] as const,
                  intensity: 0.0,
                  castShadow: false,
                },
              ],
              ambientColor: [0, 0, 0] as const,
              mrtGBuffer: true,
            })
            .unwrap();
          lastPixels = new Uint8Array(out.image.pixels);
        }
        const sampleRgb = (x0: number, x1: number, y0: number, y1: number) => {
          let r = 0;
          let g = 0;
          let b = 0;
          let n = 0;
          for (let y = y0; y < y1; y++) {
            for (let x = x0; x < x1; x++) {
              const idx = (y * 96 + x) * 4;
              r += lastPixels[idx] ?? 0;
              g += lastPixels[idx + 1] ?? 0;
              b += lastPixels[idx + 2] ?? 0;
              n++;
            }
          }
          return { r: r / Math.max(n, 1), g: g / Math.max(n, 1), b: b / Math.max(n, 1) };
        };
        return {
          left: sampleRgb(12, 40, 62, 86),
          right: sampleRgb(56, 84, 62, 86),
        };
      } finally {
        lumen.dispose();
        hp.dispose();
        renderer.dispose();
        kernel.dispose();
      }
    };
    const mirror = runFloorRoughness(0.04);
    if (mirror === undefined) return;
    const glossy = runFloorRoughness(0.22);
    expect(glossy).toBeDefined();
    // Mirror floor reflects the red left panel on the left and the blue right panel on the right crisply.
    expect(mirror.left.r).toBeGreaterThan(mirror.left.b + 40);
    expect(mirror.right.b).toBeGreaterThan(mirror.right.r + 40);
    // Glossy floor preserves directional color separation cleanly after 5-tap resolve + temporal + spatial.
    expect(glossy?.left.r ?? 0).toBeGreaterThan((glossy?.left.b ?? 0) + 25);
    expect(glossy?.right.b ?? 0).toBeGreaterThan((glossy?.right.r ?? 0) + 25);
  }, 60_000);

  it('samples per-hit bindless textures with barycentric UVs and updates cleanly on texture replacement', () => {
    if (!isNativeRenderKernelAvailable()) return;
    const createUvQuadMesh = (hx: number, hy: number) => {
      const positions = new Float32Array([-hx, -hy, 0, hx, -hy, 0, hx, hy, 0, -hx, hy, 0]);
      const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
      const uvs = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
      const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
      const packed = packKernelMeshChannels(positions, normals, uvs);
      return {
        vertices: packed.vertices,
        indices,
        boundsMin: [-hx, -hy, -0.05] as const,
        boundsMax: [hx, hy, 0.05] as const,
      };
    };
    const makeSplitRgba = (
      left: readonly [number, number, number, number],
      right: readonly [number, number, number, number],
    ) => {
      const bytes = new Uint8Array(64 * 64 * 4);
      for (let y = 0; y < 64; y++) {
        for (let x = 0; x < 64; x++) {
          const c = x < 32 ? left : right;
          const off = (y * 64 + x) * 4;
          bytes[off] = c[0];
          bytes[off + 1] = c[1];
          bytes[off + 2] = c[2];
          bytes[off + 3] = c[3];
        }
      }
      return bytes;
    };
    const session = openNativeRayQuerySession({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      shadowMapSize: 256,
      defaultClearColor: [0, 0, 0, 1],
      defaultAmbientColor: [0, 0, 0],
    });
    if (session === undefined) return;
    const { kernel, renderer } = session;
    const hp = new TemporalHistoryPool(kernel.assets);
    const lumen = createLumenHwrtKernelFeature(kernel.assets, {
      historyPool: hp,
      mode: 'screen-probe',
      hardwareRayQuery: true,
      reflectionsEnabled: true,
      giIntensity: 0.0,
      reflectionsIntensity: 1.0,
      maxReflectionRoughness: 0.45,
      skyColor: [0, 0, 0],
      skyIntensity: 0.0,
      maxDistance: 32,
    }).unwrap();
    try {
      renderer.registerFeature(lumen.feature).unwrap();
      renderer.ensureMesh({ key: 'floor', ...createBoxMesh(8.0, 0.1, 8.0) }).unwrap();
      renderer.ensureMesh({ key: 'wall', ...createUvQuadMesh(4.2, 2.5) }).unwrap();
      renderer
        .ensureTexture({
          key: 'split-tex',
          width: 64,
          height: 64,
          rgbaBytes: makeSplitRgba([255, 8, 8, 255], [8, 8, 255, 255]),
          srgb: false,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mirror-floor',
          baseColor: [0.95, 0.95, 0.95, 1],
          roughness: 0.04,
          metallic: 1.0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'split-wall',
          baseColor: [1.0, 1.0, 1.0, 1],
          baseColorTextureKey: 'split-tex',
          roughness: 0.85,
          metallic: 0.0,
        })
        .unwrap();
      const cam = makeCameraMatrices([0, 1.6, 4.0], [0, 0.2, -1.5], 1);
      const renderAndSample = (frames: number) => {
        let lastPixels: Uint8Array = new Uint8Array(0);
        for (let f = 0; f < frames; f++) {
          const out = renderer
            .renderWitnessFrame({
              width: 96,
              height: 96,
              camera: { ...cam, tonemap: 'aces' as const, exposure: 1.0 },
              objects: [
                {
                  entityId: 1,
                  meshKey: 'floor',
                  materialKey: 'mirror-floor',
                  worldMatrix: translationMatrix(0, -0.1, 0),
                },
                {
                  entityId: 2,
                  meshKey: 'wall',
                  materialKey: 'split-wall',
                  worldMatrix: translationMatrix(0, 2.2, -3.5),
                },
              ],
              lights: [
                {
                  id: 1,
                  kind: 'directional' as const,
                  direction: [0, -0.25, -1] as const,
                  color: [1, 1, 1] as const,
                  intensity: 6.0,
                  castShadow: false,
                },
              ],
              ambientColor: [0, 0, 0] as const,
              mrtGBuffer: true,
            })
            .unwrap();
          lastPixels = new Uint8Array(out.image.pixels);
        }
        const sampleRgb = (x0: number, x1: number, y0: number, y1: number) => {
          let r = 0;
          let g = 0;
          let b = 0;
          let n = 0;
          for (let y = y0; y < y1; y++) {
            for (let x = x0; x < x1; x++) {
              const idx = (y * 96 + x) * 4;
              r += lastPixels[idx] ?? 0;
              g += lastPixels[idx + 1] ?? 0;
              b += lastPixels[idx + 2] ?? 0;
              n++;
            }
          }
          return { r: r / Math.max(n, 1), g: g / Math.max(n, 1), b: b / Math.max(n, 1) };
        };
        return { left: sampleRgb(12, 38, 62, 86), right: sampleRgb(58, 84, 62, 86) };
      };
      const splitRes = renderAndSample(6);
      expect(splitRes.left.r).toBeGreaterThan(splitRes.left.b + 40);
      expect(splitRes.right.b).toBeGreaterThan(splitRes.right.r + 40);

      // Replace the texture with solid green and confirm bindless table updates cleanly.
      renderer
        .updateTexture({
          key: 'split-tex',
          width: 64,
          height: 64,
          rgbaBytes: makeSplitRgba([8, 255, 8, 255], [8, 255, 8, 255]),
          srgb: false,
        })
        .unwrap();
      lumen.resetHistory();
      const greenRes = renderAndSample(6);
      expect(greenRes.left.g).toBeGreaterThan(greenRes.left.r + 35);
      expect(greenRes.right.g).toBeGreaterThan(greenRes.right.b + 35);
    } finally {
      lumen.dispose();
      hp.dispose();
      renderer.dispose();
      kernel.dispose();
    }
  }, 60_000);

  it('passes primary and shadow HWRT rays through alpha-masked cutouts while blocking opaque regions', () => {
    if (!isNativeRenderKernelAvailable()) return;
    const createUvQuadMesh = (hx: number, hy: number) => {
      const positions = new Float32Array([-hx, -hy, 0, hx, -hy, 0, hx, hy, 0, -hx, hy, 0]);
      const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
      const uvs = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
      const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
      const packed = packKernelMeshChannels(positions, normals, uvs);
      return {
        vertices: packed.vertices,
        indices,
        boundsMin: [-hx, -hy, -0.05] as const,
        boundsMax: [hx, hy, 0.05] as const,
      };
    };
    const maskBytes = new Uint8Array(64 * 64 * 4);
    for (let y = 0; y < 64; y++) {
      for (let x = 0; x < 64; x++) {
        const off = (y * 64 + x) * 4;
        if (x < 32) {
          maskBytes[off] = 255;
          maskBytes[off + 1] = 10;
          maskBytes[off + 2] = 10;
          maskBytes[off + 3] = 255;
        } else {
          maskBytes[off] = 0;
          maskBytes[off + 1] = 0;
          maskBytes[off + 2] = 0;
          maskBytes[off + 3] = 0;
        }
      }
    }
    const session = openNativeRayQuerySession({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      shadowMapSize: 256,
      defaultClearColor: [0, 0, 0, 1],
      defaultAmbientColor: [0, 0, 0],
    });
    if (session === undefined) return;
    const { kernel, renderer } = session;
    const hp = new TemporalHistoryPool(kernel.assets);
    const lumen = createLumenHwrtKernelFeature(kernel.assets, {
      historyPool: hp,
      mode: 'screen-probe',
      hardwareRayQuery: true,
      reflectionsEnabled: true,
      giIntensity: 0.0,
      reflectionsIntensity: 1.0,
      maxReflectionRoughness: 0.45,
      skyColor: [0, 0, 0],
      skyIntensity: 0.0,
      maxDistance: 32,
    }).unwrap();
    try {
      renderer.registerFeature(lumen.feature).unwrap();
      renderer.ensureMesh({ key: 'floor', ...createBoxMesh(8.0, 0.1, 8.0) }).unwrap();
      renderer.ensureMesh({ key: 'quad', ...createUvQuadMesh(4.2, 2.5) }).unwrap();
      renderer
        .ensureTexture({
          key: 'mask-tex',
          width: 64,
          height: 64,
          rgbaBytes: maskBytes,
          srgb: false,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mirror-floor',
          baseColor: [0.95, 0.95, 0.95, 1],
          roughness: 0.04,
          metallic: 1.0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'masked-screen',
          baseColor: [1.0, 1.0, 1.0, 1],
          baseColorTextureKey: 'mask-tex',
          alphaMode: 'mask',
          alphaCutoff: 0.5,
          doubleSided: true,
          roughness: 0.85,
          metallic: 0.0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'white-back',
          baseColor: [0.95, 0.95, 0.95, 1],
          roughness: 0.85,
          metallic: 0.0,
        })
        .unwrap();
      const cam = makeCameraMatrices([0, 1.6, 4.0], [0, 0.2, -1.5], 1);
      let lastPixels: Uint8Array = new Uint8Array(0);
      for (let f = 0; f < 6; f++) {
        const out = renderer
          .renderWitnessFrame({
            width: 96,
            height: 96,
            camera: { ...cam, tonemap: 'aces' as const, exposure: 1.0 },
            objects: [
              {
                entityId: 1,
                meshKey: 'floor',
                materialKey: 'mirror-floor',
                worldMatrix: translationMatrix(0, -0.1, 0),
              },
              {
                entityId: 2,
                meshKey: 'quad',
                materialKey: 'masked-screen',
                worldMatrix: translationMatrix(0, 2.2, -2.5),
              },
              {
                entityId: 3,
                meshKey: 'quad',
                materialKey: 'white-back',
                worldMatrix: translationMatrix(0, 2.2, -3.8),
              },
            ],
            lights: [
              {
                id: 1,
                kind: 'directional' as const,
                direction: [0, -0.2, -1] as const,
                color: [1, 1, 1] as const,
                intensity: 6.0,
                castShadow: false,
              },
            ],
            ambientColor: [0, 0, 0] as const,
            mrtGBuffer: true,
          })
          .unwrap();
        lastPixels = new Uint8Array(out.image.pixels);
      }
      const sampleRgb = (x0: number, x1: number, y0: number, y1: number) => {
        let r = 0;
        let g = 0;
        let b = 0;
        let n = 0;
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const idx = (y * 96 + x) * 4;
            r += lastPixels[idx] ?? 0;
            g += lastPixels[idx + 1] ?? 0;
            b += lastPixels[idx + 2] ?? 0;
            n++;
          }
        }
        return { r: r / Math.max(n, 1), g: g / Math.max(n, 1), b: b / Math.max(n, 1) };
      };
      const left = sampleRgb(12, 36, 62, 86);
      const right = sampleRgb(60, 84, 62, 86);
      // Left half hits opaque red masked surface.
      expect(left.r).toBeGreaterThan(left.b + 40);
      expect(left.r).toBeGreaterThan(left.g + 40);
      // Right half passes both primary and sun-shadow rays through the alpha=0 cutout to the sunlit white back wall.
      expect(right.r).toBeGreaterThan(80);
      expect(right.g).toBeGreaterThan(80);
      expect(right.b).toBeGreaterThan(80);
      expect(Math.abs(right.r - right.b)).toBeLessThan(25);
    } finally {
      lumen.dispose();
      hp.dispose();
      renderer.dispose();
      kernel.dispose();
    }
  }, 60_000);

  it('evaluates real doubleSided opaque backfaces while rejecting single-sided backfaces', () => {
    if (!isNativeRenderKernelAvailable()) return;
    const createBackFacingQuad = (hx: number, hy: number) => {
      // Wound so geometric face normal points -Z (away from floor/sun at +Z).
      const positions = new Float32Array([-hx, -hy, 0, -hx, hy, 0, hx, hy, 0, hx, -hy, 0]);
      const normals = new Float32Array([0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1]);
      const uvs = new Float32Array([0, 0, 0, 1, 1, 1, 1, 0]);
      const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
      const packed = packKernelMeshChannels(positions, normals, uvs);
      return {
        vertices: packed.vertices,
        indices,
        boundsMin: [-hx, -hy, -0.05] as const,
        boundsMax: [hx, hy, 0.05] as const,
      };
    };
    const runBackface = (doubleSided: boolean) => {
      const session = openNativeRayQuerySession({
        headless: true,
        maxInFlight: 2,
        hdrFormat: 'rgba16float',
        shadowMapSize: 256,
        defaultClearColor: [0, 0, 0, 1],
        defaultAmbientColor: [0, 0, 0],
      });
      if (session === undefined) return undefined;
      const { kernel, renderer } = session;
      const hp = new TemporalHistoryPool(kernel.assets);
      const lumen = createLumenHwrtKernelFeature(kernel.assets, {
        historyPool: hp,
        mode: 'screen-probe',
        hardwareRayQuery: true,
        reflectionsEnabled: true,
        giIntensity: 0.0,
        reflectionsIntensity: 1.0,
        maxReflectionRoughness: 0.45,
        skyColor: [0, 0, 0],
        skyIntensity: 0.0,
        maxDistance: 32,
      }).unwrap();
      try {
        renderer.registerFeature(lumen.feature).unwrap();
        renderer.ensureMesh({ key: 'floor', ...createBoxMesh(8.0, 0.1, 8.0) }).unwrap();
        renderer.ensureMesh({ key: 'curtain', ...createBackFacingQuad(4.2, 2.5) }).unwrap();
        renderer
          .ensureMaterial({
            key: 'mirror-floor',
            baseColor: [0.95, 0.95, 0.95, 1],
            roughness: 0.04,
            metallic: 1.0,
          })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'curtain-mat',
            baseColor: [0.95, 0.05, 0.05, 1],
            alphaMode: 'opaque',
            doubleSided,
            roughness: 0.85,
            metallic: 0.0,
          })
          .unwrap();
        const cam = makeCameraMatrices([0, 1.6, 4.0], [0, 0.2, -1.5], 1);
        let lastPixels: Uint8Array = new Uint8Array(0);
        for (let f = 0; f < 6; f++) {
          const out = renderer
            .renderWitnessFrame({
              width: 96,
              height: 96,
              camera: { ...cam, tonemap: 'aces' as const, exposure: 1.0 },
              objects: [
                {
                  entityId: 1,
                  meshKey: 'floor',
                  materialKey: 'mirror-floor',
                  worldMatrix: translationMatrix(0, -0.1, 0),
                },
                {
                  entityId: 2,
                  meshKey: 'curtain',
                  materialKey: 'curtain-mat',
                  worldMatrix: translationMatrix(0, 2.2, -3.5),
                },
              ],
              lights: [
                {
                  id: 1,
                  kind: 'directional' as const,
                  direction: [0, -0.2, -1] as const,
                  color: [1, 1, 1] as const,
                  intensity: 6.0,
                  castShadow: false,
                },
              ],
              ambientColor: [0, 0, 0] as const,
              mrtGBuffer: true,
            })
            .unwrap();
          lastPixels = new Uint8Array(out.image.pixels);
        }
        let r = 0;
        let b = 0;
        let n = 0;
        for (let y = 62; y < 86; y++) {
          for (let x = 24; x < 72; x++) {
            const idx = (y * 96 + x) * 4;
            r += lastPixels[idx] ?? 0;
            b += lastPixels[idx + 2] ?? 0;
            n++;
          }
        }
        return { r: r / Math.max(n, 1), b: b / Math.max(n, 1) };
      } finally {
        lumen.dispose();
        hp.dispose();
        renderer.dispose();
        kernel.dispose();
      }
    };
    const single = runBackface(false);
    if (single === undefined) return;
    const dbl = runBackface(true);
    expect(dbl).toBeDefined();
    // Single-sided backface rejects radiance (neutral specular only, zero red bounce).
    expect(Math.abs(single.r - single.b)).toBeLessThan(8);
    // Double-sided opaque backface bounces bright sunlit red onto the mirror floor.
    expect(dbl?.r ?? 0).toBeGreaterThan(single.r + 45);
    expect(dbl?.r ?? 0).toBeGreaterThan((dbl?.b ?? 0) + 45);
  }, 60_000);

  it('evaluates zero-sun Point, Spot and Rect local lights via s_light_tree in Reflections and Screen Probe GI', () => {
    if (!isNativeRenderKernelAvailable()) return;
    const session = openNativeRayQuerySession({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      shadowMapSize: 256,
      defaultClearColor: [0, 0, 0, 1],
      defaultAmbientColor: [0, 0, 0],
    });
    if (session === undefined) return;
    const { kernel, renderer } = session;
    const hp = new TemporalHistoryPool(kernel.assets);
    const lumen = createLumenHwrtKernelFeature(kernel.assets, {
      historyPool: hp,
      mode: 'screen-probe',
      hardwareRayQuery: true,
      reflectionsEnabled: true,
      giIntensity: 0.0,
      reflectionsIntensity: 1.0,
      maxReflectionRoughness: 0.45,
      skyColor: [0, 0, 0],
      skyIntensity: 0.0,
      maxDistance: 32,
    }).unwrap();
    try {
      renderer.registerFeature(lumen.feature).unwrap();
      renderer.ensureMesh({ key: 'floor', ...createBoxMesh(9.0, 0.1, 8.0) }).unwrap();
      renderer.ensureMesh({ key: 'wall', ...createBoxMesh(9.0, 4.0, 0.2) }).unwrap();
      renderer.ensureMesh({ key: 'divider', ...createBoxMesh(0.15, 4.0, 2.0) }).unwrap();
      renderer
        .ensureMaterial({
          key: 'mirror-floor',
          baseColor: [0.95, 0.95, 0.95, 1],
          roughness: 0.04,
          metallic: 1.0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'white-wall',
          baseColor: [0.9, 0.9, 0.9, 1],
          roughness: 0.85,
          metallic: 0.0,
        })
        .unwrap();
      const cam = makeCameraMatrices([0, 2.6, 3.0], [0, 0.0, -0.4], 1);
      const localLights = [
        // Left bay: Red Point light
        {
          id: 10,
          kind: 'point' as const,
          position: [-2.4, 2.2, -2.2] as const,
          color: [1.0, 0.0, 0.0] as const,
          intensity: 10.0,
          range: 3.0,
          decay: 2.0,
          castShadow: false,
        },
        // Center bay: Green Spot light aimed straight at center wall (-Z)
        {
          id: 11,
          kind: 'spot' as const,
          position: [0.0, 2.2, -1.6] as const,
          direction: [0.0, 0.0, -1.0] as const,
          color: [0.0, 1.0, 0.0] as const,
          intensity: 14.0,
          range: 4.2,
          outerConeCos: 0.82,
          innerConeCos: 0.94,
          decay: 2.0,
          castShadow: false,
        },
        // Right bay: Blue Rect area light facing -Z (cross(-X, +Y) = -Z)
        {
          id: 12,
          kind: 'rect' as const,
          position: [2.4, 2.2, -2.2] as const,
          direction: [-1.0, 0.0, 0.0] as const,
          range: 0.8,
          rectHalfHeight: [0.0, 1.0, 0.0, 0.8] as const,
          color: [0.0, 0.0, 1.0] as const,
          intensity: 4.5,
          castShadow: false,
        },
      ];
      const objects = [
        {
          entityId: 1,
          meshKey: 'floor',
          materialKey: 'mirror-floor',
          worldMatrix: translationMatrix(0, -0.1, 0),
        },
        {
          entityId: 2,
          meshKey: 'wall',
          materialKey: 'white-wall',
          worldMatrix: translationMatrix(0, 3.0, -3.5),
        },
        {
          entityId: 3,
          meshKey: 'divider',
          materialKey: 'white-wall',
          worldMatrix: translationMatrix(-1.2, 3.0, -2.5),
        },
        {
          entityId: 4,
          meshKey: 'divider',
          materialKey: 'white-wall',
          worldMatrix: translationMatrix(1.2, 3.0, -2.5),
        },
      ];
      let lastPixels: Uint8Array = new Uint8Array(0);
      for (let f = 0; f < 6; f++) {
        const out = renderer
          .renderWitnessFrame({
            width: 96,
            height: 96,
            camera: { ...cam, tonemap: 'aces' as const, exposure: 1.0 },
            objects,
            lights: localLights,
            ambientColor: [0, 0, 0] as const,
            mrtGBuffer: true,
          })
          .unwrap();
        lastPixels = new Uint8Array(out.image.pixels);
      }
      const sampleRgb = (x0: number, x1: number, y0: number, y1: number) => {
        let r = 0;
        let g = 0;
        let b = 0;
        let n = 0;
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const idx = (y * 96 + x) * 4;
            r += lastPixels[idx] ?? 0;
            g += lastPixels[idx + 1] ?? 0;
            b += lastPixels[idx + 2] ?? 0;
            n++;
          }
        }
        return { r: r / Math.max(n, 1), g: g / Math.max(n, 1), b: b / Math.max(n, 1) };
      };
      const left = sampleRgb(10, 28, 38, 62);
      const center = sampleRgb(39, 57, 38, 62);
      const right = sampleRgb(68, 86, 38, 62);
      // Left bay reflected via PointLight must be vivid red.
      expect(left.r).toBeGreaterThan(left.g + 35);
      expect(left.r).toBeGreaterThan(left.b + 35);
      // Center bay reflected via SpotLight must be vivid green.
      expect(center.g).toBeGreaterThan(center.r + 35);
      expect(center.g).toBeGreaterThan(center.b + 35);
      // Right bay reflected via RectLight must be vivid blue.
      expect(right.b).toBeGreaterThan(right.r + 35);
      expect(right.b).toBeGreaterThan(right.g + 25);

      // Also verify Screen Probe Diffuse GI bounces a zero-sun PointLight onto an occluded matte floor.
      lumen.setParams({
        giIntensity: 2.0,
        reflectionsEnabled: false,
        reflectionsIntensity: 0.0,
      });
      lumen.resetHistory();
      renderer
        .ensureMaterial({
          key: 'matte-floor',
          baseColor: [0.9, 0.9, 0.9, 1],
          roughness: 0.92,
          metallic: 0.0,
        })
        .unwrap();
      let giPixels: Uint8Array = new Uint8Array(0);
      for (let f = 0; f < 10; f++) {
        const out = renderer
          .renderWitnessFrame({
            width: 96,
            height: 96,
            camera: { ...cam, tonemap: 'aces' as const, exposure: 1.0 },
            objects: [
              {
                entityId: 1,
                meshKey: 'floor',
                materialKey: 'matte-floor',
                worldMatrix: translationMatrix(0, -0.1, 0),
              },
              {
                entityId: 2,
                meshKey: 'wall',
                materialKey: 'white-wall',
                worldMatrix: translationMatrix(0, 2.0, -3.5),
              },
            ],
            lights: [
              {
                id: 20,
                kind: 'point' as const,
                position: [0.0, 2.4, -2.5] as const,
                color: [1.0, 0.05, 0.05] as const,
                intensity: 50.0,
                range: 2.4, // reaches the wall (d=1.0m) but NOT the near floor (d>2.4m)!
                decay: 2.0,
                castShadow: false,
              },
            ],
            ambientColor: [0, 0, 0] as const,
            mrtGBuffer: true,
          })
          .unwrap();
        giPixels = new Uint8Array(out.image.pixels);
      }
      let gr = 0;
      let gb = 0;
      let gn = 0;
      for (let y = 74; y < 90; y++) {
        for (let x = 28; x < 68; x++) {
          const idx = (y * 96 + x) * 4;
          gr += giPixels[idx] ?? 0;
          gb += giPixels[idx + 2] ?? 0;
          gn++;
        }
      }
      gr /= Math.max(gn, 1);
      gb /= Math.max(gn, 1);
      // Foreground matte floor (outside the point light's 2.4m range) receives red GI bounce from the wall.
      expect(gr).toBeGreaterThan(gb + 18);
    } finally {
      lumen.dispose();
      hp.dispose();
      renderer.dispose();
      kernel.dispose();
    }
  }, 60_000);

  it('evaluates back-lit Two-Sided Foliage transmission without self-shadowing in HWRT hit lighting', () => {
    if (!isNativeRenderKernelAvailable()) return;
    const createFrontQuad = (hx: number, hy: number) => {
      const positions = new Float32Array([-hx, -hy, 0, hx, -hy, 0, hx, hy, 0, -hx, hy, 0]);
      const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
      const uvs = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
      const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
      const packed = packKernelMeshChannels(positions, normals, uvs);
      return {
        vertices: packed.vertices,
        indices,
        boundsMin: [-hx, -hy, -0.05] as const,
        boundsMax: [hx, hy, 0.05] as const,
      };
    };
    const runFoliage = (twoSidedFoliage: boolean) => {
      const session = openNativeRayQuerySession({
        headless: true,
        maxInFlight: 2,
        hdrFormat: 'rgba16float',
        shadowMapSize: 256,
        defaultClearColor: [0, 0, 0, 1],
        defaultAmbientColor: [0, 0, 0],
      });
      if (session === undefined) return undefined;
      const { kernel, renderer } = session;
      const hp = new TemporalHistoryPool(kernel.assets);
      const lumen = createLumenHwrtKernelFeature(kernel.assets, {
        historyPool: hp,
        mode: 'screen-probe',
        hardwareRayQuery: true,
        reflectionsEnabled: true,
        giIntensity: 0.0,
        reflectionsIntensity: 1.0,
        maxReflectionRoughness: 0.45,
        skyColor: [0, 0, 0],
        skyIntensity: 0.0,
        maxDistance: 32,
      }).unwrap();
      try {
        renderer.registerFeature(lumen.feature).unwrap();
        renderer.ensureMesh({ key: 'floor', ...createBoxMesh(8.0, 0.1, 8.0) }).unwrap();
        renderer.ensureMesh({ key: 'leaf-wall', ...createFrontQuad(4.2, 2.5) }).unwrap();
        renderer
          .ensureMaterial({
            key: 'mirror-floor',
            baseColor: [0.95, 0.95, 0.95, 1],
            roughness: 0.04,
            metallic: 1.0,
          })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'leaf-mat',
            baseColor: [0.15, 0.25, 0.12, 1],
            doubleSided: true,
            roughness: 0.75,
            metallic: 0.0,
            ...(twoSidedFoliage
              ? {
                  shadingModel: 'two-sided-foliage' as const,
                  twoSidedFoliage: true,
                  diffuseTransmission: 0.85,
                  diffuseTransmissionColor: [0.05, 0.95, 0.05] as const,
                }
              : {}),
          })
          .unwrap();
        const cam = makeCameraMatrices([0, 2.6, 3.0], [0, 0.0, -0.4], 1);
        let lastPixels: Uint8Array = new Uint8Array(0);
        for (let f = 0; f < 6; f++) {
          const out = renderer
            .renderWitnessFrame({
              width: 96,
              height: 96,
              camera: { ...cam, tonemap: 'aces' as const, exposure: 1.0 },
              objects: [
                {
                  entityId: 1,
                  meshKey: 'floor',
                  materialKey: 'mirror-floor',
                  worldMatrix: translationMatrix(0, -0.1, 0),
                },
                {
                  entityId: 2,
                  meshKey: 'leaf-wall',
                  materialKey: 'leaf-mat',
                  worldMatrix: translationMatrix(0, 3.0, -3.5),
                },
              ],
              // Sun shines from BEHIND the leaf wall (+Z travel dir => toward-sun L = [0, 0, -1], so dot(N, L) = -1 < 0!).
              lights: [
                {
                  id: 1,
                  kind: 'directional' as const,
                  direction: [0.0, 0.0, 1.0] as const,
                  color: [1.0, 1.0, 1.0] as const,
                  intensity: 2.5,
                  castShadow: false,
                },
              ],
              ambientColor: [0, 0, 0] as const,
              mrtGBuffer: true,
            })
            .unwrap();
          lastPixels = new Uint8Array(out.image.pixels);
        }
        let r = 0;
        let g = 0;
        let b = 0;
        let n = 0;
        for (let y = 38; y < 62; y++) {
          for (let x = 24; x < 72; x++) {
            const idx = (y * 96 + x) * 4;
            r += lastPixels[idx] ?? 0;
            g += lastPixels[idx + 1] ?? 0;
            b += lastPixels[idx + 2] ?? 0;
            n++;
          }
        }
        return { r: r / Math.max(n, 1), g: g / Math.max(n, 1), b: b / Math.max(n, 1) };
      } finally {
        lumen.dispose();
        hp.dispose();
        renderer.dispose();
        kernel.dispose();
      }
    };
    const opaqueLeaf = runFoliage(false);
    if (opaqueLeaf === undefined) return;
    const sssLeaf = runFoliage(true);
    expect(sssLeaf).toBeDefined();
    // Standard opaque back-lit wall has zero direct reflection onto the mirror floor.
    expect(opaqueLeaf.g).toBeLessThan(15);
    // Two-Sided Foliage transmits bright green light from behind the leaf wall without self-shadowing!
    expect(sssLeaf?.g ?? 0).toBeGreaterThan(opaqueLeaf.g + 55);
    expect(sssLeaf?.g ?? 0).toBeGreaterThan((sssLeaf?.r ?? 0) + 35);
    expect(sssLeaf?.g ?? 0).toBeGreaterThan((sssLeaf?.b ?? 0) + 40);
  }, 60_000);

  it('traces 2-bounce recursive GGX mirror reflections with maxReflectionBounces=2 vs 1', () => {
    if (!isNativeRenderKernelAvailable()) return;
    const runMirrorBounce = (maxReflectionBounces: 1 | 2, wallRoughness: number) => {
      const session = openNativeRayQuerySession({
        headless: true,
        maxInFlight: 2,
        hdrFormat: 'rgba16float',
        shadowMapSize: 256,
        defaultClearColor: [0, 0, 0, 1],
        defaultAmbientColor: [0, 0, 0],
      });
      if (session === undefined) return undefined;
      const { kernel, renderer } = session;
      const hp = new TemporalHistoryPool(kernel.assets);
      const lumen = createLumenHwrtKernelFeature(kernel.assets, {
        historyPool: hp,
        mode: 'screen-probe',
        hardwareRayQuery: true,
        reflectionsEnabled: true,
        giIntensity: 0.0,
        reflectionsIntensity: 1.0,
        maxReflectionRoughness: 0.45,
        maxReflectionBounces,
        skyColor: [0, 0, 0],
        skyIntensity: 0.0,
        maxDistance: 40,
      }).unwrap();
      try {
        renderer.registerFeature(lumen.feature).unwrap();
        renderer.ensureMesh({ key: 'floor', ...createBoxMesh(8.0, 0.1, 8.0) }).unwrap();
        renderer.ensureMesh({ key: 'wall', ...createBoxMesh(10.0, 6.0, 0.2) }).unwrap();
        renderer.ensureMesh({ key: 'target', ...createBoxMesh(1.4, 1.4, 0.2) }).unwrap();
        renderer
          .ensureMaterial({
            key: 'mirror-floor',
            baseColor: [0.96, 0.96, 0.96, 1],
            roughness: 0.04,
            metallic: 1.0,
          })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'mirror-wall',
            baseColor: [0.96, 0.96, 0.96, 1],
            roughness: wallRoughness,
            metallic: 1.0,
          })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'red-behind',
            baseColor: [0.95, 0.04, 0.04, 1],
            emissive: [6.0, 0.05, 0.05],
            roughness: 0.9,
            metallic: 0.0,
          })
          .unwrap();
        // Steep downward camera looking at mirror floor: wall at z=-3.0 is off-screen (pure HWRT),
        // floor reflection bounces off mirror-wall back toward (0, ~4.0, +4.0) where red-behind sits.
        const cam = makeCameraMatrices([0, 2.2, 2.6], [0, 0.0, -0.4], 1);
        let lastPixels: Uint8Array = new Uint8Array(0);
        for (let f = 0; f < 6; f++) {
          const out = renderer
            .renderWitnessFrame({
              width: 96,
              height: 96,
              camera: { ...cam, tonemap: 'aces' as const, exposure: 1.0 },
              objects: [
                {
                  entityId: 1,
                  meshKey: 'floor',
                  materialKey: 'mirror-floor',
                  worldMatrix: translationMatrix(0, -0.1, 0),
                },
                {
                  entityId: 2,
                  meshKey: 'wall',
                  materialKey: 'mirror-wall',
                  worldMatrix: translationMatrix(0, 6.2, -3.0),
                },
                {
                  entityId: 3,
                  meshKey: 'target',
                  materialKey: 'red-behind',
                  worldMatrix: translationMatrix(0, 5.2, 3.2),
                },
              ],
              lights: [],
              ambientColor: [0, 0, 0] as const,
              mrtGBuffer: true,
            })
            .unwrap();
          lastPixels = new Uint8Array(out.image.pixels);
        }
        let r = 0;
        let b = 0;
        let n = 0;
        for (let y = 36; y < 60; y++) {
          for (let x = 36; x < 60; x++) {
            const idx = (y * 96 + x) * 4;
            r += lastPixels[idx] ?? 0;
            b += lastPixels[idx + 2] ?? 0;
            n++;
          }
        }
        return { r: r / Math.max(n, 1), b: b / Math.max(n, 1) };
      } finally {
        lumen.dispose();
        hp.dispose();
        renderer.dispose();
        kernel.dispose();
      }
    };
    const oneBounce = runMirrorBounce(1, 0.04);
    if (oneBounce === undefined) return;
    const twoBounceMirror = runMirrorBounce(2, 0.04);
    const twoBounceRough = runMirrorBounce(2, 0.85);
    expect(twoBounceMirror).toBeDefined();
    expect(twoBounceRough).toBeDefined();
    // 2-bounce mirror-in-mirror reflects the bright red wall behind the camera!
    expect(twoBounceMirror?.r ?? 0).toBeGreaterThan(oneBounce.r + 50);
    expect(twoBounceMirror?.r ?? 0).toBeGreaterThan((twoBounceMirror?.b ?? 0) + 50);
    // Rough wall (roughness=0.85 >= maxReflectionRoughness) terminates early after 1 bounce.
    expect(twoBounceRough?.r ?? 0).toBeLessThan((twoBounceMirror?.r ?? 0) - 45);
  }, 60_000);

  it('prevents outdoor sky flooding in enclosed rooms when hardwareRayQuery is disabled and recovers across runtime toggles', () => {
    const session = openNativeRayQuerySession({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      shadowMapSize: 512,
      defaultClearColor: [0, 0, 0, 1],
      defaultAmbientColor: [0, 0, 0],
    });
    if (session === undefined) return;
    const { kernel, renderer } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const lumen = createLumenHwrtKernelFeature(kernel.assets, {
      historyPool,
      mode: 'screen-probe',
      giEnabled: true,
      reflectionsEnabled: true,
      hardwareRayQuery: false,
      giIntensity: 0.85,
      reflectionsIntensity: 1.0,
      skyColor: [0.4, 0.5, 0.6],
      skyIntensity: 0.78,
      maxDistance: 40,
    }).unwrap();
    try {
      renderer.registerFeature(lumen.feature).unwrap();
      renderer.ensureMesh({ key: 'slab', ...createBoxMesh(6.0, 0.5, 6.0) }).unwrap();
      renderer.ensureMesh({ key: 'wall-x', ...createBoxMesh(0.5, 3.0, 6.0) }).unwrap();
      renderer.ensureMesh({ key: 'wall-z', ...createBoxMesh(6.0, 3.0, 0.5) }).unwrap();
      renderer
        .ensureMaterial({
          key: 'plaster',
          baseColor: [0.75, 0.75, 0.75, 1],
          roughness: 0.85,
          metallic: 0,
        })
        .unwrap();

      const width = 96;
      const height = 96;
      const cam = makeCameraMatrices([0, 1.5, 2.2], [0, 1.5, -2.5], 1);
      const objects = [
        {
          entityId: 1,
          meshKey: 'slab',
          materialKey: 'plaster',
          worldMatrix: translationMatrix(0, -0.5, 0),
        },
        {
          entityId: 2,
          meshKey: 'slab',
          materialKey: 'plaster',
          worldMatrix: translationMatrix(0, 3.5, 0),
        },
        {
          entityId: 3,
          meshKey: 'wall-x',
          materialKey: 'plaster',
          worldMatrix: translationMatrix(-3.0, 1.5, 0),
        },
        {
          entityId: 4,
          meshKey: 'wall-x',
          materialKey: 'plaster',
          worldMatrix: translationMatrix(3.0, 1.5, 0),
        },
        {
          entityId: 5,
          meshKey: 'wall-z',
          materialKey: 'plaster',
          worldMatrix: translationMatrix(0, 1.5, -3.0),
        },
        {
          entityId: 6,
          meshKey: 'wall-z',
          materialKey: 'plaster',
          worldMatrix: translationMatrix(0, 1.5, 3.0),
        },
      ];

      const renderMeanLuma = (frames: number) => {
        let pixels = new Uint8Array(0);
        for (let f = 0; f < frames; f++) {
          const out = renderer
            .renderWitnessFrame({
              width,
              height,
              camera: { ...cam, tonemap: 'ue-filmic' as const, exposure: 1.0 },
              objects,
              lights: [
                {
                  id: 1,
                  kind: 'directional' as const,
                  direction: [0.45, -1.0, -0.2] as const,
                  color: [1.0, 0.95, 0.85] as const,
                  intensity: 4.0,
                  castShadow: true,
                  shadowDistance: 25,
                },
              ],
              ambientColor: [0, 0, 0] as const,
              mrtGBuffer: true,
            })
            .unwrap();
          pixels = new Uint8Array(out.image.pixels);
          historyPool.advanceFrame();
        }
        let sum = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          sum +=
            0.2126 * (pixels[i] ?? 0) +
            0.7152 * (pixels[i + 1] ?? 0) +
            0.0722 * (pixels[i + 2] ?? 0);
        }
        return sum / (width * height);
      };

      const offMean = renderMeanLuma(10);
      // Dynamically toggle HWRT ON -> OFF -> ON without manual resetHistory().
      lumen.setParams({ hardwareRayQuery: true });
      const onMean = renderMeanLuma(10);
      lumen.setParams({ hardwareRayQuery: false });
      const offAgainMean = renderMeanLuma(10);

      // Sealed interior must stay dark when HWRT is off (no unoccluded sky leak through walls/roof).
      expect(offMean).toBeLessThan(12);
      expect(onMean).toBeLessThan(12);
      expect(offAgainMean).toBeLessThan(12);
    } finally {
      lumen.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 60_000);

  it('preserves full-pipeline PreExposure invariance across 2048x luminance scaling without FP16 dark collapse', () => {
    const renderScale = (scale: number): number | undefined => {
      const session = openNativeRayQuerySession({
        headless: true,
        maxInFlight: 2,
        hdrFormat: 'rgba16float',
        shadowMapSize: 512,
        defaultClearColor: [0, 0, 0, 1],
        defaultAmbientColor: [0, 0, 0],
      });
      if (session === undefined) return undefined;
      const { kernel, renderer } = session;
      const historyPool = new TemporalHistoryPool(kernel.assets);
      const lumen = createLumenHwrtKernelFeature(kernel.assets, {
        historyPool,
        mode: 'screen-probe',
        giEnabled: true,
        reflectionsEnabled: true,
        hardwareRayQuery: true,
        giIntensity: 1.0,
        reflectionsIntensity: 1.0,
        skyColor: [0.6, 0.7, 0.9],
        skyIntensity: 0.4 / scale,
        maxDistance: 40,
      }).unwrap();
      try {
        renderer.registerFeature(lumen.feature).unwrap();
        renderer.ensureMesh({ key: 'slab', ...createBoxMesh(6.0, 0.5, 6.0) }).unwrap();
        renderer.ensureMesh({ key: 'wall-x', ...createBoxMesh(0.5, 3.0, 6.0) }).unwrap();
        renderer.ensureMesh({ key: 'wall-z', ...createBoxMesh(6.0, 3.0, 0.5) }).unwrap();
        renderer
          .ensureMaterial({
            key: 'plaster',
            baseColor: [0.75, 0.72, 0.68, 1],
            roughness: 0.8,
            metallic: 0,
          })
          .unwrap();

        const width = 96;
        const height = 96;
        const cam = makeCameraMatrices([0, 1.5, 2.2], [0, 1.5, -2.5], 1);
        const objects = [
          {
            entityId: 1,
            meshKey: 'slab',
            materialKey: 'plaster',
            worldMatrix: translationMatrix(0, -0.5, 0),
          },
          {
            entityId: 2,
            meshKey: 'slab',
            materialKey: 'plaster',
            worldMatrix: translationMatrix(0, 3.5, 0),
          },
          {
            entityId: 3,
            meshKey: 'wall-x',
            materialKey: 'plaster',
            worldMatrix: translationMatrix(-3.0, 1.5, 0),
          },
          {
            entityId: 4,
            meshKey: 'wall-x',
            materialKey: 'plaster',
            worldMatrix: translationMatrix(3.0, 1.5, 0),
          },
          {
            entityId: 5,
            meshKey: 'wall-z',
            materialKey: 'plaster',
            worldMatrix: translationMatrix(0, 1.5, -3.0),
          },
          {
            entityId: 6,
            meshKey: 'wall-z',
            materialKey: 'plaster',
            worldMatrix: translationMatrix(0, 1.5, 3.0),
          },
        ];

        let pixels = new Uint8Array(0);
        for (let f = 0; f < 18; f++) {
          const out = renderer
            .renderWitnessFrame({
              width,
              height,
              camera: { ...cam, tonemap: 'ue-filmic' as const, exposure: scale },
              objects,
              lights: [
                {
                  id: 1,
                  kind: 'point' as const,
                  position: [1.4, 2.4, 0.8] as const,
                  color: [1.0, 0.92, 0.8] as const,
                  intensity: 6.0 / scale,
                  range: 14.0,
                },
              ],
              ambientColor: [0, 0, 0] as const,
              mrtGBuffer: true,
            })
            .unwrap();
          pixels = new Uint8Array(out.image.pixels);
          historyPool.advanceFrame();
        }
        let sum = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          sum +=
            0.2126 * (pixels[i] ?? 0) +
            0.7152 * (pixels[i + 1] ?? 0) +
            0.0722 * (pixels[i + 2] ?? 0);
        }
        return sum / (width * height);
      } finally {
        lumen.dispose();
        historyPool.dispose();
        session.dispose();
      }
    };

    const mean1x = renderScale(1.0);
    if (mean1x === undefined) return;
    const mean2048x = renderScale(2048.0);
    expect(mean2048x).toBeDefined();
    expect(mean1x).toBeGreaterThan(35);
    expect(mean2048x ?? 0).toBeGreaterThan(35);
    expect(Math.abs(mean1x - (mean2048x ?? 0))).toBeLessThan(8.0);
  }, 60_000);

  it('converges async AutoExposure PreExposure readback in a dark interior with low steady-state temporal variance', () => {
    const session = openNativeRayQuerySession({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      shadowMapSize: 512,
      defaultClearColor: [0, 0, 0, 1],
      defaultAmbientColor: [0, 0, 0],
    });
    if (session === undefined) return;
    const { kernel, renderer } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const lumen = createLumenHwrtKernelFeature(kernel.assets, {
      historyPool,
      mode: 'screen-probe',
      giEnabled: true,
      reflectionsEnabled: true,
      hardwareRayQuery: true,
      giIntensity: 1.0,
      reflectionsIntensity: 1.0,
      skyColor: [0.5, 0.6, 0.8],
      skyIntensity: 0.0002,
      maxDistance: 40,
    }).unwrap();
    const ae = createAutoExposureKernelFeature(kernel.assets, {
      mode: 'ue-eye-adaptation',
      compensationEv: 0,
      rangeEv: [-12, 16],
      rates: [8, 8],
      fallback: 1.0,
    }).unwrap();
    try {
      renderer.registerFeature(lumen.feature).unwrap();
      renderer.registerFeature(ae.feature).unwrap();
      renderer.ensureMesh({ key: 'slab', ...createBoxMesh(6.0, 0.5, 6.0) }).unwrap();
      renderer.ensureMesh({ key: 'wall-x', ...createBoxMesh(0.5, 3.0, 6.0) }).unwrap();
      renderer.ensureMesh({ key: 'wall-z', ...createBoxMesh(6.0, 3.0, 0.5) }).unwrap();
      renderer
        .ensureMaterial({
          key: 'plaster',
          baseColor: [0.75, 0.72, 0.68, 1],
          roughness: 0.85,
          metallic: 0,
        })
        .unwrap();

      const width = 96;
      const height = 96;
      const cam = makeCameraMatrices([0, 1.5, 2.2], [0, 1.5, -2.5], 1);
      const objects = [
        {
          entityId: 1,
          meshKey: 'slab',
          materialKey: 'plaster',
          worldMatrix: translationMatrix(0, -0.5, 0),
        },
        {
          entityId: 2,
          meshKey: 'slab',
          materialKey: 'plaster',
          worldMatrix: translationMatrix(0, 3.5, 0),
        },
        {
          entityId: 3,
          meshKey: 'wall-x',
          materialKey: 'plaster',
          worldMatrix: translationMatrix(-3.0, 1.5, 0),
        },
        {
          entityId: 4,
          meshKey: 'wall-x',
          materialKey: 'plaster',
          worldMatrix: translationMatrix(3.0, 1.5, 0),
        },
        {
          entityId: 5,
          meshKey: 'wall-z',
          materialKey: 'plaster',
          worldMatrix: translationMatrix(0, 1.5, -3.0),
        },
        {
          entityId: 6,
          meshKey: 'wall-z',
          materialKey: 'plaster',
          worldMatrix: translationMatrix(0, 1.5, 3.0),
        },
      ];

      const frames: Uint8Array[] = [];
      for (let f = 0; f < 55; f++) {
        const frameInput = {
          width,
          height,
          deltaSeconds: 1 / 20,
          camera: {
            ...cam,
            tonemap: 'ue-filmic' as const,
            exposure: 1.0,
            autoExposure: {
              mode: 'ue-eye-adaptation' as const,
              compensationEv: 0,
              rangeEv: [-12, 16] as const,
              rates: [8, 8] as const,
              fallback: 1.0,
            },
          },
          objects,
          lights: [
            {
              id: 1,
              kind: 'point' as const,
              position: [1.4, 2.4, 0.8] as const,
              color: [1.0, 0.92, 0.8] as const,
              intensity: 0.003,
              range: 14.0,
            },
          ],
          ambientColor: [0, 0, 0] as const,
          mrtGBuffer: true,
        };
        if (f >= 45) {
          frames.push(
            new Uint8Array(renderer.renderWitnessFrame(frameInput).unwrap().image.pixels),
          );
        } else {
          expect(renderer.renderFrame(frameInput).ok).toBe(true);
        }
        historyPool.advanceFrame();
      }

      const last = frames[frames.length - 1] ?? new Uint8Array(0);
      let meanLuma = 0;
      for (let i = 0; i < last.length; i += 4) {
        meanLuma +=
          0.2126 * (last[i] ?? 0) + 0.7152 * (last[i + 1] ?? 0) + 0.0722 * (last[i + 2] ?? 0);
      }
      meanLuma /= width * height;

      let maxStepMae = 0;
      for (let f = 1; f < frames.length; f++) {
        const a = frames[f - 1] ?? new Uint8Array(0);
        const b = frames[f] ?? new Uint8Array(0);
        let diff = 0;
        for (let i = 0; i < a.length; i += 4) {
          const ya = 0.2126 * (a[i] ?? 0) + 0.7152 * (a[i + 1] ?? 0) + 0.0722 * (a[i + 2] ?? 0);
          const yb = 0.2126 * (b[i] ?? 0) + 0.7152 * (b[i + 1] ?? 0) + 0.0722 * (b[i + 2] ?? 0);
          diff += Math.abs(yb - ya);
        }
        const mae = diff / (width * height);
        if (mae > maxStepMae) maxStepMae = mae;
      }

      expect(meanLuma).toBeGreaterThan(30);
      expect(meanLuma).toBeLessThan(210);
      expect(maxStepMae).toBeLessThan(2.5);
    } finally {
      ae.dispose();
      lumen.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 60_000);
});
