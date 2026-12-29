// Dawn GPU regression suite for custom surface_v1 vertex deformation motion vectors,
// depth/shadow/color/TAA synchronization, stateful deform_vertex_previous, moving & skinned
// meshes, camera cuts, skipped submissions, resize, and material replacement.
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { createPlaneGeometry, packInterleavedVertexAttributes } from '@forgeax/engine-geometry';
import { Skin } from '@forgeax/engine-geometry/skinning';
import { quat } from '@forgeax/engine-math';
import { Materials } from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { Transform } from '@forgeax/engine-scene';
import type { AssetHandle, MaterialAsset, MeshAsset, SkeletonAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { Camera, orthographic, TONEMAP_NONE } from '../components/camera';
import { DirectionalLight, MeshFilter, MeshRenderer } from '../components/index';
import { createOwnedHeadlessKernelWithDevice } from '../kernel/__tests__/owned-kernel.fixture';
import { KernelRenderHost } from '../kernel/kernel-render-host';

// Pure time-dependent sideways deformation on vertices with uv0.y > 0.5;
// vertices with uv0.y == 0 stay completely stationary on the same draw.
const SIDEWAYS_SWAY_SURFACE_WGSL = `
#define_import_path motion_test::sideways_sway
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData, SurfaceVertexInput, SurfaceVertex, surfaceVertex}
#import forgeax_material::parameters::{material}

fn deform_vertex(input: SurfaceVertexInput) -> SurfaceVertex {
  var out = surfaceVertex(input);
  out.positionOS.x += input.frameTime * input.uv0.y * material.speed;
  return out;
}

fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  return SurfaceData(
    vec3<f32>(0.7, 0.7, 0.7),
    normalize(input.vertexNormalWS),
    0.0,
    0.6,
    vec3<f32>(0.15, 0.15, 0.15),
    1.0,
    1.0,
    0.0,
    0.0,
  );
}
`;

// Stateful deformation driven by producer-supplied current and previous bend parameters.
const STATEFUL_BEND_SURFACE_WGSL = `
#define_import_path motion_test::stateful_bend
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData, SurfaceVertexInput, SurfaceVertex, surfaceVertex}
#import forgeax_material::parameters::{material}

fn deform_vertex(input: SurfaceVertexInput) -> SurfaceVertex {
  var out = surfaceVertex(input);
  out.positionOS.x += input.uv0.y * material.bend;
  return out;
}

fn deform_vertex_previous(input: SurfaceVertexInput) -> vec3<f32> {
  return input.positionOS + vec3<f32>(input.uv0.y * material.prevBend, 0.0, 0.0);
}

fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  return SurfaceData(
    vec3<f32>(0.3, 0.8, 0.3),
    normalize(input.vertexNormalWS),
    0.0,
    0.5,
    vec3<f32>(0.1, 0.2, 0.1),
    1.0,
    1.0,
    0.0,
    0.0,
  );
}
`;

const REVERSE_SWAY_SURFACE_WGSL = `
#define_import_path motion_test::reverse_sway
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData, SurfaceVertexInput, SurfaceVertex, surfaceVertex}
#import forgeax_material::parameters::{material}

fn deform_vertex(input: SurfaceVertexInput) -> SurfaceVertex {
  var out = surfaceVertex(input);
  out.positionOS.x -= input.frameTime * input.uv0.y * material.speed;
  return out;
}

fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  return SurfaceData(
    vec3<f32>(0.2, 0.4, 0.9),
    normalize(input.vertexNormalWS),
    0.0,
    0.5,
    vec3<f32>(0.05, 0.1, 0.2),
    1.0,
    1.0,
    0.0,
    0.0,
  );
}
`;

const SCENE_VELOCITY_BIAS = 32767 / 65535;
const SCENE_VELOCITY_SCALE = 0.2495;
const SCENE_VELOCITY_INVALID_MOTION = 0xffffffff;

function decodeSceneVelocityWord(
  word: number,
):
  | { readonly kind: 'valid'; readonly u: number; readonly v: number }
  | { readonly kind: 'unwritten' | 'invalid' } {
  if (word === 0) return { kind: 'unwritten' };
  if (word === SCENE_VELOCITY_INVALID_MOTION) return { kind: 'invalid' };
  const u16 = word & 0xffff;
  const v16 = (word >>> 16) & 0xffff;
  const cx = (u16 / 65535 - SCENE_VELOCITY_BIAS) / SCENE_VELOCITY_SCALE;
  const cy = (v16 / 65535 - SCENE_VELOCITY_BIAS) / SCENE_VELOCITY_SCALE;
  return {
    kind: 'valid',
    u: cx * Math.abs(cx) * 0.25,
    v: cy * Math.abs(cy) * -0.25,
  };
}

function createShaderAwareRegistry(templates: Readonly<Record<string, string>>) {
  const base = new AssetRegistry();
  const synthetic = new Map<number, MaterialAsset>();
  const revisions = new Map<number, number>();
  let nextId = 996000;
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
          synthetic.has(Number(handle))
            ? { ok: true as const, value: revisions.get(Number(handle)) ?? 1 }
            : target.revision(handle);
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
      revisions.set(id, 1);
      return id as unknown as AssetHandle;
    },
    updateCustomMaterialValues(handle: AssetHandle, values: Record<string, number>): void {
      const id = Number(handle);
      const prev = synthetic.get(id);
      if (prev === undefined) return;
      synthetic.set(id, { ...prev, values: { ...prev.values, ...values } });
      revisions.set(id, (revisions.get(id) ?? 1) + 1);
    },
  };
}

