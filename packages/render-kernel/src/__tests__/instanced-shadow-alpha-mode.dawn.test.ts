import { describe, expect, it } from 'vitest';
import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import {
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshVertices,
} from '../index.js';
import { standard3dBrowserPlugin } from '../plugins/standard-3d-browser.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

function makeHalfAlphaRgba(width: number, height: number): Uint8Array {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const opaque = x < width / 2;
      data[idx] = 80;
      data[idx + 1] = 180;
      data[idx + 2] = 60;
      data[idx + 3] = opaque ? 255 : 0;
    }
  }
  return data;
}

function makeHorizontalQuadGeometry(size: number) {
  const h = size * 0.5;
  return {
    vertices: packKernelMeshVertices(
      [-h, 0, -h, h, 0, -h, h, 0, h, -h, 0, h],
      [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0],
      [0, 0, 1, 0, 1, 1, 0, 1],
    ),
    indices: new Uint16Array([0, 2, 1, 0, 3, 2]),
  };
}

function makeOutwardBoxGeometry(size: number) {
  const h = size * 0.5;
  const faces: readonly {
    readonly n: readonly [number, number, number];
    readonly v: readonly (readonly [number, number, number])[];
  }[] = [
    {
      n: [0, 1, 0],
      v: [
        [-h, h, -h],
        [h, h, -h],
        [h, h, h],
        [-h, h, h],
      ],
    },
    {
      n: [0, -1, 0],
      v: [
        [-h, -h, h],
        [h, -h, h],
        [h, -h, -h],
        [-h, -h, -h],
      ],
    },
    {
      n: [1, 0, 0],
      v: [
        [h, -h, -h],
        [h, -h, h],
        [h, h, h],
        [h, h, -h],
      ],
    },
    {
      n: [-1, 0, 0],
      v: [
        [-h, -h, h],
        [-h, -h, -h],
        [-h, h, -h],
        [-h, h, h],
      ],
    },
    {
      n: [0, 0, 1],
      v: [
        [-h, -h, h],
        [h, -h, h],
        [h, h, h],
        [-h, h, h],
      ],
    },
    {
      n: [0, 0, -1],
      v: [
        [h, -h, -h],
        [-h, -h, -h],
        [-h, h, -h],
        [h, h, -h],
      ],
    },
  ];
  const pos: number[] = [];
  const norm: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  for (const [f, face] of faces.entries()) {
    const base = f * 4;
    for (const p of face.v) {
      pos.push(p[0], p[1], p[2]);
      norm.push(face.n[0], face.n[1], face.n[2]);
    }
    uv.push(0, 0, 1, 0, 1, 1, 0, 1);
    idx.push(base, base + 2, base + 1, base, base + 3, base + 2);
  }
  return {
    vertices: packKernelMeshVertices(pos, norm, uv),
    indices: new Uint16Array(idx),
  };
}

function makeTranslationMat(x: number, y: number, z: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
}

function sampleLuma(pixels: Uint8Array, width: number, x: number, y: number): number {
  const idx = (y * width + x) * 4;
  return (
    ((pixels[idx] ?? 0) * 0.2126 +
      (pixels[idx + 1] ?? 0) * 0.7152 +
      (pixels[idx + 2] ?? 0) * 0.0722) /
    255
  );
}

