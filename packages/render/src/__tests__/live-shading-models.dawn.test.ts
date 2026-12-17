// Wave E Live-Kernel Dawn GPU pixel-readback regression suite for all Standard/Surface shading models
// Covers Forward, Deferred Full, Deferred Compact, and Forward Screen-Space Shadow (FSS), plus MAT-P0-7/8/9 gates.
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createPlaneGeometry, createSphereGeometry } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import { Transform } from '@forgeax/engine-scene';
import { withClipping } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { Camera, perspective, TONEMAP_NONE } from '../components/camera';
import { ClippingPlanes, clippingPlanesData } from '../components/clipping-planes';
import { DirectionalLight } from '../components/directional-light';
import { Fog } from '../components/fog';
import { MeshFilter } from '../components/mesh-filter';
import { MeshRenderer } from '../components/mesh-renderer';
import { Skylight } from '../components/skylight';
import { createOwnedHeadlessKernelWithDevice } from '../kernel/__tests__/owned-kernel.fixture';
import { KernelRenderHost } from '../kernel/kernel-render-host';
import { Materials } from '../materials';

const SIZE = 48;

function samplePixel(
  pixels: Uint8Array,
  w: number,
  x: number,
  y: number,
): [number, number, number, number] {
  const i = (y * w + x) * 4;
  return [pixels[i] ?? 0, pixels[i + 1] ?? 0, pixels[i + 2] ?? 0, pixels[i + 3] ?? 0];
}

