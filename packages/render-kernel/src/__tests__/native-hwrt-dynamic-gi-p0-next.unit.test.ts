// End-to-end real-GPU verification for DynamicGi HWRT P0-1, P0-2, and P0-3:
// - P0-1: Raster vs RT LOD decoupling (`OBJ_FLAG_SKIP_RT` / `OBJ_FLAG_RT_ONLY`, `rayTracingMinLod`)
//   with zero BLAS churn and single TLAS instance across LOD switches & cross-fade.
// - P0-2 Part B: Compute Material-Sorted Custom Surface Hit Lighting (`cs_eval_hit_surface` via
//   `BINDING_KIND_MATERIAL_SLOT` + unified `dynamic_gi_eval_hit_lighting`) across pure `hit-lighting`
//   and `hit-lighting-for-reflections`, dynamic `extraParams` updates, and zero-overhead gating.
// - P0-3 Part B: Same-frame (0-lag) dynamic RT tracking for GPU `MorphGeometryKernelFeature`
//   (`external_vb` + raw-VB triangle refresh + `ALLOW_UPDATE` BLAS refit) and Custom Surface WPO
//   (`cs_rt_wpo_deform` + `MakeFinite` NaN guard + `ALLOW_UPDATE` BLAS refit).

import {
  buildCustomRtHitEvalWgsl,
  buildCustomRtWpoDeformWgsl,
} from '@forgeax/engine-shader/feature-dynamic-gi';
import {
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshChannels,
  packKernelMeshVertices,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import {
  createNativeStandardSceneRenderer,
  isNativeRenderKernelAvailable,
} from '../desktop/index.js';
import { TemporalHistoryPool } from '../graph/temporal-history.js';
import { resolveReadyRtLod } from '../host-bridge/lod-tracker.js';
import { createDynamicGiKernelFeature } from '../pipeline/features/dynamic-gi-feature.js';
import {
  createMorphGeometryKernelFeature,
  MORPH_CHANNEL_POSITION,
  type MorphGeometrySourceDesc,
} from '../pipeline/features/morph-geometry-feature.js';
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

function createBoxMesh(hx: number, hy: number, hz: number) {
  const faces: readonly {
    readonly n: readonly [number, number, number];
    readonly c: readonly (readonly [number, number, number])[];
  }[] = [
    {
      n: [0, 0, 1],
      c: [
        [-hx, -hy, hz],
        [hx, -hy, hz],
        [hx, hy, hz],
        [-hx, hy, hz],
      ],
    },
    {
      n: [0, 0, -1],
      c: [
        [hx, -hy, -hz],
        [-hx, -hy, -hz],
        [-hx, hy, -hz],
        [hx, hy, -hz],
      ],
    },
    {
      n: [0, 1, 0],
      c: [
        [-hx, hy, hz],
        [hx, hy, hz],
        [hx, hy, -hz],
        [-hx, hy, -hz],
      ],
    },
    {
      n: [0, -1, 0],
      c: [
        [-hx, -hy, -hz],
        [hx, -hy, -hz],
        [hx, -hy, hz],
        [-hx, -hy, hz],
      ],
    },
    {
      n: [1, 0, 0],
      c: [
        [hx, -hy, hz],
        [hx, -hy, -hz],
        [hx, hy, -hz],
        [hx, hy, hz],
      ],
    },
    {
      n: [-1, 0, 0],
      c: [
        [-hx, -hy, -hz],
        [-hx, -hy, hz],
        [-hx, hy, hz],
        [-hx, hy, -hz],
      ],
    },
  ];
  const pos: number[] = [];
  const norm: number[] = [];
  const uvs: number[] = [];
  const idx: number[] = [];
  for (let f = 0; f < faces.length; f++) {
    const face = faces[f];
    if (face === undefined) continue;
    const base = f * 4;
    for (const p of face.c) {
      pos.push(p[0], p[1], p[2]);
      norm.push(face.n[0], face.n[1], face.n[2]);
    }
    uvs.push(0, 0, 1, 0, 1, 1, 0, 1);
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return {
    positions: new Float32Array(pos),
    vertices: packKernelMeshVertices(pos, norm, uvs),
    channels: packKernelMeshChannels(
      new Float32Array(pos),
      new Float32Array(norm),
      new Float32Array(uvs),
    ),
    indices: new Uint16Array(idx),
    vertexCount: pos.length / 3,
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
  kernelMat4Perspective((52 * Math.PI) / 180, width / height, 0.1, 80, proj);
  kernelMat4Multiply(proj, view, viewProj);
  return {
    view,
    proj,
    viewProj,
    position: eye,
    near: 0.1,
    far: 80,
    exposure: 1.0,
    tonemap: 'none' as const,
    clearColor: [0, 0, 0, 1] as const,
  };
}

function sampleRegionRgb(
  px: Uint8Array,
  width: number,
  height: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): { readonly r: number; readonly g: number; readonly b: number } {
  const ix0 = Math.max(0, Math.floor(width * x0));
  const ix1 = Math.min(width, Math.ceil(width * x1));
  const iy0 = Math.max(0, Math.floor(height * y0));
  const iy1 = Math.min(height, Math.ceil(height * y1));
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let y = iy0; y < iy1; y++) {
    for (let x = ix0; x < ix1; x++) {
      const i = (y * width + x) * 4;
      r += (px[i] ?? 0) / 255;
      g += (px[i + 1] ?? 0) / 255;
      b += (px[i + 2] ?? 0) / 255;
      n++;
    }
  }
  const d = Math.max(1, n);
  return { r: r / d, g: g / d, b: b / d };
}

describe('Native HWRT DynamicGi P0-1, P0-2, and P0-3 end-to-end verification', () => {
  it('P0-1: decouples Raster LOD switches & cross-fade from RT via skipRt/rtOnly with constant TLAS instance count', () => {
    // Pure helper contract: resolveReadyRtLod falls back to finest ready level <= requested.
    const levels = [
      { screenSize: 0.5, meshKey: 10 },
      { screenSize: 0.2, meshKey: 11 },
    ];
    expect(resolveReadyRtLod(levels, 1, [true, true, false])).toBe(1);
    expect(resolveReadyRtLod(levels, 2, [true, false, false])).toBe(0);
    expect(resolveReadyRtLod(levels, 0, [true, true, true])).toBe(0);

    const session = openNativeRayQuerySession({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      shadowMapSize: 256,
      defaultClearColor: [0, 0, 0, 1],
      defaultAmbientColor: [0, 0, 0],
    });
    if (!session) return;
    const { kernel, renderer } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const dynamicGiRes = createDynamicGiKernelFeature(kernel.assets, {
      historyPool,
      mode: 'screen-probe',
      lightingMode: 'hit-lighting',
      giEnabled: true,
      reflectionsEnabled: true,
      giIntensity: 0,
      reflectionsIntensity: 1.0,
      skyColor: [0, 0, 0],
      skyIntensity: 0,
      maxReflectionRoughness: 0.5,
    });
    expect(dynamicGiRes.ok).toBe(true);
    if (!dynamicGiRes.ok) return;
    renderer.registerFeature(dynamicGiRes.value.feature).unwrap();

    try {
      const W = 128;
      const H = 96;
      const mirrorBox = createBoxMesh(2.0, 1.4, 0.05);
      const panelLod0 = createBoxMesh(2.5, 2.0, 0.1);
      const panelLod1 = createBoxMesh(2.5, 2.0, 0.12);
      renderer
        .ensureMesh({ key: 'mirror', vertices: mirrorBox.vertices, indices: mirrorBox.indices })
        .unwrap();
      renderer
        .ensureMesh({ key: 'lod0', vertices: panelLod0.vertices, indices: panelLod0.indices })
        .unwrap();
      renderer
        .ensureMesh({ key: 'lod1', vertices: panelLod1.vertices, indices: panelLod1.indices })
        .unwrap();

      renderer
        .ensureMaterial({
          key: 'mirror-mat',
          baseColor: [1, 1, 1, 1],
          metallic: 1.0,
          roughness: 0.04,
        })
        .unwrap();
      // RT proxy is bright RED; raster LOD0/LOD1 are BLUE/GREEN and marked skipRt=true.
      renderer
        .ensureMaterial({
          key: 'rt-red',
          baseColor: [0.05, 0.05, 0.05, 1],
          emissive: [3.0, 0.0, 0.0],
          roughness: 0.9,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'raster-blue',
          baseColor: [0.05, 0.05, 0.05, 1],
          emissive: [0.0, 0.0, 3.0],
          roughness: 0.9,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'raster-green',
          baseColor: [0.05, 0.05, 0.05, 1],
          emissive: [0.0, 3.0, 0.0],
          roughness: 0.9,
        })
        .unwrap();

      const cam = makeCamera(W, H, [0, 1.2, 2.0], [0, 1.2, -2.4]);
      const renderLodState = (
        rasterObjs: readonly {
          readonly entityId: number;
          readonly meshKey: string;
          readonly materialKey: string;
        }[],
      ) => {
        let px = new Uint8Array(0);
        for (let f = 0; f < 4; f++) {
          px = new Uint8Array(
            renderer
              .renderWitnessFrame({
                width: W,
                height: H,
                camera: cam,
                objects: [
                  {
                    entityId: 1,
                    meshKey: 'mirror',
                    materialKey: 'mirror-mat',
                    worldMatrix: translationMat4(0, 1.2, -2.4),
                  },
                  // Pinned RT-only LOD proxy behind camera (never rasterized; always in TLAS).
                  {
                    entityId: 100,
                    meshKey: 'lod0',
                    materialKey: 'rt-red',
                    worldMatrix: translationMat4(0, 1.2, 3.2),
                    rayTracingOnly: true,
                  },
                  // Active raster LOD object(s) behind camera marked skipRayTracing=true.
                  ...rasterObjs.map((o) => ({
                    ...o,
                    worldMatrix: translationMat4(0, 1.2, 3.2),
                    skipRayTracing: true,
                  })),
                ],
                lights: [],
                ambientColor: [0, 0, 0] as const,
                mrtGBuffer: true,
              })
              .unwrap().image.pixels,
          );
          historyPool.advanceFrame();
        }
        const threadStats = kernel.getThreadStats().unwrap();
        return {
          rgb: sampleRegionRgb(px, W, H, 0.35, 0.3, 0.65, 0.7),
          rtBlasCount: threadStats.rtBlasCount,
          rtTlasInstanceCount: threadStats.rtTlasInstanceCount,
        };
      };

      // State A: raster LOD0 active (skipRt=true) + RT proxy (rtOnly=true)
      const sLod0 = renderLodState([{ entityId: 10, meshKey: 'lod0', materialKey: 'raster-blue' }]);
      // State B: cross-fade (BOTH raster LOD0 and LOD1 active with skipRt=true)
      const sXfade = renderLodState([
        { entityId: 10, meshKey: 'lod0', materialKey: 'raster-blue' },
        { entityId: 11, meshKey: 'lod1', materialKey: 'raster-green' },
      ]);
      // State C: raster LOD1 active (skipRt=true)
      const sLod1 = renderLodState([
        { entityId: 11, meshKey: 'lod1', materialKey: 'raster-green' },
      ]);

      // Mirror reflection MUST see ONLY the pinned RT-only RED proxy across all 3 states.
      for (const [label, s] of [
        ['LOD0', sLod0],
        ['cross-fade', sXfade],
        ['LOD1', sLod1],
      ] as const) {
        expect(s.rgb.r, `${label} mirror sees RT-only red`).toBeGreaterThan(0.5);
        expect(s.rgb.g, `${label} mirror ignores skipRt green`).toBeLessThan(0.12);
        expect(s.rgb.b, `${label} mirror ignores skipRt blue`).toBeLessThan(0.12);
        // Only mirror + single rtOnly proxy are in TLAS (never 3 during cross-fade!).
        expect(s.rtTlasInstanceCount, `${label} TLAS instance count`).toBe(2);
      }
      // Zero BLAS churn: raster-only LOD1 never allocates an RT BLAS.
      expect(sLod1.rtBlasCount).toBe(sLod0.rtBlasCount);
    } finally {
      dynamicGiRes.value.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 60_000);

  it('P0-2 Part B: evaluates custom surface_v1 via Material-Sorted Compute Hit Lighting in hit-lighting & hit-lighting-for-reflections with zero-overhead gating', () => {
    // Fragment-only builtins and finish_surface must be rejected by buildCustomRtHitEvalWgsl.
    expect(
      buildCustomRtHitEvalWgsl({
        helperWgsl:
          'fn evaluate_surface(in: SurfaceInput) -> SurfaceOutput { let d = dpdx(in.uv0); return default_surface_output(); }',
        extraVec4Count: 0,
        hasFinishSurface: false,
      }),
    ).toBeUndefined();
    expect(
      buildCustomRtHitEvalWgsl({
        helperWgsl:
          'fn evaluate_surface(in: SurfaceInput) -> SurfaceOutput { return default_surface_output(); }',
        extraVec4Count: 0,
        hasFinishSurface: true,
      }),
    ).toBeUndefined();

    const session = openNativeRayQuerySession({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      shadowMapSize: 256,
      defaultClearColor: [0, 0, 0, 1],
      defaultAmbientColor: [0, 0, 0],
    });
    if (!session) return;
    const { kernel, renderer } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const dynamicGiRes = createDynamicGiKernelFeature(kernel.assets, {
      historyPool,
      mode: 'screen-probe',
      lightingMode: 'hit-lighting',
      giEnabled: true,
      reflectionsEnabled: true,
      giIntensity: 1.5,
      reflectionsIntensity: 1.0,
      skyColor: [0, 0, 0],
      skyIntensity: 0,
      maxReflectionRoughness: 0.5,
    });
    expect(dynamicGiRes.ok).toBe(true);
    if (!dynamicGiRes.ok) return;
    renderer.registerFeature(dynamicGiRes.value.feature).unwrap();

    try {
      const W = 128;
      const H = 96;
      const wallHalf = createBoxMesh(1.0, 1.3, 0.05);
      const panel = createBoxMesh(4.5, 2.6, 0.1);
      renderer.ensureMesh({ key: 'wall-half', ...wallHalf.channels }).unwrap();
      renderer.ensureMesh({ key: 'panel', ...panel.channels }).unwrap();

      renderer
        .ensureMaterial({
          key: 'mirror',
          baseColor: [1, 1, 1, 1],
          metallic: 1.0,
          roughness: 0.04,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'diffuse',
          baseColor: [0.85, 0.85, 0.85, 1],
          metallic: 0.0,
          roughness: 0.95,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'plain-dark',
          baseColor: [0.05, 0.05, 0.05, 1],
          emissive: [0, 0, 0],
          roughness: 0.9,
        })
        .unwrap();

      const cam = makeCamera(W, H, [0, 1.2, 2.0], [0, 1.2, -2.4]);

      // 0. Zero-overhead gating: with NO custom hit-eval material, zero custom-hit passes execute.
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
              materialKey: 'plain-dark',
              worldMatrix: translationMat4(0, 1.2, 3.0),
            },
          ],
          lights: [],
          ambientColor: [0, 0, 0] as const,
          mrtGBuffer: true,
        })
        .unwrap();
      historyPool.advanceFrame();
      const plainPasses = renderer.getExecutedPassNames();
      expect(plainPasses.some((n) => n.includes('custom-hit'))).toBe(false);

      // Register a procedural surface_v1 shader whose emissive comes solely from u_mat.extra[0].
      const surfaceHelperWgsl = /* wgsl */ `
struct SurfaceInput {
  positionOS: vec3<f32>,
  positionWS: vec3<f32>,
  geometricNormalWS: vec3<f32>,
  normalWS: vec3<f32>,
  tangentWS: vec4<f32>,
  viewDirWS: vec3<f32>,
  uv0: vec2<f32>,
  uv1: vec2<f32>,
  uv2: vec2<f32>,
  uv3: vec2<f32>,
  uv4: vec2<f32>,
  uv5: vec2<f32>,
  uv6: vec2<f32>,
  uv7: vec2<f32>,
  color: vec4<f32>,
  frontFacing: bool,
  uv0Footprint: vec4<f32>,
  uv1Footprint: vec4<f32>,
  objectToWorld: mat3x3<f32>,
  frameTime: f32,
  materialTextureMipBias: f32,
  instanceRandom: f32,
  instanceColor: vec3<f32>,
  instanceCustomDataCount: u32,
  instanceCustomDataOffset: u32,
};

struct SurfaceOutput {
  baseColor: vec3<f32>,
  alpha: f32,
  metallic: f32,
  roughness: f32,
  emissive: vec3<f32>,
  occlusion: f32,
  normalWS: vec3<f32>,
  subsurface: vec4<f32>,
};

fn evaluate_surface(in: SurfaceInput) -> SurfaceOutput {
  return SurfaceOutput(
    vec3<f32>(0.02, 0.02, 0.02),
    1.0,
    0.0,
    0.9,
    u_mat.extra[0].rgb,
    1.0,
    in.normalWS,
    vec4<f32>(0.0),
  );
}
`;
      const customFsHook = /* wgsl */ `
        base = vec3<f32>(0.02, 0.02, 0.02);
        emissive = u_mat.extra[0].rgb;
      `;
      const hitEvalWgsl = buildCustomRtHitEvalWgsl({
        helperWgsl: surfaceHelperWgsl,
        extraVec4Count: 1,
        hasFinishSurface: false,
        hasSubsurfaceField: true,
      });
      expect(hitEvalWgsl).toBeDefined();
      if (hitEvalWgsl === undefined) throw new Error('expected hitEvalWgsl');

      expect(
        renderer.registerCustomShader(
          'custom-hit-main',
          buildKernel4BglCustomSurfaceWgsl({
            skinned: false,
            extraVec4Count: 1,
            fsSurfaceWgsl: customFsHook,
          }),
        ).ok,
      ).toBe(true);
      expect(
        renderer.registerCustomShader(
          'custom-hit-card',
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
      expect(
        renderer.registerCustomShader('custom-hit-eval', hitEvalWgsl, {
          computeEntryPoint: 'cs_eval_hit_surface',
          layoutFamilyId: 0,
        }).ok,
      ).toBe(true);

      // Base material params are near-black so ONLY custom cs_eval_hit_surface can produce CYAN/RED!
      renderer
        .ensureMaterial({
          key: 'custom-panel',
          baseColor: [0.02, 0.02, 0.02, 1],
          emissive: [0, 0, 0],
          roughness: 0.9,
          metallic: 0.0,
          customShaderKey: 'custom-hit-main',
          customCardCaptureShaderKey: 'custom-hit-card',
          customRtHitEvalShaderKey: 'custom-hit-eval',
          extraParams: new Float32Array([0, 3.5, 3.5, 1]),
        })
        .unwrap();

      const renderN = (n: number) => {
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

      // 1. Pure hit-lighting: custom surface produces vivid CYAN in BOTH mirror reflection and diffuse GI!
      dynamicGiRes.value.setParams({ lightingMode: 'hit-lighting' });
      dynamicGiRes.value.resetHistory();
      const hlCyanPx = renderN(8);
      const customPasses = renderer.getExecutedPassNames();
      expect(customPasses.some((n) => n.includes('.refl.custom-hit-eval'))).toBe(true);
      expect(customPasses.some((n) => n.includes('.sp.custom-hit-eval'))).toBe(true);
      const hlCyanMirror = sampleRegionRgb(hlCyanPx, W, H, 0.24, 0.35, 0.42, 0.65);
      const hlCyanWall = sampleRegionRgb(hlCyanPx, W, H, 0.58, 0.35, 0.76, 0.65);
      expect(hlCyanMirror.g, 'hit-lighting custom mirror cyan G').toBeGreaterThan(0.45);
      expect(hlCyanMirror.b, 'hit-lighting custom mirror cyan B').toBeGreaterThan(0.45);
      expect(hlCyanMirror.r, 'hit-lighting custom mirror cyan R').toBeLessThan(0.05);
      expect(hlCyanWall.g, 'hit-lighting custom GI wall cyan G').toBeGreaterThan(0.35);
      expect(hlCyanWall.b, 'hit-lighting custom GI wall cyan B').toBeGreaterThan(0.35);
      expect(hlCyanWall.r, 'hit-lighting custom GI wall cyan R').toBeLessThan(0.05);

      // 2. Dynamic in-place updateMaterialExtraParams CYAN -> RED in pure hit-lighting!
      expect(
        renderer.updateMaterialExtraParams('custom-panel', new Float32Array([3.5, 0, 0, 1])),
      ).toBe(true);
      dynamicGiRes.value.resetHistory();
      const hlRedPx = renderN(8);
      const hlRedMirror = sampleRegionRgb(hlRedPx, W, H, 0.24, 0.35, 0.42, 0.65);
      const hlRedWall = sampleRegionRgb(hlRedPx, W, H, 0.58, 0.35, 0.76, 0.65);
      expect(hlRedMirror.r, 'hit-lighting custom mirror red R').toBeGreaterThan(0.45);
      expect(hlRedMirror.g, 'hit-lighting custom mirror red G').toBeLessThan(0.05);
      expect(hlRedWall.r, 'hit-lighting custom GI wall red R').toBeGreaterThan(0.35);
      expect(hlRedWall.g, 'hit-lighting custom GI wall red G').toBeLessThan(0.05);

      // 3. hit-lighting-for-reflections: ONLY refl custom-hit passes execute (0 sp/rc custom-hit passes!).
      dynamicGiRes.value.setParams({ lightingMode: 'hit-lighting-for-reflections' });
      dynamicGiRes.value.resetHistory();
      const hlrRedPx = renderN(8);
      const hlrPasses = renderer.getExecutedPassNames();
      expect(hlrPasses.some((n) => n.includes('.refl.custom-hit-eval'))).toBe(true);
      expect(hlrPasses.some((n) => n.includes('.sp.custom-hit'))).toBe(false);
      expect(hlrPasses.some((n) => n.includes('.rc.custom-hit'))).toBe(false);
      const hlrRedMirror = sampleRegionRgb(hlrRedPx, W, H, 0.24, 0.35, 0.42, 0.65);
      expect(hlrRedMirror.r, 'hit-lighting-for-reflections custom mirror red R').toBeGreaterThan(
        0.45,
      );
      expect(hlrRedMirror.g, 'hit-lighting-for-reflections custom mirror red G').toBeLessThan(0.05);

      // 4. surface-cache: ZERO custom-hit passes execute across refl/sp/rc (Part A card capture handles it).
      dynamicGiRes.value.setParams({ lightingMode: 'surface-cache' });
      dynamicGiRes.value.resetHistory();
      const scRedPx = renderN(8);
      const scPasses = renderer.getExecutedPassNames();
      expect(scPasses.some((n) => n.includes('custom-hit'))).toBe(false);
      const scRedMirror = sampleRegionRgb(scRedPx, W, H, 0.24, 0.35, 0.42, 0.65);
      expect(scRedMirror.r, 'surface-cache custom mirror red R').toBeGreaterThan(0.35);
      expect(scRedMirror.g, 'surface-cache custom mirror red G').toBeLessThan(0.08);
    } finally {
      dynamicGiRes.value.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 60_000);

  it('P0-3: tracks GPU MorphGeometry external_vb deformation in DynamicGi HWRT reflection on the exact same frame (0-lag)', () => {
    const session = openNativeRayQuerySession({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      shadowMapSize: 256,
      defaultClearColor: [0, 0, 0, 1],
      defaultAmbientColor: [0, 0, 0],
    });
    if (!session) return;
    const { kernel, renderer } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const morphFeature = createMorphGeometryKernelFeature(kernel.assets, {
      supportsCompute: true,
    }).unwrap();
    const dynamicGiRes = createDynamicGiKernelFeature(kernel.assets, {
      historyPool,
      mode: 'screen-probe',
      lightingMode: 'hit-lighting',
      giEnabled: false,
      reflectionsEnabled: true,
      giIntensity: 0,
      reflectionsIntensity: 1.0,
      skyColor: [0, 0, 0],
      skyIntensity: 0,
      maxReflectionRoughness: 0.5,
    });
    expect(dynamicGiRes.ok).toBe(true);
    if (!dynamicGiRes.ok) return;
    renderer.registerFeature(morphFeature.feature).unwrap();
    renderer.registerFeature(dynamicGiRes.value.feature).unwrap();

    try {
      const W = 128;
      const H = 96;
      const mirrorBox = createBoxMesh(2.4, 1.4, 0.05);
      // Base box sits centered at local x=0, shifted by worldMatrix to x=-3.5 (outside mirror center).
      // Morph target 0 shifts all vertices by +3.5 along +X, moving it dead-center into mirror sightline!
      const morphBox = createBoxMesh(0.85, 1.2, 0.1);
      const shiftRight = new Float32Array(morphBox.positions.length);
      for (let i = 0; i < morphBox.positions.length; i += 3) {
        shiftRight[i] = 3.5;
      }
      const sourceDesc: MorphGeometrySourceDesc = {
        vertexCount: morphBox.vertexCount,
        strideWords: 12,
        baseVertices: morphBox.vertices,
        baseAabb: [-0.85, -1.2, -0.1, 0.85, 1.2, 0.1],
        channels: [{ key: 'position', bit: MORPH_CHANNEL_POSITION, offset: 0, components: 3 }],
        targets: [{ position: shiftRight }],
      };

      renderer
        .ensureMesh({ key: 'mirror', vertices: mirrorBox.vertices, indices: mirrorBox.indices })
        .unwrap();
      renderer
        .ensureMesh({ key: 'morph-panel', vertices: morphBox.vertices, indices: morphBox.indices })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mirror-mat',
          baseColor: [1, 1, 1, 1],
          metallic: 1.0,
          roughness: 0.04,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'red-emissive',
          baseColor: [0.05, 0.05, 0.05, 1],
          emissive: [4.0, 0.0, 0.0],
          roughness: 0.9,
        })
        .unwrap();

      const cam = makeCamera(W, H, [0, 1.2, 2.0], [0, 1.2, -2.4]);
      const renderWithWeight = (weight: number, frames: number) => {
        const res = morphFeature.resolveEntity(
          2,
          'morph-panel:1',
          () => sourceDesc,
          [weight],
          1,
          false,
        );
        if (res === undefined) throw new Error('expected GPU morph output');
        renderer.setMeshExternalVertexBuffer('morph-panel', res.outputBuffer).unwrap();
        renderer.setMeshBounds('morph-panel', res.boundsMin, res.boundsMax);
        dynamicGiRes.value.resetHistory();
        let px = new Uint8Array(0);
        for (let f = 0; f < frames; f++) {
          px = new Uint8Array(
            renderer
              .renderWitnessFrame({
                width: W,
                height: H,
                camera: cam,
                objects: [
                  {
                    entityId: 1,
                    meshKey: 'mirror',
                    materialKey: 'mirror-mat',
                    worldMatrix: translationMat4(0, 1.2, -2.4),
                  },
                  {
                    entityId: 2,
                    meshKey: 'morph-panel',
                    materialKey: 'red-emissive',
                    worldMatrix: translationMat4(-3.5, 1.2, 3.0),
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
        return sampleRegionRgb(px, W, H, 0.42, 0.35, 0.58, 0.65);
      };

      // Weight 0.0: panel is off to x=-3.5 -> center of mirror is dark.
      const w0 = renderWithWeight(0.0, 2);
      expect(w0.r, 'weight=0 center mirror is dark').toBeLessThan(0.1);

      // Weight 1.0: EXACT SINGLE FRAME (frames=1!) must immediately reflect RED with 0-frame lag!
      const w1SameFrame = renderWithWeight(1.0, 1);
      expect(w1SameFrame.r, 'weight=1 same-frame mirror reflects deformed red').toBeGreaterThan(
        0.45,
      );
      expect(w1SameFrame.g, 'weight=1 same-frame mirror red channel purity').toBeLessThan(0.12);

      // Weight back to 0.0 on a single frame: center returns dark immediately.
      const w0Return = renderWithWeight(0.0, 1);
      expect(w0Return.r, 'weight=0 return same-frame mirror is dark').toBeLessThan(0.1);
    } finally {
      morphFeature.dispose();
      dynamicGiRes.value.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 60_000);

  it('P0-3: tracks Custom Surface WPO deform_vertex via cs_rt_wpo_deform & guards NaN with MakeFinite on real GPU', () => {
    const wpoWgsl = buildCustomRtWpoDeformWgsl({
      vertexHelperWgsl: /* wgsl */ `
struct SurfaceVertexInput {
  positionOS: vec3<f32>,
  normalOS: vec3<f32>,
  uv0: vec2<f32>,
  uv1: vec2<f32>,
  uv2: vec2<f32>,
  uv3: vec2<f32>,
  uv4: vec2<f32>,
  uv5: vec2<f32>,
  uv6: vec2<f32>,
  uv7: vec2<f32>,
  frameTime: f32,
  instanceRandom: f32,
  instanceCustomDataCount: u32,
  instanceCustomDataOffset: u32,
};
struct SurfaceVertexOutput {
  positionOS: vec3<f32>,
  normalOS: vec3<f32>,
};
fn deform_vertex(in: SurfaceVertexInput) -> SurfaceVertexOutput {
  return SurfaceVertexOutput(in.positionOS + vec3<f32>(u_mat.extra[0].x, 0.0, 0.0), in.normalOS);
}
`,
      extraVec4Count: 1,
    });
    expect(wpoWgsl).toBeDefined();

    const session = openNativeRayQuerySession({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      shadowMapSize: 256,
      defaultClearColor: [0, 0, 0, 1],
      defaultAmbientColor: [0, 0, 0],
    });
    if (!session) return;
    const { kernel, renderer } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const dynamicGiRes = createDynamicGiKernelFeature(kernel.assets, {
      historyPool,
      mode: 'screen-probe',
      lightingMode: 'hit-lighting',
      giEnabled: false,
      reflectionsEnabled: true,
      giIntensity: 0,
      reflectionsIntensity: 1.0,
      skyColor: [0, 0, 0],
      skyIntensity: 0,
      maxReflectionRoughness: 0.5,
    });
    expect(dynamicGiRes.ok).toBe(true);
    if (!dynamicGiRes.ok) return;
    renderer.registerFeature(dynamicGiRes.value.feature).unwrap();

    try {
      const W = 128;
      const H = 96;
      const mirrorBox = createBoxMesh(2.4, 1.4, 0.05);
      const wpoBox = createBoxMesh(0.85, 1.2, 0.1);
      renderer
        .ensureMesh({ key: 'mirror', vertices: mirrorBox.vertices, indices: mirrorBox.indices })
        .unwrap();
      renderer
        .ensureMesh({ key: 'wpo-panel', vertices: wpoBox.vertices, indices: wpoBox.indices })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mirror-mat',
          baseColor: [1, 1, 1, 1],
          metallic: 1.0,
          roughness: 0.04,
        })
        .unwrap();

      if (wpoWgsl === undefined) throw new Error('expected wpoWgsl');
      expect(
        renderer.registerCustomShader('wpo-rt-deform', wpoWgsl, {
          computeEntryPoint: 'cs_rt_wpo_deform',
          layoutFamilyId: 0,
        }).ok,
      ).toBe(true);

      renderer
        .ensureMaterial({
          key: 'wpo-green',
          baseColor: [0.05, 0.05, 0.05, 1],
          emissive: [0.0, 4.0, 0.0],
          roughness: 0.9,
          customRtWpoDeformShaderKey: 'wpo-rt-deform',
          extraParams: new Float32Array([-3.5, 0, 0, 1]),
        })
        .unwrap();

      const cam = makeCamera(W, H, [0, 1.2, 2.0], [0, 1.2, -2.4]);
      const renderWithOffset = (dx: number) => {
        expect(
          renderer.updateMaterialExtraParams('wpo-green', new Float32Array([dx, 0, 0, 1])),
        ).toBe(true);
        dynamicGiRes.value.resetHistory();
        const px = new Uint8Array(
          renderer
            .renderWitnessFrame({
              width: W,
              height: H,
              camera: cam,
              objects: [
                {
                  entityId: 1,
                  meshKey: 'mirror',
                  materialKey: 'mirror-mat',
                  worldMatrix: translationMat4(0, 1.2, -2.4),
                },
                {
                  entityId: 2,
                  meshKey: 'wpo-panel',
                  materialKey: 'wpo-green',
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
        return sampleRegionRgb(px, W, H, 0.42, 0.35, 0.58, 0.65);
      };

      // dx = -3.5 -> deformed left, out of mirror center.
      const leftOff = renderWithOffset(-3.5);
      expect(leftOff.g, 'WPO dx=-3.5 center mirror is dark').toBeLessThan(0.1);

      // dx = 0.0 -> deformed into mirror center on the exact same frame!
      const centered = renderWithOffset(0.0);
      expect(centered.g, 'WPO dx=0.0 same-frame mirror reflects green').toBeGreaterThan(0.45);
      expect(centered.r, 'WPO dx=0.0 green purity').toBeLessThan(0.12);

      // dx = NaN -> MakeFinite guard falls back cleanly to undeformed position (x=0.0), still green!
      const nanSafe = renderWithOffset(Number.NaN);
      expect(nanSafe.g, 'WPO NaN MakeFinite guard stays valid and green').toBeGreaterThan(0.45);
      expect(nanSafe.r, 'WPO NaN MakeFinite guard has no corruption').toBeLessThan(0.12);
    } finally {
      dynamicGiRes.value.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 60_000);
});
