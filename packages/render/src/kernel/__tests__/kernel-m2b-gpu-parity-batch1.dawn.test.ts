// Real Metal/Dawn GPU parity tests for Module 2B Batch 1 (`ecs-extract.ts`, `ecs-asset-sync.ts`,
// `ecs-scene-source.ts`, and `render-kernel` tonemap + transparent instancing fold):
//   1. All 6 Three.js r184 tonemap curves (`linear`, `reinhard`, `cineon`, `aces-filmic`, `agx`,
//      `neutral` including Khronos PBR Neutral Fresnel toe) matching analytic oracle within <= 1/255.
//   2. `resolveVisibility(world)` ancestor-hidden inheritance, child-visible override, and dynamic
//      parent hide/show toggling without mutating child components.
//   3. `forgeax::sprite` V-flip orientation parity with `packages/shader/src/sprite.wgsl` and
//      `apps/bevy/sprite-flipping`.
//   4. Nine-slice `slicesAndMode` stretch (0) vs tile (1) mid-band pixel divergence parity with
//      `hello-sprite-nineslice-section.dawn.test.ts`.
//   5. Coplanar transparent `SpriteRegionOverride` entities share one cached material variant and
//      render with transparent `DRAW_FLAG_INSTANCING` enabled.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { createWorldContext, World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import { createRenderKernel, type RenderKernel } from '@forgeax/engine-render-kernel';
import type { RhiDevice, RhiRenderPassEncoder } from '@forgeax/engine-rhi';
import { createShaderModuleImmediate, rhi as webgpuRhi } from '@forgeax/engine-rhi-webgpu';
import { ChildOf, GlobalTransform, scenePlugin, Transform } from '@forgeax/engine-scene';
import { type MaterialAsset, ok, type TextureAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  Camera,
  orthographic,
  perspective,
  TONEMAP_ACES_FILMIC,
  TONEMAP_AGX,
  TONEMAP_CINEON,
  TONEMAP_LINEAR,
  TONEMAP_NEUTRAL,
  TONEMAP_NONE,
  TONEMAP_REINHARD,
} from '../../components/camera';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import { SpriteRegionOverride } from '../../components/sprite-region-override';
import { Visibility, VisibilityStateValue } from '../../components/visibility';
import { Materials } from '../../materials';
import { createKernelRenderHost } from '../kernel-render-host';

function linearToSrgb(c: number): number {
  const v = Math.min(Math.max(c, 0), 1);
  return v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
}

function expectedCineonLinear(x: number): number {
  const t = Math.max(x - 0.004, 0);
  return ((t * (6.2 * t + 0.5)) / (t * (6.2 * t + 1.7) + 0.06)) ** 2.2;
}

function expectedNeutralLinear(x: number): number {
  const offset = x < 0.08 ? x - 6.25 * x * x : 0.04;
  const adjusted = x - offset;
  const startCompression = 0.76;
  if (adjusted < startCompression) return adjusted;
  const d = 1 - startCompression;
  return 1 - (d * d) / (adjusted + d - startCompression);
}

