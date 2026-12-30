// End-to-end real-GPU verification for DynamicGi HWRT Round 1 (parity):
// - R1-5: IES Profiles + Light Function Atlas in DynamicGi Hit Lighting & Surface Cache Direct Lighting
// - R1-3: ClearCoat Dual-Lobe Specular in Deferred G-Buffer/Lighting, DynamicGi Reflections & Hit Lighting
// - R1-4: Volumetric Fog GI Injection from DynamicGi (32x32x32 2-band directional HG GI)
// - R1-1: Single-Layer Water -> DynamicGi HWRT Reflections (off-screen reflection + zero-overhead OFF gating)
// - R1-2: Front-Layer Translucency -> DynamicGi HWRT Reflections (depth-matched front pane + zero-overhead OFF gating)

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
import { TEXTURE_FORMAT_R16_FLOAT, TEXTURE_FORMAT_RGBA8_UNORM } from '../dynamic-texture.js';
import { TemporalHistoryPool } from '../graph/temporal-history.js';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../host-bridge/contracts/gpu-texture-usage.js';
import {
  LIGHT_FUNCTION_INFO_STRIDE_BYTES,
  LightFunctionAtlasLightType,
  packLightFunctionInfoBuffer,
} from '../host-bridge/light-function-atlas-allocator.js';
import { createDynamicGiKernelFeature } from '../pipeline/features/dynamic-gi-feature.js';
import { createFroxelVolumetricFogFeature } from '../pipeline/features/froxel-volumetric-fog-feature.js';
import { buildKernel4BglCustomSurfaceWgsl } from '../pipeline/shaders.js';
import { LAYOUT_FAMILY_SCENE_4BGL } from '../pso-key.js';

const REQUIRE_NATIVE_RAY_QUERY = process.env.FORGEAX_REQUIRE_NATIVE_RAY_QUERY === '1';
const GPU_BUFFER_USAGE_COPY_DST = 0x0008;
const GPU_BUFFER_USAGE_STORAGE = 0x0080;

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
    if (!face) continue;
    const base = f * 4;
    for (const p of face.c) {
      pos.push(p[0], p[1], p[2]);
      norm.push(face.n[0], face.n[1], face.n[2]);
    }
    uvs.push(0, 0, 1, 0, 1, 1, 0, 1);
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  const positions = new Float32Array(pos);
  const normals = new Float32Array(norm);
  const uvArr = new Float32Array(uvs);
  return {
    positions,
    vertices: packKernelMeshVertices(pos, norm, uvs),
    channels: packKernelMeshChannels(positions, normals, uvArr),
    indices: new Uint32Array(idx),
  };
}

function translationMat(x: number, y: number, z: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
}

function makeCamera(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
  w: number,
  h: number,
  fov = Math.PI / 3,
) {
  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  const viewProj = new Float32Array(16);
  kernelMat4LookAt(eye, target, [0, 1, 0], view);
  kernelMat4Perspective(fov, w / h, 0.1, 80.0, proj);
  kernelMat4Multiply(proj, view, viewProj);
  return { position: eye, view, proj, viewProj, tonemap: 'aces' as const, exposure: 1.0 };
}

function sampleRegionRgb(
  pixels: Uint8Array,
  width: number,
  height: number,
  u0: number,
  v0: number,
  u1: number,
  v1: number,
) {
  const x0 = Math.max(0, Math.floor(width * u0));
  const x1 = Math.min(width - 1, Math.floor(width * u1));
  const y0 = Math.max(0, Math.floor(height * v0));
  const y1 = Math.min(height - 1, Math.floor(height * v1));
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const o = (y * width + x) * 4;
      r += pixels[o] ?? 0;
      g += pixels[o + 1] ?? 0;
      b += pixels[o + 2] ?? 0;
      n += 1;
    }
  }
  const d = Math.max(1, n);
  return { r: r / d, g: g / d, b: b / d };
}

