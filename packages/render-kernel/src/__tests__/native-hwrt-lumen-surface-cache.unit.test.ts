import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildFrameModel, decodeTape, summarizePasses, type Tape } from '@forgeax/engine-rhi-debug';
import { RENDER_WGSL_ASSETS } from '@forgeax/engine-shader';
import type { KernelStandardPipelineFrame } from '@forgeax/engine-shader/kernel-srp';
import {
  kernelMat4Invert,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshChannels,
} from '@forgeax/engine-shader/kernel-srp';
import { describe, expect, it } from 'vitest';
import { PIPELINE_WGSL_ASSETS } from '../../../shader/src/kernel/pipeline-wgsl-assets.js';
import {
  createNativeStandardSceneRenderer,
  isNativeRenderKernelAvailable,
  openNativeRhiReplaySession,
} from '../desktop/index.js';
import { ok } from '../errors.js';
import { TemporalHistoryPool } from '../graph/temporal-history.js';
import type { KernelRenderFeature } from '../graph/types.js';
import type { BindingSetId, ShaderProgramId } from '../handles.js';
import { createLumenHwrtKernelFeature } from '../pipeline/features/lumen-hwrt-feature.js';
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

function createMergedColonnadeMesh(pillarZ: readonly number[]) {
  const box = createStaticBoxMesh(0.45, 1.8, 0.45);
  const vertsPerBox = 24;
  const idxPerBox = box.indices.length;
  const mergedPos = new Float32Array(vertsPerBox * pillarZ.length * 3);
  const mergedNrm = new Float32Array(vertsPerBox * pillarZ.length * 3);
  const mergedUv = new Float32Array(vertsPerBox * pillarZ.length * 2);
  const mergedIdx = new Uint16Array(idxPerBox * pillarZ.length);
  const singleStride = box.vertices.byteLength / (vertsPerBox * 4);
  const singleF32 = new Float32Array(
    box.vertices.buffer,
    box.vertices.byteOffset,
    box.vertices.byteLength / 4,
  );
  for (let p = 0; p < pillarZ.length; p++) {
    const dz = pillarZ[p] ?? 0;
    const vBase = p * vertsPerBox;
    for (let v = 0; v < vertsPerBox; v++) {
      const src = v * singleStride;
      mergedPos[(vBase + v) * 3] = singleF32[src] ?? 0;
      mergedPos[(vBase + v) * 3 + 1] = singleF32[src + 1] ?? 0;
      mergedPos[(vBase + v) * 3 + 2] = (singleF32[src + 2] ?? 0) + dz;
      mergedNrm[(vBase + v) * 3] = singleF32[src + 3] ?? 0;
      mergedNrm[(vBase + v) * 3 + 1] = singleF32[src + 4] ?? 0;
      mergedNrm[(vBase + v) * 3 + 2] = singleF32[src + 5] ?? 0;
      mergedUv[(vBase + v) * 2] = singleF32[src + 6] ?? 0;
      mergedUv[(vBase + v) * 2 + 1] = singleF32[src + 7] ?? 0;
    }
    for (let i = 0; i < idxPerBox; i++) {
      mergedIdx[p * idxPerBox + i] = (box.indices[i] ?? 0) + vBase;
    }
  }
  const packed = packKernelMeshChannels(mergedPos, mergedNrm, mergedUv);
  return {
    vertices: packed.vertices,
    indices: mergedIdx,
    boundsMin: [-0.45, -1.8, -4.95] as readonly [number, number, number],
    boundsMax: [0.45, 1.8, 4.95] as readonly [number, number, number],
  };
}

function classifyCards3dWarmBackdrop(px: Uint8Array, totalPx: number) {
  let warmLitPixels = 0;
  let backdropPixels = 0;
  for (let i = 0; i < px.length; i += 4) {
    const r = (px[i] ?? 0) / 255;
    const b = (px[i + 2] ?? 0) / 255;
    if (r > 0.35 && r > b + 0.1) warmLitPixels += 1;
    else if (b > r + 0.05 && r < 0.28) backdropPixels += 1;
  }
  return {
    warmRatio: warmLitPixels / totalPx,
    backdropRatio: backdropPixels / totalPx,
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
): { readonly r: number; readonly g: number; readonly b: number; readonly pinkRatio: number } {
  const x0 = Math.max(0, Math.floor(u0 * width));
  const x1 = Math.min(width, Math.ceil(u1 * width));
  const y0 = Math.max(0, Math.floor(v0 * height));
  const y1 = Math.min(height, Math.ceil(v1 * height));
  let sr = 0;
  let sg = 0;
  let sb = 0;
  let pink = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = (y * width + x) * 4;
      const r = (rgba[idx] ?? 0) / 255;
      const g = (rgba[idx + 1] ?? 0) / 255;
      const b = (rgba[idx + 2] ?? 0) / 255;
      sr += r;
      sg += g;
      sb += b;
      if (r > 0.85 && g < 0.15 && b > 0.85) pink += 1;
      count += 1;
    }
  }
  const n = Math.max(1, count);
  return { r: sr / n, g: sg / n, b: sb / n, pinkRatio: pink / n };
}

function createSurfaceCacheProbeFeature(
  assets: {
    registerShaderProgram: Parameters<
      typeof createLumenHwrtKernelFeature
    >[0]['registerShaderProgram'];
    destroyShaderProgram: Parameters<
      typeof createLumenHwrtKernelFeature
    >[0]['destroyShaderProgram'];
  },
  getMode: () => { readonly kind: '3d'; readonly mode: number } | { readonly kind: 'atlas' },
): {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  dispose(): void;
} {
  const sc3dCode = RENDER_WGSL_ASSETS['viewport-output/sc-cards-3d-vis'].replaceAll(
    '__FX_RTPL_SC_COMMON__',
    PIPELINE_WGSL_ASSETS['lumen/surface-cache/common'],
  );
  const sh3dRes = assets.registerShaderProgram({
    code: sc3dCode,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: ['rgba16float'],
    label: 'test.sc-3d',
  });
  const shAtlasRes = assets.registerShaderProgram({
    code: RENDER_WGSL_ASSETS['viewport-output/sc-atlas-vis'],
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: ['rgba16float'],
    label: 'test.sc-atlas',
  });
  if (!sh3dRes.ok) throw new Error(sh3dRes.error.message);
  if (!shAtlasRes.ok) throw new Error(shAtlasRes.error.message);
  const sh3d: ShaderProgramId = sh3dRes.value;
  const shAtlas: ShaderProgramId = shAtlasRes.value;

  const invVp = new Float32Array(16);
  const scUbo = new Float32Array(24);
  const scUboBytes = new Uint8Array(scUbo.buffer);
  const atlasUbo = new Float32Array(4);
  const atlasUboBytes = new Uint8Array(atlasUbo.buffer);

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: 'test.sc-probe',
    stage: 'after-opaque',
    after: ['lumen-hwrt'],
    install(builder, targets) {
      const outRes = builder.createTexture('test.sc-probe.out', { format: 'rgba16float' });
      if (!outRes.ok) return outRes;
      let bg3d = 0;
      let bgAtlas = 0;
      const p3d = builder.addRasterPass('test.sc-probe.3d', {
        when: () => getMode().kind === '3d',
        colorAttachments: [{ target: outRes.value, loadOp: 'clear', storeOp: 'store' }],
        prepare(frame, res) {
          const m = getMode();
          const modeIdx = m.kind === '3d' ? m.mode : 0;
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
          if (bg3d !== 0) pass.drawFullscreen(sh3d, bg3d as BindingSetId);
        },
      });
      if (!p3d.ok) return p3d;
      const pAtlas = builder.addRasterPass('test.sc-probe.atlas', {
        when: () => getMode().kind === 'atlas',
        colorAttachments: [{ target: outRes.value, loadOp: 'clear', storeOp: 'store' }],
        prepare(frame, res) {
          atlasUbo.set([1, frame.width, frame.height, 0]);
          const sl = res.writeUniform(atlasUboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, sl.offset, sl.length);
          b.bindSceneScParams(1);
          b.bindSceneScDepthAtlas(2);
          b.bindSceneScAlbedoAtlas(3);
          b.bindSceneScNormalAtlas(4);
          b.bindSceneScEmissiveAtlas(5);
          b.bindSceneScDirectAtlas(6);
          b.bindSceneScFinalAtlas(7);
          bgAtlas = b.finish();
        },
        encode(pass) {
          if (bgAtlas !== 0) pass.drawFullscreen(shAtlas, bgAtlas as BindingSetId);
        },
      });
      if (!pAtlas.ok) return pAtlas;
      targets.setCurrentColor?.(outRes.value);
      return ok(undefined);
    },
  };
  return {
    feature,
    dispose() {
      assets.destroyShaderProgram(sh3d);
      assets.destroyShaderProgram(shAtlas);
    },
  };
}