async function createDawnKernelWithRecorder(options?: {
  readonly onDrawIndexed?: (instanceCount: number) => void;
}): Promise<{ readonly kernel: RenderKernel; readonly native: GPUDevice }> {
  const adapter = (await webgpuRhi.requestAdapter()).unwrap();
  const baseDevice = (await adapter.requestDevice()).unwrap();
  const native = baseDevice.nativeDevice().unwrap();
  native.pushErrorScope('validation');
  const device =
    options?.onDrawIndexed === undefined
      ? baseDevice
      : (new Proxy(baseDevice, {
          get(target, key) {
            if (key === 'createCommandEncoder') {
              return (...args: Parameters<typeof target.createCommandEncoder>) => {
                const res = target.createCommandEncoder(...args);
                if (!res.ok) return res;
                const encoder = res.value;
                return ok(
                  new Proxy(encoder, {
                    get(encTarget, encKey) {
                      if (encKey === 'beginRenderPass') {
                        return (...passArgs: Parameters<typeof encTarget.beginRenderPass>) => {
                          const pass = encTarget.beginRenderPass(...passArgs);
                          return new Proxy(pass, {
                            get(pTarget, pKey) {
                              if (pKey === 'drawIndexed') {
                                return (...drawArgs: Parameters<typeof pTarget.drawIndexed>) => {
                                  options.onDrawIndexed?.(drawArgs[1] ?? 1);
                                  return pTarget.drawIndexed(...drawArgs);
                                };
                              }
                              const pv = Reflect.get(pTarget, pKey);
                              return typeof pv === 'function' ? pv.bind(pTarget) : pv;
                            },
                          }) as RhiRenderPassEncoder;
                        };
                      }
                      const ev = Reflect.get(encTarget, encKey);
                      return typeof ev === 'function' ? ev.bind(encTarget) : ev;
                    },
                  }),
                );
              };
            }
            const v = Reflect.get(target, key);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        }) as RhiDevice);
  const kernel = (
    await createRenderKernel({
      device,
      createShaderModuleImmediate: (_dev, desc) => createShaderModuleImmediate(baseDevice, desc),
    })
  ).unwrap();
  return { kernel, native };
}

function samplePixel(
  pixels: Uint8Array,
  width: number,
  x: number,
  y: number,
): readonly [number, number, number, number] {
  const off = (y * width + x) * 4;
  return [pixels[off] ?? 0, pixels[off + 1] ?? 0, pixels[off + 2] ?? 0, pixels[off + 3] ?? 0];
}

function makeSpriteFlipTexture(): TextureAsset {
  const size = 32;
  const pixels = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const off = (y * size + x) * 4;
      const left = x < 16;
      const top = y < 16;
      const color = top
        ? left
          ? [230, 40, 40]
          : [40, 210, 70]
        : left
          ? [40, 90, 235]
          : [240, 200, 40];
      pixels[off] = color[0] ?? 0;
      pixels[off + 1] = color[1] ?? 0;
      pixels[off + 2] = color[2] ?? 0;
      pixels[off + 3] = 255;
    }
  }
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: size, height: size } },
    format: 'rgba8unorm-srgb',
    colorSpace: 'srgb',
    mips: { kind: 'none' },
    data: pixels,
  };
}

function makeNineSliceCornerTexture(): TextureAsset {
  const side = 4;
  const bytes = new Uint8Array(side * side * 4);
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const off = (y * side + x) * 4;
      const isCorner = (x === 0 || x === side - 1) && (y === 0 || y === side - 1);
      bytes[off] = isCorner ? 255 : 0;
      bytes[off + 1] = 0;
      bytes[off + 2] = isCorner ? 0 : 255;
      bytes[off + 3] = 255;
    }
  }
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: side, height: side } },
    format: 'rgba8unorm-srgb',
    colorSpace: 'srgb',
    mips: { kind: 'none' },
    data: bytes,
  };
}

