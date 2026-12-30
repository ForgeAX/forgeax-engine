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
import { TEXTURE_FORMAT_RGBA16_FLOAT } from '../dynamic-texture.js';
import { TemporalHistoryPool } from '../graph/temporal-history.js';
import { createDynamicGiKernelFeature } from '../pipeline/features/dynamic-gi-feature.js';
import { buildKernel4BglCustomSurfaceWgsl } from '../pipeline/shaders.js';
import { LAYOUT_FAMILY_SCENE_4BGL } from '../pso-key.js';

const REQUIRE_NATIVE_RAY_QUERY = process.env.FORGEAX_REQUIRE_NATIVE_RAY_QUERY === '1';

function openNativeRayQuerySession(opts: Parameters<typeof createNativeStandardSceneRenderer>[0]) {
  if (!isNativeRenderKernelAvailable()) {
    if (REQUIRE_NATIVE_RAY_QUERY) {
      throw new Error(
        'FORGEAX_REQUIRE_NATIVE_RAY_QUERY=1 requires @forgeax/engine-native-runtime native addon.',
      );
    }
    return undefined;
  }
  const res = createNativeStandardSceneRenderer(opts);
  if (!res.ok) {
    if (REQUIRE_NATIVE_RAY_QUERY) {
      throw new Error(`Failed to create native renderer: ${res.error.message}`);
    }
    return undefined;
  }
  const caps = res.value.kernel.getThreadStats();
  if (!caps.ok || !caps.value.rayQuery) {
    res.value.dispose();
    if (REQUIRE_NATIVE_RAY_QUERY) {
      throw new Error('Adapter lacks hardware/Lavapipe rayQuery capability.');
    }
    return undefined;
  }
  return res.value;
}

function f32ToF16(val: number): number {
  const f32 = new Float32Array(1);
  const u32 = new Uint32Array(f32.buffer);
  f32[0] = val;
  const x = u32[0] ?? 0;
  const sign = (x >>> 16) & 0x8000;
  const exp = ((x >>> 23) & 0xff) - 127 + 15;
  const mant = (x >>> 13) & 0x03ff;
  if (exp <= 0) return sign;
  if (exp >= 31) return sign | 0x7c00;
  return sign | (exp << 10) | mant;
}

function buildSolidFacesCubemapRgba16f(
  size: number,
  faces: readonly (readonly [number, number, number])[],
): Uint16Array {
  const out = new Uint16Array(size * size * 4 * 6);
  let cursor = 0;
  for (let f = 0; f < 6; f++) {
    const col = faces[f] ?? [0, 0, 0];
    const r = f32ToF16(col[0]);
    const g = f32ToF16(col[1]);
    const b = f32ToF16(col[2]);
    const a = f32ToF16(1.0);
    for (let i = 0; i < size * size; i++) {
      out[cursor++] = r;
      out[cursor++] = g;
      out[cursor++] = b;
      out[cursor++] = a;
    }
  }
  return out;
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

function translationMatrix(x: number, y: number, z: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
}

function srgbByteToLinear(v: number): number {
  const c = Math.max(0, Math.min(1, v / 255));
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function measureRoiRgb(
  pixels: Uint8Array,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly linR: number;
  readonly linG: number;
  readonly linB: number;
} {
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let lrSum = 0;
  let lgSum = 0;
  let lbSum = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = (y * width + x) * 4;
      const r = pixels[idx] ?? 0;
      const g = pixels[idx + 1] ?? 0;
      const b = pixels[idx + 2] ?? 0;
      rSum += r;
      gSum += g;
      bSum += b;
      lrSum += srgbByteToLinear(r);
      lgSum += srgbByteToLinear(g);
      lbSum += srgbByteToLinear(b);
      count++;
    }
  }
  if (count === 0) return { r: 0, g: 0, b: 0, linR: 0, linG: 0, linB: 0 };
  return {
    r: rSum / count,
    g: gSum / count,
    b: bSum / count,
    linR: lrSum / count,
    linG: lgSum / count,
    linB: lbSum / count,
  };
}

