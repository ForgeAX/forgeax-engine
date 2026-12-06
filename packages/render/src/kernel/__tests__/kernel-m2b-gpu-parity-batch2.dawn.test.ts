// Real Metal/Dawn GPU parity tests for Module 2B Batch 2 (`ecs-custom-surface-sync.ts`,
// `ecs-asset-sync.ts`, and `render-kernel` custom surface unlit/clip-vertex fast paths):
//   1. `shaderRegistry.findMaterialArtifact` + custom clip-space `@vertex fn vs_main`
//      (`apps/shadertoy/fractal-pyramid` & `apps/shadertoy/happy-blob`).
//   2. Live custom-shader uniform mutation (`apps/bevy/animate-shader` via `assets.update`
//      and in-place snapshot `values.time` mutation) + naga-oil `in_1: VsOut` handling.
//   3. Shader variant & `program.defines` disambiguation (`apps/bevy/shader-defs` blue vs
//      `bevy::shader_defs_red` red, plus `#ifdef` defines on a shared module).
//   4. Elimination of the ~10s `draw0` compilation cliff (`apps/bevy/shader-material` &
//      `apps/bevy/shader-material-2d`): O(1) `materialShaderManifestEntry` lookup with zero
//      lazy `ManifestEntry.wgsl` getter evaluation and unlit PBR-tail stripping.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry, createPlaneGeometry } from '@forgeax/engine-geometry';
import { createRenderKernel, type RenderKernel } from '@forgeax/engine-render-kernel';
import { createShaderModuleImmediate, rhi as webgpuRhi } from '@forgeax/engine-rhi-webgpu';
import { Transform } from '@forgeax/engine-scene';
import type { MaterialAsset, TextureAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { Camera, perspective, TONEMAP_NONE } from '../../components/camera';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import type { ShaderSourceProviderLike } from '../ecs-custom-surface-sync';
import { createKernelRenderHost } from '../kernel-render-host';

const REPO_ROOT = resolve(import.meta.dirname, '../../../../..');

async function createDawnKernel(): Promise<{
  readonly kernel: RenderKernel;
  readonly native: GPUDevice;
}> {
  const adapter = (await webgpuRhi.requestAdapter()).unwrap();
  const device = (await adapter.requestDevice()).unwrap();
  const native = device.nativeDevice().unwrap();
  native.pushErrorScope('validation');
  const kernel = (
    await createRenderKernel({
      device,
      createShaderModuleImmediate: (_dev, desc) => createShaderModuleImmediate(device, desc),
    })
  ).unwrap();
  return { kernel, native };
}

function attachShaderRegistry(assets: AssetRegistry, provider: ShaderSourceProviderLike): void {
  const withProjection = {
    materialParamSchemaProjection: () => undefined,
    ...provider,
  };
  Object.defineProperty(assets, 'shaderRegistry', {
    value: withProjection,
    configurable: true,
    writable: true,
  });
}

function pixelDelta(a: Uint8Array, b: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i += 4) {
    sum +=
      Math.abs((a[i] ?? 0) - (b[i] ?? 0)) +
      Math.abs((a[i + 1] ?? 0) - (b[i + 1] ?? 0)) +
      Math.abs((a[i + 2] ?? 0) - (b[i + 2] ?? 0));
  }
  return sum;
}

function sampleRgb(
  pixels: Uint8Array,
  width: number,
  x: number,
  y: number,
): readonly [number, number, number] {
  const off = (y * width + x) * 4;
  return [pixels[off] ?? 0, pixels[off + 1] ?? 0, pixels[off + 2] ?? 0];
}

function makeSolidWhiteTexture(): TextureAsset {
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: 2, height: 2 } },
    format: 'rgba8unorm',
    colorSpace: 'linear',
    mips: { kind: 'none' },
    data: new Uint8Array(16).fill(255),
  };
}

