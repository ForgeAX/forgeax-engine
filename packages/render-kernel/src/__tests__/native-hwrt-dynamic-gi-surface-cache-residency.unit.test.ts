import { composeWgslModules } from '@forgeax/engine-shader';
import { SC_CARDS_3D_VIS_WGSL } from '@forgeax/engine-shader/feature-dynamic-gi';
import type { KernelStandardPipelineFrame } from '@forgeax/engine-shader/kernel-frame';
import {
  kernelMat4Invert,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshChannels,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { PIPELINE_WGSL_ASSETS } from '../../../shader/src/kernel/pipeline-wgsl-assets.js';
import {
  createNativeStandardSceneRenderer,
  isNativeRenderKernelAvailable,
} from '../desktop/index.js';
import { ok } from '../errors.js';
import { TemporalHistoryPool } from '../graph/temporal-history.js';
import type { KernelRenderFeature } from '../graph/types.js';
import type { BindingSetId, ShaderProgramId } from '../handles.js';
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

function createStaticBoxMesh(hx: number, hy: number, hz: number) {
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
    boundsMin: [-hx, -hy, -hz] as readonly [number, number, number],
    boundsMax: [hx, hy, hz] as readonly [number, number, number],
  };
}

function translationMat4(x: number, y: number, z: number): Float32Array {
  const m = new Float32Array(16);
  m[0] = 1;
  m[5] = 1;
  m[10] = 1;
  m[15] = 1;
  m[12] = x;
  m[13] = y;
  m[14] = z;
  return m;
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
  kernelMat4Perspective(Math.PI / 3, width / height, 0.1, 120, proj);
  kernelMat4Multiply(proj, view, viewProj);
  return { view, proj, viewProj, position: eye, tonemap: 'none' as const };
}

function sampleRegionRgb(
  pixels: Uint8Array,
  width: number,
  height: number,
  x0Frac: number,
  y0Frac: number,
  x1Frac: number,
  y1Frac: number,
): { r: number; g: number; b: number; pinkRatio: number } {
  const x0 = Math.max(0, Math.floor(width * x0Frac));
  const y0 = Math.max(0, Math.floor(height * y0Frac));
  const x1 = Math.min(width, Math.ceil(width * x1Frac));
  const y1 = Math.min(height, Math.ceil(height * y1Frac));
  let r = 0;
  let g = 0;
  let b = 0;
  let pink = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * 4;
      const pr = (pixels[i] ?? 0) / 255;
      const pg = (pixels[i + 1] ?? 0) / 255;
      const pb = (pixels[i + 2] ?? 0) / 255;
      r += pr;
      g += pg;
      b += pb;
      if (pr > 0.7 && pg < 0.25 && pb > 0.4) pink++;
      count++;
    }
  }
  const n = Math.max(1, count);
  return { r: r / n, g: g / n, b: b / n, pinkRatio: pink / n };
}

interface SpOutcomeTally {
  readonly skyMiss: number;
  readonly backfaceReject: number;
  readonly fallback: number;
  readonly scZeroBlack: number;
  readonly scLit: number;
  readonly heroRays: number;
  readonly heroScZeroBlack: number;
  readonly heroScLit: number;
  readonly heroLumaSum: number;
}

function tallySpOutcomePixels(outcomePx: Uint8Array): SpOutcomeTally {
  let skyMiss = 0;
  let backfaceReject = 0;
  let fallback = 0;
  let scZeroBlack = 0;
  let scLit = 0;
  let heroRays = 0;
  let heroScZeroBlack = 0;
  let heroScLit = 0;
  let heroLumaSum = 0;
  for (let i = 0; i < outcomePx.length; i += 4) {
    const lumaByte = outcomePx[i] ?? 0;
    const cls = outcomePx[i + 1] ?? 0;
    const isHero = (outcomePx[i + 2] ?? 0) >= 128;
    if (isHero) heroRays++;
    if (cls < 32) {
      skyMiss++;
    } else if (cls < 96) {
      backfaceReject++;
    } else if (cls < 160) {
      fallback++;
    } else if (cls < 224) {
      scZeroBlack++;
      if (isHero) heroScZeroBlack++;
    } else {
      scLit++;
      if (isHero) {
        heroScLit++;
        heroLumaSum += (lumaByte / 255) ** 2.2 * 4.0;
      }
    }
  }
  return {
    skyMiss,
    backfaceReject,
    fallback,
    scZeroBlack,
    scLit,
    heroRays,
    heroScZeroBlack,
    heroScLit,
    heroLumaSum,
  };
}