describe('DynamicGi P0: real sky/IBL cubemap & translucent/SLW consumption', () => {
  it('drives DynamicGi GI and mirror reflections from directional HDRI cubemap with rotation, Y-inversion, and zero-sky black fallback', () => {
    const session = openNativeRayQuerySession({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      defaultClearColor: [0, 0, 0, 1],
      defaultAmbientColor: [0, 0, 0],
    });
    if (session === undefined) return;

    try {
      const { kernel, renderer } = session;
      const historyPool = new TemporalHistoryPool(kernel.assets);
      const dynamicGi = createDynamicGiKernelFeature(kernel.assets, {
        historyPool,
        giEnabled: true,
        mode: 'screen-probe',
        reflectionsEnabled: true,
        raysPerProbe: 4,
        giIntensity: 0.8,
        reflectionsIntensity: 0.8,
        maxReflectionRoughness: 0.4,
        skyColor: [0, 0, 0],
        skyIntensity: 0,
      }).unwrap();
      expect(renderer.registerFeature(dynamicGi.feature).ok).toBe(true);

      const cubeData = buildSolidFacesCubemapRgba16f(8, [
        [2.4, 0.0, 0.0], // +X: Red
        [0.0, 2.4, 0.0], // -X: Green
        [0.0, 0.0, 2.4], // +Y: Blue
        [2.4, 2.4, 0.0], // -Y: Yellow
        [0.05, 0.05, 0.05], // +Z: Neutral dim
        [0.05, 0.05, 0.05], // -Z: Neutral dim
      ]);
      const envCubeTexId = renderer
        .ensureTexture({
          key: 'dir-hdri-cube',
          width: 8,
          height: 8,
          arrayLayerCount: 6,
          mipLevelCount: 1,
          textureBindingViewDimension: 'cube',
          format: TEXTURE_FORMAT_RGBA16_FLOAT,
          data: cubeData,
        })
        .unwrap();

      renderer.ensureMesh({ key: 'slab', ...createBoxMesh(1.6, 0.15, 2.0) }).unwrap();
      // Zero direct envMapIntensity so ONLY DynamicGi GI & DynamicGi reflections can illuminate the slabs!
      renderer
        .ensureMaterial({
          key: 'matte-white',
          baseColor: [0.9, 0.9, 0.9, 1],
          metallic: 0.0,
          roughness: 0.9,
          envMapIntensity: 0.0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mirror-white',
          baseColor: [0.95, 0.95, 0.95, 1],
          metallic: 1.0,
          roughness: 0.05,
          envMapIntensity: 0.0,
        })
        .unwrap();

      const width = 96;
      const height = 64;
      const view = new Float32Array(16);
      const proj = new Float32Array(16);
      const viewProj = new Float32Array(16);
      kernelMat4LookAt([0, 2.2, 3.0], [0, 0.0, 0.0], [0, 1, 0], view);
      kernelMat4Perspective(Math.PI / 3, width / height, 0.1, 60, proj);
      kernelMat4Multiply(proj, view, viewProj);

      const renderVariant = (opts: {
        readonly useEnv: boolean;
        readonly yInverted?: boolean;
        readonly rotation?: readonly [number, number, number, number];
      }) => {
        dynamicGi.resetHistory();
        const frame = {
          width,
          height,
          camera: {
            position: [0, 2.2, 3.0] as const,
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
              materialKey: 'matte-white',
              worldMatrix: translationMatrix(-1.7, 0, 0),
            },
            {
              entityId: 2,
              meshKey: 'slab',
              materialKey: 'mirror-white',
              worldMatrix: translationMatrix(1.7, 0, 0),
            },
          ],
          lights: [],
          ambientColor: [0, 0, 0] as const,
          skylight: {
            skyColor: [0, 0, 0] as const,
            groundColor: [0, 0, 0] as const,
            intensity: 0,
          },
          ...(opts.useEnv
            ? {
                envCubeTextureId: envCubeTexId,
                envCubeIntensity: 1.0,
                envCubeMipCount: 1,
                envCubePrefiltered: false,
                envCubeYInverted: opts.yInverted === true,
                ...(opts.rotation !== undefined ? { envCubeRotation: opts.rotation } : {}),
              }
            : {}),
          mrtGBuffer: true,
        };
        let pixels = new Uint8Array(0);
        for (let i = 0; i < 6; i++) {
          if (i === 5) {
            pixels = new Uint8Array(renderer.renderWitnessFrame(frame).unwrap().image.pixels);
          } else {
            expect(renderer.renderFrame(frame).ok).toBe(true);
          }
          historyPool.advanceFrame();
        }
        return {
          matte: measureRoiRgb(pixels, width, 16, 26, 36, 46),
          mirror: measureRoiRgb(pixels, width, 60, 26, 80, 46),
        };
      };

      // 1. Standard Y-up cubemap: +Y face is Blue -> both matte GI and mirror reflection are blue-dominant.
      const standard = renderVariant({ useEnv: true, yInverted: false });
      expect(standard.matte.b).toBeGreaterThan(25);
      expect(standard.matte.linB).toBeGreaterThan(standard.matte.linR * 1.8);
      expect(standard.matte.linB).toBeGreaterThan(standard.matte.linG * 1.8);
      expect(standard.mirror.b).toBeGreaterThan(35);
      expect(standard.mirror.linB).toBeGreaterThan(standard.mirror.linR * 2.5);
      expect(standard.mirror.linB).toBeGreaterThan(standard.mirror.linG * 2.5);

      // 2. Y-inverted cubemap (atmosphere-sky.ibl convention): +Y flips to layer 3 (-Y = Yellow).
      const inverted = renderVariant({ useEnv: true, yInverted: true });
      expect(inverted.matte.r).toBeGreaterThan(25);
      expect(inverted.matte.g).toBeGreaterThan(25);
      expect(inverted.matte.linR).toBeGreaterThan(inverted.matte.linB * 2.0);
      expect(inverted.matte.linG).toBeGreaterThan(inverted.matte.linB * 2.0);
      expect(inverted.mirror.r).toBeGreaterThan(35);
      expect(inverted.mirror.g).toBeGreaterThan(35);
      expect(inverted.mirror.linR).toBeGreaterThan(inverted.mirror.linB * 3.0);
      expect(inverted.mirror.linG).toBeGreaterThan(inverted.mirror.linB * 3.0);

      // 3. +90 deg Z rotation: inverse-rotating +Y lands on +X (Red).
      const s45 = Math.SQRT1_2;
      const rotated = renderVariant({
        useEnv: true,
        yInverted: false,
        rotation: [0, 0, s45, s45],
      });
      expect(rotated.matte.r).toBeGreaterThan(25);
      expect(rotated.matte.linR).toBeGreaterThan(rotated.matte.linG * 1.8);
      expect(rotated.matte.linR).toBeGreaterThan(rotated.matte.linB * 1.8);
      expect(rotated.mirror.r).toBeGreaterThan(35);
      expect(rotated.mirror.linR).toBeGreaterThan(rotated.mirror.linG * 2.5);
      expect(rotated.mirror.linR).toBeGreaterThan(rotated.mirror.linB * 2.5);

      // 4. Zero-sky black fallback: no cubemap and zero sky intensity stays exact black.
      const dark = renderVariant({ useEnv: false });
      expect(dark.matte.r + dark.matte.g + dark.matte.b).toBeLessThan(3);
      expect(dark.mirror.r + dark.mirror.g + dark.mirror.b).toBeLessThan(3);

      dynamicGi.dispose();
      historyPool.dispose();
    } finally {
      session.dispose();
    }
  }, 30_000);

  it('delivers colored DynamicGi RC indirect bounce GI and reflections to translucent PBR and Single-Layer Water', () => {
    const session = openNativeRayQuerySession({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      defaultClearColor: [0, 0, 0, 1],
      defaultAmbientColor: [0, 0, 0],
    });
    if (session === undefined) return;

    try {
      const { kernel, renderer } = session;
      const historyPool = new TemporalHistoryPool(kernel.assets);
      const dynamicGi = createDynamicGiKernelFeature(kernel.assets, {
        historyPool,
        giEnabled: true,
        mode: 'screen-probe',
        reflectionsEnabled: true,
        raysPerProbe: 4,
        giIntensity: 2.0,
        reflectionsIntensity: 1.0,
        skyColor: [0, 0, 0],
        skyIntensity: 0,
      }).unwrap();
      expect(renderer.registerFeature(dynamicGi.feature).ok).toBe(true);

      // Register a minimal SLW-style water shader (same fsIndirectLightingWgsl contract as ecs-water-slw.ts).
      const slwShaderWgsl = buildKernel4BglCustomSurfaceWgsl({
        skinned: false,
        forwardExtras: true,
        fsIndirectLightingWgsl:
          '    indirect_diffuse = indirect_diffuse + vec3<f32>(0.85, 0.9, 0.95) * (env_irr_out * 0.65);',
      });
      const slwReg = renderer.registerCustomShader('test-slw-water', slwShaderWgsl, {
        layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
        blendMode: 'alpha',
        cullMode: 'none',
        colorFormats: ['rgba16float'],
        depthStencil: {
          format: 'depth32float',
          depthWriteEnabled: false,
          depthCompare: 'greater-equal',
        },
      });
      expect(slwReg.ok, slwReg.ok ? '' : slwReg.error.message).toBe(true);

      renderer.ensureMesh({ key: 'wall', ...createBoxMesh(0.25, 2.4, 3.0) }).unwrap();
      renderer.ensureMesh({ key: 'floor', ...createBoxMesh(4.0, 0.2, 4.0) }).unwrap();
      renderer.ensureMesh({ key: 'tr-box', ...createBoxMesh(0.9, 0.9, 0.9) }).unwrap();
      renderer.ensureMesh({ key: 'water-plane', ...createBoxMesh(1.5, 0.04, 1.5) }).unwrap();

      // Strongly emissive red wall on the left (-X) drives pure indirect red bounce into the room.
      renderer
        .ensureMaterial({
          key: 'emissive-red-wall',
          baseColor: [0.95, 0.04, 0.03, 1],
          emissive: [3.2, 0.04, 0.03],
          metallic: 0.0,
          roughness: 0.85,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'dark-floor',
          baseColor: [0.22, 0.22, 0.22, 1],
          metallic: 0.0,
          roughness: 0.9,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'translucent-white',
          baseColor: [0.92, 0.92, 0.92, 0.88],
          transparent: true,
          alphaMode: 'blend',
          depthWrite: false,
          metallic: 0.0,
          roughness: 0.22,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'slw-water',
          baseColor: [0.85, 0.9, 0.95, 0.9],
          transparent: true,
          alphaMode: 'blend',
          depthWrite: false,
          metallic: 0.0,
          roughness: 0.08,
          queue: 2550,
          customShaderKey: 'test-slw-water',
        })
        .unwrap();

      const width = 96;
      const height = 64;
      const view = new Float32Array(16);
      const proj = new Float32Array(16);
      const viewProj = new Float32Array(16);
      kernelMat4LookAt([0.4, 2.0, 4.2], [0.2, 0.6, 0.0], [0, 1, 0], view);
      kernelMat4Perspective(Math.PI / 3, width / height, 0.1, 60, proj);
      kernelMat4Multiply(proj, view, viewProj);

      const renderScene = (dynamicGiOn: boolean) => {
        renderer.setFeatureEnabled(dynamicGi.feature.name, dynamicGiOn);
        dynamicGi.resetHistory();
        const frame = {
          width,
          height,
          camera: {
            position: [0.4, 2.0, 4.2] as const,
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
              materialKey: 'emissive-red-wall',
              worldMatrix: translationMatrix(-2.4, 1.4, 0.0),
            },
            {
              entityId: 2,
              meshKey: 'floor',
              materialKey: 'dark-floor',
              worldMatrix: translationMatrix(0.0, -0.35, 0.0),
            },
            {
              entityId: 3,
              meshKey: 'tr-box',
              materialKey: 'translucent-white',
              worldMatrix: translationMatrix(-0.2, 1.05, 0.0),
            },
            {
              entityId: 4,
              meshKey: 'water-plane',
              materialKey: 'slw-water',
              worldMatrix: translationMatrix(1.45, 0.15, 0.5),
            },
          ],
          lights: [],
          ambientColor: [0, 0, 0] as const,
          skylight: {
            skyColor: [0, 0, 0] as const,
            groundColor: [0, 0, 0] as const,
            intensity: 0,
          },
          hasWaterSlw: true,
          mrtGBuffer: true,
        };
        let pixels = new Uint8Array(0);
        const count = dynamicGiOn ? 8 : 2;
        for (let i = 0; i < count; i++) {
          if (i === count - 1) {
            pixels = new Uint8Array(renderer.renderWitnessFrame(frame).unwrap().image.pixels);
          } else {
            expect(renderer.renderFrame(frame).ok).toBe(true);
          }
          historyPool.advanceFrame();
        }
        return {
          passes: renderer.getExecutedPassNames(),
          translucent: measureRoiRgb(pixels, width, 34, 18, 50, 34),
          water: measureRoiRgb(pixels, width, 62, 34, 82, 50),
        };
      };

      const off = renderScene(false);
      const on = renderScene(true);

      expect(on.passes).toContain('dynamic-gi.tv-trace-hwrt');
      expect(on.passes).toContain('dynamic-gi.tv-integrate');
      expect(on.passes).toContain('water-slw-inner-color');
      expect(on.passes).toContain('standard-forward-transparent');

      // DynamicGi OFF: translucent cube & SLW water receive no indirect bounce (near-black).
      expect(off.translucent.r).toBeLessThan(8);
      expect(off.water.r).toBeLessThan(8);

      // DynamicGi ON: translucent cube & SLW water receive strong red indirect bounce GI & reflection!
      expect(on.translucent.r - off.translucent.r).toBeGreaterThan(20);
      expect(on.translucent.r).toBeGreaterThan(on.translucent.g * 1.8);
      expect(on.translucent.r).toBeGreaterThan(on.translucent.b * 1.8);

      expect(on.water.r - off.water.r).toBeGreaterThan(15);
      expect(on.water.r).toBeGreaterThan(on.water.g * 1.5);
      expect(on.water.r).toBeGreaterThan(on.water.b * 1.5);

      dynamicGi.dispose();
      historyPool.dispose();
    } finally {
      session.dispose();
    }
  }, 30_000);
});