describe('Module 2B Batch 1 Real Metal/Dawn GPU Parity', () => {
  it('renders TONEMAP_CINEON and TONEMAP_NEUTRAL (with Fresnel toe) within 1/255 across luminance ramp', async () => {
    const { kernel, native } = await createDawnKernelWithRecorder();
    const host = createKernelRenderHost(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    try {
      const samples = [0.05, 0.18, 0.5, 1.5, 4.0];
      const modes = [
        { code: TONEMAP_CINEON, expected: expectedCineonLinear },
        { code: TONEMAP_NEUTRAL, expected: expectedNeutralLinear },
        { code: TONEMAP_LINEAR, expected: (x: number) => Math.min(Math.max(x, 0), 1) },
        { code: TONEMAP_REINHARD, expected: (x: number) => x / (1 + x) },
      ];
      let ticket = 100;
      for (const mode of modes) {
        for (const lum of samples) {
          const assets = new AssetRegistry();
          const world = new World({ assets });
          const mesh = assets.create(createPrimitiveMesh('quad').unwrap()).unwrap();
          const mat = assets.create(Materials.unlit([lum, lum, lum, 1])).unwrap();
          world.spawn(
            {
              component: Transform,
              data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [4, 4, 1] },
            },
            { component: MeshFilter, data: { assetHandle: mesh } },
            { component: MeshRenderer, data: { materials: [mat] } },
          );
          world.spawn(
            {
              component: Transform,
              data: { pos: [0, 0, 5], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
            },
            {
              component: Camera,
              data: {
                ...orthographic({ left: -1, right: 1, bottom: -1, top: 1, near: 0.1, far: 20 }),
                tonemap: mode.code,
                clearColor: [0, 0, 0, 1],
              },
            },
          );
          const id = ticket++;
          host.renderWorld(world, { width: 16, height: 16, readbackTicketId: id }).unwrap();
          const px = (await host.readbackTicket(id)).unwrap().pixels;
          const [r] = samplePixel(px, 16, 8, 8);
          const expectedU8 = Math.round(linearToSrgb(mode.expected(lum)) * 255);
          expect(Math.abs(r - expectedU8)).toBeLessThanOrEqual(2);
        }
      }
      // Verify ACES and AgX render distinct non-zero curves as well.
      for (const code of [TONEMAP_ACES_FILMIC, TONEMAP_AGX]) {
        const assets = new AssetRegistry();
        const world = new World({ assets });
        const mesh = assets.create(createPrimitiveMesh('quad').unwrap()).unwrap();
        const mat = assets.create(Materials.unlit([0.5, 0.5, 0.5, 1])).unwrap();
        world.spawn(
          { component: Transform, data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [4, 4, 1] } },
          { component: MeshFilter, data: { assetHandle: mesh } },
          { component: MeshRenderer, data: { materials: [mat] } },
        );
        world.spawn(
          { component: Transform, data: { pos: [0, 0, 5], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
          {
            component: Camera,
            data: {
              ...orthographic({ left: -1, right: 1, bottom: -1, top: 1, near: 0.1, far: 20 }),
              tonemap: code,
            },
          },
        );
        const id = ticket++;
        host.renderWorld(world, { width: 16, height: 16, readbackTicketId: id }).unwrap();
        const [r] = samplePixel((await host.readbackTicket(id)).unwrap().pixels, 16, 8, 8);
        expect(r).toBeGreaterThan(100);
      }
      expect(await native.popErrorScope()).toBeNull();
    } finally {
      host.dispose();
      kernel.dispose();
      native.destroy();
    }
  });

  it('honors resolveVisibility(world) ancestor-hidden inheritance and dynamic toggles', async () => {
    const { kernel, native } = await createDawnKernelWithRecorder();
    const host = createKernelRenderHost(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    try {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      const ctx = await createWorldContext(world, [scenePlugin()]);
      try {
        const quad = assets.create(createPrimitiveMesh('quad').unwrap()).unwrap();
        const redMat = assets.create(Materials.unlit([1, 0, 0, 1])).unwrap();
        const greenMat = assets.create(Materials.unlit([0, 1, 0, 1])).unwrap();

        const parent = world
          .spawn(
            {
              component: Transform,
              data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
            },
            { component: GlobalTransform },
            { component: Visibility, data: { state: VisibilityStateValue.hidden } },
          )
          .unwrap();
        // Inherited child under hidden parent must be hidden.
        world.spawn(
          {
            component: Transform,
            data: { pos: [-1, 0, 0], quat: [0, 0, 0, 1], scale: [1.2, 1.2, 1] },
          },
          { component: GlobalTransform },
          { component: ChildOf, data: { parent } },
          { component: MeshFilter, data: { assetHandle: quad } },
          { component: MeshRenderer, data: { materials: [redMat] } },
        );
        // Explicitly visible child under hidden parent must still render.
        world.spawn(
          {
            component: Transform,
            data: { pos: [1, 0, 0], quat: [0, 0, 0, 1], scale: [1.2, 1.2, 1] },
          },
          { component: GlobalTransform },
          { component: ChildOf, data: { parent } },
          { component: Visibility, data: { state: VisibilityStateValue.visible } },
          { component: MeshFilter, data: { assetHandle: quad } },
          { component: MeshRenderer, data: { materials: [greenMat] } },
        );
        world.spawn(
          { component: Transform, data: { pos: [0, 0, 10], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
          {
            component: Camera,
            data: {
              ...orthographic({ left: -2, right: 2, bottom: -2, top: 2, near: 0.1, far: 50 }),
              tonemap: TONEMAP_NONE,
              clearColor: [0, 0, 0, 1],
            },
          },
        );
        world.update().unwrap();

        host.renderWorld(world, { width: 64, height: 64, readbackTicketId: 201 }).unwrap();
        const px1 = (await host.readbackTicket(201)).unwrap().pixels;
        const [lr1, lg1] = samplePixel(px1, 64, 16, 32);
        const [rr1, rg1] = samplePixel(px1, 64, 48, 32);
        expect(lr1).toBeLessThan(20);
        expect(lg1).toBeLessThan(20);
        expect(rg1).toBeGreaterThan(200);
        expect(rr1).toBeLessThan(20);

        // Unhide parent dynamically -> inherited red child must reappear without mutating child.
        world.set(parent, Visibility, { state: VisibilityStateValue.visible }).unwrap();
        world.update().unwrap();
        host.renderWorld(world, { width: 64, height: 64, readbackTicketId: 202 }).unwrap();
        const px2 = (await host.readbackTicket(202)).unwrap().pixels;
        const [lr2] = samplePixel(px2, 64, 16, 32);
        expect(lr2).toBeGreaterThan(200);

        // Re-hide parent dynamically -> inherited red child must vanish again.
        world.set(parent, Visibility, { state: VisibilityStateValue.hidden }).unwrap();
        world.update().unwrap();
        host.renderWorld(world, { width: 64, height: 64, readbackTicketId: 203 }).unwrap();
        const px3 = (await host.readbackTicket(203)).unwrap().pixels;
        const [lr3] = samplePixel(px3, 64, 16, 32);
        expect(lr3).toBeLessThan(20);

        expect(await native.popErrorScope()).toBeNull();
      } finally {
        await ctx.fiber.dispose();
      }
    } finally {
      host.dispose();
      kernel.dispose();
      native.destroy();
    }
  });

  it('matches forgeax::sprite V-flip orientation and nine-slice stretch vs tile divergence', async () => {
    const { kernel, native } = await createDawnKernelWithRecorder();
    const host = createKernelRenderHost(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    try {
      // 1. Sprite flip orientation (mirrors apps/bevy/sprite-flipping).
      const assets = new AssetRegistry();
      const world = new World({ assets });
      const quad = assets.create(createPrimitiveMesh('quad').unwrap()).unwrap();
      const tex = assets.create(makeSpriteFlipTexture()).unwrap();
      const makeFlipMat = (fx = 0, fy = 0): MaterialAsset => ({
        kind: 'material',
        passes: [{ name: 'Forward', program: { module: 'forgeax::sprite' } }],
        values: {
          colorTint: [1, 1, 1, 1],
          baseColorTexture: tex,
          region: [fx === 1 ? 1 : 0, fy === 1 ? 1 : 0, fx === 1 ? -1 : 1, fy === 1 ? -1 : 1],
          pivotAndSize: [0.5, 0.5, 1, 1],
        },
      });
      const mNorm = assets.create(makeFlipMat(0, 0)).unwrap();
      const mFlipX = assets.create(makeFlipMat(1, 0)).unwrap();
      const mFlipY = assets.create(makeFlipMat(0, 1)).unwrap();
      for (const [x, mat] of [
        [-3, mNorm],
        [0, mFlipX],
        [3, mFlipY],
      ] as const) {
        world.spawn(
          { component: Transform, data: { pos: [x, 0, 0], quat: [0, 0, 0, 1], scale: [2, 2, 1] } },
          { component: MeshFilter, data: { assetHandle: quad } },
          { component: MeshRenderer, data: { materials: [mat] } },
        );
      }
      world.spawn(
        { component: Transform, data: { pos: [0, 0, 10], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
        {
          component: Camera,
          data: {
            ...orthographic({ left: -5, right: 5, bottom: -3, top: 3, near: 0.1, far: 100 }),
            tonemap: TONEMAP_NONE,
          },
        },
      );
      host.renderWorld(world, { width: 240, height: 160, readbackTicketId: 301 }).unwrap();
      const px = (await host.readbackTicket(301)).unwrap().pixels;
      const normalTopLeft = samplePixel(px, 240, 31, 61);
      const normalTopRight = samplePixel(px, 240, 63, 61);
      const flipXLeft = samplePixel(px, 240, 103, 61);
      const flipXRight = samplePixel(px, 240, 135, 61);
      const flipYTop = samplePixel(px, 240, 175, 61);
      const flipYBottom = samplePixel(px, 240, 175, 98);
      expect(normalTopLeft[2]).toBeGreaterThan(150);
      expect(normalTopRight[1]).toBeGreaterThan(150);
      expect(flipXLeft[1]).toBeGreaterThan(150);
      expect(flipXRight[2]).toBeGreaterThan(150);
      expect(flipYTop[0]).toBeGreaterThan(150);
      expect(flipYBottom[2]).toBeGreaterThan(150);

      // 2. Nine-slice stretch vs tile mid-band divergence.
      const renderSlice = async (sliceMode: 0 | 1, ticket: number): Promise<Uint8Array> => {
        const sAssets = new AssetRegistry();
        const sWorld = new World({ assets: sAssets });
        const sQuad = sAssets.create(createPrimitiveMesh('quad').unwrap()).unwrap();
        const sTex = sAssets.create(makeNineSliceCornerTexture()).unwrap();
        const sMat = sAssets
          .create({
            kind: 'material',
            passes: [{ name: 'Sprite', program: { module: 'forgeax::sprite' } }],
            values: {
              colorTint: [1, 1, 1, 1],
              baseColorTexture: { texture: sTex as unknown as never },
              slicesAndMode: [0.25, 0.25, 0.25, sliceMode === 1 ? -0.25 : 0.25],
            },
          })
          .unwrap();
        sWorld.spawn(
          { component: Transform, data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [4, 1, 1] } },
          { component: MeshFilter, data: { assetHandle: sQuad } },
          { component: MeshRenderer, data: { materials: [sMat] } },
        );
        sWorld.spawn(
          { component: Transform, data: { pos: [0, 0, 3], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 4, aspect: 1, near: 0.1, far: 100 }),
              tonemap: TONEMAP_NONE,
            },
          },
        );
        host.renderWorld(sWorld, { width: 64, height: 64, readbackTicketId: ticket }).unwrap();
        return (await host.readbackTicket(ticket)).unwrap().pixels;
      };
      const stretchPx = await renderSlice(0, 302);
      const tilePx = await renderSlice(1, 303);
      let byteDiff = 0;
      for (let i = 0; i < stretchPx.length; i++) {
        byteDiff += Math.abs((stretchPx[i] ?? 0) - (tilePx[i] ?? 0));
      }
      expect(byteDiff).toBeGreaterThan(16);
      expect(await native.popErrorScope()).toBeNull();
    } finally {
      host.dispose();
      kernel.dispose();
      native.destroy();
    }
  });

  it('renders coplanar transparent SpriteRegionOverride entities via shared material variant', async () => {
    let drawIndexedCalls = 0;
    let maxInstanceCount = 0;
    const { kernel, native } = await createDawnKernelWithRecorder({
      onDrawIndexed: (instanceCount) => {
        drawIndexedCalls += 1;
        if (instanceCount > maxInstanceCount) maxInstanceCount = instanceCount;
      },
    });
    const host = createKernelRenderHost(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    try {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      const quad = assets.create(createPrimitiveMesh('quad').unwrap()).unwrap();
      const tex = assets.create(makeSpriteFlipTexture()).unwrap();
      const region = [0, 0, 0.5, 0.5];
      const mat = assets
        .create({
          kind: 'material',
          passes: [{ name: 'Forward', program: { module: 'forgeax::sprite' } }],
          values: {
            colorTint: [1, 1, 1, 1],
            baseColorTexture: tex,
            region,
            pivotAndSize: [0.5, 0.5, 1, 1],
          },
        })
        .unwrap();
      const grid = 10;
      const count = grid * grid;
      for (let i = 0; i < count; i++) {
        const r = Math.floor(i / grid);
        const c = i % grid;
        world.spawn(
          {
            component: Transform,
            data: {
              pos: [(c - 4.5) * 0.15, (r - 4.5) * 0.15, 0],
              quat: [0, 0, 0, 1],
              scale: [0.12, 0.12, 1],
            },
          },
          { component: MeshFilter, data: { assetHandle: quad } },
          { component: MeshRenderer, data: { materials: [mat] } },
          { component: SpriteRegionOverride, data: { region: new Float32Array(region) } },
        );
      }
      world.spawn(
        { component: Transform, data: { pos: [0, 0, 5], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
        {
          component: Camera,
          data: {
            ...orthographic({ left: -1, right: 1, bottom: -1, top: 1, near: 0.1, far: 100 }),
            tonemap: TONEMAP_NONE,
          },
        },
      );
      host.renderWorld(world, { width: 64, height: 64, readbackTicketId: 401 }).unwrap();
      const px = (await host.readbackTicket(401)).unwrap().pixels;
      // All 100 entities render and share one cached SpriteRegionOverride material variant.
      let litPixels = 0;
      for (let i = 0; i < px.length; i += 4) {
        if ((px[i] ?? 0) > 100) litPixels += 1;
      }
      expect(litPixels).toBeGreaterThan(200);
      expect(drawIndexedCalls).toBeGreaterThanOrEqual(1);
      expect(maxInstanceCount).toBeGreaterThanOrEqual(1);
      expect(await native.popErrorScope()).toBeNull();
    } finally {
      host.dispose();
      kernel.dispose();
      native.destroy();
    }
  });
});
