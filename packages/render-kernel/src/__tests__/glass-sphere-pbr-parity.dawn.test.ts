import { describe, expect, it } from 'vitest';
import {
  decodeKernelMaterialInput,
  halfToFloat32,
  type KernelAssetApi,
  type KernelStandardFrameInput,
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  Materials,
  mountRenderPluginsSync,
  packKernelMeshVertices,
  TEXTURE_FORMAT_RGBA8_UNORM,
  type TextureId,
} from '../index.js';
import { standard3dBrowserPlugin } from '../plugins/standard-3d-browser.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

const QUAD_INDICES = new Uint16Array([0, 1, 2, 0, 2, 3]);
const BACKDROP_VERTS = packKernelMeshVertices(
  [-2.6, -2.6, 0, 2.6, -2.6, 0, 2.6, 2.6, 0, -2.6, 2.6, 0],
  [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
  [0, 0, 1, 0, 1, 1, 0, 1],
);

function translateMat(x: number, y: number, z: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
}

function createCameraMatrices(
  eyeZ: number,
  fovDeg = 48,
): {
  readonly view: Float32Array;
  readonly proj: Float32Array;
  readonly viewProj: Float32Array;
  readonly position: readonly [number, number, number];
} {
  const position: readonly [number, number, number] = [0, 0, eyeZ];
  const view = kernelMat4LookAt(position, [0, 0, 0], [0, 1, 0], new Float32Array(16));
  const proj = kernelMat4Perspective((fovDeg * Math.PI) / 180, 1, 0.1, 30, new Float32Array(16));
  const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));
  return { view, proj, viewProj, position };
}

function buildUvSphereMesh(
  radius: number,
  lonSegments: number,
  latSegments: number,
): { readonly vertices: Float32Array; readonly indices: Uint16Array } {
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  for (let iy = 0; iy <= latSegments; iy++) {
    const v = iy / latSegments;
    const phi = v * Math.PI;
    const sinPhi = Math.sin(phi);
    const cosPhi = Math.cos(phi);
    for (let ix = 0; ix <= lonSegments; ix++) {
      const u = ix / lonSegments;
      const theta = u * Math.PI * 2;
      const nx = Math.cos(theta) * sinPhi;
      const ny = cosPhi;
      const nz = Math.sin(theta) * sinPhi;
      positions.push(nx * radius, ny * radius, nz * radius);
      normals.push(nx, ny, nz);
      uvs.push(u, v);
    }
  }
  const stride = lonSegments + 1;
  for (let iy = 0; iy < latSegments; iy++) {
    for (let ix = 0; ix < lonSegments; ix++) {
      const a = iy * stride + ix;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      indices.push(a, b, d, a, d, c);
    }
  }
  return {
    vertices: packKernelMeshVertices(positions, normals, uvs),
    indices: new Uint16Array(indices),
  };
}

function buildTiltedSlabMesh(tiltRad: number): {
  readonly vertices: Float32Array;
  readonly indices: Uint16Array;
} {
  const nx = Math.sin(tiltRad);
  const nz = Math.cos(tiltRad);
  const positions = [-1.5, -1.5, 0, 1.5, -1.5, 0, 1.5, 1.5, 0, -1.5, 1.5, 0];
  const normals = [nx, 0, nz, nx, 0, nz, nx, 0, nz, nx, 0, nz];
  const uvs = [0, 0, 1, 0, 1, 1, 0, 1];
  return { vertices: packKernelMeshVertices(positions, normals, uvs), indices: QUAD_INDICES };
}

function createSolidCubemap(
  assets: KernelAssetApi,
  r: number,
  g: number,
  b: number,
  label: string,
): TextureId {
  const facePixels = 4 * 4 * 6;
  const data = new Uint8Array(facePixels * 4);
  for (let i = 0; i < facePixels; i++) {
    const off = i * 4;
    data[off] = r;
    data[off + 1] = g;
    data[off + 2] = b;
    data[off + 3] = 255;
  }
  return assets
    .createTexture(
      {
        width: 4,
        height: 4,
        arrayLayerCount: 6,
        format: TEXTURE_FORMAT_RGBA8_UNORM,
        textureBindingViewDimension: 'cube',
        label,
      },
      data,
    )
    .unwrap();
}