/** Packs a 2-slot SceneLightModifier storage buffer (slot 0 header + slot 1 for light 0). */
function packLightModifierRow0(iesSlice1Based: number, cookieSlice1Based = 0): Uint8Array {
  // 2 * 64 bytes (4 * vec4 = 64B per SceneLightModifier struct).
  const buf = new ArrayBuffer(128);
  const f32 = new Float32Array(buf);
  const u32 = new Uint32Array(buf);
  // Slot 1 starts at float index 16 (byte 64):
  // axis_x = (1, 0, 0, 0), axis_y = (0, 0, 1, 0), projection = (0, 1, 0, 0), slices = (ies, cookie, 0, 0)
  f32[16] = 1;
  f32[17] = 0;
  f32[18] = 0;
  f32[19] = 0;
  f32[20] = 0;
  f32[21] = 0;
  f32[22] = 1;
  f32[23] = 0;
  f32[24] = 0;
  f32[25] = 1;
  f32[26] = 0;
  f32[27] = 0;
  u32[28] = iesSlice1Based >>> 0;
  u32[29] = cookieSlice1Based >>> 0;
  u32[30] = 0;
  u32[31] = 0;
  return new Uint8Array(buf);
}

describe('Native HWRT DynamicGi Round 1 (parity)', () => {
  it('R1-5: applies IES Profiles and Light Function Atlas to both DynamicGi Hit Lighting reflections and Surface Cache indirect bounce', () => {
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
      const lighting = kernel.assets.sceneLighting;
      expect(lighting, 'desktop NativeRenderKernel must expose sceneLighting').toBeDefined();
      if (!lighting) return;

      const historyPool = new TemporalHistoryPool(kernel.assets);
      const dynamicGi = createDynamicGiKernelFeature(kernel.assets, {
        historyPool,
        giEnabled: true,
        mode: 'screen-probe',
        lightingMode: 'hit-lighting-for-reflections',
        reflectionsEnabled: true,
        raysPerProbe: 4,
        giIntensity: 2.5,
        reflectionsIntensity: 1.0,
        skyColor: [0, 0, 0],
        skyIntensity: 0,
      }).unwrap();
      expect(renderer.registerFeature(dynamicGi.feature).ok).toBe(true);

      // Build IES array texture (256x128x2 r16float): layer 0 = 1.0 (full), layer 1 = 0.04 (dark)
      const iesTex = kernel.assets
        .createTexture({
          width: 256,
          height: 128,
          arrayLayerCount: 2,
          format: TEXTURE_FORMAT_R16_FLOAT,
          usage: GPU_TEXTURE_USAGE_COPY_DST | GPU_TEXTURE_USAGE_TEXTURE_BINDING,
          label: 'test.r15.ies',
        })
        .unwrap();
      const fillIesLayer = (layer: number, value: number) => {
        const half = f32ToF16(value);
        const arr = new Uint16Array(256 * 128);
        arr.fill(half);
        lighting.writeTextureLayer(iesTex, 0, layer, new Uint8Array(arr.buffer)).unwrap();
      };
      fillIesLayer(0, 1.0);
      fillIesLayer(1, 0.04);

      const cookieTex = kernel.assets
        .createTexture({
          width: 4,
          height: 4,
          arrayLayerCount: 2,
          format: TEXTURE_FORMAT_RGBA8_UNORM,
          usage: GPU_TEXTURE_USAGE_COPY_DST | GPU_TEXTURE_USAGE_TEXTURE_BINDING,
          label: 'test.r15.cookie',
        })
        .unwrap();
      const modSampler = kernel.assets
        .createSampler({
          magFilter: 'linear',
          minFilter: 'linear',
          mipmapFilter: 'nearest',
          addressModeU: 'clamp-to-edge',
          addressModeV: 'clamp-to-edge',
        })
        .unwrap();
      const modInfoBuf = kernel.assets
        .createBuffer({
          size: 128,
          usage: GPU_BUFFER_USAGE_COPY_DST | GPU_BUFFER_USAGE_STORAGE,
          label: 'test.r15.mod-info',
        })
        .unwrap();

      // Build 8x8 RGBA8 Light Function Atlas texture: solid pure RED [255, 0, 0, 255]
      const lfPixels = new Uint8Array(8 * 8 * 4);
      for (let i = 0; i < 8 * 8; i++) {
        lfPixels[i * 4] = 255;
        lfPixels[i * 4 + 1] = 0;
        lfPixels[i * 4 + 2] = 0;
        lfPixels[i * 4 + 3] = 255;
      }
      const lfAtlasTex = kernel.assets
        .createTexture(
          {
            width: 8,
            height: 8,
            format: TEXTURE_FORMAT_RGBA8_UNORM,
            usage: GPU_TEXTURE_USAGE_COPY_DST | GPU_TEXTURE_USAGE_TEXTURE_BINDING,
            label: 'test.r15.lf-atlas',
          },
          lfPixels,
        )
        .unwrap();
      const lfInfoBuf = kernel.assets
        .createBuffer({
          size: LIGHT_FUNCTION_INFO_STRIDE_BYTES * 2,
          usage: GPU_BUFFER_USAGE_COPY_DST | GPU_BUFFER_USAGE_STORAGE,
          label: 'test.r15.lf-info',
        })
        .unwrap();
      const lfPacked = packLightFunctionInfoBuffer(
        [
          {
            entityKey: 1,
            lightType: LightFunctionAtlasLightType.spot,
            uvMode: 0,
            fadeDistance: 100,
            disabledBrightness: 1.0,
            minU: 0,
            minV: 0,
            tanOuter: Math.tan(Math.PI / 3),
            worldToLight: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -1.5, -0.6, 1]),
          },
        ],
        undefined,
        {
          lightCount: 1,
          slotByLight: new Map([[1, 1]]),
          uvScale: 1.0,
          formatFlags: 0,
        },
      );
      kernel.assets
        .writeBuffer(
          lfInfoBuf,
          0,
          new Uint8Array(lfPacked.floats.buffer, lfPacked.floats.byteOffset, lfPacked.byteLength),
        )
        .unwrap();

      renderer.ensureMesh({ key: 'wall-x', ...createBoxMesh(0.2, 3.0, 4.0) }).unwrap();
      renderer.ensureMesh({ key: 'wall-z', ...createBoxMesh(4.0, 3.0, 0.2) }).unwrap();
      renderer.ensureMesh({ key: 'floor', ...createBoxMesh(4.0, 0.2, 4.0) }).unwrap();
      renderer.ensureMesh({ key: 'mirror', ...createBoxMesh(1.6, 1.4, 0.1) }).unwrap();
      renderer.ensureMesh({ key: 'matte-panel', ...createBoxMesh(1.6, 1.4, 0.1) }).unwrap();

      renderer
        .ensureMaterial({
          key: 'white-wall',
          baseColor: [0.92, 0.92, 0.92, 1],
          metallic: 0.0,
          roughness: 0.9,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mirror-mat',
          baseColor: [0.98, 0.98, 0.98, 1],
          metallic: 1.0,
          roughness: 0.04,
        })
        .unwrap();

      // Spot light illuminates the white wall BEHIND the camera (+Z) strongly.
      // Camera at (0, 1.5, 0.2) looks toward -Z at TWO panels side-by-side:
      // - Left panel (-1.8, 1.5, -2.5): mirror reflecting the lit +Z wall (exercises Hit Lighting!)
      // - Right panel (+1.8, 1.5, -2.5): matte white wall receiving ONLY bounced GI from +Z wall (exercises Surface Cache!)
      const objects = [
        // Brightly lit target wall behind camera at z = +2.6
        {
          entityId: 1,
          meshKey: 'wall-z',
          materialKey: 'white-wall',
          worldMatrix: translationMat(0, 1.5, 2.6),
        },
        // Floor under target wall
        {
          entityId: 2,
          meshKey: 'floor',
          materialKey: 'white-wall',
          worldMatrix: translationMat(0, -0.2, 0.5),
        },
        // Left mirror panel facing +Z
        {
          entityId: 3,
          meshKey: 'mirror',
          materialKey: 'mirror-mat',
          worldMatrix: translationMat(-1.7, 1.5, -2.5),
        },
        // Right matte receiver panel facing +Z (not directly lit by the +Z spot cone!)
        {
          entityId: 4,
          meshKey: 'matte-panel',
          materialKey: 'white-wall',
          worldMatrix: translationMat(1.7, 1.5, -2.5),
        },
      ];
      // SpotLight aimed straight at the +Z wall (0, 1.5, 2.6) from (0, 1.5, 0.6), so ONLY the +Z wall is directly lit!
      const lights = [
        {
          id: 1,
          kind: 'spot' as const,
          position: [0, 1.5, 0.6] as const,
          direction: [0, 0, 1] as const,
          color: [1, 1, 1] as const,
          intensity: 24.0,
          range: 10.0,
          innerConeAngle: Math.PI / 5,
          outerConeAngle: Math.PI / 3,
          castShadow: false,
        },
      ];

      const W = 256;
      const H = 160;
      const cam = makeCamera([0, 1.5, 0.2], [0, 1.5, -2.5], W, H);
      let frameId = 1;
      let ticket = 100;

      const renderCase = (mode: 'full-ies' | 'dark-ies' | 'red-lf') => {
        if (mode === 'full-ies') {
          kernel.assets.writeBuffer(modInfoBuf, 0, packLightModifierRow0(1)).unwrap();
          lighting.setLightModifiers({
            ies: iesTex,
            cookie: cookieTex,
            sampler: modSampler,
            info: modInfoBuf,
          });
          lighting.setLightFunctionAtlas(undefined);
        } else if (mode === 'dark-ies') {
          kernel.assets.writeBuffer(modInfoBuf, 0, packLightModifierRow0(2)).unwrap();
          lighting.setLightModifiers({
            ies: iesTex,
            cookie: cookieTex,
            sampler: modSampler,
            info: modInfoBuf,
          });
          lighting.setLightFunctionAtlas(undefined);
        } else {
          kernel.assets.writeBuffer(modInfoBuf, 0, packLightModifierRow0(1)).unwrap();
          lighting.setLightModifiers({
            ies: iesTex,
            cookie: cookieTex,
            sampler: modSampler,
            info: modInfoBuf,
          });
          lighting.setLightFunctionAtlas({ atlas: lfAtlasTex, info: lfInfoBuf });
        }
        dynamicGi.resetHistory();
        const tid = ticket++;
        for (let i = 0; i < 12; i++) {
          renderer
            .renderFrame({
              frameId: frameId++,
              width: W,
              height: H,
              camera: cam,
              objects,
              lights,
              mrtGBuffer: true,
              renderPath: 'deferred',
              ...(i === 11 ? { readbackTicketId: tid } : {}),
            })
            .unwrap();
        }
        const rb = kernel.readbackTicketSync(tid).unwrap();
        const mirrorRoi = sampleRegionRgb(rb.pixels, W, H, 0.16, 0.35, 0.38, 0.65);
        const matteRoi = sampleRegionRgb(rb.pixels, W, H, 0.62, 0.35, 0.84, 0.65);
        return { mirrorRoi, matteRoi };
      };

      const full = renderCase('full-ies');
      const dark = renderCase('dark-ies');
      const red = renderCase('red-lf');

      // 1. Full IES (1.0) produces bright Hit Lighting reflection AND Surface Cache indirect bounce.
      expect(full.mirrorRoi.r, 'full IES Hit Lighting mirror bright').toBeGreaterThan(55);
      expect(full.matteRoi.r, 'full IES Surface Cache GI bounce bright').toBeGreaterThan(25);

      // 2. Dark IES (0.04) dramatically attenuates BOTH Hit Lighting reflection AND Surface Cache indirect bounce!
      expect(dark.mirrorRoi.r, 'dark IES attenuates Hit Lighting mirror').toBeLessThan(
        full.mirrorRoi.r * 0.4,
      );
      expect(dark.matteRoi.r, 'dark IES attenuates Surface Cache GI bounce').toBeLessThan(
        full.matteRoi.r * 0.45,
      );

      // 3. Red Light Function Atlas tints BOTH Hit Lighting reflection AND Surface Cache indirect bounce red!
      expect(red.mirrorRoi.r, 'red LF Hit Lighting mirror stays red').toBeGreaterThan(60);
      expect(red.mirrorRoi.r, 'red LF Hit Lighting mirror R >> G').toBeGreaterThan(
        red.mirrorRoi.g * 2.5,
      );
      expect(red.matteRoi.r, 'red LF Surface Cache GI bounce stays red').toBeGreaterThan(15);
      expect(red.matteRoi.r, 'red LF Surface Cache GI bounce R >> B').toBeGreaterThan(
        red.matteRoi.b * 2.0,
      );

      lighting.setLightModifiers(undefined);
      lighting.setLightFunctionAtlas(undefined);
      kernel.assets.destroyTexture(iesTex);
      kernel.assets.destroyTexture(cookieTex);
      kernel.assets.destroyTexture(lfAtlasTex);
      kernel.assets.destroySampler(modSampler);
      kernel.assets.destroyBuffer(modInfoBuf);
      kernel.assets.destroyBuffer(lfInfoBuf);
      dynamicGi.dispose();
      historyPool.dispose();
    } finally {
      session.dispose();
    }
  }, 45_000);

  it('R1-3: renders dual-lobe ClearCoat specular reflections in Deferred G-Buffer + DynamicGi Reflections and Hit Lighting', () => {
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
        lightingMode: 'hit-lighting-for-reflections',
        reflectionsEnabled: true,
        raysPerProbe: 4,
        giIntensity: 0.4,
        reflectionsIntensity: 1.0,
        maxReflectionRoughness: 0.55,
        skyColor: [0, 0, 0],
        skyIntensity: 0,
      }).unwrap();
      expect(renderer.registerFeature(dynamicGi.feature).ok).toBe(true);

      renderer.ensureMesh({ key: 'panel', ...createBoxMesh(1.8, 1.4, 0.1) }).unwrap();
      renderer.ensureMesh({ key: 'wall', ...createBoxMesh(5.0, 4.0, 0.2) }).unwrap();

      // Bright cyan emissive wall behind the camera (+Z) -> reflected sharply ONLY by glossy clearcoat!
      renderer
        .ensureMaterial({
          key: 'cyan-emitter',
          baseColor: [0.02, 0.8, 1.0, 1],
          emissive: [0.0, 6.0, 12.0],
          metallic: 0.0,
          roughness: 0.9,
        })
        .unwrap();
      // Rough metallic crimson base (roughness 0.72 >= maxReflectionRoughness 0.55 -> no sharp reflections without clearcoat).
      renderer
        .ensureMaterial({
          key: 'base-only',
          baseColor: [0.35, 0.03, 0.03, 1],
          metallic: 0.85,
          roughness: 0.72,
          clearcoat: 0.0,
          clearcoatRoughness: 0.04,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'clearcoat-lacquer',
          baseColor: [0.35, 0.03, 0.03, 1],
          metallic: 0.85,
          roughness: 0.72,
          clearcoat: 1.0,
          clearcoatRoughness: 0.04,
          layerBits: 1,
        })
        .unwrap();

      const W = 256;
      const H = 160;
      const cam = makeCamera([0, 1.5, 0.0], [0, 1.5, -2.5], W, H);
      let frameId = 1;
      let ticket = 200;

      const renderVariant = (matKey: 'base-only' | 'clearcoat-lacquer') => {
        dynamicGi.resetHistory();
        const tid = ticket++;
        const objects = [
          {
            entityId: 1,
            meshKey: 'panel',
            materialKey: matKey,
            worldMatrix: translationMat(0, 1.5, -2.4),
          },
          {
            entityId: 2,
            meshKey: 'wall',
            materialKey: 'cyan-emitter',
            worldMatrix: translationMat(0, 1.5, 2.5),
          },
        ];
        for (let i = 0; i < 10; i++) {
          renderer
            .renderFrame({
              frameId: frameId++,
              width: W,
              height: H,
              camera: cam,
              objects,
              lights: [],
              mrtGBuffer: true,
              deferredPath: true,
              ...(i === 9 ? { readbackTicketId: tid } : {}),
            })
            .unwrap();
        }
        const rb = kernel.readbackTicketSync(tid).unwrap();
        return sampleRegionRgb(rb.pixels, W, H, 0.35, 0.35, 0.65, 0.65);
      };

      const baseOnly = renderVariant('base-only');
      const coated = renderVariant('clearcoat-lacquer');

      // Base roughness 0.72 rejects glossy reflection; ClearCoat (roughness 0.04) reflects the bright cyan wall!
      expect(coated.b - baseOnly.b, 'ClearCoat reflects off-camera cyan emitter').toBeGreaterThan(
        25,
      );
      expect(
        coated.g - baseOnly.g,
        'ClearCoat reflects green channel of cyan emitter',
      ).toBeGreaterThan(15);

      dynamicGi.dispose();
      historyPool.dispose();
    } finally {
      session.dispose();
    }
  }, 45_000);

  it('R1-4: injects 2-band directional DynamicGi GI into Froxel Volumetric Fog (zero-cost when DynamicGi OFF)', () => {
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
        reflectionsEnabled: false,
        raysPerProbe: 4,
        giIntensity: 1.0,
        skyColor: [0, 0, 0],
        skyIntensity: 0,
      }).unwrap();
      expect(renderer.registerFeature(dynamicGi.feature).ok).toBe(true);

      const fog = createFroxelVolumetricFogFeature(kernel.assets, {
        name: 'test-vol-fog',
        enabled: true,
      }).unwrap();
      expect(renderer.registerFeature(fog.feature).ok).toBe(true);
      fog.setMedia([
        {
          globalFogEntity: 1,
          extinction: [0.22, 0.22, 0.22],
          albedo: [1.0, 1.0, 1.0],
          emission: [0, 0, 0],
          anisotropy: 0.35,
          maxDistance: 24.0,
          heightFalloff: 0.0,
          baseHeight: 0.0,
          lightKind: 'directional',
          lightDirection: [0, -1, 0],
          lightColor: [1, 1, 1],
          lightIntensity: 0.0,
        },
      ]);

      renderer.ensureMesh({ key: 'wall-x', ...createBoxMesh(0.2, 3.0, 6.0) }).unwrap();
      renderer.ensureMesh({ key: 'wall-z', ...createBoxMesh(4.0, 3.0, 0.2) }).unwrap();
      renderer
        .ensureMaterial({
          key: 'emissive-red',
          baseColor: [0.9, 0.02, 0.02, 1],
          emissive: [4.5, 0.05, 0.05],
          metallic: 0.0,
          roughness: 0.9,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'pitch-black',
          baseColor: [0.005, 0.005, 0.005, 1],
          metallic: 0.0,
          roughness: 0.95,
        })
        .unwrap();

      const objects = [
        // Bright crimson wall on the left (-X), outside the center ROI
        {
          entityId: 1,
          meshKey: 'wall-x',
          materialKey: 'emissive-red',
          worldMatrix: translationMat(-2.8, 1.5, -3.0),
        },
        // Pitch-black back wall at z = -9.0 so ONLY volumetric fog in-scattering illuminates the center pixels!
        {
          entityId: 2,
          meshKey: 'wall-z',
          materialKey: 'pitch-black',
          worldMatrix: translationMat(0, 1.5, -9.0),
        },
      ];

      const W = 256;
      const H = 160;
      const cam = makeCamera([0, 1.5, 0.5], [0, 1.5, -9.0], W, H);
      let frameId = 1;
      let ticket = 300;

      const renderFog = (giEnabled: boolean) => {
        dynamicGi.setParams({ giEnabled, mode: giEnabled ? 'screen-probe' : 'off' });
        dynamicGi.resetHistory();
        const tid = ticket++;
        for (let i = 0; i < 12; i++) {
          renderer
            .renderFrame({
              frameId: frameId++,
              width: W,
              height: H,
              camera: cam,
              objects,
              lights: [],
              mrtGBuffer: true,
              renderPath: 'deferred',
              ...(i === 11 ? { readbackTicketId: tid } : {}),
            })
            .unwrap();
        }
        const rb = kernel.readbackTicketSync(tid).unwrap();
        // Center ROI strictly over the pitch-black back wall through 9.5m of fog
        return sampleRegionRgb(rb.pixels, W, H, 0.42, 0.35, 0.65, 0.65);
      };

      const fogOff = renderFog(false);
      const fogOn = renderFog(true);

      expect(fogOff.r, 'DynamicGi OFF -> zero direct light fog stays dark').toBeLessThan(6);
      expect(
        fogOn.r - fogOff.r,
        'DynamicGi ON -> Volumetric Fog scatters red DynamicGi GI',
      ).toBeGreaterThan(10);
      expect(fogOn.r, 'Volumetric Fog DynamicGi GI preserves red hue').toBeGreaterThan(
        fogOn.b * 2.0,
      );

      fog.dispose();
      dynamicGi.dispose();
      historyPool.dispose();
    } finally {
      session.dispose();
    }
  }, 45_000);

  it('R1-1 & R1-2: delivers off-screen DynamicGi HWRT reflections to Single-Layer Water and Front-Layer Translucency with depth matching', () => {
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
        lightingMode: 'hit-lighting-for-reflections',
        reflectionsEnabled: true,
        raysPerProbe: 4,
        giIntensity: 0.4,
        reflectionsIntensity: 1.0,
        maxReflectionRoughness: 0.55,
        skyColor: [0, 0, 0],
        skyIntensity: 0,
      }).unwrap();
      expect(renderer.registerFeature(dynamicGi.feature).ok).toBe(true);

      // Register a minimal SLW shader using the exact same t_ssr_history & bit-3 contract as fs-surface.wgsl
      const slwShaderWgsl = buildKernel4BglCustomSurfaceWgsl({
        skinned: false,
        forwardExtras: true,
        fsIndirectLightingWgsl: `
          if ((u_view.subsurface_profile_meta.w & 8u) != 0u) {
            let _sd = vec2<f32>(textureDimensions(t_ssr_history));
            if (_sd.x > 1.5 && _sd.y > 1.5) {
              let _tap = textureLoad(t_ssr_history, clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), vec2<i32>(_sd) - vec2<i32>(1)), 0);
              if (_tap.r >= 0.0 && _tap.a > 0.0) {
                indirect_specular = _tap.rgb;
              }
            }
          }
        `,
      });
      expect(
        renderer.registerCustomShader('r1-slw-water', slwShaderWgsl, {
          layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
          blendMode: 'alpha',
          cullMode: 'none',
          colorFormats: ['rgba16float'],
          depthStencil: {
            format: 'depth32float',
            depthWriteEnabled: false,
            depthCompare: 'greater-equal',
          },
        }).ok,
      ).toBe(true);

      renderer.ensureMesh({ key: 'plane-h', ...createBoxMesh(3.0, 0.05, 3.0) }).unwrap();
      renderer.ensureMesh({ key: 'glass-pane', ...createBoxMesh(1.4, 1.4, 0.04) }).unwrap();
      renderer.ensureMesh({ key: 'big-wall', ...createBoxMesh(8.0, 4.0, 0.2) }).unwrap();
      renderer.ensureMesh({ key: 'ceiling', ...createBoxMesh(8.0, 0.2, 8.0) }).unwrap();

      // Strictly OFF-SCREEN bright emerald ceiling above water (+Y = 4.2) -> SSR cannot see it!
      renderer
        .ensureMaterial({
          key: 'emerald-ceiling',
          baseColor: [0.02, 0.9, 0.1, 1],
          emissive: [0.0, 12.0, 1.0],
          metallic: 0.0,
          roughness: 0.9,
        })
        .unwrap();
      // Strictly OFF-SCREEN bright magenta wall behind camera (+Z = 3.5) -> SSR cannot see it!
      renderer
        .ensureMaterial({
          key: 'magenta-back',
          baseColor: [0.9, 0.05, 0.85, 1],
          emissive: [10.0, 0.2, 10.0],
          metallic: 0.0,
          roughness: 0.9,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'dark-backdrop',
          baseColor: [0.02, 0.02, 0.02, 1],
          metallic: 0.0,
          roughness: 0.95,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'slw-water',
          baseColor: [0.04, 0.08, 0.1, 0.88],
          transparent: true,
          alphaMode: 'blend',
          depthWrite: false,
          metallic: 0.0,
          roughness: 0.04,
          queue: 2550,
          customShaderKey: 'r1-slw-water',
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'front-glass',
          // Dark architectural glass baseColor so specular reflection delta is not compressed into
          // the ACES highlight shoulder by real HWRT Translucency Volume diffuse GI from magenta-back.
          baseColor: [0.06, 0.08, 0.1, 0.55],
          transparent: true,
          alphaMode: 'blend',
          depthWrite: false,
          metallic: 0.0,
          roughness: 0.04,
          ior: 1.52,
        })
        .unwrap();

      const W = 256;
      const H = 160;
      let frameId = 1;
      let ticket = 400;

      // --- Part A: R1-1 Single-Layer Water reflecting OFF-SCREEN emerald ceiling ---
      const waterCam = makeCamera([0, 1.4, 2.2], [0, 0.0, -1.5], W, H);
      const waterObjects = [
        {
          entityId: 1,
          meshKey: 'big-wall',
          materialKey: 'dark-backdrop',
          worldMatrix: translationMat(0, 1.5, -5.0),
        },
        {
          entityId: 2,
          meshKey: 'plane-h',
          materialKey: 'dark-backdrop',
          worldMatrix: translationMat(0, -0.8, -1.0),
        },
        {
          entityId: 3,
          meshKey: 'ceiling',
          materialKey: 'emerald-ceiling',
          worldMatrix: translationMat(0, 4.2, -1.0),
        },
        {
          entityId: 4,
          meshKey: 'plane-h',
          materialKey: 'slw-water',
          worldMatrix: translationMat(0, 0.0, -1.0),
        },
      ];
      const renderWater = (reflOn: boolean) => {
        dynamicGi.setParams({ reflectionsEnabled: reflOn });
        dynamicGi.resetHistory();
        const tid = ticket++;
        for (let i = 0; i < 10; i++) {
          renderer
            .renderFrame({
              frameId: frameId++,
              width: W,
              height: H,
              camera: waterCam,
              objects: waterObjects,
              lights: [],
              mrtGBuffer: true,
              deferredPath: true,
              hasWaterSlw: true,
              ...(i === 9 ? { readbackTicketId: tid } : {}),
            })
            .unwrap();
        }
        const rb = kernel.readbackTicketSync(tid).unwrap();
        return sampleRegionRgb(rb.pixels, W, H, 0.35, 0.45, 0.65, 0.72);
      };
      const waterOff = renderWater(false);
      const waterOn = renderWater(true);
      expect(
        waterOn.g - waterOff.g,
        'R1-1 SLW water reflects off-screen emerald ceiling via DynamicGi HWRT',
      ).toBeGreaterThan(25);
      expect(waterOn.g, 'R1-1 SLW water reflection is strongly emerald').toBeGreaterThan(
        waterOn.r * 2.0,
      );

      // --- Part B: R1-2 Front-Layer Translucency reflecting OFF-SCREEN magenta wall ---
      // View glass at a 50-degree oblique angle (where dielectric Fresnel is strong) so the
      // reflected ray hits the strictly OFF-SCREEN magenta emitter at (+4.5, 1.5, 0.5).
      const glassCam = makeCamera([-2.6, 1.5, 0.2], [0, 1.5, -2.2], W, H);
      const glassObjects = [
        {
          entityId: 10,
          meshKey: 'big-wall',
          materialKey: 'dark-backdrop',
          worldMatrix: translationMat(0, 1.5, -5.0),
        },
        {
          entityId: 11,
          meshKey: 'big-wall',
          materialKey: 'magenta-back',
          worldMatrix: translationMat(2.8, 1.5, 1.5),
        },
        // Front-most glossy glass pane at z = -2.2
        {
          entityId: 12,
          meshKey: 'glass-pane',
          materialKey: 'front-glass',
          worldMatrix: translationMat(0, 1.5, -2.2),
        },
      ];
      const renderGlass = (reflOn: boolean) => {
        dynamicGi.setParams({ reflectionsEnabled: reflOn });
        dynamicGi.resetHistory();
        const tid = ticket++;
        for (let i = 0; i < 10; i++) {
          renderer
            .renderFrame({
              frameId: frameId++,
              width: W,
              height: H,
              camera: glassCam,
              objects: glassObjects,
              lights: [],
              mrtGBuffer: true,
              deferredPath: true,
              ...(i === 9 ? { readbackTicketId: tid } : {}),
            })
            .unwrap();
        }
        const rb = kernel.readbackTicketSync(tid).unwrap();
        return sampleRegionRgb(rb.pixels, W, H, 0.35, 0.35, 0.65, 0.65);
      };
      const glassOff = renderGlass(false);
      const glassOn = renderGlass(true);
      expect(
        glassOn.r - glassOff.r,
        'R1-2 Front-Layer glass reflects off-screen magenta wall (R)',
      ).toBeGreaterThan(20);
      expect(
        glassOn.b - glassOff.b,
        'R1-2 Front-Layer glass reflects off-screen magenta wall (B)',
      ).toBeGreaterThan(20);

      dynamicGi.dispose();
      historyPool.dispose();
    } finally {
      session.dispose();
    }
  }, 45_000);
});
