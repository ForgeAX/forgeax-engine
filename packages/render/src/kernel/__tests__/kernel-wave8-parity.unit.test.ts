import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import {
  buildMeshAttributeMapForUvSets,
  createPrimitiveMesh,
  deriveVertexLayoutProjection,
  unpackInterleavedVertexAttributes,
} from '@forgeax/engine-geometry';
import {
  createNativeRenderKernel,
  isNativeRenderKernelAvailable,
} from '@forgeax/engine-render-kernel/native';
import { Transform } from '@forgeax/engine-scene';
import type {
  AssetHandle,
  FontAsset,
  MaterialAsset,
  MeshAsset,
  TextureAsset,
} from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { Camera, orthographic, perspective, TONEMAP_NONE } from '../../components/camera';
import { GlyphText } from '../../components/glyph-text';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import { PointLight } from '../../components/point-light';
import { Materials } from '../../materials';
import { CanvasTexture } from '../../textures/canvas-texture';
import { createKernelRenderHost } from '../kernel-render-host';

const REPO_ROOT = resolve(__dirname, '../../../../..');
const ANIMATE_SHADER_WGSL = readFileSync(
  resolve(REPO_ROOT, 'apps/bevy/animate-shader/src/animate-shader.wgsl'),
  'utf8',
);

function createNonIndexedLineQuad(): MeshAsset {
  const layout = deriveVertexLayoutProjection(buildMeshAttributeMapForUvSets(1));
  const stride = layout.arrayStride / Float32Array.BYTES_PER_ELEMENT;
  const pts: readonly (readonly [number, number, number])[] = [
    [-0.8, 0.0, 0.0],
    [0.8, 0.0, 0.0],
    [0.0, -0.8, 0.0],
    [0.0, 0.8, 0.0],
  ];
  const vertices = new Float32Array(pts.length * stride);
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (p === undefined) continue;
    vertices[i * stride] = p[0];
    vertices[i * stride + 1] = p[1];
    vertices[i * stride + 2] = p[2];
  }
  const attributes = unpackInterleavedVertexAttributes(vertices, layout);
  if (attributes === undefined) throw new Error('line attributes failed');
  return {
    kind: 'mesh',
    vertices,
    attributes,
    submeshes: [
      {
        indexOffset: 0,
        indexCount: 0,
        vertexCount: pts.length,
        topology: 'line-list',
        materialSlot: 0,
      },
    ],
    materialSlots: [{ slotName: 'Default' }],
  };
}

function createSolidTexture(r: number, g: number, b: number, a = 255): TextureAsset {
  const data = new Uint8Array(16 * 16 * 4);
  for (let i = 0; i < 16 * 16; i++) {
    data[i * 4] = r;
    data[i * 4 + 1] = g;
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = a;
  }
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: 16, height: 16 } },
    format: 'rgba8unorm',
    data,
    colorSpace: 'linear',
    mips: { kind: 'none' },
  };
}

function createFakeCanvas(width: number, height: number, fill: [number, number, number, number]) {
  const buf = new Uint8ClampedArray(width * height * 4);
  const paint = (rgba: [number, number, number, number]) => {
    for (let i = 0; i < width * height; i++) {
      buf[i * 4] = rgba[0];
      buf[i * 4 + 1] = rgba[1];
      buf[i * 4 + 2] = rgba[2];
      buf[i * 4 + 3] = rgba[3];
    }
  };
  paint(fill);
  const canvas = {
    width,
    height,
    getContext: (kind: string) =>
      kind === '2d'
        ? {
            getImageData: () => ({ data: buf, width, height }),
          }
        : null,
  } as unknown as HTMLCanvasElement;
  return { canvas, paint };
}

function sampleRgba(pixels: Uint8Array, width: number, x: number, y: number) {
  const i = (y * width + x) * 4;
  return [pixels[i] ?? 0, pixels[i + 1] ?? 0, pixels[i + 2] ?? 0, pixels[i + 3] ?? 0] as const;
}