function buildSpOutcomeWgsl(): string {
  return /* wgsl */ `
enable wgpu_ray_query;

struct ProbeUbo {
  origin_pad: vec4<f32>,
  hero_z_pad: vec4<f32>,
};

struct ProbeRtInstance {
  world: mat4x4<f32>,
  prev_world: mat4x4<f32>,
  ids: vec4<u32>,
  flags_meta: vec4<u32>,
  albedo_roughness: vec4<f32>,
  emissive_metallic: vec4<f32>,
  tri_meta: vec4<u32>,
  tex_slots: vec4<u32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  subsurface: vec4<f32>,
};

struct ProbeRtTriangle {
  uv01: vec4<f32>,
  uv2_pad: vec2<f32>,
  n0_oct: u32,
  n1_oct: u32,
  n2_oct: u32,
  face_n_oct: u32,
  face_t_oct: u32,
  uv_density: f32,
};

${PIPELINE_WGSL_ASSETS['dynamic-gi/surface-cache/final-sampling']}

@group(0) @binding(0) var<uniform> u_probe: ProbeUbo;
@group(0) @binding(1) var tlas: acceleration_structure;
@group(0) @binding(2) var<storage, read> s_rt_instances: array<ProbeRtInstance>;
@group(0) @binding(3) var<storage, read> s_rt_triangles: array<ProbeRtTriangle>;
@group(0) @binding(4) var<storage, read> s_mesh_cards: array<GpuMeshCards>;
@group(0) @binding(5) var<storage, read> s_cards: array<GpuCardData>;
@group(0) @binding(6) var<storage, read> s_page_table: array<vec2<u32>>;
@group(0) @binding(7) var t_sc_depth: texture_2d<f32>;
@group(0) @binding(8) var t_sc_final: texture_2d<f32>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> VsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return VsOut(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}

fn decode_oct(packed: u32) -> vec3<f32> {
  let u = unpack2x16snorm(packed);
  var v = vec3<f32>(u.x, u.y, 1.0 - abs(u.x) - abs(u.y));
  if (v.z < 0.0) {
    let ox = (1.0 - abs(v.y)) * select(-1.0, 1.0, v.x >= 0.0);
    let oy = (1.0 - abs(v.x)) * select(-1.0, 1.0, v.y >= 0.0);
    v.x = ox;
    v.y = oy;
  }
  return normalize(v);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let sx = in.uv.x * 2.0 - 1.0;
  let sy = (1.0 - in.uv.y) * 2.0 - 1.0;
  let rd = normalize(vec3<f32>(sx * 1.25, sy * 0.75 + 0.12, -1.0));
  let origin = u_probe.origin_pad.xyz;

  var rq: ray_query;
  rayQueryInitialize(&rq, tlas, RayDesc(0x01u, 0x03u, 0.02, 80.0, origin, rd));
  rayQueryProceed(&rq);
  let hit = rayQueryGetCommittedIntersection(&rq);
  if (hit.kind != RAY_QUERY_INTERSECTION_TRIANGLE) {
    return vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }
  let inst = s_rt_instances[hit.instance_custom_data];
  let hit_pos = origin + rd * hit.t;
  let is_hero = select(0.0, 1.0, hit_pos.z < u_probe.hero_z_pad.x);
  let mc_idx = inst.tex_slots.w;
  if (mc_idx == SC_INVALID_MESH_CARDS || mc_idx >= arrayLength(&s_mesh_cards)) {
    return vec4<f32>(0.0, 0.22, is_hero, 1.0);
  }
  let tri = s_rt_triangles[inst.tri_meta.x + hit.primitive_index];
  let ln = decode_oct(tri.face_n_oct);
  let m0 = inst.world[0].xyz;
  let m1 = inst.world[1].xyz;
  let m2 = inst.world[2].xyz;
  var wn = normalize(cross(m1, m2) * ln.x + cross(m2, m0) * ln.y + cross(m0, m1) * ln.z);
  let is_double_sided = (inst.tri_meta.z & 1u) != 0u;
  if (dot(wn, rd) > 0.0) {
    if (!is_double_sided) {
      return vec4<f32>(0.0, 0.05, is_hero, 1.0);
    }
    wn = -wn;
  }
  let sc = sample_dynamic_gi_mesh_cards_final(mc_idx, hit_pos, wn);
  if (!sc.valid) {
    return vec4<f32>(0.0, 0.22, is_hero, 1.0);
  }
  let mx = max(sc.radiance.r, max(sc.radiance.g, sc.radiance.b));
  let luma = dot(sc.radiance, vec3<f32>(0.2126, 0.7152, 0.0722));
  if (mx <= 1e-4) {
    return vec4<f32>(0.0, 0.52, is_hero, 1.0);
  }
  return vec4<f32>(clamp(luma / 4.0, 0.0, 1.0), 1.0, is_hero, 1.0);
}
`;
}

