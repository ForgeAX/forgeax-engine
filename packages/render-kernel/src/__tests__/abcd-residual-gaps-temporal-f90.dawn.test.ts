import {
  buildKernelDeferredLightingWgsl,
  WGSL_KERNEL_4BGL_PBR_OIT,
  WGSL_KERNEL_UNIFORM_PBR_OIT,
} from '@forgeax/engine-shader';
import { WGSL_FORWARD_SCREEN_SHADOW_RECEIVER } from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import {
  type KernelAssetApi,
  type KernelRenderFeature,
  type KernelStandardLightInput,
  type KernelStandardPipelineFrame,
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  ok,
  packKernelMeshVertices,
  packTransparentSortConfigBits,
  type RenderKernelExecutionTarget,
  TEXTURE_FORMAT_RG11B10_UFLOAT,
  TRANSPARENT_SORT_MODE_LAYER_Y,
} from '../index.js';
import { createTaaKernelFeature } from '../pipeline/features/taa-feature.js';
import { buildKernel4BglPbrWgsl, WGSL_KERNEL_UNIFORM_PBR } from '../pipeline/shaders.js';
import { kernelPbrDirectLighting } from '../pipeline/shared-shaders.js';
import { standard3dBrowserPlugin } from '../plugins/standard-3d-browser.js';
import { KernelScenePublication, SceneDeltaWriter } from '../scene-delta.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

function decodeF16(bits: number): number {
  const sign = (bits & 0x8000) !== 0 ? -1 : 1;
  const exp = (bits >>> 10) & 0x1f;
  const frac = bits & 0x03ff;
  if (exp === 0) return sign * 2 ** -14 * (frac / 1024);
  if (exp === 31) return frac === 0 ? sign * Number.POSITIVE_INFINITY : Number.NaN;
  return sign * 2 ** (exp - 15) * (1 + frac / 1024);
}

function inspectRgba16fMotionStats(bytes: Uint8Array): {
  readonly nonZeroCount: number;
  readonly maxAbsVx: number;
} {
  const u16 = new Uint16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
  let nonZeroCount = 0;
  let maxAbsVx = 0;
  for (let i = 0; i + 3 < u16.length; i += 4) {
    const vx = decodeF16(u16[i] ?? 0);
    const vy = decodeF16(u16[i + 1] ?? 0);
    const z = decodeF16(u16[i + 2] ?? 0);
    if (Number.isFinite(vx) && Number.isFinite(z) && z >= 0) {
      const ax = Math.abs(vx);
      const ay = Math.abs(vy);
      if (ax > 1e-3 || ay > 1e-3) nonZeroCount += 1;
      if (ax > maxAbsVx) maxAbsVx = ax;
    }
  }
  return { nonZeroCount, maxAbsVx };
}

function makeQuadMesh(halfW: number, halfH: number) {
  const positions = new Float32Array([
    -halfW,
    -halfH,
    0,
    halfW,
    -halfH,
    0,
    halfW,
    halfH,
    0,
    -halfW,
    halfH,
    0,
  ]);
  const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const uvs = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
  const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
  return { vertices: packKernelMeshVertices(positions, normals, uvs), indices };
}

function translationMat(x: number, y: number, z: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
}

function rotateXMat(angleRad: number): Float32Array {
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  // Column-major Rx(angle): local +Z normal (0,0,1) maps to (0, -s, c).
  return new Float32Array([1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, 0, 0, 0, 1]);
}

function buildCamera(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
  fovDeg = 50,
) {
  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  const viewProj = new Float32Array(16);
  kernelMat4LookAt(eye, target, [0, 1, 0], view);
  kernelMat4Perspective((fovDeg * Math.PI) / 180, 1, 0.1, 100, proj);
  kernelMat4Multiply(proj, view, viewProj);
  return { view, proj, viewProj };
}

