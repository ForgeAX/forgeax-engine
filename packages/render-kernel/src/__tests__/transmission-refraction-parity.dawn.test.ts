import { describe, expect, it } from 'vitest';
import {
  decodeKernelMaterialInput,
  halfToFloat32,
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  Materials,
  mountRenderPluginsSync,
  packKernelMeshVertices,
  TEXTURE_FORMAT_RGBA8_UNORM,
} from '../index.js';
import { standard3dBrowserPlugin } from '../plugins/standard-3d-browser.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

const BACKDROP_QUAD_VERTS = packKernelMeshVertices(
  [-2.5, -2.5, 0, 2.5, -2.5, 0, 2.5, 2.5, 0, -2.5, 2.5, 0],
  [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
  [0, 0, 1, 0, 1, 1, 0, 1],
);
const QUAD_INDICES = new Uint16Array([0, 1, 2, 0, 2, 3]);

const FLOOR_VERTS = packKernelMeshVertices(
  [-6, 0, -6, 6, 0, -6, 6, 0, 6, -6, 0, 6],
  [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0],
  [0, 0, 1, 0, 1, 1, 0, 1],
);
const FLOOR_INDICES = new Uint16Array([0, 2, 1, 0, 3, 2]);

function translateMat(x: number, y: number, z: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
}

function readPixel(pixels: Uint8Array, w: number, x: number, y: number): [number, number, number] {
  const off = (y * w + x) * 4;
  return [pixels[off] ?? 0, pixels[off + 1] ?? 0, pixels[off + 2] ?? 0];
}

function buildDoubleWalledVesselMesh(): {
  readonly vertices: Float32Array;
  readonly indices: Uint16Array;
} {
  // Single mesh with outer front wall (z = +0.6, u = 0.25 -> sapphire) drawn BEFORE
  // inner wall (z = +0.1, u = 0.75 -> ruby). With depthWrite: true, the outer front wall
  // wins depth testing; with depthWrite: false, the inner wall overwrites it.
  const positions = [
    // Outer wall (indices 0..3) at z = +0.6
    -1.0, -1.0, 0.6, 1.0, -1.0, 0.6, 1.0, 1.0, 0.6, -1.0, 1.0, 0.6,
    // Inner wall (indices 4..7) at z = +0.1
    -1.0, -1.0, 0.1, 1.0, -1.0, 0.1, 1.0, 1.0, 0.1, -1.0, 1.0, 0.1,
  ];
  const normals = [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1];
  const uvs = [
    0.25, 0.5, 0.25, 0.5, 0.25, 0.5, 0.25, 0.5, 0.75, 0.5, 0.75, 0.5, 0.75, 0.5, 0.75, 0.5,
  ];
  const indices = new Uint16Array([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]);
  return { vertices: packKernelMeshVertices(positions, normals, uvs), indices };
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

function buildBoxMesh(
  hx: number,
  hy: number,
  hz: number,
): { readonly vertices: Float32Array; readonly indices: Uint16Array } {
  const faces: ReadonlyArray<{
    readonly n: readonly [number, number, number];
    readonly v: readonly (readonly [number, number, number])[];
  }> = [
    {
      n: [0, 0, 1],
      v: [
        [-hx, -hy, hz],
        [hx, -hy, hz],
        [hx, hy, hz],
        [-hx, hy, hz],
      ],
    },
    {
      n: [0, 0, -1],
      v: [
        [hx, -hy, -hz],
        [-hx, -hy, -hz],
        [-hx, hy, -hz],
        [hx, hy, -hz],
      ],
    },
    {
      n: [0, 1, 0],
      v: [
        [-hx, hy, hz],
        [hx, hy, hz],
        [hx, hy, -hz],
        [-hx, hy, -hz],
      ],
    },
    {
      n: [0, -1, 0],
      v: [
        [-hx, -hy, -hz],
        [hx, -hy, -hz],
        [hx, -hy, hz],
        [-hx, -hy, hz],
      ],
    },
    {
      n: [1, 0, 0],
      v: [
        [hx, -hy, hz],
        [hx, -hy, -hz],
        [hx, hy, -hz],
        [hx, hy, hz],
      ],
    },
    {
      n: [-1, 0, 0],
      v: [
        [-hx, -hy, -hz],
        [-hx, -hy, hz],
        [-hx, hy, hz],
        [-hx, hy, -hz],
      ],
    },
  ];
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  for (let f = 0; f < faces.length; f++) {
    const face = faces[f];
    if (face === undefined) continue;
    const base = f * 4;
    for (let i = 0; i < 4; i++) {
      const p = face.v[i];
      if (p === undefined) continue;
      positions.push(p[0], p[1], p[2]);
      normals.push(face.n[0], face.n[1], face.n[2]);
    }
    uvs.push(0, 0, 1, 0, 1, 1, 0, 1);
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return {
    vertices: packKernelMeshVertices(positions, normals, uvs),
    indices: new Uint16Array(indices),
  };
}

function buildTiltedNormalQuadMesh(tiltRad: number): {
  readonly vertices: Float32Array;
  readonly indices: Uint16Array;
} {
  const nx = Math.sin(tiltRad);
  const nz = Math.cos(tiltRad);
  const positions = [-1.4, -1.4, 0, 1.4, -1.4, 0, 1.4, 1.4, 0, -1.4, 1.4, 0];
  const normals = [nx, 0, nz, nx, 0, nz, nx, 0, nz, nx, 0, nz];
  const uvs = [0, 0, 1, 0, 1, 1, 0, 1];
  return { vertices: packKernelMeshVertices(positions, normals, uvs), indices: QUAD_INDICES };
}

function projectWorldToPixel(
  viewProj: Float32Array,
  p: readonly [number, number, number],
  width: number,
  height: number,
): [number, number] {
  const x =
    (viewProj[0] ?? 0) * p[0] +
    (viewProj[4] ?? 0) * p[1] +
    (viewProj[8] ?? 0) * p[2] +
    (viewProj[12] ?? 0);
  const y =
    (viewProj[1] ?? 0) * p[0] +
    (viewProj[5] ?? 0) * p[1] +
    (viewProj[9] ?? 0) * p[2] +
    (viewProj[13] ?? 0);
  const w =
    (viewProj[3] ?? 0) * p[0] +
    (viewProj[7] ?? 0) * p[1] +
    (viewProj[11] ?? 0) * p[2] +
    (viewProj[15] ?? 0);
  const u = (x / w) * 0.5 + 0.5;
  const v = 0.5 - (y / w) * 0.5;
  return [
    Math.max(0, Math.min(width - 1, Math.round(u * (width - 1)))),
    Math.max(0, Math.min(height - 1, Math.round(v * (height - 1)))),
  ];
}

function analyzeHdrRgba16Float(pixels: Uint8Array): {
  readonly nonFinite: number;
  readonly readRgb: (w: number, x: number, y: number) => readonly [number, number, number];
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
    readRgb: (w, x, y) => {
      const off = (y * w + x) * 8;
      return [
        halfToFloat32(dv.getUint16(off, true)),
        halfToFloat32(dv.getUint16(off + 2, true)),
        halfToFloat32(dv.getUint16(off + 4, true)),
      ];
    },
  };
}

describe('Transmission/refraction parity, shadows, mipgen & dispersion (Dawn GPU)', {
  timeout: 120_000,
}, () => {
  it('depth-sorts double-walled transmissive outer front wall over inner wall via default depthWrite: true', async () => {
    const deviceErrors: string[] = [];
    const kernel = await createOwnedHeadlessKernel();
    const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

    try {
      const size = 48;
      const view = kernelMat4LookAt([0, 0, 3.2], [0, 0, 0], [0, 1, 0], new Float32Array(16));
      const proj = kernelMat4Perspective((50 * Math.PI) / 180, 1, 0.1, 30, new Float32Array(16));
      const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));

      renderer
        .ensureMesh({ key: 'bg', vertices: BACKDROP_QUAD_VERTS, indices: QUAD_INDICES })
        .unwrap();
      const vessel = buildDoubleWalledVesselMesh();
      renderer.ensureMesh({ key: 'vessel', ...vessel }).unwrap();

      // 2x1 color texture: u < 0.5 = sapphire blue (outer wall), u >= 0.5 = ruby red (inner wall).
      const splitBytes = new Uint8Array([25, 65, 250, 255, 250, 25, 25, 255]);
      renderer
        .ensureTexture({
          key: 'vessel-split-tex',
          width: 2,
          height: 1,
          format: TEXTURE_FORMAT_RGBA8_UNORM,
          data: splitBytes,
        })
        .unwrap();
      renderer
        .ensureSampler('nearest-clamp', {
          magFilter: 'nearest',
          minFilter: 'nearest',
          addressModeU: 'clamp-to-edge',
          addressModeV: 'clamp-to-edge',
        })
        .unwrap();
      renderer
        .ensureMaterial({ key: 'white-bg', baseColor: [0.92, 0.92, 0.92, 1.0], unlit: true })
        .unwrap();

      const defaultGlassAsset = Materials.standard({
        baseColor: [1, 1, 1, 1],
        baseColorTexture: 'vessel-split-tex',
        roughness: 0.08,
        transmission: 0.92,
        ior: 1.5,
        thickness: 0.25,
        attenuationColor: [1, 1, 1],
        attenuationDistance: 20,
      });
      const defaultGlass = decodeKernelMaterialInput({
        key: 'vessel-default-dw',
        asset: defaultGlassAsset,
        vals: (defaultGlassAsset.values ?? {}) as Record<string, never>,
        isMed: false,
        resolveTex: (v) => (v === 'vessel-split-tex' ? 'vessel-split-tex' : undefined),
        samplerKey: 'nearest-clamp',
      });
      expect(defaultGlass.input.depthWrite).toBe(true);
      renderer.ensureMaterial(defaultGlass.input).unwrap();

      const noDepthWriteAsset = Materials.standard({
        baseColor: [1, 1, 1, 1],
        baseColorTexture: 'vessel-split-tex',
        roughness: 0.08,
        transmission: 0.92,
        ior: 1.5,
        thickness: 0.25,
        attenuationColor: [1, 1, 1],
        attenuationDistance: 20,
        renderState: { depthWriteEnabled: false },
      });
      const noDepthWrite = decodeKernelMaterialInput({
        key: 'vessel-no-dw',
        asset: noDepthWriteAsset,
        vals: (noDepthWriteAsset.values ?? {}) as Record<string, never>,
        isMed: false,
        resolveTex: (v) => (v === 'vessel-split-tex' ? 'vessel-split-tex' : undefined),
        samplerKey: 'nearest-clamp',
      });
      expect(noDepthWrite.input.depthWrite).toBe(false);
      renderer.ensureMaterial(noDepthWrite.input).unwrap();

      const renderVessel = async (materialKey: string, ticketId: number) => {
        renderer
          .renderFrame({
            width: size,
            height: size,
            camera: {
              viewProj,
              position: [0, 0, 3.2],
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
              { entityId: 2, meshKey: 'vessel', materialKey, worldMatrix: translateMat(0, 0, 0) },
            ],
            readbackTicketId: ticketId,
          })
          .unwrap();
        const rb = (await renderer.readbackTicket(ticketId)).unwrap();
        return readPixel(rb.pixels, size, size >> 1, size >> 1);
      };

      const defaultPx = await renderVessel('vessel-default-dw', 9901);
      const noDwPx = await renderVessel('vessel-no-dw', 9902);

      expect(deviceErrors).toEqual([]);
      // Default depthWrite: true keeps outer front sapphire wall over inner ruby wall.
      expect(defaultPx[2]).toBeGreaterThan(150);
      expect(defaultPx[2]).toBeGreaterThan(defaultPx[0] * 2.5);
      // Explicit depthWriteEnabled: false allows inner ruby wall to overwrite outer wall.
      expect(noDwPx[0]).toBeGreaterThan(150);
      expect(noDwPx[0]).toBeGreaterThan(noDwPx[2] * 2.5);
    } finally {
      unsub();
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('always generates transmission backdrop mips for low-roughness curved glass with zero non-finite HDR pixels and supports renderScale < 1', async () => {
    const deviceErrors: string[] = [];
    const kernel = await createOwnedHeadlessKernel();
    const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

    try {
      const size = 64;
      const view = kernelMat4LookAt([0, 0, 3.0], [0, 0, 0], [0, 1, 0], new Float32Array(16));
      const proj = kernelMat4Perspective((50 * Math.PI) / 180, 1, 0.1, 30, new Float32Array(16));
      const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));

      renderer
        .ensureMesh({ key: 'bg', vertices: BACKDROP_QUAD_VERTS, indices: QUAD_INDICES })
        .unwrap();
      const sphere = buildUvSphereMesh(0.85, 24, 16);
      renderer.ensureMesh({ key: 'sphere', ...sphere }).unwrap();
      renderer
        .ensureMaterial({ key: 'bright-wall', baseColor: [0.88, 0.88, 0.88, 1.0], unlit: true })
        .unwrap();

      const lowRoughAsset = Materials.standard({
        baseColor: [1, 1, 1, 1],
        roughness: 0.01,
        transmission: 0.96,
        ior: 1.5,
        thickness: 0.3,
        attenuationColor: [1, 1, 1],
        attenuationDistance: 20,
      });
      const lowRough = decodeKernelMaterialInput({
        key: 'low-rough-crystal',
        asset: lowRoughAsset,
        vals: (lowRoughAsset.values ?? {}) as Record<string, never>,
        isMed: false,
        resolveTex: () => undefined,
      });
      renderer.ensureMaterial(lowRough.input).unwrap();

      const objects = [
        {
          entityId: 1,
          meshKey: 'bg',
          materialKey: 'bright-wall',
          worldMatrix: translateMat(0, 0, -1.6),
        },
        {
          entityId: 2,
          meshKey: 'sphere',
          materialKey: 'low-rough-crystal',
          worldMatrix: translateMat(0, 0, 0),
        },
      ];

      // Explicitly pass hasRoughTransmission: false to verify mipgen still runs unconditionally.
      renderer
        .renderFrame({
          width: size,
          height: size,
          camera: {
            viewProj,
            position: [0, 0, 3.0],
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
          objects,
          hdrReadbackTicketId: 9903,
        })
        .unwrap();
      const hdrRb = (await renderer.readbackTicket(9903)).unwrap();
      const hdr = analyzeHdrRgba16Float(hdrRb.pixels);

      const cx = size >> 1;
      const cy = size >> 1;
      const centerRgb = hdr.readRgb(size, cx, cy);
      // Sample curved rim pixels where Specular-AA pushes effective roughness > 0.045 (lod > 0).
      const rimOffsets = [
        [10, 0],
        [-10, 0],
        [0, 10],
        [0, -10],
        [8, 8],
        [-8, -8],
      ] as const;
      let minRimLuma = Number.POSITIVE_INFINITY;
      for (const [dx, dy] of rimOffsets) {
        const rgb = hdr.readRgb(size, cx + dx, cy + dy);
        const luma = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
        if (luma < minRimLuma) minRimLuma = luma;
      }

      // Also verify renderScale < 1.0 succeeds with zero copy-extent validation errors (Bug #8).
      renderer
        .renderFrame({
          width: size,
          height: size,
          renderScale: 0.75,
          camera: {
            viewProj,
            position: [0, 0, 3.0],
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
          objects,
          readbackTicketId: 9904,
        })
        .unwrap();
      const scaledRb = (await renderer.readbackTicket(9904)).unwrap();
      const scaledCenter = readPixel(scaledRb.pixels, size, cx, cy);

      expect(deviceErrors).toEqual([]);
      expect(hdr.nonFinite).toBe(0);
      expect(centerRgb[0]).toBeGreaterThan(0.5);
      // Curved rim pixels must sample populated mips (no ungenerated black-mip darkening).
      expect(minRimLuma).toBeGreaterThan(0.3);
      expect(scaledCenter[0]).toBeGreaterThan(140);
    } finally {
      unsub();
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('casts a real grounding shadow from a transmissive mesh onto the opaque floor below', async () => {
    const deviceErrors: string[] = [];
    const kernel = await createOwnedHeadlessKernel();
    const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

    try {
      const size = 96;
      const eye: [number, number, number] = [0.2, 3.4, 4.8];
      const target: [number, number, number] = [0.2, 0.0, 0.0];
      const view = kernelMat4LookAt(eye, target, [0, 1, 0], new Float32Array(16));
      const proj = kernelMat4Perspective((45 * Math.PI) / 180, 1, 0.1, 40, new Float32Array(16));
      const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));

      renderer.ensureMesh({ key: 'floor', vertices: FLOOR_VERTS, indices: FLOOR_INDICES }).unwrap();
      const box = buildBoxMesh(0.7, 0.25, 0.7);
      renderer.ensureMesh({ key: 'glass-box', ...box }).unwrap();

      renderer
        .ensureMaterial({
          key: 'matte-floor',
          baseColor: [0.85, 0.85, 0.85, 1.0],
          metallic: 0.0,
          roughness: 0.9,
        })
        .unwrap();

      const glassAsset = Materials.standard({
        baseColor: [0.95, 0.98, 1.0, 1.0],
        roughness: 0.06,
        transmission: 0.92,
        ior: 1.5,
        thickness: 0.3,
        attenuationColor: [1, 1, 1],
        attenuationDistance: 20,
      });
      const glassDecoded = decodeKernelMaterialInput({
        key: 'shadow-glass',
        asset: glassAsset,
        vals: (glassAsset.values ?? {}) as Record<string, never>,
        isMed: false,
        resolveTex: () => undefined,
      });
      renderer.ensureMaterial(glassDecoded.input).unwrap();

      // Light ray from glass box at (-0.6, 1.3, 0) along [0.55, -0.835, 0] hits floor y=0 at x=+0.26, z=0
      // — unobstructed by the box itself in camera view, while x=-1.9, z=0 stays fully lit.
      const shadowSamplePx = projectWorldToPixel(viewProj, [0.26, 0.0, 0.0], size, size);
      const litSamplePx = projectWorldToPixel(viewProj, [-1.9, 0.0, 0.0], size, size);

      const renderScene = async (castShadow: boolean | undefined, ticketId: number) => {
        renderer
          .renderFrame({
            width: size,
            height: size,
            camera: {
              view,
              proj,
              viewProj,
              position: eye,
              near: 0.1,
              far: 40,
              clearColor: [0, 0, 0, 1],
              tonemap: 'none',
              exposure: 1.0,
              hasTransmission: true,
              transparentQueueCount: 3,
              transmissionPreEnd: 0,
              transmissionBackEnd: 0,
            },
            lights: [
              {
                kind: 'directional',
                direction: [0.55, -0.835, 0.0],
                color: [1.0, 1.0, 1.0],
                intensity: 3.0,
                castShadow: true,
              },
            ],
            objects: [
              {
                entityId: 1,
                meshKey: 'floor',
                materialKey: 'matte-floor',
                worldMatrix: translateMat(0, 0, 0),
                receiveShadow: true,
              },
              {
                entityId: 2,
                meshKey: 'glass-box',
                materialKey: 'shadow-glass',
                worldMatrix: translateMat(-0.6, 1.3, 0),
                ...(castShadow === undefined ? {} : { castShadow }),
              },
            ],
            readbackTicketId: ticketId,
          })
          .unwrap();
        const rb = (await renderer.readbackTicket(ticketId)).unwrap();
        return {
          shadowed: readPixel(rb.pixels, size, shadowSamplePx[0], shadowSamplePx[1]),
          lit: readPixel(rb.pixels, size, litSamplePx[0], litSamplePx[1]),
        };
      };

      const defaultCast = await renderScene(undefined, 9905);
      const disabledCast = await renderScene(false, 9906);

      expect(deviceErrors).toEqual([]);
      expect(defaultCast.lit[0]).toBeGreaterThan(140);
      // Default castShadow (!== false) must cast a clear shadow onto the floor patch.
      expect(defaultCast.shadowed[0]).toBeLessThan(defaultCast.lit[0] * 0.45);
      // Explicit castShadow: false disables the shadow cleanly.
      expect(disabledCast.shadowed[0]).toBeGreaterThan(disabledCast.lit[0] * 0.8);
    } finally {
      unsub();
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('tints transmitted light by baseColor when thickness > 0 and splits R/B channels with dispersion > 0', async () => {
    const deviceErrors: string[] = [];
    const kernel = await createOwnedHeadlessKernel();
    const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

    try {
      const size = 64;
      const view = kernelMat4LookAt([0, 0, 3.2], [0, 0, 0], [0, 1, 0], new Float32Array(16));
      const proj = kernelMat4Perspective((50 * Math.PI) / 180, 1, 0.1, 30, new Float32Array(16));
      const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));

      renderer
        .ensureMesh({ key: 'bg', vertices: BACKDROP_QUAD_VERTS, indices: QUAD_INDICES })
        .unwrap();
      const tilted = buildTiltedNormalQuadMesh((35 * Math.PI) / 180);
      renderer.ensureMesh({ key: 'tilted-prism', ...tilted }).unwrap();

      renderer
        .ensureMaterial({ key: 'white-wall', baseColor: [0.95, 0.95, 0.95, 1.0], unlit: true })
        .unwrap();
      renderer
        .ensureMaterial({ key: 'black-wall', baseColor: [0.0, 0.0, 0.0, 1.0], unlit: true })
        .unwrap();

      // 4a. Emerald baseColor tint with thickness > 0 on Wave E transmission.wgsl path.
      const emeraldAsset = Materials.standard({
        baseColor: [0.08, 0.92, 0.12, 1.0],
        roughness: 0.05,
        transmission: 0.96,
        ior: 1.5,
        thickness: 0.6,
        attenuationColor: [1, 1, 1],
        attenuationDistance: 100,
      });
      const emeraldDecoded = decodeKernelMaterialInput({
        key: 'emerald-thick-glass',
        asset: emeraldAsset,
        vals: (emeraldAsset.values ?? {}) as Record<string, never>,
        isMed: false,
        resolveTex: () => undefined,
      });
      renderer.ensureMaterial(emeraldDecoded.input).unwrap();

      renderer
        .renderFrame({
          width: size,
          height: size,
          camera: {
            viewProj,
            position: [0, 0, 3.2],
            near: 0.1,
            far: 30,
            clearColor: [0, 0, 0, 1],
            tonemap: 'none',
            exposure: 1.0,
            hasTransmission: true,
            transparentQueueCount: 3,
            transmissionPreEnd: 0,
            transmissionBackEnd: 0,
          },
          lights: [],
          objects: [
            {
              entityId: 1,
              meshKey: 'bg',
              materialKey: 'white-wall',
              worldMatrix: translateMat(0, 0, -1.5),
            },
            {
              entityId: 2,
              meshKey: 'bg',
              materialKey: 'emerald-thick-glass',
              worldMatrix: translateMat(0, 0, 0.4),
            },
          ],
          readbackTicketId: 9907,
        })
        .unwrap();
      const tintRb = (await renderer.readbackTicket(9907)).unwrap();
      const tintCenter = readPixel(tintRb.pixels, size, size >> 1, size >> 1);

      // 4b. Dispersion > 0 vs dispersion = 0 across a sharp vertical black/white step edge.
      const makePrism = (key: string, dispersion: number) => {
        const asset = Materials.standard({
          baseColor: [1, 1, 1, 1],
          roughness: 0.02,
          transmission: 0.96,
          ior: 1.8,
          thickness: 1.2,
          dispersion,
          attenuationColor: [1, 1, 1],
          attenuationDistance: 100,
        });
        const decoded = decodeKernelMaterialInput({
          key,
          asset,
          vals: (asset.values ?? {}) as Record<string, never>,
          isMed: false,
          resolveTex: () => undefined,
        });
        renderer.ensureMaterial(decoded.input).unwrap();
      };
      makePrism('prism-no-disp', 0.0);
      makePrism('prism-with-disp', 2.0);

      const measureMaxRbSplit = async (materialKey: string, ticketId: number) => {
        renderer
          .renderFrame({
            width: size,
            height: size,
            camera: {
              viewProj,
              position: [0, 0, 3.2],
              near: 0.1,
              far: 30,
              clearColor: [0, 0, 0, 1],
              tonemap: 'none',
              exposure: 1.0,
              hasTransmission: true,
              transparentQueueCount: 3,
              transmissionPreEnd: 0,
              transmissionBackEnd: 0,
            },
            skylight: { skyColor: [0, 0, 0], groundColor: [0, 0, 0], intensity: 0 },
            lights: [],
            objects: [
              // Left half black, right half white at z = -1.5 (sharp vertical step at x = 0).
              {
                entityId: 10,
                meshKey: 'bg',
                materialKey: 'black-wall',
                worldMatrix: translateMat(-2.5, 0, -1.5),
              },
              {
                entityId: 11,
                meshKey: 'bg',
                materialKey: 'white-wall',
                worldMatrix: translateMat(2.5, 0, -1.5),
              },
              {
                entityId: 12,
                meshKey: 'tilted-prism',
                materialKey,
                worldMatrix: translateMat(0, 0, 0.4),
              },
            ],
            readbackTicketId: ticketId,
          })
          .unwrap();
        const rb = (await renderer.readbackTicket(ticketId)).unwrap();
        const y = size >> 1;
        let maxDiff = 0;
        for (let x = 8; x < size - 8; x++) {
          const px = readPixel(rb.pixels, size, x, y);
          const diff = Math.abs(px[0] - px[2]);
          if (diff > maxDiff) maxDiff = diff;
        }
        return maxDiff;
      };

      const noDispSplit = await measureMaxRbSplit('prism-no-disp', 9908);
      const dispSplit = await measureMaxRbSplit('prism-with-disp', 9909);

      expect(deviceErrors).toEqual([]);
      // 4a: baseColor must tint transmitted light even when thickness > 0.
      expect(tintCenter[1]).toBeGreaterThan(140);
      expect(tintCenter[1]).toBeGreaterThan(tintCenter[0] * 2.5);
      expect(tintCenter[1]).toBeGreaterThan(tintCenter[2] * 2.0);
      // 4b: dispersion = 0 is achromatic across the step; dispersion > 0 splits R vs B channels.
      expect(noDispSplit).toBeLessThanOrEqual(3);
      expect(dispSplit).toBeGreaterThanOrEqual(18);
    } finally {
      unsub();
      renderer.dispose();
      kernel.dispose();
    }
  });
});