type DiagView = 'albedo' | 'direct' | 'final' | 'sp-outcome';

function createResidencyDiagFeature(
  assets: ReturnType<typeof createNativeStandardSceneRenderer> extends {
    readonly ok: true;
    readonly value: infer V;
  }
    ? V['kernel']['assets']
    : never,
  getView: () => DiagView,
  outcomeOrigin: readonly [number, number, number],
  heroZThreshold: number,
): { feature: KernelRenderFeature<KernelStandardPipelineFrame>; dispose: () => void } {
  const sc3dCode = composeWgslModules([
    SC_CARDS_3D_VIS_WGSL,
    PIPELINE_WGSL_ASSETS['dynamic-gi/surface-cache/common'],
  ]);
  const sh3d = assets
    .registerShaderProgram({
      code: sc3dCode,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: ['rgba16float'],
      label: 'test.sc-residency.3d',
    })
    .unwrap();
  const shOutcome = assets
    .registerShaderProgram({
      code: buildSpOutcomeWgsl(),
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: ['rgba16float'],
      label: 'test.sc-residency.sp-outcome',
    })
    .unwrap();

  const invVp = new Float32Array(16);
  const scUbo = new Float32Array(24);
  const scUboBytes = new Uint8Array(scUbo.buffer);
  const outcomeUbo = new Float32Array([
    outcomeOrigin[0],
    outcomeOrigin[1],
    outcomeOrigin[2],
    0,
    heroZThreshold,
    0,
    0,
    0,
  ]);
  const outcomeUboBytes = new Uint8Array(outcomeUbo.buffer);

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: 'test.sc-residency-diag',
    stage: 'after-opaque',
    after: ['dynamic-gi'],
    install(builder, targets) {
      const outTex = builder.createTexture('test.sc-residency.out', { format: 'rgba16float' });
      if (!outTex.ok) return outTex;
      let bg3d = 0;
      let bgOut = 0;
      const p3d = builder.addRasterPass('test.sc-residency.3d', {
        when: () => getView() !== 'sp-outcome',
        colorAttachments: [{ target: outTex.value, loadOp: 'clear', storeOp: 'store' }],
        prepare(frame, res) {
          const v = getView();
          const modeIdx = v === 'albedo' ? 1 : v === 'direct' ? 4 : 0;
          kernelMat4Invert(frame.camera.viewProj, invVp);
          scUbo.set(invVp, 0);
          scUbo.set(
            [frame.camera.position[0], frame.camera.position[1], frame.camera.position[2], modeIdx],
            16,
          );
          scUbo.set([1, frame.width, frame.height, 0], 20);
          const sl = res.writeUniform(scUboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, sl.offset, sl.length);
          b.bindSceneScParams(1);
          b.bindSceneTlas(2);
          b.bindSceneRtInstances(3);
          b.bindSceneRtTriangles(4);
          b.bindSceneScMeshCards(5);
          b.bindSceneScCards(6);
          b.bindSceneScPageTable(7);
          b.bindSceneScDepthAtlas(8);
          b.bindSceneScAlbedoAtlas(9);
          b.bindSceneScNormalAtlas(10);
          b.bindSceneScEmissiveAtlas(11);
          b.bindSceneScDirectAtlas(12);
          b.bindSceneScFinalAtlas(13);
          b.bindSceneScIndirectAtlas(14);
          bg3d = b.finish();
        },
        encode(pass) {
          if (bg3d !== 0) pass.drawFullscreen(sh3d as ShaderProgramId, bg3d as BindingSetId);
        },
      });
      if (!p3d.ok) return p3d;
      const pOut = builder.addRasterPass('test.sc-residency.sp-outcome', {
        when: () => getView() === 'sp-outcome',
        colorAttachments: [{ target: outTex.value, loadOp: 'clear', storeOp: 'store' }],
        prepare(_frame, res) {
          const sl = res.writeUniform(outcomeUboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, sl.offset, sl.length);
          b.bindSceneTlas(1);
          b.bindSceneRtInstances(2);
          b.bindSceneRtTriangles(3);
          b.bindSceneScMeshCards(4);
          b.bindSceneScCards(5);
          b.bindSceneScPageTable(6);
          b.bindSceneScDepthAtlas(7);
          b.bindSceneScFinalAtlas(8);
          bgOut = b.finish();
        },
        encode(pass) {
          if (bgOut !== 0) pass.drawFullscreen(shOutcome as ShaderProgramId, bgOut as BindingSetId);
        },
      });
      if (!pOut.ok) return pOut;
      targets.setCurrentColor?.(outTex.value);
      return ok(undefined);
    },
  };

  return {
    feature,
    dispose() {
      assets.destroyShaderProgram(sh3d);
      assets.destroyShaderProgram(shOutcome);
    },
  };
}