describe('Waves A-D Residual Gaps (GAP-1, GAP-2a/b, GAP-4a, GAP-5) Dawn GPU & Unit Suite', () => {
  it('GAP-1: KernelScenePublication writes FXK1 header byte 56 and keeps sortConfigBits sticky across auxiliary commits', () => {
    const pub = new KernelScenePublication();
    const writer = new SceneDeltaWriter();
    const bitsY = packTransparentSortConfigBits(TRANSPARENT_SORT_MODE_LAYER_Y, 1.0, true);
    expect(pub.hasSortConfigChange(bitsY)).toBe(true);

    pub.begin(writer, 0.5, 1 / 60, bitsY);
    const bytes1 = writer.finish();
    const dv1 = new DataView(bytes1.buffer, bytes1.byteOffset, bytes1.byteLength);
    expect(dv1.getUint32(56, true)).toBe(bitsY);
    pub.accept(writer);
    expect(pub.sortConfigBits).toBe(bitsY);
    expect(pub.hasSortConfigChange(bitsY)).toBe(false);

    // Auxiliary cluster-data commit omits sortConfigBits -> must preserve sticky bitsY at offset 56!
    pub.begin(writer, 0.5, 1 / 60);
    writer.setClusterData(new Uint32Array(4));
    const bytes2 = writer.finish();
    const dv2 = new DataView(bytes2.buffer, bytes2.byteOffset, bytes2.byteLength);
    expect(dv2.getUint32(56, true)).toBe(bitsY);
    pub.accept(writer);
    expect(pub.sortConfigBits).toBe(bitsY);
  });

  it('GAP-4a: falls back from rg11b10ufloat to rgba16float when supportsRg11b10ufloatRenderable is false', async () => {
    const realKernel = await createOwnedHeadlessKernel();
    const createdFormats: number[] = [];
    const origCreateTex = realKernel.assets.createTexture.bind(realKernel.assets);
    realKernel.assets.createTexture = (desc, data) => {
      createdFormats.push(desc.format);
      return origCreateTex(desc, data);
    };
    const restrictedKernel = new Proxy(realKernel as RenderKernelExecutionTarget, {
      get(target, prop, receiver) {
        if (prop === 'supportsRg11b10ufloatRenderable') return () => false;
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });
    const renderer = KernelStandardSceneRenderer.create(restrictedKernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    try {
      const quad = makeQuadMesh(0.5, 0.5);
      renderer.ensureMesh({ key: 'q', vertices: quad.vertices, indices: quad.indices }).unwrap();
      renderer.ensureMaterial({ key: 'm', baseColor: [0.8, 0.2, 0.1, 1], unlit: true }).unwrap();
      const cam = buildCamera([0, 0, 3], [0, 0, 0]);
      createdFormats.length = 0;
      renderer
        .renderFrame({
          width: 32,
          height: 32,
          sceneHdrFormat: 'rg11b10ufloat',
          camera: { ...cam, position: [0, 0, 3], clearColor: [0, 0, 0, 1] },
          lights: [],
          objects: [
            { entityId: 1, meshKey: 'q', materialKey: 'm', worldMatrix: translationMat(0, 0, 0) },
          ],
          readbackTicketId: 6101,
        })
        .unwrap();
      const rb = (await renderer.readbackTicket(6101)).unwrap();
      expect(rb.pixels.byteLength).toBe(32 * 32 * 4);
      expect(createdFormats.includes(TEXTURE_FORMAT_RG11B10_UFLOAT)).toBe(false);
    } finally {
      renderer.dispose();
      realKernel.dispose();
    }
  });

  it('GAP-2a: 4x MSAA Forward WGSL_KERNEL_4BGL_SCENE_DATA_TEMPORAL emits non-zero motionUv for moving objects', async () => {
    const kernel = await createOwnedHeadlessKernel();
    const errs: string[] = [];
    kernel.onDeviceError((m) => errs.push(m));
    const assets = kernel.assets as KernelAssetApi;
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    const taa = createTaaKernelFeature(assets, { blendFactor: 0.8 }).unwrap();
    let captureTemporalTicket: number | undefined;
    const temporalTap: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: 'test.msaa-temporal-tap',
      stage: 'before-present',
      install(builder, targets) {
        const sceneTemporal = targets.extras?.sceneTemporal;
        if (sceneTemporal !== undefined) {
          return builder.addReadbackPass('test-msaa-temporal-rb', {
            source: sceneTemporal,
            ticketId: () => captureTemporalTicket,
          });
        }
        return ok(undefined);
      },
    };
    try {
      renderer.registerFeature(taa.feature).unwrap();
      renderer.registerFeature(temporalTap).unwrap();
      const quad = makeQuadMesh(0.45, 0.45);
      renderer.ensureMesh({ key: 'quad', vertices: quad.vertices, indices: quad.indices }).unwrap();
      renderer.ensureMaterial({ key: 'mat', baseColor: [1, 1, 1, 1], unlit: true }).unwrap();
      const cam = buildCamera([0, 0, 3], [0, 0, 0]);
      const size = 64;

      // Stationary 2-frame warmup at x = +0.4 -> 0 motionUv on frame 2
      captureTemporalTicket = undefined;
      renderer
        .renderFrame({
          width: size,
          height: size,
          camera: { ...cam, position: [0, 0, 3], sampleCount: 4, clearColor: [0, 0, 0, 1] },
          lights: [],
          objects: [
            {
              entityId: 1,
              meshKey: 'quad',
              materialKey: 'mat',
              worldMatrix: translationMat(0.4, 0, 0),
            },
          ],
        })
        .unwrap();
      captureTemporalTicket = 6201;
      renderer
        .renderFrame({
          width: size,
          height: size,
          camera: { ...cam, position: [0, 0, 3], sampleCount: 4, clearColor: [0, 0, 0, 1] },
          lights: [],
          objects: [
            {
              entityId: 1,
              meshKey: 'quad',
              materialKey: 'mat',
              worldMatrix: translationMat(0.4, 0, 0),
            },
          ],
        })
        .unwrap();
      const statRb = (await renderer.readbackTicket(6201)).unwrap();
      const statStats = inspectRgba16fMotionStats(statRb.pixels);
      expect(statStats.maxAbsVx).toBeLessThan(2e-3);

      // Frame 3: move object from x = +0.4 -> x = -0.4 under stationary camera!
      captureTemporalTicket = 6202;
      renderer
        .renderFrame({
          width: size,
          height: size,
          camera: { ...cam, position: [0, 0, 3], sampleCount: 4, clearColor: [0, 0, 0, 1] },
          lights: [],
          objects: [
            {
              entityId: 1,
              meshKey: 'quad',
              materialKey: 'mat',
              worldMatrix: translationMat(-0.4, 0, 0),
            },
          ],
        })
        .unwrap();
      const movRb = (await renderer.readbackTicket(6202)).unwrap();
      const movStats = inspectRgba16fMotionStats(movRb.pixels);
      expect(errs).toEqual([]);
      expect(movStats.nonZeroCount).toBeGreaterThan(80);
      expect(movStats.maxAbsVx).toBeGreaterThan(0.1);
    } finally {
      taa.dispose();
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('GAP-2b: Full GBuffer Deferred temporal MRT emits non-zero motionUv for moving objects', async () => {
    const kernel = await createOwnedHeadlessKernel();
    const errs: string[] = [];
    kernel.onDeviceError((m) => errs.push(m));
    let temporalTexId = 0;
    const origCreateTex = kernel.assets.createTexture.bind(kernel.assets);
    kernel.assets.createTexture = (desc, data) => {
      const patched =
        desc.label === 'standard-scene-temporal' ? { ...desc, usage: desc.usage | 0x01 } : desc;
      const r = origCreateTex(patched, data);
      if (r.ok && desc.label === 'standard-scene-temporal') temporalTexId = r.value;
      return r;
    };
    const assets = kernel.assets as KernelAssetApi;
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    const taa = createTaaKernelFeature(assets, { blendFactor: 0.8 }).unwrap();
    try {
      renderer.registerFeature(taa.feature).unwrap();
      const quad = makeQuadMesh(0.45, 0.45);
      renderer.ensureMesh({ key: 'quad', vertices: quad.vertices, indices: quad.indices }).unwrap();
      renderer
        .ensureMaterial({ key: 'pbr', baseColor: [0.8, 0.8, 0.8, 1], metallic: 0, roughness: 0.5 })
        .unwrap();
      const cam = buildCamera([0, 0, 3], [0, 0, 0]);
      const size = 64;
      const lights: readonly KernelStandardLightInput[] = [
        { id: 1, kind: 'directional', direction: [0, 0, -1], color: [1, 1, 1], intensity: 2 },
      ];

      // Stationary 2-frame warmup at x = +0.4
      for (let f = 0; f < 2; f++) {
        renderer
          .renderFrame({
            width: size,
            height: size,
            deferredPath: true,
            compactGbuffer: false,
            deferredSsr: { enabled: true },
            camera: { ...cam, position: [0, 0, 3], clearColor: [0, 0, 0, 1] },
            lights,
            objects: [
              {
                entityId: 1,
                meshKey: 'quad',
                materialKey: 'pbr',
                worldMatrix: translationMat(0.4, 0, 0),
              },
            ],
          })
          .unwrap();
      }
      expect(temporalTexId).toBeGreaterThan(0);
      {
        const rec = kernel.beginFrame(801, size, size).unwrap();
        rec.requestReadback(temporalTexId as never, 6301, 0, 0);
        kernel.submitFrame(rec).unwrap();
        const statRb = (await renderer.readbackTicket(6301)).unwrap();
        expect(inspectRgba16fMotionStats(statRb.pixels).maxAbsVx).toBeLessThan(2e-3);
      }

      // Frame 3: move object from x = +0.4 -> x = -0.4 under stationary camera
      renderer
        .renderFrame({
          width: size,
          height: size,
          deferredPath: true,
          compactGbuffer: false,
          deferredSsr: { enabled: true },
          camera: { ...cam, position: [0, 0, 3], clearColor: [0, 0, 0, 1] },
          lights,
          objects: [
            {
              entityId: 1,
              meshKey: 'quad',
              materialKey: 'pbr',
              worldMatrix: translationMat(-0.4, 0, 0),
            },
          ],
        })
        .unwrap();
      {
        const rec = kernel.beginFrame(802, size, size).unwrap();
        rec.requestReadback(temporalTexId as never, 6302, 0, 0);
        kernel.submitFrame(rec).unwrap();
        const movRb = (await renderer.readbackTicket(6302)).unwrap();
        const movStats = inspectRgba16fMotionStats(movRb.pixels);
        expect(errs).toEqual([]);
        expect(movStats.nonZeroCount).toBeGreaterThan(80);
        expect(movStats.maxAbsVx).toBeGreaterThan(0.1);
      }
    } finally {
      taa.dispose();
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('GAP-5: pure metal (metallic=1, specularIntensity=0) preserves grazing Fresnel F90=1 across Forward, Full GBuffer, Compact GBuffer, and Uniform PBR', async () => {
    // 1. WGSL source parity across all 6 shading pipelines
    expect(kernelPbrDirectLighting(false, true, true)).toContain(
      'let spec_f90 = mix(dielectric_f90, 1.0, metallic);',
    );
    expect(buildKernel4BglPbrWgsl()).toContain(
      'let spec_f90 = mix(dielectric_f90, 1.0, metallic);',
    );
    expect(WGSL_KERNEL_UNIFORM_PBR).toContain('let spec_f90 = mix(dielectric_f90, 1.0, metallic);');
    const deferredWgsl = buildKernelDeferredLightingWgsl();
    expect(deferredWgsl).toContain(
      'dielectric_f90 = saturate(f0_dielectric.g * 50.0);\n    spec_f90 = mix(dielectric_f90, 1.0, metallic);',
    );
    expect(deferredWgsl).toContain(
      'dielectric_f90 = refl.dielectricSpecular.a;\n    spec_f90 = mix(dielectric_f90, 1.0, metallic);',
    );
    expect(WGSL_FORWARD_SCREEN_SHADOW_RECEIVER).toContain(
      'let spec_f90 = mix(dielectric_f90, 1.0, metallic);',
    );
    expect(WGSL_KERNEL_4BGL_PBR_OIT).toContain(
      'let spec_f90 = mix(dielectric_f90, 1.0, metallic);',
    );
    expect(WGSL_KERNEL_UNIFORM_PBR_OIT).toContain(
      'let spec_f90 = mix(dielectric_f90, 1.0, metallic);',
    );

    // 2. Live Dawn GPU pixel readback on pure RED metal (F0 = [1, 0, 0], metallic = 1, specularFactor = 0)!
    // Any shader leaving F90 = 0 (or Compact GBuffer f0.g * 50 = 0) produces G = 0, B = 0 at grazing mirror angle!
    const angle = (-80 * Math.PI) / 180; // local +Z normal -> N = (0, sin 80°, cos 80°) = (0, 0.9848, 0.1736)
    const ny = -Math.sin(angle);
    const nz = Math.cos(angle);
    // Camera at [0, 0, 2.2] -> V = [0, 0, 1]; mirror reflection L_toward = 2*(N.V)*N - V.
    // Test both +L and -L directional lights (or symmetric dual grazing lights) so sign convention never masks F90:
    const lx = 0;
    const ly = 2 * nz * ny;
    const lz = 2 * nz * nz - 1;
    const grazingLights: readonly KernelStandardLightInput[] = [
      { id: 1, kind: 'directional', direction: [-lx, -ly, -lz], color: [1, 1, 1], intensity: 12 },
      { id: 2, kind: 'directional', direction: [lx, ly, lz], color: [1, 1, 1], intensity: 12 },
    ];

    const runGrazingReadback = async (
      mode: 'forward' | 'full-gbuffer' | 'compact-gbuffer' | 'uniform-pbr',
    ) => {
      const realKernel = await createOwnedHeadlessKernel();
      const targetKernel: RenderKernelExecutionTarget =
        mode === 'uniform-pbr'
          ? new Proxy(realKernel as RenderKernelExecutionTarget, {
              get(target, prop, receiver) {
                if (prop === 'supportsScene4Bgl') return () => false;
                const val = Reflect.get(target, prop, receiver);
                return typeof val === 'function' ? val.bind(target) : val;
              },
            })
          : realKernel;
      const renderer = KernelStandardSceneRenderer.create(targetKernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
      try {
        const quad = makeQuadMesh(1.8, 3.5);
        renderer
          .ensureMesh({ key: 'metalQuad', vertices: quad.vertices, indices: quad.indices })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'redMetal0',
            baseColor: [1.0, 0.0, 0.0, 1.0],
            metallic: 1.0,
            roughness: 0.22,
            specularFactor: 0.0,
            doubleSided: true,
          })
          .unwrap();
        const cam = buildCamera([0, 0, 2.2], [0, 0, 0], 45);
        const size = 64;
        renderer
          .renderFrame({
            width: size,
            height: size,
            ...(mode === 'full-gbuffer'
              ? { deferredPath: true, compactGbuffer: false }
              : mode === 'compact-gbuffer'
                ? { deferredPath: true, compactGbuffer: true }
                : {}),
            camera: {
              ...cam,
              position: [0, 0, 2.2],
              clearColor: [0, 0, 0, 1],
              tonemap: 'none',
              exposure: 1.0,
            },
            lights: grazingLights,
            objects: [
              {
                entityId: 1,
                meshKey: 'metalQuad',
                materialKey: 'redMetal0',
                worldMatrix: rotateXMat(angle),
              },
            ],
            readbackTicketId: 6501,
          })
          .unwrap();
        const rb = (await renderer.readbackTicket(6501)).unwrap();
        const cOff = ((size >>> 1) * size + (size >>> 1)) * 4;
        return {
          r: rb.pixels[cOff] ?? 0,
          g: rb.pixels[cOff + 1] ?? 0,
          b: rb.pixels[cOff + 2] ?? 0,
        };
      } finally {
        renderer.dispose();
        realKernel.dispose();
      }
    };

    for (const mode of ['forward', 'full-gbuffer', 'compact-gbuffer', 'uniform-pbr'] as const) {
      const px = await runGrazingReadback(mode);
      expect(px.r, `${mode} R`).toBeGreaterThan(120);
      // Achromatic grazing Fresnel F90 = 1.0 lifts pure-red metal (F0.gb = 0, specularFactor = 0) well above 0!
      expect(px.g, `${mode} G`).toBeGreaterThan(50);
      expect(px.b, `${mode} B`).toBeGreaterThan(50);
    }
  });
});
