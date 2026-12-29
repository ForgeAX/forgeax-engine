// Dawn GPU end-to-end pixel verification for UE 5.9-aligned Instances per-instance data:
// - Instances.colors on built-in Standard PBR (CPU-expanded N <= 32 and GPU-batched N > 32)
// - Unbounded NumCustomDataFloats (slot 9 > 8), out-of-range DefaultValue fallback (slot 99),
//   deterministic UE 5.9 FRandomStream PerInstanceRandom, and deform_vertex custom data access
//   across both CPU-expanded (N = 4) and GPU-batched (N = 40) paths in Forward & Deferred.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { packInterleavedVertexAttributes } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import { fillUe59InstanceRandoms, Materials } from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { Transform } from '@forgeax/engine-scene';
import type { AssetHandle, MaterialAsset, MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { Camera, orthographic, TONEMAP_NONE } from '../components/camera';
import { DirectionalLight, Instances, MeshFilter, MeshRenderer } from '../components/index';
import { createOwnedHeadlessKernelWithDevice } from '../kernel/__tests__/owned-kernel.fixture';
import { KernelRenderHost } from '../kernel/kernel-render-host';

const INSTANCE_CUSTOM_DATA_SURFACE_WGSL = `
#define_import_path instances_test::ue59_custom_data
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData, SurfaceVertexInput, SurfaceVertex, surfaceVertex, surfaceInstanceCustomData, surfaceVertexInstanceCustomData}

fn deform_vertex(input: SurfaceVertexInput) -> SurfaceVertex {
  var out = surfaceVertex(input);
  let yShift = surfaceVertexInstanceCustomData(input, 0u, 0.0);
  out.positionOS.y += yShift;
  return out;
}

fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  // Slot 9 proves unbounded NumCustomDataFloats (> 8); slot 99 verifies DefaultValue fallback.
  let slot9 = surfaceInstanceCustomData(input, 9u, 0.0);
  let fallback = surfaceInstanceCustomData(input, 99u, 0.65);
  let emissive = vec3<f32>(slot9, input.instanceRandom, fallback);
  return SurfaceData(
    vec3<f32>(0.0),
    normalize(input.vertexNormalWS),
    0.0,
    1.0,
    emissive,
    1.0,
    1.0,
    0.0,
    0.0,
  );
}
`;

function createShaderAwareRegistry(templates: Readonly<Record<string, string>>) {
  const base = new AssetRegistry();
  const synthetic = new Map<number, MaterialAsset>();
  let nextId = 997000;
  const proxy = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === 'shaderRegistry') return { shaderTemplateSources: () => templates };
      if (prop === 'getMaterialProjectionForPayload') {
        return (payload: MaterialAsset) => {
          for (const s of synthetic.values()) if (s === payload) return undefined;
          return target.getMaterialProjectionForPayload(payload);
        };
      }
      if (prop === 'validate' || prop === 'retain' || prop === 'release') {
        return (handle: AssetHandle) =>
          synthetic.has(Number(handle))
            ? { ok: true as const, value: undefined, unwrap: () => undefined }
            : (target[prop] as (h: AssetHandle) => unknown)(handle);
      }
      if (prop === 'revision') {
        return (handle: AssetHandle) =>
          synthetic.has(Number(handle)) ? { ok: true as const, value: 1 } : target.revision(handle);
      }
      if (prop === 'snapshot') {
        return (handle: AssetHandle) => {
          const mat = synthetic.get(Number(handle));
          if (mat !== undefined) {
            return {
              ok: true as const,
              value: { read: () => ({ ok: true as const, value: mat }), dispose: () => {} },
            };
          }
          return target.snapshot(handle);
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
  return {
    base,
    proxy,
    registerCustomMaterial(root: unknown): AssetHandle {
      const id = ++nextId;
      synthetic.set(id, root as MaterialAsset);
      return id as unknown as AssetHandle;
    },
  };
}

function createUnitQuadMesh(base: AssetRegistry): AssetHandle {
  const h = 0.35;
  const positions = new Float32Array([-h, -h, 0, h, -h, 0, h, h, 0, -h, h, 0]);
  const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const uvs = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
  const attributes = { position: positions, normal: normals, uv: uvs };
  const vertices = packInterleavedVertexAttributes(attributes, 4).unwrap().vertices;
  const asset: MeshAsset = {
    kind: 'mesh',
    vertices,
    indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
    attributes,
    aabb: new Float32Array([-1.5, -1.5, -0.2, 1.5, 1.5, 0.2]),
    submeshes: [{ indexOffset: 0, indexCount: 6, topology: 'triangle-list', materialSlot: 0 }],
    materialSlots: [{ slotName: 'default' }],
  };
  return base.create(asset).unwrap();
}

function makeTranslationMatrix(dst: Float32Array, offset: number, x: number, y: number, z: number) {
  dst[offset] = 1;
  dst[offset + 5] = 1;
  dst[offset + 10] = 1;
  dst[offset + 15] = 1;
  dst[offset + 12] = x;
  dst[offset + 13] = y;
  dst[offset + 14] = z;
}

function linearToSrgb8(v: number): number {
  const c = Math.max(0, Math.min(1, v));
  const s = c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055;
  return Math.round(s * 255);
}

function worldToOrthoPixel(
  wx: number,
  wy: number,
  size: number,
  halfExtent = 2.0,
): [number, number] {
  const u = (wx + halfExtent) / (2 * halfExtent);
  const v = (halfExtent - wy) / (2 * halfExtent);
  return [Math.floor(u * size), Math.floor(v * size)];
}

function samplePixel(
  pixels: Uint8Array,
  w: number,
  x: number,
  y: number,
): [number, number, number] {
  const i = (y * w + x) * 4;
  return [pixels[i] ?? 0, pixels[i + 1] ?? 0, pixels[i + 2] ?? 0];
}

describe('Instances UE 5.9 colors, PerInstanceRandom, and NumCustomDataFloats [dawn-metal-gpu]', () => {
  for (const instanceCount of [4, 40]) {
    it(`renders distinct Instances.colors on built-in Standard PBR (N=${instanceCount})`, async () => {
      const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba8unorm',
        shadowMapSize: 256,
      }).unwrap();
      const assets = new AssetRegistry();
      const world = new World({ assets });

      try {
        const meshH = createUnitQuadMesh(assets);
        const matH = assets
          .create(
            Materials.standard({
              baseColor: [1, 1, 1, 1],
              roughness: 1.0,
              metallic: 0.0,
            }),
          )
          .unwrap();

        world
          .spawn({
            component: DirectionalLight,
            data: { direction: new Float32Array([0, 0, -1]), intensity: 3.0 },
          })
          .unwrap();

        const transforms = new Float32Array(instanceCount * 16);
        const colors = new Float32Array(instanceCount * 3);
        const heroPositions: readonly [number, number][] = [
          [-1.2, 0.8],
          [1.2, 0.8],
          [-1.2, -0.8],
          [1.2, -0.8],
        ];
        const heroColors: readonly [number, number, number][] = [
          [0.9, 0.05, 0.05],
          [0.05, 0.9, 0.05],
          [0.05, 0.05, 0.9],
          [0.9, 0.9, 0.05],
        ];
        for (let i = 0; i < instanceCount; i++) {
          const hp = heroPositions[i];
          const hc = heroColors[i];
          if (hp !== undefined && hc !== undefined) {
            makeTranslationMatrix(transforms, i * 16, hp[0], hp[1], 0);
            colors[i * 3] = hc[0];
            colors[i * 3 + 1] = hc[1];
            colors[i * 3 + 2] = hc[2];
          } else {
            // Distant off-camera instances force SpatialInstancePartitioner multi-chunk GPU batching.
            makeTranslationMatrix(
              transforms,
              i * 16,
              40 + (i % 6) * 8,
              0,
              -30 - Math.floor(i / 6) * 8,
            );
            colors[i * 3] = 0.5;
            colors[i * 3 + 1] = 0.5;
            colors[i * 3 + 2] = 0.5;
          }
        }

        world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
            { component: MeshFilter, data: { assetHandle: meshH } },
            { component: MeshRenderer, data: { materials: [matH] } },
            { component: Instances, data: { transforms, colors } },
          )
          .unwrap();

        const eye: [number, number, number] = [0, 0, 5];
        world
          .spawn(
            {
              component: Transform,
              data: {
                pos: new Float32Array(eye),
                quat: quat.fromLookAt(quat.create(), eye, [0, 0, 0], [0, 1, 0]),
              },
            },
            {
              component: Camera,
              data: {
                ...orthographic({ left: -2, right: 2, bottom: -2, top: 2, near: 0.1, far: 20 }),
                tonemap: TONEMAP_NONE,
                clearColor: new Float32Array([0, 0, 0, 1]),
              },
            },
          )
          .unwrap();

        const SIZE = 64;
        const ticket = 9100 + instanceCount;
        host
          .renderWorld(world, {
            width: SIZE,
            height: SIZE,
            renderPath: 'forward',
            elapsedSeconds: 0,
            readbackTicketId: ticket,
          })
          .unwrap();
        const pixels = (await host.readbackTicket(ticket)).unwrap().pixels;

        const [r0, g0] = samplePixel(pixels, SIZE, ...worldToOrthoPixel(-1.2, 0.8, SIZE));
        const [r1, g1] = samplePixel(pixels, SIZE, ...worldToOrthoPixel(1.2, 0.8, SIZE));
        const [r2, , b2] = samplePixel(pixels, SIZE, ...worldToOrthoPixel(-1.2, -0.8, SIZE));
        const [r3, g3, b3] = samplePixel(pixels, SIZE, ...worldToOrthoPixel(1.2, -0.8, SIZE));

        expect(r0).toBeGreaterThan(150);
        expect(g0).toBeLessThan(90);
        expect(g1).toBeGreaterThan(150);
        expect(r1).toBeLessThan(90);
        expect(b2).toBeGreaterThan(150);
        expect(r2).toBeLessThan(90);
        expect(r3).toBeGreaterThan(150);
        expect(g3).toBeGreaterThan(150);
        expect(b3).toBeLessThan(90);
        expect(await native.popErrorScope()).toBeNull();
      } finally {
        host.dispose();
        kernel.dispose();
      }
    }, 30_000);

    it(`reads unbounded PerInstanceCustomData (slot 9), DefaultValue fallback (slot 99), PerInstanceRandom, and deform_vertex shift (N=${instanceCount})`, async () => {
      const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba8unorm',
        shadowMapSize: 256,
      }).unwrap();
      const { base, proxy, registerCustomMaterial } = createShaderAwareRegistry({
        'instances_test::ue59_custom_data': INSTANCE_CUSTOM_DATA_SURFACE_WGSL,
      });
      const world = new World({ assets: proxy });

      try {
        const meshH = createUnitQuadMesh(base);
        const matH = registerCustomMaterial(
          Materials.standard({
            surfaceModule: 'instances_test::ue59_custom_data',
          }),
        );

        world
          .spawn({
            component: DirectionalLight,
            data: { direction: new Float32Array([0, 0, -1]), intensity: 1.0 },
          })
          .unwrap();

        const numCustom = 10;
        const randomSeed = 4242;
        const transforms = new Float32Array(instanceCount * 16);
        const customData = new Float32Array(instanceCount * numCustom);
        const heroX = [-1.2, 1.2, -1.2, 1.2];
        const heroBaseY = [0.2, 0.2, -1.2, -1.2];
        const heroYShift = [0.6, 0.6, 0.4, 0.4];
        const heroSlot9 = [0.2, 0.5, 0.8, 0.95];

        for (let i = 0; i < instanceCount; i++) {
          if (i < 4) {
            makeTranslationMatrix(transforms, i * 16, heroX[i] ?? 0, heroBaseY[i] ?? 0, 0);
            customData[i * numCustom + 0] = heroYShift[i] ?? 0;
            customData[i * numCustom + 9] = heroSlot9[i] ?? 0;
          } else {
            makeTranslationMatrix(
              transforms,
              i * 16,
              40 + (i % 6) * 8,
              0,
              -30 - Math.floor(i / 6) * 8,
            );
            customData[i * numCustom + 9] = 0.1;
          }
        }

        const expectedRandoms = new Float32Array(instanceCount);
        fillUe59InstanceRandoms(expectedRandoms, instanceCount, randomSeed, 0);

        world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
            { component: MeshFilter, data: { assetHandle: meshH } },
            { component: MeshRenderer, data: { materials: [matH] } },
            {
              component: Instances,
              data: {
                transforms,
                numCustomDataFloats: numCustom,
                customData,
                randomSeed,
              },
            },
          )
          .unwrap();

        const eye: [number, number, number] = [0, 0, 5];
        world
          .spawn(
            {
              component: Transform,
              data: {
                pos: new Float32Array(eye),
                quat: quat.fromLookAt(quat.create(), eye, [0, 0, 0], [0, 1, 0]),
              },
            },
            {
              component: Camera,
              data: {
                ...orthographic({ left: -2, right: 2, bottom: -2, top: 2, near: 0.1, far: 20 }),
                tonemap: TONEMAP_NONE,
                clearColor: new Float32Array([0, 0, 0, 1]),
              },
            },
          )
          .unwrap();

        const SIZE = 64;
        let ticket = 9200 + instanceCount * 10;
        for (const renderPath of ['forward', 'deferred'] as const) {
          const tid = ++ticket;
          host
            .renderWorld(world, {
              width: SIZE,
              height: SIZE,
              renderPath,
              elapsedSeconds: 0,
              readbackTicketId: tid,
            })
            .unwrap();
          const pixels = (await host.readbackTicket(tid)).unwrap().pixels;
          const gpuErr = await native.popErrorScope();
          expect(gpuErr?.message ?? null, `${renderPath} GPU error`).toBeNull();
          native.pushErrorScope('validation');
          const expectedB = linearToSrgb8(0.65);

          for (let i = 0; i < 4; i++) {
            // Sample at the deform_vertex-shifted Y position!
            const [px, py] = worldToOrthoPixel(
              heroX[i] ?? 0,
              (heroBaseY[i] ?? 0) + (heroYShift[i] ?? 0),
              SIZE,
            );
            const [r, g, b] = samplePixel(pixels, SIZE, px, py);
            const expectedR = linearToSrgb8(heroSlot9[i] ?? 0);
            const expectedG = linearToSrgb8(expectedRandoms[i] ?? 0);
            expect(
              Math.abs(r - expectedR),
              `${renderPath} inst ${i} R got=[${r},${g},${b}] exp=[${expectedR},${expectedG},${expectedB}]`,
            ).toBeLessThanOrEqual(6);
            expect(
              Math.abs(g - expectedG),
              `${renderPath} inst ${i} G got=[${r},${g},${b}] exp=[${expectedR},${expectedG},${expectedB}]`,
            ).toBeLessThanOrEqual(6);
            expect(
              Math.abs(b - expectedB),
              `${renderPath} inst ${i} B got=[${r},${g},${b}] exp=[${expectedR},${expectedG},${expectedB}]`,
            ).toBeLessThanOrEqual(6);
          }
        }
        expect(await native.popErrorScope()).toBeNull();
      } finally {
        host.dispose();
        kernel.dispose();
      }
    }, 30_000);
  }
});