function buildClutterStarvationObjects() {
  const objects: Array<{
    entityId: number;
    meshKey: string;
    materialKey: string;
    worldMatrix: Float32Array;
  }> = [];
  // 2,800 tiny 0.12m clutter boxes at viewer distance 6..18m (projected res <= 2.4px < CardMinResolution 4)
  // placed BEFORE the hero wall in scene order. Without CardMinResolution culling and
  // distance-bucketed budgets, these allocate 16,800 pages first and starve the hero wall for 56 frames.
  for (let i = 0; i < 2800; i++) {
    const col = i % 40;
    const row = Math.floor(i / 40) % 14;
    const layer = Math.floor(i / 560);
    objects.push({
      entityId: 100 + i,
      meshKey: 'clutter',
      materialKey: 'mat-clutter',
      worldMatrix: translationMat4((col - 19.5) * 0.45, -1.0 + row * 0.45, 6.5 + layer * 1.4),
    });
  }
  objects.push({
    entityId: 9001,
    meshKey: 'hero-wall',
    materialKey: 'mat-hero',
    worldMatrix: translationMat4(0, 2.0, -12.0),
  });
  objects.push({
    entityId: 9002,
    meshKey: 'receiver',
    materialKey: 'mat-recv',
    worldMatrix: translationMat4(0, 0.0, -5.5),
  });
  return objects;
}

