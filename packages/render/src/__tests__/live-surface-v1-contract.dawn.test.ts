// Wave E Live-Kernel Dawn GPU pixel-readback regression suite for the full `surface_v1` custom surface ABI:
// - `deform_vertex` synchronized across color, depth prepass, shadow caster, GBuffer, and velocity + `uv0..uv7` passthrough
// - `finish_surface` (`SurfaceLighting`) post-BRDF remap
// - Real rotated `input.objectToWorld` 3x3 basis, `input.vertexColor.a`, and custom surface execution.
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import {
  createBoxGeometry,
  createPlaneGeometry,
  packInterleavedVertexAttributes,
} from '@forgeax/engine-geometry';
import { Skin } from '@forgeax/engine-geometry/skinning';
import { quat } from '@forgeax/engine-math';
import { Transform } from '@forgeax/engine-scene';
import type { AssetHandle, MaterialAsset, MeshAsset, SkeletonAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { Camera, perspective, TONEMAP_NONE } from '../components/camera';
import { DirectionalLight } from '../components/directional-light';
import { MeshFilter } from '../components/mesh-filter';
import { MeshRenderer } from '../components/mesh-renderer';
import { createOwnedHeadlessKernelWithDevice } from '../kernel/__tests__/owned-kernel.fixture';
import { KernelRenderHost } from '../kernel/kernel-render-host';
import { Materials } from '../materials';

const DEFORM_AND_BASIS_SURFACE_WGSL = `
#define_import_path wave_e_test::deform_and_basis
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData, SurfaceVertexInput, SurfaceVertex, surfaceVertex}

fn deform_vertex(input: SurfaceVertexInput) -> SurfaceVertex {
  var out = surfaceVertex(input);
  out.positionOS.x += 1.1;
  out.uv7 = vec2<f32>(0.75, 0.25);
  return out;
}

fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  let worldAxis = normalize(input.objectToWorld * vec3<f32>(1.0, 0.0, 0.0));
  let basisGreen = clamp(worldAxis.y, 0.0, 1.0);
  let emissive = vec3<f32>(input.uv7.x * input.vertexColor.a, basisGreen, 0.15);
  return SurfaceData(
    vec3<f32>(0.2, 0.2, 0.2),
    normalize(input.vertexNormalWS),
    0.0,
    0.6,
    emissive,
    1.0,
    1.0,
    0.0,
    0.0,
  );
}
`;

const FINISH_SURFACE_WGSL = `
#define_import_path wave_e_test::finish_lighting
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData, SurfaceLighting}

fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  return SurfaceData(
    vec3<f32>(0.8, 0.8, 0.8),
    normalize(input.vertexNormalWS),
    0.0,
    0.4,
    vec3<f32>(0.0),
    1.0,
    1.0,
    0.0,
    0.0,
  );
}

fn finish_surface(input: SurfaceInput, surface: SurfaceData, lighting: SurfaceLighting) -> vec3<f32> {
  let e = clamp(dot(lighting.directDiffuse, vec3<f32>(0.333)), 0.0, 1.0);
  return vec3<f32>(e * 0.9, 0.02, e * 0.95);
}
`;

function createShaderAwareRegistry(templates: Readonly<Record<string, string>>) {
  const base = new AssetRegistry();
  const synthetic = new Map<number, MaterialAsset>();
  let nextId = 995000;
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

function samplePixel(
  pixels: Uint8Array,
  w: number,
  x: number,
  y: number,
): [number, number, number, number] {
  const i = (y * w + x) * 4;
  return [pixels[i] ?? 0, pixels[i + 1] ?? 0, pixels[i + 2] ?? 0, pixels[i + 3] ?? 0];
}

describe('Wave E Live surface_v1 Contract [dawn-metal-gpu]', () => {
  it('synchronizes deform_vertex across color, prepass depth, shadow map, and GBuffer while providing real rotated objectToWorld & vertexColor.a', async () => {
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const host = KernelRenderHost.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
      shadowMapSize: 256,
    }).unwrap();
    const { base, proxy, registerCustomMaterial } = createShaderAwareRegistry({
      'wave_e_test::deform_and_basis': DEFORM_AND_BASIS_SURFACE_WGSL,
      'wave_e_test::finish_lighting': FINISH_SURFACE_WGSL,
    });
    const world = new World({ assets: proxy });

    try {
      const rawBox = createBoxGeometry(0.9, 0.9, 0.9).unwrap();
      const vtxCount = (rawBox.attributes.position as Float32Array).length / 3;
      const color = new Float32Array(vtxCount * 4);
      for (let i = 0; i < vtxCount; i++) {
        color[i * 4] = 1.0;
        color[i * 4 + 1] = 1.0;
        color[i * 4 + 2] = 1.0;
        color[i * 4 + 3] = 0.9;
      }
      const attrs = { ...rawBox.attributes, color };
      const coloredBox = base
        .create({
          ...rawBox,
          attributes: attrs,
          vertices: packInterleavedVertexAttributes(attrs, vtxCount).unwrap().vertices,
        })
        .unwrap();
      const receiverPlane = base.create(createPlaneGeometry(4.5, 4.5, 1, 1).unwrap()).unwrap();
      const smallPlane = base.create(createPlaneGeometry(1.0, 1.0, 1, 1).unwrap()).unwrap();

      const deformMat = registerCustomMaterial(
        Materials.standard({
          surfaceModule: 'wave_e_test::deform_and_basis',
          parameters: [],
          values: {},
        }),
      );
      const finishMat = registerCustomMaterial(
        Materials.standard({
          surfaceModule: 'wave_e_test::finish_lighting',
          parameters: [],
          values: {},
        }),
      );
      const receiverMat = base
        .create(Materials.standard({ baseColor: [0.85, 0.85, 0.85, 1], roughness: 0.8 }))
        .unwrap();

      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([0, 0, -1]),
            color: new Float32Array([1, 1, 1]),
            intensity: 3.0,
            castShadow: true,
            cascadeCount: 1,
            mapSize: 256,
            shadowDistance: 15,
          },
        })
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, -1.2]) } },
          { component: MeshFilter, data: { assetHandle: receiverPlane } },
          { component: MeshRenderer, data: { materials: [receiverMat] } },
        )
        .unwrap();
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, 0, 0]),
              quat: quat.fromEuler(quat.create(), 0, 0, Math.PI * 0.5),
            },
          },
          { component: MeshFilter, data: { assetHandle: coloredBox } },
          { component: MeshRenderer, data: { materials: [deformMat] } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([-1.1, -0.9, 0.0]) } },
          { component: MeshFilter, data: { assetHandle: smallPlane } },
          { component: MeshRenderer, data: { materials: [finishMat] } },
        )
        .unwrap();

      const eye: [number, number, number] = [0, 0, 3.8];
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
              ...perspective({ fov: Math.PI / 2.6, aspect: 1, near: 0.1, far: 30 }),
              tonemap: TONEMAP_NONE,
              clearColor: new Float32Array([0, 0, 0, 1]),
            },
          },
        )
        .unwrap();

      const SIZE = 64;
      for (const [idx, renderPath] of (['forward', 'deferred'] as const).entries()) {
        const ticket = 8401 + idx;
        host
          .renderWorld(world, { width: SIZE, height: SIZE, renderPath, readbackTicketId: ticket })
          .unwrap();
        const px = (await host.readbackTicket(ticket)).unwrap().pixels;
        const deformedPx = samplePixel(px, SIZE, 32, 17);
        expect(deformedPx[1]).toBeGreaterThan(120);
        expect(deformedPx[0]).toBeGreaterThan(90);
        expect(samplePixel(px, SIZE, 32, 32)[2]).toBeGreaterThan(100);
      }

      host
        .renderWorld(world, {
          width: SIZE,
          height: SIZE,
          renderPath: 'forward',
          readbackTicketId: 8409,
        })
        .unwrap();
      const finishPx = samplePixel((await host.readbackTicket(8409)).unwrap().pixels, SIZE, 18, 46);
      expect(finishPx[0]).toBeGreaterThan(90);
      expect(finishPx[2]).toBeGreaterThan(90);
      expect(finishPx[1]).toBeLessThan(42);
      expect(await native.popErrorScope()).toBeNull();
    } finally {
      host.dispose();
      kernel.dispose();
    }
  }, 60_000);

  it('executes custom surface_v1 deform_vertex + evaluate_surface on a live skinned mesh (Skin + SkeletonAsset joint transform)', async () => {
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const host = KernelRenderHost.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const { base, proxy, registerCustomMaterial } = createShaderAwareRegistry({
      'wave_e_test::deform_and_basis': DEFORM_AND_BASIS_SURFACE_WGSL,
    });
    const world = new World({ assets: proxy });

    try {
      const positions = new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0]);
      const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
      const uvs = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
      const skinIndex = new Uint16Array(16);
      const skinWeight = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
      const vertices = packInterleavedVertexAttributes(
        { position: positions, normal: normals, uv: uvs, skinIndex, skinWeight },
        4,
      ).unwrap().vertices;
      const skinnedMeshAsset: MeshAsset = {
        kind: 'mesh',
        vertices,
        indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
        attributes: { position: positions, normal: normals, uv: uvs, skinIndex, skinWeight },
        aabb: new Float32Array([-0.5, -0.5, -0.05, 2.5, 0.5, 0.05]),
        submeshes: [{ indexOffset: 0, indexCount: 6, topology: 'triangle-list', materialSlot: 0 }],
        materialSlots: [{ slotName: 'default' }],
      };
      const meshH = base.create(skinnedMeshAsset).unwrap();
      const skel: SkeletonAsset = {
        kind: 'skeleton',
        jointCount: 1,
        inverseBindMatrices: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      };
      const skelH = base.create(skel).unwrap();
      const skinnedCustomMat = registerCustomMaterial(
        Materials.standard({
          surfaceModule: 'wave_e_test::deform_and_basis',
          skinned: true,
          parameters: [],
          values: {},
        }),
      );

      world
        .spawn({
          component: DirectionalLight,
          data: { direction: new Float32Array([0, 0, -1]), intensity: 2.5 },
        })
        .unwrap();
      // Joint shifts mesh -1.1 along X, cancelling deform_vertex's +1.1 local X shift back to screen center!
      const joint = world
        .spawn({ component: Transform, data: { pos: new Float32Array([-1.1, 0, 0]) } })
        .unwrap() as EntityHandle;
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: meshH } },
          { component: MeshRenderer, data: { materials: [skinnedCustomMat] } },
          { component: Skin, data: { skeleton: skelH, joints: new Uint32Array([joint]) } },
        )
        .unwrap();
      const eye: [number, number, number] = [0, 0, 2.8];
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
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 20 }),
              tonemap: TONEMAP_NONE,
              clearColor: new Float32Array([0, 0, 0, 1]),
            },
          },
        )
        .unwrap();

      host.renderWorld(world, { width: 48, height: 48, readbackTicketId: 8412 }).unwrap();
      const center = samplePixel((await host.readbackTicket(8412)).unwrap().pixels, 48, 24, 24);
      expect(center[0]).toBeGreaterThan(80);
      expect(await native.popErrorScope()).toBeNull();
    } finally {
      host.dispose();
      kernel.dispose();
    }
  }, 60_000);
});
