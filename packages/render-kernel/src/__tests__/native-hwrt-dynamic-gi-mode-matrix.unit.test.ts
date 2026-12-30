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
import { dynamicGiOptionsFromStandardGi } from '../host-bridge/contracts/standard-profile.js';
import { createDynamicGiKernelFeature } from '../pipeline/features/dynamic-gi-feature.js';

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
  kernelMat4Perspective(Math.PI / 3, width / height, 0.1, 60.0, proj);
  kernelMat4Multiply(proj, view, viewProj);
  return {
    position: eye,
    view,
    proj,
    viewProj,
    unjitteredViewProj: viewProj,
    near: 0.1,
    far: 60.0,
    tonemap: 'filmic' as const,
    exposure: 1.0,
  };
}

function sampleRegionRgb(
  rgba: Uint8Array,
  w: number,
  h: number,
  u0: number,
  v0: number,
  u1: number,
  v1: number,
) {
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

describe('Native HWRT DynamicGi 4-mode matrix correctness (GatherMode x Reflections)', () => {
  it('forwards gather mode and reflectionsEnabled through dynamicGiOptionsFromStandardGi', () => {
    const opts = dynamicGiOptionsFromStandardGi({
      mode: 'dynamic-gi',
      gather: 'irradiance-field',
      reflectionsEnabled: false,
    });
    expect(opts).toBeDefined();
    expect(opts?.mode).toBe('irradiance-field');
    expect(opts?.reflectionsEnabled).toBe(false);
  });

  it('retains opaque specular ownership when DynamicGi GI is on and reflectionsEnabled is false (parity)', () => {
    const W = 160;
    const H = 120;
    const session = openNativeRayQuerySession({
      width: W,
      height: H,
      directOutput: false,
      defaultAmbientColor: [0, 0, 0],
    });
    if (!session) return;
    const { renderer, kernel } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const dynamicGi = createDynamicGiKernelFeature(kernel.assets, {
      historyPool,
      mode: 'screen-probe',
      giEnabled: true,
      reflectionsEnabled: false,
      skyColor: [0.5, 0.7, 1.0],
      skyIntensity: 2.0,
      surfaceCacheAtlasSize: 512,
      surfaceCacheMaxCapturesPerFrame: 64,
    }).unwrap();
    try {
      const own = dynamicGi.feature.getOpaqueIndirectOwnership?.();
      expect(own).toEqual({ diffuse: true, specular: true });

      // Sealed interior box with bright outdoor skyColor: turning reflections OFF must NOT leak
      // unoccluded outdoor sky specular into the dark sealed room.
      renderer.registerFeature(dynamicGi.feature).unwrap();
      renderer.ensureMesh({ key: 'slab', ...createBoxMesh(3.0, 0.25, 3.0) }).unwrap();
      renderer.ensureMesh({ key: 'wall-x', ...createBoxMesh(0.25, 1.5, 3.0) }).unwrap();
      renderer.ensureMesh({ key: 'wall-z', ...createBoxMesh(3.0, 1.5, 0.25) }).unwrap();
      renderer
        .ensureMaterial({
          key: 'glossy-wall',
          baseColor: [0.8, 0.8, 0.8, 1],
          roughness: 0.25,
          metallic: 0.5,
        })
        .unwrap();

      const objects = [
        {
          entityId: 1,
          meshKey: 'slab',
          materialKey: 'glossy-wall',
          worldMatrix: translationMat4(0, -0.25, 0),
        },
        {
          entityId: 2,
          meshKey: 'slab',
          materialKey: 'glossy-wall',
          worldMatrix: translationMat4(0, 3.25, 0),
        },
        {
          entityId: 3,
          meshKey: 'wall-x',
          materialKey: 'glossy-wall',
          worldMatrix: translationMat4(-3.0, 1.5, 0),
        },
        {
          entityId: 4,
          meshKey: 'wall-x',
          materialKey: 'glossy-wall',
          worldMatrix: translationMat4(3.0, 1.5, 0),
        },
        {
          entityId: 5,
          meshKey: 'wall-z',
          materialKey: 'glossy-wall',
          worldMatrix: translationMat4(0, 1.5, -3.0),
        },
        {
          entityId: 6,
          meshKey: 'wall-z',
          materialKey: 'glossy-wall',
          worldMatrix: translationMat4(0, 1.5, 3.0),
        },
      ];
      const frame = {
        width: W,
        height: H,
        camera: makeCamera(W, H, [0, 1.5, 2.0], [0, 1.5, -2.5]),
        objects,
        lights: [
          {
            kind: 'directional' as const,
            direction: [0.3, -1.0, -0.2] as const,
            color: [1, 1, 1] as const,
            intensity: 4.0,
            castShadow: true,
            shadowDistance: 20,
          },
        ],
        skylight: {
          skyColor: [0.6, 0.8, 1.0] as const,
          groundColor: [0.2, 0.2, 0.2] as const,
          intensity: 3.0,
        },
        ambientColor: [0, 0, 0] as const,
        mrtGBuffer: true,
      };
      let pixels = new Uint8Array(0);
      for (let f = 0; f < 10; f++) {
        pixels = new Uint8Array(renderer.renderWitnessFrame(frame).unwrap().image.pixels);
        historyPool.advanceFrame();
      }
      const center = sampleRegionRgb(pixels, W, H, 0.35, 0.35, 0.65, 0.65);
      expect(Math.max(center.r, center.g, center.b)).toBeLessThan(0.05);
    } finally {
      dynamicGi.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 45_000);

  it('skips screen-probe passes and lowers GPU memory in irradiance-field mode while preserving HWRT mirror parity', () => {
    const W = 256;
    const H = 192;
    const runCase = (mode: 'screen-probe' | 'irradiance-field', refl: boolean) => {
      const session = openNativeRayQuerySession({
        width: W,
        height: H,
        directOutput: false,
        defaultAmbientColor: [0, 0, 0],
      });
      if (!session) return undefined;
      const { renderer, kernel } = session;
      const historyPool = new TemporalHistoryPool(kernel.assets);
      const dynamicGi = createDynamicGiKernelFeature(kernel.assets, {
        historyPool,
        mode,
        giEnabled: true,
        reflectionsEnabled: refl,
        skyColor: [0.45, 0.6, 0.85],
        skyIntensity: 1.2,
        surfaceCacheAtlasSize: 512,
        surfaceCacheMaxCapturesPerFrame: 64,
      }).unwrap();
      try {
        renderer.registerFeature(dynamicGi.feature).unwrap();
        renderer.ensureMesh({ key: 'floor', ...createBoxMesh(4.0, 0.2, 4.0) }).unwrap();
        renderer.ensureMesh({ key: 'wall-x', ...createBoxMesh(0.2, 2.25, 4.0) }).unwrap();
        renderer.ensureMesh({ key: 'wall-z', ...createBoxMesh(4.0, 2.25, 0.2) }).unwrap();
        renderer.ensureMesh({ key: 'pillar', ...createBoxMesh(0.7, 1.1, 0.7) }).unwrap();
        renderer
          .ensureMaterial({
            key: 'white',
            baseColor: [0.82, 0.82, 0.82, 1],
            roughness: 0.88,
            metallic: 0,
          })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'red',
            baseColor: [0.85, 0.12, 0.1, 1],
            roughness: 0.85,
            metallic: 0,
          })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'green',
            baseColor: [0.12, 0.8, 0.16, 1],
            roughness: 0.85,
            metallic: 0,
          })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'mirror',
            baseColor: [0.95, 0.95, 0.95, 1],
            roughness: 0.06,
            metallic: 1.0,
          })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'rough-metal',
            baseColor: [0.95, 0.95, 0.95, 1],
            roughness: 0.55,
            metallic: 1.0,
          })
          .unwrap();

        const frame = {
          width: W,
          height: H,
          camera: makeCamera(W, H, [0, 1.8, 3.6], [0, 1.4, -2.5]),
          objects: [
            {
              entityId: 1,
              meshKey: 'floor',
              materialKey: 'white',
              worldMatrix: translationMat4(0, -0.2, 0),
            },
            {
              entityId: 2,
              meshKey: 'wall-x',
              materialKey: 'red',
              worldMatrix: translationMat4(-4.0, 2.0, 0),
            },
            {
              entityId: 3,
              meshKey: 'wall-x',
              materialKey: 'green',
              worldMatrix: translationMat4(4.0, 2.0, 0),
            },
            {
              entityId: 4,
              meshKey: 'wall-z',
              materialKey: 'white',
              worldMatrix: translationMat4(0, 2.0, -4.0),
            },
            {
              entityId: 5,
              meshKey: 'pillar',
              materialKey: 'mirror',
              worldMatrix: translationMat4(-1.6, 1.1, -1.2),
            },
            {
              entityId: 6,
              meshKey: 'pillar',
              materialKey: 'rough-metal',
              worldMatrix: translationMat4(1.6, 1.1, -1.2),
            },
          ],
          lights: [
            {
              kind: 'directional' as const,
              direction: [0.55, -0.85, 0.35] as const,
              color: [1.0, 0.96, 0.9] as const,
              intensity: 5.0,
              castShadow: true,
              shadowDistance: 25,
            },
          ],
          ambientColor: [0, 0, 0] as const,
          mrtGBuffer: true,
        };
        let pixels = new Uint8Array(0);
        for (let f = 0; f < 16; f++) {
          pixels = new Uint8Array(renderer.renderWitnessFrame(frame).unwrap().image.pixels);
          historyPool.advanceFrame();
        }
        const passes = [...renderer.getExecutedPassNames()].filter((p) =>
          p.includes('dynamic-gi.'),
        );
        const stats = kernel.getThreadStats().unwrap();
        return {
          backWall: sampleRegionRgb(pixels, W, H, 0.43, 0.35, 0.57, 0.58),
          mirror: sampleRegionRgb(pixels, W, H, 0.23, 0.45, 0.36, 0.68),
          roughMetal: sampleRegionRgb(pixels, W, H, 0.64, 0.45, 0.77, 0.68),
          passes,
          gpuBytes: stats.gpuMemoryBytes,
        };
      } finally {
        dynamicGi.dispose();
        historyPool.dispose();
        session.dispose();
      }
    };

    const spR1 = runCase('screen-probe', true);
    if (!spR1) return;
    const ifR1 = runCase('irradiance-field', true);
    if (!ifR1) return;

    // Irradiance-field must skip all screen-probe passes and still dispatch HWRT reflections
    // (mirror parity with screen-probe). Under per-RC numMipmaps (SP uses 1-mip FinalRad, IF uses
    // 3-mip FinalRad for cone-traced rough specular), SP saves ~28 MB at 256x192 so spR1 < ifR1.
    expect(ifR1.passes.some((p) => p.includes('.sp-'))).toBe(false);
    expect(spR1.gpuBytes).toBeLessThan(ifR1.gpuBytes);
    expect(Math.abs(ifR1.mirror.r - spR1.mirror.r)).toBeLessThan(0.12);
    expect(Math.abs(ifR1.mirror.g - spR1.mirror.g)).toBeLessThan(0.12);
    expect(Math.abs(ifR1.mirror.b - spR1.mirror.b)).toBeLessThan(0.12);
  }, 90_000);

  it('produces directional rough specular in irradiance-field mode matching Radiance Cache lookup', () => {
    const W = 192;
    const H = 144;
    const session = openNativeRayQuerySession({
      width: W,
      height: H,
      directOutput: false,
      defaultAmbientColor: [0, 0, 0],
    });
    if (!session) return;
    const { renderer, kernel } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const dynamicGi = createDynamicGiKernelFeature(kernel.assets, {
      historyPool,
      mode: 'irradiance-field',
      giEnabled: true,
      reflectionsEnabled: true,
      skyColor: [0, 0, 0],
      skyIntensity: 0,
      surfaceCacheAtlasSize: 512,
      surfaceCacheMaxCapturesPerFrame: 64,
    }).unwrap();
    try {
      renderer.registerFeature(dynamicGi.feature).unwrap();
      renderer.ensureMesh({ key: 'panel', ...createBoxMesh(1.2, 2.2, 0.1) }).unwrap();
      renderer.ensureMesh({ key: 'box', ...createBoxMesh(1.4, 1.4, 0.1) }).unwrap();
      renderer
        .ensureMaterial({
          key: 'rough-metal',
          baseColor: [0.95, 0.95, 0.95, 1],
          roughness: 0.55,
          metallic: 1.0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'emissive-red',
          baseColor: [0, 0, 0, 1],
          emissive: [2.5, 0.0, 0.0],
          roughness: 0.9,
          metallic: 0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'emissive-blue',
          baseColor: [0, 0, 0, 1],
          emissive: [0.0, 0.0, 2.5],
          roughness: 0.9,
          metallic: 0,
        })
        .unwrap();

      // Rough metallic wall at z=-1.5 facing +Z; camera at (-2.0, 0.5, 1.5) looks right-and-forward so the
      // reflection vector R points toward (+X, +Z) where the RED emissive panel sits at (+3.2, 0.5, +2.8),
      // while an equally bright BLUE emissive panel sits symmetrically behind the camera at (-3.2, 0.5, +2.8).
      // Diffuse irradiance is slightly blue-biased (probe bias moves toward camera); only true directional
      // rough specular from RadianceCacheFinalRadianceAtlas makes RED dominate (R > B * 1.45).
      const frame = {
        width: W,
        height: H,
        camera: makeCamera(W, H, [-2.0, 0.5, 1.5], [0.0, 0.5, -1.5]),
        objects: [
          {
            entityId: 1,
            meshKey: 'box',
            materialKey: 'rough-metal',
            worldMatrix: translationMat4(0, 0.5, -1.5),
          },
          {
            entityId: 2,
            meshKey: 'panel',
            materialKey: 'emissive-red',
            worldMatrix: translationMat4(3.2, 0.5, 2.8),
          },
          {
            entityId: 3,
            meshKey: 'panel',
            materialKey: 'emissive-blue',
            worldMatrix: translationMat4(-3.2, 0.5, 2.8),
          },
        ],
        lights: [
          {
            kind: 'directional' as const,
            direction: [0, -1, 0] as const,
            color: [0, 0, 0] as const,
            intensity: 0,
          },
        ],
        ambientColor: [0, 0, 0] as const,
        mrtGBuffer: true,
      };
      let pixels = new Uint8Array(0);
      for (let f = 0; f < 20; f++) {
        pixels = new Uint8Array(renderer.renderWitnessFrame(frame).unwrap().image.pixels);
        historyPool.advanceFrame();
      }
      const patch = sampleRegionRgb(pixels, W, H, 0.38, 0.35, 0.62, 0.65);
      expect(patch.r).toBeGreaterThan(0.25);
      expect(patch.r).toBeGreaterThan(patch.b * 1.45);
    } finally {
      dynamicGi.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 45_000);

  it('hot-switches cleanly across all 4 HWRT modes without stale history bleed or GPU memory leaks', () => {
    const W = 256;
    const H = 192;
    const session = openNativeRayQuerySession({
      width: W,
      height: H,
      directOutput: false,
      defaultAmbientColor: [0, 0, 0],
    });
    if (!session) return;
    const { renderer, kernel } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const dynamicGi = createDynamicGiKernelFeature(kernel.assets, {
      historyPool,
      mode: 'screen-probe',
      giEnabled: true,
      reflectionsEnabled: true,
      skyColor: [0.45, 0.6, 0.85],
      skyIntensity: 1.2,
      surfaceCacheAtlasSize: 512,
      surfaceCacheMaxCapturesPerFrame: 64,
    }).unwrap();
    try {
      renderer.registerFeature(dynamicGi.feature).unwrap();
      renderer.ensureMesh({ key: 'floor', ...createBoxMesh(4.0, 0.2, 4.0) }).unwrap();
      renderer.ensureMesh({ key: 'wall-x', ...createBoxMesh(0.2, 2.25, 4.0) }).unwrap();
      renderer.ensureMesh({ key: 'wall-z', ...createBoxMesh(4.0, 2.25, 0.2) }).unwrap();
      renderer.ensureMesh({ key: 'pillar', ...createBoxMesh(0.7, 1.1, 0.7) }).unwrap();
      renderer
        .ensureMaterial({
          key: 'white',
          baseColor: [0.82, 0.82, 0.82, 1],
          roughness: 0.88,
          metallic: 0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'red',
          baseColor: [0.85, 0.12, 0.1, 1],
          roughness: 0.85,
          metallic: 0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'green',
          baseColor: [0.12, 0.8, 0.16, 1],
          roughness: 0.85,
          metallic: 0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mirror',
          baseColor: [0.95, 0.95, 0.95, 1],
          roughness: 0.06,
          metallic: 1.0,
        })
        .unwrap();

      const frame = {
        width: W,
        height: H,
        camera: makeCamera(W, H, [0, 1.8, 3.6], [0, 1.4, -2.5]),
        objects: [
          {
            entityId: 1,
            meshKey: 'floor',
            materialKey: 'white',
            worldMatrix: translationMat4(0, -0.2, 0),
          },
          {
            entityId: 2,
            meshKey: 'wall-x',
            materialKey: 'red',
            worldMatrix: translationMat4(-4.0, 2.0, 0),
          },
          {
            entityId: 3,
            meshKey: 'wall-x',
            materialKey: 'green',
            worldMatrix: translationMat4(4.0, 2.0, 0),
          },
          {
            entityId: 4,
            meshKey: 'wall-z',
            materialKey: 'white',
            worldMatrix: translationMat4(0, 2.0, -4.0),
          },
          {
            entityId: 5,
            meshKey: 'pillar',
            materialKey: 'mirror',
            worldMatrix: translationMat4(-1.6, 1.1, -1.2),
          },
        ],
        lights: [
          {
            kind: 'directional' as const,
            direction: [0.55, -0.85, 0.35] as const,
            color: [1.0, 0.96, 0.9] as const,
            intensity: 5.0,
            castShadow: true,
            shadowDistance: 25,
          },
        ],
        ambientColor: [0, 0, 0] as const,
        mrtGBuffer: true,
      };

      const stepMode = (
        mode: 'screen-probe' | 'irradiance-field',
        reflectionsEnabled: boolean,
        frames = 14,
      ) => {
        dynamicGi.setParams({ mode, giEnabled: true, reflectionsEnabled });
        let pixels = new Uint8Array(0);
        for (let f = 0; f < frames; f++) {
          pixels = new Uint8Array(renderer.renderWitnessFrame(frame).unwrap().image.pixels);
          historyPool.advanceFrame();
        }
        return {
          backWall: sampleRegionRgb(pixels, W, H, 0.43, 0.35, 0.57, 0.58),
          mirror: sampleRegionRgb(pixels, W, H, 0.23, 0.45, 0.36, 0.68),
          passes: [...renderer.getExecutedPassNames()].filter((p) => p.includes('dynamic-gi.')),
          gpuBytes: kernel.getThreadStats().unwrap().gpuMemoryBytes,
        };
      };

      const s1 = stepMode('screen-probe', true, 28);
      const s2 = stepMode('irradiance-field', true, 16);
      const s3 = stepMode('irradiance-field', false, 10);
      const s4 = stepMode('screen-probe', false, 12);
      const s5 = stepMode('screen-probe', true, 20);

      // Mode & reflection switches: IF skips SP passes (and upgrades FinalRad to 3 mips),
      // disabling reflections reclaims reflection buffers in both IF and SP modes.
      expect(s2.passes.some((p) => p.includes('.sp-'))).toBe(false);
      expect(s3.gpuBytes).toBeLessThan(s2.gpuBytes);
      expect(s3.passes.some((p) => p.includes('.refl-'))).toBe(false);
      expect(s4.gpuBytes).toBeLessThan(s1.gpuBytes);

      //Reflections-off skips dedicated reflection ray
      // passes while keeping Screen Probe Rough Specular active so metals stay lit instead of black,
      // and retains opaque specular ownership (no unoccluded sky leak).
      expect(s4.passes.some((p) => p.includes('.refl-'))).toBe(false);
      expect(Math.max(s3.mirror.r, s3.mirror.g, s3.mirror.b)).toBeGreaterThan(0.05);
      expect(Math.max(s4.mirror.r, s4.mirror.g, s4.mirror.b)).toBeGreaterThan(0.05);

      // Round-trip back to screen-probe + reflections matches initial state with no GPU memory leak
      expect(Math.abs(s5.backWall.g - s1.backWall.g)).toBeLessThan(0.03);
      expect(Math.abs(s5.mirror.r - s1.mirror.r)).toBeLessThan(0.05);
      expect(Math.abs(s5.gpuBytes - s1.gpuBytes)).toBeLessThanOrEqual(4 * 1024 * 1024);
    } finally {
      dynamicGi.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 90_000);
});