function runClutterStarvationCase(surfaceCacheAtlasSize: number) {
  const W = 128;
  const H = 96;
  const session = openNativeRayQuerySession({
    width: W,
    height: H,
    directOutput: false,
    defaultAmbientColor: [0, 0, 0],
  });
  if (!session) return;
  const { renderer, kernel } = session;
  const historyPool = new TemporalHistoryPool(kernel.assets);
  const dynamicGiRes = createDynamicGiKernelFeature(kernel.assets, {
    historyPool,
    hardwareRayQuery: true,
    lightingMode: 'surface-cache',
    skyColor: [0, 0, 0],
    skyIntensity: 0,
    surfaceCacheAtlasSize,
    surfaceCacheMaxCapturesPerFrame: 300,
  });
  expect(dynamicGiRes.ok).toBe(true);
  if (!dynamicGiRes.ok) {
    historyPool.dispose();
    session.dispose();
    return;
  }

  let activeView: DiagView = 'albedo';
  const diag = createResidencyDiagFeature(kernel.assets, () => activeView, [0, 0.8, -5.5], -10.0);
  renderer.registerFeature(dynamicGiRes.value.feature).unwrap();
  renderer.registerFeature(diag.feature).unwrap();

  try {
    renderer.ensureMesh({ key: 'clutter', ...createStaticBoxMesh(0.06, 0.06, 0.06) }).unwrap();
    renderer.ensureMesh({ key: 'hero-wall', ...createStaticBoxMesh(6.0, 4.0, 0.4) }).unwrap();
    renderer.ensureMesh({ key: 'receiver', ...createStaticBoxMesh(5.0, 0.15, 4.0) }).unwrap();
    renderer
      .ensureMaterial({
        key: 'mat-clutter',
        baseColor: [0.4, 0.4, 0.4, 1],
        roughness: 0.9,
        metallic: 0,
      })
      .unwrap();
    renderer
      .ensureMaterial({
        key: 'mat-hero',
        baseColor: [0.85, 0.48, 0.22, 1],
        roughness: 0.85,
        metallic: 0,
      })
      .unwrap();
    renderer
      .ensureMaterial({
        key: 'mat-recv',
        baseColor: [0.8, 0.8, 0.8, 1],
        roughness: 0.9,
        metallic: 0,
      })
      .unwrap();

    const frameDesc = {
      width: W,
      height: H,
      camera: makeCamera(W, H, [0, 1.8, 0], [0, 1.8, -12.0]),
      objects: buildClutterStarvationObjects(),
      lights: [
        {
          id: 1,
          kind: 'directional' as const,
          direction: [0.0, -0.35, -0.937] as const,
          color: [1.0, 0.96, 0.9] as const,
          intensity: 8.0,
          castShadow: true,
        },
      ],
      ambientColor: [0, 0, 0] as const,
      mrtGBuffer: true,
    };

    // Only 6 warm-up frames under maxCapturesPerFrame = 300: hero wall MUST converge immediately
    // because sub-4px clutter cards are culled instead of consuming 56 frames of capture budget.
    activeView = 'albedo';
    let albedoPx = new Uint8Array(0);
    for (let f = 0; f < 6; f++) {
      albedoPx = new Uint8Array(renderer.renderWitnessFrame(frameDesc).unwrap().image.pixels);
      historyPool.advanceFrame();
    }
    activeView = 'direct';
    const directPx = new Uint8Array(renderer.renderWitnessFrame(frameDesc).unwrap().image.pixels);
    historyPool.advanceFrame();
    activeView = 'final';
    const finalPx = new Uint8Array(renderer.renderWitnessFrame(frameDesc).unwrap().image.pixels);
    historyPool.advanceFrame();
    activeView = 'sp-outcome';
    const outcomePx = new Uint8Array(renderer.renderWitnessFrame(frameDesc).unwrap().image.pixels);
    historyPool.advanceFrame();

    const alb = sampleRegionRgb(albedoPx, W, H, 0.3, 0.25, 0.7, 0.65);
    const dir = sampleRegionRgb(directPx, W, H, 0.3, 0.25, 0.7, 0.65);
    const fin = sampleRegionRgb(finalPx, W, H, 0.3, 0.25, 0.7, 0.65);
    const tally = tallySpOutcomePixels(outcomePx);

    expect(alb.pinkRatio).toBeLessThan(0.01);
    expect(alb.r).toBeGreaterThan(0.4);
    expect(dir.r).toBeGreaterThan(0.35);
    expect(fin.r).toBeGreaterThan(0.25);
    expect(
      tally.heroRays,
      `atlas=${surfaceCacheAtlasSize} tally=${JSON.stringify(tally)}`,
    ).toBeGreaterThan(500);
    expect(
      tally.heroScZeroBlack,
      `atlas=${surfaceCacheAtlasSize} tally=${JSON.stringify(tally)}`,
    ).toBe(0);
    expect(
      tally.heroScLit,
      `atlas=${surfaceCacheAtlasSize} alb=${JSON.stringify(alb)} dir=${JSON.stringify(dir)} fin=${JSON.stringify(fin)} tally=${JSON.stringify(tally)}`,
    ).toBeGreaterThan(tally.heroRays * 0.9);
    expect(tally.heroLumaSum / Math.max(1, tally.heroScLit)).toBeGreaterThan(0.5);
  } finally {
    diag.dispose();
    dynamicGiRes.value.dispose();
    historyPool.dispose();
    session.dispose();
  }
}