function luma(c: readonly [number, number, number, number]): number {
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

const FOUR_PATHS = [
  { label: 'forward', options: { renderPath: 'forward' } },
  { label: 'deferred-full', options: { renderPath: 'deferred', compactGbuffer: false } },
  { label: 'deferred-compact', options: { renderPath: 'deferred', compactGbuffer: true } },
  { label: 'forward-fss', options: { renderPath: 'forward', forwardScreenShadow: true } },
] as const;

describe('Wave E Live Shading Models & MAT-P0-7/8/9 Gates [dawn-metal-gpu]', () => {
  it.each(
    FOUR_PATHS,
  )('evaluates hair, eye, subsurface, preintegrated-skin, subsurface-profile, foliage, cloth, and iridescence across $label', async ({
    options,
  }) => {
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const host = KernelRenderHost.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
      shadowMapSize: 256,
    }).unwrap();

    let ticketSeq = 8100;
    const renderSingleSphere = async (
      materialRoot: ReturnType<typeof Materials.standard>,
      lightDir: readonly [number, number, number],
      extraSetup?: (world: World, assets: AssetRegistry) => void,
    ) => {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      const sphere = assets.create(createSphereGeometry(0.95, 32, 24).unwrap()).unwrap();
      const mat = assets.create(materialRoot).unwrap();
      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array(lightDir),
            color: new Float32Array([1.0, 0.97, 0.92]),
            intensity: 3.4,
            castShadow: true,
            cascadeCount: 1,
            mapSize: 256,
            shadowDistance: 12,
          },
        })
        .unwrap();
      world
        .spawn({
          component: Skylight,
          data: { color: new Float32Array([0.16, 0.2, 0.28]), intensity: 0.45 },
        })
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: sphere } },
          { component: MeshRenderer, data: { materials: [mat] } },
        )
        .unwrap();
      if (extraSetup) extraSetup(world, assets);
      const eye: [number, number, number] = [0, 0, 2.7];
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
              ...perspective({ fov: Math.PI / 3.2, aspect: 1, near: 0.1, far: 40 }),
              tonemap: TONEMAP_NONE,
              clearColor: new Float32Array([0, 0, 0, 1]),
            },
          },
        )
        .unwrap();
      const ticket = ++ticketSeq;
      host
        .renderWorld(world, {
          width: SIZE,
          height: SIZE,
          subsurfaceQuality: 'high',
          ...options,
          readbackTicketId: ticket,
        } as never)
        .unwrap();
      return (await host.readbackTicket(ticket)).unwrap().pixels;
    };

    try {
      const hairBacklit = await renderSingleSphere(
        Materials.surface({
          shadingModel: 'hair',
          baseColor: [0.42, 0.22, 0.1, 1],
          roughness: 0.34,
          backlit: 1.0,
        }),
        [0.0, -0.15, 0.98],
      );
      const hairNoBacklit = await renderSingleSphere(
        Materials.surface({
          shadingModel: 'hair',
          baseColor: [0.42, 0.22, 0.1, 1],
          roughness: 0.34,
          backlit: 0.0,
        }),
        [0.0, -0.15, 0.98],
      );
      expect(luma(samplePixel(hairBacklit, SIZE, 24, 24))).toBeGreaterThan(
        luma(samplePixel(hairNoBacklit, SIZE, 24, 24)) + 12,
      );

      const eyePx = await renderSingleSphere(
        Materials.surface({
          shadingModel: 'eye',
          baseColor: [0.22, 0.48, 0.78, 1],
          roughness: 0.08,
          ior: 1.376,
          irisRegion: [0.5, 0.5, 0.22],
          irisDepth: 0.45,
        }),
        [-0.45, -0.35, -0.82],
      );
      const eyeCenter = samplePixel(eyePx, SIZE, 24, 24);
      expect(eyeCenter[2]).toBeGreaterThan(eyeCenter[0] + 10);

      const defaultLitPx = await renderSingleSphere(
        Materials.surface({
          shadingModel: 'default-lit',
          baseColor: [0.75, 0.55, 0.46, 1],
          roughness: 0.55,
        }),
        [-1.0, 0.0, 0.0],
      );
      const skinPx = await renderSingleSphere(
        Materials.surface({
          shadingModel: 'preintegrated-skin',
          baseColor: [0.75, 0.55, 0.46, 1],
          roughness: 0.55,
          subsurfaceColor: [0.95, 0.2, 0.12],
          subsurfaceOpacity: 0.25,
        }),
        [-1.0, 0.0, 0.0],
      );
      const subsurfPx = await renderSingleSphere(
        Materials.surface({
          shadingModel: 'subsurface',
          baseColor: [0.75, 0.55, 0.46, 1],
          roughness: 0.55,
          subsurfaceColor: [0.9, 0.25, 0.15],
          subsurfaceOpacity: 0.85,
        }),
        [-1.0, 0.0, 0.0],
      );
      expect(samplePixel(skinPx, SIZE, 27, 24)[0]).toBeGreaterThan(
        samplePixel(defaultLitPx, SIZE, 27, 24)[0] + 10,
      );
      expect(samplePixel(subsurfPx, SIZE, 28, 24)[0]).toBeGreaterThan(
        samplePixel(defaultLitPx, SIZE, 28, 24)[0] + 8,
      );

      const sssFogPx = await renderSingleSphere(
        Materials.surface({
          shadingModel: 'subsurface-profile',
          baseColor: [0.85, 0.45, 0.35, 1],
          roughness: 0.45,
          scatterMask: 1.0,
        }),
        [-0.6, -0.3, -0.7],
        (w) => {
          w.spawn({
            component: Fog,
            data: {
              color: new Float32Array([0.1, 0.35, 0.85]),
              density: 0.28,
              near: 0.5,
              far: 4.5,
            } as never,
          }).unwrap();
        },
      );
      expect(samplePixel(sssFogPx, SIZE, 24, 24)[2]).toBeGreaterThan(35);

      const foliageBacklit = await renderSingleSphere(
        Materials.surface({
          shadingModel: 'two-sided-foliage',
          baseColor: [0.18, 0.42, 0.12, 1],
          roughness: 0.6,
          diffuseTransmission: 0.85,
          diffuseTransmissionColor: [0.45, 0.92, 0.18],
        }),
        [0.0, 0.0, 1.0],
      );
      expect(samplePixel(foliageBacklit, SIZE, 24, 24)[1]).toBeGreaterThan(38);

      const clothPx = await renderSingleSphere(
        Materials.surface({
          shadingModel: 'cloth',
          baseColor: [0.12, 0.12, 0.18, 1],
          roughness: 0.55,
          clothWeight: 1.0,
          sheenColor: [0.95, 0.8, 0.35],
          sheenRoughness: 0.35,
        }),
        [0.0, 0.0, -1.0],
      );
      expect(samplePixel(clothPx, SIZE, 13, 24)[0]).toBeGreaterThan(
        samplePixel(clothPx, SIZE, 13, 24)[2] + 8,
      );

      const iridPx = await renderSingleSphere(
        Materials.standard({
          baseColor: [0.08, 0.08, 0.08, 1],
          metallic: 0.9,
          roughness: 0.18,
          iridescence: 1.0,
          iridescenceIor: 1.35,
          iridescenceThicknessMinimum: 320,
          iridescenceThicknessMaximum: 540,
        }),
        [0.0, 0.0, -1.0],
      );
      const iridCenter = samplePixel(iridPx, SIZE, 24, 24);
      const iridRim = samplePixel(iridPx, SIZE, 13, 24);
      expect(Math.abs(iridRim[0] - iridRim[1]) + Math.abs(iridRim[1] - iridRim[2])).toBeGreaterThan(
        Math.abs(iridCenter[0] - iridCenter[1]) + 6,
      );
      expect(await native.popErrorScope()).toBeNull();
    } finally {
      host.dispose();
      kernel.dispose();
    }
  }, 90_000);

  it('verifies thin-translucent dual-pass filter + highlight, MAT-P0-7 masked deferred physical layers, MAT-P0-8 premultiplied alpha, and MAT-P0-9 local+6-plane view clipping', async () => {
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const host = KernelRenderHost.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    try {
      // A. Thin-translucent over bright white background
      {
        const assets = new AssetRegistry();
        const world = new World({ assets });
        const plane = assets.create(createPlaneGeometry(2.6, 2.6, 1, 1).unwrap()).unwrap();
        const bgMat = assets.create(Materials.unlit([0.9, 0.9, 0.9, 1])).unwrap();
        const glassMat = assets
          .create(
            Materials.surface({
              shadingModel: 'thin-translucent',
              baseColor: [1, 1, 1, 1],
              roughness: 0.06,
              transmittanceColor: [0.95, 0.25, 0.1],
              surfaceCoverage: 0.85,
            }),
          )
          .unwrap();
        world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: new Float32Array([-0.2, -0.2, -0.95]),
              color: new Float32Array([1, 1, 1]),
              intensity: 3.0,
            },
          })
          .unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([0, 0, -0.8]) } },
            { component: MeshFilter, data: { assetHandle: plane } },
            { component: MeshRenderer, data: { materials: [bgMat] } },
          )
          .unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
            { component: MeshFilter, data: { assetHandle: plane } },
            { component: MeshRenderer, data: { materials: [glassMat] } },
          )
          .unwrap();
        const eye: [number, number, number] = [0, 0, 2.5];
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
        host.renderWorld(world, { width: SIZE, height: SIZE, readbackTicketId: 8201 }).unwrap();
        const c = samplePixel((await host.readbackTicket(8201)).unwrap().pixels, SIZE, 24, 24);
        expect(c[0]).toBeGreaterThan(c[2] + 60);
      }

      // B. MAT-P0-7: Alpha-masked physical material in Deferred retains clearcoat + sheen physical layers
      {
        const assets = new AssetRegistry();
        const world = new World({ assets });
        const alphaTex = assets
          .create({
            kind: 'texture',
            format: 'rgba8unorm',
            colorSpace: 'linear',
            shape: { viewDimension: '2d', extent: { width: 4, height: 1 } },
            mips: { kind: 'none' },
            data: new Uint8Array([255, 255, 255, 255, 0, 0, 0, 0, 0, 0, 0, 0, 255, 255, 255, 255]),
          })
          .unwrap();
        const sphere = assets.create(createSphereGeometry(0.95, 28, 20).unwrap()).unwrap();
        const maskedNoCoat = assets
          .create(
            Materials.standard({
              baseColor: [0.1, 0.1, 0.12, 1],
              roughness: 0.85,
              alphaTexture: alphaTex,
              alphaCutoff: 0.5,
            }),
          )
          .unwrap();
        const maskedWithCoat = assets
          .create(
            Materials.standard({
              baseColor: [0.1, 0.1, 0.12, 1],
              roughness: 0.85,
              clearcoat: 1.0,
              clearcoatRoughness: 0.04,
              sheenColor: [0.85, 0.25, 0.7],
              sheenRoughness: 0.3,
              alphaTexture: alphaTex,
              alphaCutoff: 0.5,
            }),
          )
          .unwrap();
        world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: new Float32Array([0.48, 0.0, -0.877]),
              color: new Float32Array([1, 1, 1]),
              intensity: 4.0,
            },
          })
          .unwrap();
        const ent = world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
            { component: MeshFilter, data: { assetHandle: sphere } },
            { component: MeshRenderer, data: { materials: [maskedNoCoat] } },
          )
          .unwrap();
        const eye: [number, number, number] = [0, 0, 2.5];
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
        host
          .renderWorld(world, {
            width: SIZE,
            height: SIZE,
            renderPath: 'deferred',
            readbackTicketId: 8202,
          })
          .unwrap();
        const noCoatPx = (await host.readbackTicket(8202)).unwrap().pixels;
        world.set(ent, MeshRenderer, { materials: [maskedWithCoat] }).unwrap();
        host
          .renderWorld(world, {
            width: SIZE,
            height: SIZE,
            renderPath: 'deferred',
            readbackTicketId: 8203,
          })
          .unwrap();
        const withCoatPx = (await host.readbackTicket(8203)).unwrap().pixels;
        expect(luma(samplePixel(withCoatPx, SIZE, 18, 24))).toBeGreaterThan(
          luma(samplePixel(noCoatPx, SIZE, 18, 24)) + 15,
        );
        expect(luma(samplePixel(withCoatPx, SIZE, 32, 24))).toBeLessThan(5);
      }

      // C. MAT-P0-8: Premultiplied alpha does NOT double-darken rgb * alpha
      {
        const assets = new AssetRegistry();
        const world = new World({ assets });
        const plane = assets.create(createPlaneGeometry(2.5, 2.5, 1, 1).unwrap()).unwrap();
        const premulMat = assets
          .create(
            Materials.unlit([0.5, 0.0, 0.0, 0.5], {
              alphaMode: 'premultiplied',
              queue: 3000,
              renderState: {
                blend: {
                  color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
                  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
                },
                depthWriteEnabled: false,
              },
            }),
          )
          .unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
            { component: MeshFilter, data: { assetHandle: plane } },
            { component: MeshRenderer, data: { materials: [premulMat] } },
          )
          .unwrap();
        const eye: [number, number, number] = [0, 0, 2.0];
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
        host.renderWorld(world, { width: SIZE, height: SIZE, readbackTicketId: 8204 }).unwrap();
        expect(
          samplePixel((await host.readbackTicket(8204)).unwrap().pixels, SIZE, 24, 24)[0],
        ).toBeGreaterThan(118);
      }

      // D. MAT-P0-9: Pure-opaque local clipping + all 6 camera view clipping planes
      {
        const assets = new AssetRegistry();
        const world = new World({ assets });
        const plane = assets.create(createPlaneGeometry(3.0, 3.0, 1, 1).unwrap()).unwrap();
        const clippedOpaque = assets
          .create(
            withClipping(Materials.standard({ baseColor: [0.1, 0.9, 0.25, 1], roughness: 0.5 }), {
              planes: [[1, 0, 0, 0]],
            }),
          )
          .unwrap();
        world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: new Float32Array([0, 0, -1]),
              color: new Float32Array([1, 1, 1]),
              intensity: 2.8,
            },
          })
          .unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
            { component: MeshFilter, data: { assetHandle: plane } },
            { component: MeshRenderer, data: { materials: [clippedOpaque] } },
          )
          .unwrap();
        const eye: [number, number, number] = [0, 0, 2.4];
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
            {
              component: ClippingPlanes,
              data: clippingPlanesData({
                planes: [
                  [1, 0, 0, 0.6],
                  [-1, 0, 0, 0.6],
                  [0, 1, 0, 0.6],
                  [0, -1, 0, 0.6],
                  [0, 0, 1, 0.6],
                  [0, 0, -1, 0.6],
                ],
              }),
            },
          )
          .unwrap();
        host.renderWorld(world, { width: SIZE, height: SIZE, readbackTicketId: 8205 }).unwrap();
        const px = (await host.readbackTicket(8205)).unwrap().pixels;
        expect(samplePixel(px, SIZE, 18, 24)[1]).toBeLessThan(8);
        expect(samplePixel(px, SIZE, 27, 24)[1]).toBeGreaterThan(80);
        expect(samplePixel(px, SIZE, 42, 24)[1]).toBeLessThan(8);
      }

      expect(await native.popErrorScope()).toBeNull();
    } finally {
      host.dispose();
      kernel.dispose();
    }
  }, 90_000);
});