describe.skipIf(!isNativeRenderKernelAvailable())(
  'Wave 8 KernelRenderHost parity (Lines, SpriteLit, GlyphText MSDF, CanvasTexture, Custom WGSL)',
  () => {
    it('renders non-indexed line-list meshes on Metal GPU', async () => {
      const kernel = createNativeRenderKernel({ width: 128, height: 128 }).unwrap();
      const host = createKernelRenderHost(kernel, { headless: true }).unwrap();
      try {
        const assets = new AssetRegistry();
        const world = new World({ assets });
        const lineMesh = assets.create(createNonIndexedLineQuad()).unwrap();
        const greenMat = assets.create(Materials.unlit([0, 1, 0, 1])).unwrap();
        world
          .spawn(
            {
              component: Transform,
              data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
            },
            { component: MeshFilter, data: { assetHandle: lineMesh } },
            { component: MeshRenderer, data: { materials: [greenMat] } },
          )
          .unwrap();
        world
          .spawn(
            {
              component: Transform,
              data: { pos: [0, 0, 3], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
            },
            {
              component: Camera,
              data: {
                ...orthographic({
                  left: -1.2,
                  right: 1.2,
                  bottom: -1.2,
                  top: 1.2,
                  near: 0.1,
                  far: 10,
                }),
                tonemap: TONEMAP_NONE,
              },
            },
          )
          .unwrap();
        expect(host.renderWorld(world, { width: 128, height: 128, readbackTicketId: 801 }).ok).toBe(
          true,
        );
        const px = (await host.readbackTicket(801)).unwrap().pixels;
        let greenCount = 0;
        for (let i = 0; i < px.length; i += 4) {
          if ((px[i + 1] ?? 0) > 180 && (px[i] ?? 0) < 40) greenCount++;
        }
        expect(greenCount).toBeGreaterThan(80);
      } finally {
        host.dispose();
        kernel.dispose();
      }
    });

    it('renders forgeax::sprite-lit with PointLight attenuation on the sprite plane', async () => {
      const kernel = createNativeRenderKernel({ width: 128, height: 128 }).unwrap();
      const host = createKernelRenderHost(kernel, { headless: true }).unwrap();
      try {
        const assets = new AssetRegistry();
        const world = new World({ assets });
        const quad = assets.create(createPrimitiveMesh('quad').unwrap()).unwrap();
        const whiteTex = assets.create(createSolidTexture(255, 255, 255, 255)).unwrap();
        const spriteLitMat = assets
          .create({
            kind: 'material',
            passes: [
              {
                name: 'Forward',
                program: { module: 'forgeax::sprite-lit' },
                renderState: { queue: 3000 },
              },
            ],
            values: {
              colorTint: [1, 1, 1, 1],
              baseColorTexture: whiteTex,
              region: [0, 0, 1, 1],
              pivotAndSize: [0.5, 0.5, 2, 2],
            },
          } as unknown as MaterialAsset)
          .unwrap();
        world
          .spawn(
            {
              component: Transform,
              data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [2, 2, 1] },
            },
            { component: MeshFilter, data: { assetHandle: quad } },
            { component: MeshRenderer, data: { materials: [spriteLitMat] } },
          )
          .unwrap();
        world
          .spawn(
            {
              component: Transform,
              data: { pos: [0, 0, 0.05], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
            },
            { component: PointLight, data: { color: [1, 0.9, 0.7], intensity: 1.5, range: 0.7 } },
          )
          .unwrap();
        world
          .spawn(
            {
              component: Transform,
              data: { pos: [0, 0, 3], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
            },
            {
              component: Camera,
              data: {
                ...orthographic({
                  left: -1.0,
                  right: 1.0,
                  bottom: -1.0,
                  top: 1.0,
                  near: 0.1,
                  far: 10,
                }),
                tonemap: TONEMAP_NONE,
              },
            },
          )
          .unwrap();
        expect(host.renderWorld(world, { width: 128, height: 128, readbackTicketId: 802 }).ok).toBe(
          true,
        );
        const px = (await host.readbackTicket(802)).unwrap().pixels;
        const center = sampleRgba(px, 128, 64, 64);
        const corner = sampleRgba(px, 128, 6, 6);
        expect(center[0]).toBeGreaterThan(180);
        expect(corner[0]).toBeLessThan(30);
      } finally {
        host.dispose();
        kernel.dispose();
      }
    });

    it('renders GlyphText MSDF labels and reacts to color edits on Metal GPU', async () => {
      const kernel = createNativeRenderKernel({ width: 128, height: 128 }).unwrap();
      const host = createKernelRenderHost(kernel, { headless: true }).unwrap();
      try {
        const baseAssets = new AssetRegistry();
        // Solid 0.9 MSDF atlas ensures sd = 0.9 > 0.5 -> full glyph coverage across the quad.
        const atlas = baseAssets.create(createSolidTexture(230, 230, 230, 255)).unwrap();
        const fontHandle = 990101 as unknown as AssetHandle<'font'>;
        const fontAsset: FontAsset = {
          kind: 'font',
          atlas: atlas as unknown as AssetHandle<'texture'>,
          sampler: 1 as unknown as AssetHandle<'sampler'>,
          common: {
            lineHeight: 32,
            base: 24,
            distanceRange: 4,
            pxRange: 4,
            atlasWidth: 16,
            atlasHeight: 16,
          },
          glyphs: {
            65: {
              advance: 16,
              bearingX: 0,
              bearingY: 0,
              size: { w: 16, h: 16 },
              region: { x: 0, y: 0, w: 16, h: 16 },
            },
          },
        };
        const assets = new Proxy(baseAssets, {
          get(target, prop, receiver) {
            if (prop === 'validate' || prop === 'retain' || prop === 'release') {
              return (h: AssetHandle) =>
                Number(h) === Number(fontHandle)
                  ? { ok: true as const, value: undefined, unwrap: () => undefined }
                  : (target[prop] as (x: AssetHandle) => unknown)(h);
            }
            if (prop === 'revision') {
              return (h: AssetHandle) =>
                Number(h) === Number(fontHandle)
                  ? { ok: true as const, value: 1 }
                  : target.revision(h);
            }
            if (prop === 'snapshot') {
              return (h: AssetHandle) =>
                Number(h) === Number(fontHandle)
                  ? {
                      ok: true as const,
                      value: {
                        read: () => ({ ok: true as const, value: fontAsset }),
                        dispose: () => {},
                      },
                    }
                  : target.snapshot(h);
            }
            const v = Reflect.get(target, prop, receiver);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        });
        const world = new World({ assets });
        const label = world
          .spawn(
            {
              component: Transform,
              data: { pos: [-0.4, -0.4, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
            },
            {
              component: GlyphText,
              data: {
                fontHandle,
                text: 'AA',
                fontSize: 1.6,
                worldOriented: true,
                color: [1, 0.2, 0.1, 1],
              },
            },
          )
          .unwrap();
        world
          .spawn(
            {
              component: Transform,
              data: { pos: [0, 0, 3], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
            },
            {
              component: Camera,
              data: {
                ...perspective({ fov: Math.PI / 4, aspect: 1, near: 0.1, far: 20 }),
                tonemap: TONEMAP_NONE,
              },
            },
          )
          .unwrap();

        expect(host.renderWorld(world, { width: 128, height: 128, readbackTicketId: 803 }).ok).toBe(
          true,
        );
        const px1 = (await host.readbackTicket(803)).unwrap().pixels;
        let redPixels = 0;
        for (let i = 0; i < px1.length; i += 4) {
          if ((px1[i] ?? 0) > 180 && (px1[i + 2] ?? 0) < 100) redPixels++;
        }
        expect(redPixels).toBeGreaterThan(200);

        world.set(label, GlyphText, { color: [0.1, 0.2, 1.0, 1] }).unwrap();
        expect(host.renderWorld(world, { width: 128, height: 128, readbackTicketId: 804 }).ok).toBe(
          true,
        );
        const px2 = (await host.readbackTicket(804)).unwrap().pixels;
        let bluePixels = 0;
        for (let i = 0; i < px2.length; i += 4) {
          if ((px2[i + 2] ?? 0) > 180 && (px2[i] ?? 0) < 100) bluePixels++;
        }
        expect(bluePixels).toBeGreaterThan(200);
      } finally {
        host.dispose();
        kernel.dispose();
      }
    });

    it('tracks CanvasTexture dynamic source updates across frames on Metal GPU', async () => {
      const kernel = createNativeRenderKernel({ width: 128, height: 128 }).unwrap();
      const host = createKernelRenderHost(kernel, { headless: true }).unwrap();
      const fake = createFakeCanvas(16, 16, [240, 20, 20, 255]);
      const canvasTex = new CanvasTexture(fake.canvas, { flipY: false });
      try {
        const assets = new AssetRegistry();
        const world = new World({ assets });
        const quad = assets.create(createPrimitiveMesh('quad').unwrap()).unwrap();
        const mat = assets
          .create(Materials.unlit([1, 1, 1, 1], { baseColorTexture: { source: canvasTex.source } }))
          .unwrap();
        world
          .spawn(
            {
              component: Transform,
              data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [2, 2, 1] },
            },
            { component: MeshFilter, data: { assetHandle: quad } },
            { component: MeshRenderer, data: { materials: [mat] } },
          )
          .unwrap();
        world
          .spawn(
            {
              component: Transform,
              data: { pos: [0, 0, 3], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
            },
            {
              component: Camera,
              data: {
                ...orthographic({ left: -1, right: 1, bottom: -1, top: 1, near: 0.1, far: 10 }),
                tonemap: TONEMAP_NONE,
              },
            },
          )
          .unwrap();

        expect(host.renderWorld(world, { width: 128, height: 128, readbackTicketId: 805 }).ok).toBe(
          true,
        );
        const pxRed = (await host.readbackTicket(805)).unwrap().pixels;
        const cRed = sampleRgba(pxRed, 128, 64, 64);
        expect(cRed[0]).toBeGreaterThan(180);
        expect(cRed[2]).toBeLessThan(60);

        fake.paint([20, 40, 240, 255]);
        canvasTex.update();
        expect(host.renderWorld(world, { width: 128, height: 128, readbackTicketId: 806 }).ok).toBe(
          true,
        );
        const pxBlue = (await host.readbackTicket(806)).unwrap().pixels;
        const cBlue = sampleRgba(pxBlue, 128, 64, 64);
        expect(cBlue[2]).toBeGreaterThan(180);
        expect(cBlue[0]).toBeLessThan(60);
      } finally {
        canvasTex.dispose();
        host.dispose();
        kernel.dispose();
      }
    });

    it('compiles and renders legacy custom WGSL materials (bevy::animate_shader) on Metal GPU', async () => {
      const kernel = createNativeRenderKernel({ width: 128, height: 128 }).unwrap();
      const host = createKernelRenderHost(kernel, { headless: true }).unwrap();
      try {
        const baseRegistry = new AssetRegistry();
        const registryWithShaders = new Proxy(baseRegistry, {
          get(target, prop, receiver) {
            if (prop === 'shaderRegistry') {
              return {
                shaderTemplateSources: () => ({
                  'bevy::animate_shader': ANIMATE_SHADER_WGSL,
                }),
              };
            }
            const v = Reflect.get(target, prop, receiver);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        });
        const world = new World({ assets: registryWithShaders });
        const quad = baseRegistry.create(createPrimitiveMesh('quad').unwrap()).unwrap();
        const matHandle = baseRegistry
          .create({
            kind: 'material',
            passes: [{ name: 'Forward', program: { module: 'bevy::animate_shader' } }],
            parameters: [{ name: 'time', type: 'f32' }],
            values: { time: 0.2 },
          } as unknown as MaterialAsset)
          .unwrap();
        world
          .spawn(
            {
              component: Transform,
              data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [2, 2, 1] },
            },
            { component: MeshFilter, data: { assetHandle: quad } },
            { component: MeshRenderer, data: { materials: [matHandle] } },
          )
          .unwrap();
        world
          .spawn(
            {
              component: Transform,
              data: { pos: [0, 0, 3], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
            },
            {
              component: Camera,
              data: {
                ...orthographic({ left: -1, right: 1, bottom: -1, top: 1, near: 0.1, far: 10 }),
                tonemap: TONEMAP_NONE,
              },
            },
          )
          .unwrap();

        expect(host.renderWorld(world, { width: 128, height: 128, readbackTicketId: 807 }).ok).toBe(
          true,
        );
        const pxA = (await host.readbackTicket(807)).unwrap().pixels;
        const cA = sampleRgba(pxA, 128, 64, 64);
        expect(cA[0] + cA[1] + cA[2]).toBeGreaterThan(100);

        baseRegistry
          .replace(matHandle, {
            kind: 'material',
            passes: [{ name: 'Forward', program: { module: 'bevy::animate_shader' } }],
            parameters: [{ name: 'time', type: 'f32' }],
            values: { time: 1.5 },
          } as unknown as MaterialAsset)
          .unwrap();
        expect(host.renderWorld(world, { width: 128, height: 128, readbackTicketId: 808 }).ok).toBe(
          true,
        );
        const pxB = (await host.readbackTicket(808)).unwrap().pixels;
        const cB = sampleRgba(pxB, 128, 64, 64);
        const delta = Math.abs(cA[0] - cB[0]) + Math.abs(cA[1] - cB[1]) + Math.abs(cA[2] - cB[2]);
        expect(delta).toBeGreaterThan(15);
      } finally {
        host.dispose();
        kernel.dispose();
      }
    });
  },
);