describe('Native HWRT DynamicGi Surface Cache Residency & Culling', () => {
  it('culls sub-4px clutter so sunlit hero wall converges within 6 frames at atlas=4096 and atlas=1024', () => {
    runClutterStarvationCase(4096);
    runClutterStarvationCase(1024);
  }, 60_000);

  it('reclaims sub-4px cards at long range and re-captures cleanly on camera approach', () => {
    const W = 96;
    const H = 96;
    const session = openNativeRayQuerySession({
      width: W,
      height: H,
      directOutput: false,
      defaultAmbientColor: [0, 0, 0],
    });
    if (!session) return;
    const { renderer, kernel } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const dynamicGiRes = createDynamicGiKernelFeature(kernel.assets, {
      historyPool,
      hardwareRayQuery: true,
      lightingMode: 'surface-cache',
      skyColor: [0, 0, 0],
      skyIntensity: 0,
      surfaceCacheAtlasSize: 1024,
      surfaceCacheMaxCapturesPerFrame: 64,
    });
    expect(dynamicGiRes.ok).toBe(true);
    if (!dynamicGiRes.ok) {
      historyPool.dispose();
      session.dispose();
      return;
    }
    let activeView: DiagView = 'albedo';
    const diag = createResidencyDiagFeature(kernel.assets, () => activeView, [0, 0, 3.5], 0.5);
    renderer.registerFeature(dynamicGiRes.value.feature).unwrap();
    renderer.registerFeature(diag.feature).unwrap();

    try {
      renderer.ensureMesh({ key: 'prop', ...createStaticBoxMesh(0.25, 0.25, 0.25) }).unwrap();
      renderer
        .ensureMaterial({
          key: 'prop-mat',
          baseColor: [0.85, 0.55, 0.25, 1],
          roughness: 0.85,
          metallic: 0,
        })
        .unwrap();

      const makeScene = (camZ: number) => ({
        width: W,
        height: H,
        camera: makeCamera(W, H, [0, 0, camZ], [0, 0, 0]),
        objects: [
          {
            entityId: 1,
            meshKey: 'prop',
            materialKey: 'prop-mat',
            worldMatrix: translationMat4(0, 0, 0),
          },
        ],
        lights: [
          {
            id: 1,
            kind: 'directional' as const,
            direction: [0, 0, -1] as const,
            color: [1.0, 0.96, 0.9] as const,
            intensity: 6.0,
            castShadow: true,
          },
        ],
        ambientColor: [0, 0, 0] as const,
        mrtGBuffer: true,
      });

      // Step 1: Close view (z = 2.0m -> 0.5 * 120 / 2.0 = 30px >= 4) captures & lights cleanly.
      activeView = 'albedo';
      for (let f = 0; f < 4; f++) {
        renderer.renderWitnessFrame(makeScene(2.0)).unwrap();
        historyPool.advanceFrame();
      }
      // Step 2: Far view (z = 45.0m -> 0.5 * 120 / 45.0 = 1.33px < 4) culls & reclaims pages.
      for (let f = 0; f < 4; f++) {
        renderer.renderWitnessFrame(makeScene(45.0)).unwrap();
        historyPool.advanceFrame();
      }
      // Step 3: Approach back to z = 2.0m -> must re-allocate, re-capture, and light cleanly.
      let albPx = new Uint8Array(0);
      for (let f = 0; f < 4; f++) {
        albPx = new Uint8Array(renderer.renderWitnessFrame(makeScene(2.0)).unwrap().image.pixels);
        historyPool.advanceFrame();
      }
      activeView = 'direct';
      const dirPx = new Uint8Array(
        renderer.renderWitnessFrame(makeScene(2.0)).unwrap().image.pixels,
      );
      historyPool.advanceFrame();
      activeView = 'final';
      const finPx = new Uint8Array(
        renderer.renderWitnessFrame(makeScene(2.0)).unwrap().image.pixels,
      );
      historyPool.advanceFrame();

      const alb = sampleRegionRgb(albPx, W, H, 0.42, 0.42, 0.58, 0.58);
      const dir = sampleRegionRgb(dirPx, W, H, 0.42, 0.42, 0.58, 0.58);
      const fin = sampleRegionRgb(finPx, W, H, 0.42, 0.42, 0.58, 0.58);
      expect(alb.pinkRatio).toBe(0);
      expect(alb.r).toBeGreaterThan(0.4);
      expect(dir.r).toBeGreaterThan(0.35);
      expect(fin.r).toBeGreaterThan(0.25);
    } finally {
      diag.dispose();
      dynamicGiRes.value.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 30_000);
});