describe('Wave E instanced shadowAlphaMode:texture CSM shadows', { timeout: 120_000 }, () => {
  it.skipIf(process.env.FORGEAX_SKIP_DAWN === '1')(
    'renders valid CSM shadows for both opaque and instanced texture-masked foliage without collapsing the shadow map',
    async () => {
      const deviceErrors: string[] = [];
      const kernel = await createOwnedHeadlessKernel();
      const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
      const renderer = KernelStandardSceneRenderer.create(kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
      try {
        const size = 128;
        const camPos: [number, number, number] = [0, 16, 0];
        const view = new Float32Array(16);
        const proj = new Float32Array(16);
        const vp = new Float32Array(16);
        kernelMat4LookAt(view, camPos, [0, 0, 0], [0, 0, -1]);
        kernelMat4Perspective(proj, Math.PI / 3, 1, 0.1, 200);
        kernelMat4Multiply(vp, proj, view);

        renderer.ensureMesh({ key: 'ground', ...makeHorizontalQuadGeometry(40) }).unwrap();
        renderer.ensureMesh({ key: 'box', ...makeOutwardBoxGeometry(2) }).unwrap();
        renderer.ensureMesh({ key: 'leaf-quad', ...makeHorizontalQuadGeometry(2) }).unwrap();

        renderer
          .ensureTexture({
            key: 'half-alpha',
            width: 4,
            height: 4,
            format: 'rgba8unorm-srgb',
            data: makeHalfAlphaRgba(4, 4),
          })
          .unwrap();

        renderer
          .ensureMaterial({
            key: 'ground-mat',
            baseColor: [0.8, 0.8, 0.8, 1],
            roughness: 0.9,
            metallic: 0,
          })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'opaque-mat',
            baseColor: [0.5, 0.5, 0.5, 1],
            roughness: 0.8,
            metallic: 0,
          })
          .unwrap();
        // Wave E Tier-1 two-sided-foliage with shadowAlphaMode:'texture' and baseColor.a < alphaCutoff
        // so texture alpha alone determines shadow masking.
        renderer
          .ensureMaterial({
            key: 'foliage-tex-shadow',
            shadingModel: 'two-sided-foliage',
            twoSidedFoliage: true,
            alphaMode: 'mask',
            alphaCutoff: 0.42,
            shadowAlphaMode: 'texture',
            cullMode: 'none',
            doubleSided: true,
            baseColor: [0.35, 0.55, 0.25, 0.15],
            baseColorTextureKey: 'half-alpha',
            roughness: 0.75,
            metallic: 0,
          })
          .unwrap();

        // Build an instanced cluster of outward-normal boxes on the far side (y=2, z=-5)
        // plus an instanced half-alpha quad pair at (x=0, y=2, z=3) so we verify both:
        // 1) Varied-normal instanced foliage does not explode vertices and collapse CSM depth;
        // 2) Texture-alpha masking discards alpha=0 texels and casts shadows from alpha=1 texels.
        const foliageObjects = [];
        for (let i = 0; i < 16; i++) {
          const ix = -6 + (i % 4) * 1.4;
          const iz = -6 + Math.floor(i / 4) * 0.8;
          foliageObjects.push({
            entityId: 200 + i,
            meshKey: 'box',
            materialKey: 'foliage-tex-shadow',
            worldMatrix: makeTranslationMat(ix, 2, iz),
            castShadow: true,
            receiveShadow: true,
          });
        }

        const frameInput = {
          width: size,
          height: size,
          camera: {
            viewProj: vp,
            view,
            proj,
            position: camPos,
            near: 0.1,
            far: 200,
            tonemap: 'none' as const,
            exposure: 1,
          },
          ambientColor: [0, 0, 0] as const,
          skylight: {
            skyColor: [0, 0, 0] as const,
            groundColor: [0, 0, 0] as const,
            intensity: 0,
          },
          lights: [
            {
              id: 1,
              kind: 'directional' as const,
              direction: [-0.6, -0.8, 0] as const,
              color: [1, 1, 1] as const,
              intensity: 2.5,
              castShadow: true,
              cascadeCount: 3,
              shadowDistance: 40,
            },
          ],
          objects: [
            {
              entityId: 1,
              meshKey: 'ground',
              materialKey: 'ground-mat',
              worldMatrix: makeTranslationMat(0, 0, 0),
              castShadow: false,
              receiveShadow: true,
            },
            // Regular opaque caster at (3, 2, 0) -> casts shadow onto ground around (1.5, 0, 0).
            {
              entityId: 2,
              meshKey: 'box',
              materialKey: 'opaque-mat',
              worldMatrix: makeTranslationMat(3, 2, 0),
              castShadow: true,
              receiveShadow: true,
            },
            // Foliage alpha-masked quad at (3, 2, 4) -> opaque half x in [2..3] casts onto [0.5..1.5],
            // transparent half x in [3..4] maps onto [1.5..2.5] and must stay lit.
            {
              entityId: 3,
              meshKey: 'leaf-quad',
              materialKey: 'foliage-tex-shadow',
              worldMatrix: makeTranslationMat(3, 2, 4),
              castShadow: true,
              receiveShadow: true,
            },
            ...foliageObjects,
          ],
        };

        for (let f = 0; f < 2; f++) {
          renderer.renderFrame(frameInput).unwrap();
        }
        renderer.renderFrame({ ...frameInput, readbackTicketId: 7901 }).unwrap();
        const { pixels } = (await kernel.readbackTicket(7901)).unwrap();

        const worldToPx = (wx: number, wz: number): [number, number] => {
          const halfSpan = 16 * Math.tan(Math.PI / 6);
          const px = Math.round(((wx + halfSpan) / (2 * halfSpan)) * (size - 1));
          const py = Math.round(((wz + halfSpan) / (2 * halfSpan)) * (size - 1));
          return [px, py];
        };

        const openLit = sampleLuma(pixels, size, ...worldToPx(-6, 5));
        const opaqueShadow = sampleLuma(pixels, size, ...worldToPx(1.2, 0));
        const foliageOpaqueHalfShadow = sampleLuma(pixels, size, ...worldToPx(1.0, 4));
        const foliageAlphaHalfLit = sampleLuma(pixels, size, ...worldToPx(2.0, 4));

        expect(deviceErrors).toEqual([]);
        expect(openLit).toBeGreaterThan(0.35);
        expect(opaqueShadow).toBeLessThan(0.05);
        expect(foliageOpaqueHalfShadow).toBeLessThan(0.05);
        expect(foliageAlphaHalfLit).toBeGreaterThan(0.35);
      } finally {
        unsub();
        renderer.dispose();
        kernel.dispose();
      }
    },
  );
});
