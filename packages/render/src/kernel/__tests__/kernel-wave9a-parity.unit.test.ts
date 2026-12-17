import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry, createPrimitiveMesh } from '@forgeax/engine-geometry';
import {
  createNativeRenderKernel,
  isNativeRenderKernelAvailable,
} from '@forgeax/engine-render-kernel/native';
import { Transform } from '@forgeax/engine-scene';
import type { MaterialAsset, TextureAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { Camera, perspective, TONEMAP_NONE } from '../../components/camera';
import { DirectionalLight } from '../../components/directional-light';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import { PostProcessParams } from '../../components/post-process-params';
import { createFullscreenRenderFeature } from '../../features/fullscreen';
import { Materials } from '../../materials';
import { createKernelRenderHost } from '../kernel-render-host';

const REPO_ROOT = resolve(__dirname, '../../../../..');
const CHROMATIC_WGSL = readFileSync(
  resolve(REPO_ROOT, 'apps/bevy/fullscreen-material/src/fullscreen-material.wgsl'),
  'utf8',
);
const DOF_WGSL = readFileSync(
  resolve(REPO_ROOT, 'apps/bevy/depth-of-field/src/depth-of-field.wgsl'),
  'utf8',
);
const PARALLAX_WGSL = readFileSync(
  resolve(REPO_ROOT, 'apps/bevy/parallax-mapping/src/parallax.wgsl'),
  'utf8',
);

function makeTexture(r: number, g: number, b: number, a = 255): TextureAsset {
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

function packF32(values: readonly number[]): Uint8Array {
  const buf = new ArrayBuffer(values.length * 4);
  new Float32Array(buf).set(values);
  return new Uint8Array(buf);
}

describe.skipIf(!isNativeRenderKernelAvailable())(
  'Wave 9A KernelRenderHost parity (Fullscreen RenderFeature, DoF Depth, Parallax Mapping)',
  () => {
    it('executes createFullscreenRenderFeature with @group(1) and PostProcessParams on Metal GPU', async () => {
      const kernel = createNativeRenderKernel({ width: 128, height: 128 }).unwrap();
      const host = createKernelRenderHost(kernel, { headless: true }).unwrap();
      try {
        const effect = createFullscreenRenderFeature({
          identity: 'wave9a::chromatic',
          source: CHROMATIC_WGSL,
          reads: ['sceneColor'],
          params: { byteSize: 16, defaultValue: packF32([0, 0, 0, 0]) },
        });
        expect(host.installRenderFeature(effect).ok).toBe(true);

        const assets = new AssetRegistry();
        const world = new World({ assets });
        const box = assets.create(createBoxGeometry(1.4, 1.4, 1.4).unwrap()).unwrap();
        const whiteMat = assets.create(Materials.unlit([1, 1, 1, 1])).unwrap();
        world
          .spawn(
            {
              component: Transform,
              data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
            },
            { component: MeshFilter, data: { assetHandle: box } },
            { component: MeshRenderer, data: { materials: [whiteMat] } },
          )
          .unwrap();
        world
          .spawn(
            {
              component: Transform,
              data: { pos: [0, 0, 4], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
            },
            {
              component: Camera,
              data: {
                ...perspective({ fov: Math.PI / 4, aspect: 1, near: 0.1, far: 30 }),
                tonemap: TONEMAP_NONE,
              },
            },
          )
          .unwrap();
        const paramsEnt = world
          .spawn({
            component: PostProcessParams,
            data: { shader: 'wave9a::chromatic', data: packF32([0.0, 0, 0, 0]) },
          })
          .unwrap();

        expect(host.renderWorld(world, { width: 128, height: 128, readbackTicketId: 901 }).ok).toBe(
          true,
        );
        const pxZero = (await host.readbackTicket(901)).unwrap().pixels;

        // Increase chromatic shift -> colored fringe appears along box edges.
        world.set(paramsEnt, PostProcessParams, { data: packF32([0.08, 0, 0, 0]) }).unwrap();
        expect(host.renderWorld(world, { width: 128, height: 128, readbackTicketId: 902 }).ok).toBe(
          true,
        );
        const pxShift = (await host.readbackTicket(902)).unwrap().pixels;

        let chromaPixels = 0;
        for (let i = 0; i < pxShift.length; i += 4) {
          const r = pxShift[i] ?? 0;
          const g = pxShift[i + 1] ?? 0;
          const b = pxShift[i + 2] ?? 0;
          if (Math.max(r, g, b) - Math.min(r, g, b) > 100) chromaPixels++;
        }
        let zeroChroma = 0;
        for (let i = 0; i < pxZero.length; i += 4) {
          const r = pxZero[i] ?? 0;
          const g = pxZero[i + 1] ?? 0;
          const b = pxZero[i + 2] ?? 0;
          if (Math.max(r, g, b) - Math.min(r, g, b) > 100) zeroChroma++;
        }
        expect(zeroChroma).toBe(0);
        expect(chromaPixels).toBeGreaterThan(200);
      } finally {
        host.dispose();
        kernel.dispose();
      }
    });

    it('executes depth-reading fullscreen RenderFeature (bevy depth-of-field.wgsl) on Metal GPU', async () => {
      const kernel = createNativeRenderKernel({ width: 128, height: 128 }).unwrap();
      const host = createKernelRenderHost(kernel, { headless: true }).unwrap();
      try {
        // Pack DoF Params: [focalDistance, nearClip, farClip, mode=2(bokeh), aperture, maxBlurPixels, 0, 0]
        const dofParams = packF32([10, 0.1, 100, 2, 0.8, 6, 0, 0]);
        const effect = createFullscreenRenderFeature({
          identity: 'wave9a::dof',
          source: DOF_WGSL,
          reads: [{ key: 'sceneColor' }, { key: 'depth', sampleType: 'depth' }],
          params: { byteSize: 32, defaultValue: dofParams },
        });
        expect(host.installRenderFeature(effect).ok).toBe(true);

        const assets = new AssetRegistry();
        const world = new World({ assets });
        const box = assets.create(createBoxGeometry(1.2, 1.2, 1.2).unwrap()).unwrap();
        const mat = assets
          .create(Materials.standard({ baseColor: [0.9, 0.5, 0.2, 1], roughness: 0.5 }))
          .unwrap();
        world
          .spawn(
            {
              component: Transform,
              data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
            },
            { component: MeshFilter, data: { assetHandle: box } },
            { component: MeshRenderer, data: { materials: [mat] } },
          )
          .unwrap();
        world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: [0.3, -0.5, -1],
              color: [1, 1, 1],
              intensity: 2.5,
              castShadow: false,
            },
          })
          .unwrap();
        world
          .spawn(
            {
              component: Transform,
              data: { pos: [0, 0, 4], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
            },
            {
              component: Camera,
              data: {
                ...perspective({ fov: Math.PI / 4, aspect: 1, near: 0.1, far: 100 }),
                tonemap: TONEMAP_NONE,
              },
            },
          )
          .unwrap();
        world
          .spawn({
            component: PostProcessParams,
            data: { shader: 'wave9a::dof', data: dofParams },
          })
          .unwrap();

        expect(host.renderWorld(world, { width: 128, height: 128, readbackTicketId: 903 }).ok).toBe(
          true,
        );
        const px = (await host.readbackTicket(903)).unwrap().pixels;
        let litPixels = 0;
        for (let i = 0; i < px.length; i += 4) {
          if ((px[i] ?? 0) > 40) litPixels++;
        }
        expect(litPixels).toBeGreaterThan(400);
      } finally {
        host.dispose();
        kernel.dispose();
      }
    });

    it('compiles and renders bevy::parallax_mapping (POM + normal + height maps) on Metal GPU', async () => {
      const kernel = createNativeRenderKernel({ width: 128, height: 128 }).unwrap();
      const host = createKernelRenderHost(kernel, { headless: true }).unwrap();
      try {
        const baseRegistry = new AssetRegistry();
        const registryWithShaders = new Proxy(baseRegistry, {
          get(target, prop, receiver) {
            if (prop === 'shaderRegistry') {
              return {
                shaderTemplateSources: () => ({
                  'bevy::parallax_mapping': PARALLAX_WGSL,
                }),
              };
            }
            const v = Reflect.get(target, prop, receiver);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        });
        const world = new World({ assets: registryWithShaders });
        const quad = baseRegistry.create(createPrimitiveMesh('quad').unwrap()).unwrap();
        const diffuse = baseRegistry.create(makeTexture(210, 140, 100, 255)).unwrap();
        const normal = baseRegistry.create(makeTexture(128, 128, 255, 255)).unwrap();
        const height = baseRegistry.create(makeTexture(100, 100, 100, 255)).unwrap();
        const mat = baseRegistry
          .create({
            kind: 'material',
            passes: [{ name: 'Forward', program: { module: 'bevy::parallax_mapping' } }],
            parameters: [
              { name: 'baseColor', type: 'color' },
              { name: 'heightScale', type: 'f32' },
              { name: 'algoMode', type: 'f32' },
              { name: 'baseColorTexture', type: 'texture' },
              { name: 'normalTexture', type: 'texture' },
              { name: 'heightTexture', type: 'texture' },
            ],
            values: {
              baseColor: [1, 1, 1, 1],
              heightScale: 0.08,
              algoMode: 2,
              baseColorTexture: diffuse,
              normalTexture: normal,
              heightTexture: height,
            },
          } as unknown as MaterialAsset)
          .unwrap();
        world
          .spawn(
            {
              component: Transform,
              data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [2.2, 2.2, 1] },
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
                ...perspective({ fov: Math.PI / 4, aspect: 1, near: 0.1, far: 30 }),
                tonemap: TONEMAP_NONE,
              },
            },
          )
          .unwrap();

        expect(host.renderWorld(world, { width: 128, height: 128, readbackTicketId: 904 }).ok).toBe(
          true,
        );
        const px = (await host.readbackTicket(904)).unwrap().pixels;
        const centerIdx = (64 * 128 + 64) * 4;
        expect(px[centerIdx] ?? 0).toBeGreaterThan(80);
        expect(px[centerIdx + 1] ?? 0).toBeGreaterThan(40);
      } finally {
        host.dispose();
        kernel.dispose();
      }
    });
  },
);