function tallySpOutcomePixels(outcomePx: Uint8Array) {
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
    const r = (outcomePx[i] ?? 0) / 255;
    const g = outcomePx[i + 1] ?? 0;
    const isHero = (outcomePx[i + 2] ?? 0) > 128;
    if (isHero) heroRays++;
    if (g < 32) {
      skyMiss++;
    } else if (g < 96) {
      backfaceReject++;
    } else if (g < 160) {
      fallback++;
    } else if (g < 224) {
      scZeroBlack++;
      if (isHero) heroScZeroBlack++;
    } else {
      scLit++;
      if (isHero) {
        heroScLit++;
        heroLumaSum += r ** 2.2 * 4.0;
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

function extractTapeComputeDispatches(tape: Tape): Map<string, string[]> {
  const passDispatches = new Map<string, string[]>();
  const passLabels = new Map<string, string>();
  for (const ev of tape.events) {
    if (ev.kind === 'beginComputePass') {
      passLabels.set(ev.passHandleId, ev.desc?.label ?? '');
    } else if (ev.kind === 'dispatchWorkgroups') {
      const lbl = passLabels.get(ev.passHandleId) ?? '';
      let list = passDispatches.get(lbl);
      if (!list) {
        list = [];
        passDispatches.set(lbl, list);
      }
      list.push(`direct(${ev.x},${ev.y},${ev.z})`);
    } else if (ev.kind === 'dispatchWorkgroupsIndirect') {
      const lbl = passLabels.get(ev.passHandleId) ?? '';
      let list = passDispatches.get(lbl);
      if (!list) {
        list = [];
        passDispatches.set(lbl, list);
      }
      list.push(`indirect(${ev.indirectBufferHandleId}+${ev.indirectOffset})`);
    }
  }
  return passDispatches;
}

describe('Native HWRT Lumen Surface Cache Cards (Phase 1, Phase 2 & Phase 3 Radiosity)', () => {
  it('captures standard & custom evaluate_surface albedo/normal/emissive into 6-axis MeshCards with zero Pink coverage gaps', async () => {
    const W = 128;
    const H = 128;
    const session = openNativeRayQuerySession({ width: W, height: H, directOutput: false });
    if (!session) return;
    const { renderer, kernel } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const lumenRes = createLumenHwrtKernelFeature(kernel.assets, {
      historyPool,
      surfaceCacheAtlasSize: 512,
      surfaceCacheMaxCapturesPerFrame: 64,
    });
    expect(lumenRes.ok).toBe(true);
    if (!lumenRes.ok) {
      session.dispose();
      return;
    }
    let visMode: { readonly kind: '3d'; readonly mode: number } | { readonly kind: 'atlas' } = {
      kind: '3d',
      mode: 1,
    };
    const probe = createSurfaceCacheProbeFeature(kernel.assets, () => visMode);
    renderer.registerFeature(lumenRes.value.feature).unwrap();
    renderer.registerFeature(probe.feature).unwrap();

    try {
      renderer.ensureMesh({ key: 'box', ...createStaticBoxMesh(0.9, 0.9, 0.9) }).unwrap();

      // Standard red matte box (left)
      renderer
        .ensureMaterial({
          key: 'mat-red',
          baseColor: [0.9, 0.1, 0.1, 1],
          roughness: 0.9,
          metallic: 0.0,
          emissive: [0, 0, 0],
        })
        .unwrap();

      // Custom surface_v1 box (right): procedural blue albedo + green custom emissive via :card shader!
      const customFsHook = `
        base = vec3<f32>(0.12, 0.24, 0.92);
        emissive = vec3<f32>(0.05, 1.8, 0.35);
      `;
      const customMainRes = renderer.registerCustomShader(
        'custom-surface-main',
        buildKernel4BglCustomSurfaceWgsl({
          skinned: false,
          extraVec4Count: 0,
          fsSurfaceWgsl: customFsHook,
        }),
      );
      expect(customMainRes.ok).toBe(true);
      const customCardRes = renderer.registerCustomShader(
        'custom-surface-card',
        buildKernel4BglCustomCardCaptureWgsl({
          skinned: false,
          extraVec4Count: 0,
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
      );
      expect(customCardRes.ok).toBe(true);
      renderer
        .ensureMaterial({
          key: 'mat-custom',
          baseColor: [1, 1, 1, 1],
          roughness: 0.85,
          metallic: 0.0,
          customShaderKey: 'custom-surface-main',
          customCardCaptureShaderKey: 'custom-surface-card',
        })
        .unwrap();

      const camera = makeCamera(W, H, [0, 0.2, 4.6], [0, 0, 0]);
      const frame = {
        width: W,
        height: H,
        camera,
        objects: [
          {
            entityId: 1,
            meshKey: 'box',
            materialKey: 'mat-red',
            worldMatrix: translationMat4(-1.25, 0, 0),
          },
          {
            entityId: 2,
            meshKey: 'box',
            materialKey: 'mat-custom',
            worldMatrix: translationMat4(1.25, 0, 0),
          },
        ],
        lights: [],
        ambientColor: [0, 0, 0] as const,
        mrtGBuffer: true,
      };

      const renderAndRead = (
        mode: { readonly kind: '3d'; readonly mode: number } | { readonly kind: 'atlas' },
      ): Uint8Array => {
        visMode = mode;
        expect(renderer.renderFrame(frame).ok).toBe(true);
        historyPool.advanceFrame();
        const pixels = new Uint8Array(renderer.renderWitnessFrame(frame).unwrap().image.pixels);
        historyPool.advanceFrame();
        return pixels;
      };

      // 1. Albedo view: left box must be red, right custom-surface box must be blue, zero Pink gaps.
      const albedoRgba = renderAndRead({ kind: '3d', mode: 1 });
      const leftAlb = sampleRegionRgb(albedoRgba, W, H, 0.22, 0.42, 0.34, 0.58);
      const rightAlb = sampleRegionRgb(albedoRgba, W, H, 0.66, 0.42, 0.78, 0.58);
      expect(leftAlb.pinkRatio).toBe(0);
      expect(rightAlb.pinkRatio).toBe(0);
      expect(leftAlb.r).toBeGreaterThan(0.7);
      expect(leftAlb.r).toBeGreaterThan(leftAlb.g + 0.45);
      expect(rightAlb.b).toBeGreaterThan(0.7);
      expect(rightAlb.b).toBeGreaterThan(rightAlb.r + 0.45);

      // 2. Normal view: front faces of both boxes face +Z => linear (0.5, 0.5, 1.0), sRGB ~(0.735, 0.735, 1.0).
      const normalRgba = renderAndRead({ kind: '3d', mode: 2 });
      const leftNrm = sampleRegionRgb(normalRgba, W, H, 0.22, 0.42, 0.34, 0.58);
      const rightNrm = sampleRegionRgb(normalRgba, W, H, 0.66, 0.42, 0.78, 0.58);
      expect(leftNrm.b).toBeGreaterThan(0.95);
      expect(Math.abs(leftNrm.r - 0.735)).toBeLessThan(0.05);
      expect(Math.abs(leftNrm.g - 0.735)).toBeLessThan(0.05);
      expect(rightNrm.b).toBeGreaterThan(0.95);
      expect(Math.abs(rightNrm.r - 0.735)).toBeLessThan(0.05);

      // 3. Emissive view: left standard box is dark (0), right custom-surface box glows green!
      const emissiveRgba = renderAndRead({ kind: '3d', mode: 3 });
      const leftEm = sampleRegionRgb(emissiveRgba, W, H, 0.22, 0.42, 0.34, 0.58);
      const rightEm = sampleRegionRgb(emissiveRgba, W, H, 0.66, 0.42, 0.78, 0.58);
      expect(leftEm.r + leftEm.g + leftEm.b).toBeLessThan(0.05);
      expect(rightEm.g).toBeGreaterThan(0.45);
      expect(rightEm.g).toBeGreaterThan(rightEm.r + 0.3);

      // 4. Physical atlas 2D view: top-left quadrant (Albedo) must contain non-empty captured texels.
      const atlasRgba = renderAndRead({ kind: 'atlas' });
      const atlasAlbedo = sampleRegionRgb(atlasRgba, W, H, 0.02, 0.02, 0.48, 0.48);
      expect(atlasAlbedo.r + atlasAlbedo.g + atlasAlbedo.b).toBeGreaterThan(0.05);
    } finally {
      probe.dispose();
      lumenRes.value.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 30_000);

  it('handles small-atlas LRU eviction cleanly and records replayable .rhitape v7 capture passes', async () => {
    const W = 96;
    const H = 96;
    const session = openNativeRayQuerySession({ width: W, height: H, directOutput: false });
    if (!session) return;
    const { renderer, kernel } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const lumenRes = createLumenHwrtKernelFeature(kernel.assets, {
      historyPool,
      surfaceCacheAtlasSize: 256, // Tiny 256x256 atlas (4 full pages) forces sub-bin packing & eviction
      surfaceCacheMaxCapturesPerFrame: 48,
    });
    expect(lumenRes.ok).toBe(true);
    if (!lumenRes.ok) {
      session.dispose();
      return;
    }
    const visMode: { readonly kind: '3d'; readonly mode: number } = { kind: '3d', mode: 1 };
    const probe = createSurfaceCacheProbeFeature(kernel.assets, () => visMode);
    renderer.registerFeature(lumenRes.value.feature).unwrap();
    renderer.registerFeature(probe.feature).unwrap();
    const tmpDir = await mkdtemp(join(tmpdir(), 'forgeax-sc-tape-'));

    try {
      renderer.ensureMesh({ key: 'b', ...createStaticBoxMesh(0.45, 0.45, 0.45) }).unwrap();
      renderer
        .ensureMaterial({
          key: 'm',
          baseColor: [0.2, 0.8, 0.3, 1],
          roughness: 0.9,
          metallic: 0,
        })
        .unwrap();

      const camera = makeCamera(W, H, [0, 2.5, 6.5], [0, 0, 0]);
      const makeGridFrame = (offsetX: number, count: number) => ({
        width: W,
        height: H,
        camera,
        objects: Array.from({ length: count }, (_, i) => ({
          entityId: i + 1,
          meshKey: 'b',
          materialKey: 'm',
          worldMatrix: translationMat4(
            offsetX + (i % 4) * 1.4 - 2.1,
            0,
            Math.floor(i / 4) * 1.4 - 1.4,
          ),
        })),
        lights: [],
        ambientColor: [0, 0, 0] as const,
        mrtGBuffer: true,
      });

      // Frame 0: capture `.rhitape` v7 on the dirty initial capture frame so card_capture + card_copy are recorded!
      const tapePath = join(tmpDir, 'sc-phase1.rhitape');
      const capturePromise = kernel.captureRhiFrame({ frames: 1, outputPath: tapePath });
      const liveWitness = renderer.renderWitnessFrame(makeGridFrame(0, 12)).unwrap();
      expect(liveWitness.image.pixels.length).toBeGreaterThan(0);
      historyPool.advanceFrame();
      const captureRes = await capturePromise;
      expect(captureRes.ok).toBe(true);

      // Verify `.rhitape` v7 contains `kernel.sc.card_capture` & `kernel.sc.card_copy` and replays cleanly.
      const tapeBytes = await readFile(tapePath);
      const diskBytes = new Uint8Array(
        tapeBytes.buffer,
        tapeBytes.byteOffset,
        tapeBytes.byteLength,
      );
      const decoded = decodeTape(diskBytes);
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) return;
      const tape = decoded.value as Tape;
      const model = buildFrameModel(tape);
      const passes = summarizePasses(model);
      const capPass = passes.find((p) => (p.label ?? '').includes('kernel.sc.card_capture'));
      const copyPass = passes.find((p) => (p.label ?? '').includes('kernel.sc.card_copy'));
      expect(capPass).toBeDefined();
      expect(copyPass).toBeDefined();

      const replayRes = await openNativeRhiReplaySession(diskBytes);
      expect(replayRes.ok).toBe(true);
      if (replayRes.ok) {
        try {
          if (copyPass) {
            const ins = await replayRes.value.session.inspectWork(copyPass.workRange[1], [
              'pixels',
              'outputs',
            ]);
            expect(ins.ok).toBe(true);
            if (ins.ok) {
              // When runtime BC5/BC6H/BC7 compression is enabled, `kernel.sc.card_copy_depth` writes
              // persistent `sc_depth` (output 0) while albedo/normal/emissive copy via BC staging buffers.
              // On uncompressed fallback (`kernel.sc.card_copy`), output 1 is persistent `sc_albedo`.
              const isBcDepthOnly = (copyPass.label ?? '').includes('card_copy_depth');
              const targetOut = ins.value.outputs?.[isBcDepthOnly ? 0 : 1];
              expect(targetOut?.result.ok).toBe(true);
              if (targetOut?.result.ok) {
                expect(targetOut.result.value.bytes.some((b) => b !== 0)).toBe(true);
              }
            }
          }
        } finally {
          await replayRes.value.session.dispose();
        }
      }

      // Frames 1..3: churn object set (add/remove/move) under tiny 256x256 atlas without crashes or leaks.
      for (let f = 1; f <= 3; f++) {
        const gf = makeGridFrame(f * 0.25, f === 2 ? 6 : 12);
        if (f === 3) {
          const w = renderer.renderWitnessFrame(gf).unwrap();
          expect(w.image.pixels.length).toBe(W * H * 4);
        } else {
          expect(renderer.renderFrame(gf).ok).toBe(true);
        }
        historyPool.advanceFrame();
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
      probe.dispose();
      lumenRes.value.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 30_000);

  it('computes shadowed DirectLighting and FinalLighting in Surface Cache with zero 0.15m thin-wall bleed and dynamic moving-light refresh', () => {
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
    const lumenRes = createLumenHwrtKernelFeature(kernel.assets, {
      historyPool,
      lightingMode: 'surface-cache',
      skyColor: [0, 0, 0],
      skyIntensity: 0,
      surfaceCacheAtlasSize: 512,
      surfaceCacheMaxCapturesPerFrame: 64,
    });
    expect(lumenRes.ok).toBe(true);
    if (!lumenRes.ok) {
      session.dispose();
      return;
    }
    let visMode: { readonly kind: '3d'; readonly mode: number } | { readonly kind: 'atlas' } = {
      kind: '3d',
      mode: 4,
    };
    const probe = createSurfaceCacheProbeFeature(kernel.assets, () => visMode);
    renderer.registerFeature(lumenRes.value.feature).unwrap();
    renderer.registerFeature(probe.feature).unwrap();

    try {
      // Wide white wall at z=0, thin 0.15m occluder slab blocking the right half from a directional light.
      renderer.ensureMesh({ key: 'wall', ...createStaticBoxMesh(3.2, 2.0, 0.075) }).unwrap();
      renderer.ensureMesh({ key: 'blocker', ...createStaticBoxMesh(1.4, 2.0, 0.1) }).unwrap();
      renderer
        .ensureMaterial({
          key: 'white-wall',
          baseColor: [0.92, 0.9, 0.88, 1],
          roughness: 0.9,
          metallic: 0.0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'blocker-mat',
          baseColor: [0.2, 0.2, 0.2, 1],
          roughness: 0.9,
          metallic: 0.0,
        })
        .unwrap();

      const frontCam = makeCamera(W, H, [0, 0, 5.2], [0, 0, 0]);
      const backCam = makeCamera(W, H, [0, 0, -5.2], [0, 0, 0]);
      const makeScene = (
        cam: ReturnType<typeof makeCamera>,
        lights: readonly Record<string, unknown>[],
        withBlocker: boolean,
      ) => ({
        width: W,
        height: H,
        camera: cam,
        objects: [
          {
            entityId: 1,
            meshKey: 'wall',
            materialKey: 'white-wall',
            worldMatrix: translationMat4(0, 0, 0),
          },
          ...(withBlocker
            ? [
                {
                  entityId: 2,
                  meshKey: 'blocker',
                  materialKey: 'blocker-mat',
                  // Placed off-screen to the right+front along the angled sun ray so it casts a shadow onto right half of wall without blocking the camera.
                  worldMatrix: translationMat4(3.2, 0, 2.0),
                },
              ]
            : []),
        ],
        lights: lights as never,
        ambientColor: [0, 0, 0] as const,
        mrtGBuffer: true,
      });

      const sunLight = [
        {
          id: 1,
          kind: 'directional',
          direction: [-0.71, 0.0, -0.71],
          color: [1.0, 0.96, 0.9],
          intensity: 4.0,
          castShadow: true,
        },
      ];

      // 1. Directional sun with blocker casting shadow onto right side of wall.
      visMode = { kind: '3d', mode: 4 }; // surface-cache-direct
      let dirPx = new Uint8Array(0);
      for (let f = 0; f < 6; f++) {
        dirPx = new Uint8Array(
          renderer.renderWitnessFrame(makeScene(frontCam, sunLight, true)).unwrap().image.pixels,
        );
        historyPool.advanceFrame();
      }
      const litLeft = sampleRegionRgb(dirPx, W, H, 0.16, 0.42, 0.34, 0.58);
      const shadowedRight = sampleRegionRgb(dirPx, W, H, 0.62, 0.42, 0.78, 0.58);
      expect(litLeft.pinkRatio).toBe(0);
      expect(litLeft.r).toBeGreaterThan(0.5);
      // HWRT shadow ray inside DirectLightingHardwareRayTracingCS occludes the shadowed right side!
      expect(shadowedRight.r).toBeLessThan(litLeft.r * 0.25);

      // 2. FinalLighting view (`mode = 0`): lit side is warm white, shadowed side is dark.
      visMode = { kind: '3d', mode: 0 };
      const finalPx = new Uint8Array(
        renderer.renderWitnessFrame(makeScene(frontCam, sunLight, true)).unwrap().image.pixels,
      );
      historyPool.advanceFrame();
      const finalLeft = sampleRegionRgb(finalPx, W, H, 0.16, 0.42, 0.34, 0.58);
      const finalRight = sampleRegionRgb(finalPx, W, H, 0.62, 0.42, 0.78, 0.58);
      expect(finalLeft.r).toBeGreaterThan(0.3);
      expect(finalRight.r).toBeLessThan(finalLeft.r * 0.25);

      // 3. Back face of the 0.15m thin wall must have ZERO light bleed from the front-side sun!
      visMode = { kind: '3d', mode: 4 };
      const backPx = new Uint8Array(
        renderer.renderWitnessFrame(makeScene(backCam, sunLight, true)).unwrap().image.pixels,
      );
      historyPool.advanceFrame();
      const backCenter = sampleRegionRgb(backPx, W, H, 0.3, 0.35, 0.7, 0.65);
      expect(backCenter.r + backCenter.g + backCenter.b).toBeLessThan(0.08);

      // 4. Moving PointLight: starts on LEFT (-2.0, 0, 1.0), then moves to RIGHT (+2.0, 0, 1.0).
      const makePoint = (x: number) => [
        {
          id: 2,
          kind: 'point',
          position: [x, 0, 1.0],
          color: [1.0, 1.0, 1.0],
          intensity: 14.0,
          range: 4.5,
          decay: 2.0,
          castShadow: false,
        },
      ];
      let ptLeftPx = new Uint8Array(0);
      for (let f = 0; f < 6; f++) {
        ptLeftPx = new Uint8Array(
          renderer.renderWitnessFrame(makeScene(frontCam, makePoint(-2.0), false)).unwrap().image
            .pixels,
        );
        historyPool.advanceFrame();
      }
      const p1Left = sampleRegionRgb(ptLeftPx, W, H, 0.16, 0.42, 0.32, 0.58);
      const p1Right = sampleRegionRgb(ptLeftPx, W, H, 0.68, 0.42, 0.84, 0.58);
      expect(p1Left.r).toBeGreaterThan(p1Right.r + 0.25);

      // Move PointLight to the RIGHT: Surface Cache must refresh within 8 frames (right brightens, left decays).
      let ptRightPx = new Uint8Array(0);
      for (let f = 0; f < 8; f++) {
        ptRightPx = new Uint8Array(
          renderer.renderWitnessFrame(makeScene(frontCam, makePoint(2.0), false)).unwrap().image
            .pixels,
        );
        historyPool.advanceFrame();
      }
      const p2Left = sampleRegionRgb(ptRightPx, W, H, 0.16, 0.42, 0.32, 0.58);
      const p2Right = sampleRegionRgb(ptRightPx, W, H, 0.68, 0.42, 0.84, 0.58);
      expect(p2Right.r).toBeGreaterThan(p2Left.r + 0.25);
      expect(p2Left.r).toBeLessThan(p1Left.r - 0.15);
    } finally {
      probe.dispose();
      lumenRes.value.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 30_000);

  it('delivers Custom evaluate_surface GI bounce and mirror reflections via Surface Cache and switches lightingMode cleanly', () => {
    const W = 96;
    const H = 96;
    const session = openNativeRayQuerySession({ width: W, height: H, directOutput: false });
    if (!session) return;
    const { renderer, kernel } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const lumenRes = createLumenHwrtKernelFeature(kernel.assets, {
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
    expect(lumenRes.ok).toBe(true);
    if (!lumenRes.ok) {
      session.dispose();
      return;
    }
    renderer.registerFeature(lumenRes.value.feature).unwrap();

    try {
      renderer.ensureMesh({ key: 'floor', ...createStaticBoxMesh(4.0, 0.1, 4.0) }).unwrap();
      renderer.ensureMesh({ key: 'wall', ...createStaticBoxMesh(4.0, 2.5, 0.15) }).unwrap();
      renderer
        .ensureMaterial({
          key: 'mirror-floor',
          baseColor: [0.95, 0.95, 0.95, 1],
          roughness: 0.05,
          metallic: 1.0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'diffuse-receiver',
          baseColor: [0.92, 0.92, 0.92, 1],
          roughness: 0.92,
          metallic: 0.0,
        })
        .unwrap();

      // Custom surface_v1 shader: baseColor is dark neutral, but procedural custom emissive
      // glows vivid GREEN (0, 8, 0) — invisible to standard Hit Lighting material properties!
      const customFsHook = `
        base = vec3<f32>(0.05, 0.05, 0.05);
        emissive = vec3<f32>(0.0, 8.0, 0.0);
      `;
      const mainRes = renderer.registerCustomShader(
        'custom-green-main',
        buildKernel4BglCustomSurfaceWgsl({
          skinned: false,
          extraVec4Count: 0,
          fsSurfaceWgsl: customFsHook,
        }),
      );
      expect(mainRes.ok).toBe(true);
      const cardRes = renderer.registerCustomShader(
        'custom-green-card',
        buildKernel4BglCustomCardCaptureWgsl({
          skinned: false,
          extraVec4Count: 0,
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
      );
      expect(cardRes.ok).toBe(true);
      renderer
        .ensureMaterial({
          key: 'custom-glow-wall',
          baseColor: [0.05, 0.05, 0.05, 1],
          emissive: [0, 0, 0], // Standard fallback emissive is ZERO; only custom evaluate_surface glows!
          roughness: 0.9,
          metallic: 0.0,
          customShaderKey: 'custom-green-main',
          customCardCaptureShaderKey: 'custom-green-card',
        })
        .unwrap();

      // Camera looks at diffuse-receiver back wall & mirror-floor; custom-glow-wall sits behind/above
      // the camera off-screen so ONLY HWRT GI & Reflections (not screen-space traces!) can see it!
      const cam = makeCamera(W, H, [0, 1.5, 2.2], [0, 0.6, -2.5]);
      const frame = {
        width: W,
        height: H,
        camera: cam,
        objects: [
          {
            entityId: 1,
            meshKey: 'floor',
            materialKey: 'mirror-floor',
            worldMatrix: translationMat4(0, -0.1, 0),
          },
          {
            entityId: 2,
            meshKey: 'wall',
            materialKey: 'diffuse-receiver',
            worldMatrix: translationMat4(0, 2.4, -2.8),
          },
          {
            entityId: 3,
            meshKey: 'wall',
            materialKey: 'custom-glow-wall',
            worldMatrix: translationMat4(0, 2.4, 3.0),
          },
        ],
        lights: [],
        ambientColor: [0, 0, 0] as const,
        mrtGBuffer: true,
      };

      const renderMode = (
        lm: 'surface-cache' | 'hit-lighting-for-reflections' | 'hit-lighting',
      ) => {
        lumenRes.value.setParams({ lightingMode: lm });
        lumenRes.value.resetHistory();
        let px = new Uint8Array(0);
        for (let f = 0; f < 10; f++) {
          px = new Uint8Array(renderer.renderWitnessFrame(frame).unwrap().image.pixels);
          historyPool.advanceFrame();
        }
        return px;
      };

      // 1. Under 'surface-cache', custom evaluate_surface green glow illuminates diffuse back wall via GI!
      const scPx = renderMode('surface-cache');
      const wallSc = sampleRegionRgb(scPx, W, H, 0.25, 0.15, 0.75, 0.45);
      expect(wallSc.g).toBeGreaterThan(0.18);
      expect(wallSc.g).toBeGreaterThan(wallSc.r + 0.12);
      expect(wallSc.g).toBeGreaterThan(wallSc.b + 0.12);

      // 2. Under 'hit-lighting-for-reflections', diffuse GI still uses Surface Cache -> green GI bounce!
      const hlReflPx = renderMode('hit-lighting-for-reflections');
      const wallHlRefl = sampleRegionRgb(hlReflPx, W, H, 0.25, 0.15, 0.75, 0.45);
      expect(wallHlRefl.g).toBeGreaterThan(0.18);
      expect(wallHlRefl.g).toBeGreaterThan(wallHlRefl.r + 0.12);

      // 3. Under 'hit-lighting', standard Hit Lighting ignores custom evaluate_surface -> stays dark!
      const hlPx = renderMode('hit-lighting');
      const wallHl = sampleRegionRgb(hlPx, W, H, 0.25, 0.15, 0.75, 0.45);
      expect(wallHl.g).toBeLessThan(wallSc.g * 0.35);
    } finally {
      lumenRes.value.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 45_000);

  it('converges multi-bounce Cornell Box Card Radiosity cleanly into IndirectLightingAtlas and FinalLightingAtlas', () => {
    const W = 96;
    const H = 96;
    const session = openNativeRayQuerySession({ width: W, height: H, directOutput: false });
    if (!session) return;
    const { renderer, kernel } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const lumenRes = createLumenHwrtKernelFeature(kernel.assets, {
      historyPool,
      lightingMode: 'surface-cache',
      radiosityEnabled: false,
      skyColor: [0, 0, 0],
      skyIntensity: 0,
      surfaceCacheAtlasSize: 512,
      surfaceCacheMaxCapturesPerFrame: 64,
    });
    expect(lumenRes.ok).toBe(true);
    if (!lumenRes.ok) {
      session.dispose();
      return;
    }
    let visMode: { readonly kind: '3d'; readonly mode: number } | { readonly kind: 'atlas' } = {
      kind: '3d',
      mode: 5,
    };
    const probe = createSurfaceCacheProbeFeature(kernel.assets, () => visMode);
    renderer.registerFeature(lumenRes.value.feature).unwrap();
    renderer.registerFeature(probe.feature).unwrap();

    try {
      // Closed box: right wall is bright sunlit RED, left wall is white and completely shadowed from sun!
      renderer.ensureMesh({ key: 'side', ...createStaticBoxMesh(0.15, 2.2, 3.0) }).unwrap();
      renderer.ensureMesh({ key: 'back', ...createStaticBoxMesh(2.4, 2.2, 0.15) }).unwrap();
      renderer.ensureMesh({ key: 'slab', ...createStaticBoxMesh(2.4, 0.15, 3.0) }).unwrap();
      renderer
        .ensureMaterial({
          key: 'red-wall',
          baseColor: [0.95, 0.08, 0.06, 1],
          roughness: 0.9,
          metallic: 0.0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'white-wall',
          baseColor: [0.9, 0.9, 0.9, 1],
          roughness: 0.9,
          metallic: 0.0,
        })
        .unwrap();

      // Closed 6-wall Cornell Box: camera inside looking at the shadowed white back wall (-Z);
      // a spotlight inside the box aims strictly +X onto the RED right wall so ONLY the red right
      // wall receives direct light (white back/left/floor/ceiling have zero direct light!).
      const cam = makeCamera(W, H, [0, 0, 2.0], [0, 0, -2.2]);
      const frame = {
        width: W,
        height: H,
        camera: cam,
        objects: [
          {
            entityId: 1,
            meshKey: 'side',
            materialKey: 'red-wall',
            worldMatrix: translationMat4(2.2, 0, 0),
          },
          {
            entityId: 2,
            meshKey: 'side',
            materialKey: 'white-wall',
            worldMatrix: translationMat4(-2.2, 0, 0),
          },
          {
            entityId: 3,
            meshKey: 'back',
            materialKey: 'white-wall',
            worldMatrix: translationMat4(0, 0, -2.5),
          },
          {
            entityId: 4,
            meshKey: 'slab',
            materialKey: 'white-wall',
            worldMatrix: translationMat4(0, -2.1, 0),
          },
          {
            entityId: 5,
            meshKey: 'slab',
            materialKey: 'white-wall',
            worldMatrix: translationMat4(0, 2.1, 0),
          },
          {
            entityId: 6,
            meshKey: 'back',
            materialKey: 'white-wall',
            worldMatrix: translationMat4(0, 0, 2.8),
          },
        ],
        lights: [
          {
            id: 1,
            kind: 'spot' as const,
            position: [-0.8, 0.0, 0.0] as const,
            direction: [1.0, 0.0, 0.0] as const,
            color: [1.0, 1.0, 1.0] as const,
            intensity: 48.0,
            range: 12.0,
            innerConeAngle: 0.45,
            outerConeAngle: 0.72,
            castShadow: true,
          },
        ],
        ambientColor: [0, 0, 0] as const,
        mrtGBuffer: true,
      };

      // 1. Radiosity OFF: shadowed white back wall has ZERO indirect lighting in IndirectLightingAtlas!
      visMode = { kind: '3d', mode: 5 }; // surface-cache-indirect
      let offPx = new Uint8Array(0);
      for (let f = 0; f < 4; f++) {
        offPx = new Uint8Array(renderer.renderWitnessFrame(frame).unwrap().image.pixels);
        historyPool.advanceFrame();
      }
      const backOff = sampleRegionRgb(offPx, W, H, 0.3, 0.3, 0.7, 0.7);
      expect(backOff.r + backOff.g + backOff.b).toBeLessThan(0.02);

      // 2. Radiosity ON: red wall bounces red multi-bounce indirect irradiance onto the shadowed white back wall!
      lumenRes.value.setParams({ radiosityEnabled: true });
      let f1Px = new Uint8Array(0);
      let f8Px = new Uint8Array(0);
      for (let f = 0; f < 8; f++) {
        const px = new Uint8Array(renderer.renderWitnessFrame(frame).unwrap().image.pixels);
        historyPool.advanceFrame();
        if (f === 0) f1Px = px;
        if (f === 7) f8Px = px;
      }
      const backInd1 = sampleRegionRgb(f1Px, W, H, 0.3, 0.3, 0.7, 0.7);
      const backInd8 = sampleRegionRgb(f8Px, W, H, 0.3, 0.3, 0.7, 0.7);
      // Red multi-bounce irradiance must appear cleanly without NaN or energy explosion!
      expect(backInd8.r).toBeGreaterThan(0.18);
      expect(backInd8.r).toBeGreaterThan(backInd8.g + 0.12);
      expect(backInd8.r).toBeGreaterThan(backInd8.b + 0.12);
      expect(backInd8.r).toBeLessThan(0.95);
      // Multi-bounce convergence: frame 8 >= frame 1 (feedback builds 2nd+ bounce stably).
      expect(backInd8.r).toBeGreaterThanOrEqual(backInd1.r * 0.9);

      // 3. FinalLighting (`mode = 0`) on shadowed back wall now reflects the bounced red indirect light!
      visMode = { kind: '3d', mode: 0 };
      const finPx = new Uint8Array(renderer.renderWitnessFrame(frame).unwrap().image.pixels);
      historyPool.advanceFrame();
      const backFin = sampleRegionRgb(finPx, W, H, 0.3, 0.3, 0.7, 0.7);
      expect(backFin.r).toBeGreaterThan(0.08);
      expect(backFin.r).toBeGreaterThan(backFin.g + 0.05);
    } finally {
      probe.dispose();
      lumenRes.value.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 30_000);

  it('renders CardPlacement (Card ID + OBB wireframes) and pure 3D Card-reconstructed geometry without TLAS', () => {
    const W = 192;
    const H = 128;
    const session = openNativeRayQuerySession({ width: W, height: H, directOutput: false });
    if (!session) return;
    const { renderer, kernel } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const lumenRes = createLumenHwrtKernelFeature(kernel.assets, {
      historyPool,
      mode: 'screen-probe',
      lightingMode: 'surface-cache',
      giEnabled: true,
      reflectionsEnabled: false,
      surfaceCacheAtlasSize: 1024,
      surfaceCacheMaxCapturesPerFrame: 64,
      radiosityEnabled: false,
      skyColor: [0.05, 0.05, 0.05],
      skyIntensity: 0.2,
    });
    expect(lumenRes.ok).toBe(true);
    if (!lumenRes.ok) {
      session.dispose();
      return;
    }

    const scDirectCommon = PIPELINE_WGSL_ASSETS['lumen/surface-cache/direct-common'];
    const shPlacement = kernel.assets
      .registerShaderProgram({
        code: RENDER_WGSL_ASSETS['viewport-output/sc-cards-3d-vis'].replaceAll(
          '__FX_RTPL_SC_COMMON__',
          PIPELINE_WGSL_ASSETS['lumen/surface-cache/common'],
        ),
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: ['rgba16float'],
        label: 'test.sc-placement',
      })
      .unwrap();
    const shObb = kernel.assets
      .registerShaderProgram({
        code: RENDER_WGSL_ASSETS['viewport-output/sc-card-bounds-obb']
          .replaceAll('__FX_RTPL_SC_DIRECT_COMMON__', scDirectCommon)
          .replaceAll('__FX_RTPL_0__', 'texture_depth_2d')
          .replaceAll('__FX_RTPL_1__', 'vec2<i32>(textureDimensions(t_depth, 0))'),
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: ['rgba16float'],
        primitiveTopology: 'line-list',
        label: 'test.sc-obb',
      })
      .unwrap();
    const c3dBuildCode = RENDER_WGSL_ASSETS['viewport-output/sc-card-quads-build'].replaceAll(
      '__FX_RTPL_SC_DIRECT_COMMON__',
      scDirectCommon,
    );
    const shClear = kernel.assets
      .registerShaderProgram({
        code: c3dBuildCode,
        computeEntryPoint: 'cs_clear',
        layoutFamilyId: 0,
        label: 'test.sc-c3d-clear',
      })
      .unwrap();
    const shBuild = kernel.assets
      .registerShaderProgram({
        code: c3dBuildCode,
        computeEntryPoint: 'cs_main',
        layoutFamilyId: 0,
        label: 'test.sc-c3d-build',
      })
      .unwrap();
    const shDraw = kernel.assets
      .registerShaderProgram({
        code: RENDER_WGSL_ASSETS['viewport-output/sc-card-quads-draw'].replaceAll(
          '__FX_RTPL_SC_DIRECT_COMMON__',
          scDirectCommon,
        ),
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: ['rgba16float'],
        depthStencil: {
          format: 'depth32float',
          depthWriteEnabled: true,
          depthCompare: 'greater-equal',
        },
        cullMode: 'none',
        label: 'test.sc-c3d-draw',
      })
      .unwrap();
    const drawArgsBuf = kernel.assets
      .createBuffer(
        { size: 16, usage: 0x18c, label: 'test.sc-c3d-args' },
        new Uint8Array(new Uint32Array([6, 0, 0, 0]).buffer),
      )
      .unwrap();
    const visTexelsBuf = kernel.assets
      .createBuffer({ size: 262_144 * 4, usage: 0x88, label: 'test.sc-c3d-texels' })
      .unwrap();
    const aeBuf = kernel.assets
      .createBuffer(
        { size: 16, usage: 0x48, label: 'test.sc-c3d-ae' },
        new Uint8Array(new Float32Array([1, 1, 0.18, 1]).buffer),
      )
      .unwrap();

    let activeView: 'placement' | 'cards3d' = 'placement';
    const invVp = new Float32Array(16);
    const uboF32 = new Float32Array(24);
    const uboBytes = new Uint8Array(uboF32.buffer);
    const visFeature: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: 'test.sc-card-geom-vis',
      stage: 'after-opaque',
      after: ['lumen-hwrt'],
      install(builder, targets) {
        if (!targets.sceneDepth) return ok(undefined);
        const depthV = builder.view(targets.sceneDepth, { aspect: 'depth-only' });
        const outTex = builder.createTexture('test.sc-geom.out', { format: 'rgba16float' });
        const c3dDepth = builder.createTexture('test.sc-geom.depth', { format: 'depth32float' });
        const drawArgsH = builder.importBuffer('test.sc-geom.args', () => drawArgsBuf);
        const visTexelsH = builder.importBuffer('test.sc-geom.texels', () => visTexelsBuf);
        const aeH = builder.importBuffer('test.sc-geom.ae', () => aeBuf);
        if (!outTex.ok || !c3dDepth.ok || !drawArgsH.ok || !visTexelsH.ok || !aeH.ok) {
          return ok(undefined);
        }
        let bgPlacement = 0;
        let bgObb = 0;
        let bgClear = 0;
        let bgBuild = 0;
        let bgDraw = 0;

        const pPlace = builder.addRasterPass('test.sc-geom.placement', {
          when: () => activeView === 'placement',
          colorAttachments: [{ target: outTex.value, loadOp: 'clear', storeOp: 'store' }],
          prepare(frame, res) {
            kernelMat4Invert(frame.camera.viewProj, invVp);
            uboF32.set(invVp, 0);
            uboF32.set(
              [frame.camera.position[0], frame.camera.position[1], frame.camera.position[2], 6],
              16,
            );
            uboF32.set([1, frame.width, frame.height, 0], 20);
            const sl = res.writeUniform(uboBytes);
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
            bgPlacement = b.finish();
          },
          encode(pass) {
            if (bgPlacement !== 0) pass.drawFullscreen(shPlacement, bgPlacement as BindingSetId);
          },
        });
        if (!pPlace.ok) return pPlace;

        const pObb = builder.addRasterPass('test.sc-geom.obb', {
          when: () => activeView === 'placement',
          reads: [depthV],
          colorAttachments: [{ target: outTex.value, loadOp: 'load', storeOp: 'store' }],
          prepare(frame, res) {
            uboF32.set(frame.camera.viewProj, 0);
            uboF32.set(
              [frame.camera.position[0], frame.camera.position[1], frame.camera.position[2], 0],
              16,
            );
            uboF32.set([frame.width, frame.height, 0, 0], 20);
            const sl = res.writeUniform(uboBytes);
            const b = res.beginBindingSet();
            b.bindUniformSlice(0, sl.offset, sl.length);
            b.bindSceneScParams(1);
            b.bindSceneScCards(2);
            res.bindTexture(b, 3, depthV);
            bgObb = b.finish();
          },
          encode(pass) {
            if (bgObb === 0) return;
            pass.setShaderPipeline(shObb);
            pass.setBindGroup(0, bgObb as BindingSetId);
            pass.draw(24, 256, 0, 0);
          },
        });
        if (!pObb.ok) return pObb;

        const pClear = builder.addComputePass('test.sc-geom.clear', {
          when: () => activeView === 'cards3d',
          bufferWrites: [drawArgsH.value],
          prepare(_frame, res) {
            const b = res.beginBindingSet();
            b.bindBuffer(0, drawArgsBuf, 0);
            bgClear = b.finish();
          },
          encode(pass) {
            if (bgClear !== 0) pass.dispatch(shClear, bgClear as BindingSetId, 0, 0, 1, 1, 1);
          },
        });
        if (!pClear.ok) return pClear;

        const pBuild = builder.addComputePass('test.sc-geom.build', {
          when: () => activeView === 'cards3d',
          bufferWrites: [drawArgsH.value, visTexelsH.value],
          prepare(frame, res) {
            uboF32.set(frame.camera.viewProj, 0);
            uboF32.set(
              [frame.camera.position[0], frame.camera.position[1], frame.camera.position[2], 1],
              16,
            );
            uboF32.set([frame.width, frame.height, 0, 0], 20);
            const sl = res.writeUniform(uboBytes);
            const b = res.beginBindingSet();
            b.bindBuffer(0, drawArgsBuf, 0);
            b.bindUniformSlice(1, sl.offset, sl.length);
            b.bindSceneScParams(2);
            b.bindSceneScCards(3);
            b.bindSceneScCardPages(4);
            b.bindSceneScDepthAtlas(5);
            b.bindSceneScNormalAtlas(6);
            b.bindBuffer(7, visTexelsBuf, 0);
            bgBuild = b.finish();
          },
          encode(pass) {
            if (bgBuild !== 0) pass.dispatch(shBuild, bgBuild as BindingSetId, 0, 0, 16, 16, 64);
          },
        });
        if (!pBuild.ok) return pBuild;

        const pDraw = builder.addRasterPass('test.sc-geom.draw', {
          when: () => activeView === 'cards3d',
          bufferReads: [drawArgsH.value, visTexelsH.value, aeH.value],
          colorAttachments: [
            {
              target: outTex.value,
              loadOp: 'clear',
              storeOp: 'store',
              clearColor: [0.04, 0.06, 0.1, 1],
            },
          ],
          depthAttachment: {
            target: c3dDepth.value,
            loadOp: 'clear',
            storeOp: 'discard',
            clearDepth: 0.0,
          },
          prepare(frame, res) {
            uboF32.set(frame.camera.viewProj, 0);
            uboF32.set(
              [frame.camera.position[0], frame.camera.position[1], frame.camera.position[2], 1],
              16,
            );
            uboF32.set([frame.width, frame.height, 0, 0], 20);
            const sl = res.writeUniform(uboBytes);
            const b = res.beginBindingSet();
            b.bindUniformSlice(0, sl.offset, sl.length);
            b.bindSceneScParams(1);
            b.bindSceneScCards(2);
            b.bindSceneScCardPages(3);
            b.bindBuffer(4, visTexelsBuf, 0);
            b.bindSceneScDepthAtlas(5);
            b.bindSceneScNormalAtlas(6);
            b.bindSceneScFinalAtlas(7);
            b.bindBuffer(8, aeBuf, 0);
            bgDraw = b.finish();
          },
          encode(pass) {
            if (bgDraw === 0) return;
            pass.setShaderPipeline(shDraw);
            pass.setBindGroup(0, bgDraw as BindingSetId);
            pass.drawIndirect(drawArgsBuf, 0);
          },
        });
        if (!pDraw.ok) return pDraw;
        targets.setCurrentColor?.(outTex.value);
        return ok(undefined);
      },
    };

    try {
      renderer.registerFeature(lumenRes.value.feature).unwrap();
      renderer.registerFeature(visFeature).unwrap();
      renderer.ensureMesh({ key: 'box', ...createStaticBoxMesh(0.8, 0.8, 0.8) }).unwrap();
      renderer
        .ensureMaterial({
          key: 'red',
          baseColor: [0.9, 0.1, 0.1, 1],
          roughness: 0.85,
          metallic: 0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'blue',
          baseColor: [0.1, 0.2, 0.9, 1],
          roughness: 0.85,
          metallic: 0,
        })
        .unwrap();

      const frame = {
        width: W,
        height: H,
        camera: makeCamera(W, H, [0, 0.4, 4.8], [0, 0, 0]),
        objects: [
          {
            entityId: 1,
            meshKey: 'box',
            materialKey: 'red',
            worldMatrix: translationMat4(-1.6, 0, 0),
          },
          {
            entityId: 2,
            meshKey: 'box',
            materialKey: 'blue',
            worldMatrix: translationMat4(1.6, 0, 0),
          },
        ],
        lights: [
          {
            id: 1,
            kind: 'directional' as const,
            direction: [0, -0.35, -0.94] as const,
            color: [1, 1, 1] as const,
            intensity: 4.0,
            castShadow: true,
          },
        ],
        ambientColor: [0, 0, 0] as const,
        mrtGBuffer: true,
      };

      // 1. CardPlacement + 3D OBB wireframes: zero Pink on both boxes, distinct Card ID colors.
      activeView = 'placement';
      let placePx = new Uint8Array(0);
      for (let f = 0; f < 4; f++) {
        placePx = new Uint8Array(renderer.renderWitnessFrame(frame).unwrap().image.pixels);
        historyPool.advanceFrame();
      }
      const leftPlace = sampleRegionRgb(placePx, W, H, 0.18, 0.35, 0.34, 0.65);
      const rightPlace = sampleRegionRgb(placePx, W, H, 0.66, 0.35, 0.82, 0.65);
      expect(leftPlace.pinkRatio).toBeLessThan(0.01);
      expect(rightPlace.pinkRatio).toBeLessThan(0.01);
      const idColorDiff =
        Math.abs(leftPlace.r - rightPlace.r) +
        Math.abs(leftPlace.g - rightPlace.g) +
        Math.abs(leftPlace.b - rightPlace.b);
      expect(idColorDiff).toBeGreaterThan(0.15);

      // 2. Pure 3D Card-reconstructed scene (zero TLAS / original mesh triangles):
      //    left card box is lit red, right card box is lit blue, empty center gap shows dark slate backdrop.
      activeView = 'cards3d';
      let c3dPx = new Uint8Array(0);
      for (let f = 0; f < 2; f++) {
        c3dPx = new Uint8Array(renderer.renderWitnessFrame(frame).unwrap().image.pixels);
        historyPool.advanceFrame();
      }
      const leftC3d = sampleRegionRgb(c3dPx, W, H, 0.18, 0.35, 0.34, 0.65);
      const rightC3d = sampleRegionRgb(c3dPx, W, H, 0.66, 0.35, 0.82, 0.65);
      const gapC3d = sampleRegionRgb(c3dPx, W, H, 0.45, 0.42, 0.55, 0.58);
      expect(leftC3d.r).toBeGreaterThan(0.25);
      expect(leftC3d.r).toBeGreaterThan(leftC3d.b + 0.15);
      expect(rightC3d.b).toBeGreaterThan(0.25);
      expect(rightC3d.b).toBeGreaterThan(rightC3d.r + 0.15);
      expect(gapC3d.r).toBeGreaterThan(0.18);
      expect(gapC3d.r).toBeLessThan(0.26);
      expect(gapC3d.b).toBeGreaterThan(gapC3d.r + 0.08);
    } finally {
      kernel.assets.destroyShaderProgram(shPlacement);
      kernel.assets.destroyShaderProgram(shObb);
      kernel.assets.destroyShaderProgram(shClear);
      kernel.assets.destroyShaderProgram(shBuild);
      kernel.assets.destroyShaderProgram(shDraw);
      kernel.assets.destroyBuffer(drawArgsBuf);
      kernel.assets.destroyBuffer(visTexelsBuf);
      kernel.assets.destroyBuffer(aeBuf);
      lumenRes.value.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 30_000);

  it('adaptively splits occluded depth layers for a single merged 4-pillar colonnade mesh without cross-card depth bleeding', () => {
    const W = 192;
    const H = 128;
    const session = openNativeRayQuerySession({ width: W, height: H, directOutput: false });
    if (!session) return;
    const { renderer, kernel } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const lumenRes = createLumenHwrtKernelFeature(kernel.assets, {
      historyPool,
      surfaceCacheAtlasSize: 1024,
      surfaceCacheMaxCapturesPerFrame: 64,
    });
    expect(lumenRes.ok).toBe(true);
    if (!lumenRes.ok) {
      session.dispose();
      return;
    }

    // Build ONE merged mesh containing 4 rectangular pillars aligned along Z (z = +4.5, +1.5, -1.5, -4.5).
    // Under a 6-card AABB layout, pillars 1..3 are 100% occluded by pillar 0 along +Z, producing
    // severe Pink missing-coverage holes on interior pillar front faces.
    const colonnadeMesh = createMergedColonnadeMesh([4.5, 1.5, -1.5, -4.5]);

    let activeView: 'final' | 'placement' | 'cards3d' = 'final';
    const sc3dCode = RENDER_WGSL_ASSETS['viewport-output/sc-cards-3d-vis'].replaceAll(
      '__FX_RTPL_SC_COMMON__',
      PIPELINE_WGSL_ASSETS['lumen/surface-cache/common'],
    );
    const sh3d = kernel.assets
      .registerShaderProgram({
        code: sc3dCode,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: ['rgba16float'],
        label: 'test.sc-v2.3d',
      })
      .unwrap();

    const scDirectCommon = PIPELINE_WGSL_ASSETS['lumen/surface-cache/direct-common'];
    const c3dBuildCode = RENDER_WGSL_ASSETS['viewport-output/sc-card-quads-build'].replaceAll(
      '__FX_RTPL_SC_DIRECT_COMMON__',
      scDirectCommon,
    );
    const shClear = kernel.assets
      .registerShaderProgram({
        code: c3dBuildCode,
        computeEntryPoint: 'cs_clear',
        layoutFamilyId: 0,
        label: 'test.sc-v2.c3d-clear',
      })
      .unwrap();
    const shBuild = kernel.assets
      .registerShaderProgram({
        code: c3dBuildCode,
        computeEntryPoint: 'cs_main',
        layoutFamilyId: 0,
        label: 'test.sc-v2.c3d-build',
      })
      .unwrap();
    const shDraw = kernel.assets
      .registerShaderProgram({
        code: RENDER_WGSL_ASSETS['viewport-output/sc-card-quads-draw'].replaceAll(
          '__FX_RTPL_SC_DIRECT_COMMON__',
          scDirectCommon,
        ),
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: ['rgba16float'],
        depthStencil: {
          format: 'depth32float',
          depthWriteEnabled: true,
          depthCompare: 'greater-equal',
        },
        cullMode: 'none',
        label: 'test.sc-v2.c3d-draw',
      })
      .unwrap();
    const drawArgsBuf = kernel.assets
      .createBuffer(
        { size: 16, usage: 0x18c, label: 'test.sc-v2.args' },
        new Uint8Array(new Uint32Array([6, 0, 0, 0]).buffer),
      )
      .unwrap();
    const visTexelsBuf = kernel.assets
      .createBuffer({ size: 262_144 * 4, usage: 0x88, label: 'test.sc-v2.texels' })
      .unwrap();
    const aeBuf = kernel.assets
      .createBuffer(
        { size: 16, usage: 0x48, label: 'test.sc-v2.ae' },
        new Uint8Array(new Float32Array([1, 1, 0.18, 1]).buffer),
      )
      .unwrap();

    const invVp = new Float32Array(16);
    const uboF32 = new Float32Array(24);
    const uboBytes = new Uint8Array(uboF32.buffer);
    const visFeature: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: 'test.sc-v2-vis',
      stage: 'after-opaque',
      after: ['lumen-hwrt'],
      install(builder, targets) {
        const outTex = builder.createTexture('test.sc-v2.out', { format: 'rgba16float' });
        const c3dDepth = builder.createTexture('test.sc-v2.depth', { format: 'depth32float' });
        const drawArgsH = builder.importBuffer('test.sc-v2.args', () => drawArgsBuf);
        const visTexelsH = builder.importBuffer('test.sc-v2.texels', () => visTexelsBuf);
        const aeH = builder.importBuffer('test.sc-v2.ae', () => aeBuf);
        if (!outTex.ok || !c3dDepth.ok || !drawArgsH.ok || !visTexelsH.ok || !aeH.ok) {
          return ok(undefined);
        }
        let bg3d = 0;
        let bgClear = 0;
        let bgBuild = 0;
        let bgDraw = 0;
        const p3d = builder.addRasterPass('test.sc-v2.3d', {
          when: () => activeView !== 'cards3d',
          colorAttachments: [{ target: outTex.value, loadOp: 'clear', storeOp: 'store' }],
          prepare(frame, res) {
            const modeIdx = activeView === 'placement' ? 6 : 5;
            kernelMat4Invert(frame.camera.viewProj, invVp);
            uboF32.set(invVp, 0);
            uboF32.set(
              [
                frame.camera.position[0],
                frame.camera.position[1],
                frame.camera.position[2],
                modeIdx,
              ],
              16,
            );
            uboF32.set([1, frame.width, frame.height, 0], 20);
            const sl = res.writeUniform(uboBytes);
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
            if (bg3d !== 0) pass.drawFullscreen(sh3d, bg3d as BindingSetId);
          },
        });
        if (!p3d.ok) return p3d;
        const pClear = builder.addComputePass('test.sc-v2.clear', {
          when: () => activeView === 'cards3d',
          bufferWrites: [drawArgsH.value],
          prepare(_frame, res) {
            const b = res.beginBindingSet();
            b.bindBuffer(0, drawArgsBuf, 0);
            bgClear = b.finish();
          },
          encode(pass) {
            if (bgClear !== 0) pass.dispatch(shClear, bgClear as BindingSetId, 0, 0, 1, 1, 1);
          },
        });
        if (!pClear.ok) return pClear;
        const pBuild = builder.addComputePass('test.sc-v2.build', {
          when: () => activeView === 'cards3d',
          bufferWrites: [drawArgsH.value, visTexelsH.value],
          prepare(frame, res) {
            uboF32.set(frame.camera.viewProj, 0);
            uboF32.set(
              [frame.camera.position[0], frame.camera.position[1], frame.camera.position[2], 1],
              16,
            );
            uboF32.set([frame.width, frame.height, 0, 0], 20);
            const sl = res.writeUniform(uboBytes);
            const b = res.beginBindingSet();
            b.bindBuffer(0, drawArgsBuf, 0);
            b.bindUniformSlice(1, sl.offset, sl.length);
            b.bindSceneScParams(2);
            b.bindSceneScCards(3);
            b.bindSceneScCardPages(4);
            b.bindSceneScDepthAtlas(5);
            b.bindSceneScNormalAtlas(6);
            b.bindBuffer(7, visTexelsBuf, 0);
            bgBuild = b.finish();
          },
          encode(pass) {
            if (bgBuild !== 0) pass.dispatch(shBuild, bgBuild as BindingSetId, 0, 0, 16, 16, 64);
          },
        });
        if (!pBuild.ok) return pBuild;
        const pDraw = builder.addRasterPass('test.sc-v2.draw', {
          when: () => activeView === 'cards3d',
          bufferReads: [drawArgsH.value, visTexelsH.value, aeH.value],
          colorAttachments: [
            {
              target: outTex.value,
              loadOp: 'clear',
              storeOp: 'store',
              clearColor: [0.04, 0.06, 0.1, 1],
            },
          ],
          depthAttachment: {
            target: c3dDepth.value,
            loadOp: 'clear',
            storeOp: 'discard',
            clearDepth: 0.0,
          },
          prepare(frame, res) {
            uboF32.set(frame.camera.viewProj, 0);
            uboF32.set(
              [frame.camera.position[0], frame.camera.position[1], frame.camera.position[2], 1],
              16,
            );
            uboF32.set([frame.width, frame.height, 0, 0], 20);
            const sl = res.writeUniform(uboBytes);
            const b = res.beginBindingSet();
            b.bindUniformSlice(0, sl.offset, sl.length);
            b.bindSceneScParams(1);
            b.bindSceneScCards(2);
            b.bindSceneScCardPages(3);
            b.bindBuffer(4, visTexelsBuf, 0);
            b.bindSceneScDepthAtlas(5);
            b.bindSceneScNormalAtlas(6);
            b.bindSceneScFinalAtlas(7);
            b.bindBuffer(8, aeBuf, 0);
            bgDraw = b.finish();
          },
          encode(pass) {
            if (bgDraw === 0) return;
            pass.setShaderPipeline(shDraw);
            pass.setBindGroup(0, bgDraw as BindingSetId);
            pass.drawIndirect(drawArgsBuf, 0);
          },
        });
        if (!pDraw.ok) return pDraw;
        targets.setCurrentColor?.(outTex.value);
        return ok(undefined);
      },
    };

    try {
      renderer.registerFeature(lumenRes.value.feature).unwrap();
      renderer.registerFeature(visFeature).unwrap();
      renderer.ensureMesh({ key: 'colonnade', ...colonnadeMesh }).unwrap();
      renderer
        .ensureMaterial({
          key: 'stone',
          baseColor: [0.9, 0.45, 0.2, 1],
          roughness: 0.85,
          metallic: 0,
        })
        .unwrap();

      // Oblique view exposing the +Z front faces of interior pillars (z = +1.5, -1.5, -4.5)
      // that sit directly behind pillar 0 (z = +4.5) along +Z.
      const makeFrame = (withColonnade: boolean) => ({
        width: W,
        height: H,
        camera: makeCamera(W, H, [4.6, 0.2, 4.2], [0, 0, -1.5]),
        objects: withColonnade
          ? [
              {
                entityId: 42,
                meshKey: 'colonnade',
                materialKey: 'stone',
                worldMatrix: translationMat4(0, 0, 0),
              },
            ]
          : [],
        lights: [
          {
            id: 1,
            kind: 'directional' as const,
            direction: [-0.4, -0.25, -0.88] as const,
            color: [1, 1, 1] as const,
            intensity: 4.5,
            castShadow: true,
          },
        ],
        ambientColor: [0, 0, 0] as const,
        mrtGBuffer: true,
      });

      // 1. Surface Cache Final Lighting view: adaptive multi-card coverage must eliminate Pink
      //    across the occluded interior pillars (< 3% Pink across the full frame!).
      activeView = 'final';
      let finalPx = new Uint8Array(0);
      for (let f = 0; f < 6; f++) {
        finalPx = new Uint8Array(
          renderer.renderWitnessFrame(makeFrame(true)).unwrap().image.pixels,
        );
        historyPool.advanceFrame();
      }
      const fullStats = sampleRegionRgb(finalPx, W, H, 0.05, 0.15, 0.95, 0.85);
      expect(fullStats.pinkRatio).toBeLessThan(0.03);
      // Interior pillars should carry strong warm lit surface radiance (not black/missing).
      expect(fullStats.r).toBeGreaterThan(0.08);

      // 2. Pure 3D Card-reconstructed scene (zero TLAS): verify interior pillars render as lit
      //    warm geometry without leaking across the air gaps or exploding outside their OBBs.
      activeView = 'cards3d';
      let c3dPx = new Uint8Array(0);
      for (let f = 0; f < 2; f++) {
        c3dPx = new Uint8Array(renderer.renderWitnessFrame(makeFrame(true)).unwrap().image.pixels);
        historyPool.advanceFrame();
      }
      const c3dStats = classifyCards3dWarmBackdrop(c3dPx, W * H);
      expect(c3dStats.warmRatio).toBeGreaterThan(0.1);
      expect(c3dStats.backdropRatio).toBeGreaterThan(0.35);

      // 3. Clean multi-card retirement & re-residency: remove the colonnade, render 1 frame, then
      //    re-add it and verify coverage recovers cleanly without allocator leaks or Pink holes.
      activeView = 'final';
      renderer.renderWitnessFrame(makeFrame(false)).unwrap();
      historyPool.advanceFrame();
      for (let f = 0; f < 6; f++) {
        finalPx = new Uint8Array(
          renderer.renderWitnessFrame(makeFrame(true)).unwrap().image.pixels,
        );
        historyPool.advanceFrame();
      }
      const recovered = sampleRegionRgb(finalPx, W, H, 0.05, 0.15, 0.95, 0.85);
      expect(recovered.pinkRatio).toBeLessThan(0.03);
    } finally {
      kernel.assets.destroyShaderProgram(sh3d);
      kernel.assets.destroyShaderProgram(shClear);
      kernel.assets.destroyShaderProgram(shBuild);
      kernel.assets.destroyShaderProgram(shDraw);
      kernel.assets.destroyBuffer(drawArgsBuf);
      kernel.assets.destroyBuffer(visTexelsBuf);
      kernel.assets.destroyBuffer(aeBuf);
      lumenRes.value.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 30_000);

  it('lights Surface Cache pages beyond 16,384 via UE 5.9 adaptive indirect dispatch and reports Screen Probe HWRT ray outcomes', async () => {
    const W = 96;
    const H = 96;
    const session = openNativeRayQuerySession({ width: W, height: H, directOutput: false });
    if (!session) return;
    const { renderer, kernel } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const lumenRes = createLumenHwrtKernelFeature(kernel.assets, {
      historyPool,
      lightingMode: 'surface-cache',
      giEnabled: true,
      reflectionsEnabled: false,
      giIntensity: 1.5,
      raysPerProbe: 8,
      skyColor: [0, 0, 0],
      skyIntensity: 0,
      surfaceCacheAtlasSize: 4096,
      surfaceCacheMaxCapturesPerFrame: 2048,
    });
    expect(lumenRes.ok).toBe(true);
    if (!lumenRes.ok) {
      session.dispose();
      return;
    }

    // Real-GPU Screen Probe HWRT ray-outcome diagnostic shader mirroring `trace-hwrt.wgsl` +
    // `lumen_eval_surface_cache_fast`: casts a full hemisphere of rays from a shaded receiver
    // point `(0, 0.4, -5.5)` into the live TLAS and classifies every ray into:
    //   G = 0/255   -> sky_miss
    //   G = 64/255  -> backface_reject (status == -1.0, single-sided backface discarded)
    //   G = 128/255 -> hit_lighting_fallback (status == 0.0, yellow/pink/uncaptured)
    //   G = 192/255 -> sc_hit_zero_black (status == 1.0 && max(rad) <= 1e-4, silent black!)
    //   G = 255/255 -> sc_hit_lit (status == 1.0 && max(rad) > 1e-4)
    //   R = clamp(luma / 4.0, 0, 1), B = 1 if hit on hero rock wall (z < -9.5).
    const spOutcomeWgsl = `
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

${PIPELINE_WGSL_ASSETS['lumen/surface-cache/final-sampling']}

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
  // Cone/hemisphere of rays centered on -Z (towards hero rock wall) with wide angular spread.
  let sx = in.uv.x * 2.0 - 1.0;
  let sy = (1.0 - in.uv.y) * 2.0 - 1.0;
  let rd = normalize(vec3<f32>(sx * 1.25, sy * 0.75 + 0.12, -1.0));
  let origin = u_probe.origin_pad.xyz;

  var rq: ray_query;
  rayQueryInitialize(&rq, tlas, RayDesc(0x01u, 0x03u, 0.02, 80.0, origin, rd));
  rayQueryProceed(&rq);
  let hit = rayQueryGetCommittedIntersection(&rq);
  if (hit.kind != RAY_QUERY_INTERSECTION_TRIANGLE) {
    return vec4<f32>(0.0, 0.0, 0.0, 1.0); // sky_miss
  }
  let inst = s_rt_instances[hit.instance_custom_data];
  let hit_pos = origin + rd * hit.t;
  let is_hero = select(0.0, 1.0, hit_pos.z < u_probe.hero_z_pad.x);
  let mc_idx = inst.tex_slots.w;
  if (mc_idx == SC_INVALID_MESH_CARDS || mc_idx >= arrayLength(&s_mesh_cards)) {
    return vec4<f32>(0.0, 0.22, is_hero, 1.0); // hit_lighting_fallback (sRGB ~128)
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
      return vec4<f32>(0.0, 0.05, is_hero, 1.0); // backface_reject (sRGB ~64)
    }
    wn = -wn;
  }
  let sc = sample_lumen_mesh_cards_final(mc_idx, hit_pos, wn);
  if (!sc.valid) {
    return vec4<f32>(0.0, 0.22, is_hero, 1.0); // hit_lighting_fallback (sRGB ~128)
  }
  let mx = max(sc.radiance.r, max(sc.radiance.g, sc.radiance.b));
  let luma = dot(sc.radiance, vec3<f32>(0.2126, 0.7152, 0.0722));
  if (mx <= 1e-4) {
    return vec4<f32>(0.0, 0.52, is_hero, 1.0); // sc_hit_zero_black (sRGB ~190)
  }
  return vec4<f32>(clamp(luma / 4.0, 0.0, 1.0), 1.0, is_hero, 1.0); // sc_hit_lit (sRGB 255)
}
`;
    const shOutcomeRes = kernel.assets.registerShaderProgram({
      code: spOutcomeWgsl,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: ['rgba16float'],
      label: 'test.sp-outcome-probe',
    });
    expect(shOutcomeRes.ok).toBe(true);
    if (!shOutcomeRes.ok) {
      lumenRes.value.dispose();
      historyPool.dispose();
      session.dispose();
      return;
    }
    const shOutcome = shOutcomeRes.value;

    let activeView: 'albedo' | 'direct' | 'final' | 'sp-outcome' = 'albedo';
    const outcomeUbo = new Float32Array([0, 0.8, -5.5, 0, -9.5, 0, 0, 0]);
    const outcomeUboBytes = new Uint8Array(outcomeUbo.buffer);

    const sc3dCode = RENDER_WGSL_ASSETS['viewport-output/sc-cards-3d-vis'].replaceAll(
      '__FX_RTPL_SC_COMMON__',
      PIPELINE_WGSL_ASSETS['lumen/surface-cache/common'],
    );
    const sh3d = kernel.assets
      .registerShaderProgram({
        code: sc3dCode,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: ['rgba16float'],
        label: 'test.sc16k.3d',
      })
      .unwrap();

    const invVp = new Float32Array(16);
    const scUbo = new Float32Array(24);
    const scUboBytes = new Uint8Array(scUbo.buffer);

    const diagFeature: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: 'test.sc16k-diag',
      stage: 'after-opaque',
      after: ['lumen-hwrt'],
      install(builder, targets) {
        const outTex = builder.createTexture('test.sc16k.out', { format: 'rgba16float' });
        if (!outTex.ok) return outTex;
        let bg3d = 0;
        let bgOut = 0;
        const p3d = builder.addRasterPass('test.sc16k.3d', {
          when: () => activeView === 'albedo' || activeView === 'direct' || activeView === 'final',
          colorAttachments: [{ target: outTex.value, loadOp: 'clear', storeOp: 'store' }],
          prepare(frame, res) {
            const modeIdx = activeView === 'albedo' ? 1 : activeView === 'direct' ? 4 : 0;
            kernelMat4Invert(frame.camera.viewProj, invVp);
            scUbo.set(invVp, 0);
            scUbo.set(
              [
                frame.camera.position[0],
                frame.camera.position[1],
                frame.camera.position[2],
                modeIdx,
              ],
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
            if (bg3d !== 0) pass.drawFullscreen(sh3d, bg3d as BindingSetId);
          },
        });
        if (!p3d.ok) return p3d;
        const pOut = builder.addRasterPass('test.sc16k.sp-outcome', {
          when: () => activeView === 'sp-outcome',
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
            if (bgOut !== 0) pass.drawFullscreen(shOutcome, bgOut as BindingSetId);
          },
        });
        if (!pOut.ok) return pOut;
        targets.setCurrentColor?.(outTex.value);
        return ok(undefined);
      },
    };

    renderer.registerFeature(lumenRes.value.feature).unwrap();
    renderer.registerFeature(diagFeature).unwrap();

    const tempDir = await mkdtemp(join(tmpdir(), 'forgeax-sc16k-'));
    try {
      renderer.ensureMesh({ key: 'filler', ...createStaticBoxMesh(0.12, 0.12, 0.12) }).unwrap();
      renderer.ensureMesh({ key: 'hero-wall', ...createStaticBoxMesh(6.0, 4.0, 0.4) }).unwrap();
      renderer.ensureMesh({ key: 'receiver', ...createStaticBoxMesh(5.0, 0.15, 4.0) }).unwrap();
      renderer
        .ensureMaterial({
          key: 'mat-filler',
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

      // 2,800 small boxes behind camera (z = +2.5..+6.0 -> viewer_dist 2.5..7.5m -> 16,800 pages < 16,800)
      // pushing the sunlit hero rock wall at z = -11.0 (viewer_dist ~10.6m) strictly to page_idx >= 16,800!
      const objects: Array<{
        entityId: number;
        meshKey: string;
        materialKey: string;
        worldMatrix: Float32Array;
      }> = [];
      for (let i = 0; i < 2800; i++) {
        const col = i % 40;
        const row = Math.floor(i / 40) % 14;
        const layer = Math.floor(i / 560);
        objects.push({
          entityId: 100 + i,
          meshKey: 'filler',
          materialKey: 'mat-filler',
          worldMatrix: translationMat4((col - 19.5) * 0.35, -1.0 + row * 0.35, 2.5 + layer * 0.65),
        });
      }
      // Sunlit hero rock wall at z = -11.0 (strictly beyond page_idx 16,384)
      objects.push({
        entityId: 9001,
        meshKey: 'hero-wall',
        materialKey: 'mat-hero',
        worldMatrix: translationMat4(0, 2.0, -11.0),
      });
      // Shaded floor at z = -5.5
      objects.push({
        entityId: 9002,
        meshKey: 'receiver',
        materialKey: 'mat-recv',
        worldMatrix: translationMat4(0, 0.0, -5.5),
      });

      const frameDesc = {
        width: W,
        height: H,
        camera: makeCamera(W, H, [0, 1.8, 0], [0, 1.8, -11.0]),
        objects,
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

      // Warm up 12 frames so all ~16,812 pages (including hero wall at page_idx >= 16,800) are captured.
      activeView = 'albedo';
      let albedoPx = new Uint8Array(0);
      for (let f = 0; f < 12; f++) {
        albedoPx = new Uint8Array(renderer.renderWitnessFrame(frameDesc).unwrap().image.pixels);
        historyPool.advanceFrame();
      }

      // Capture 1 frame RHI tape to inspect exact sc-build-priority-hist dispatch & num_pages.
      activeView = 'direct';
      const tapePath = join(tempDir, 'sc16k.rhitape');
      const capPromise = kernel.captureRhiFrame({ frames: 1, outputPath: tapePath });
      const directPx = new Uint8Array(renderer.renderWitnessFrame(frameDesc).unwrap().image.pixels);
      historyPool.advanceFrame();
      const capRes = await capPromise;
      expect(capRes.ok).toBe(true);

      activeView = 'final';
      const finalPx = new Uint8Array(renderer.renderWitnessFrame(frameDesc).unwrap().image.pixels);
      historyPool.advanceFrame();

      activeView = 'sp-outcome';
      const outcomePx = new Uint8Array(
        renderer.renderWitnessFrame(frameDesc).unwrap().image.pixels,
      );
      historyPool.advanceFrame();

      const alb = sampleRegionRgb(albedoPx, W, H, 0.3, 0.25, 0.7, 0.65);
      const dir = sampleRegionRgb(directPx, W, H, 0.3, 0.25, 0.7, 0.65);
      const fin = sampleRegionRgb(finalPx, W, H, 0.3, 0.25, 0.7, 0.65);

      const {
        skyMiss,
        backfaceReject,
        fallback,
        scZeroBlack,
        scLit,
        heroRays,
        heroScZeroBlack,
        heroScLit,
        heroLumaSum,
      } = tallySpOutcomePixels(outcomePx);

      const decoded = decodeTape(await readFile(tapePath));
      expect(decoded.ok).toBe(true);
      const tape: Tape = decoded.ok ? decoded.value : ({} as Tape);
      const passDispatches = extractTapeComputeDispatches(tape);
      const findDisp = (needle: string) =>
        [...passDispatches.entries()].find(([k]) => k.includes(needle))?.[1] ?? [];
      const histDisp = findDisp('sc-build-priority-hist');
      const listDisp = findDisp('sc-build-update-list');
      const radHistDisp = findDisp('sc-rad-build-priority-hist');

      // Verify UE 5.9 adaptive indirect dispatch (no hardcoded 256-group / 16,384-page ceiling!).
      expect(histDisp.some((d) => d.startsWith('indirect('))).toBe(true);
      expect(listDisp.some((d) => d.startsWith('indirect('))).toBe(true);
      expect(radHistDisp.some((d) => d.startsWith('indirect('))).toBe(true);

      // Hero wall is captured (valid brown albedo, zero pink).
      expect(alb.pinkRatio).toBeLessThan(0.01);
      expect(alb.r).toBeGreaterThan(0.4);
      // Hero wall at page_idx >= 16,800 MUST receive real direct + final lighting (NOT silent black!).
      expect(dir.r).toBeGreaterThan(0.35);
      expect(fin.r).toBeGreaterThan(0.25);
      expect(heroRays).toBeGreaterThan(500);
      expect(heroScZeroBlack).toBe(0);
      expect(heroScLit).toBeGreaterThan(heroRays * 0.9);
      expect(heroLumaSum / Math.max(1, heroScLit)).toBeGreaterThan(0.5);
      expect(skyMiss).toBeGreaterThan(0);
      expect(scLit + scZeroBlack + fallback + backfaceReject + skyMiss).toBe(W * H);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
      kernel.assets.destroyShaderProgram(sh3d);
      kernel.assets.destroyShaderProgram(shOutcome);
      lumenRes.value.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 60_000);
});