function analyzeHdrRgba16Float(pixels: Uint8Array): {
  readonly nonFinite: number;
  readonly readRgb: (width: number, x: number, y: number) => readonly [number, number, number];
} {
  const dv = new DataView(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  let nonFinite = 0;
  for (let off = 0; off + 7 < pixels.byteLength; off += 8) {
    for (let c = 0; c < 4; c++) {
      if (!Number.isFinite(halfToFloat32(dv.getUint16(off + c * 2, true)))) nonFinite++;
    }
  }
  return {
    nonFinite,
    readRgb: (width, x, y) => {
      const off = (y * width + x) * 8;
      return [
        halfToFloat32(dv.getUint16(off, true)),
        halfToFloat32(dv.getUint16(off + 2, true)),
        halfToFloat32(dv.getUint16(off + 4, true)),
      ];
    },
  };
}

function registerDecodedMaterial(
  renderer: KernelStandardSceneRenderer,
  key: string,
  options: Parameters<typeof Materials.standard>[0],
  resolveTex: (tex: unknown) => string | undefined = () => undefined,
): void {
  const asset = Materials.standard(options);
  const decoded = decodeKernelMaterialInput({
    key,
    asset,
    vals: (asset.values ?? {}) as Record<string, never>,
    isMed: false,
    resolveTex,
  });
  renderer.ensureMaterial(decoded.input).unwrap();
}

async function withDawnScene(
  fn: (ctx: {
    readonly assets: KernelAssetApi;
    readonly renderer: KernelStandardSceneRenderer;
    readonly deviceErrors: string[];
  }) => Promise<void>,
): Promise<void> {
  const deviceErrors: string[] = [];
  const kernel = await createOwnedHeadlessKernel();
  const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
  const renderer = KernelStandardSceneRenderer.create(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
  try {
    await fn({ assets: kernel.assets as KernelAssetApi, renderer, deviceErrors });
    expect(deviceErrors).toEqual([]);
  } finally {
    unsub();
    renderer.dispose();
    kernel.dispose();
  }
}

async function renderHdrCenterRgb(
  renderer: KernelStandardSceneRenderer,
  frame: KernelStandardFrameInput,
  size: number,
  ticketId: number,
): Promise<{
  readonly center: readonly [number, number, number];
  readonly nonFinite: number;
  readonly readRgb: (width: number, x: number, y: number) => readonly [number, number, number];
}> {
  renderer.renderFrame({ ...frame, hdrReadbackTicketId: ticketId }).unwrap();
  const rb = (await renderer.readbackTicket(ticketId)).unwrap();
  const hdr = analyzeHdrRgba16Float(rb.pixels);
  const mid = size >> 1;
  return { center: hdr.readRgb(size, mid, mid), nonFinite: hdr.nonFinite, readRgb: hdr.readRgb };
}

function findBlueDominantCrossX(
  readRgb: (width: number, x: number, y: number) => readonly [number, number, number],
  size: number,
  y: number,
): number {
  for (let x = 4; x < size - 4; x++) {
    const rgb = readRgb(size, x, y);
    if (rgb[2] > rgb[0]) return x;
  }
  return -1;
}

describe('Glass sphere & optical PBR parity invariants (Dawn Metal GPU)', {
  timeout: 120_000,
}, () => {
  it('preserves warm red dielectric diffuse chroma under strong iridescence (single-Fresnel)', async () => {
    await withDawnScene(async ({ assets, renderer }) => {
      const size = 64;
      const cam = createCameraMatrices(2.8);
      const sphere = buildUvSphereMesh(0.85, 28, 18);
      renderer.ensureMesh({ key: 'sphere', ...sphere }).unwrap();
      const studioCube = createSolidCubemap(assets, 185, 185, 185, 'pbr-parity.studio-ibl');

      registerDecodedMaterial(renderer, 'irid-red-dielectric', {
        baseColor: [0.95, 0.12, 0.12, 1],
        metallic: 0,
        roughness: 0.18,
        iridescence: 0.85,
        iridescenceIor: 1.35,
        iridescenceThicknessMaximum: 380,
      });

      const res = await renderHdrCenterRgb(
        renderer,
        {
          width: size,
          height: size,
          envCubeTextureId: studioCube,
          envCubeSource: 'specified-equirect',
          envCubeIntensity: 0.55,
          envCubeMipCount: 1,
          camera: {
            ...cam,
            near: 0.1,
            far: 30,
            clearColor: [0, 0, 0, 1],
            tonemap: 'none',
            exposure: 1.0,
          },
          lights: [
            {
              kind: 'directional',
              direction: [0.42, -0.42, -0.8],
              color: [1, 1, 1],
              intensity: 2.2,
            },
          ],
          objects: [
            {
              entityId: 1,
              meshKey: 'sphere',
              materialKey: 'irid-red-dielectric',
              worldMatrix: translateMat(0, 0, 0),
            },
          ],
        },
        size,
        9601,
      );

      expect(res.nonFinite).toBe(0);
      expect(res.center[0]).toBeGreaterThan(0.25);
      expect(res.center[0]).toBeGreaterThan(res.center[1] * 1.4);
      expect(res.center[0]).toBeGreaterThan(res.center[2] * 1.4);
    });
  });

  it('applies envCubeTint on specified-equirect cubemaps and skips tint on physical-atmosphere', async () => {
    await withDawnScene(async ({ assets, renderer }) => {
      const size = 48;
      const cam = createCameraMatrices(2.8);
      const sphere = buildUvSphereMesh(0.85, 24, 16);
      renderer.ensureMesh({ key: 'sphere', ...sphere }).unwrap();
      const whiteCube = createSolidCubemap(assets, 210, 210, 210, 'pbr-parity.white-cube');

      registerDecodedMaterial(renderer, 'mirror-metal', {
        baseColor: [1, 1, 1, 1],
        metallic: 1,
        roughness: 0.05,
      });

      const renderMirror = async (
        envCubeSource: 'specified-equirect' | 'physical-atmosphere',
        envCubeTint: readonly [number, number, number],
        ticketId: number,
      ) => {
        const res = await renderHdrCenterRgb(
          renderer,
          {
            width: size,
            height: size,
            envCubeTextureId: whiteCube,
            envCubeSource,
            envCubeTint,
            envCubeIntensity: 0.85,
            envCubeMipCount: 1,
            skylight: { skyColor: [0, 0, 0], groundColor: [0, 0, 0], intensity: 0 },
            camera: {
              ...cam,
              near: 0.1,
              far: 30,
              clearColor: [0, 0, 0, 1],
              tonemap: 'none',
              exposure: 1.0,
            },
            lights: [],
            objects: [
              {
                entityId: 1,
                meshKey: 'sphere',
                materialKey: 'mirror-metal',
                worldMatrix: translateMat(0, 0, 0),
              },
            ],
          },
          size,
          ticketId,
        );
        expect(res.nonFinite).toBe(0);
        return res.center;
      };

      const redRgb = await renderMirror('specified-equirect', [1.0, 0.15, 0.15], 9602);
      const blueRgb = await renderMirror('specified-equirect', [0.15, 0.15, 1.0], 9603);
      const atmoRgb = await renderMirror('physical-atmosphere', [1.0, 0.1, 0.1], 9604);

      expect(redRgb[0]).toBeGreaterThan(0.3);
      expect(redRgb[0]).toBeGreaterThan(redRgb[2] * 2.5);
      expect(blueRgb[2]).toBeGreaterThan(0.3);
      expect(blueRgb[2]).toBeGreaterThan(blueRgb[0] * 2.5);
      expect(atmoRgb[0]).toBeGreaterThan(0.3);
      expect(atmoRgb[2]).toBeGreaterThan(0.3);
      expect(Math.abs(atmoRgb[0] / atmoRgb[2] - 1.0)).toBeLessThan(0.05);
    });
  });

  it('produces clean finite interior-linear transmission refraction with thickness displacement', async () => {
    await withDawnScene(async ({ renderer }) => {
      const size = 96;
      const cam = createCameraMatrices(3.2, 50);
      renderer.ensureMesh({ key: 'bg', vertices: BACKDROP_VERTS, indices: QUAD_INDICES }).unwrap();
      const slab = buildTiltedSlabMesh((36 * Math.PI) / 180);
      renderer.ensureMesh({ key: 'slab', ...slab }).unwrap();

      renderer
        .ensureMaterial({ key: 'left-red', baseColor: [0.95, 0.1, 0.1, 1], unlit: true })
        .unwrap();
      renderer
        .ensureMaterial({ key: 'right-blue', baseColor: [0.1, 0.1, 0.95, 1], unlit: true })
        .unwrap();

      const makeSlabMaterial = (key: string, roughness: number, thickness: number) =>
        registerDecodedMaterial(renderer, key, {
          baseColor: [1, 1, 1, 1],
          roughness,
          transmission: 0.96,
          ior: 1.55,
          thickness,
          attenuationColor: [1, 1, 1],
          attenuationDistance: 100,
        });

      makeSlabMaterial('glass-clear-thin', 0.03, 0.01);
      makeSlabMaterial('glass-clear-thick', 0.03, 0.8);
      makeSlabMaterial('glass-rough-thin', 0.25, 0.01);
      makeSlabMaterial('glass-rough-thick', 0.25, 0.8);

      const renderSlab = (materialKey: string, hasRoughTransmission: boolean, ticketId: number) =>
        renderHdrCenterRgb(
          renderer,
          {
            width: size,
            height: size,
            skylight: { skyColor: [0, 0, 0], groundColor: [0, 0, 0], intensity: 0 },
            camera: {
              ...cam,
              near: 0.1,
              far: 30,
              clearColor: [0, 0, 0, 1],
              tonemap: 'none',
              exposure: 1.0,
              hasTransmission: true,
              hasRoughTransmission,
              transparentQueueCount: 3,
              transmissionPreEnd: 0,
              transmissionBackEnd: 0,
            },
            lights: [],
            objects: [
              {
                entityId: 1,
                meshKey: 'bg',
                materialKey: 'left-red',
                worldMatrix: translateMat(-2.6, 0, -1.5),
              },
              {
                entityId: 2,
                meshKey: 'bg',
                materialKey: 'right-blue',
                worldMatrix: translateMat(2.6, 0, -1.5),
              },
              {
                entityId: 3,
                meshKey: 'slab',
                materialKey,
                worldMatrix: translateMat(0, 0, 0.35),
              },
            ],
          },
          size,
          ticketId,
        );

      const midY = size >> 1;
      const clearThin = await renderSlab('glass-clear-thin', false, 9611);
      const clearThick = await renderSlab('glass-clear-thick', false, 9612);
      const roughThin = await renderSlab('glass-rough-thin', true, 9613);
      const roughThick = await renderSlab('glass-rough-thick', true, 9614);

      expect(clearThin.nonFinite).toBe(0);
      expect(clearThick.nonFinite).toBe(0);
      expect(roughThin.nonFinite).toBe(0);
      expect(roughThick.nonFinite).toBe(0);

      const clearThinCross = findBlueDominantCrossX(clearThin.readRgb, size, midY);
      const clearThickCross = findBlueDominantCrossX(clearThick.readRgb, size, midY);
      const roughThinCross = findBlueDominantCrossX(roughThin.readRgb, size, midY);
      const roughThickCross = findBlueDominantCrossX(roughThick.readRgb, size, midY);

      expect(clearThinCross).toBeGreaterThan(0);
      expect(clearThickCross).toBeGreaterThan(0);
      expect(roughThinCross).toBeGreaterThan(0);
      expect(roughThickCross).toBeGreaterThan(0);

      // Thick high-IOR slab refracts the split backdrop boundary noticeably further than near-zero thickness.
      const clearShift = Math.abs(clearThickCross - clearThinCross);
      const roughShift = Math.abs(roughThickCross - roughThinCross);
      expect(clearShift).toBeGreaterThanOrEqual(4);
      expect(roughShift).toBeGreaterThanOrEqual(4);

      // Rough 13-tap Gaussian mip path (roughness 0.25) smoothly blends across the refracted split edge.
      const edgeRgb = roughThick.readRgb(size, roughThickCross, midY);
      expect(edgeRgb[0]).toBeGreaterThan(0.08);
      expect(edgeRgb[2]).toBeGreaterThan(0.08);

      // Roughness 0.35 13-tap Gaussian mip pyramid keeps wider, strictly finite smooth transition across the edge.
      makeSlabMaterial('glass-rough-35', 0.35, 0.4);
      const rough35 = await renderSlab('glass-rough-35', true, 9615);
      expect(rough35.nonFinite).toBe(0);
      const rough35Cross = findBlueDominantCrossX(rough35.readRgb, size, midY);
      expect(rough35Cross).toBeGreaterThan(2);
      const leftOfCross = rough35.readRgb(size, Math.max(2, rough35Cross - 2), midY);
      const rightOfCross = rough35.readRgb(size, Math.min(size - 3, rough35Cross + 2), midY);
      expect(leftOfCross[0]).toBeGreaterThan(leftOfCross[2]);
      expect(rightOfCross[2]).toBeGreaterThan(rightOfCross[0]);
      // 13-tap Gaussian mip pyramid spreads both red & blue energy smoothly across adjacent pixels.
      expect(leftOfCross[2]).toBeGreaterThan(0.03);
      expect(rightOfCross[0]).toBeGreaterThan(0.03);
    });
  });

  it('applies per-channel dispersive Beer-Lambert attenuation and specularColor entry Fresnel', async () => {
    await withDawnScene(async ({ renderer }) => {
      const size = 64;
      const cam = createCameraMatrices(3.0, 48);
      renderer.ensureMesh({ key: 'bg', vertices: BACKDROP_VERTS, indices: QUAD_INDICES }).unwrap();
      const slab = buildTiltedSlabMesh((32 * Math.PI) / 180);
      renderer.ensureMesh({ key: 'slab', ...slab }).unwrap();
      renderer
        .ensureMaterial({ key: 'white-bg', baseColor: [0.95, 0.95, 0.95, 1], unlit: true })
        .unwrap();

      registerDecodedMaterial(renderer, 'emerald-disp', {
        baseColor: [1, 1, 1, 1],
        roughness: 0.02,
        transmission: 0.96,
        ior: 1.55,
        thickness: 0.9,
        dispersion: 2.5,
        attenuationColor: [0.15, 0.95, 0.35],
        attenuationDistance: 0.6,
        specularIntensity: 1.0,
        specularColor: [0.2, 1.0, 0.2],
      });

      const res = await renderHdrCenterRgb(
        renderer,
        {
          width: size,
          height: size,
          skylight: { skyColor: [0.6, 0.6, 0.6], groundColor: [0.2, 0.2, 0.2], intensity: 0.6 },
          camera: {
            ...cam,
            near: 0.1,
            far: 30,
            clearColor: [0, 0, 0, 1],
            tonemap: 'none',
            exposure: 1.0,
            hasTransmission: true,
            hasRoughTransmission: false,
            transparentQueueCount: 3,
            transmissionPreEnd: 0,
            transmissionBackEnd: 0,
          },
          lights: [],
          objects: [
            {
              entityId: 1,
              meshKey: 'bg',
              materialKey: 'white-bg',
              worldMatrix: translateMat(0, 0, -1.5),
            },
            {
              entityId: 2,
              meshKey: 'slab',
              materialKey: 'emerald-disp',
              worldMatrix: translateMat(0, 0, 0.3),
            },
          ],
        },
        size,
        9616,
      );

      expect(res.nonFinite).toBe(0);
      // Emerald Beer-Lambert strongly favors green over red/blue under active dispersion.
      expect(res.center[1]).toBeGreaterThan(res.center[0] * 2.5);
      expect(res.center[1]).toBeGreaterThan(res.center[2] * 1.5);
    });
  });
});