/**
 * Single draw containing two quads:
 * - Top quad (y in [+0.25, +1.05], uv.y = 1): moves sideways via deform_vertex
 * - Bottom quad (y in [-1.05, -0.25], uv.y = 0): static on the same draw
 */
function createSplitMovingStaticMesh(base: AssetRegistry, skinned = false): AssetHandle {
  const positions = new Float32Array([
    // Top quad (moving: uv.y = 1)
    -0.5, 0.25, 0, 0.5, 0.25, 0, 0.5, 1.05, 0, -0.5, 1.05, 0,
    // Bottom quad (static: uv.y = 0)
    -0.5, -1.05, 0, 0.5, -1.05, 0, 0.5, -0.25, 0, -0.5, -0.25, 0,
  ]);
  const normals = new Float32Array([
    0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1,
  ]);
  const uvs = new Float32Array([0, 1, 1, 1, 1, 1, 0, 1, 0, 0, 1, 0, 1, 0, 0, 0]);
  const skinIndex = skinned ? new Uint16Array(8 * 4) : undefined;
  const skinWeight = skinned
    ? new Float32Array(Array.from({ length: 8 }, () => [1, 0, 0, 0]).flat())
    : undefined;
  const attributes = skinned
    ? { position: positions, normal: normals, uv: uvs, skinIndex, skinWeight }
    : { position: positions, normal: normals, uv: uvs };
  const vertices = packInterleavedVertexAttributes(attributes, 8).unwrap().vertices;
  const asset: MeshAsset = {
    kind: 'mesh',
    vertices,
    indices: new Uint16Array([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]),
    attributes,
    // Conservative animated bounds covering lateral sway.
    aabb: new Float32Array([-2.5, -1.5, -0.2, 2.5, 1.5, 0.2]),
    submeshes: [{ indexOffset: 0, indexCount: 12, topology: 'triangle-list', materialSlot: 0 }],
    materialSlots: [{ slotName: 'default' }],
  };
  return base.create(asset).unwrap();
}

function samplePixel(
  pixels: Uint8Array,
  w: number,
  x: number,
  y: number,
): [number, number, number, number] {
  const i = (y * w + x) * 4;
  return [pixels[i] ?? 0, pixels[i + 1] ?? 0, pixels[i + 2] ?? 0, pixels[i + 3] ?? 0];
}

function readVelocityWord(pixels: Uint8Array, w: number, x: number, y: number): number {
  const u32 = new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.byteLength / 4);
  return u32[y * w + x] ?? 0;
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

