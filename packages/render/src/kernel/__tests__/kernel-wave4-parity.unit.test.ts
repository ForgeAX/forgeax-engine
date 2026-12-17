import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { Skin } from '@forgeax/engine-geometry/skinning';
import {
  createNativeRenderKernel,
  isNativeRenderKernelAvailable,
} from '@forgeax/engine-render-kernel/native';
import { Transform } from '@forgeax/engine-scene';
import type { EquirectAsset, MeshAsset, SkeletonAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { Camera, perspective, TONEMAP_NONE } from '../../components/camera';
import { DirectionalLight } from '../../components/directional-light';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import { PointLight } from '../../components/point-light';
import { PointLightShadow } from '../../components/point-light-shadow';
import { SKYBOX_MODE_CUBEMAP, SkyboxBackground } from '../../components/skybox-background';
import { Skylight } from '../../components/skylight';
import { SpotLight } from '../../components/spot-light';
import { Materials } from '../../materials';
import { extractWorldViewToKernel } from '../ecs-extract';
import { createKernelRenderHost } from '../kernel-render-host';

function createDirectionalEquirectAsset(): EquirectAsset {
  const width = 32;
  const height = 16;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      // Left/right azimuth split so 180-degree Y rotation flips red <-> blue cleanly.
      const isRightHalf = x >= width / 2;
      data[idx] = isRightHalf ? 240 : 10;
      data[idx + 1] = 20;
      data[idx + 2] = isRightHalf ? 10 : 240;
      data[idx + 3] = 255;
    }
  }
  return {
    kind: 'equirect',
    width,
    height,
    format: 'rgba8unorm',
    data,
    colorSpace: 'linear',
  };
}

function createSkinnedQuadMesh(): MeshAsset {
  const positions = new Float32Array([-0.6, -0.6, 0, 0.6, -0.6, 0, 0.6, 0.6, 0, -0.6, 0.6, 0]);
  const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const uvs = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
  const skinIndex = new Uint16Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const skinWeight = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
  const vertices = new Float32Array(4 * 14);
  for (let i = 0; i < 4; i++) {
    const b = i * 14;
    vertices[b] = positions[i * 3] ?? 0;
    vertices[b + 1] = positions[i * 3 + 1] ?? 0;
    vertices[b + 2] = positions[i * 3 + 2] ?? 0;
    vertices[b + 5] = 1;
    vertices[b + 6] = uvs[i * 2] ?? 0;
    vertices[b + 7] = uvs[i * 2 + 1] ?? 0;
    vertices[b + 10] = 1;
  }
  return {
    kind: 'mesh',
    vertices,
    indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
    attributes: {
      position: positions,
      normal: normals,
      uv: uvs,
      skinIndex,
      skinWeight,
    },
    aabb: new Float32Array([-0.6, -0.6, -0.01, 0.6, 0.6, 0.01]),
    submeshes: [{ indexOffset: 0, indexCount: 6, topology: 'triangle-list', materialSlot: 0 }],
    materialSlots: [{ slotName: 'default' }],
  };
}