function makeMaskedQuadTexture(): TextureAsset {
  const size = 16;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const off = (y * size + x) * 4;
      const border = x < 4 || y < 4 || x >= size - 4 || y >= size - 4;
      data[off] = x < size / 2 ? 235 : 50;
      data[off + 1] = y < size / 2 ? 60 : 210;
      data[off + 2] = 220;
      data[off + 3] = border ? 0 : 255;
    }
  }
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: size, height: size } },
    format: 'rgba8unorm-srgb',
    colorSpace: 'srgb',
    mips: { kind: 'none' },
    data,
  };
}

describe('Module 2B Batch 2 Real Metal/Dawn GPU Parity (Custom Surface Sync)', () => {
  it('renders Shadertoy fractal-pyramid and happy-blob via findMaterialArtifact and custom clip-space vs_main', async () => {
    const { kernel, native } = await createDawnKernel();
    const host = createKernelRenderHost(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    try {
      const cases = [
        {
          id: 'shadertoy::fractal_pyramid',
          relPath: 'apps/shadertoy/fractal-pyramid/src/fractal-pyramid.wgsl',
          parameters: [
            { name: 'iResolution', type: 'vec2' as const },
            { name: 'iTime', type: 'f32' as const },
          ],
          ticketBase: 510,
        },
        {
          id: 'shadertoy::happy_blob',
          relPath: 'apps/shadertoy/happy-blob/src/happy-blob.wgsl',
          parameters: undefined,
          ticketBase: 520,
        },
      ] as const;

      for (const item of cases) {
        const src = readFileSync(resolve(REPO_ROOT, item.relPath), 'utf8');
        const assets = new AssetRegistry();
        attachShaderRegistry(assets, {
          findMaterialArtifact(id) {
            return id === item.id ? { ok: true, value: { source: src } } : { ok: false };
          },
        });
        const world = new World({ assets });
        const plane = assets.create(createPlaneGeometry(1, 1).unwrap()).unwrap();
        const mat = assets
          .create<MaterialAsset>({
            kind: 'material',
            passes: [
              {
                name: 'Forward',
                program: { module: item.id },
                renderState: {
                  cullMode: 'none',
                  depthCompare: 'always',
                  depthWriteEnabled: false,
                  queue: 2000,
                },
              },
            ],
            ...(item.parameters === undefined ? {} : { parameters: item.parameters }),
            values: { iResolution: [96, 64], iTime: 0.5 },
          })
          .unwrap();
        world.spawn(
          { component: Transform, data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
          { component: MeshFilter, data: { assetHandle: plane } },
          { component: MeshRenderer, data: { materials: [mat] } },
        );
        world.spawn(
          { component: Transform, data: { pos: [0, 0, 3], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 4, aspect: 96 / 64, near: 0.1, far: 100 }),
              tonemap: TONEMAP_NONE,
            },
          },
        );

        host
          .renderWorld(world, { width: 96, height: 64, readbackTicketId: item.ticketBase })
          .unwrap();
        const px0 = (await host.readbackTicket(item.ticketBase)).unwrap().pixels;
        // Fullscreen clip-space vs_main must fill all corners, not just a tiny world-space quad.
        const corner = sampleRgb(px0, 96, 2, 2);
        const center = sampleRgb(px0, 96, 48, 32);
        expect(corner[0] + corner[1] + corner[2]).toBeGreaterThan(20);
        expect(center[0] + center[1] + center[2]).toBeGreaterThan(40);

        assets.update(mat, { values: { iResolution: [96, 64], iTime: 2.0 } }).unwrap();
        host
          .renderWorld(world, { width: 96, height: 64, readbackTicketId: item.ticketBase + 1 })
          .unwrap();
        const px1 = (await host.readbackTicket(item.ticketBase + 1)).unwrap().pixels;
        expect(pixelDelta(px0, px1)).toBeGreaterThan(10_000);
      }
      expect(await native.popErrorScope()).toBeNull();
    } finally {
      host.dispose();
      kernel.dispose();
      native.destroy();
    }
  });

  it('updates live custom-shader uniforms via assets.update and in-place snapshot mutation', async () => {
    const { kernel, native } = await createDawnKernel();
    const host = createKernelRenderHost(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    try {
      const rawSrc = readFileSync(
        resolve(REPO_ROOT, 'apps/bevy/animate-shader/src/animate-shader.wgsl'),
        'utf8',
      );
      // Mirror naga-oil composed WGSL parameter naming (`in_1: VsOut`).
      const composedLike = rawSrc
        .replace('fn fs_main(in : VsOut)', 'fn fs_main(in_1: VsOut)')
        .replace('distance(in.uv,', 'distance(in_1.uv,');
      const assets = new AssetRegistry();
      attachShaderRegistry(assets, {
        materialShaderManifestEntry(id) {
          return id === 'bevy::animate_shader' ? { composedWgsl: composedLike } : undefined;
        },
      });
      const world = new World({ assets });
      const mesh = assets.create(createBoxGeometry(1.5, 1.5, 1.5).unwrap()).unwrap();
      const mat = assets
        .create<MaterialAsset>({
          kind: 'material',
          passes: [
            {
              name: 'Forward',
              program: { module: 'bevy::animate_shader' },
              renderState: { queue: 2000 },
            },
          ],
          values: { time: 0 },
        })
        .unwrap();
      world.spawn(
        { component: Transform, data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [mat] } },
      );
      world.spawn(
        { component: Transform, data: { pos: [0, 0, 3], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 4, aspect: 1, near: 0.1, far: 100 }),
            tonemap: TONEMAP_NONE,
          },
        },
      );

      host.renderWorld(world, { width: 64, height: 64, readbackTicketId: 530 }).unwrap();
      const px0 = (await host.readbackTicket(530)).unwrap().pixels;

      // 1. Live `assets.update` mutation.
      assets.update(mat, { values: { time: 1.5 } }).unwrap();
      host.renderWorld(world, { width: 64, height: 64, readbackTicketId: 531 }).unwrap();
      const px1 = (await host.readbackTicket(531)).unwrap().pixels;
      expect(pixelDelta(px0, px1)).toBeGreaterThan(10_000);

      // 2. Direct in-place mutation of a live material `values.time` object without revision bump.
      const snapRes = assets.snapshot(mat).unwrap();
      const readVal = snapRes.read<MaterialAsset>(Number(mat)).unwrap();
      snapRes.dispose();
      const mutableAsset: MaterialAsset = { ...readVal, values: { time: 3.0 } };
      const origSnapshot = assets.snapshot.bind(assets);
      assets.snapshot = ((handle: unknown) =>
        Number(handle) === Number(mat)
          ? {
              ok: true,
              value: {
                read: () => ({ ok: true, value: mutableAsset }),
                dispose() {},
              },
            }
          : origSnapshot(handle as never)) as typeof assets.snapshot;
      host.renderWorld(world, { width: 64, height: 64, readbackTicketId: 532 }).unwrap();
      const px2 = (await host.readbackTicket(532)).unwrap().pixels;
      expect(pixelDelta(px1, px2)).toBeGreaterThan(5_000);

      expect(await native.popErrorScope()).toBeNull();
    } finally {
      host.dispose();
      kernel.dispose();
      native.destroy();
    }
  });

  it('disambiguates shader-defs module variants and #ifdef program.defines without cross-talk', async () => {
    const { kernel, native } = await createDawnKernel();
    const host = createKernelRenderHost(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    try {
      const blueWgsl = readFileSync(
        resolve(REPO_ROOT, 'apps/bevy/shader-defs/src/shader-defs.wgsl'),
        'utf8',
      );
      const redWgsl = readFileSync(
        resolve(REPO_ROOT, 'apps/bevy/shader-defs/src/shader-defs-red.wgsl'),
        'utf8',
      );
      const sharedIfdefWgsl = `
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
#ifdef FORCE_RED
  return vec4<f32>(1.0, 0.05, 0.05, 1.0);
#else
  return vec4<f32>(0.05, 0.25, 1.0, 1.0);
#endif
}
`;
      const assets = new AssetRegistry();
      attachShaderRegistry(assets, {
        materialShaderManifestEntry(id) {
          if (id === 'bevy::shader_defs') return { composedWgsl: blueWgsl };
          if (id === 'bevy::shader_defs_red') return { composedWgsl: redWgsl };
          if (id === 'test::ifdef_variant') return { composedWgsl: sharedIfdefWgsl };
          return undefined;
        },
      });
      const world = new World({ assets });
      const mesh = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
      const tex = assets.create(makeSolidWhiteTexture()).unwrap();
      const blueMat = assets
        .create<MaterialAsset>({
          kind: 'material',
          passes: [
            {
              name: 'Forward',
              program: { module: 'bevy::shader_defs' },
              renderState: { queue: 2000 },
            },
          ],
          parameters: [
            { name: 'baseColor', type: 'color' },
            { name: 'time', type: 'f32' },
            { name: 'speed', type: 'f32' },
            { name: 'baseColorTexture', type: 'texture' },
          ],
          values: { baseColor: [0.05, 0.25, 1, 1], time: 0, speed: 1, baseColorTexture: tex },
        })
        .unwrap();
      const redMat = assets
        .create<MaterialAsset>({
          kind: 'material',
          passes: [
            {
              name: 'Forward',
              program: { module: 'bevy::shader_defs_red' },
              renderState: { queue: 2000 },
            },
          ],
          parameters: [
            { name: 'baseColor', type: 'color' },
            { name: 'time', type: 'f32' },
            { name: 'speed', type: 'f32' },
            { name: 'baseColorTexture', type: 'texture' },
          ],
          values: { baseColor: [0.05, 1, 0.1, 1], time: 0, speed: 1, baseColorTexture: tex },
        })
        .unwrap();
      world.spawn(
        { component: Transform, data: { pos: [-0.9, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [blueMat] } },
      );
      world.spawn(
        { component: Transform, data: { pos: [0.9, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [redMat] } },
      );
      world.spawn(
        { component: Transform, data: { pos: [0, 0, 3], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 4, aspect: 200 / 150, near: 0.1, far: 100 }),
            tonemap: TONEMAP_NONE,
          },
        },
      );
      host.renderWorld(world, { width: 200, height: 150, readbackTicketId: 540 }).unwrap();
      const px = (await host.readbackTicket(540)).unwrap().pixels;
      const left = sampleRgb(px, 200, 67, 75);
      const right = sampleRgb(px, 200, 133, 75);
      expect(left[2]).toBeGreaterThan(left[0]);
      expect(left[2]).toBeGreaterThan(left[1]);
      expect(right[0]).toBeGreaterThan(right[1]);
      expect(right[0]).toBeGreaterThan(right[2]);

      // Verify same-module `#ifdef` variant disambiguation via `program.defines`.
      const defAssets = new AssetRegistry();
      attachShaderRegistry(defAssets, {
        materialShaderManifestEntry(id) {
          return id === 'test::ifdef_variant' ? { composedWgsl: sharedIfdefWgsl } : undefined;
        },
      });
      const defWorld = new World({ assets: defAssets });
      const defMesh = defAssets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
      const defBlue = defAssets
        .create<MaterialAsset>({
          kind: 'material',
          passes: [{ name: 'Forward', program: { module: 'test::ifdef_variant' } }],
          values: {},
        })
        .unwrap();
      const defRed = defAssets
        .create<MaterialAsset>({
          kind: 'material',
          passes: [
            {
              name: 'Forward',
              program: { module: 'test::ifdef_variant', defines: { FORCE_RED: 1 } } as never,
            },
          ],
          values: {},
        })
        .unwrap();
      defWorld.spawn(
        { component: Transform, data: { pos: [-0.9, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
        { component: MeshFilter, data: { assetHandle: defMesh } },
        { component: MeshRenderer, data: { materials: [defBlue] } },
      );
      defWorld.spawn(
        { component: Transform, data: { pos: [0.9, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
        { component: MeshFilter, data: { assetHandle: defMesh } },
        { component: MeshRenderer, data: { materials: [defRed] } },
      );
      defWorld.spawn(
        { component: Transform, data: { pos: [0, 0, 3], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 4, aspect: 200 / 150, near: 0.1, far: 100 }),
            tonemap: TONEMAP_NONE,
          },
        },
      );
      host.renderWorld(defWorld, { width: 200, height: 150, readbackTicketId: 541 }).unwrap();
      const pxDef = (await host.readbackTicket(541)).unwrap().pixels;
      const defLeft = sampleRgb(pxDef, 200, 67, 75);
      const defRight = sampleRgb(pxDef, 200, 133, 75);
      expect(defLeft[2]).toBeGreaterThan(150);
      expect(defRight[0]).toBeGreaterThan(150);

      expect(await native.popErrorScope()).toBeNull();
    } finally {
      host.dispose();
      kernel.dispose();
      native.destroy();
    }
  });

  it('eliminates the ~10s draw0 cliff by never invoking lazy entries().wgsl getters on unmatched shaders', async () => {
    const { kernel, native } = await createDawnKernel();
    const host = createKernelRenderHost(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    try {
      const mat2dWgsl = readFileSync(
        resolve(REPO_ROOT, 'apps/bevy/shader-material-2d/src/shader-material-2d.wgsl'),
        'utf8',
      );
      let lazyGetterHits = 0;
      const fakeLazyEntries = Array.from({ length: 100 }, (_, i) => {
        const entry: { readonly hash: string; readonly wgsl?: string } = { hash: `h${i}` };
        Object.defineProperty(entry, 'wgsl', {
          enumerable: true,
          get() {
            lazyGetterHits += 1;
            return '// should never be evaluated';
          },
        });
        return entry;
      });
      const assets = new AssetRegistry();
      attachShaderRegistry(assets, {
        materialShaderManifestEntry(id) {
          return id === 'bevy::shader_material_2d' ? { composedWgsl: mat2dWgsl } : undefined;
        },
        *entries() {
          for (const e of fakeLazyEntries) yield e;
        },
      });
      const world = new World({ assets });
      const mesh = assets.create(createPlaneGeometry(1.6, 1.6).unwrap()).unwrap();
      const tex = assets.create(makeMaskedQuadTexture()).unwrap();
      const mat2d = assets
        .create<MaterialAsset>({
          kind: 'material',
          passes: [{ name: 'Forward', program: { module: 'bevy::shader_material_2d' } }],
          values: { baseColor: [0.9, 0.95, 1, 1], baseColorTexture: tex },
        })
        .unwrap();
      // Also spawn an entity referencing an unregistered module to prove misses skip lazy getters too.
      const missingMat = assets
        .create<MaterialAsset>({
          kind: 'material',
          passes: [{ name: 'Forward', program: { module: 'bevy::nonexistent_module' } }],
          values: { baseColor: [0.5, 0.5, 0.5, 1] },
        })
        .unwrap();
      world.spawn(
        { component: Transform, data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [mat2d] } },
      );
      world.spawn(
        {
          component: Transform,
          data: { pos: [5, 0, 0], quat: [0, 0, 0, 1], scale: [0.2, 0.2, 1] },
        },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [missingMat] } },
      );
      world.spawn(
        { component: Transform, data: { pos: [0, 0, 3], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 4, aspect: 1, near: 0.1, far: 100 }),
            tonemap: TONEMAP_NONE,
            clearColor: [0, 0, 0, 1],
          },
        },
      );

      const t0 = performance.now();
      host.renderWorld(world, { width: 96, height: 96, readbackTicketId: 550 }).unwrap();
      const draw0Ms = performance.now() - t0;
      const px = (await host.readbackTicket(550)).unwrap().pixels;

      let lit = 0;
      let bg = 0;
      for (let i = 0; i < px.length; i += 4) {
        const sum = (px[i] ?? 0) + (px[i + 1] ?? 0) + (px[i + 2] ?? 0);
        if (sum > 45) lit += 1;
        if (sum < 18) bg += 1;
      }
      expect(lazyGetterHits).toBe(0);
      expect(draw0Ms).toBeLessThan(5_000);
      expect(lit).toBeGreaterThan(400);
      expect(bg).toBeGreaterThan(400);
      expect(await native.popErrorScope()).toBeNull();
    } finally {
      host.dispose();
      kernel.dispose();
      native.destroy();
    }
  });
});