describe('Surface v1 custom vertex deformation motion [dawn-metal-gpu]', () => {
  it('writes exact decoded motion vectors for sideways-moving vertices and zero motion for static vertices on the same stationary draw (forward & deferred)', async () => {
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba8unorm',
      shadowMapSize: 256,
    }).unwrap();
    const { base, proxy, registerCustomMaterial } = createShaderAwareRegistry({
      'motion_test::sideways_sway': SIDEWAYS_SWAY_SURFACE_WGSL,
    });
    const world = new World({ assets: proxy });

    try {
      const meshH = createSplitMovingStaticMesh(base);
      const swayMat = registerCustomMaterial(
        Materials.standard({
          surfaceModule: 'motion_test::sideways_sway',
          parameters: [{ name: 'speed', type: 'f32', default: 0.24 }],
          values: { speed: 0.24 },
        }),
      );

      world
        .spawn({
          component: DirectionalLight,
          data: { direction: new Float32Array([0, 0, -1]), intensity: 2.0 },
        })
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: meshH } },
          { component: MeshRenderer, data: { materials: [swayMat] } },
        )
        .unwrap();

      // Fixed orthographic camera covering [-2, 2] in X and Y (width = 4.0 world units).
      // Top quad moves +0.24 world X per second => exact motionU = +0.24 / 4.0 = +0.060, motionV = 0.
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

      // Enable TAA so scene velocity runs natively on the real render path.
      host.enableTaa();
      const SIZE = 64;
      let ticket = 8600;
      for (const renderPath of ['forward', 'deferred'] as const) {
        // Frame 1 at t = 0.0 seeds temporal history & allocates standard-scene-velocity texture.
        const t1 = ++ticket;
        host
          .renderWorld(world, {
            width: SIZE,
            height: SIZE,
            renderPath,
            elapsedSeconds: 0.0,
            readbackTicketId: t1,
          })
          .unwrap();
        (await host.readbackTicket(t1)).unwrap();

        const velTexId = host.getSceneVelocityTextureId();
        expect(velTexId).toBeDefined();
        if (velTexId === undefined) throw new Error('expected scene velocity texture id');

        // Frame 2 at t = 1.0: top quad center moved from x=0 to x=+0.24; bottom quad stayed at x=0.
        const t2 = ++ticket;
        const velTicket = ++ticket;
        host
          .renderWorld(world, {
            width: SIZE,
            height: SIZE,
            renderPath,
            elapsedSeconds: 1.0,
            readbackTicketId: t2,
            extraReadbacks: [{ textureId: velTexId, ticketId: velTicket, format: 'r32uint' }],
          })
          .unwrap();
        (await host.readbackTicket(t2)).unwrap();
        const velBytes = (await host.readbackTicket(velTicket)).unwrap().pixels;

        const [mx, my] = worldToOrthoPixel(0.24, 0.65, SIZE);
        const [sx, sy] = worldToOrthoPixel(0.0, -0.65, SIZE);
        const moving = decodeSceneVelocityWord(readVelocityWord(velBytes, SIZE, mx, my));
        const stationary = decodeSceneVelocityWord(readVelocityWord(velBytes, SIZE, sx, sy));

        expect(moving.kind).toBe('valid');
        if (moving.kind === 'valid') {
          expect(moving.u).toBeCloseTo(0.06, 2);
          expect(Math.abs(moving.v)).toBeLessThan(0.002);
        }
        expect(stationary.kind).toBe('valid');
        if (stationary.kind === 'valid') {
          expect(Math.abs(stationary.u)).toBeLessThan(0.002);
          expect(Math.abs(stationary.v)).toBeLessThan(0.002);
        }
      }

      expect(await native.popErrorScope()).toBeNull();
    } finally {
      host.dispose();
      kernel.dispose();
    }
  }, 60_000);

  it('synchronizes color, depth, shadow map, and TAA output as a stationary branch sways over time', async () => {
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba8unorm',
      shadowMapSize: 256,
    }).unwrap();
    const { base, proxy, registerCustomMaterial } = createShaderAwareRegistry({
      'motion_test::sideways_sway': SIDEWAYS_SWAY_SURFACE_WGSL,
    });
    const world = new World({ assets: proxy });

    try {
      const meshH = createSplitMovingStaticMesh(base);
      const receiverPlane = base.create(createPlaneGeometry(6.0, 6.0, 1, 1).unwrap()).unwrap();
      const swayMat = registerCustomMaterial(
        Materials.standard({
          surfaceModule: 'motion_test::sideways_sway',
          doubleSided: true,
          parameters: [{ name: 'speed', type: 'f32', default: 0.9 }],
          values: { speed: 0.9 },
        }),
      );
      const receiverMat = base
        .create(Materials.standard({ baseColor: [0.9, 0.9, 0.9, 1], roughness: 0.9 }))
        .unwrap();

      world
        .spawn({
          component: DirectionalLight,
          data: {
            // Light angled slightly downward along -Y/-Z so the top quad (y in [0.25, 1.05], z = 0)
            // projects a crisp shadow onto the unobstructed middle gap (y in [-0.20, +0.20]) of the
            // receiver wall at z = -1.2.
            direction: new Float32Array([0, -0.4472, -0.8944]),
            color: new Float32Array([1, 1, 1]),
            intensity: 2.5,
            castShadow: true,
            cascadeCount: 1,
            mapSize: 256,
            shadowDistance: 12,
          },
        })
        .unwrap();
      // Receiver wall behind the swaying branch (z = -1.2).
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, -1.2]) } },
          { component: MeshFilter, data: { assetHandle: receiverPlane } },
          { component: MeshRenderer, data: { materials: [receiverMat] } },
        )
        .unwrap();
      // Swaying mesh at z = 0; top quad shifts +0.9 in X at t=1.0 (from [-0.5, 0.5] to [0.4, 1.4]).
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: meshH } },
          { component: MeshRenderer, data: { materials: [swayMat] } },
        )
        .unwrap();

      // Straight-on orthographic view: middle gap y in [-0.20, +0.20] shows the receiver wall directly.
      const eye: [number, number, number] = [0, 0, 4.5];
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
              ...orthographic({
                left: -2.2,
                right: 2.2,
                bottom: -2.2,
                top: 2.2,
                near: 0.1,
                far: 20,
              }),
              tonemap: TONEMAP_NONE,
              clearColor: new Float32Array([0, 0, 0, 1]),
            },
          },
        )
        .unwrap();

      host.enableTaa();
      const depthPyramid = host.enableDepthPyramid().unwrap();
      const SIZE = 64;

      // Render t = 0.0 (frame 1)
      host
        .renderWorld(world, {
          width: SIZE,
          height: SIZE,
          elapsedSeconds: 0.0,
          readbackTicketId: 8620,
        })
        .unwrap();
      const colorT0 = (await host.readbackTicket(8620)).unwrap().pixels;

      // Render t = 1.0 (frame 2: top quad moved +0.9 in X; shadow and depth must move too)
      const builtDepth = depthPyramid.inspect();
      const depthTexId = builtDepth.texture;
      const level0 = builtDepth.levels[0];
      if (depthTexId === undefined || level0 === undefined) {
        throw new Error('expected built depth pyramid texture and mip 0');
      }
      host
        .renderWorld(world, {
          width: SIZE,
          height: SIZE,
          elapsedSeconds: 1.0,
          readbackTicketId: 8621,
          extraReadbacks: [
            { textureId: depthTexId, ticketId: 8622, format: 'r32float', mipLevel: 0 },
          ],
        })
        .unwrap();
      const colorT1 = (await host.readbackTicket(8621)).unwrap().pixels;
      const depthRaw = (await host.readbackTicket(8622)).unwrap().pixels;
      const depthF32 = new Float32Array(
        depthRaw.buffer,
        depthRaw.byteOffset,
        depthRaw.byteLength / 4,
      );

      // Compare depth at old top-left position (x ~ -0.35, now uncovered receiver plane)
      // vs new top-right position (x ~ +1.0, now covered by foreground moving branch).
      // Reverse-Z: nearer foreground branch has strictly larger depth than background receiver plane.
      const { width: dw, height: dh } = level0;
      const [oldX, oldY] = worldToOrthoPixel(-0.35, 0.65, dw, 2.2);
      const [newX, newY] = worldToOrthoPixel(1.0, 0.65, dw, 2.2);
      const depthAtOld = depthF32[Math.min(oldY, dh - 1) * dw + Math.min(oldX, dw - 1)] ?? 0;
      const depthAtNew = depthF32[Math.min(newY, dh - 1) * dw + Math.min(newX, dw - 1)] ?? 0;
      expect(depthAtNew).toBeGreaterThan(depthAtOld + 0.02);

      // Shadow check across the unobstructed middle gap (y = 0 -> pixel row 32) on the receiver wall:
      // At t=0 the shadow sits at x in [-0.5, +0.5] (so x=-0.25 is shadowed, x=+1.0 is lit).
      // At t=1 the shadow moved to x in [+0.4, +1.4] (so x=-0.25 is lit again, x=+1.0 is shadowed).
      const [leftShX, midY] = worldToOrthoPixel(-0.25, 0.0, SIZE, 2.2);
      const [rightShX] = worldToOrthoPixel(1.0, 0.0, SIZE, 2.2);
      const leftT0 = samplePixel(colorT0, SIZE, leftShX, midY)[0];
      const leftT1 = samplePixel(colorT1, SIZE, leftShX, midY)[0];
      const rightT0 = samplePixel(colorT0, SIZE, rightShX, midY)[0];
      const rightT1 = samplePixel(colorT1, SIZE, rightShX, midY)[0];
      expect(leftT1).toBeGreaterThan(leftT0 + 30);
      expect(rightT0).toBeGreaterThan(rightT1 + 30);
      expect(await native.popErrorScope()).toBeNull();
    } finally {
      host.dispose();
      kernel.dispose();
    }
  }, 60_000);

  it('supports stateful deform_vertex_previous, moving objects, skinned meshes, camera cuts, skipped submissions, resize, and material replacement', async () => {
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const { base, proxy, registerCustomMaterial, updateCustomMaterialValues } =
      createShaderAwareRegistry({
        'motion_test::sideways_sway': SIDEWAYS_SWAY_SURFACE_WGSL,
        'motion_test::stateful_bend': STATEFUL_BEND_SURFACE_WGSL,
        'motion_test::reverse_sway': REVERSE_SWAY_SURFACE_WGSL,
      });
    const world = new World({ assets: proxy });

    try {
      const rigidMesh = createSplitMovingStaticMesh(base, false);
      const skinnedMesh = createSplitMovingStaticMesh(base, true);
      const skel: SkeletonAsset = {
        kind: 'skeleton',
        jointCount: 1,
        inverseBindMatrices: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      };
      const skelH = base.create(skel).unwrap();

      const statefulMat = registerCustomMaterial(
        Materials.standard({
          surfaceModule: 'motion_test::stateful_bend',
          parameters: [
            { name: 'bend', type: 'f32', default: 0.0 },
            { name: 'prevBend', type: 'f32', default: 0.0 },
          ],
          values: { bend: 0.0, prevBend: 0.0 },
        }),
      );
      const swayMat = registerCustomMaterial(
        Materials.standard({
          surfaceModule: 'motion_test::sideways_sway',
          parameters: [{ name: 'speed', type: 'f32', default: 0.2 }],
          values: { speed: 0.2 },
        }),
      );
      const reverseMat = registerCustomMaterial(
        Materials.standard({
          surfaceModule: 'motion_test::reverse_sway',
          parameters: [{ name: 'speed', type: 'f32', default: 0.2 }],
          values: { speed: 0.2 },
        }),
      );
      const skinnedSwayMat = registerCustomMaterial(
        Materials.standard({
          surfaceModule: 'motion_test::sideways_sway',
          skinned: true,
          parameters: [{ name: 'speed', type: 'f32', default: 0.22 }],
          values: { speed: 0.22 },
        }),
      );

      world
        .spawn({
          component: DirectionalLight,
          data: { direction: new Float32Array([0, 0, -1]), intensity: 2.0 },
        })
        .unwrap();

      const rigidEnt = world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: rigidMesh } },
          { component: MeshRenderer, data: { materials: [statefulMat] } },
        )
        .unwrap();

      const eye: [number, number, number] = [0, 0, 5];
      const camEnt = world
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

      host.enableTaa();
      let ticket = 8700;

      const renderAndReadVelocity = async (
        width: number,
        height: number,
        elapsedSeconds: number,
      ): Promise<Uint8Array> => {
        const velTexId = host.getSceneVelocityTextureId();
        const colorTicket = ++ticket;
        if (velTexId === undefined) {
          host
            .renderWorld(world, { width, height, elapsedSeconds, readbackTicketId: colorTicket })
            .unwrap();
          (await host.readbackTicket(colorTicket)).unwrap();
          return new Uint8Array(0);
        }
        const velTicket = ++ticket;
        host
          .renderWorld(world, {
            width,
            height,
            elapsedSeconds,
            readbackTicketId: colorTicket,
            extraReadbacks: [{ textureId: velTexId, ticketId: velTicket, format: 'r32uint' }],
          })
          .unwrap();
        (await host.readbackTicket(colorTicket)).unwrap();
        return (await host.readbackTicket(velTicket)).unwrap().pixels;
      };

      // --- 1. Stateful deform_vertex_previous (actual prior material state) ---
      await renderAndReadVelocity(64, 64, 0.0);
      updateCustomMaterialValues(statefulMat, { bend: 0.2, prevBend: 0.04 });
      const statefulVel = await renderAndReadVelocity(64, 64, 0.0);
      const [stMx, stMy] = worldToOrthoPixel(0.2, 0.65, 64);
      const [stSx, stSy] = worldToOrthoPixel(0.0, -0.65, 64);
      const statefulMoving = decodeSceneVelocityWord(readVelocityWord(statefulVel, 64, stMx, stMy));
      const statefulStatic = decodeSceneVelocityWord(readVelocityWord(statefulVel, 64, stSx, stSy));
      // Expected motionU = (0.20 - 0.04) / 4.0 = +0.040
      expect(statefulMoving.kind).toBe('valid');
      if (statefulMoving.kind === 'valid') expect(statefulMoving.u).toBeCloseTo(0.04, 2);
      expect(statefulStatic.kind).toBe('valid');
      if (statefulStatic.kind === 'valid') expect(Math.abs(statefulStatic.u)).toBeLessThan(0.002);

      // --- 2. Material replacement invalidates motion on the transition frame, then recovers ---
      world.set(rigidEnt, MeshRenderer, { materials: [swayMat] }).unwrap();
      const replacedVel = await renderAndReadVelocity(64, 64, 1.0);
      const [repX, repY] = worldToOrthoPixel(0.2, 0.65, 64);
      expect(decodeSceneVelocityWord(readVelocityWord(replacedVel, 64, repX, repY)).kind).toBe(
        'invalid',
      );

      // Next frame at t=2.0 with swayMat (speed=0.2) + moving object (+0.12 in X):
      // Top quad total delta = +0.12 (object) + 0.20 (deform) = +0.32 => motionU = +0.080
      // Bottom quad total delta = +0.12 (object) + 0.00 (static) = +0.12 => motionU = +0.030
      world.set(rigidEnt, Transform, { pos: new Float32Array([0.12, 0, 0]) }).unwrap();
      const movingObjVel = await renderAndReadVelocity(64, 64, 2.0);
      const [moMx, moMy] = worldToOrthoPixel(0.12 + 0.4, 0.65, 64);
      const [moSx, moSy] = worldToOrthoPixel(0.12, -0.65, 64);
      const moTop = decodeSceneVelocityWord(readVelocityWord(movingObjVel, 64, moMx, moMy));
      const moBot = decodeSceneVelocityWord(readVelocityWord(movingObjVel, 64, moSx, moSy));
      expect(moTop.kind).toBe('valid');
      if (moTop.kind === 'valid') expect(moTop.u).toBeCloseTo(0.08, 2);
      expect(moBot.kind).toBe('valid');
      if (moBot.kind === 'valid') expect(moBot.u).toBeCloseTo(0.03, 2);

      // --- 3. Skipped submission: composite-only frame at t=2.5 does NOT advance submitted time ---
      world.set(rigidEnt, Transform, { pos: new Float32Array([0.12, 0, 0]) }).unwrap();
      const dummyDisplayTex = host
        .createOwnedTexture({
          width: 64,
          height: 64,
          format: 'rgba8unorm',
          usage: 0x04 | 0x10,
        })
        .unwrap();
      const skipTicket = ++ticket;
      host
        .renderWorld(world, {
          width: 64,
          height: 64,
          elapsedSeconds: 2.5,
          displayCameraViews: [
            {
              textureId: dummyDisplayTex,
              width: 64,
              height: 64,
              format: 'rgba8unorm',
              pixelViewport: [0, 0, 64, 64],
            },
          ],
          readbackTicketId: skipTicket,
        })
        .unwrap();
      (await host.readbackTicket(skipTicket)).unwrap();
      host.destroyOwnedTexture(dummyDisplayTex);

      // Next real submitted frame at t=3.0 must diff against t=2.0 (dt=1.0 => +0.20 => motionU=+0.050),
      // NOT against skipped t=2.5 (which would have been +0.025).
      const afterSkipVel = await renderAndReadVelocity(64, 64, 3.0);
      const [skMx, skMy] = worldToOrthoPixel(0.12 + 0.6, 0.65, 64);
      const afterSkipTop = decodeSceneVelocityWord(readVelocityWord(afterSkipVel, 64, skMx, skMy));
      expect(afterSkipTop.kind).toBe('valid');
      if (afterSkipTop.kind === 'valid') expect(afterSkipTop.u).toBeCloseTo(0.05, 2);

      // --- 4. Camera cut (historyVersion bump) resets temporal time & motion ---
      world
        .set(camEnt, Camera, {
          ...orthographic({ left: -2, right: 2, bottom: -2, top: 2, near: 0.1, far: 20 }),
          tonemap: TONEMAP_NONE,
          clearColor: new Float32Array([0, 0, 0, 1]),
          historyVersion: 2,
        })
        .unwrap();
      const cutVel = await renderAndReadVelocity(64, 64, 4.0);
      const [cutX, cutY] = worldToOrthoPixel(0.12 + 0.8, 0.65, 64);
      const cutSample = decodeSceneVelocityWord(readVelocityWord(cutVel, 64, cutX, cutY));
      expect(cutSample.kind).toBe('valid');
      if (cutSample.kind === 'valid') expect(Math.abs(cutSample.u)).toBeLessThan(0.002);

      // --- 5. Resize (64 -> 80) resets history cleanly then resumes exact motion ---
      // Switch to reverseMat on a fresh stationary pose at x=0 so we also test negative-X motion.
      world.set(rigidEnt, Transform, { pos: new Float32Array([0, 0, 0]) }).unwrap();
      world.set(rigidEnt, MeshRenderer, { materials: [reverseMat] }).unwrap();
      // Frame at 80x80 seeds resized velocity texture (note texture reallocates on resize).
      const resizeSeed = ++ticket;
      host
        .renderWorld(world, {
          width: 80,
          height: 80,
          elapsedSeconds: 0.0,
          readbackTicketId: resizeSeed,
        })
        .unwrap();
      (await host.readbackTicket(resizeSeed)).unwrap();

      const resizedVel = await renderAndReadVelocity(80, 80, 1.0);
      const [rzMx, rzMy] = worldToOrthoPixel(-0.2, 0.65, 80);
      const resizedTop = decodeSceneVelocityWord(readVelocityWord(resizedVel, 80, rzMx, rzMy));
      // reverseMat moves -0.20 in X => motionU = -0.20 / 4.0 = -0.050
      expect(resizedTop.kind).toBe('valid');
      if (resizedTop.kind === 'valid') expect(resizedTop.u).toBeCloseTo(-0.05, 2);

      // --- 6. Skinned mesh + custom deform_vertex (deform before skinning!) ---
      world.despawn(rigidEnt);
      const joint = world
        .spawn({ component: Transform, data: { pos: new Float32Array([0, 0, 0]) } })
        .unwrap() as EntityHandle;
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: skinnedMesh } },
          { component: MeshRenderer, data: { materials: [skinnedSwayMat] } },
          { component: Skin, data: { skeleton: skelH, joints: new Uint32Array([joint]) } },
        )
        .unwrap();

      await renderAndReadVelocity(80, 80, 0.0);
      // Move joint -0.10 in X while deform_vertex moves top quad +0.22 in local X:
      // Net top motion = +0.12 => motionU = +0.030; net bottom motion = -0.10 => motionU = -0.025.
      world.set(joint, Transform, { pos: new Float32Array([-0.1, 0, 0]) }).unwrap();
      const skinnedVel = await renderAndReadVelocity(80, 80, 1.0);
      const [sknMx, sknMy] = worldToOrthoPixel(0.12, 0.65, 80);
      const [sknSx, sknSy] = worldToOrthoPixel(-0.1, -0.65, 80);
      const sknTop = decodeSceneVelocityWord(readVelocityWord(skinnedVel, 80, sknMx, sknMy));
      const sknBot = decodeSceneVelocityWord(readVelocityWord(skinnedVel, 80, sknSx, sknSy));
      expect(sknTop.kind).toBe('valid');
      if (sknTop.kind === 'valid') expect(sknTop.u).toBeCloseTo(0.03, 2);
      expect(sknBot.kind).toBe('valid');
      if (sknBot.kind === 'valid') expect(sknBot.u).toBeCloseTo(-0.025, 2);

      expect(await native.popErrorScope()).toBeNull();
    } finally {
      host.dispose();
      kernel.dispose();
    }
  }, 60_000);

  it('compiles and executes deferred temporal GBuffer (with custom previous-time deformation) cleanly', async () => {
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const { base, proxy, registerCustomMaterial } = createShaderAwareRegistry({
      'motion_test::sideways_sway': SIDEWAYS_SWAY_SURFACE_WGSL,
    });
    const world = new World({ assets: proxy });

    try {
      const meshH = createSplitMovingStaticMesh(base);
      const swayMat = registerCustomMaterial(
        Materials.standard({
          surfaceModule: 'motion_test::sideways_sway',
          parameters: [{ name: 'speed', type: 'f32', default: 0.24 }],
          values: { speed: 0.24 },
        }),
      );
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: meshH } },
          { component: MeshRenderer, data: { materials: [swayMat] } },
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
      host
        .renderWorld(world, {
          width: SIZE,
          height: SIZE,
          renderPath: 'deferred',
          deferredAo: { enabled: true },
          elapsedSeconds: 0.0,
          readbackTicketId: 8901,
        })
        .unwrap();
      (await host.readbackTicket(8901)).unwrap();

      host
        .renderWorld(world, {
          width: SIZE,
          height: SIZE,
          renderPath: 'deferred',
          deferredAo: { enabled: true },
          elapsedSeconds: 1.0,
          readbackTicketId: 8902,
        })
        .unwrap();
      const vsColor = (await host.readbackTicket(8902)).unwrap().pixels;
      const [vsMx, vsMy] = worldToOrthoPixel(0.24, 0.65, SIZE);
      const [vsSx, vsSy] = worldToOrthoPixel(0.0, -0.65, SIZE);
      const gpuErr = await native.popErrorScope();
      expect(gpuErr?.message ?? null).toBeNull();
      const vsMPx = samplePixel(vsColor, SIZE, vsMx, vsMy);
      const vsSPx = samplePixel(vsColor, SIZE, vsSx, vsSy);
      expect(vsMPx[1], `vsMPx=${vsMPx} vsSPx=${vsSPx}`).toBeGreaterThan(20);
      expect(vsSPx[1], `vsMPx=${vsMPx} vsSPx=${vsSPx}`).toBeGreaterThan(20);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  }, 60_000);
});