describe('KernelRenderHost Wave 4 parity (materialSlots, skinning, equirect IBL/skybox, shadows)', () => {
  it('extracts PointLightShadow and SpotLight shadow/cone contracts accurately', () => {
    const world = new World();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([1, 2, 3]) } },
        {
          component: PointLight,
          data: { color: new Float32Array([1, 0.8, 0.6]), intensity: 12, range: 18, decay: 2 },
        },
        {
          component: PointLightShadow,
          data: { nearPlane: 0.25, farPlane: 40, shadowIntensity: 0.85 },
        },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 5, 0]) } },
        {
          component: SpotLight,
          data: {
            direction: new Float32Array([0, -1, 0]),
            color: new Float32Array([0.5, 0.7, 1]),
            intensity: 20,
            range: 30,
            innerConeDeg: 15,
            outerConeDeg: 45,
            castShadow: true,
            nearPlane: 0.4,
            farPlane: 30,
            shadowIntensity: 0.9,
          },
        },
      )
      .unwrap();

    const view = extractWorldViewToKernel(world, { width: 64, height: 64 });
    expect(view.lights.length).toBe(2);
    const point = view.lights.find((l) => l.kind === 'point');
    const spot = view.lights.find((l) => l.kind === 'spot');
    expect(point?.castShadow).toBe(true);
    expect(point?.shadowNear).toBeCloseTo(0.25, 4);
    expect(point?.shadowDistance).toBeCloseTo(18, 4);
    expect(point?.shadowIntensity).toBeCloseTo(0.85, 4);
    expect(spot?.castShadow).toBe(true);
    expect(spot?.innerConeCos).toBeCloseTo(Math.cos((15 * Math.PI) / 180), 4);
    expect(spot?.outerConeCos).toBeCloseTo(Math.cos((45 * Math.PI) / 180), 4);
    expect(spot?.shadowIntensity).toBeCloseTo(0.9, 4);
  });

  it.skipIf(!isNativeRenderKernelAvailable())(
    'resolves MeshAsset.materialSlots defaultMaterial when MeshRenderer.materials is empty',
    async () => {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      const redMat = assets
        .create(
          Materials.standard({
            baseColor: [1, 0.0, 0.0, 1],
            roughness: 0.5,
            clearcoat: 0.8,
            clearcoatRoughness: 0.1,
          }),
        )
        .unwrap();
      const baseBox = createBoxGeometry(2.5, 2.5, 0.2).unwrap();
      const meshHandle = assets
        .create({
          ...baseBox,
          materialSlots: [{ slotName: 'body', defaultMaterial: redMat }],
        })
        .unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 4]) } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: (55 * Math.PI) / 180, aspect: 1, near: 0.1, far: 100 }),
              clearColor: new Float32Array([0, 0, 0, 1]),
              tonemap: TONEMAP_NONE,
            },
          },
        )
        .unwrap();
      world
        .spawn({
          component: DirectionalLight,
          data: { direction: new Float32Array([-0.4, -0.3, -0.86]), intensity: 3.0 },
        })
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: meshHandle } },
          { component: MeshRenderer, data: { materials: [] } },
        )
        .unwrap();

      const kernel = createNativeRenderKernel({ maxInFlight: 2 }).unwrap();
      const host = createKernelRenderHost(kernel, { headless: true }).unwrap();
      try {
        host.renderWorld(world, { width: 64, height: 64, readbackTicketId: 1 }).unwrap();
        const img = (await host.readbackTicket(1)).unwrap();
        const mid = (32 * 64 + 32) * 4;
        const r = img.pixels[mid] ?? 0;
        const g = img.pixels[mid + 1] ?? 0;
        const b = img.pixels[mid + 2] ?? 0;
        expect(r).toBeGreaterThan(180);
        expect(r - g).toBeGreaterThan(100);
        expect(r - b).toBeGreaterThan(100);
      } finally {
        host.dispose();
        kernel.dispose();
      }
    },
  );

  it.skipIf(!isNativeRenderKernelAvailable())(
    'animates skinned mesh pixels on GPU via ECS Skin + SkeletonAsset palette sync',
    async () => {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      const meshHandle = assets.create(createSkinnedQuadMesh()).unwrap();
      const matHandle = assets
        .create(Materials.standard({ baseColor: [0.1, 0.95, 0.2, 1], roughness: 0.6 }))
        .unwrap();
      const skel: SkeletonAsset = {
        kind: 'skeleton',
        jointCount: 1,
        inverseBindMatrices: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      };
      const skelHandle = assets.create(skel).unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 4]) } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: (60 * Math.PI) / 180, aspect: 1, near: 0.1, far: 100 }),
              clearColor: new Float32Array([0, 0, 0, 1]),
              tonemap: TONEMAP_NONE,
            },
          },
        )
        .unwrap();
      world
        .spawn({
          component: DirectionalLight,
          data: { direction: new Float32Array([-0.4, -0.3, -0.86]), intensity: 3.0 },
        })
        .unwrap();

      const joint = world
        .spawn({ component: Transform, data: { pos: new Float32Array([0, 0, 0]) } })
        .unwrap() as EntityHandle;
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: meshHandle } },
          { component: MeshRenderer, data: { materials: [matHandle] } },
          { component: Skin, data: { skeleton: skelHandle, joints: new Uint32Array([joint]) } },
        )
        .unwrap();

      const kernel = createNativeRenderKernel({ maxInFlight: 2 }).unwrap();
      const host = createKernelRenderHost(kernel, { headless: true }).unwrap();
      try {
        // Frame 1: joint at origin -> center pixel is green.
        host.renderWorld(world, { width: 64, height: 64, readbackTicketId: 10 }).unwrap();
        const f1 = (await host.readbackTicket(10)).unwrap();
        const mid = (32 * 64 + 32) * 4;
        expect(f1.pixels[mid + 1] ?? 0).toBeGreaterThan(120);

        // Frame 2: translate joint far right -> center pixel becomes background black.
        world.set(joint, Transform, { pos: new Float32Array([6, 0, 0]) }).unwrap();
        host.renderWorld(world, { width: 64, height: 64, readbackTicketId: 11 }).unwrap();
        const f2 = (await host.readbackTicket(11)).unwrap();
        expect(f2.pixels[mid + 1] ?? 0).toBeLessThan(15);
      } finally {
        host.dispose();
        kernel.dispose();
      }
    },
  );

  it.skipIf(!isNativeRenderKernelAvailable())(
    'renders Equirect Skylight PMREM IBL and directional SkyboxBackground rotation',
    async () => {
      const eqAsset = createDirectionalEquirectAsset();
      const eqHandle = 9001 as unknown as import('@forgeax/engine-types').AssetHandle<'equirect'>;
      const realAssets = new AssetRegistry();
      const fakeRegistry = new Proxy(realAssets, {
        get(target, prop, receiver) {
          if (prop === 'validate' || prop === 'retain' || prop === 'release') {
            return (h: unknown) =>
              Number(h) === 9001
                ? { ok: true, value: undefined, unwrap: () => undefined }
                : (target[prop] as (x: never) => unknown)(h as never);
          }
          if (prop === 'revision') {
            return (h: unknown) =>
              Number(h) === 9001 ? { ok: true, value: 1 } : target.revision(h as never);
          }
          if (prop === 'snapshot') {
            return (h: unknown) =>
              Number(h) === 9001
                ? {
                    ok: true,
                    value: {
                      read: () => ({ ok: true, value: eqAsset }),
                      dispose: () => {},
                    },
                  }
                : target.snapshot(h as never);
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const world = new World({ assets: fakeRegistry });

      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 4]) } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: (60 * Math.PI) / 180, aspect: 1, near: 0.1, far: 100 }),
              clearColor: new Float32Array([0, 0, 0, 1]),
              tonemap: TONEMAP_NONE,
            },
          },
        )
        .unwrap();
      world.spawn({ component: Skylight, data: { equirect: eqHandle, intensity: 1.0 } }).unwrap();
      const skyEntity = world
        .spawn({
          component: SkyboxBackground,
          data: {
            equirect: eqHandle,
            mode: SKYBOX_MODE_CUBEMAP,
            rotation: new Float32Array([0, 0, 0, 1]),
          },
        })
        .unwrap();

      const kernel = createNativeRenderKernel({ maxInFlight: 2 }).unwrap();
      const host = createKernelRenderHost(kernel, { headless: true }).unwrap();
      try {
        // Looking along -Z with identity rotation vs 90-degree Y rotation should sample opposite halves.
        world
          .set(skyEntity, SkyboxBackground, {
            rotation: new Float32Array([0, Math.SQRT1_2, 0, Math.SQRT1_2]),
          })
          .unwrap();
        host.renderWorld(world, { width: 64, height: 64, readbackTicketId: 20 }).unwrap();
        const f1 = (await host.readbackTicket(20)).unwrap();
        const mid = (32 * 64 + 32) * 4;

        world
          .set(skyEntity, SkyboxBackground, {
            rotation: new Float32Array([0, -Math.SQRT1_2, 0, Math.SQRT1_2]),
          })
          .unwrap();
        host.renderWorld(world, { width: 64, height: 64, readbackTicketId: 21 }).unwrap();
        const f2 = (await host.readbackTicket(21)).unwrap();

        // One orientation sees strong red, the opposite sees strong blue.
        const r1 = f1.pixels[mid] ?? 0;
        const b1 = f1.pixels[mid + 2] ?? 0;
        const r2 = f2.pixels[mid] ?? 0;
        const b2 = f2.pixels[mid + 2] ?? 0;
        expect(Math.max(r1, b1)).toBeGreaterThan(120);
        expect(Math.max(r2, b2)).toBeGreaterThan(120);
        expect(Math.sign(r1 - b1)).toBe(-Math.sign(r2 - b2));
      } finally {
        host.dispose();
        kernel.dispose();
      }
    },
  );
});
